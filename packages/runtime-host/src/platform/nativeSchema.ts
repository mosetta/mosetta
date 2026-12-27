import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import type { IRuntimeSqlMigration } from '../types/runtimeTypes';
import { encodeBase64Bytes } from './sqlAdapter';

export const NATIVE_STORE_ENDPOINT = 'https://s3.native.internal/';
export const CABINET_PROJECTS_MODULE = '@mosetta/platform@0.0.56/projects/server';
export const EMPTY_CODE_INDEX_JSON = JSON.stringify({ version: 1, palettes: {} });

/**
 * Idempotent SQLite migrations for native platform content, drafts (CAS seq), previews,
 * media tickets/assets, AES-GCM sealed site secrets, palette sources, upgrade batches,
 * and first-party telemetry traces.
 */
export const NATIVE_PLATFORM_MIGRATIONS: readonly IRuntimeSqlMigration[] = [
  {
    name: 'native_0001_platform_state',
    sql: `
      CREATE TABLE IF NOT EXISTS native_pages (
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        pattern TEXT NOT NULL,
        live_rev INTEGER,
        title TEXT NOT NULL,
        body_text TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, kind, name)
      );
      CREATE TABLE IF NOT EXISTS native_drafts (
        draft_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        page_name TEXT NOT NULL,
        seq INTEGER NOT NULL,
        title TEXT NOT NULL,
        body_text TEXT NOT NULL,
        pattern TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_previews (
        token TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        page_name TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_media_tickets (
        ticket TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        incarnation TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        staging_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_media_assets (
        project_id TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        incarnation TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        staging_key TEXT NOT NULL,
        published INTEGER NOT NULL DEFAULT 0,
        public_key TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, resource_id, incarnation)
      );
      CREATE TABLE IF NOT EXISTS native_site_secrets (
        project_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        secret INTEGER NOT NULL,
        sealed_value TEXT NOT NULL,
        plain_value TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, scope, name)
      );
      CREATE TABLE IF NOT EXISTS native_palette_sources (
        project_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        content TEXT NOT NULL,
        snapshot INTEGER NOT NULL,
        PRIMARY KEY (project_id, file_path)
      );
      CREATE TABLE IF NOT EXISTS native_upgrade_batches (
        batch_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        palette TEXT NOT NULL,
        to_version TEXT NOT NULL,
        mode TEXT NOT NULL,
        rolled_back INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_telemetry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        stage TEXT NOT NULL,
        kind TEXT NOT NULL,
        attrs_json TEXT NOT NULL,
        ts_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_native_telemetry_trace ON native_telemetry_events (project_id, trace_id);
    `,
  },
];

/** Builds standard four-store connectors over `mosetta-storage` for `@mosetta/host-platform` services. */
export function nativeStoreProviders(
  project: IProjectRecord,
  endpoint: string = NATIVE_STORE_ENDPOINT,
): readonly IStoreConnector[] {
  return [
    {
      name: 'pub',
      store: 'public-code',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: 'code', prefix: `projects/${project.subdomain}/` },
    },
    {
      name: 'priv',
      store: 'private-code',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: 'code-private', prefix: `projects/${project.subdomain}/` },
    },
    {
      name: 'content',
      store: 'content',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: 'projects', prefix: project.storage.prefix },
    },
    {
      name: 'media',
      store: 'media',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: 'cdn', prefix: '' },
    },
  ];
}

/** Computes lowercase hex SHA-256 using WebCrypto (works identically in V8 isolates and Node). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes).buffer;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let hex = '';
  for (let i = 0; i < digest.length; i += 1) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/** Seals a secret value with AES-256-GCM using a SHA-256-derived KEK so plaintext is never stored. */
export async function sealSecretValue(plaintext: string, kekSecret: string): Promise<string> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.digest('SHA-256', enc.encode(kekSecret));
  const key = await crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext)),
  );
  return `v1:${encodeBase64Bytes(iv)}.${encodeBase64Bytes(ciphertext)}`;
}

const FORBIDDEN_CLIENT_IMPORTS = [
  /^node:/,
  /^cloudflare:/,
  /^@mosetta\/tenancy(?:\/|$)/,
  /^@mosetta\/auth-service(?:\/|$)/,
  /^@mosetta\/host-platform(?:\/|$)/,
];

/** Validates client-facet palette imports during `POST /v1/palettes/:subdomain/check`. */
export function checkClientFacetSource(filePath: string, source: string): readonly string[] {
  if (!filePath.endsWith('.tsx') && !filePath.endsWith('.ts')) return [];
  const diagnostics: string[] = [];
  const importRe = /\bfrom\s+['"]([^'"]+)['"]/g;
  let match = importRe.exec(source);
  while (match !== null) {
    const spec = match[1];
    if (FORBIDDEN_CLIENT_IMPORTS.some((re) => re.test(spec))) {
      diagnostics.push(`${filePath}: forbidden server/host import "${spec}" in client facet`);
    }
    match = importRe.exec(source);
  }
  return diagnostics;
}

/** Safely encodes JSON inside an HTML `<script>` element (`<` -> `\u003c`). */
export function safeTelemetryScriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}
