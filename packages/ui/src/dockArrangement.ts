// The dock ARRANGEMENT on the wire: the user's layout as a query-parameter-sized string, so the
// address bar — not localStorage — carries it. An address survives a browser restart, a duplicated
// tab, and travels to another person as a link; a localStorage blob does none of that, and its
// shape is dockview's serialization model, not data. The format below is deliberately minimal —
// rows and columns with tab names and percent sizes — and every character of it is legal RAW in a
// URL query (RFC 3986), so nothing percent-encodes: the address stays exactly this readable.
// Measured against deflate+base64url on real workbench strings the plain text is SHORTER
// (~85 chars vs ~106): compression pays its header on strings this small, so there is none.
//
// Grammar (orientation alternates with depth; the root lays out COLUMNS unless it starts with
// `-`, which flips it to rows):
//
//   arrangement = ["-"] item ("," item)* (";" reference)*
//   item        = [size ":"] node          size — integer percent of the parent's axis;
//                                          items without one split the remainder equally
//   node        = "(" item ("," item)* ")" a nested branch (orientation flipped)
//               | tab ("~" tab)*           ONE group: its tabs in row order
//   tab         = name ["!"]               "!" — the group's front tab (default: the first)
//   name        = authored-panel-id        e.g. `tree` — must not start with a digit or `_`
//               | "_"                      a blank tab (the dock's empty content)
//               | ordinal "*" ref-index    a component tab: its `component:N` ordinal and an
//                                          index into the `;`-appended reference dictionary
//
// Example: `20:(60:tree,palette),(1*0!~2*0),settings;_ns_x_t_component_n_canvas_v_0_0_1`
// — three columns: tree over palette (60/40) at 20% width, one group with two canvas tabs
// (the first in front), and settings taking what remains.
//
// The parser is TOLERANT the way the address bar demands: a malformed tab is dropped, an emptied
// group or branch dissolves, and a string with nothing left parses to null — the dock then builds
// its default layout. Component-tab ordinals are preserved verbatim because other parameters key
// on the `component:N` ids (the editor's ?canvas= does). Titles are NOT serialized: content that
// cares names its own tab through the DockTab contract once it mounts.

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

const AUTHORED_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const REFERENCE = /^[A-Za-z0-9_-]+$/;
const COMPONENT_TAB = /^(\d+)\*(\d+)$/;
const SIZE_PREFIX = /^(\d{1,2}):/;

function tabText(tab: IArrangedTab, references: string[]): string | null {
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

/** the items of one branch as text; recursion carries nesting, the LAST item never carries a size */
function itemsText(items: readonly TArrangedNode[], references: string[]): string | null {
  const texts = items
    .map<{ node: TArrangedNode; text: string | null }>((node) => {
      if (node.kind === 'branch') {
        const inner = itemsText(node.items, references);
        return { node, text: inner === null ? null : `(${inner})` };
      }
      const tabs = node.tabs
        .map((tab) => tabText(tab, references))
        .filter((text): text is string => text !== null);
      return { node, text: tabs.length === 0 ? null : tabs.join('~') };
    })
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

/** `null` when there is nothing to say — the parameter should leave the address */
export function serializeArrangement(arrangement: IArrangement): string | null {
  const references: string[] = [];
  const items = itemsText(arrangement.items, references);
  if (items === null) return null;
  const dictionary = references.map((reference) => `;${reference}`).join('');
  return `${arrangement.horizontal ? '' : '-'}${items}${dictionary}`;
}

interface IParseState {
  readonly references: readonly string[];
  readonly taken: Set<string>;
  emptySeq: number;
}

function parseTab(text: string, state: IParseState): IArrangedTab | null {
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

/** split on `separator` at paren depth zero */
function splitTop(text: string, separator: string): string[] {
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

function balanced(text: string): boolean {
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

/** the items of one branch; recursion carries nesting, malformed items are dropped */
function parseItems(text: string, state: IParseState): TArrangedNode[] | null {
  const items = splitTop(text, ',').flatMap<TArrangedNode>((part) => {
    const sized = SIZE_PREFIX.exec(part);
    const sizePercent = sized ? Number(sized[1]) : undefined;
    const body = sized ? part.slice(sized[0].length) : part;
    const withSize = sizePercent !== undefined && sizePercent >= 1 ? { sizePercent } : {};
    if (body.startsWith('(')) {
      if (!body.endsWith(')') || !balanced(body)) return [];
      const inner = parseItems(body.slice(1, -1), state);
      if (inner === null) return [];
      // a one-item wrapper is no branch at all — the item takes its place (and its size)
      if (inner.length === 1) return [{ ...inner[0], ...withSize }];
      return [{ kind: 'branch', ...withSize, items: inner }];
    }
    const tabs = body.split('~').flatMap((piece) => {
      const tab = parseTab(piece, state);
      return tab === null ? [] : [tab];
    });
    return tabs.length === 0 ? [] : [{ kind: 'group', ...withSize, tabs }];
  });
  return items.length === 0 ? null : items;
}

/** tolerant of hand-mangled addresses; `null` means "build the default layout" */
export function parseArrangement(value: string | null): IArrangement | null {
  if (!value) return null;
  const [tree, ...references] = value.split(';');
  if (!tree || references.some((reference) => !REFERENCE.test(reference))) return null;
  const horizontal = !tree.startsWith('-');
  const body = horizontal ? tree : tree.slice(1);
  const items = parseItems(body, { references, taken: new Set<string>(), emptySeq: 0 });
  return items === null ? null : { horizontal, items };
}
