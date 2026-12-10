/* global React */
// "Who has access" engine for the "Where is" types: profiles, permission sets, permission set groups
// and users that receive a setup entity (custom permission, Apex class...) through SetupEntityAccess,
// plus the Usage tab (MetadataComponentDependency).
import {apiNameOf, formatDate, Badge, LinkCell, Table, Checkbox} from "./where-is-scan.js";

const h = React.createElement;
export const USAGE_LIMIT = 2000;
const ACCESS_TABS = ["profiles", "permSets", "groups", "users"];
const VIA_BADGE = {Profile: "wc-badge-profile", PS: "wc-badge-ps", PSG: "wc-badge-psg"};

/** Type state used by the access and usage tabs. */
export function accessState() {
  return {activeOnly: true, usageType: ""};
}

function statusBadgeClass(status) {
  if (status === "Updated") return "wc-badge-on";
  if (status === "Failed") return "wc-badge-error";
  if (status === "Outdated" || status === "Updating") return "wc-badge-warn";
  return "wc-badge-off";
}

function SessionBadge() {
  return h("span", {className: "slds-m-left_x-small"}, h(Badge, {className: "wc-badge-session", text: "Session"}));
}

// ----- Loading -----

/**
 * Loads the profiles, permission sets, groups and users that receive the entity.
 * entityType: SetupEntityType ("CustomPermission", "ApexClass"...). alive(): false when the selection changed.
 */
export async function loadAccess(model, entityType, entityId, alive) {
  const sfLink = model.sfLink;
  // 1. Profiles and permission sets that contain the entity
  let profiles = [];
  let permSets = [];
  const effectiveGroups = {}; // PermissionSetGroupId -> {session}
  try {
    const sea = await model.queryAll("SELECT ParentId, Parent.Name, Parent.Label, Parent.Type, Parent.NamespacePrefix,"
      + " Parent.IsOwnedByProfile, Parent.ProfileId, Parent.Profile.Name, Parent.PermissionSetGroupId,"
      + " Parent.HasActivationRequired"
      + " FROM SetupEntityAccess WHERE SetupEntityType = '" + entityType + "' AND SetupEntityId = '" + entityId + "'");
    if (!alive()) return;
    for (const r of sea) {
      const p = r.Parent || {};
      if (p.IsOwnedByProfile) {
        profiles.push({
          psId: r.ParentId,
          profileId: p.ProfileId,
          name: (p.Profile && p.Profile.Name) || p.Label || "(unknown profile)",
          link: sfLink + "/lightning/setup/EnhancedProfiles/page?address=%2F" + p.ProfileId,
        });
      } else if (p.PermissionSetGroupId) {
        // Aggregate permission set of a group: permissions already calculated (muting applied)
        effectiveGroups[p.PermissionSetGroupId] = {session: !!p.HasActivationRequired};
      } else if (p.Type !== "Muting") {
        permSets.push({
          id: r.ParentId,
          label: p.Label || p.Name,
          apiName: apiNameOf(p.NamespacePrefix, p.Name),
          license: "",
          session: !!p.HasActivationRequired,
          link: sfLink + "/lightning/setup/PermSets/page?address=%2F" + r.ParentId,
        });
      }
    }
    profiles.sort((a, b) => a.name.localeCompare(b.name));
    permSets.sort((a, b) => a.label.localeCompare(b.label));
    model.setSection("profiles", {status: "done", rows: profiles});
    model.setSection("permSets", {status: "done", rows: permSets});
  } catch (err) {
    console.error(err);
    if (!alive()) return;
    const error = "Error loading assignments: " + err.message;
    ACCESS_TABS.forEach(s => model.setSection(s, {status: "error", error}));
    return;
  }

  // 1b. License of each permission set (optional: blank if the query fails)
  if (permSets.length) {
    try {
      const lic = await model.queryIn(list => "SELECT Id, License.Name FROM PermissionSet WHERE Id IN (" + list + ")",
        permSets.map(p => p.id));
      if (!alive()) return;
      const byId = {};
      lic.forEach(r => { byId[r.Id] = r.License && r.License.Name; });
      permSets = permSets.map(p => Object.assign({}, p, {license: byId[p.id] || ""}));
      model.setSection("permSets", {rows: permSets});
    } catch (err) {
      console.warn("License query failed", err);
      if (!alive()) return;
      model.st.warnings.push("Permission set licenses could not be loaded (" + err.message + ").");
    }
  }

  // 2. Permission set groups: effective ones (aggregate rows above) plus groups that contain
  //    a permission set with the entity but do not grant it (muted or not recalculated)
  let groups = [];
  try {
    const viaByGroup = {};
    if (permSets.length) {
      const comps = await model.queryIn(list => "SELECT PermissionSetGroupId, PermissionSetId, PermissionSet.Label"
        + " FROM PermissionSetGroupComponent WHERE PermissionSetId IN (" + list + ")", permSets.map(p => p.id));
      if (!alive()) return;
      for (const r of comps) {
        const psLabel = (r.PermissionSet && r.PermissionSet.Label) || r.PermissionSetId;
        const list = viaByGroup[r.PermissionSetGroupId] || (viaByGroup[r.PermissionSetGroupId] = []);
        if (!list.includes(psLabel)) list.push(psLabel);
      }
    }
    const groupIds = Object.keys(effectiveGroups);
    Object.keys(viaByGroup).forEach(id => { if (!groupIds.includes(id)) groupIds.push(id); });
    if (groupIds.length) {
      const psg = await model.queryIn(list => "SELECT Id, DeveloperName, MasterLabel, NamespacePrefix, Status"
        + " FROM PermissionSetGroup WHERE Id IN (" + list + ")", groupIds);
      if (!alive()) return;
      groups = psg.map(g => ({
        id: g.Id,
        label: g.MasterLabel || g.DeveloperName,
        apiName: apiNameOf(g.NamespacePrefix, g.DeveloperName),
        status: g.Status || "",
        granted: !!effectiveGroups[g.Id],
        session: !!(effectiveGroups[g.Id] && effectiveGroups[g.Id].session),
        viaPS: viaByGroup[g.Id] || [],
        link: sfLink + "/lightning/setup/PermSetGroups/page?address=%2F" + g.Id,
      })).sort((a, b) => (b.granted - a.granted) || a.label.localeCompare(b.label));
    }
    model.setSection("groups", {status: "done", rows: groups});
  } catch (err) {
    console.error(err);
    if (!alive()) return;
    model.setSection("groups", {status: "error", error: "Error loading permission set groups: " + err.message});
  }

  // 3. Users who receive the entity through any of the above
  try {
    const base = "SELECT AssigneeId, Assignee.Name, Assignee.Username, Assignee.IsActive, Assignee.Profile.Name,"
      + " PermissionSetId, PermissionSet.IsOwnedByProfile, PermissionSet.Label, PermissionSet.Profile.Name,"
      + " PermissionSetGroupId, PermissionSetGroup.MasterLabel, ExpirationDate"
      + " FROM PermissionSetAssignment WHERE ";
    const psIds = profiles.map(p => p.psId).concat(permSets.map(p => p.id));
    const recs = [];
    if (psIds.length) recs.push(...await model.queryIn(list => base + "PermissionSetId IN (" + list + ")", psIds));
    const grantingGroups = groups.filter(g => g.granted).map(g => g.id);
    if (grantingGroups.length) recs.push(...await model.queryIn(list => base + "PermissionSetGroupId IN (" + list + ")", grantingGroups));
    if (!alive()) return;
    model.setSection("users", {status: "done", rows: buildUsers(recs, sfLink)});
  } catch (err) {
    console.error(err);
    if (!alive()) return;
    model.setSection("users", {status: "error", error: "Error loading users: " + err.message});
  }
}

function buildUsers(recs, sfLink) {
  const now = Date.now();
  const byUser = {};
  for (const r of recs) {
    // Expired assignments no longer grant the permission
    if (r.ExpirationDate && new Date(r.ExpirationDate).getTime() <= now) continue;
    const a = r.Assignee || {};
    if (!byUser[r.AssigneeId]) {
      byUser[r.AssigneeId] = {
        id: r.AssigneeId,
        name: a.Name || r.AssigneeId,
        username: a.Username || "",
        profile: (a.Profile && a.Profile.Name) || "",
        active: !!a.IsActive,
        vias: [],
        link: sfLink + "/lightning/setup/ManageUsers/page?address=%2F" + r.AssigneeId
          + "%3Fnoredirect%3D1%26isUserEntityOverride%3D1",
      };
    }
    const ps = r.PermissionSet || {};
    let via;
    if (r.PermissionSetGroupId) {
      via = {kind: "PSG", name: (r.PermissionSetGroup && r.PermissionSetGroup.MasterLabel) || r.PermissionSetGroupId};
    } else if (ps.IsOwnedByProfile) {
      via = {kind: "Profile", name: (ps.Profile && ps.Profile.Name) || ps.Label || ""};
    } else {
      via = {kind: "PS", name: ps.Label || r.PermissionSetId};
    }
    via.expiration = r.ExpirationDate || null;
    const user = byUser[r.AssigneeId];
    if (!user.vias.some(v => v.kind === via.kind && v.name === via.name)) user.vias.push(via);
  }
  return Object.keys(byUser).map(k => {
    const u = byUser[k];
    // Access ends with the last expiring assignment; never if any assignment has no expiration
    const neverExpires = u.vias.some(v => !v.expiration);
    u.expiration = neverExpires ? "" : u.vias.map(v => v.expiration).sort().pop();
    return u;
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** Metadata components that reference the entity (Tooling API). */
export async function loadUsage(model, entityId, alive) {
  try {
    const recs = await model.queryAll("SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType,"
      + " MetadataComponentNamespace FROM MetadataComponentDependency"
      + " WHERE RefMetadataComponentId = '" + entityId + "'", true);
    if (!alive()) return;
    const rows = recs.map(r => ({
      id: r.MetadataComponentId,
      name: r.MetadataComponentName || r.MetadataComponentId,
      type: r.MetadataComponentType || "",
      namespace: r.MetadataComponentNamespace || "",
      link: model.sfLink + "/" + r.MetadataComponentId,
    })).sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    model.setSection("usage", {status: "done", rows, error: "", limitReached: recs.length >= USAGE_LIMIT});
  } catch (err) {
    console.error(err);
    if (!alive()) return;
    model.setSection("usage", {status: "error", error: "Error loading usage (Tooling API): " + err.message});
  }
}

// ----- Tabs -----

/**
 * Tab definitions of the access tabs.
 * opts: {noun: "custom permission", grants: "Grants CP"}
 */
export function accessTabs({noun, grants}) {
  return [
    {
      id: "profiles",
      label: "Profiles",
      placeholder: "Filter by profile",
      emptyText: () => "No assignments.",
      searchText: r => r.name,
      table: rows => ({header: ["Profile"], rows: rows.map(r => [r.name])}),
      render: rows => h(Table, {headers: ["Profile"]},
        rows.map(r => h("tr", {key: r.psId}, h("td", {}, h(LinkCell, {row: r, text: r.name}))))),
    },
    {
      id: "permSets",
      label: "Permission Sets",
      placeholder: "Filter by label, API name or license",
      emptyText: () => "No assignments.",
      searchText: r => r.label + " " + r.apiName + " " + r.license,
      table: rows => ({header: ["Label", "API Name", "License", "Session activation"],
        rows: rows.map(r => [r.label, r.apiName, r.license, r.session ? "Yes" : "No"])}),
      render: rows => h(Table, {headers: ["Label", "API Name", "License"]},
        rows.map(r => h("tr", {key: r.id},
          h("td", {}, h(LinkCell, {row: r, text: r.label}), r.session && h(SessionBadge)),
          h("td", {}, h("code", {}, r.apiName)),
          h("td", {}, r.license)))),
    },
    {
      id: "groups",
      label: "Permission Set Groups",
      placeholder: "Filter by group or permission set",
      emptyText: () => "No assignments.",
      searchText: r => r.label + " " + r.apiName + " " + r.status + " " + r.viaPS.join(" "),
      table: rows => ({header: ["Label", "API Name", "Status", grants, "Session activation", "Via Permission Set"],
        rows: rows.map(r => [r.label, r.apiName, r.status, r.granted ? "Yes" : "No", r.session ? "Yes" : "No", r.viaPS.join(" | ")])}),
      render: rows => h(Table, {headers: ["Label", "API Name", "Status", "Via Permission Set"]},
        rows.map(r => h("tr", {key: r.id},
          h("td", {}, h(LinkCell, {row: r, text: r.label}),
            r.session && h(SessionBadge),
            !r.granted && h("span", {className: "slds-m-left_x-small", title: "Contains a permission set with this " + noun + ","
              + " but the group does not grant it (muted, or the group is not recalculated). Its users are not counted."},
            h(Badge, {className: "wc-badge-warn", text: "Not granted"}))),
          h("td", {}, h("code", {}, r.apiName)),
          h("td", {}, h(Badge, {className: statusBadgeClass(r.status), text: r.status || "–"})),
          h("td", {}, r.viaPS.map(p => h("span", {key: p, className: "wc-via"}, h(Badge, {className: "wc-badge-ps", text: p}))))))),
    },
    {
      id: "users",
      label: "Users",
      placeholder: "Filter by name or username",
      emptyText: () => "No users have this " + noun + ".",
      filteredOutText: "No active users. Uncheck “Active users only” to see inactive ones.",
      baseRows: (rows, model) => (model.st.activeOnly ? rows.filter(r => r.active) : rows),
      searchText: r => r.name + " " + r.username,
      toolbar: model => [h(Checkbox, {key: "active", id: "wc-active-only", checked: model.st.activeOnly, label: "Active users only",
        onChange: e => { model.st.activeOnly = e.target.checked; model.didUpdate(); }})],
      table: rows => ({header: ["Name", "Username", "Profile", "Access via", "Active", "Expiration date"],
        rows: rows.map(r => [r.name, r.username, r.profile,
          r.vias.map(v => v.kind + ": " + v.name).join(" | "), r.active ? "Yes" : "No", formatDate(r.expiration)])}),
      render: rows => h(Table, {headers: ["Name", "Username", "Profile", "Access via", "Active", "Expiration date"]},
        rows.map(r => h("tr", {key: r.id},
          h("td", {}, h(LinkCell, {row: r, text: r.name})),
          h("td", {}, r.username),
          h("td", {}, r.profile),
          h("td", {}, r.vias.map(v => h("span", {key: v.kind + v.name, className: "wc-via"},
            h(Badge, {className: VIA_BADGE[v.kind], text: v.kind + ": " + v.name + (v.expiration ? " (until " + formatDate(v.expiration) + ")" : "")})))),
          h("td", {}, h(Badge, {className: r.active ? "wc-badge-on" : "wc-badge-off", text: r.active ? "Active" : "Inactive"})),
          h("td", {}, r.expiration ? formatDate(r.expiration) : "Never")))),
    },
  ];
}

/** Tab definition of the Usage tab. note: explanation shown above the table. */
export function usageTab({note}) {
  const typesOf = model => {
    const set = {};
    model.sections.usage.rows.forEach(r => { set[r.type] = true; });
    return Object.keys(set).sort();
  };
  return {
    id: "usage",
    label: "Usage",
    placeholder: "Filter by name or type",
    emptyText: () => "No references found.",
    notes: section => [note].concat(section.limitReached
      ? ["The API returned its limit of " + USAGE_LIMIT + " rows: the list may be incomplete."] : []),
    baseRows: (rows, model) => (model.st.usageType ? rows.filter(r => r.type === model.st.usageType) : rows),
    searchText: r => r.name + " " + r.type + " " + r.namespace,
    toolbar: model => [h("select", {key: "type", className: "slds-select wc-select", value: model.st.usageType,
      onChange: e => { model.st.usageType = e.target.value; model.didUpdate(); }},
    h("option", {value: ""}, "All types"),
    typesOf(model).map(t => h("option", {key: t, value: t}, t)))],
    table: rows => ({header: ["Name", "Type", "Namespace"], rows: rows.map(r => [r.name, r.type, r.namespace])}),
    render: rows => h(Table, {headers: ["Name", "Type", "Namespace"]},
      rows.map(r => h("tr", {key: r.id},
        h("td", {}, h(LinkCell, {row: r, text: r.name})),
        h("td", {}, r.type),
        h("td", {}, r.namespace)))),
  };
}
