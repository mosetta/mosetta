// Discovers and persists active settings popover tabs from DOM inspector-tab markers.
export const INSPECTOR_TAB_ATTRIBUTE = 'data-inspector-tab';
export const FORM_HOST_CLASS = 'settings__form-host';

export const SETTINGS_TABS = [
  { id: 'main', label: 'Main', hint: 'What the block is: its content and its options' },
  { id: 'styles', label: 'Styles', hint: 'How the block looks: the styles of its parts' },
  { id: 'other', label: 'Other', hint: 'Everything else: server rendering, the fields a prefab opens…' },
] as const;

export type TSettingsTab = (typeof SETTINGS_TABS)[number]['id'];

const SILENT = new Set(['STYLE', 'LINK', 'SCRIPT', 'TEMPLATE']);
const TAB_STORAGE_KEY = 'mosetta:settings-tab';

/** Maps DOM inspector sections to canonical settings tabs and remembers the last selected tab. */
export class SettingsTabCatalog {
  static catalogTabOf(name: string | null): TSettingsTab {
    return name === 'main' || name === 'styles' ? name : name ? 'other' : 'main';
  }

  static tabOf(element: Element): TSettingsTab {
    return SettingsTabCatalog.catalogTabOf(
      element.closest(`[${INSPECTOR_TAB_ATTRIBUTE}]`)?.getAttribute(INSPECTOR_TAB_ATTRIBUTE) ?? null,
    );
  }

  static tabsIn(body: Element): TSettingsTab[] {
    const found = new Set<TSettingsTab>();
    for (const section of body.querySelectorAll(`[${INSPECTOR_TAB_ATTRIBUTE}]`)) {
      found.add(SettingsTabCatalog.catalogTabOf(section.getAttribute(INSPECTOR_TAB_ATTRIBUTE)));
    }
    for (const host of body.querySelectorAll(`.${FORM_HOST_CLASS}`)) {
      if (SettingsTabCatalog.hasUnnamed(host)) found.add('main');
    }
    return SETTINGS_TABS.map((tab) => tab.id).filter((id) => found.has(id));
  }

  static shownTab(tabs: readonly TSettingsTab[], wished: TSettingsTab): TSettingsTab {
    return tabs.includes(wished) ? wished : tabs[0] ?? 'main';
  }

  static readSettingsTab(storage: Storage | null): TSettingsTab {
    try {
      return SettingsTabCatalog.catalogTabOf(storage?.getItem(TAB_STORAGE_KEY) ?? null);
    } catch {
      // fallback: blocked storage defaults to the main tab
      return 'main';
    }
  }

  static writeSettingsTab(storage: Storage | null, tab: TSettingsTab): void {
    try {
      storage?.setItem(TAB_STORAGE_KEY, tab);
    } catch {
      // safe: blocked storage forgets the pick while the active tab still switches
    }
  }

  private static hasUnnamed(element: Element): boolean {
    for (const child of element.children) {
      if (SILENT.has(child.tagName) || child.hasAttribute(INSPECTOR_TAB_ATTRIBUTE)) continue;
      if (!child.querySelector(`[${INSPECTOR_TAB_ATTRIBUTE}]`)) return true;
      if (SettingsTabCatalog.hasUnnamed(child)) return true;
    }
    return false;
  }
}

/** @deprecated Use SettingsTabCatalog.catalogTabOf(...) instead. */
export function catalogTabOf(name: string | null): TSettingsTab {
  return SettingsTabCatalog.catalogTabOf(name);
}

/** @deprecated Use SettingsTabCatalog.tabOf(...) instead. */
export function tabOf(element: Element): TSettingsTab {
  return SettingsTabCatalog.tabOf(element);
}

/** @deprecated Use SettingsTabCatalog.tabsIn(...) instead. */
export function tabsIn(body: Element): TSettingsTab[] {
  return SettingsTabCatalog.tabsIn(body);
}

/** @deprecated Use SettingsTabCatalog.shownTab(...) instead. */
export function shownTab(tabs: readonly TSettingsTab[], wished: TSettingsTab): TSettingsTab {
  return SettingsTabCatalog.shownTab(tabs, wished);
}

/** @deprecated Use SettingsTabCatalog.readSettingsTab(...) instead. */
export function readSettingsTab(storage: Storage | null): TSettingsTab {
  return SettingsTabCatalog.readSettingsTab(storage);
}

/** @deprecated Use SettingsTabCatalog.writeSettingsTab(...) instead. */
export function writeSettingsTab(storage: Storage | null, tab: TSettingsTab): void {
  SettingsTabCatalog.writeSettingsTab(storage, tab);
}
