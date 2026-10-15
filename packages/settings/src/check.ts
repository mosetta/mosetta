// SETTINGS, CHECKED against the JSON Schema a block's catalog entry carries — wherever settings are
// written (an assistant's edit, the editor's form), with no zod: the part of JSON Schema the
// settings schemas use (types, enums and consts, objects with their properties, records, arrays,
// unions, local references). A setting the person may bind (`bindable`) also takes a reference to a
// provider's value (`{"$ref": "i18n/t51"}`). Each issue names where it is and what is wrong, in
// words a model or a person can act on.

export interface ISettingsIssue {
  /** where, as a dotted path into the settings (`styles.root.base`); empty — the settings themselves */
  readonly path: string;
  readonly message: string;
  /** what is wrong: a setting the block does not have (it can go), one it needs and lacks, or a value it does not take */
  readonly kind: 'unknown' | 'missing' | 'value';
}

type TSchema = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** a reference to a provider's value, as a bound setting keeps it */
const isReference = (value: unknown): boolean => isObject(value) && typeof value.$ref === 'string' && Object.keys(value).length === 1;

const typeOf = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
};

const fits = (value: unknown, type: string): boolean => {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
};

const shown = (value: unknown): string => {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 60 ? `${text.slice(0, 57)}…` : text;
};

const join = (path: string, key: string | number): string => (path ? `${path}.${key}` : String(key));

/** the schema a local reference (`#/$defs/x`) leads to */
function resolve(schema: TSchema, root: TSchema): TSchema {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return schema;
  let at: unknown = root;
  for (const part of ref.slice(2).split('/')) at = isObject(at) ? at[decodeURIComponent(part.replace(/~1/g, '/').replace(/~0/g, '~'))] : undefined;
  return isObject(at) ? resolve(at, root) : {};
}

/** the names a property-names schema lists, wherever in it they are */
function allowedNames(raw: TSchema, root: TSchema): string[] {
  const schema = resolve(raw, root);
  if (Array.isArray(schema.enum)) return schema.enum.filter((name): name is string => typeof name === 'string');
  const options = (Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : []) as TSchema[];
  return options.flatMap((option) => allowedNames(option, root));
}

function check(value: unknown, raw: TSchema, path: string, root: TSchema, issues: ISettingsIssue[]): void {
  const schema = resolve(raw, root);
  if (schema.bindable !== undefined && isReference(value)) return;
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const options = (schema.anyOf ?? schema.oneOf) as TSchema[];
    const tries = options.map((option) => {
      const found: ISettingsIssue[] = [];
      check(value, option, path, root, found);
      return found;
    });
    if (tries.some((found) => !found.length)) return;
    // the closest option speaks: one the value is at least of the kind of (its issues are inside
    // it, not about it), and of those the one that went wrong the least
    const distance = (found: readonly ISettingsIssue[]): number => (found.some((issue) => issue.path === path) ? 1000 : 0) + found.length;
    const closest = tries.reduce((best, found) => (distance(found) < distance(best) ? found : best));
    issues.push(...closest);
    return;
  }
  if (Array.isArray(schema.allOf)) for (const part of schema.allOf as TSchema[]) check(value, part, path, root, issues);
  if (isObject(schema.not)) {
    const found: ISettingsIssue[] = [];
    check(value, schema.not, path, root, found);
    if (!found.length) {
      issues.push({ kind: 'value', path, message: `is not allowed here (${shown(value)})` });
      return;
    }
  }
  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    issues.push({ kind: 'value', path, message: `must be ${shown(schema.const)}, not ${shown(value)}` });
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    issues.push({ kind: 'value', path, message: `must be one of ${schema.enum.map(shown).join(', ')}, not ${shown(value)}` });
    return;
  }
  const types = Array.isArray(schema.type) ? schema.type as string[] : typeof schema.type === 'string' ? [schema.type] : [];
  if (types.length && !types.some((type) => fits(value, type))) {
    const also = schema.bindable !== undefined ? ' (or a reference like {"$ref": "i18n/t1"})' : '';
    issues.push({ kind: 'value', path, message: `must be ${types.join(' or ')}${also}, not ${typeOf(value)} ${shown(value)}` });
    return;
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) issues.push({ kind: 'value', path, message: `must be at least ${schema.minLength} characters` });
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) issues.push({ kind: 'value', path, message: `must be at most ${schema.maxLength} characters` });
    if (typeof schema.pattern === 'string') {
      let pattern: RegExp | null = null;
      try {
        pattern = new RegExp(schema.pattern, 'u');
      } catch { /* a pattern this engine cannot read checks nothing */ }
      // the pattern itself says nothing to a person — the setting's description says the form
      if (pattern && !pattern.test(value)) issues.push({ kind: 'value', path, message: `is not in the form this setting takes: ${shown(value)}` });
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) issues.push({ kind: 'value', path, message: `must be at least ${schema.minimum}` });
    if (typeof schema.maximum === 'number' && value > schema.maximum) issues.push({ kind: 'value', path, message: `must be at most ${schema.maximum}` });
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) issues.push({ kind: 'value', path, message: `must be more than ${schema.exclusiveMinimum}` });
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) issues.push({ kind: 'value', path, message: `must be less than ${schema.exclusiveMaximum}` });
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) issues.push({ kind: 'value', path, message: `must have at least ${schema.minItems} items` });
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) issues.push({ kind: 'value', path, message: `must have at most ${schema.maxItems} items` });
    if (isObject(schema.items)) value.forEach((item, i) => check(item, schema.items as TSchema, join(path, i), root, issues));
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties as Record<string, TSchema> : {};
    for (const key of Array.isArray(schema.required) ? schema.required as string[] : []) {
      if (value[key] === undefined) issues.push({ kind: 'missing', path: join(path, key), message: 'is required' });
    }
    const names = isObject(schema.propertyNames) ? schema.propertyNames : null;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (key in properties) {
        check(item, properties[key], join(path, key), root, issues);
        continue;
      }
      if (names) {
        const found: ISettingsIssue[] = [];
        check(key, names, '', root, found);
        if (found.length) {
          const allowed = allowedNames(names, root);
          issues.push({ kind: 'unknown', path: join(path, key), message: `is not a name allowed here${allowed.length ? `: ${allowed.join(', ')}` : ''}` });
          continue;
        }
      }
      if (schema.additionalProperties === false) {
        const known = Object.keys(properties);
        issues.push({ kind: 'unknown', path: join(path, key), message: `is no setting here${known.length ? ` — there are: ${known.join(', ')}` : ''}` });
      } else if (isObject(schema.additionalProperties)) {
        check(item, schema.additionalProperties, join(path, key), root, issues);
      }
    }
  }
}

/** what is wrong with `settings` by `schema` — nothing, when the list is empty */
export function checkSettings(schema: TSchema, settings: unknown): ISettingsIssue[] {
  const issues: ISettingsIssue[] = [];
  check(settings ?? {}, schema, '', schema, issues);
  return issues;
}

// ---- a page's blocks against the catalog ----

/** a catalog entry as far as settings go: what it is, and its schema when it describes its settings */
export interface ICatalogSettingsEntry {
  readonly id: string;
  readonly reference: { readonly namespace: string; readonly name: string; readonly type: string; readonly version: string };
  readonly settings?: TSchema;
}

/** the schema a block reference is checked by — its own version's, else the newest version's of the block that has one */
export interface IBlockSchema {
  readonly schema: TSchema;
  readonly version: string;
  /** false — another version's: the block's own describes nothing */
  readonly own: boolean;
}

export type TBlockSchemaOf = (reference: string) => IBlockSchema | null;

const REFERENCE_RE = /^_ns_(.+?)_t_([a-z][A-Za-z0-9]*)_n_(.+)_v_([A-Za-z0-9_]+)$/;

const newer = (a: string, b: string): number => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/** where the catalog's blocks find their schemas */
export function blockSchemas(entries: readonly ICatalogSettingsEntry[]): TBlockSchemaOf {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const newest = new Map<string, ICatalogSettingsEntry>();
  for (const entry of entries) {
    if (!entry.settings) continue;
    const key = `${entry.reference.namespace}/${entry.reference.type}/${entry.reference.name}`;
    const held = newest.get(key);
    if (!held || newer(entry.reference.version, held.reference.version) > 0) newest.set(key, entry);
  }
  return (reference) => {
    const own = byId.get(reference);
    if (own?.settings) return { schema: own.settings, version: own.reference.version, own: true };
    const m = REFERENCE_RE.exec(reference);
    const other = m ? newest.get(`${m[1]}/${m[2]}/${m[3]}`) : undefined;
    return other?.settings ? { schema: other.settings, version: other.reference.version, own: false } : null;
  };
}

/** a node of a page's tree, as far as settings go */
export interface ISettingsNode {
  readonly id: string;
  readonly reference: string;
  readonly settings?: unknown;
  readonly children?: readonly ISettingsNode[];
}

export interface INodeSettingsIssue extends ISettingsIssue {
  readonly node: string;
  readonly reference: string;
  /** the version whose schema checked it, when not the block's own */
  readonly by?: string;
}

/** one node's settings against its block's schema — nothing, when its block describes none */
export function nodeSettingsIssues(node: ISettingsNode, schemaOf: TBlockSchemaOf): INodeSettingsIssue[] {
  const described = schemaOf(node.reference);
  if (!described) return [];
  return checkSettings(described.schema, node.settings).map((issue) => ({
    ...issue,
    node: node.id,
    reference: node.reference,
    ...(described.own ? {} : { by: described.version }),
  }));
}

/** every block of a tree under `root` (the root itself — a page — is no block) against its schema */
export function treeSettingsIssues(root: ISettingsNode, schemaOf: TBlockSchemaOf): INodeSettingsIssue[] {
  const issues: INodeSettingsIssue[] = [];
  const walk = (node: ISettingsNode): void => {
    issues.push(...nodeSettingsIssues(node, schemaOf));
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of root.children ?? []) walk(child);
  return issues;
}

/** an issue in a line: `<node> (<namespace>/<name>) › <path>: <what is wrong>` */
export function settingsIssueLine(issue: INodeSettingsIssue): string {
  const m = REFERENCE_RE.exec(issue.reference);
  const block = m ? `${m[1]}/${m[3]}` : issue.reference;
  return `${issue.node} (${block}) › ${issue.path || 'settings'}: ${issue.message}${issue.by ? ` (checked by version ${issue.by})` : ''}`;
}
