#!/usr/bin/env node
/**
 * One-command reproducible migration CLI for PM-0119 (decentralized palette projects).
 * Defaults to `--dry-run`; pass `--apply` to mutate SQLite/sqld registry metadata.
 * Refuses production domains (`mosetta.org` / `mosetta.app`) unless `--allow-prod` is passed.
 */
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import {
  assertSafeMigrationDomain,
  CANONICAL_PALETTE_PROJECTS,
  migratePaletteProjectsInSql,
} from './migratePaletteProjectsLib.mjs';

function wrapNodeSqlite(filePath) {
  const sqlite = new DatabaseSync(filePath);
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const prepare = (sql) => {
    const makeBound = (params) => ({
      bind: (...next) => makeBound(next),
      first: async () => sqlite.prepare(sql).get(...params) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...params).changes ?? 0) } }),
      _exec: () => sqlite.prepare(sql).run(...params),
    });
    return makeBound([]);
  };
  return {
    prepare,
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        for (const stmt of statements) stmt._exec();
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => sqlite.close(),
  };
}

function createHranaSqlDatabase(sqldUrl, authToken) {
  const cleanUrl = sqldUrl.replace(/\/+$/, '');
  const pipelineUrl = `${cleanUrl.startsWith('libsql://') ? `https://${cleanUrl.slice(9)}` : cleanUrl}/v2/pipeline`;
  const encodeArg = (value) => {
    if (value === null || value === undefined) return { type: 'null' };
    if (typeof value === 'boolean') return { type: 'integer', value: value ? '1' : '0' };
    if (typeof value === 'number') return Number.isSafeInteger(value) ? { type: 'integer', value: String(value) } : { type: 'float', value };
    return { type: 'text', value: String(value) };
  };
  const decodeArg = (val) => {
    if (!val || val.type === 'null') return null;
    if (val.type === 'integer' || val.type === 'float') return Number(val.value);
    return val.value ?? null;
  };
  async function send(requests) {
    const headers = { 'content-type': 'application/json' };
    if (authToken) headers.authorization = `Bearer ${authToken}`;
    const res = await fetch(pipelineUrl, { method: 'POST', headers, body: JSON.stringify({ baton: null, requests }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`sqld HTTP ${res.status}: ${text.slice(0, 300)}`);
    const data = JSON.parse(text);
    for (const item of data.results ?? []) {
      if (item.type === 'error') throw new Error(`sqld error: ${item.error?.message ?? JSON.stringify(item.error)}`);
      if (item.type === 'ok' && item.response?.type === 'batch') {
        const err = (item.response.result?.step_errors ?? []).find(Boolean);
        if (err) throw new Error(`sqld batch error: ${err.message ?? JSON.stringify(err)}`);
      }
    }
    return data;
  }
  const prepare = (sql) => {
    const makeBound = (params) => ({
      sql,
      params,
      bind: (...next) => makeBound(next),
      async all() {
        const data = await send([
          { type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } },
          { type: 'execute', stmt: { sql, args: params.map(encodeArg), want_rows: true } },
          { type: 'close' },
        ]);
        const result = data.results[1]?.response?.result;
        const cols = (result?.cols ?? []).map((c, idx) => c.name ?? `col_${idx}`);
        return {
          results: (result?.rows ?? []).map((row) => Object.fromEntries(cols.map((col, idx) => [col, decodeArg(row[idx])]))),
        };
      },
      async first() {
        const { results } = await this.all();
        return results[0] ?? null;
      },
      async run() {
        const data = await send([
          { type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } },
          { type: 'execute', stmt: { sql, args: params.map(encodeArg), want_rows: false } },
          { type: 'close' },
        ]);
        return { meta: { changes: Number(data.results[1]?.response?.result?.affected_row_count ?? 0) } };
      },
    });
    return makeBound([]);
  };
  return {
    prepare,
    async batch(statements) {
      const steps = statements.map((stmt, idx) => ({
        ...(idx > 0 ? { condition: { type: 'ok', step: idx - 1 } } : {}),
        stmt: { sql: stmt.sql, args: (stmt.params ?? []).map(encodeArg), want_rows: false },
      }));
      await send([
        { type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } },
        { type: 'batch', batch: { steps } },
        { type: 'close' },
      ]);
    },
    close: () => undefined,
  };
}

async function resolveOwnerIds(db, explicitIds, ownerLogin) {
  const ids = [...explicitIds];
  if (ownerLogin) {
    const user = await db.prepare('SELECT id FROM users WHERE lower(login) = lower(?) LIMIT 1').bind(ownerLogin).first();
    if (!user?.id) throw new Error(`Owner user with login "${ownerLogin}" not found in registry`);
    ids.push(user.id);
  }
  return [...new Set(ids)];
}

async function main() {
  const { values } = parseArgs({
    options: {
      domain: { type: 'string' },
      'sqlite-file': { type: 'string' },
      'sqld-url': { type: 'string' },
      'owner-id': { type: 'string', multiple: true },
      'owner-login': { type: 'string' },
      'template-subdomain': { type: 'string', default: 'template' },
      apply: { type: 'boolean', default: false },
      'allow-prod': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help || !values.domain || (!values['sqlite-file'] && !values['sqld-url'])) {
    console.log(`Usage: node tools/system-pages/migrate-palette-projects.mjs \\
  --domain <mosetta.link|mosetta.dev> \\
  (--sqlite-file <path> | --sqld-url <url>) \\
  (--owner-id <user-id> | --owner-login <login>) \\
  [--template-subdomain template] [--apply]

Defaults to dry-run. Creates the ${CANONICAL_PALETTE_PROJECTS.length} canonical palette projects, assigns owner grants,
transfers tile_palettes ownership, attaches @mosetta/editor and @mosetta/ui-kit-react to template and shared
projects, and migrates project_palette_capabilities from 'host' to canonical owner sources.`);
    process.exit(values.help ? 0 : 1);
  }

  const domain = assertSafeMigrationDomain(values.domain, { allowProd: values['allow-prod'] });
  const db = values['sqlite-file']
    ? wrapNodeSqlite(values['sqlite-file'])
    : createHranaSqlDatabase(values['sqld-url'], process.env.SQLD_AUTH_TOKEN ?? '');
  try {
    const ownerUserIds = await resolveOwnerIds(db, values['owner-id'] ?? [], values['owner-login']);
    const report = await migratePaletteProjectsInSql(db, {
      domain,
      ownerUserIds,
      templateSubdomain: values['template-subdomain'],
      apply: values.apply,
      allowProd: values['allow-prod'],
    });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    db.close();
  }
}

await main();
