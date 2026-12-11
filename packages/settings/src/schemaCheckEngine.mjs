// Pure zero-dependency JSON Schema checker shared between TypeScript (`@mosetta/settings/check`)
// and plain Node.js CLI (`@mosetta/settings/portable`).

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const isReference = (value) => isObject(value) && typeof value.$ref === 'string' && Object.keys(value).length === 1;

const typeOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
};

const fits = (value, type) => {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
};

const shown = (value) => {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 60 ? `${text.slice(0, 57)}…` : text;
};

const join = (path, key) => (path ? `${path}.${key}` : String(key));

function resolveSchemaRef(schema, root) {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return schema;
  let at = root;
  for (const part of ref.slice(2).split('/')) {
    at = isObject(at) ? at[decodeURIComponent(part.replace(/~1/g, '/').replace(/~0/g, '~'))] : undefined;
  }
  return isObject(at) ? resolveSchemaRef(at, root) : {};
}

function allowedNames(raw, root) {
  const schema = resolveSchemaRef(raw, root);
  if (Array.isArray(schema.enum)) return schema.enum.filter((name) => typeof name === 'string');
  const options = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : [];
  return options.flatMap((option) => allowedNames(option, root));
}

class SettingsSchemaValidator {
  constructor(root) {
    this.root = root;
  }

  validate(settings) {
    const issues = [];
    this.checkNode({ value: settings ?? {}, schema: this.root, path: '' }, issues);
    return issues;
  }

  checkNode(rawTarget, issues) {
    const schema = resolveSchemaRef(rawTarget.schema, this.root);
    const target = { value: rawTarget.value, schema, path: rawTarget.path };
    if (schema.bindable !== undefined && isReference(target.value)) return;
    if (this.checkUnion(target, issues)) return;
    if (Array.isArray(schema.allOf)) {
      for (const part of schema.allOf) {
        this.checkNode({ value: target.value, schema: part, path: target.path }, issues);
      }
    }
    if (this.checkScalarConstraints(target, issues)) return;
    if (typeof target.value === 'string') this.checkString(target.value, target, issues);
    else if (typeof target.value === 'number') this.checkNumber(target.value, target, issues);
    else if (Array.isArray(target.value)) this.checkArray(target.value, target, issues);
    else if (isObject(target.value)) this.checkObject(target.value, target, issues);
  }

  checkUnion(target, issues) {
    const options = Array.isArray(target.schema.anyOf)
      ? target.schema.anyOf
      : Array.isArray(target.schema.oneOf)
        ? target.schema.oneOf
        : null;
    if (!options) return false;
    const tries = options.map((option) => {
      const found = [];
      this.checkNode({ value: target.value, schema: option, path: target.path }, found);
      return found;
    });
    if (tries.some((found) => !found.length)) return true;
    const distance = (found) => (found.some((issue) => issue.path === target.path) ? 1000 : 0) + found.length;
    const closest = tries.reduce((best, found) => (distance(found) < distance(best) ? found : best));
    issues.push(...closest);
    return true;
  }

  checkScalarConstraints(target, issues) {
    const { value, schema, path } = target;
    if (isObject(schema.not)) {
      const found = [];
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
    const types = Array.isArray(schema.type) ? schema.type : typeof schema.type === 'string' ? [schema.type] : [];
    if (types.length && !types.some((type) => fits(value, type))) {
      const also = schema.bindable !== undefined ? ' (or a reference like {"$ref": "i18n/t1"})' : '';
      issues.push({ kind: 'value', path, message: `must be ${types.join(' or ')}${also}, not ${typeOf(value)} ${shown(value)}` });
      return true;
    }
    return false;
  }

  checkString(value, target, issues) {
    const { schema, path } = target;
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      issues.push({ kind: 'value', path, message: `must be at least ${schema.minLength} characters` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      issues.push({ kind: 'value', path, message: `must be at most ${schema.maxLength} characters` });
    }
    if (typeof schema.pattern !== 'string') return;
    let pattern = null;
    try {
      pattern = new RegExp(schema.pattern, 'u');
    } catch {
      // fallback: uncompilable pattern checks nothing
    }
    if (pattern && !pattern.test(value)) {
      issues.push({ kind: 'value', path, message: `is not in the form this setting takes: ${shown(value)}` });
    }
  }

  checkNumber(value, target, issues) {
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

  checkArray(value, target, issues) {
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

  checkExtraProperty(entry, target, issues) {
    const [key, item] = entry;
    const { schema, path } = target;
    const properties = isObject(schema.properties) ? schema.properties : {};
    const names = isObject(schema.propertyNames) ? schema.propertyNames : null;
    if (names) {
      const found = [];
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

  checkObject(value, target, issues) {
    const { schema, path } = target;
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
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

export function checkSettings(schema, settings) {
  return new SettingsSchemaValidator(schema).validate(settings);
}
