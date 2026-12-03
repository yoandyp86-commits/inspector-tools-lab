/* global React ReactDOM */
import {sfConn, apiVersion} from "./inspector.js";
import {PageHeader} from "./components/PageHeader.js";
import {UserInfoModel, copyToClipboard} from "./utils.js";
import {chunk, csvCell, escapeRegex, matchLines, MarkAll, compositeGet, copyTable,
  scanValidationRules, scanCode} from "./where-is-scan.js";
/* global initButton */

let h = React.createElement;
const SEARCH_LIMIT = 50;
const FLOW_COMPOSITE_SIZE = 10;   // flow metadata can be large: fewer flows per composite call
const QUERY_POOL = 4;             // parallel queries for custom settings / custom metadata
const SNIPPET_MAX = 200;
const TEXT_TYPES = ["string", "textarea", "picklist", "multipicklist", "url", "email", "phone", "combobox"];
const SKIP_FIELDS = ["Language", "NamespacePrefix", "QualifiedApiName", "Label"];

const TABS = [
  {id: "validation", label: "Validation Rules"},
  {id: "code", label: "Code"},
  {id: "pages", label: "Lightning Pages"},
  {id: "flows", label: "Flows"},
  {id: "workflow", label: "Workflow"},
  {id: "customSettings", label: "Custom Settings"},
  {id: "customMetadata", label: "Custom Metadata"},
  {id: "labels", label: "Custom Labels"},
];
const SECTION_IDS = TABS.map(t => t.id);
const GENERIC_TERMS = ["$User.ProfileId", "$Profile.Name", "$Profile.Id", "Profile.Name", "ProfileId"];
const COLUMNS = ["Component / Object", "Name", "Active", "Term", "Excerpt", "Setup link"];
const PAGE_COLUMNS = ["App", "Object", "Record Type", "Form factor", "Lightning Page", "Type", "Page link"];
const FORM_FACTOR = {Large: "Desktop", Medium: "Tablet", Small: "Phone"};
const PAGE_STATUS = {missing: "Missing in destination", different: "Different page", onlyDest: "Only in destination"};

function escapeLike(text) {
  return text.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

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

function emptySection() {
  return {status: "idle", rows: [], error: "", note: "", progress: null};
}

function emptySearch() {
  return {results: [], query: "", done: false, hasMore: false, visible: false, seq: 0};
}

class Model {
  constructor(sfHost) {
    this.reactCallback = null;
    this.sfHost = sfHost;
    this.sfLink = "https://" + sfHost;
    this.orgName = sfHost.split(".")[0]?.toUpperCase() || "";
    this.spinnerCount = 0;
    this.title = "Where is Profile";
    this.errorMessages = [];

    // Profile searches: "main" (profile to analyse, origin when comparing) and "compare" (destination)
    this.searches = {main: emptySearch(), compare: emptySearch()};

    // Selected profile and its results
    this.selectedProfile = null;   // {Id, Name, UserLicense}
    this.generic = false;          // also search generic profile references
    this.compareMode = false;      // Lightning Pages: compare with a destination profile
    this.compareProfile = null;
    this.showOnlyInDest = false;
    this.tabSeq = {};              // ignores results of a previous load, per tab
    this.activeTab = "validation";
    this.soqlLog = [];
    // Org-wide scans, independent of the selected profile: loaded once per session
    this.cache = {};
    this.resetResults();

    this.userInfoModel = new UserInfoModel((promise) => {
      this.spinnerCount++;
      promise
        .then(() => { this.spinnerCount--; this.didUpdate(); })
        .catch(err => {
          console.error(err);
          this.errorMessages.push("Error retrieving user info: " + err.message);
          this.spinnerCount--;
          this.didUpdate();
        })
        .catch(err => console.log("error handling failed", err));
    });
  }

  resetResults() {
    this.sections = {};
    this.filters = {};
    SECTION_IDS.forEach(id => { this.sections[id] = emptySection(); this.filters[id] = ""; });
  }

  didUpdate(cb) {
    if (this.reactCallback) { this.reactCallback(cb); }
  }

  spinFor(actionName, promise, cb) {
    this.spinnerCount++;
    return promise
      .then(res => { this.spinnerCount--; cb(res); this.didUpdate(); })
      .catch(err => {
        console.error(err);
        this.errorMessages.push("Error " + actionName + ": " + err.message);
        this.spinnerCount--;
        this.didUpdate();
      });
  }

  // ----- Queries -----

  logSoql(soql, tooling) {
    const entry = (tooling ? "-- Tooling API\n" : "") + soql;
    if (!this.soqlLog.includes(entry)) this.soqlLog.push(entry);
  }

  async queryAll(soql, tooling = false, log = true) {
    if (log) this.logSoql(soql, tooling);
    let url = "/services/data/v" + apiVersion + (tooling ? "/tooling" : "") + "/query/?q=" + encodeURIComponent(soql);
    const out = [];
    while (url) {
      const res = await sfConn.rest(url);
      out.push(...(res.records || []));
      url = res.nextRecordsUrl || null;
    }
    return out;
  }

  scanCtx() {
    return {sfLink: this.sfLink, queryAll: (soql, tooling) => this.queryAll(soql, tooling), logSoql: (t, tooling) => this.logSoql(t, tooling)};
  }

  /** Caches the promise of an org-wide scan for the session (cleared on error, to allow a retry). */
  cached(key, fn) {
    if (!this.cache[key]) {
      this.cache[key] = fn();
      this.cache[key].catch(() => { this.cache[key] = null; });
    }
    return this.cache[key];
  }

  /** Progress callback for a scan: shown in the tab while it is loading. */
  progressOf(tab, what) {
    return (done, total) => {
      const s = this.sections[tab];
      if (s.status !== "loading") return;
      this.setSection(tab, {progress: {done, total, what}});
    };
  }

  // ----- Search -----

  runSearch(which, query) {
    query = query.trim();
    if (!query) return;
    const st = this.searches[which];
    const soql = "SELECT Id, Name, UserLicense.Name FROM Profile WHERE Name LIKE '%" + escapeLike(query) + "%'"
      + " ORDER BY Name LIMIT " + (SEARCH_LIMIT + 1);
    const seq = ++st.seq;
    this.errorMessages = [];
    this.didUpdate();
    const promise = sfConn.rest("/services/data/v" + apiVersion + "/query/?q=" + encodeURIComponent(soql));
    this.spinFor("searching profiles", promise, (res) => {
      if (seq !== st.seq) return;
      const rows = res.records || [];
      st.hasMore = rows.length > SEARCH_LIMIT;
      st.results = rows.slice(0, SEARCH_LIMIT);
      st.query = query;
      st.done = true;
      st.visible = true;
    });
  }

  showResults(which) { this.searches[which].visible = true; this.didUpdate(); }
  hideResults(which) { this.searches[which].visible = false; this.didUpdate(); }

  pickProfile(which, profile) {
    this.searches[which].visible = false;
    if (which === "compare") {
      this.compareProfile = profile;
      this.didUpdate();
      this.loadTabs(["pages"]);
      return;
    }
    this.selectedProfile = profile;
    this.errorMessages = [];
    this.resetResults();
    this.didUpdate();
    this.loadTabs(SECTION_IDS);
  }

  setGeneric(value) {
    this.generic = value;
    if (this.selectedProfile) this.loadTabs(SECTION_IDS.filter(t => t !== "pages"));
    else this.didUpdate();
  }

  setCompareMode(value) {
    this.compareMode = value;
    this.didUpdate();
    if (this.selectedProfile) this.loadTabs(["pages"]);
  }

  setShowOnlyInDest(value) {
    this.showOnlyInDest = value;
    this.didUpdate();
    if (this.selectedProfile) this.loadTabs(["pages"]);
  }

  setTab(id) { this.activeTab = id; this.didUpdate(); }

  setSection(name, patch) {
    this.sections[name] = Object.assign({}, this.sections[name], patch);
    this.didUpdate();
  }

  terms() {
    return buildTerms(this.selectedProfile, this.generic);
  }

  // ----- Loading -----

  /** Each tab: org-wide scan (cached) + match against the selected profile. */
  tabDef(tab) {
    const c = (key, fn) => () => this.cached(key, fn);
    switch (tab) {
      case "validation": return {scan: c("vr", () => scanValidationRules(this.scanCtx())), match: matchValidation, error: "Error loading validation rules (Tooling API)"};
      case "code": return {scan: c("code", () => scanCode(this.scanCtx())), match: matchCode, error: "Error loading code"};
      case "pages": return {scan: c("pages", () => this.scanPages()), match: (d, t, p) => this.matchPages(d, p), error: "Error loading Lightning page assignments"};
      case "flows": return {scan: c("flows", () => this.scanFlows()), match: matchMetadataItems, error: "Error loading flows (Tooling API)"};
      case "workflow": return {scan: c("workflow", () => this.scanWorkflow()), match: matchMetadataItems, error: "Error loading workflow rules (Tooling API)"};
      case "customSettings": return {scan: c("cs", () => this.scanCustomSettings()), match: matchCustomSettings, error: "Error loading custom settings"};
      case "customMetadata": return {scan: c("cmt", () => this.scanCustomMetadata()), match: matchCustomMetadata, error: "Error loading custom metadata"};
      case "labels": return {scan: c("labels", () => this.scanLabels()), match: matchLabels, error: "Error loading custom labels (Tooling API)"};
      default: throw new Error("Unknown tab " + tab);
    }
  }

  async loadTabs(tabs) {
    const profile = this.selectedProfile;
    if (!profile) return;
    const terms = buildTerms(profile, this.generic);
    this.spinnerCount++;
    const runs = tabs.map(tab => {
      const seq = this.tabSeq[tab] = (this.tabSeq[tab] || 0) + 1;
      const alive = () => this.tabSeq[tab] === seq;
      const def = this.tabDef(tab);
      this.sections[tab] = Object.assign(emptySection(), {status: "loading"});
      return def.scan()
        .then(data => {
          if (!alive()) return;
          const res = def.match(data, terms, profile);
          this.setSection(tab, Object.assign({status: "done", error: "", progress: null}, res));
        })
        .catch(err => {
          console.error(err);
          if (!alive()) return;
          this.setSection(tab, {status: "error", error: def.error + ": " + err.message, progress: null});
        });
    });
    this.didUpdate();
    try {
      await Promise.all(runs);
    } finally {
      this.spinnerCount--;
      this.didUpdate();
    }
  }

  // ----- Scans (independent of the profile) -----

  /**
   * Lightning page assignments by app, record type and profile (CustomApplication.profileActionOverrides).
   * They live in the app metadata, not in the profile: cloning a profile does not copy them.
   */
  async scanPages() {
    const apps = (await this.queryAll("SELECT Id, DeveloperName, NamespacePrefix, UiType FROM CustomApplication", true))
      .filter(a => a.UiType === "Lightning");
    // Profile names in metadata are full names (e.g. "Admin" for System Administrator): map them to Ids
    let fullNameToId = null;
    try {
      this.logSoql("-- Metadata API\nlistMetadata({type: 'Profile'})");
      const res = await sfConn.soap(sfConn.wsdl(apiVersion, "Metadata"), "listMetadata", {queries: {type: "Profile"}});
      fullNameToId = {};
      asArray(res).forEach(p => { if (p && p.fullName && p.id) fullNameToId[p.fullName] = String(p.id).slice(0, 15); });
    } catch (err) {
      console.warn("listMetadata Profile failed: matching by name", err);
    }
    this.logSoql("GET /tooling/sobjects/CustomApplication/<each Lightning app> (Metadata.profileActionOverrides)", true);
    const bodies = await compositeGet(apps.map(a => "/sobjects/CustomApplication/" + a.Id), {onProgress: this.progressOf("pages", "apps")});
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
        const recs = await this.queryAll("SELECT Id, DeveloperName, NamespacePrefix, MasterLabel FROM FlexiPage WHERE DeveloperName IN ('"
          + [...new Set(part)].map(n => n.replace(/'/g, "\\'")).join("','") + "')", true);
        recs.forEach(r => { pages[(r.NamespacePrefix ? r.NamespacePrefix + "__" : "") + r.DeveloperName] = {id: r.Id, label: r.MasterLabel || r.DeveloperName}; });
      }
    } catch (err) {
      console.warn("FlexiPage query failed", err);
    }
    return {overrides, fullNameToId, pages, failed, total: apps.length};
  }

  /** Active version of every own flow and process, with the string leaves of its metadata. */
  async scanFlows() {
    const defs = (await this.queryAll("SELECT Id, DeveloperName, NamespacePrefix, ActiveVersionId FROM FlowDefinition"
      + " WHERE ActiveVersionId != null", true)).filter(d => !d.NamespacePrefix);
    this.logSoql("GET /tooling/sobjects/Flow/<active version of each flow> (Metadata), " + FLOW_COMPOSITE_SIZE + " per composite call", true);
    const bodies = await compositeGet(defs.map(d => "/sobjects/Flow/" + d.ActiveVersionId),
      {size: FLOW_COMPOSITE_SIZE, onProgress: this.progressOf("flows", "flows")});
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
          ? this.sfLink + "/lightning/setup/ProcessAutomation/home"
          : this.sfLink + "/builder_platform_interaction/flowBuilder.app?flowId=" + d.ActiveVersionId,
      });
    });
    return {items, failed, total: defs.length, what: "active flows and processes"};
  }

  /** Workflow rules (criteria and formula) and field updates (formula and literal value). */
  async scanWorkflow() {
    const [rules, updates] = await Promise.all([
      this.queryAll("SELECT Id, Name, TableEnumOrId, NamespacePrefix FROM WorkflowRule", true),
      this.queryAll("SELECT Id, Name, SourceTableEnumOrId, NamespacePrefix FROM WorkflowFieldUpdate", true),
    ]);
    const ownRules = rules.filter(r => !r.NamespacePrefix);
    const ownUpdates = updates.filter(r => !r.NamespacePrefix);
    this.logSoql("GET /tooling/sobjects/WorkflowRule/<each rule> and /tooling/sobjects/WorkflowFieldUpdate/<each update> (Metadata)", true);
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
        link: this.sfLink + "/lightning/setup/WorkflowRules/page?address=%2F" + r.Id,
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
        link: this.sfLink + "/lightning/setup/WorkflowFieldUpdates/page?address=%2F" + r.Id,
      });
    });
    return {items, failed, total: ownRules.length + ownUpdates.length, what: "workflow rules and field updates"};
  }

  describeGlobal() {
    return this.cached("global", () => sfConn.rest("/services/data/v" + apiVersion + "/sobjects")
      .then(res => (res && res.sobjects) || []));
  }

  /**
   * Records of several objects with their text fields.
   * Returns {types: [{name, label, hierarchy}], records: [{object, objectLabel, id, name, ownerId, values}], failed}
   */
  async scanTextRecords(objects, nameField) {
    this.logSoql("GET /sobjects/<each object>/describe (" + objects.length + " objects)");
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
    this.logSoql("SELECT Id, [SetupOwnerId,] <text fields> FROM <each object> (" + types.length + " queries)");
    const records = [];
    await pool(types, QUERY_POOL, async t => {
      const fields = ["Id"].concat(t.hierarchy ? ["SetupOwnerId"] : []).concat(t.textFields.filter(f => f !== "Id"));
      try {
        const recs = await this.queryAll("SELECT " + fields.join(", ") + " FROM " + t.name, false, false);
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

  async scanCustomSettings() {
    const objects = (await this.describeGlobal()).filter(s => s.customSetting);
    const res = await this.scanTextRecords(objects, "Name");
    // Ids of the custom settings, for the "Manage" link (optional)
    const defIds = {};
    const names = objects.map(o => o.name.replace(/__c$/, "").replace(/^[A-Za-z0-9]+__/, ""));
    try {
      for (const part of chunk(names, 100)) {
        const defs = await this.queryAll("SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject WHERE DeveloperName IN ('"
          + part.map(n => n.replace(/'/g, "\\'")).join("','") + "')", true);
        defs.forEach(d => { defIds[(d.NamespacePrefix ? d.NamespacePrefix + "__" : "") + d.DeveloperName + "__c"] = d.Id; });
      }
    } catch (err) {
      console.warn("Custom setting definitions could not be loaded", err);
    }
    res.records.forEach(r => {
      const defId = defIds[r.object];
      r.link = defId
        ? this.sfLink + "/lightning/setup/CustomSettings/page?address=" + encodeURIComponent("/setup/ui/listCustomSettingsData.apexp?id=" + defId.slice(0, 15))
        : this.sfLink + "/lightning/setup/CustomSettings/home";
    });
    return Object.assign(res, {total: objects.length});
  }

  async scanCustomMetadata() {
    const objects = (await this.describeGlobal()).filter(s => /__mdt$/.test(s.name));
    const res = await this.scanTextRecords(objects, "DeveloperName");
    res.records.forEach(r => { r.link = this.sfLink + "/lightning/setup/CustomMetadata/page?address=%2F" + r.id; });
    return Object.assign(res, {total: objects.length});
  }

  async scanLabels() {
    const recs = (await this.queryAll("SELECT Id, Name, Value, Category, NamespacePrefix FROM ExternalString", true))
      .filter(r => !r.NamespacePrefix);
    return {labels: recs.map(r => ({
      id: r.Id,
      name: r.Name,
      category: r.Category || "",
      value: r.Value || "",
      link: this.sfLink + "/lightning/setup/ExternalStrings/page?address=%2F" + r.Id,
    }))};
  }

  // ----- Lightning pages: match and compare -----

  /** Overrides assigned to a profile: by Id through listMetadata, by name if listMetadata failed. */
  pageOverridesOf(data, profile) {
    const id15 = profile.Id.slice(0, 15);
    const lower = profile.Name.toLowerCase();
    const decode = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };
    return data.overrides.filter(o => (data.fullNameToId && data.fullNameToId[o.profile])
      ? data.fullNameToId[o.profile] === id15
      : decode(o.profile).toLowerCase() === lower);
  }

  pageRow(o, data, status, destContent) {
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
      appLink: this.sfLink + "/lightning/setup/NavigationMenus/home",
      pageLink: page ? this.sfLink + "/visualEditor/appBuilder.app?id=" + page.id : "",
    };
  }

  matchPages(data, profile) {
    const sortRows = rows => rows.sort((a, b) => a.app.localeCompare(b.app) || a.object.localeCompare(b.object)
      || a.recordType.localeCompare(b.recordType) || a.formFactor.localeCompare(b.formFactor));
    const failed = data.failed ? " " + data.failed + " apps could not be read and were skipped." : "";
    const byName = data.fullNameToId ? "" : " Profile Ids could not be read (listMetadata): assignments matched by profile name.";
    const src = this.pageOverridesOf(data, profile);
    const dest = this.compareMode && this.compareProfile;
    if (!dest) {
      return {
        rows: sortRows(src.map(o => this.pageRow(o, data))),
        note: data.total + " Lightning apps scanned. Assignments by App, Record Type and Profile are stored in the app, not in the profile:"
          + " cloning a profile does not copy them (Lightning App Builder \u203a Activation). Org and app defaults do not depend on the profile and are not listed."
          + failed + byName,
      };
    }
    const keyOf = o => [o.appId, o.object, o.recordType, o.formFactor, o.actionName, o.type].join("|");
    const target = this.pageOverridesOf(data, dest);
    const destByKey = {};
    target.forEach(o => { destByKey[keyOf(o)] = o; });
    const srcKeys = {};
    const rows = [];
    src.forEach(o => {
      const k = keyOf(o);
      srcKeys[k] = true;
      const d = destByKey[k];
      if (!d) rows.push(this.pageRow(o, data, "missing"));
      else if (d.content !== o.content) rows.push(this.pageRow(o, data, "different", d.content));
    });
    if (this.showOnlyInDest) {
      target.forEach(o => { if (!srcKeys[keyOf(o)]) rows.push(this.pageRow(o, data, "onlyDest")); });
    }
    const same = src.filter(o => destByKey[keyOf(o)] && destByKey[keyOf(o)].content === o.content).length;
    return {
      rows: sortRows(rows),
      note: profile.Name + " \u2192 " + dest.Name + ": " + src.length + " assignments in origin, " + target.length + " in destination, "
        + same + " identical (hidden). Replicate the missing ones in Lightning App Builder \u203a Activation \u203a App, Record Type, and Profile."
        + failed + byName,
    };
  }

  // ----- Filtering and export -----

  searchText(tab, r) {
    if (tab === "pages") return [r.app, r.object, r.recordType, r.formFactor, r.page, r.destPage, r.actionType, r.status].join(" ");
    return r.component + " " + r.name + " " + r.terms.join(" ") + " " + r.excerpt;
  }

  filteredRows(tab) {
    const f = this.filters[tab].trim().toLowerCase();
    const rows = this.sections[tab].rows;
    if (!f) return rows;
    return rows.filter(r => this.searchText(tab, r).toLowerCase().includes(f));
  }

  comparing() {
    return this.compareMode && !!this.compareProfile;
  }

  /** {header, rows, title} of a tab, as shown. */
  tableOf(tab) {
    const rows = this.filteredRows(tab);
    if (tab === "pages") {
      if (this.comparing()) {
        return {
          header: ["Status"].concat(PAGE_COLUMNS.slice(0, 5), ["Destination page"], PAGE_COLUMNS.slice(5)),
          rows: rows.map(r => [r.status, r.app, r.object, r.recordType, r.formFactor, r.page, r.destPage, r.actionType, r.pageLink]),
          title: "Lightning page assignments: " + this.selectedProfile.Name + " \u2192 " + this.compareProfile.Name,
        };
      }
      return {header: PAGE_COLUMNS, rows: rows.map(r => [r.app, r.object, r.recordType, r.formFactor, r.page, r.actionType, r.pageLink])};
    }
    return {header: COLUMNS, rows: rows.map(r => [r.component, r.name, activeText(r.active), r.terms.join(", "), r.excerpt, r.link])};
  }

  /** Rows of a tab in the common columns (for "Copy all tabs"). */
  commonRows(tab) {
    if (tab !== "pages") return this.tableOf(tab).rows;
    return this.filteredRows(tab).map(r => [
      r.app + " \u00b7 " + r.object,
      r.page,
      "\u2014",
      r.status || "Assigned",
      "Record Type: " + r.recordType + " \u00b7 Form factor: " + r.formFactor + " \u00b7 " + r.actionType
        + (r.destPage ? " \u00b7 Destination page: " + r.destPage : ""),
      r.pageLink,
    ]);
  }

  copyTab() {
    const t = this.tableOf(this.activeTab);
    copyTable(t.header, t.rows, t.title);
  }

  copyAll() {
    const rows = [];
    TABS.forEach(t => this.commonRows(t.id).forEach(r => rows.push([t.label].concat(r))));
    copyTable(["Type"].concat(COLUMNS), rows, "Where is Profile: " + this.selectedProfile.Name
      + (this.comparing() ? " (Lightning Pages compared with " + this.compareProfile.Name + ")" : ""));
  }

  exportCsv() {
    const p = this.selectedProfile;
    if (!p) return;
    const t = this.tableOf(this.activeTab);
    const text = [t.header].concat(t.rows).map(line => line.map(csvCell).join(",")).join("\r\n");
    const blob = new Blob(["\uFEFF" + text], {type: "text/csv;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "where-is-profile_" + p.Name.replace(/[^A-Za-z0-9_-]+/g, "_") + "_" + this.activeTab + ".csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  copySoql() {
    if (!this.soqlLog.length) return;
    copyToClipboard(this.soqlLog.join(";\n\n") + ";");
  }

  tabCount(tab) {
    const s = this.sections[tab];
    if (s.status === "loading") return "\u2026";
    if (s.status === "error") return "!";
    if (s.status === "idle") return "";
    return String(s.rows.length);
  }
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

// ----- UI -----

function Mark({text, query}) {
  // React 15: functional components must return an element, never a bare string.
  text = text || "";
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (i < 0) return h("span", {}, text);
  return h("span", {},
    text.slice(0, i),
    h("mark", {}, text.slice(i, i + query.length)),
    text.slice(i + query.length));
}

function Badge({className, text}) {
  return h("span", {className: "slds-badge " + className}, text);
}

function ExtLink({href, text}) {
  return href
    ? h("a", {href, target: "_blank", rel: "noopener noreferrer"}, text)
    : h("span", {className: "wc-sub"}, "\u2014");
}

/** Profile autocomplete. props.which: "main" or "compare". */
class ProfileSearch extends React.Component {
  constructor(props) {
    super(props);
    this.state = {query: "", activeIndex: -1};
    this.onChange = this.onChange.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
    this.onSearch = this.onSearch.bind(this);
    this.listEl = null;
    this.setListEl = (el) => { this.listEl = el; };
  }

  componentWillReceiveProps() {
    this.setState({activeIndex: -1});
  }

  onChange(e) { this.setState({query: e.target.value}); }

  onSearch() {
    this.setState({activeIndex: -1});
    this.props.model.runSearch(this.props.which, this.state.query);
  }

  pick(p) {
    this.setState({activeIndex: -1});
    this.props.model.pickProfile(this.props.which, p);
  }

  moveActive(index) {
    this.setState({activeIndex: index}, () => {
      const item = this.listEl && this.listEl.children[index];
      if (item && item.scrollIntoView) item.scrollIntoView({block: "nearest"});
    });
  }

  onKeyDown(e) {
    const {model, which} = this.props;
    const st = model.searches[which];
    const {activeIndex} = this.state;
    const results = st.visible ? st.results : [];
    if (e.key === "ArrowDown" && results.length) {
      e.preventDefault();
      this.moveActive(Math.min(activeIndex + 1, results.length - 1));
    } else if (e.key === "ArrowUp" && results.length) {
      e.preventDefault();
      this.moveActive(Math.max(activeIndex - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (activeIndex >= 0 && results[activeIndex]) {
        this.pick(results[activeIndex]);
      } else {
        this.onSearch();
      }
    } else if (e.key === "Escape") {
      model.hideResults(which);
    }
  }

  render() {
    const {model, which, label} = this.props;
    const st = model.searches[which];
    const selected = which === "compare" ? model.compareProfile : model.selectedProfile;
    const {query, activeIndex} = this.state;
    const canSearch = query.trim().length > 0 && model.spinnerCount === 0;
    return h("div", {className: "wc-search-wrapper"},
      h("div", {className: "slds-form-element"},
        h("label", {className: "slds-form-element__label"}, label),
        h("div", {className: "wc-search-row"},
          h("div", {className: "slds-form-element__control slds-input-has-icon slds-input-has-icon_left wc-search-input"},
            h("svg", {className: "slds-icon slds-input__icon slds-input__icon_left slds-icon-text-default", viewBox: "0 0 520 520"},
              h("use", {xlinkHref: "symbols.svg#search"})),
            h("input", {
              type: "search",
              className: "slds-input",
              placeholder: "Part of the profile name",
              value: query,
              autoFocus: which === "main",
              onChange: this.onChange,
              onKeyDown: this.onKeyDown,
            })
          ),
          h("button", {
            className: "slds-button slds-button_brand",
            disabled: !canSearch,
            onClick: this.onSearch,
          }, "Search")
        )
      ),
      st.visible && st.done && h("div", {className: "wc-results"},
        st.results.length === 0
          ? h("div", {className: "wc-result-item wc-sub"}, "No profiles match \u00ab" + st.query + "\u00bb")
          : h("div", {ref: this.setListEl},
            st.results.map((p, idx) =>
              h("div", {
                key: p.Id,
                className: "wc-result-item" + (idx === activeIndex ? " wc-active" : "")
                  + (selected && selected.Id === p.Id ? " wc-selected" : ""),
                onClick: () => this.pick(p),
              },
              h("div", {}, h(Mark, {text: p.Name, query: st.query})),
              h("div", {className: "wc-sub"}, ((p.UserLicense && p.UserLicense.Name) || "") + " \u00b7 Profile")
              )
            )
          ),
        st.hasMore && h("div", {className: "wc-result-item wc-sub wc-more"},
          "Showing the first " + SEARCH_LIMIT + " results, refine the search.")
      )
    );
  }
}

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
        ? h("span", {className: "wc-sub"}, "\u2014")
        : h(Badge, {className: r.active ? "wc-badge-on" : "wc-badge-off", text: r.active ? "Active" : "Inactive"})),
      h("td", {}, r.terms.map(t => h("span", {key: t, className: "wc-via"},
        h(Badge, {className: t === "Owner (hierarchy)" ? "wc-badge-warn" : /^Id/.test(t) || t === "Name" ? "wc-badge-profile" : "wc-badge-psg", text: t})))),
      h("td", {className: "wc-wrap"}, h("pre", {className: "wc-excerpt"}, h(MarkAll, {text: r.excerpt, regex}))),
      h("td", {}, r.link && h("a", {href: r.link, target: "_blank", rel: "noopener noreferrer"}, "Open \u2197"))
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
      comparing && h("td", {className: "wc-wrap"}, r.destPage || h("span", {className: "wc-sub"}, "\u2014")),
      h("td", {className: "wc-sub"}, r.actionType),
      h("td", {className: "wc-links"},
        h("a", {href: r.appLink, target: "_blank", rel: "noopener noreferrer", title: "App Manager"}, "App \u2197"),
        r.pageLink && h("a", {href: r.pageLink, target: "_blank", rel: "noopener noreferrer", title: "Lightning App Builder (Activation)"}, "Page \u2197"))
    ))));
}

function Checkbox({id, checked, onChange, label, title}) {
  return h("div", {className: "slds-checkbox"},
    h("input", {type: "checkbox", id, checked, onChange}),
    h("label", {className: "slds-checkbox__label", htmlFor: id, title},
      h("span", {className: "slds-checkbox_faux"}),
      h("span", {className: "slds-form-element__label"}, label)));
}

const LOADING_TEXT = {
  validation: "Scanning validation rules\u2026",
  code: "Scanning LWC, Aura and Visualforce code\u2026",
  pages: "Reading Lightning page assignments of the apps\u2026",
  flows: "Reading the metadata of active flows (the slowest tab)\u2026",
  workflow: "Reading workflow rules and field updates\u2026",
  customSettings: "Reading custom settings\u2026",
  customMetadata: "Reading custom metadata records\u2026",
  labels: "Reading custom labels\u2026",
};

const EMPTY_TEXT = {
  validation: "No validation rules reference this profile.",
  code: "No LWC, Aura or Visualforce code references this profile.",
  pages: "No Lightning pages are assigned to this profile.",
  flows: "No active flows or processes reference this profile.",
  workflow: "No workflow rules or field updates reference this profile.",
  customSettings: "No custom settings have values for this profile or reference it.",
  customMetadata: "No custom metadata records reference this profile.",
  labels: "No custom labels reference this profile.",
};

class App extends React.Component {
  constructor(props) {
    super(props);
    this.model = this.props.vm;
    this.onFilter = this.onFilter.bind(this);
    this.onGeneric = this.onGeneric.bind(this);
    this.onCompare = this.onCompare.bind(this);
    this.onOnlyDest = this.onOnlyDest.bind(this);
  }

  onFilter(e) { this.model.filters[this.model.activeTab] = e.target.value; this.model.didUpdate(); }
  onGeneric(e) { this.model.setGeneric(e.target.checked); }
  onCompare(e) { this.model.setCompareMode(e.target.checked); }
  onOnlyDest(e) { this.model.setShowOnlyInDest(e.target.checked); }

  renderTabs() {
    const model = this.model;
    return h("div", {className: "slds-tabs_default"},
      h("ul", {className: "slds-tabs_default__nav wc-tabs-nav", role: "tablist"},
        TABS.map(t => {
          const count = model.tabCount(t.id);
          return h("li", {
            key: t.id,
            className: "slds-tabs_default__item" + (model.activeTab === t.id ? " slds-is-active" : ""),
            role: "presentation",
          },
          h("a", {
            className: "slds-tabs_default__link",
            href: "#",
            role: "tab",
            onClick: (e) => { e.preventDefault(); model.setTab(t.id); },
          }, t.label + (count ? " (" + count + ")" : "")));
        })
      )
    );
  }

  renderCompareBar() {
    const model = this.model;
    return h("div", {className: "wc-compare"},
      h(Checkbox, {id: "wp-compare", checked: model.compareMode, onChange: this.onCompare,
        label: "Compare with another profile",
        title: "List the assignments of " + model.selectedProfile.Name + " that the destination profile lacks"}),
      model.compareMode && h("div", {className: "wc-compare-body"},
        h(ProfileSearch, {model, which: "compare", label: "Destination profile"}),
        model.compareProfile && h("p", {className: "slds-text-body_small slds-m-top_x-small"},
          h("b", {}, model.selectedProfile.Name), " \u2192 ", h("b", {}, model.compareProfile.Name)),
        h(Checkbox, {id: "wp-only-dest", checked: model.showOnlyInDest, onChange: this.onOnlyDest,
          label: "Also show assignments only in destination"}))
    );
  }

  renderToolbar(tab, rows) {
    const model = this.model;
    return h("div", {className: "wc-toolbar"},
      h("input", {
        type: "search",
        className: "slds-input wc-filter-input",
        placeholder: tab === "pages" ? "Filter by app, object, record type or page" : "Filter by component, name, term or excerpt",
        value: model.filters[tab],
        onChange: this.onFilter,
      }),
      h("div", {className: "wc-toolbar-spacer"}),
      h("button", {
        className: "slds-button slds-button_neutral",
        disabled: rows.length === 0,
        onClick: () => model.copyTab(),
        title: "Copy the visible rows of this tab as a table (paste into Excel or Confluence)",
      }, "Copy table"),
      h("button", {
        className: "slds-button slds-button_neutral",
        disabled: model.spinnerCount > 0,
        onClick: () => model.copyAll(),
        title: "Copy the rows of all tabs as one table, with a Type column",
      }, "Copy all tabs"),
      h("button", {
        className: "slds-button slds-button_neutral",
        disabled: rows.length === 0,
        onClick: () => model.exportCsv(),
        title: "Download the visible rows of this tab as CSV",
      }, "Export tab CSV"),
      h("button", {
        className: "slds-button slds-button_neutral",
        disabled: model.soqlLog.length === 0,
        onClick: () => model.copySoql(),
        title: "Copy the SOQL queries and API calls used to the clipboard",
      }, "Copy SOQL")
    );
  }

  renderLoading(tab, section) {
    const p = section.progress;
    if (!p || !p.total) return h("div", {className: "wc-empty"}, LOADING_TEXT[tab]);
    const pct = Math.round(p.done * 100 / p.total);
    return h("div", {className: "wc-empty"},
      h("div", {}, LOADING_TEXT[tab] + " " + p.done + " of " + p.total + " " + p.what),
      h("div", {className: "slds-progress-bar wc-progress", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": pct},
        h("span", {className: "slds-progress-bar__value", style: {width: pct + "%"}})));
  }

  renderTabBody(tab, rows) {
    const model = this.model;
    const section = model.sections[tab];
    if (section.status === "loading") return this.renderLoading(tab, section);
    if (section.status === "error") {
      return h("div", {className: "slds-notify slds-notify_alert slds-theme_error", role: "alert"}, section.error);
    }
    const comparing = tab === "pages" && model.comparing();
    const empty = comparing
      ? "No differences: " + model.compareProfile.Name + " has every Lightning page assignment of " + model.selectedProfile.Name + "."
      : EMPTY_TEXT[tab];
    return h("div", {},
      section.note && h("div", {className: "wc-note"}, section.note),
      section.rows.length === 0 && h("div", {className: "wc-empty"}, empty),
      section.rows.length > 0 && rows.length === 0 && h("div", {className: "wc-empty"}, "No rows match the filter."),
      rows.length > 0 && (tab === "pages"
        ? h(PagesTable, {rows, comparing})
        : h(ResultTable, {rows, regex: model.terms().regex}))
    );
  }

  render() {
    const model = this.model;
    document.title = model.title;
    const p = model.selectedProfile;
    const tab = model.activeTab;
    const rows = p ? model.filteredRows(tab) : [];
    const main = model.searches.main;
    return h("div", {},
      h(PageHeader, {
        pageTitle: "Where is Profile",
        orgName: model.orgName,
        sfLink: model.sfLink,
        sfHost: model.sfHost,
        spinnerCount: model.spinnerCount,
        ...model.userInfoModel.getProps()
      }),
      h("div", {className: "slds-m-top_xx-large sfir-page-container"},
        h("div", {className: "slds-card slds-m-around_medium", style: {flex: "1 1 0", display: "flex", flexDirection: "column", minHeight: 0}},
          h("div", {className: "slds-card__header slds-p-horizontal_small slds-p-top_small"},
            h(ProfileSearch, {model, which: "main", label: "Search profile"}),
            h("div", {className: "slds-m-top_x-small"},
              h(Checkbox, {id: "wp-generic", checked: model.generic, onChange: this.onGeneric,
                label: "Show generic references (" + GENERIC_TERMS.join(", ") + ")",
                title: "Also list logic that depends on the profile without naming it"}))
          ),
          h("div", {className: "slds-card__body slds-card__body_inner", style: {flex: "1", overflowY: "auto", minHeight: 0}},
            model.errorMessages.length > 0 &&
              h("div", {className: "slds-notify slds-notify_alert slds-theme_error slds-m-bottom_small", role: "alert"},
                model.errorMessages[model.errorMessages.length - 1]),
            !p && h("div", {className: "wc-empty"}, "Search and select a profile to find the logic and the Lightning page assignments that depend on it."),
            p && h("div", {className: "wc-header"},
              h("h2", {className: "slds-text-heading_small"},
                h("a", {
                  href: model.sfLink + "/lightning/setup/EnhancedProfiles/page?address=%2F" + p.Id,
                  target: "_blank",
                  rel: "noopener noreferrer",
                }, p.Name),
                !main.visible && main.results.length > 0 && h("a", {
                  className: "slds-m-left_small slds-text-body_small",
                  href: "#",
                  onClick: (e) => { e.preventDefault(); model.showResults("main"); },
                }, "Change")),
              h("p", {className: "slds-text-body_small slds-text-color_weak"},
                "Searching: name ", h("code", {}, p.Name), " (any case) \u00b7 Id ", h("code", {}, p.Id.slice(0, 15)),
                " \u00b7 ", h("code", {}, p.Id),
                (p.UserLicense && p.UserLicense.Name) ? " \u00b7 " + p.UserLicense.Name : "")
            ),
            p && this.renderTabs(),
            p && tab === "pages" && this.renderCompareBar(),
            p && this.renderToolbar(tab, rows),
            p && this.renderTabBody(tab, rows)
          )
        )
      )
    );
  }
}

{
  let args = new URLSearchParams(location.search.slice(1));
  let sfHost = args.get("host");
  initButton(sfHost, true);
  sfConn.getSession(sfHost).then(() => {
    let root = document.getElementById("root");
    let vm = new Model(sfHost);
    vm.reactCallback = cb => {
      ReactDOM.render(h(App, {vm}), root, cb);
    };
    ReactDOM.render(h(App, {vm}), root);
  });
}
