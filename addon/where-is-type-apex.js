/* global React */
// "Where is" type: Apex Class. Who has access to the class (profiles, permission sets, groups, users) and who uses it.
import {accessState, loadAccess, loadUsage, accessTabs, usageTab} from "./where-is-access.js";

const h = React.createElement;

export const apexType = {
  id: "apex",
  label: "Apex Class",
  noun: "Apex class",
  emptyHint: "Search and select an Apex class to see which profiles, permission sets and users have access to it, and where it is used.",
  search: {
    label: "Search Apex class",
    placeholder: "Part of the class name",
    noun: "Apex classes",
    // Own classes only: classes of installed packages are excluded
    soql: like => "SELECT Id, Name, NamespacePrefix, ApiVersion, Status FROM ApexClass"
      + " WHERE NamespacePrefix = null AND Name LIKE " + like + " ORDER BY Name",
    title: c => c.Name,
    sub: c => ["", "API " + c.ApiVersion + " · " + (c.Status || "") + " · Apex Class"],
  },
  tabs: accessTabs({noun: "Apex class", grants: "Grants access"}).concat([
    usageTab({note: "Components that reference this class, as tracked by Salesforce (Apex classes and triggers, flows, LWC, Aura, Visualforce…)."
      + " Dynamic references (Type.forName, class names in strings or custom metadata) are not tracked."}),
  ]),
  initState: accessState,
  selectState: accessState,
  fileKey: c => c.Name,
  notes: () => ["Class access only applies when a user calls the class directly: LWC/Aura (@AuraEnabled), Visualforce controllers and"
    + " Apex REST/SOAP services. Triggers, flows and other Apex run it regardless. Users with “Author Apex” can run every class."],
  header: (c, model) => ({
    title: c.Name,
    link: model.sfLink + "/lightning/setup/ApexClasses/page?address=%2F" + c.Id,
    lines: [h("p", {key: "api", className: "slds-text-body_small slds-text-color_weak"},
      "API " + c.ApiVersion + " · " + (c.Status || "") + " · Apex Class")],
  }),
  load(model, c, alive) {
    return Promise.all([
      loadAccess(model, "ApexClass", c.Id, alive),
      loadUsage(model, c.Id, alive),
    ]);
  },
};
