// INTERNAL state-singleton entry: every createContext instance lives HERE and only here —
// /hooks and /tree re-export through this BARE entry, so in distribution all subpath artifacts
// link ONE context artifact (a relatively-bundled copy would split provider/consumer pairs
// across artifacts). Module code imports /hooks and /tree, not this entry.
//
// The binding keeps exactly TWO contexts, both born from providedContext: the DI container
// (react/di) and the node pointer (NodeContext). Everything else is a derivation over that pair
// or an external store — never a third createContext.
export * from './providedContext';
export * from './moduleReference';
export * from './NodeContext';
export * from './clientState';
export * from './PageContext';
export * from './PreviewContext';
export * from './previewSlots';
export * from './SettingsDraftContext';
