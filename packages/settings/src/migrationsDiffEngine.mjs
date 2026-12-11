// Pure zero-dependency settings migration runner & JSON Schema diff engine shared between
// TypeScript (`@mosetta/settings/check`) and plain Node.js CLI (`@mosetta/settings/portable`).

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSemver(version) {
  const match = SEMVER_RE.exec(String(version ?? ''));
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return String(left).localeCompare(String(right));
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

function cloneSettings(input) {
  try {
    return JSON.parse(JSON.stringify(input));
  } catch {
    return { ...input };
  }
}

export function defineMigrations(migrations) {
  return migrations;
}

export function validateMigrationsMap(migrations) {
  if (!isObject(migrations)) {
    return ['`migrations` must be a plain object mapping strict X.Y.Z versions to functions'];
  }
  const issues = [];
  for (const [version, step] of Object.entries(migrations)) {
    if (!SEMVER_RE.test(version)) {
      issues.push(`migration key "${version}" must be a strict X.Y.Z version`);
    }
    if (typeof step !== 'function') {
      issues.push(`migration "${version}" must be a function (settings) => nextSettings`);
    }
  }
  return issues;
}

export function selectMigrationSteps(migrations, fromVersion, toVersion) {
  if (!migrations || !parseSemver(fromVersion) || !parseSemver(toVersion)) return [];
  if (compareSemver(fromVersion, toVersion) >= 0) return [];
  return Object.keys(migrations)
    .filter((step) => parseSemver(step) !== null
      && compareSemver(step, fromVersion) > 0
      && compareSemver(step, toVersion) <= 0)
    .sort(compareSemver);
}

export function runSettingsMigrations({ migrations, settings, fromVersion, toVersion }) {
  const steps = selectMigrationSteps(migrations, fromVersion, toVersion);
  let current = cloneSettings(settings ?? {});
  const appliedSteps = [];
  for (const step of steps) {
    const fn = migrations?.[step];
    if (typeof fn !== 'function') {
      return { ok: false, failedStep: step, message: `migration step "${step}" is not a function`, appliedSteps };
    }
    try {
      const next = fn(cloneSettings(current));
      if (!isObject(next)) {
        return { ok: false, failedStep: step, message: `migration step "${step}" must return a plain settings object`, appliedSteps };
      }
      current = cloneSettings(next);
      appliedSteps.push(step);
    } catch (caught) {
      return {
        ok: false,
        failedStep: step,
        message: caught instanceof Error ? caught.message : String(caught),
        appliedSteps,
      };
    }
  }
  return { ok: true, settings: current, appliedSteps };
}

function joinPath(base, key) {
  return base ? `${base}.${key}` : key;
}

function resolveRef(root, node) {
  const ref = node.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return node;
  let cursor = root;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObject(cursor) || !(key in cursor)) return node;
    cursor = cursor[key];
  }
  return isObject(cursor) ? cursor : node;
}

function allowedTypesOf(schema) {
  if (typeof schema.type === 'string') return [schema.type];
  if (Array.isArray(schema.type)) return schema.type.filter((item) => typeof item === 'string');
  return [];
}

function isTypeCompatible(prevType, nextTypes) {
  return nextTypes.includes(prevType) || (prevType === 'integer' && nextTypes.includes('number'));
}

function allowedLiteralsOf(schema) {
  if ('const' in schema) return [schema.const];
  if (Array.isArray(schema.enum)) return [...schema.enum];
  return null;
}

function compareTypes(pair, changes) {
  const prevTypes = allowedTypesOf(pair.prev);
  const nextTypes = allowedTypesOf(pair.next);
  if (!prevTypes.length || !nextTypes.length) return true;
  if (!prevTypes.some((item) => !isTypeCompatible(item, nextTypes))) return true;
  changes.push({
    path: pair.path,
    kind: 'type_changed',
    breaking: true,
    message: `type changed from ${prevTypes.join('|')} to ${nextTypes.join('|')}`,
    before: pair.prev.type,
    after: pair.next.type,
  });
  return false;
}

function compareEnums(pair, changes) {
  const prevVals = allowedLiteralsOf(pair.prev);
  const nextVals = allowedLiteralsOf(pair.next);
  if (!prevVals && !nextVals) return;
  if (!prevVals && nextVals) {
    changes.push({
      path: pair.path,
      kind: 'enum_narrowed',
      breaking: true,
      message: `restricted to enum [${nextVals.map((v) => JSON.stringify(v)).join(', ')}]`,
      after: nextVals,
    });
    return;
  }
  if (prevVals && !nextVals) {
    changes.push({ path: pair.path, kind: 'enum_widened', breaking: false, message: 'enum restriction removed', before: prevVals });
    return;
  }
  const nextSet = new Set(nextVals.map((v) => JSON.stringify(v)));
  const removed = prevVals.filter((v) => !nextSet.has(JSON.stringify(v)));
  if (removed.length) {
    changes.push({
      path: pair.path,
      kind: 'enum_narrowed',
      breaking: true,
      message: `removed allowed value(s): ${removed.map((v) => JSON.stringify(v)).join(', ')}`,
      before: prevVals,
      after: nextVals,
    });
  }
  const prevSet = new Set(prevVals.map((v) => JSON.stringify(v)));
  const added = nextVals.filter((v) => !prevSet.has(JSON.stringify(v)));
  if (added.length) {
    changes.push({
      path: pair.path,
      kind: 'enum_widened',
      breaking: false,
      message: `added allowed value(s): ${added.map((v) => JSON.stringify(v)).join(', ')}`,
      before: prevVals,
      after: nextVals,
    });
  }
}

const LOWER_BOUNDS = ['minLength', 'minimum', 'exclusiveMinimum', 'minItems'];
const UPPER_BOUNDS = ['maxLength', 'maximum', 'exclusiveMaximum', 'maxItems'];

function compareConstraints(pair, changes) {
  for (const key of LOWER_BOUNDS) {
    const after = pair.next[key];
    const before = pair.prev[key];
    if (typeof after === 'number' && (typeof before !== 'number' || after > before)) {
      changes.push({ path: pair.path, kind: 'constraint_tightened', breaking: true, message: `${key} tightened (${typeof before === 'number' ? before : 'none'} -> ${after})`, before, after });
    }
  }
  for (const key of UPPER_BOUNDS) {
    const after = pair.next[key];
    const before = pair.prev[key];
    if (typeof after === 'number' && (typeof before !== 'number' || after < before)) {
      changes.push({ path: pair.path, kind: 'constraint_tightened', breaking: true, message: `${key} tightened (${typeof before === 'number' ? before : 'none'} -> ${after})`, before, after });
    }
  }
  if (typeof pair.next.pattern === 'string' && pair.next.pattern !== pair.prev.pattern) {
    changes.push({ path: pair.path, kind: 'constraint_tightened', breaking: true, message: `pattern changed to /${pair.next.pattern}/`, before: pair.prev.pattern, after: pair.next.pattern });
  }
}

function compareNodes(rawPair, ctx) {
  const guardKey = `${rawPair.path}|${typeof rawPair.prev.$ref === 'string' ? rawPair.prev.$ref : ''}|${typeof rawPair.next.$ref === 'string' ? rawPair.next.$ref : ''}`;
  if (ctx.seen.has(guardKey)) return;
  ctx.seen.add(guardKey);
  const pair = {
    path: rawPair.path || '$root',
    prev: resolveRef(ctx.prevRoot, rawPair.prev),
    next: resolveRef(ctx.nextRoot, rawPair.next),
  };
  if (!compareTypes(pair, ctx.changes)) return;
  compareEnums(pair, ctx.changes);
  compareConstraints(pair, ctx.changes);

  if (isObject(pair.prev.properties) || isObject(pair.next.properties)) {
    const prevProps = isObject(pair.prev.properties) ? pair.prev.properties : {};
    const nextProps = isObject(pair.next.properties) ? pair.next.properties : {};
    const prevReq = new Set(Array.isArray(pair.prev.required) ? pair.prev.required.filter((k) => typeof k === 'string') : []);
    const nextReq = new Set(Array.isArray(pair.next.required) ? pair.next.required.filter((k) => typeof k === 'string') : []);
    const rejectsExtra = pair.next.additionalProperties === false || pair.next.additionalProperties === undefined;
    for (const key of Object.keys(prevProps)) {
      const fieldPath = joinPath(rawPair.path, key);
      if (!(key in nextProps)) {
        if (rejectsExtra) ctx.changes.push({ path: fieldPath, kind: 'field_removed', breaking: true, message: `field "${fieldPath}" was removed` });
        continue;
      }
      if (!prevReq.has(key) && nextReq.has(key)) {
        ctx.changes.push({ path: fieldPath, kind: 'field_added_required', breaking: true, message: `optional field "${fieldPath}" became required` });
      }
      if (isObject(prevProps[key]) && isObject(nextProps[key])) {
        compareNodes({ path: fieldPath, prev: prevProps[key], next: nextProps[key] }, ctx);
      }
    }
    for (const key of Object.keys(nextProps)) {
      if (key in prevProps) continue;
      const fieldPath = joinPath(rawPair.path, key);
      const isReq = nextReq.has(key);
      ctx.changes.push({
        path: fieldPath,
        kind: isReq ? 'field_added_required' : 'field_added_optional',
        breaking: isReq,
        message: isReq ? `new required field "${fieldPath}" was added` : `optional field "${fieldPath}" was added`,
      });
    }
  }
  if (isObject(pair.prev.items) && isObject(pair.next.items)) {
    compareNodes({ path: joinPath(rawPair.path, '[]'), prev: pair.prev.items, next: pair.next.items }, ctx);
  }
}

export function diffSettingsSchemas(previous, next) {
  if (!isObject(previous) || !isObject(next)) {
    return { breaking: [], nonBreaking: [], hasBreaking: false };
  }
  const ctx = { prevRoot: previous, nextRoot: next, seen: new Set(), changes: [] };
  compareNodes({ path: '', prev: previous, next }, ctx);
  const breaking = ctx.changes.filter((change) => change.breaking);
  const nonBreaking = ctx.changes.filter((change) => !change.breaking);
  return { breaking, nonBreaking, hasBreaking: breaking.length > 0 };
}

function synthesizeValue(root, raw, depth) {
  if (depth > 8) return undefined;
  const schema = resolveRef(root, raw);
  if ('default' in schema) return schema.default;
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const branch = Array.isArray(schema.anyOf) ? schema.anyOf[0] : (Array.isArray(schema.oneOf) ? schema.oneOf[0] : null);
  if (isObject(branch)) return synthesizeValue(root, branch, depth + 1);
  const primary = allowedTypesOf(schema)[0] ?? null;
  if (primary === 'string') return typeof schema.minLength === 'number' && schema.minLength > 0 ? 'a'.repeat(Math.min(schema.minLength, 32)) : '';
  if (primary === 'number' || primary === 'integer') return typeof schema.minimum === 'number' ? schema.minimum : 0;
  if (primary === 'boolean') return false;
  if (primary === 'array') return [];
  if (primary === 'object' || isObject(schema.properties)) {
    const out = {};
    const props = isObject(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((k) => typeof k === 'string') : []);
    for (const [key, propSchema] of Object.entries(props)) {
      if (required.has(key) && isObject(propSchema)) out[key] = synthesizeValue(root, propSchema, depth + 1);
    }
    return out;
  }
  return null;
}

export function synthesizeSampleFromSchema(schema) {
  if (!isObject(schema)) return {};
  const value = synthesizeValue(schema, schema, 0);
  return isObject(value) ? { ...value } : {};
}
