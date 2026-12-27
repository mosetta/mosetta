import { contentBlobOf } from '@mosetta/content/manifest';
import { formatPrefabRef, parsePrefabRef } from '@mosetta/core/naming';
import { BackupIntegrityError } from './errors';
import { parseArchiveJson } from './siteArchiveFormat';
import { SiteRegistryState } from './siteRegistryState';
import type { ISiteStateRecord, TSiteRow } from './siteRegistryState';

const encoder = new TextEncoder();
const JSON_PATH = 'content/manifest.json';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function rewritePrefabRef(value: unknown, from: string, to: string): string | null {
  const ref = typeof value === 'string' ? parsePrefabRef(value) : null;
  return ref?.pkg === from ? formatPrefabRef(to, ref.name) : null;
}

function rewriteRootsEntry(raw: string, from: string, to: string): string {
  const entry = asRecord(parseArchiveJson(raw, 'Malformed archived roots entry'));
  if (!entry) throw new BackupIntegrityError('Malformed archived roots entry');
  let changed = false;
  const nextRoot = rewritePrefabRef(entry.root, from, to);
  if (nextRoot) {
    entry.root = nextRoot;
    changed = true;
  }
  if (Array.isArray(entry.variantPrefabs)) {
    entry.variantPrefabs = entry.variantPrefabs.map((item: unknown) => {
      const next = rewritePrefabRef(item, from, to);
      if (!next) return item;
      changed = true;
      return next;
    });
  }
  return changed ? JSON.stringify(entry) : raw;
}

function rewriteDocument(value: unknown, from: string, to: string): boolean {
  const document = asRecord(value);
  let changed = false;
  function rewriteField(record: Record<string, unknown>, key: string): void {
    const next = rewritePrefabRef(record[key], from, to);
    if (next) {
      record[key] = next;
      changed = true;
    }
  }
  function visit(node: unknown): void {
    const record = asRecord(node);
    if (!record) return;
    rewriteField(record, 'reference');
    rewriteField(record, 'fallback');
    if (Array.isArray(record.children)) record.children.forEach(visit);
  }
  if (!document) return false;
  visit(document);
  visit(document.root);
  for (const key of ['history', 'redo']) {
    const entries = document[key];
    if (!Array.isArray(entries)) continue;
    for (const value of entries) {
      const entry = asRecord(value);
      if (!entry) continue;
      const action = asRecord(entry.action);
      if (action) rewriteField(action, 'reference');
      for (const side of [entry.before, entry.after]) {
        const snapshot = asRecord(side);
        visit(snapshot);
        visit(snapshot?.root);
      }
    }
  }
  return changed;
}

function rewriteManifest(
  ...args: [files: Map<string, Uint8Array>, blobs: ReadonlyMap<string, string>, from: string, to: string]
): void {
  const [files, blobs, from, to] = args;
  const body = files.get(JSON_PATH);
  if (!body) return;
  const manifest = asRecord(parseArchiveJson(body, 'Malformed archived site manifest'));
  if (!manifest) throw new BackupIntegrityError('Malformed archived site manifest');
  const config = asRecord(manifest.config);
  if (config?.namespace !== from && [...blobs].every(([before, after]) => before === after)) return;
  if (config?.namespace === from) config.namespace = to;
  const routes: readonly unknown[] = Array.isArray(manifest.routes) ? manifest.routes : [];
  for (const entry of [...routes, ...Object.values(asRecord(manifest.prefabs) ?? {})]) {
    const record = asRecord(entry);
    if (record && typeof record.blob === 'string') record.blob = blobs.get(record.blob) ?? record.blob;
  }
  const bytes = encoder.encode(JSON.stringify(manifest));
  files.set(JSON_PATH, bytes);
}

/** Rewrites only reference fields in blueprints and their undo history. Import uses the target's own namespace. */
export function rebaseSiteArchive(
  ...args: [state: SiteRegistryState, files: Map<string, Uint8Array>, from: string, to: string]
): SiteRegistryState {
  const [state, files, from, to] = args;
  if (from === to) return state;
  const blobs = new Map<string, string>();
  const records = state.records.map((record): ISiteStateRecord => {
    const row = parseArchiveJson(record.value, 'Malformed site registry row') as TSiteRow;
    if (record.section === 'project_content_heads') {
      const config = asRecord(parseArchiveJson(String(row.config_json), 'Malformed archived site config'));
      if (config?.namespace === from) {
        config.namespace = to;
        row.config_json = JSON.stringify(config);
      }
    }
    if (record.section === 'project_content_versions' && typeof row.roots_entry_json === 'string') {
      row.roots_entry_json = rewriteRootsEntry(row.roots_entry_json, from, to);
    }
    if (typeof row.blob_key === 'string') {
      const originalKey = row.blob_key;
      if (!blobs.has(originalKey)) {
        const path = `content/${originalKey}`;
        const body = files.get(path);
        if (!body) throw new BackupIntegrityError('Missing archived blueprint');
        const document = parseArchiveJson(body, 'Malformed archived blueprint');
        if (rewriteDocument(document, from, to)) {
          const updated = contentBlobOf(document);
          files.delete(path);
          files.set(`content/${updated.key}`, updated.bytes);
          blobs.set(originalKey, updated.key);
        } else blobs.set(originalKey, originalKey);
      }
      const key = blobs.get(originalKey)!;
      if (key !== originalKey) {
        row.blob_key = key;
        row.blob_sha256 = key.slice('blobs/'.length, -'.json'.length);
      }
    }
    return { ...record, value: JSON.stringify(row) };
  });
  rewriteManifest(files, blobs, from, to);
  return new SiteRegistryState(records);
}
