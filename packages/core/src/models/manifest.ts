import { ManifestValidationError } from '../errors/manifestError';
import { isValidPackageName } from '../naming.mjs';

export const FORBIDDEN_MOSETTA_MANIFEST_KEYS = [
  'brand',
  'namespace',
  'type',
  'libraries',
  'devLibraries',
  'publish',
  'id',
  'tileHosts',
  'devPages',
] as const;

export const ALLOWED_MOSETTA_MANIFEST_KEYS = [
  'title',
  'description',
  'icon',
  'cover',
  'base',
  'internal',
  'permissions',
  'service',
  'workbench',
  'telemetryEvents',
  'excludeLibraries',
  'assetExtensions',
  'buildConfigWasm',
  'source',
] as const;

const WORKBENCH_ROLES = ['assistant', 'transcribe', 'translate', 'tools', 'icon'] as const;
const FORBIDDEN_SET: ReadonlySet<string> = new Set(FORBIDDEN_MOSETTA_MANIFEST_KEYS);
const ALLOWED_SET: ReadonlySet<string> = new Set(ALLOWED_MOSETTA_MANIFEST_KEYS);
const WORKBENCH_ROLE_SET: ReadonlySet<string> = new Set(WORKBENCH_ROLES);

const SERVICE_GRANT_RE = /^(?:@(?:previews|media|code|repositories)|(?:@[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*)?)$/;
const WORKBENCH_ACTION_RE = /^[a-z][a-zA-Z0-9-]*(?:\/[a-z][a-zA-Z0-9-]*)*\.[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PERMISSION_NAME_RE = /^(?!.*\.\.)(?:@[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9][a-z0-9._-]*(?<!\.)(?:\.[a-z][a-z0-9-]*)+$/;
const HOST_URL_RE = /(?:https?:\/\/(?:[a-z0-9-]+\.)?|\b)mosetta\.(?:org|dev|link)\b/i;

export type TWorkbenchRole = (typeof WORKBENCH_ROLES)[number];

export interface IMosettaServiceConfig {
  readonly grant: readonly string[];
}

export interface IMosettaWorkbenchConfig {
  readonly assistant?: string;
  readonly transcribe?: string;
  readonly translate?: string;
  readonly tools?: string;
  readonly icon?: string;
}

export interface IMosettaPermissionDeclaration {
  readonly name: string;
  readonly title: string;
  readonly about: string;
  readonly target: 'resource' | 'project';
}

export interface IMosettaManifest {
  readonly title?: string;
  readonly description?: string;
  readonly icon?: string;
  readonly cover?: string;
  readonly base?: boolean;
  readonly internal?: boolean;
  readonly permissions?: readonly IMosettaPermissionDeclaration[];
  readonly service?: IMosettaServiceConfig;
  readonly workbench?: IMosettaWorkbenchConfig;
  readonly telemetryEvents?: string;
  readonly excludeLibraries?: readonly string[];
  readonly assetExtensions?: readonly string[];
  readonly buildConfigWasm?: Readonly<Record<string, string>>;
  readonly source?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a string contains a Mosetta host URL (`mosetta.org`, `mosetta.dev`, `mosetta.link`). */
export function containsHostUrl(value: string): boolean {
  return HOST_URL_RE.test(value);
}

function assertNoHostUrls(value: unknown, context: string): void {
  if (typeof value === 'string') {
    if (containsHostUrl(value)) {
      throw new ManifestValidationError('host URLs (mosetta.org, mosetta.dev, mosetta.link) are forbidden in palette manifests', context);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoHostUrls(item, `${context}[${index}]`));
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) assertNoHostUrls(v, `${context}.${k}`);
  }
}

function readOptionalString(obj: Record<string, unknown>, key: string, context: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new ManifestValidationError(`${key} must be a non-empty string`, context);
  }
  return value.trim();
}

function readOptionalBoolean(obj: Record<string, unknown>, key: string, context: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new ManifestValidationError(`${key} must be a boolean`, context);
  }
  return value;
}

function parseExcludeLibraries(raw: unknown, context: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ManifestValidationError('excludeLibraries must be an array', context);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !isValidPackageName(item)) {
      throw new ManifestValidationError(`excludeLibraries entry "${String(item)}" is not a valid package name`, context);
    }
    out.push(item);
  }
  return out;
}

function parseAssetExtensions(raw: unknown, context: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ManifestValidationError('assetExtensions must be an array', context);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.startsWith('.') || item.length < 2) {
      throw new ManifestValidationError(`assetExtensions entry "${String(item)}" must start with "."`, context);
    }
    out.push(item);
  }
  return out;
}

function parseBuildConfigWasm(raw: unknown, context: string): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new ManifestValidationError('buildConfigWasm must be an object', context);
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val !== 'string' || !val.trim()) {
      throw new ManifestValidationError(`buildConfigWasm.${key} must be a non-empty string specifier`, context);
    }
    out[key] = val.trim();
  }
  return out;
}

function parseService(raw: unknown, context: string): IMosettaServiceConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new ManifestValidationError('service must be an object { grant: [...] }', context);
  for (const key of Object.keys(raw)) {
    if (key !== 'grant') throw new ManifestValidationError(`service.${key} is unknown — only "grant" is allowed`, context);
  }
  const grant = raw.grant ?? [];
  if (!Array.isArray(grant) || grant.length > 32) {
    throw new ManifestValidationError('service.grant must be an array of at most 32 grants', context);
  }
  for (const g of grant) {
    if (typeof g !== 'string' || !SERVICE_GRANT_RE.test(g)) {
      throw new ManifestValidationError(`service.grant entry "${String(g)}" is invalid`, context);
    }
  }
  return { grant: [...new Set(grant)] };
}

function parseWorkbench(raw: unknown, context: string): IMosettaWorkbenchConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new ManifestValidationError('workbench must be an object', context);
  for (const key of Object.keys(raw)) {
    if (!WORKBENCH_ROLE_SET.has(key)) {
      throw new ManifestValidationError(`workbench.${key} is unknown — allowed: ${WORKBENCH_ROLES.join(', ')}`, context);
    }
  }
  const out: { -readonly [K in keyof IMosettaWorkbenchConfig]: IMosettaWorkbenchConfig[K] } = {};
  for (const role of WORKBENCH_ROLES) {
    const val = raw[role];
    if (val === undefined) continue;
    if (typeof val !== 'string' || !WORKBENCH_ACTION_RE.test(val)) {
      throw new ManifestValidationError(`workbench.${role} must be "<tile>.<action>"`, context);
    }
    out[role] = val;
  }
  return out;
}

function assertBoundedText(value: unknown, maxLen: number, errorMessage: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen) {
    throw new ManifestValidationError(errorMessage, 'package.json#mosetta.permissions');
  }
  return value.trim();
}

function parsePermissionItem(item: unknown, seen: Set<string>, at: string): IMosettaPermissionDeclaration {
  if (!isPlainObject(item)) throw new ManifestValidationError('permission entry must be an object', at);
  for (const key of Object.keys(item)) {
    if (!['name', 'title', 'about', 'target'].includes(key)) {
      throw new ManifestValidationError(`unknown permission key "${key}"`, at);
    }
  }
  const { name, title, about, target } = item;
  if (typeof name !== 'string' || name.length > 200 || !PERMISSION_NAME_RE.test(name)) {
    throw new ManifestValidationError('permission name must be "<pkg>.<operation>"', at);
  }
  const cleanTitle = assertBoundedText(title, 160, `${at}: permission title must be a non-empty string (<= 160 chars)`);
  const cleanAbout = assertBoundedText(about, 2000, `${at}: permission about must be a non-empty string (<= 2000 chars)`);
  if (target !== 'resource' && target !== 'project') {
    throw new ManifestValidationError('permission target must be "resource" or "project"', at);
  }
  if (seen.has(name)) throw new ManifestValidationError(`duplicate permission "${name}"`, at);
  seen.add(name);
  return { name, title: cleanTitle, about: cleanAbout, target };
}

function parsePermissions(raw: unknown, context: string): readonly IMosettaPermissionDeclaration[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 200) {
    throw new ManifestValidationError('permissions must be an array of at most 200 entries', context);
  }
  const seen = new Set<string>();
  return raw.map((item, idx) => parsePermissionItem(item, seen, `${context}.permissions[${idx}]`));
}

function assertManifestKeys(obj: Record<string, unknown>, context: string): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SET.has(key)) {
      throw new ManifestValidationError(`forbidden field "${key}" must not appear in package.json#mosetta`, context);
    }
    if (!ALLOWED_SET.has(key)) {
      throw new ManifestValidationError(`unknown field "${key}" in package.json#mosetta`, context);
    }
  }
}

const STRING_KEYS = ['title', 'description', 'icon', 'cover', 'telemetryEvents', 'source'] as const;
const BOOLEAN_KEYS = ['base', 'internal'] as const;

type TMutableManifest = { -readonly [K in keyof IMosettaManifest]: IMosettaManifest[K] };

function collectScalarFields(raw: Record<string, unknown>, context: string): TMutableManifest {
  const out: TMutableManifest = {};
  for (const key of STRING_KEYS) {
    const val = readOptionalString(raw, key, context);
    if (val !== undefined) out[key] = val;
  }
  for (const key of BOOLEAN_KEYS) {
    const val = readOptionalBoolean(raw, key, context);
    if (val !== undefined) out[key] = val;
  }
  return out;
}

/** Validate and normalize a palette's `package.json#mosetta` manifest object. */
export function parseMosettaManifest(raw: unknown, context = 'package.json#mosetta'): IMosettaManifest {
  if (!isPlainObject(raw)) {
    throw new ManifestValidationError('must be a plain object', context);
  }
  assertManifestKeys(raw, context);
  assertNoHostUrls(raw, context);

  const out = collectScalarFields(raw, context);
  const permissions = parsePermissions(raw.permissions, context);
  if (permissions !== undefined) out.permissions = permissions;
  const service = parseService(raw.service, context);
  if (service !== undefined) out.service = service;
  const workbench = parseWorkbench(raw.workbench, context);
  if (workbench !== undefined) out.workbench = workbench;
  const excludeLibraries = parseExcludeLibraries(raw.excludeLibraries, context);
  if (excludeLibraries !== undefined) out.excludeLibraries = excludeLibraries;
  const assetExtensions = parseAssetExtensions(raw.assetExtensions, context);
  if (assetExtensions !== undefined) out.assetExtensions = assetExtensions;
  const buildConfigWasm = parseBuildConfigWasm(raw.buildConfigWasm, context);
  if (buildConfigWasm !== undefined) out.buildConfigWasm = buildConfigWasm;

  return out;
}
