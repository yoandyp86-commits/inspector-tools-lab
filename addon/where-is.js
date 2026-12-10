/* global React ReactDOM */
// "Where is": one page for several types (custom permission, profile, Apex class).
// Each type lives in where-is-type-*.js and defines its search, tabs and loading; this file is the shared shell.
import {sfConn, apiVersion} from "./inspector.js";
import {PageHeader} from "./components/PageHeader.js";
import {UserInfoModel, copyToClipboard} from "./utils.js";
import {chunk, csvCell, copyTable, escapeLike, emptySection, Mark} from "./where-is-scan.js";
import {cpType} from "./where-is-type-cp.js";
import {profileType} from "./where-is-type-profile.js";
import {apexType} from "./where-is-type-apex.js";
/* global initButton */

const h = React.createElement;
const TYPES = [cpType, profileType, apexType];
const SEARCH_LIMIT = 50;
const ID_CHUNK = 150;
const LAST_TYPE_KEY = "insextWhereIsType";

function typeById(id) {
  return TYPES.find(t => t.id === id) || null;
}

function emptySearch() {
  return {results: [], query: "", done: false, hasMore: false, visible: false, seq: 0};
}

class Model {
  constructor(sfHost, typeId) {
    this.reactCallback = null;
    this.sfHost = sfHost;
    this.sfLink = "https://" + sfHost;
    this.orgName = sfHost.split(".")[0]?.toUpperCase() || "";
    this.spinnerCount = 0;
    this.title = "Where is";
    this.errorMessages = [];
    this.loadSeq = 0;    // ignores results of a previous selection or type
    // Org-wide scans, independent of the type and of what is selected: loaded once per session
    this.cache = {};
    this.initType(typeById(typeId) || cpType);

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

  initType(type) {
    this.type = type;
    this.loadSeq++;
    this.selected = null;
    this.searches = {main: emptySearch(), compare: emptySearch()};
    this.st = Object.assign({warnings: []}, type.initState());
    this.soqlLog = [];
    this.errorMessages = [];
    this.resetResults();
  }

  resetResults() {
    this.activeTab = this.type.tabs[0].id;
    this.sections = {};
    this.filters = {};
    this.type.tabs.forEach(t => { this.sections[t.id] = emptySection(); this.filters[t.id] = ""; });
  }

  setType(id) {
    const type = typeById(id);
    if (!type || type === this.type) return;
    this.initType(type);
    try { localStorage.setItem(LAST_TYPE_KEY, id); } catch (e) { /* storage unavailable */ }
    try {
      const args = new URLSearchParams(location.search.slice(1));
      args.set("type", id);
      history.replaceState(null, "", "?" + args.toString());
    } catch (e) { /* URL not updatable */ }
    this.didUpdate();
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

  /** Shows the spinner until the promise settles. */
  withSpinner(promise) {
    this.spinnerCount++;
    this.didUpdate();
    return Promise.resolve(promise).finally(() => { this.spinnerCount--; this.didUpdate(); });
  }

  // ----- Queries (used by the types) -----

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

  /** Runs a query with an IN list, split in chunks. buildSoql receives "'id1','id2'". */
  async queryIn(buildSoql, ids) {
    const out = [];
    for (const part of chunk(ids, ID_CHUNK)) {
      out.push(...await this.queryAll(buildSoql("'" + part.join("','") + "'")));
    }
    return out;
  }

  /** Context for the shared scan engine (where-is-scan.js). */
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
      if (!s || s.status !== "loading") return;
      this.setSection(tab, {progress: {done, total, what}});
    };
  }

  setSection(name, patch) {
    this.sections[name] = Object.assign({}, this.sections[name], patch);
    this.didUpdate();
  }

  // ----- Search and selection -----

  runSearch(which, query) {
    query = query.trim();
    if (!query) return;
    const type = this.type;
    const st = this.searches[which];
    const soql = type.search.soql("'%" + escapeLike(query) + "%'") + " LIMIT " + (SEARCH_LIMIT + 1);
    const seq = ++st.seq;
    this.errorMessages = [];
    this.didUpdate();
    const promise = sfConn.rest("/services/data/v" + apiVersion + "/query/?q=" + encodeURIComponent(soql));
    this.spinFor("searching " + type.search.noun, promise, (res) => {
      if (seq !== st.seq || type !== this.type) return;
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

  selectedFor(which) {
    return which === "compare" ? (this.type.compareSelected ? this.type.compareSelected(this) : null) : this.selected;
  }

  pick(which, item) {
    this.searches[which].visible = false;
    if (which === "compare") {
      this.type.pickCompare(this, item);
      return;
    }
    this.selected = item;
    this.errorMessages = [];
    Object.assign(this.st, {warnings: []}, this.type.selectState());
    this.resetResults();
    const seq = ++this.loadSeq;
    const alive = () => seq === this.loadSeq;
    this.type.tabs.forEach(t => { this.sections[t.id].status = "loading"; });
    this.withSpinner(this.type.load(this, item, alive));
  }

  setTab(id) { this.activeTab = id; this.didUpdate(); }

  // ----- Rows -----

  tab(id) {
    return this.type.tabs.find(t => t.id === id);
  }

  baseRows(id) {
    const t = this.tab(id);
    const rows = this.sections[id].rows;
    return t.baseRows ? t.baseRows(rows, this) : rows;
  }

  filteredRows(id) {
    const f = this.filters[id].trim().toLowerCase();
    const rows = this.baseRows(id);
    if (!f) return rows;
    const t = this.tab(id);
    return rows.filter(r => t.searchText(r).toLowerCase().includes(f));
  }

  tabCount(id) {
    const s = this.sections[id];
    if (s.status === "loading") return "…";
    if (s.status === "error") return "!";
    if (s.status === "idle") return "";
    return String(this.baseRows(id).length);
  }

  // ----- Export -----

  tableOf(id) {
    return this.tab(id).table(this.filteredRows(id), this);
  }

  copyTab() {
    const t = this.tableOf(this.activeTab);
    copyTable(t.header, t.rows, t.title);
  }

  exportCsv(all) {
    if (!this.selected) return;
    const toCsv = t => [t.header].concat(t.rows).map(line => line.map(csvCell).join(",")).join("\r\n");
    const text = all
      ? this.type.tabs.map(t => t.label + "\r\n" + toCsv(this.tableOf(t.id))).join("\r\n\r\n")
      : toCsv(this.tableOf(this.activeTab));
    const blob = new Blob(["﻿" + text], {type: "text/csv;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "where-is-" + this.type.id + "_" + this.type.fileKey(this.selected) + "_" + (all ? "all" : this.activeTab) + ".csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  copySoql() {
    if (!this.soqlLog.length) return;
    copyToClipboard(this.soqlLog.join(";\n\n") + ";");
  }
}

// ----- UI -----

/** Autocomplete of the current type. props.which: "main" (what to analyse) or "compare" (destination, if the type has one). */
class Search extends React.Component {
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
    // New results arrive through the model: reset keyboard highlight.
    this.setState({activeIndex: -1});
  }

  onChange(e) { this.setState({query: e.target.value}); }

  onSearch() {
    this.setState({activeIndex: -1});
    this.props.model.runSearch(this.props.which, this.state.query);
  }

  pick(item) {
    this.setState({activeIndex: -1});
    this.props.model.pick(this.props.which, item);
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
    const cfg = model.type.search;
    const st = model.searches[which];
    const selected = model.selectedFor(which);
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
              placeholder: cfg.placeholder,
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
          ? h("div", {className: "wc-result-item wc-sub"}, "No " + cfg.noun + " match «" + st.query + "»")
          : h("div", {ref: this.setListEl},
            st.results.map((item, idx) => {
              const [subMark, subText] = cfg.sub(item);
              return h("div", {
                key: item.Id,
                className: "wc-result-item" + (idx === activeIndex ? " wc-active" : "")
                  + (selected && selected.Id === item.Id ? " wc-selected" : ""),
                onClick: () => this.pick(item),
              },
              h("div", {}, h(Mark, {text: cfg.title(item), query: st.query})),
              h("div", {className: "wc-sub"}, subMark && h(Mark, {text: subMark, query: st.query}), subText));
            })
          ),
        st.hasMore && h("div", {className: "wc-result-item wc-sub wc-more"},
          "Showing the first " + SEARCH_LIMIT + " results, refine the search.")
      )
    );
  }
}

class App extends React.Component {
  constructor(props) {
    super(props);
    this.model = this.props.vm;
    this.onFilter = this.onFilter.bind(this);
  }

  onFilter(e) { this.model.filters[this.model.activeTab] = e.target.value; this.model.didUpdate(); }

  renderTypeSelector() {
    const model = this.model;
    return h("div", {className: "wc-type-row"},
      h("span", {className: "slds-form-element__label"}, "What to look for"),
      h("div", {className: "slds-button-group", role: "group"},
        TYPES.map(t => h("button", {
          key: t.id,
          className: "slds-button " + (model.type === t ? "slds-button_brand" : "slds-button_neutral"),
          "aria-pressed": model.type === t,
          onClick: () => model.setType(t.id),
        }, t.label))));
  }

  renderTabs() {
    const model = this.model;
    return h("div", {className: "slds-tabs_default"},
      h("ul", {className: "slds-tabs_default__nav wc-tabs-nav", role: "tablist"},
        model.type.tabs.map(t => {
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

  renderToolbar(tab, rows) {
    const model = this.model;
    const def = model.tab(tab);
    return h("div", {className: "wc-toolbar"},
      h("input", {
        type: "search",
        className: "slds-input wc-filter-input",
        placeholder: def.placeholder,
        value: model.filters[tab],
        onChange: this.onFilter,
      }),
      def.toolbar && def.toolbar(model),
      h("div", {className: "wc-toolbar-spacer"}),
      h("button", {
        className: "slds-button slds-button_neutral",
        disabled: rows.length === 0,
        onClick: () => model.copyTab(),
        title: "Copy the visible rows of this tab as a table (paste into Excel or Confluence)",
      }, "Copy table"),
      model.type.copyAll && h("button", {
        className: "slds-button slds-button_neutral",
        disabled: model.spinnerCount > 0,
        onClick: () => model.type.copyAll(model),
        title: "Copy the rows of all tabs as one table, with a Type column",
      }, "Copy all tabs"),
      h("button", {
        className: "slds-button slds-button_neutral",
        disabled: rows.length === 0,
        onClick: () => model.exportCsv(false),
        title: "Download the visible rows of this tab as CSV",
      }, "Export tab CSV"),
      h("button", {
        className: "slds-button slds-button_neutral",
        disabled: model.spinnerCount > 0,
        onClick: () => model.exportCsv(true),
        title: "Download all tabs in one CSV file",
      }, "Export all CSV"),
      h("button", {
        className: "slds-button slds-button_neutral",
        disabled: model.soqlLog.length === 0,
        onClick: () => model.copySoql(),
        title: "Copy the SOQL queries and API calls used to the clipboard",
      }, "Copy SOQL")
    );
  }

  renderLoading(def, section) {
    const text = def.loadingText || "Loading…";
    const p = section.progress;
    if (!p || !p.total) return h("div", {className: "wc-empty"}, text);
    const pct = Math.round(p.done * 100 / p.total);
    return h("div", {className: "wc-empty"},
      h("div", {}, text + " " + p.done + " of " + p.total + " " + p.what),
      h("div", {className: "slds-progress-bar wc-progress", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": pct},
        h("span", {className: "slds-progress-bar__value", style: {width: pct + "%"}})));
  }

  renderTabBody(tab, rows) {
    const model = this.model;
    const def = model.tab(tab);
    const section = model.sections[tab];
    if (section.status === "loading") return this.renderLoading(def, section);
    if (section.status === "error") {
      return h("div", {className: "slds-notify slds-notify_alert slds-theme_error", role: "alert"}, section.error);
    }
    const notes = (def.notes ? def.notes(section, model) : []).concat(section.note ? [section.note] : []);
    const base = model.baseRows(tab);
    return h("div", {},
      notes.map((n, i) => h("div", {key: i, className: "wc-note"}, n)),
      section.rows.length === 0 && h("div", {className: "wc-empty"}, def.emptyText(model)),
      section.rows.length > 0 && base.length === 0 && h("div", {className: "wc-empty"}, def.filteredOutText || "No rows match the current options."),
      base.length > 0 && rows.length === 0 && h("div", {className: "wc-empty"}, "No rows match the filter."),
      rows.length > 0 && def.render(rows, model)
    );
  }

  renderHeader(item) {
    const model = this.model;
    const head = model.type.header(item, model);
    const main = model.searches.main;
    return h("div", {className: "wc-header"},
      h("h2", {className: "slds-text-heading_small"},
        h("a", {href: head.link, target: "_blank", rel: "noopener noreferrer"}, head.title),
        !main.visible && main.results.length > 0 && h("a", {
          className: "slds-m-left_small slds-text-body_small",
          href: "#",
          onClick: (e) => { e.preventDefault(); model.showResults("main"); },
        }, "Change")),
      head.lines);
  }

  render() {
    const model = this.model;
    const type = model.type;
    document.title = model.title + " · " + type.label;
    const item = model.selected;
    const tab = model.activeTab;
    const rows = item ? model.filteredRows(tab) : [];
    const notes = item ? (type.notes ? type.notes(model) : []).concat(model.st.warnings) : [];
    return h("div", {},
      h(PageHeader, {
        pageTitle: "Where is",
        orgName: model.orgName,
        sfLink: model.sfLink,
        sfHost: model.sfHost,
        spinnerCount: model.spinnerCount,
        ...model.userInfoModel.getProps()
      }),
      h("div", {className: "slds-m-top_xx-large sfir-page-container"},
        h("div", {className: "slds-card slds-m-around_medium", style: {flex: "1 1 0", display: "flex", flexDirection: "column", minHeight: 0}},
          h("div", {className: "slds-card__header slds-p-horizontal_small slds-p-top_small"},
            this.renderTypeSelector(),
            // key: a new type starts with an empty search box
            h(Search, {key: type.id, model, which: "main", label: type.search.label}),
            type.searchOptions && type.searchOptions(model)
          ),
          h("div", {className: "slds-card__body slds-card__body_inner", style: {flex: "1", overflowY: "auto", minHeight: 0}},
            model.errorMessages.length > 0 &&
              h("div", {className: "slds-notify slds-notify_alert slds-theme_error slds-m-bottom_small", role: "alert"},
                model.errorMessages[model.errorMessages.length - 1]),
            !item && h("div", {className: "wc-empty"}, type.emptyHint),
            item && this.renderHeader(item),
            item && notes.length > 0 && h("div", {className: "wc-note"}, notes.join(" ")),
            item && this.renderTabs(),
            item && type.beforeToolbar && type.beforeToolbar(model, tab, {Search}),
            item && this.renderToolbar(tab, rows),
            item && this.renderTabBody(tab, rows)
          )
        )
      )
    );
  }
}

{
  let args = new URLSearchParams(location.search.slice(1));
  let sfHost = args.get("host");
  let typeId = args.get("type");
  if (!typeById(typeId)) {
    try { typeId = localStorage.getItem(LAST_TYPE_KEY); } catch (e) { typeId = null; }
  }
  initButton(sfHost, true);
  sfConn.getSession(sfHost).then(() => {
    let root = document.getElementById("root");
    let vm = new Model(sfHost, typeId);
    vm.reactCallback = cb => {
      ReactDOM.render(h(App, {vm}), root, cb);
    };
    ReactDOM.render(h(App, {vm}), root);
  });
}
