// Local `.env.local` parsing and missing-secret diagnostics for `mosetta dev --site <url>` (zero secret values logged).
import fs from 'node:fs';
import path from 'node:path';
import type { DevTwinCacheStore, ICachedPaletteRelease } from './twinCache';

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_CALL_RE = /\bsecrets\.get\(\s*['"]([A-Z][A-Z0-9_]{0,63})['"]\s*\)/g;

export interface IDeclaredSecretRequirement {
  readonly scope: string;
  readonly name: string;
  readonly source: string;
}

export interface ISecretDiagnosticsResult {
  readonly present: readonly string[];
  readonly missing: readonly IDeclaredSecretRequirement[];
}

/** Parses `.env.local` `KEY=VALUE` lines without mutating `process.env` or logging secret values. */
export function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!SECRET_NAME_RE.test(key)) continue;
    let value = cleaned.slice(eq + 1).trim();
    const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''));
    if (quoted && value.length >= 2) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

/** Reads `.env.local` from `appRoot` if present, returning an empty map otherwise. */
export function readDotEnvLocal(appRoot: string): Record<string, string> {
  try {
    return parseDotEnv(fs.readFileSync(path.join(appRoot, '.env.local'), 'utf8'));
  } catch {
    // fallback: absent or unreadable .env.local means no local env overrides
    return {};
  }
}

function addScopeSecretKeys(scopeEntries: unknown, keys: Set<string>): void {
  if (!scopeEntries || typeof scopeEntries !== 'object' || Array.isArray(scopeEntries)) return;
  for (const [name, value] of Object.entries(scopeEntries as Record<string, unknown>)) {
    if (SECRET_NAME_RE.test(name) && typeof value === 'string') keys.add(name);
  }
}

/** Reads all configured secret key names (never values) from `.mosetta/secrets.json` and `.env.local`. */
export function readLocalConfiguredSecretKeys(appRoot: string): Set<string> {
  const keys = new Set<string>();
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(appRoot, '.mosetta', 'secrets.json'), 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const scopeEntries of Object.values(parsed as Record<string, unknown>)) {
        addScopeSecretKeys(scopeEntries, keys);
      }
    }
  } catch {
    // fallback: missing or invalid .mosetta/secrets.json yields no keys
  }
  for (const name of Object.keys(readDotEnvLocal(appRoot))) keys.add(name);
  return keys;
}

function collectSecretsFromText(
  text: string,
  origin: { readonly scope: string; readonly source: string },
  out: Map<string, IDeclaredSecretRequirement>,
): void {
  SECRET_CALL_RE.lastIndex = 0;
  let match = SECRET_CALL_RE.exec(text);
  while (match) {
    const name = match[1];
    if (!out.has(name)) out.set(name, { scope: origin.scope, name, source: origin.source });
    match = SECRET_CALL_RE.exec(text);
  }
}

function collectActionSecrets(action: unknown, palette: string, out: Map<string, IDeclaredSecretRequirement>): void {
  if (!action || typeof action !== 'object') return;
  const typed = action as { secrets?: unknown; requiredSecrets?: unknown };
  const list = typed.secrets ?? typed.requiredSecrets;
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (typeof item === 'string' && SECRET_NAME_RE.test(item) && !out.has(item)) {
      out.set(item, { scope: `/${palette}`, name: item, source: palette });
    }
  }
}

function collectDeclaredFromManifest(raw: unknown, palette: string, out: Map<string, IDeclaredSecretRequirement>): void {
  if (!raw || typeof raw !== 'object') return;
  const entities = (raw as { entities?: unknown }).entities;
  if (!Array.isArray(entities)) return;
  for (const entity of entities) {
    const actions = entity && typeof entity === 'object' ? (entity as { offers?: { actions?: unknown } }).offers?.actions : null;
    if (!Array.isArray(actions)) continue;
    for (const action of actions) collectActionSecrets(action, palette, out);
  }
}

function scanLocalServerFiles(
  localFiles: ReadonlyMap<string, Uint8Array | string> | undefined,
  localPackage: string | null,
  out: Map<string, IDeclaredSecretRequirement>,
): void {
  if (!localFiles) return;
  const decoder = new TextDecoder();
  const origin = { scope: localPackage ? `/${localPackage}` : '/', source: localPackage ?? 'local' };
  for (const [key, value] of localFiles) {
    if (!key.includes('private/')) continue;
    const text = typeof value === 'string' ? value : decoder.decode(value);
    if (key.endsWith('.js') || key.endsWith('.mjs')) {
      collectSecretsFromText(text, origin, out);
    } else if (key.endsWith('/manifest.json')) {
      try {
        collectDeclaredFromManifest(JSON.parse(text), origin.source, out);
      } catch {
        // safe: ignore malformed manifest during secret scan
      }
    }
  }
}

function scanCachedReleases(
  cache: DevTwinCacheStore | undefined,
  releases: readonly ICachedPaletteRelease[],
  out: Map<string, IDeclaredSecretRequirement>,
): void {
  if (!cache) return;
  const decoder = new TextDecoder();
  for (const release of releases) {
    const entry = release.files[`private/${release.palette}@${release.version}/manifest.json`];
    if (!entry) continue;
    const bytes = cache.readBlob(entry.sha256, false);
    if (!bytes) continue;
    try {
      collectDeclaredFromManifest(JSON.parse(decoder.decode(bytes)), release.palette, out);
    } catch {
      // safe: ignore malformed cached manifest during secret scan
    }
  }
}

/** Collects declared/referenced secret names across local and remote palettes and flags keys missing locally. */
export function diagnoseTwinSecrets(options: {
  readonly appRoot: string;
  readonly localPackage?: string | null;
  readonly localFiles?: ReadonlyMap<string, Uint8Array | string>;
  readonly cache?: DevTwinCacheStore;
  readonly cachedReleases?: readonly ICachedPaletteRelease[];
  readonly remoteDeclaredSecrets?: readonly { readonly scope: string; readonly name: string }[];
}): ISecretDiagnosticsResult {
  const required = new Map<string, IDeclaredSecretRequirement>();
  scanLocalServerFiles(options.localFiles, options.localPackage ?? null, required);
  scanCachedReleases(options.cache, options.cachedReleases ?? [], required);
  for (const item of options.remoteDeclaredSecrets ?? []) {
    if (SECRET_NAME_RE.test(item.name) && !required.has(item.name)) {
      required.set(item.name, { scope: item.scope || '/', name: item.name, source: 'remote-site' });
    }
  }

  const configured = readLocalConfiguredSecretKeys(options.appRoot);
  const present: string[] = [];
  const missing: IDeclaredSecretRequirement[] = [];
  for (const [name, req] of required) {
    if (configured.has(name)) present.push(name);
    else missing.push(req);
  }
  present.sort();
  missing.sort((a, b) => a.name.localeCompare(b.name));
  return { present, missing };
}

/** Formats user-facing startup hints for missing local secrets (strictly names, never values). */
export function formatMissingSecretHints(missing: readonly IDeclaredSecretRequirement[]): string[] {
  if (missing.length === 0) return [];
  const lines = [`missing local secret(s) (${missing.length}) — remote site secrets are never downloaded:`];
  for (const item of missing) {
    lines.push(`  - ${item.name} (scope ${item.scope}, used by ${item.source}) -> add to .env.local or run: printf '%s' "$${item.name}" | mosetta secret put ${item.name} --local`);
  }
  return lines;
}
