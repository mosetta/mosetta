// Ordering, URL tool-state serialization, share-bar hue, and page version-pinning rules.
import { compareVersions } from '@mosetta/content';
import type { ICatalogItem, IWeight } from './servedPage';

export interface IOrder {
  readonly by: 'name' | 'size' | 'gzip';
  readonly descending: boolean;
}

export interface IOrderRowsOptions<T> {
  readonly rows: readonly T[];
  readonly order: IOrder | null;
  readonly nameOf: (row: T) => string;
  readonly weightOf: (row: T) => IWeight;
}

export interface IVersionRule {
  readonly singleton?: boolean;
  readonly version?: string;
  readonly pin?: string;
}

export const BUILT_IN_RULES: Readonly<Record<string, IVersionRule>> = {
  '@mosetta/*': { singleton: true, version: 'highest' },
};

/** Handles PageModules table ordering, address-bar state, weight-bar hue, and version rules. */
export class ServedPageRules {
  static nextOrder(order: IOrder | null, by: IOrder['by']): IOrder {
    if (order?.by === by) return { by, descending: !order.descending };
    return { by, descending: by !== 'name' };
  }

  static ordered<T>(options: IOrderRowsOptions<T>): T[] {
    const { rows, order, nameOf, weightOf } = options;
    if (!order) return [...rows];
    const sign = order.descending ? -1 : 1;
    const key = (row: T): number => {
      const weight = weightOf(row);
      return order.by === 'gzip' ? weight.gzip ?? weight.bytes : weight.bytes;
    };
    return [...rows].sort((a, b) => sign * (order.by === 'name'
      ? nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true, sensitivity: 'base' })
      : key(a) - key(b)));
  }

  static writeToolState(order: IOrder | null, opened: Iterable<string>): string | null {
    const parts = [...(order ? [`order:${order.by}-${order.descending ? 'down' : 'up'}`] : []), ...[...opened].sort()];
    return parts.length ? parts.join(',') : null;
  }

  static readToolState(state: string | null): { order: IOrder | null; opened: Set<string> } {
    let order: IOrder | null = null;
    const opened = new Set<string>();
    for (const part of (state ?? '').split(',')) {
      const said = /^order:(name|size|gzip)-(down|up)$/.exec(part);
      if (said) order = { by: said[1] as IOrder['by'], descending: said[2] === 'down' };
      else if (part) opened.add(part);
    }
    return { order, opened };
  }

  static shareHue(share: number): number {
    const heavy = Math.min(1, Math.max(0, share) / 0.33);
    return Math.round(120 * (1 - heavy));
  }

  static describeRule(rule: IVersionRule): string {
    const version = rule.pin ?? rule.version;
    if (version === 'highest') return 'one copy, the newest any block asks for';
    if (version) return `one copy, exactly ${version}`;
    return rule.singleton ? 'one copy' : 'no constraint';
  }

  static pageRulesOf(settings: Record<string, unknown> | undefined): Record<string, IVersionRule> {
    const shared = (settings?.versions as { shared?: unknown } | undefined)?.shared;
    return shared && typeof shared === 'object' ? shared as Record<string, IVersionRule> : {};
  }

  static withRule(
    settings: Record<string, unknown> | undefined,
    key: string,
    rule: IVersionRule | null,
  ): Record<string, unknown> {
    const versions = (settings?.versions && typeof settings.versions === 'object'
      ? settings.versions
      : {}) as Record<string, unknown>;
    const shared = { ...ServedPageRules.pageRulesOf(settings) };
    if (rule) shared[key] = rule;
    else delete shared[key];
    return { versions: { ...versions, shared } };
  }

  static versionsOf(catalog: Iterable<ICatalogItem>, specifier: string): string[] {
    const found = new Set<string>();
    for (const item of catalog) {
      if (item.reference.specifier === specifier && item.reference.version) found.add(item.reference.version);
    }
    return [...found].sort((a, b) => compareVersions(b, a));
  }
}

/** @deprecated Use ServedPageRules.nextOrder(...) instead. */
export function nextOrder(order: IOrder | null, by: IOrder['by']): IOrder {
  return ServedPageRules.nextOrder(order, by);
}
/** @deprecated Use ServedPageRules.ordered(...) instead. */
export function ordered<T>(
  ...args: [rows: readonly T[], order: IOrder | null, nameOf: (row: T) => string, weightOf: (row: T) => IWeight]
): T[] {
  const [rows, order, nameOf, weightOf] = args;
  return ServedPageRules.ordered({ rows, order, nameOf, weightOf });
}
/** @deprecated Use ServedPageRules.writeToolState(...) instead. */
export function writeToolState(order: IOrder | null, opened: Iterable<string>): string | null {
  return ServedPageRules.writeToolState(order, opened);
}
/** @deprecated Use ServedPageRules.readToolState(...) instead. */
export function readToolState(state: string | null): { order: IOrder | null; opened: Set<string> } {
  return ServedPageRules.readToolState(state);
}
/** @deprecated Use ServedPageRules.shareHue(...) instead. */
export function shareHue(share: number): number {
  return ServedPageRules.shareHue(share);
}
/** @deprecated Use ServedPageRules.describeRule(...) instead. */
export function describeRule(rule: IVersionRule): string {
  return ServedPageRules.describeRule(rule);
}
/** @deprecated Use ServedPageRules.pageRulesOf(...) instead. */
export function pageRulesOf(settings: Record<string, unknown> | undefined): Record<string, IVersionRule> {
  return ServedPageRules.pageRulesOf(settings);
}
/** @deprecated Use ServedPageRules.withRule(...) instead. */
export function withRule(
  settings: Record<string, unknown> | undefined,
  key: string,
  rule: IVersionRule | null,
): Record<string, unknown> {
  return ServedPageRules.withRule(settings, key, rule);
}
/** @deprecated Use ServedPageRules.versionsOf(...) instead. */
export function versionsOf(catalog: Iterable<ICatalogItem>, specifier: string): string[] {
  return ServedPageRules.versionsOf(catalog, specifier);
}
