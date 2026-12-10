/* global React */
// Shared scan engine and UI helpers for the "Where is" tool (where-is.js and its where-is-type-*.js types).
// The scans are independent of what is searched: callers cache the returned promises per session.
import {sfConn, apiVersion} from "./inspector.js";

export const COMPOSITE_SIZE = 25;
export const MATCH_MAX = 200;

export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? "\"" + s.replace(/"/g, "\"\"") + "\"" : s;
}

export function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Lines of a source that match the regex: [{line, text}]. */
export function matchLines(source, regex) {
  const out = [];
  if (!source) return out;
  regex.lastIndex = 0;
  if (!regex.test(source)) return out;
  source.split(/\r?\n/).forEach((text, i) => {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      const t = text.trim();
      out.push({line: i + 1, text: t.length > MATCH_MAX ? t.slice(0, MATCH_MAX) + "…" : t});
    }
  });
  regex.lastIndex = 0;
  return out;
}

/** Highlights every match of the regex (global) in the text. React 15: always returns an element. */
export function MarkAll({text, regex}) {
  const h = React.createElement;
  text = text || "";
  const parts = [];
  let last = 0;
  let m;
  regex.lastIndex = 0;
  while ((m = regex.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(h("mark", {key: "m" + m.index}, m[0]));
    last = m.index + m[0].length;
    if (m[0].length === 0) regex.lastIndex++;
  }
  regex.lastIndex = 0;
  if (last < text.length) parts.push(text.slice(last));
  return h("span", {}, ...parts);
}

/**
 * GET several resources through the Composite API, `size` per call (max 25 subrequests).
 * paths: resource paths relative to /services/data/vXX[/tooling], e.g. "/sobjects/Flow/<Id>".
 * Returns the bodies in the same order (null when a subrequest failed).
 * onProgress(done, total), optional: called before the first call and after each call.
 */
export async function compositeGet(paths, {tooling = true, size = COMPOSITE_SIZE, onProgress} = {}) {
  const base = "/services/data/v" + apiVersion + (tooling ? "/tooling" : "");
  const out = [];
  if (onProgress) onProgress(0, paths.length);
  for (const part of chunk(paths, size)) {
    const res = await sfConn.rest(base + "/composite", {method: "POST", body: {
      allOrNone: false,
      compositeRequest: part.map((p, i) => ({method: "GET", referenceId: "r" + i, url: base + p})),
    }});
    const subs = (res && res.compositeResponse) || [];
    part.forEach((p, i) => {
      const sub = subs.find(x => x.referenceId === "r" + i);
      out.push(sub && sub.httpStatusCode === 200 ? sub.body : null);
    });
    if (onProgress) onProgress(out.length, paths.length);
  }
  return out;
}

/**
 * All validation rules with their formula.
 * ctx: {sfLink, queryAll(soql, tooling), logSoql(text, tooling)}
 * Metadata can only be read one record at a time: each rule is retrieved as a record (25 per composite call).
 */
export async function scanValidationRules(ctx) {
  const list = await ctx.queryAll("SELECT Id, ValidationName, Active, ErrorMessage, NamespacePrefix,"
    + " EntityDefinition.QualifiedApiName FROM ValidationRule", true);
  // Composite allows 25 subrequests but only 5 queries: retrieve each rule as a record instead
  ctx.logSoql("GET /tooling/sobjects/ValidationRule/<each rule> (Metadata.errorConditionFormula)", true);
  const bodies = await compositeGet(list.map(r => "/sobjects/ValidationRule/" + r.Id));
  let failed = 0;
  const rules = list.map((r, i) => {
    const rec = bodies[i];
    let formula;
    if (rec && rec.Metadata) formula = rec.Metadata.errorConditionFormula || "";
    else failed++;
    const object = (r.EntityDefinition && r.EntityDefinition.QualifiedApiName) || "";
    return {
      id: r.Id,
      name: r.ValidationName,
      namespace: r.NamespacePrefix || "",
      object,
      active: !!r.Active,
      errorMessage: r.ErrorMessage || "",
      formula,
      link: ctx.sfLink + "/lightning/setup/ObjectManager/" + encodeURIComponent(object)
        + "/ValidationRules/" + r.Id + "/view",
    };
  });
  return {rules, failed};
}

/**
 * Own source files of LWC (JavaScript), Aura (component/application markup) and Visualforce.
 * ctx: {sfLink, queryAll(soql, tooling)}
 */
export async function scanCode(ctx) {
  const setup = ctx.sfLink + "/lightning/setup/";
  const sources = [
    {type: "LWC", tooling: true,
      soql: "SELECT Id, FilePath, Source, LightningComponentBundleId, LightningComponentBundle.NamespacePrefix"
        + " FROM LightningComponentResource WHERE FilePath LIKE 'lwc/%.js'",
      map: r => ({ns: r.LightningComponentBundle && r.LightningComponentBundle.NamespacePrefix,
        name: (r.FilePath || "").replace(/^lwc\//, ""), source: r.Source,
        link: setup + "LightningComponentBundles/page?address=%2F" + r.LightningComponentBundleId})},
    {type: "Aura", tooling: true,
      soql: "SELECT Id, DefType, Source, AuraDefinitionBundleId, AuraDefinitionBundle.DeveloperName,"
        + " AuraDefinitionBundle.NamespacePrefix FROM AuraDefinition WHERE DefType IN ('COMPONENT', 'APPLICATION')",
      map: r => ({ns: r.AuraDefinitionBundle && r.AuraDefinitionBundle.NamespacePrefix,
        name: ((r.AuraDefinitionBundle && r.AuraDefinitionBundle.DeveloperName) || r.AuraDefinitionBundleId)
          + (r.DefType === "APPLICATION" ? ".app" : ".cmp"), source: r.Source,
        link: setup + "LightningComponentBundles/page?address=%2F" + r.AuraDefinitionBundleId})},
    {type: "VF Page", tooling: false,
      soql: "SELECT Id, Name, Markup FROM ApexPage WHERE NamespacePrefix = null",
      map: r => ({name: r.Name, source: r.Markup, link: setup + "ApexPages/page?address=%2F" + r.Id})},
    {type: "VF Component", tooling: false,
      soql: "SELECT Id, Name, Markup FROM ApexComponent WHERE NamespacePrefix = null",
      map: r => ({name: r.Name, source: r.Markup, link: setup + "ApexComponents/page?address=%2F" + r.Id})},
  ];
  const failedTypes = [];
  const results = await Promise.all(sources.map(src => ctx.queryAll(src.soql, src.tooling)
    .then(recs => recs.map(src.map).filter(f => !f.ns).map(f => Object.assign(f, {type: src.type})))
    .catch(err => { console.warn(src.type + " scan failed", err); failedTypes.push(src.type + " (" + err.message + ")"); return []; })));
  if (failedTypes.length === sources.length) throw new Error(failedTypes.join("; "));
  return {files: [].concat(...results), failedTypes};
}

/**
 * Copies a table to the clipboard as tab-separated text (Excel) and as an HTML table (Confluence).
 * title, optional: first line of the text and a bold paragraph before the HTML table.
 */
export function copyTable(header, rows, title) {
  const clean = v => (v == null ? "" : String(v)).replace(/[\t\r\n]+/g, " ");
  const esc = v => (v == null ? "" : String(v)).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = [header].concat(rows);
  const tsv = (title ? clean(title) + "\r\n" : "") + lines.map(line => line.map(clean).join("\t")).join("\r\n");
  const html = (title ? "<p><b>" + esc(title) + "</b></p>" : "") + "<table><thead><tr>" + header.map(c => "<th>" + esc(c) + "</th>").join("") + "</tr></thead><tbody>"
    + rows.map(r => "<tr>" + r.map(c => "<td>" + esc(c).replace(/\r?\n/g, "<br>") + "</td>").join("") + "</tr>").join("")
    + "</tbody></table>";
  // Same technique as utils.copyToClipboard: the copy event lets us set several formats.
  const temp = document.createElement("input");
  temp.value = "temp";
  temp.addEventListener("copy", e => {
    e.clipboardData.setData("text/plain", tsv);
    e.clipboardData.setData("text/html", html);
    e.preventDefault();
  });
  document.body.appendChild(temp);
  try {
    temp.select();
    document.execCommand("copy");
  } finally {
    document.body.removeChild(temp);
  }
}

// ----- Shared helpers for the "Where is" types -----

export function escapeLike(text) {
  return text.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export function apiNameOf(ns, name) {
  return ns ? ns + "__" + name : name;
}

export function formatDate(value) {
  if (!value) return "";
  const d = new Date(value);
  return isNaN(d.getTime()) ? value : d.toLocaleDateString();
}

export function emptySection() {
  return {status: "idle", rows: [], error: "", note: "", progress: null};
}

/** Highlights the first occurrence of query in text. React 15: always returns an element. */
export function Mark({text, query}) {
  const h = React.createElement;
  text = text || "";
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (i < 0) return h("span", {}, text);
  return h("span", {},
    text.slice(0, i),
    h("mark", {}, text.slice(i, i + query.length)),
    text.slice(i + query.length));
}

export function Badge({className, text}) {
  return React.createElement("span", {className: "slds-badge " + className}, text);
}

/** Link to row.link, plain text when there is none. */
export function LinkCell({row, text}) {
  const h = React.createElement;
  return row.link
    ? h("a", {href: row.link, target: "_blank", rel: "noopener noreferrer"}, text)
    : h("span", {}, text);
}

/** Link to href, a dash when there is none. */
export function ExtLink({href, text}) {
  const h = React.createElement;
  return href
    ? h("a", {href, target: "_blank", rel: "noopener noreferrer"}, text)
    : h("span", {className: "wc-sub"}, "\u2014");
}

export function Table({headers, children}) {
  const h = React.createElement;
  return h("table", {className: "slds-table slds-table_cell-buffer slds-table_bordered slds-table_striped wc-table"},
    h("thead", {}, h("tr", {className: "slds-line-height_reset"}, headers.map((t, i) => h("th", {key: i}, t)))),
    h("tbody", {}, children));
}

export function Checkbox({id, checked, onChange, label, title}) {
  const h = React.createElement;
  return h("div", {className: "slds-checkbox"},
    h("input", {type: "checkbox", id, checked, onChange}),
    h("label", {className: "slds-checkbox__label", htmlFor: id, title},
      h("span", {className: "slds-checkbox_faux"}),
      h("span", {className: "slds-form-element__label"}, label)));
}
