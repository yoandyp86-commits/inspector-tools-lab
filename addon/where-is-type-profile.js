/* global React */
// "Where is" type: Profile. Logic and Lightning page assignments that reference a profile by name or Id.
import {sfConn, apiVersion} from "./inspector.js";
import {chunk, escapeRegex, matchLines, MarkAll, compositeGet, copyTable,
  scanValidationRules, scanCode, Badge, ExtLink, Checkbox} from "./where-is-scan.js";

const h = React.createElement;
const FLOW_COMPOSITE_SIZE = 10;   // flow metadata can be large: fewer flows per composite call
const QUERY_POOL = 4;             // parallel queries for custom settings / custom metadata
const SNIPPET_MAX = 200;
const TEXT_TYPES = ["string", "textarea", "picklist", "multipicklist", "url", "email", "phone", "combobox"];
const SKIP_FIELDS = ["Language", "NamespacePrefix", "QualifiedApiName", "Label"];
const GENERIC_TERMS = ["$User.ProfileId", "$Profile.Name", "$Profile.Id", "Profile.Name", "ProfileId"];
const COLUMNS = ["Component / Object", "Name", "Active", "Term", "Excerpt", "Setup link"];
const PAGE_COLUMNS = ["App", "Object", "Record Type", "Form factor", "Lightning Page", "Type", "Page link"];
const FORM_FACTOR = {Large: "Desktop", Medium: "Tablet", Small: "Phone"};
const PAGE_STATUS = {missing: "Missing in destination", different: "Different page", onlyDest: "Only in destination"};

/** Case-insensitive pattern built with character classes, so the whole regex can stay case-sensitive (Ids). */
function ciPattern(text) {
  return Array.from(text).map(c => {
    const l = c.toLowerCase();
    const u = c.toUpperCase();
    return l !== u && l.length === 1 && u.length === 1 ? "[" + escapeRegex(l) + escapeRegex(u) + "]" : escapeRegex(c);
  }).join("");
}

/**
 * Search terms of a profile: name (case-insensitive), 18 and 15 character Ids (case-sensitive)
 * and, optionally, generic profile references. Longest alternatives first, so "$User.ProfileId"
 * wins over "ProfileId" and the 18 character Id over the 15 character one.
 */
function buildTerms(profile, generic) {
  const id18 = profile.Id;
  const id15 = id18.slice(0, 15);
  const alts = [escapeRegex(id18), escapeRegex(id15), ciPattern(profile.Name)];
  if (generic) GENERIC_TERMS.forEach(g => alts.push(ciPattern(g)));
  const literal = [id18, id15, profile.Name].concat(generic ? GENERIC_TERMS : []);
  const order = alts.map((src, i) => ({src, len: literal[i].length})).sort((a, b) => b.len - a.len);
  const regex = new RegExp("(?<![A-Za-z0-9_])(?:" + order.map(o => o.src).join("|") + ")(?![A-Za-z0-9_])", "g");
  const lowerName = profile.Name.toLowerCase();
  const labelOf = m => {
    if (m === id18) return "Id (18)";
    if (m === id15) return "Id (15)";
    if (m.toLowerCase() === lowerName) return "Name";
    const g = GENERIC_TERMS.find(t => t.toLowerCase() === m.toLowerCase());
    return g || m;
  };
  return {regex, labelOf, id18, id15};
}

/** Labels of every term found in the text. */
function termsIn(text, terms) {
  const out = [];
  if (!text) return out;
  const re = terms.regex;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const label = terms.labelOf(m[0]);
    if (!out.includes(label)) out.push(label);
  }
  re.lastIndex = 0;
  return out;
}

/** One line of text around the first match, at most SNIPPET_MAX characters. */
function snippet(value, regex) {
  const text = (value || "").replace(/\s*\r?\n\s*/g, " ");
  if (text.length <= SNIPPET_MAX) return text;
  regex.lastIndex = 0;
  const m = regex.exec(text);
  regex.lastIndex = 0;
  const idx = m ? m.index : 0;
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, start + SNIPPET_MAX);
  return (start > 0 ? "\u2026" : "") + text.slice(start, end) + (end < text.length ? "\u2026" : "");
}

/** String leaves of a metadata object: [{path, value}]. Array items are named by their "name" when they have one. */
function leaves(node, path, out) {
  if (node == null) return out;
  if (typeof node === "string") {
    if (node) out.push({path, value: node});
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => leaves(v, path + "[" + (v && typeof v === "object" && typeof v.name === "string" ? v.name : i) + "]", out));
  } else if (typeof node === "object") {
    Object.keys(node).forEach(k => leaves(node[k], path ? path + "." + k : k, out));
  }
  return out;
}

/** Matching leaves as excerpt lines "path = value". */
function matchLeaves(list, terms) {
  const found = [];
  const lines = [];
  for (const l of list) {
    const t = termsIn(l.value, terms);
    if (!t.length) continue;
    t.forEach(x => { if (!found.includes(x)) found.push(x); });
    lines.push(l.path + " = " + snippet(l.value, terms.regex));
  }
  return {terms: found, excerpt: lines.join("\n")};
}

/** Runs async tasks with a concurrency limit. */
async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({length: Math.min(size, items.length)}, worker));
  return out;
}

function asArray(v) {
  return v == null ? [] : Array.isArray(v) ? v : [v];
}
// ----- Scans (independent of the profile) -----
/**
 * Lightning page assignments by app, record type and profile (CustomApplication.profileActionOverrides).
 * They live in the app metadata, not in the profile: cloning a profile does not copy them.
 */
async function scanPages(model) {
  const apps = (await model.queryAll("SELECT Id, DeveloperName, NamespacePrefix, UiType FROM CustomApplication", true))
    .filter(a => a.UiType === "Lightning");
  // Profile names in metadata are full names (e.g. "Admin" for System Administrator): map them to Ids
  let fullNameToId = null;
  try {
    model.logSoql("-- Metadata API\nlistMetadata({type: 'Profile'})");
    const res = await sfConn.soap(sfConn.wsdl(apiVersion, "Metadata"), "listMetadata", {queries: {type: "Profile"}});
    fullNameToId = {};
    asArray(res).forEach(p => { if (p && p.fullName && p.id) fullNameToId[p.fullName] = String(p.id).slice(0, 15); });
  } catch (err) {
    console.warn("listMetadata Profile failed: matching by name", err);
  }
  model.logSoql("GET /tooling/sobjects/CustomApplication/<each Lightning app> (Metadata.profileActionOverrides)", true);
  const bodies = await compositeGet(apps.map(a => "/sobjects/CustomApplication/" + a.Id), {onProgress: model.progressOf("pages", "apps")});
  let failed = 0;
  const overrides = [];
  apps.forEach((a, i) => {
    const rec = bodies[i];
    if (!rec || !rec.Metadata) { failed++; return; }
    const appName = (a.NamespacePrefix ? a.NamespacePrefix + "__" : "") + a.DeveloperName;
    const appLabel = rec.Metadata.label || appName;
    asArray(rec.Metadata.profileActionOverrides).forEach(o => {
      if (!o || !o.profile) return;
      overrides.push({
        appId: a.Id,
        appName,
        appLabel,
        object: o.pageOrSobjectType || "",
        recordType: o.recordType || "",
        formFactor: o.formFactor || "",
        content: o.content || "",
        actionName: o.actionName || "",
        type: o.type || "",
        profile: o.profile,
      });
    });
  });
  // Lightning pages (FlexiPage) for labels and App Builder links
  const pages = {};
  const names = [...new Set(overrides.map(o => o.content).filter(Boolean))];
  try {
    for (const part of chunk(names.map(n => n.replace(/^[A-Za-z0-9]+__(?=.+)/, "")), 100)) {
      const recs = await model.queryAll("SELECT Id, DeveloperName, NamespacePrefix, MasterLabel FROM FlexiPage WHERE DeveloperName IN ('"
        + [...new Set(part)].map(n => n.replace(/'/g, "\\'")).join("','") + "')", true);
      recs.forEach(r => { pages[(r.NamespacePrefix ? r.NamespacePrefix + "__" : "") + r.DeveloperName] = {id: r.Id, label: r.MasterLabel || r.DeveloperName}; });
    }
  } catch (err) {
    console.warn("FlexiPage query failed", err);
  }
  return {overrides, fullNameToId, pages, failed, total: apps.length};
}

/** Active version of every own flow and process, with the string leaves of its metadata. */
async function scanFlows(model) {
  const defs = (await model.queryAll("SELECT Id, DeveloperName, NamespacePrefix, ActiveVersionId FROM FlowDefinition"
    + " WHERE ActiveVersionId != null", true)).filter(d => !d.NamespacePrefix);
  model.logSoql("GET /tooling/sobjects/Flow/<active version of each flow> (Metadata), " + FLOW_COMPOSITE_SIZE + " per composite call", true);
  const bodies = await compositeGet(defs.map(d => "/sobjects/Flow/" + d.ActiveVersionId),
    {size: FLOW_COMPOSITE_SIZE, onProgress: model.progressOf("flows", "flows")});
  let failed = 0;
  const items = [];
  defs.forEach((d, i) => {
    const rec = bodies[i];
    if (!rec || !rec.Metadata) { failed++; return; }
    const isProcess = rec.ProcessType === "Workflow";
    items.push({
      key: d.ActiveVersionId,
      component: isProcess ? "Process Builder" : "Flow \u00b7 " + (rec.ProcessType || ""),
      name: (rec.MasterLabel || d.DeveloperName) + " (v" + (rec.VersionNumber || "?") + ")",
      active: true,
      leaves: leaves(rec.Metadata, "", []),
      link: isProcess
        ? model.sfLink + "/lightning/setup/ProcessAutomation/home"
        : model.sfLink + "/builder_platform_interaction/flowBuilder.app?flowId=" + d.ActiveVersionId,
    });
  });
  return {items, failed, total: defs.length, what: "active flows and processes"};
}

/** Workflow rules (criteria and formula) and field updates (formula and literal value). */
async function scanWorkflow(model) {
  const [rules, updates] = await Promise.all([
    model.queryAll("SELECT Id, Name, TableEnumOrId, NamespacePrefix FROM WorkflowRule", true),
    model.queryAll("SELECT Id, Name, SourceTableEnumOrId, NamespacePrefix FROM WorkflowFieldUpdate", true),
  ]);
  const ownRules = rules.filter(r => !r.NamespacePrefix);
  const ownUpdates = updates.filter(r => !r.NamespacePrefix);
  model.logSoql("GET /tooling/sobjects/WorkflowRule/<each rule> and /tooling/sobjects/WorkflowFieldUpdate/<each update> (Metadata)", true);
  const bodies = await compositeGet(ownRules.map(r => "/sobjects/WorkflowRule/" + r.Id)
    .concat(ownUpdates.map(r => "/sobjects/WorkflowFieldUpdate/" + r.Id)));
  let failed = 0;
  const items = [];
  ownRules.forEach((r, i) => {
    const rec = bodies[i];
    if (!rec || !rec.Metadata) { failed++; return; }
    items.push({
      key: r.Id,
      component: "Workflow Rule \u00b7 " + (r.TableEnumOrId || ""),
      name: r.Name,
      active: !!rec.Metadata.active,
      leaves: leaves(rec.Metadata, "", []),
      link: model.sfLink + "/lightning/setup/WorkflowRules/page?address=%2F" + r.Id,
    });
  });
  ownUpdates.forEach((r, j) => {
    const rec = bodies[ownRules.length + j];
    if (!rec || !rec.Metadata) { failed++; return; }
    items.push({
      key: r.Id,
      component: "Field Update \u00b7 " + (r.SourceTableEnumOrId || ""),
      name: r.Name,
      active: null,
      leaves: leaves(rec.Metadata, "", []),
      link: model.sfLink + "/lightning/setup/WorkflowFieldUpdates/page?address=%2F" + r.Id,
    });
  });
  return {items, failed, total: ownRules.length + ownUpdates.length, what: "workflow rules and field updates"};
}

function describeGlobal(model) {
  return model.cached("global", () => sfConn.rest("/services/data/v" + apiVersion + "/sobjects")
    .then(res => (res && res.sobjects) || []));
}

/**
 * Records of several objects with their text fields.
 * Returns {types: [{name, label, hierarchy}], records: [{object, objectLabel, id, name, ownerId, values}], failed}
 */
async function scanTextRecords(model, objects, nameField) {
  model.logSoql("GET /sobjects/<each object>/describe (" + objects.length + " objects)");
  const describes = await compositeGet(objects.map(o => "/sobjects/" + o.name + "/describe"), {tooling: false});
  let failed = 0;
  const types = [];
  objects.forEach((o, i) => {
    const d = describes[i];
    if (!d || !d.fields) { failed++; return; }
    const textFields = d.fields.filter(f => TEXT_TYPES.includes(f.type) && !SKIP_FIELDS.includes(f.name)).map(f => f.name);
    const hierarchy = d.fields.some(f => f.name === "SetupOwnerId");
    types.push({name: o.name, label: o.label, hierarchy, textFields});
  });
  model.logSoql("SELECT Id, [SetupOwnerId,] <text fields> FROM <each object> (" + types.length + " queries)");
  const records = [];
  await pool(types, QUERY_POOL, async t => {
    const fields = ["Id"].concat(t.hierarchy ? ["SetupOwnerId"] : []).concat(t.textFields.filter(f => f !== "Id"));
    try {
      const recs = await model.queryAll("SELECT " + fields.join(", ") + " FROM " + t.name, false, false);
      recs.forEach(r => records.push({
        object: t.name,
        objectLabel: t.label,
        id: r.Id,
        name: r[nameField] || r.Name || r.Id,
        ownerId: t.hierarchy ? r.SetupOwnerId : null,
        values: t.textFields.filter(f => r[f]).map(f => ({field: f, value: String(r[f])})),
      }));
    } catch (err) {
      console.warn("Query on " + t.name + " failed", err);
      failed++;
    }
  });
  return {types, records, failed};
}

async function scanCustomSettings(model) {
  const objects = (await describeGlobal(model)).filter(s => s.customSetting);
  const res = await scanTextRecords(model, objects, "Name");
  // Ids of the custom settings, for the "Manage" link (optional)
  const defIds = {};
  const names = objects.map(o => o.name.replace(/__c$/, "").replace(/^[A-Za-z0-9]+__/, ""));
  try {
    for (const part of chunk(names, 100)) {
      const defs = await model.queryAll("SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject WHERE DeveloperName IN ('"
        + part.map(n => n.replace(/'/g, "\\'")).join("','") + "')", true);
      defs.forEach(d => { defIds[(d.NamespacePrefix ? d.NamespacePrefix + "__" : "") + d.DeveloperName + "__c"] = d.Id; });
    }
  } catch (err) {
    console.warn("Custom setting definitions could not be loaded", err);
  }
  res.records.forEach(r => {
    const defId = defIds[r.object];
    r.link = defId
      ? model.sfLink + "/lightning/setup/CustomSettings/page?address=" + encodeURIComponent("/setup/ui/listCustomSettingsData.apexp?id=" + defId.slice(0, 15))
      : model.sfLink + "/lightning/setup/CustomSettings/home";
  });
  return Object.assign(res, {total: objects.length});
}

async function scanCustomMetadata(model) {
  const objects = (await describeGlobal(model)).filter(s => /__mdt$/.test(s.name));
  const res = await scanTextRecords(model, objects, "DeveloperName");
  res.records.forEach(r => { r.link = model.sfLink + "/lightning/setup/CustomMetadata/page?address=%2F" + r.id; });
  return Object.assign(res, {total: objects.length});
}

async function scanLabels(model) {
  const recs = (await model.queryAll("SELECT Id, Name, Value, Category, NamespacePrefix FROM ExternalString", true))
    .filter(r => !r.NamespacePrefix);
  return {labels: recs.map(r => ({
    id: r.Id,
    name: r.Name,
    category: r.Category || "",
    value: r.Value || "",
    link: model.sfLink + "/lightning/setup/ExternalStrings/page?address=%2F" + r.Id,
  }))};
}

// ----- Lightning pages: match and compare -----

/** Overrides assigned to a profile: by Id through listMetadata, by name if listMetadata failed. */
function pageOverridesOf(data, profile) {
  const id15 = profile.Id.slice(0, 15);
  const lower = profile.Name.toLowerCase();
  const decode = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  return data.overrides.filter(o => (data.fullNameToId && data.fullNameToId[o.profile])
    ? data.fullNameToId[o.profile] === id15
    : decode(o.profile).toLowerCase() === lower);
}

function pageRow(model, o, data, status, destContent) {
  const page = data.pages[o.content];
  const destPage = destContent && data.pages[destContent];
  const recordType = o.recordType ? o.recordType.replace(/^[^.]+\./, "") : "All";
  return {
    key: [o.appId, o.object, o.recordType, o.formFactor, o.actionName, o.type, status || ""].join("|"),
    app: o.appLabel,
    object: o.object === "standard-home" ? "Home" : o.object,
    recordType,
    formFactor: FORM_FACTOR[o.formFactor] || (o.formFactor || "All"),
    page: page ? page.label + " (" + o.content + ")" : o.content,
    destPage: destContent ? (destPage ? destPage.label + " (" + destContent + ")" : destContent) : "",
    actionType: [o.actionName, o.type].filter(Boolean).join(" \u00b7 "),
    status: status ? PAGE_STATUS[status] : "",
    appLink: model.sfLink + "/lightning/setup/NavigationMenus/home",
    pageLink: page ? model.sfLink + "/visualEditor/appBuilder.app?id=" + page.id : "",
  };
}

function matchPages(model, data, profile) {
  const sortRows = rows => rows.sort((a, b) => a.app.localeCompare(b.app) || a.object.localeCompare(b.object)
    || a.recordType.localeCompare(b.recordType) || a.formFactor.localeCompare(b.formFactor));
  const failed = data.failed ? " " + data.failed + " apps could not be read and were skipped." : "";
  const byName = data.fullNameToId ? "" : " Profile Ids could not be read (listMetadata): assignments matched by profile name.";
  const src = pageOverridesOf(data, profile);
  const dest = model.st.compareMode && model.st.compareProfile;
  if (!dest) {
    return {
      rows: sortRows(src.map(o => pageRow(model, o, data))),
      note: data.total + " Lightning apps scanned. Assignments by App, Record Type and Profile are stored in the app, not in the profile:"
        + " cloning a profile does not copy them (Lightning App Builder \u203a Activation). Org and app defaults do not depend on the profile and are not listed."
        + failed + byName,
    };
  }
  const keyOf = o => [o.appId, o.object, o.recordType, o.formFactor, o.actionName, o.type].join("|");
  const target = pageOverridesOf(data, dest);
  const destByKey = {};
  target.forEach(o => { destByKey[keyOf(o)] = o; });
  const srcKeys = {};
  const rows = [];
  src.forEach(o => {
    const k = keyOf(o);
    srcKeys[k] = true;
    const d = destByKey[k];
    if (!d) rows.push(pageRow(model, o, data, "missing"));
    else if (d.content !== o.content) rows.push(pageRow(model, o, data, "different", d.content));
  });
  if (model.st.showOnlyInDest) {
    target.forEach(o => { if (!srcKeys[keyOf(o)]) rows.push(pageRow(model, o, data, "onlyDest")); });
  }
  const same = src.filter(o => destByKey[keyOf(o)] && destByKey[keyOf(o)].content === o.content).length;
  return {
    rows: sortRows(rows),
    note: profile.Name + " \u2192 " + dest.Name + ": " + src.length + " assignments in origin, " + target.length + " in destination, "
      + same + " identical (hidden). Replicate the missing ones in Lightning App Builder \u203a Activation \u203a App, Record Type, and Profile."
      + failed + byName,
  };
}
function activeText(active) {
  return active === true ? "Yes" : active === false ? "No" : "\u2014";
}

function failedNote(failed, what) {
  return failed ? " " + failed + " " + what + " could not be read and were skipped." : "";
}

// ----- Matchers (pure: cached scan data + terms -> section) -----

function matchValidation({rules, failed}, terms) {
  const rows = [];
  rules.forEach(r => {
    const found = termsIn(r.formula, terms);
    if (!found.length) return;
    rows.push({key: r.id, component: r.object, name: r.name, active: r.active, terms: found,
      excerpt: matchLines(r.formula, terms.regex).map(m => m.text).join("\n"), link: r.link});
  });
  rows.sort((a, b) => a.component.localeCompare(b.component) || a.name.localeCompare(b.name));
  return {rows, note: "Formulas of " + rules.length + " validation rules scanned. References inside formula comments are also listed."
    + failedNote(failed, "rules")};
}

function matchCode({files, failedTypes}, terms) {
  const rows = [];
  files.forEach(f => {
    matchLines(f.source, terms.regex).forEach(m => {
      rows.push({key: f.link + "#" + f.name + ":" + m.line, component: f.type, name: f.name + ":" + m.line, active: null,
        terms: termsIn(m.text, terms), excerpt: m.text, link: f.link});
    });
  });
  rows.sort((a, b) => a.component.localeCompare(b.component) || a.name.localeCompare(b.name, undefined, {numeric: true}));
  return {rows, note: files.length + " own files scanned (LWC JavaScript, Aura markup, Visualforce pages and components). "
    + "Apex and references inside Lightning Pages are not scanned (page assignments: see the Lightning Pages tab). References inside comments are also listed."
    + (failedTypes.length ? " Not scanned: " + failedTypes.join(", ") + "." : "")};
}

function matchMetadataItems({items, failed, total, what}, terms) {
  const rows = [];
  items.forEach(it => {
    const m = matchLeaves(it.leaves, terms);
    if (!m.terms.length) return;
    rows.push({key: it.key, component: it.component, name: it.name, active: it.active, terms: m.terms, excerpt: m.excerpt, link: it.link});
  });
  rows.sort((a, b) => a.component.localeCompare(b.component) || a.name.localeCompare(b.name));
  return {rows, note: "Metadata of " + total + " " + what + " scanned (own components only)." + failedNote(failed, what)};
}

function matchTextRecords({records}, terms, profile, ownerCheck) {
  const rows = [];
  records.forEach(r => {
    const found = [];
    const lines = [];
    if (ownerCheck && r.ownerId && r.ownerId.slice(0, 15) === profile.Id.slice(0, 15)) {
      found.push("Owner (hierarchy)");
      lines.push("SetupOwnerId = " + r.ownerId + " (profile-level values, not inherited by a clone)");
      r.values.filter(v => v.field !== "Name").forEach(v => lines.push(v.field + " = " + snippet(v.value, terms.regex)));
    }
    r.values.forEach(v => {
      const t = termsIn(v.value, terms);
      if (!t.length) return;
      t.forEach(x => { if (!found.includes(x)) found.push(x); });
      const line = v.field + " = " + snippet(v.value, terms.regex);
      if (!lines.includes(line)) lines.push(line);
    });
    if (!found.length) return;
    rows.push({key: r.id, component: r.objectLabel + " (" + r.object + ")", name: r.name, active: null,
      terms: found, excerpt: lines.join("\n"), link: r.link});
  });
  rows.sort((a, b) => a.component.localeCompare(b.component) || a.name.localeCompare(b.name));
  return rows;
}

function matchCustomSettings(data, terms, profile) {
  const rows = matchTextRecords(data, terms, profile, true);
  const hierarchy = data.types.filter(t => t.hierarchy).length;
  return {rows, note: data.total + " custom settings scanned (" + hierarchy + " hierarchy). Profile-level records of hierarchy settings"
    + " are listed as \u201cOwner (hierarchy)\u201d: a cloned profile does not inherit them. Text values containing the profile are also listed."
    + failedNote(data.failed, "custom settings")};
}

function matchCustomMetadata(data, terms, profile) {
  const rows = matchTextRecords(data, terms, profile, false);
  return {rows, note: data.total + " custom metadata types scanned (" + data.records.length + " records, text fields only)."
    + failedNote(data.failed, "custom metadata types")};
}

function matchLabels({labels}, terms) {
  const rows = [];
  labels.forEach(l => {
    const found = termsIn(l.value, terms);
    if (!found.length) return;
    rows.push({key: l.id, component: l.category ? "Custom Label \u00b7 " + l.category : "Custom Label", name: l.name, active: null,
      terms: found, excerpt: snippet(l.value, terms.regex), link: l.link});
  });
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return {rows, note: labels.length + " own custom labels scanned (default language value)."};
}
// ----- Loading -----

function terms(model) {
  return buildTerms(model.selected, model.st.generic);
}

function comparing(model) {
  return model.st.compareMode && !!model.st.compareProfile;
}

/** Each tab: org-wide scan (cached) + match against the selected profile. */
function loadTabs(model, tabs) {
  const profile = model.selected;
  if (!profile) return Promise.resolve();
  const t = terms(model);
  const loadSeq = model.loadSeq;
  const st = model.st;
  const runs = tabs.map(id => {
    const tab = profileType.tabs.find(x => x.id === id);
    const seq = st.tabSeq[id] = (st.tabSeq[id] || 0) + 1;
    const alive = () => model.loadSeq === loadSeq && model.st === st && st.tabSeq[id] === seq;
    model.setSection(id, {status: "loading", rows: [], error: "", note: "", progress: null});
    return model.cached(tab.cacheKey, () => tab.scan(model))
      .then(data => {
        if (!alive()) return;
        const res = tab.match(data, t, profile, model);
        model.setSection(id, Object.assign({status: "done", error: "", progress: null}, res));
      })
      .catch(err => {
        console.error(err);
        if (!alive()) return;
        model.setSection(id, {status: "error", error: tab.error + ": " + err.message, progress: null});
      });
  });
  return model.withSpinner(Promise.all(runs));
}

// ----- Tabs -----

function ResultTable({rows, regex}) {
  return h("table", {className: "slds-table slds-table_cell-buffer slds-table_bordered slds-table_striped wc-table"},
    h("thead", {}, h("tr", {className: "slds-line-height_reset"},
      ["Component / Object", "Name", "Active", "Term", "Excerpt", "Setup"].map(t => h("th", {key: t}, t)))),
    h("tbody", {}, rows.map(r => h("tr", {key: r.key},
      h("td", {className: "wc-wrap"}, r.component),
      h("td", {className: "wc-wrap"}, r.link
        ? h("a", {href: r.link, target: "_blank", rel: "noopener noreferrer"}, r.name)
        : h("span", {}, r.name)),
      h("td", {}, r.active === null
        ? h("span", {className: "wc-sub"}, "—")
        : h(Badge, {className: r.active ? "wc-badge-on" : "wc-badge-off", text: r.active ? "Active" : "Inactive"})),
      h("td", {}, r.terms.map(t => h("span", {key: t, className: "wc-via"},
        h(Badge, {className: t === "Owner (hierarchy)" ? "wc-badge-warn" : /^Id/.test(t) || t === "Name" ? "wc-badge-profile" : "wc-badge-psg", text: t})))),
      h("td", {className: "wc-wrap"}, h("pre", {className: "wc-excerpt"}, h(MarkAll, {text: r.excerpt, regex}))),
      h("td", {}, r.link && h("a", {href: r.link, target: "_blank", rel: "noopener noreferrer"}, "Open ↗"))
    ))));
}

const STATUS_BADGE = {
  [PAGE_STATUS.missing]: "wc-badge-error",
  [PAGE_STATUS.different]: "wc-badge-warn",
  [PAGE_STATUS.onlyDest]: "wc-badge-off",
};

function PagesTable({rows, comparing}) {
  const headers = (comparing ? ["Status"] : []).concat(["App", "Object", "Record Type", "Form factor", "Lightning Page"],
    comparing ? ["Destination page"] : [], ["Type", "Links"]);
  return h("table", {className: "slds-table slds-table_cell-buffer slds-table_bordered slds-table_striped wc-table"},
    h("thead", {}, h("tr", {className: "slds-line-height_reset"}, headers.map(t => h("th", {key: t}, t)))),
    h("tbody", {}, rows.map(r => h("tr", {key: r.key},
      comparing && h("td", {}, h(Badge, {className: STATUS_BADGE[r.status] || "wc-badge-off", text: r.status})),
      h("td", {className: "wc-wrap"}, r.app),
      h("td", {}, r.object),
      h("td", {}, r.recordType === "All" ? h("span", {className: "wc-sub"}, "All") : r.recordType),
      h("td", {}, r.formFactor),
      h("td", {className: "wc-wrap"}, h(ExtLink, {href: r.pageLink, text: r.page})),
      comparing && h("td", {className: "wc-wrap"}, r.destPage || h("span", {className: "wc-sub"}, "—")),
      h("td", {className: "wc-sub"}, r.actionType),
      h("td", {className: "wc-links"},
        h("a", {href: r.appLink, target: "_blank", rel: "noopener noreferrer", title: "App Manager"}, "App ↗"),
        r.pageLink && h("a", {href: r.pageLink, target: "_blank", rel: "noopener noreferrer", title: "Lightning App Builder (Activation)"}, "Page ↗"))
    ))));
}

/** Tab with the common columns (component, name, active, term, excerpt). */
function resultTab(id, label, cacheKey, scan, match, error, loadingText, emptyText) {
  return {
    id, label, cacheKey, scan, match, error, loadingText,
    placeholder: "Filter by component, name, term or excerpt",
    emptyText: () => emptyText,
    searchText: r => r.component + " " + r.name + " " + r.terms.join(" ") + " " + r.excerpt,
    table: rows => ({header: COLUMNS, rows: rows.map(r => [r.component, r.name, activeText(r.active), r.terms.join(", "), r.excerpt, r.link])}),
    render: (rows, model) => h(ResultTable, {rows, regex: terms(model).regex}),
  };
}

const pagesTab = {
  id: "pages",
  label: "Lightning Pages",
  cacheKey: "pages",
  scan: model => scanPages(model),
  match: (data, t, profile, model) => matchPages(model, data, profile),
  error: "Error loading Lightning page assignments",
  loadingText: "Reading Lightning page assignments of the apps…",
  placeholder: "Filter by app, object, record type or page",
  emptyText: model => (comparing(model)
    ? "No differences: " + model.st.compareProfile.Name + " has every Lightning page assignment of " + model.selected.Name + "."
    : "No Lightning pages are assigned to this profile."),
  searchText: r => [r.app, r.object, r.recordType, r.formFactor, r.page, r.destPage, r.actionType, r.status].join(" "),
  table: (rows, model) => {
    if (comparing(model)) {
      return {
        header: ["Status"].concat(PAGE_COLUMNS.slice(0, 5), ["Destination page"], PAGE_COLUMNS.slice(5)),
        rows: rows.map(r => [r.status, r.app, r.object, r.recordType, r.formFactor, r.page, r.destPage, r.actionType, r.pageLink]),
        title: "Lightning page assignments: " + model.selected.Name + " → " + model.st.compareProfile.Name,
      };
    }
    return {header: PAGE_COLUMNS, rows: rows.map(r => [r.app, r.object, r.recordType, r.formFactor, r.page, r.actionType, r.pageLink])};
  },
  /** Rows in the common columns (for "Copy all tabs"). */
  commonRows: rows => rows.map(r => [
    r.app + " · " + r.object,
    r.page,
    "—",
    r.status || "Assigned",
    "Record Type: " + r.recordType + " · Form factor: " + r.formFactor + " · " + r.actionType
      + (r.destPage ? " · Destination page: " + r.destPage : ""),
    r.pageLink,
  ]),
  render: (rows, model) => h(PagesTable, {rows, comparing: comparing(model)}),
};

export const profileType = {
  id: "profile",
  label: "Profile",
  noun: "profile",
  emptyHint: "Search and select a profile to find the logic and the Lightning page assignments that depend on it.",
  search: {
    label: "Search profile",
    compareLabel: "Destination profile",
    placeholder: "Part of the profile name",
    noun: "profiles",
    soql: like => "SELECT Id, Name, UserLicense.Name FROM Profile WHERE Name LIKE " + like + " ORDER BY Name",
    title: p => p.Name,
    sub: p => ["", ((p.UserLicense && p.UserLicense.Name) || "") + " · Profile"],
  },
  tabs: [
    resultTab("validation", "Validation Rules", "vr", model => scanValidationRules(model.scanCtx()), matchValidation,
      "Error loading validation rules (Tooling API)", "Scanning validation rules…", "No validation rules reference this profile."),
    resultTab("code", "Code", "code", model => scanCode(model.scanCtx()), matchCode,
      "Error loading code", "Scanning LWC, Aura and Visualforce code…", "No LWC, Aura or Visualforce code references this profile."),
    pagesTab,
    resultTab("flows", "Flows", "flows", scanFlows, matchMetadataItems, "Error loading flows (Tooling API)",
      "Reading the metadata of active flows (the slowest tab)…", "No active flows or processes reference this profile."),
    resultTab("workflow", "Workflow", "workflow", scanWorkflow, matchMetadataItems, "Error loading workflow rules (Tooling API)",
      "Reading workflow rules and field updates…", "No workflow rules or field updates reference this profile."),
    resultTab("customSettings", "Custom Settings", "cs", scanCustomSettings, matchCustomSettings, "Error loading custom settings",
      "Reading custom settings…", "No custom settings have values for this profile or reference it."),
    resultTab("customMetadata", "Custom Metadata", "cmt", scanCustomMetadata, matchCustomMetadata, "Error loading custom metadata",
      "Reading custom metadata records…", "No custom metadata records reference this profile."),
    resultTab("labels", "Custom Labels", "labels", scanLabels, matchLabels, "Error loading custom labels (Tooling API)",
      "Reading custom labels…", "No custom labels reference this profile."),
  ],
  initState: () => ({generic: false, compareMode: false, compareProfile: null, showOnlyInDest: false, tabSeq: {}}),
  selectState: () => ({}),
  fileKey: p => p.Name.replace(/[^A-Za-z0-9_-]+/g, "_"),
  header: (p, model) => ({
    title: p.Name,
    link: model.sfLink + "/lightning/setup/EnhancedProfiles/page?address=%2F" + p.Id,
    lines: [h("p", {key: "terms", className: "slds-text-body_small slds-text-color_weak"},
      "Searching: name ", h("code", {}, p.Name), " (any case) · Id ", h("code", {}, p.Id.slice(0, 15)),
      " · ", h("code", {}, p.Id),
      (p.UserLicense && p.UserLicense.Name) ? " · " + p.UserLicense.Name : "")],
  }),
  load(model) {
    return loadTabs(model, profileType.tabs.map(t => t.id));
  },
  /** Options under the search box. */
  searchOptions: model => h("div", {className: "slds-m-top_x-small"},
    h(Checkbox, {id: "wp-generic", checked: model.st.generic,
      onChange: e => {
        model.st.generic = e.target.checked;
        if (model.selected) loadTabs(model, profileType.tabs.map(t => t.id).filter(t => t !== "pages"));
        else model.didUpdate();
      },
      label: "Show generic references (" + GENERIC_TERMS.join(", ") + ")",
      title: "Also list logic that depends on the profile without naming it"})),
  /** Compare bar of the Lightning Pages tab. ui.Search: the shell's search component. */
  beforeToolbar: (model, tab, ui) => {
    if (tab !== "pages") return null;
    const st = model.st;
    const reloadPages = () => { model.didUpdate(); if (model.selected) loadTabs(model, ["pages"]); };
    return h("div", {className: "wc-compare"},
      h(Checkbox, {id: "wp-compare", checked: st.compareMode, onChange: e => { st.compareMode = e.target.checked; reloadPages(); },
        label: "Compare with another profile",
        title: "List the assignments of " + model.selected.Name + " that the destination profile lacks"}),
      st.compareMode && h("div", {className: "wc-compare-body"},
        h(ui.Search, {model, which: "compare", label: profileType.search.compareLabel}),
        st.compareProfile && h("p", {className: "slds-text-body_small slds-m-top_x-small"},
          h("b", {}, model.selected.Name), " → ", h("b", {}, st.compareProfile.Name)),
        h(Checkbox, {id: "wp-only-dest", checked: st.showOnlyInDest, onChange: e => { st.showOnlyInDest = e.target.checked; reloadPages(); },
          label: "Also show assignments only in destination"})));
  },
  compareSelected: model => model.st.compareProfile,
  pickCompare(model, p) {
    model.st.compareProfile = p;
    model.didUpdate();
    loadTabs(model, ["pages"]);
  },
  /** "Copy all tabs": every tab in the common columns, with a Type column. */
  copyAll(model) {
    const rows = [];
    profileType.tabs.forEach(t => {
      const tabRows = model.filteredRows(t.id);
      const common = t.commonRows ? t.commonRows(tabRows) : t.table(tabRows, model).rows;
      common.forEach(r => rows.push([t.label].concat(r)));
    });
    copyTable(["Type"].concat(COLUMNS), rows, "Where is Profile: " + model.selected.Name
      + (comparing(model) ? " (Lightning Pages compared with " + model.st.compareProfile.Name + ")" : ""));
  },
};
