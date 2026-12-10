/* global React */
// "Where is" type: Custom Permission. Who has it (profiles, permission sets, groups, users) and where it is used.
import {escapeRegex, matchLines, MarkAll, scanValidationRules, scanCode, apiNameOf, Badge, LinkCell, Table} from "./where-is-scan.js";
import {accessState, loadAccess, loadUsage, accessTabs, usageTab} from "./where-is-access.js";

const h = React.createElement;
const PERMISSION_PREFIX = "\\$Permission\\.";
const LWC_PREFIX = "@salesforce/customPermission/";

/** Regex for "<prefix><CP API name>" not followed by another identifier character. */
function cpRegex(prefixPattern, apiName, global) {
  return new RegExp(prefixPattern + escapeRegex(apiName) + "(?![A-Za-z0-9_])", global ? "gi" : "i");
}

function apiOf(cp) {
  return apiNameOf(cp.NamespacePrefix, cp.DeveloperName);
}

async function loadValidation(model, cp, alive) {
  try {
    const {rules, failed} = await model.cached("vr", () => scanValidationRules(model.scanCtx()));
    if (!alive()) return;
    const regex = cpRegex(PERMISSION_PREFIX, apiOf(cp));
    // Inside its own package a namespaced CP can be referenced without prefix
    const bareRegex = cp.NamespacePrefix ? cpRegex(PERMISSION_PREFIX, cp.DeveloperName) : null;
    const rows = rules.filter(r => r.formula
      && (regex.test(r.formula) || (bareRegex && r.namespace === cp.NamespacePrefix && bareRegex.test(r.formula))))
      .sort((a, b) => a.object.localeCompare(b.object) || a.name.localeCompare(b.name));
    model.setSection("validation", {status: "done", rows, error: "", failed, total: rules.length});
  } catch (err) {
    console.error(err);
    if (!alive()) return;
    model.setSection("validation", {status: "error", error: "Error loading validation rules (Tooling API): " + err.message});
  }
}

async function loadCode(model, cp, alive) {
  try {
    const {files, failedTypes} = await model.cached("code", () => scanCode(model.scanCtx()));
    if (!alive()) return;
    const lwc = cpRegex(LWC_PREFIX, apiOf(cp));
    const perm = cpRegex(PERMISSION_PREFIX, apiOf(cp));
    const rows = [];
    for (const f of files) {
      matchLines(f.source, f.type === "LWC" ? lwc : perm).forEach(m => {
        rows.push({id: f.link + "#" + f.name + ":" + m.line, type: f.type, name: f.name, line: m.line, text: m.text, link: f.link});
      });
    }
    rows.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name) || a.line - b.line);
    model.setSection("code", {status: "done", rows, error: "", failedTypes, total: files.length});
  } catch (err) {
    console.error(err);
    if (!alive()) return;
    model.setSection("code", {status: "error", error: "Error loading code: " + err.message});
  }
}

const validationTab = {
  id: "validation",
  label: "Validation Rules",
  placeholder: "Filter by object, rule or message",
  loadingText: "Scanning validation rules…",
  emptyText: () => "No validation rules reference this custom permission.",
  notes: (section, model) => ["Formulas of " + (section.total || 0) + " validation rules scanned for $Permission." + apiOf(model.selected)
    + ". References inside formula comments are also listed."
    + (section.failed ? " " + section.failed + " rules could not be read and were skipped." : "")],
  baseRows: (rows, model) => (model.st.activeRulesOnly ? rows.filter(r => r.active) : rows),
  searchText: r => r.object + " " + r.name + " " + r.errorMessage,
  toolbar: model => [h("div", {key: "active", className: "slds-checkbox"},
    h("input", {type: "checkbox", id: "wc-active-rules", checked: model.st.activeRulesOnly,
      onChange: e => { model.st.activeRulesOnly = e.target.checked; model.didUpdate(); }}),
    h("label", {className: "slds-checkbox__label", htmlFor: "wc-active-rules"},
      h("span", {className: "slds-checkbox_faux"}),
      h("span", {className: "slds-form-element__label"}, "Active rules only")))],
  table: rows => ({header: ["Object", "Rule", "Active", "Error message", "Formula"],
    rows: rows.map(r => [r.object, r.name, r.active ? "Yes" : "No", r.errorMessage, r.formula])}),
  render: (rows, model) => {
    const regex = cpRegex(PERMISSION_PREFIX, apiOf(model.selected), true);
    const trs = [];
    rows.forEach(r => {
      const open = !!model.st.expanded[r.id];
      trs.push(h("tr", {key: r.id},
        h("td", {}, h("button", {
          className: "slds-button wc-expand",
          title: open ? "Hide formula" : "Show formula",
          onClick: () => { model.st.expanded[r.id] = !open; model.didUpdate(); },
        }, open ? "▾" : "▸")),
        h("td", {}, r.object),
        h("td", {}, h(LinkCell, {row: r, text: r.name})),
        h("td", {}, h(Badge, {className: r.active ? "wc-badge-on" : "wc-badge-off", text: r.active ? "Active" : "Inactive"})),
        h("td", {className: "wc-wrap"}, r.errorMessage)));
      if (open) {
        trs.push(h("tr", {key: r.id + "-f", className: "wc-formula-row"},
          h("td", {colSpan: 5}, h("pre", {className: "wc-formula"}, h(MarkAll, {text: r.formula, regex})))));
      }
    });
    return h(Table, {headers: ["", "Object", "Rule", "Active", "Error message"]}, trs);
  },
};

const codeTab = {
  id: "code",
  label: "Code",
  placeholder: "Filter by type, name or code",
  loadingText: "Scanning LWC, Aura and Visualforce code…",
  emptyText: () => "No LWC, Aura or Visualforce code references this custom permission.",
  notes: section => [(section.total || 0) + " own files scanned (LWC JavaScript, Aura markup, Visualforce pages and components). "
    + "Apex is not scanned. References inside comments are also listed."
    + (section.failedTypes && section.failedTypes.length ? " Not scanned: " + section.failedTypes.join(", ") + "." : "")],
  searchText: r => r.type + " " + r.name + " " + r.text,
  table: rows => ({header: ["Type", "Name", "Line", "Match"], rows: rows.map(r => [r.type, r.name, r.line, r.text])}),
  render: (rows, model) => {
    const lwc = cpRegex(LWC_PREFIX, apiOf(model.selected), true);
    const perm = cpRegex(PERMISSION_PREFIX, apiOf(model.selected), true);
    return h(Table, {headers: ["Type", "Name", "Line", "Match"]},
      rows.map(r => h("tr", {key: r.id},
        h("td", {}, r.type),
        h("td", {}, h(LinkCell, {row: r, text: r.name})),
        h("td", {}, r.line),
        h("td", {className: "wc-wrap"}, h("code", {}, h(MarkAll, {text: r.text, regex: r.type === "LWC" ? lwc : perm}))))));
  },
};

export const cpType = {
  id: "cp",
  label: "Custom Permission",
  noun: "custom permission",
  emptyHint: "Search and select a custom permission to see where it is assigned and used.",
  search: {
    label: "Search custom permission",
    placeholder: "Part of the label or API name",
    noun: "custom permissions",
    soql: like => "SELECT Id, DeveloperName, MasterLabel, NamespacePrefix, Description"
      + " FROM CustomPermission WHERE MasterLabel LIKE " + like + " OR DeveloperName LIKE " + like + " ORDER BY MasterLabel",
    title: cp => cp.MasterLabel,
    sub: cp => [apiOf(cp), " · Custom Permission"],
  },
  tabs: accessTabs({noun: "custom permission", grants: "Grants CP"}).concat([
    validationTab,
    codeTab,
    usageTab({note: "Only references that Salesforce tracks as dependencies are shown. $Permission in validation rules and references in code "
      + "are usually not tracked: see the Validation Rules and Code tabs. Apex (FeatureManagement.checkPermission) is not scanned."}),
  ]),
  initState: () => Object.assign(accessState(), {activeRulesOnly: false, expanded: {}}),
  selectState: () => Object.assign(accessState(), {activeRulesOnly: false, expanded: {}}),
  fileKey: cp => cp.DeveloperName,
  header: (cp, model) => ({
    title: cp.MasterLabel,
    link: model.sfLink + "/lightning/setup/CustomPermissions/page?address=%2F" + cp.Id,
    lines: [
      h("p", {key: "api", className: "slds-text-body_small slds-text-color_weak"}, h("code", {}, apiOf(cp)), " · Custom Permission"),
      cp.Description && h("p", {key: "desc", className: "slds-text-body_small slds-m-top_xx-small"}, cp.Description),
    ],
  }),
  load(model, cp, alive) {
    return Promise.all([
      loadAccess(model, "CustomPermission", cp.Id, alive),
      loadUsage(model, cp.Id, alive),
      loadValidation(model, cp, alive),
      loadCode(model, cp, alive),
    ]);
  },
};
