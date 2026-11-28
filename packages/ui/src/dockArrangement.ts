// The dock ARRANGEMENT on the wire: the user's layout as a query-parameter-sized string, so the
// address bar — not localStorage — carries it.
//
// Grammar (orientation alternates with depth; the root lays out COLUMNS unless it starts with
// `-`, which flips it to rows):
//   arrangement = ["-"] item ("," item)* (";" reference)*
//   item        = [size ":"] node          size — integer percent of the parent's axis
//   node        = "(" item ("," item)* ")" a nested branch (orientation flipped)
//               | tab ("~" tab)*           ONE group: its tabs in row order
//   tab         = name ["!"]               "!" — the group's front tab (default: the first)
//   name        = authored-panel-id | "_" | ordinal "*" ref-index

/** dynamic blank tabs live under this id prefix, outside the authored panel set */
export const EMPTY_TAB_PREFIX = 'empty:';

/** dynamic component tabs (opened by reference) live under this one */
export const COMPONENT_TAB_PREFIX = 'component:';

export interface IArrangedTab {
  /** an authored panel id, `component:N`, or `empty:N` */
  readonly id: string;
  /** component tabs only: what the tab shows */
  readonly reference?: string;
  /** the group's front tab (serialized as `!` when it is not simply the first) */
  readonly active?: boolean;
}

export interface IArrangedGroup {
  readonly kind: 'group';
  /** integer percent of the parent's axis; absent — an equal split of the remainder */
  readonly sizePercent?: number;
  readonly tabs: readonly IArrangedTab[];
}

export interface IArrangedBranch {
  readonly kind: 'branch';
  readonly sizePercent?: number;
  readonly items: readonly TArrangedNode[];
}

export type TArrangedNode = IArrangedGroup | IArrangedBranch;

export interface IArrangement {
  /** the root lays out columns (true) or rows; orientation alternates with every nesting */
  readonly horizontal: boolean;
  readonly items: readonly TArrangedNode[];
}

interface IParseState {
  readonly references: readonly string[];
  readonly taken: Set<string>;
  emptySeq: number;
}

const AUTHORED_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const REFERENCE = /^[A-Za-z0-9_-]+$/;
const COMPONENT_TAB = /^(\d+)\*(\d+)$/;
const SIZE_PREFIX = /^(\d{1,2}):/;

/**
 * Wire-format codec for dock layout arrangements carried in URL query parameters.
 */
export class DockArrangementCodec {
  /** Serializes an arrangement to its wire string, or `null` when empty. */
  static serialize(arrangement: IArrangement): string | null {
    const references: string[] = [];
    const items = DockArrangementCodec.serializeItems(arrangement.items, references);
    if (items === null) return null;
    const dictionary = references.map((reference) => `;${reference}`).join('');
    return `${arrangement.horizontal ? '' : '-'}${items}${dictionary}`;
  }

  /** Tolerantly parses a wire string; returns `null` when hollow or broken. */
  static parse(value: string | null): IArrangement | null {
    if (!value) return null;
    const [tree, ...references] = value.split(';');
    if (!tree || references.some((reference) => !REFERENCE.test(reference))) return null;
    const horizontal = !tree.startsWith('-');
    const body = horizontal ? tree : tree.slice(1);
    const items = DockArrangementCodec.parseItems(body, { references, taken: new Set<string>(), emptySeq: 0 });
    return items === null ? null : { horizontal, items };
  }

  private static serializeTab(tab: IArrangedTab, references: string[]): string | null {
    const mark = tab.active ? '!' : '';
    if (tab.id.startsWith(COMPONENT_TAB_PREFIX)) {
      const ordinal = tab.id.slice(COMPONENT_TAB_PREFIX.length);
      if (!/^\d+$/.test(ordinal) || !tab.reference || !REFERENCE.test(tab.reference)) return null;
      const known = references.indexOf(tab.reference);
      const index = known === -1 ? references.push(tab.reference) - 1 : known;
      return `${ordinal}*${index}${mark}`;
    }
    if (tab.id.startsWith(EMPTY_TAB_PREFIX)) return `_${mark}`;
    return AUTHORED_ID.test(tab.id) ? `${tab.id}${mark}` : null;
  }

  private static serializeNode(node: TArrangedNode, references: string[]): string | null {
    if (node.kind === 'branch') {
      const inner = DockArrangementCodec.serializeItems(node.items, references);
      return inner === null ? null : `(${inner})`;
    }
    const tabs = node.tabs
      .map((tab) => DockArrangementCodec.serializeTab(tab, references))
      .filter((text): text is string => text !== null);
    return tabs.length === 0 ? null : tabs.join('~');
  }

  private static serializeItems(items: readonly TArrangedNode[], references: string[]): string | null {
    const texts = items
      .map<{ node: TArrangedNode; text: string | null }>((node) => ({
        node,
        text: DockArrangementCodec.serializeNode(node, references),
      }))
      .filter((entry): entry is { node: TArrangedNode; text: string } => entry.text !== null);
    if (texts.length === 0) return null;
    return texts
      .map(({ node, text }, index) => {
        const size = node.sizePercent === undefined ? undefined : Math.round(node.sizePercent);
        const last = index === texts.length - 1;
        return !last && size !== undefined && size >= 1 && size <= 99 ? `${size}:${text}` : text;
      })
      .join(',');
  }

  private static parseTab(text: string, state: IParseState): IArrangedTab | null {
    const active = text.endsWith('!');
    const name = active ? text.slice(0, -1) : text;
    const withActive = active ? { active: true } : {};
    if (name === '_') {
      state.emptySeq += 1;
      return { id: `${EMPTY_TAB_PREFIX}${state.emptySeq}`, ...withActive };
    }
    const component = COMPONENT_TAB.exec(name);
    if (component) {
      const reference = state.references[Number(component[2])];
      const id = `${COMPONENT_TAB_PREFIX}${Number(component[1])}`;
      if (!reference || state.taken.has(id)) return null;
      state.taken.add(id);
      return { id, reference, ...withActive };
    }
    if (!AUTHORED_ID.test(name) || state.taken.has(name)) return null;
    state.taken.add(name);
    return { id: name, ...withActive };
  }

  private static splitTop(text: string, separator: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let current = '';
    for (const char of text) {
      if (char === '(') depth += 1;
      else if (char === ')') depth = Math.max(0, depth - 1);
      if (char === separator && depth === 0) {
        parts.push(current);
        current = '';
      } else {
        current += char;
      }
    }
    parts.push(current);
    return parts.filter((part) => part.length > 0);
  }

  private static isBalanced(text: string): boolean {
    let depth = 0;
    for (const char of text) {
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth < 0) return false;
      }
    }
    return depth === 0;
  }

  private static parsePart(part: string, state: IParseState): TArrangedNode[] {
    const sized = SIZE_PREFIX.exec(part);
    const sizePercent = sized ? Number(sized[1]) : undefined;
    const body = sized ? part.slice(sized[0].length) : part;
    const withSize = sizePercent !== undefined && sizePercent >= 1 ? { sizePercent } : {};
    if (body.startsWith('(')) {
      if (!body.endsWith(')') || !DockArrangementCodec.isBalanced(body)) return [];
      const inner = DockArrangementCodec.parseItems(body.slice(1, -1), state);
      if (inner === null) return [];
      if (inner.length === 1) return [{ ...inner[0], ...withSize }];
      return [{ kind: 'branch', ...withSize, items: inner }];
    }
    const tabs = body.split('~').flatMap((piece) => {
      const tab = DockArrangementCodec.parseTab(piece, state);
      return tab === null ? [] : [tab];
    });
    return tabs.length === 0 ? [] : [{ kind: 'group', ...withSize, tabs }];
  }

  private static parseItems(text: string, state: IParseState): TArrangedNode[] | null {
    const items = DockArrangementCodec.splitTop(text, ',')
      .flatMap((part) => DockArrangementCodec.parsePart(part, state));
    return items.length === 0 ? null : items;
  }
}

/** @deprecated Use `DockArrangementCodec.serialize(arrangement)` instead. */
export function serializeArrangement(arrangement: IArrangement): string | null {
  return DockArrangementCodec.serialize(arrangement);
}

/** @deprecated Use `DockArrangementCodec.parse(value)` instead. */
export function parseArrangement(value: string | null): IArrangement | null {
  return DockArrangementCodec.parse(value);
}
