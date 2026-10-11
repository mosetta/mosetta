// The settings popover's TABS. The catalog is the editor's own — what the tabs are, in what order,
// what they are called; a section of the settings only says which tab it belongs to. A block's
// form says it by wrapping a section (`<BlockInspector tab="styles">` writes the attribute below,
// the kit's styler wears it), the editor's own sections say it the same way. Anything a form leaves
// unnamed is the block's main settings; a name the catalog does not know goes under Other.
//
// Read off the DOM, like the reference circles' `data-field`: the form is a mounted application of
// its own, and the attribute is the whole contract between it and the popover around it.

export const INSPECTOR_TAB_ATTRIBUTE = 'data-inspector-tab';

/** the class of the element a block's form is mounted into — where unnamed content means "main" */
export const FORM_HOST_CLASS = 'settings__form-host';

export const SETTINGS_TABS = [
  { id: 'main', label: 'Main', hint: 'What the block is: its content and its options' },
  { id: 'styles', label: 'Styles', hint: 'How the block looks: the styles of its parts' },
  { id: 'other', label: 'Other', hint: 'Everything else: server rendering, the fields a prefab opens…' },
] as const;

export type TSettingsTab = (typeof SETTINGS_TABS)[number]['id'];

/** a section's own name, as the catalog knows it */
export const catalogTabOf = (name: string | null): TSettingsTab => (name === 'main' || name === 'styles' ? name : name ? 'other' : 'main');

/** the tab an element of the settings shows under: its nearest named section's, or main */
export function tabOf(element: Element): TSettingsTab {
  return catalogTabOf(element.closest(`[${INSPECTOR_TAB_ATTRIBUTE}]`)?.getAttribute(INSPECTOR_TAB_ATTRIBUTE) ?? null);
}

/** elements that carry no content of their own */
const SILENT = new Set(['STYLE', 'LINK', 'SCRIPT', 'TEMPLATE']);

/** whether a form host holds anything outside every named section — its main settings */
function hasUnnamed(element: Element): boolean {
  for (const child of element.children) {
    if (SILENT.has(child.tagName) || child.hasAttribute(INSPECTOR_TAB_ATTRIBUTE)) continue;
    if (!child.querySelector(`[${INSPECTOR_TAB_ATTRIBUTE}]`)) return true;
    if (hasUnnamed(child)) return true;
  }
  return false;
}

/** the tabs the sections of a settings body fill, in the catalog's order */
export function tabsIn(body: Element): TSettingsTab[] {
  const found = new Set<TSettingsTab>();
  for (const section of body.querySelectorAll(`[${INSPECTOR_TAB_ATTRIBUTE}]`)) {
    found.add(catalogTabOf(section.getAttribute(INSPECTOR_TAB_ATTRIBUTE)));
  }
  for (const host of body.querySelectorAll(`.${FORM_HOST_CLASS}`)) {
    if (hasUnnamed(host)) found.add('main');
  }
  return SETTINGS_TABS.map((tab) => tab.id).filter((id) => found.has(id));
}

/** the tab a body shows when the author's last pick is not among its tabs: the first one */
export function shownTab(tabs: readonly TSettingsTab[], wished: TSettingsTab): TSettingsTab {
  return tabs.includes(wished) ? wished : tabs[0] ?? 'main';
}

const TAB_STORAGE_KEY = 'mosetta:settings-tab';

/** the author's last pick, remembered across popovers and reloads (any storage failure: main) */
export function readSettingsTab(storage: Storage | null): TSettingsTab {
  try {
    return catalogTabOf(storage?.getItem(TAB_STORAGE_KEY) ?? null);
  } catch {
    return 'main';
  }
}

export function writeSettingsTab(storage: Storage | null, tab: TSettingsTab): void {
  try {
    storage?.setItem(TAB_STORAGE_KEY, tab);
  } catch {
    // a blocked storage forgets the pick — the tab still switches
  }
}
