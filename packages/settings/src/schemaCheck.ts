export interface ISettingsIssue {
  /** where, as a dotted path into the settings (`styles.root.base`); empty — the settings themselves */
  readonly path: string;
  readonly message: string;
  /** what is wrong: a setting the block does not have (it can go), one it needs and lacks, or a value it does not take */
  readonly kind: 'unknown' | 'missing' | 'value';
}

export type TSchema = Readonly<Record<string, unknown>>;

interface ICheckTarget {
  readonly value: unknown;
  readonly schema: TSchema;
  readonly path: string;
}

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
function resolveSchemaRef(schema: TSchema, root: TSchema): TSchema {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return schema;
  let at: unknown = root;
  for (const part of ref.slice(2).split('/')) {
    at = isObject(at) ? at[decodeURIComponent(part.replace(/~1/g, '/').replace(/~0/g, '~'))] : undefined;
  }
  return isObject(at) ? resolveSchemaRef(at, root) : {};
}

/** the names a property-names schema lists, wherever in it they are */
function allowedNames(raw: TSchema, root: TSchema): string[] {
  const schema = resolveSchemaRef(raw, root);
  if (Array.isArray(schema.enum)) return schema.enum.filter((name): name is string => typeof name === 'string');
  const options = (Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : []) as TSchema[];
  return options.flatMap((option) => allowedNames(option, root));
}

/** Validates block settings values against the JSON Schema subset emitted for tile catalogs. */
class SettingsSchemaValidator {
  constructor(private readonly root: TSchema) {}

  validate(settings: unknown): ISettingsIssue[] {
    const issues: ISettingsIssue[] = [];
    this.checkNode({ value: settings ?? {}, schema: this.root, path: '' }, issues);
    return issues;
  }

  private checkNode(rawTarget: ICheckTarget, issues: ISettingsIssue[]): void {
    const schema = resolveSchemaRef(rawTarget.schema, this.root);
    const target: ICheckTarget = { value: rawTarget.value, schema, path: rawTarget.path };
    if (schema.bindable !== undefined && isReference(target.value)) return;
    if (this.checkUnion(target, issues)) return;
    if (Array.isArray(schema.allOf)) {
      for (const part of schema.allOf as TSchema[]) {
        this.checkNode({ value: target.value, schema: part, path: target.path }, issues);
      }
    }
    if (this.checkScalarConstraints(target, issues)) return;
    if (typeof target.value === 'string') this.checkString(target.value, target, issues);
    else if (typeof target.value === 'number') this.checkNumber(target.value, target, issues);
    else if (Array.isArray(target.value)) this.checkArray(target.value, target, issues);
    else if (isObject(target.value)) this.checkObject(target.value, target, issues);
  }

  private checkUnion(target: ICheckTarget, issues: ISettingsIssue[]): boolean {
    const options = Array.isArray(target.schema.anyOf)
      ? target.schema.anyOf as TSchema[]
      : Array.isArray(target.schema.oneOf)
        ? target.schema.oneOf as TSchema[]
        : null;
    if (!options) return false;
    const tries = options.map((option) => {
      const found: ISettingsIssue[] = [];
      this.checkNode({ value: target.value, schema: option, path: target.path }, found);
      return found;
    });
    if (tries.some((found) => !found.length)) return true;
    // the closest option speaks: one the value is at least of the kind of (its issues are inside
    // it, not about it), and of those the one that went wrong the least
    const distance = (found: readonly ISettingsIssue[]): number => (found.some((issue) => issue.path === target.path) ? 1000 : 0) + found.length;
    const closest = tries.reduce((best, found) => (distance(found) < distance(best) ? found : best));
    issues.push(...closest);
    return true;
  }

  private checkScalarConstraints(target: ICheckTarget, issues: ISettingsIssue[]): boolean {
    const { value, schema, path } = target;
    if (isObject(schema.not)) {
      const found: ISettingsIssue[] = [];
      this.checkNode({ value, schema: schema.not, path }, found);
      if (!found.length) {
        issues.push({ kind: 'value', path, message: `is not allowed here (${shown(value)})` });
        return true;
      }
    }
    if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) {
      issues.push({ kind: 'value', path, message: `must be ${shown(schema.const)}, not ${shown(value)}` });
      return true;
    }
    if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
      issues.push({ kind: 'value', path, message: `must be one of ${schema.enum.map(shown).join(', ')}, not ${shown(value)}` });
      return true;
    }
    const types = Array.isArray(schema.type) ? schema.type as string[] : typeof schema.type === 'string' ? [schema.type] : [];
    if (types.length && !types.some((type) => fits(value, type))) {
      const also = schema.bindable !== undefined ? ' (or a reference like {"$ref": "i18n/t1"})' : '';
      issues.push({ kind: 'value', path, message: `must be ${types.join(' or ')}${also}, not ${typeOf(value)} ${shown(value)}` });
      return true;
    }
    return false;
  }

  private checkString(value: string, target: ICheckTarget, issues: ISettingsIssue[]): void {
    const { schema, path } = target;
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      issues.push({ kind: 'value', path, message: `must be at least ${schema.minLength} characters` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      issues.push({ kind: 'value', path, message: `must be at most ${schema.maxLength} characters` });
    }
    if (typeof schema.pattern !== 'string') return;
    let pattern: RegExp | null = null;
    try {
      pattern = new RegExp(schema.pattern, 'u');
    } catch {
      // fallback: a pattern this engine cannot compile checks nothing
    }
    // the pattern itself says nothing to a person — the setting's description says the form
    if (pattern && !pattern.test(value)) {
      issues.push({ kind: 'value', path, message: `is not in the form this setting takes: ${shown(value)}` });
    }
  }

  private checkNumber(value: number, target: ICheckTarget, issues: ISettingsIssue[]): void {
    const { schema, path } = target;
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      issues.push({ kind: 'value', path, message: `must be at least ${schema.minimum}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      issues.push({ kind: 'value', path, message: `must be at most ${schema.maximum}` });
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      issues.push({ kind: 'value', path, message: `must be more than ${schema.exclusiveMinimum}` });
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      issues.push({ kind: 'value', path, message: `must be less than ${schema.exclusiveMaximum}` });
    }
  }

  private checkArray(value: unknown[], target: ICheckTarget, issues: ISettingsIssue[]): void {
    const { schema, path } = target;
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      issues.push({ kind: 'value', path, message: `must have at least ${schema.minItems} items` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      issues.push({ kind: 'value', path, message: `must have at most ${schema.maxItems} items` });
    }
    if (isObject(schema.items)) {
      const itemSchema = schema.items;
      value.forEach((item, index) => this.checkNode({ value: item, schema: itemSchema, path: join(path, index) }, issues));
    }
  }

  private checkExtraProperty(
    entry: readonly [string, unknown],
    target: ICheckTarget,
    issues: ISettingsIssue[],
  ): void {
    const [key, item] = entry;
    const { schema, path } = target;
    const properties = isObject(schema.properties) ? schema.properties as Record<string, TSchema> : {};
    const names = isObject(schema.propertyNames) ? schema.propertyNames : null;
    if (names) {
      const found: ISettingsIssue[] = [];
      this.checkNode({ value: key, schema: names, path: '' }, found);
      if (found.length) {
        const allowed = allowedNames(names, this.root);
        issues.push({ kind: 'unknown', path: join(path, key), message: `is not a name allowed here${allowed.length ? `: ${allowed.join(', ')}` : ''}` });
        return;
      }
    }
    if (schema.additionalProperties === false) {
      const known = Object.keys(properties);
      issues.push({ kind: 'unknown', path: join(path, key), message: `is no setting here${known.length ? ` — there are: ${known.join(', ')}` : ''}` });
    } else if (isObject(schema.additionalProperties)) {
      this.checkNode({ value: item, schema: schema.additionalProperties, path: join(path, key) }, issues);
    }
  }

  private checkObject(value: Record<string, unknown>, target: ICheckTarget, issues: ISettingsIssue[]): void {
    const { schema, path } = target;
    const properties = isObject(schema.properties) ? schema.properties as Record<string, TSchema> : {};
    for (const key of Array.isArray(schema.required) ? schema.required as string[] : []) {
      if (value[key] === undefined) issues.push({ kind: 'missing', path: join(path, key), message: 'is required' });
    }
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (key in properties) {
        this.checkNode({ value: item, schema: properties[key], path: join(path, key) }, issues);
      } else {
        this.checkExtraProperty([key, item], target, issues);
      }
    }
  }
}

/** what is wrong with `settings` by `schema` — nothing, when the list is empty */
export function checkSettings(schema: TSchema, settings: unknown): ISettingsIssue[] {
  return new SettingsSchemaValidator(schema).validate(settings);
}
