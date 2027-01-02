// Unified Capabilities HTTP API handler for isolated per-palette SQLite databases (`/__mosetta__/capabilities/database/*`).
import { isValidPackageName } from '@mosetta/core/naming';
import type { IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import { HostPlatformError } from '../errors';
import { paletteDatabaseId } from '../host/paletteService';
import { capabilityDeniedResponse } from './capabilitiesModel';
import type { TSiteResourceCapability } from './capabilitiesModel';
import { isReadOnlySql, isStatementBatchReadOnly } from './sqlReadOnlyGuard';

export interface ICapabilitiesDatabasePort {
  readonly projectId: string;
  /** Lists installed palettes eligible for per-palette database access (for Workbench selector & tooling). */
  listPalettes(): Promise<readonly { readonly palette: string; readonly hasDatabase: boolean }[]>;
  /** Opens a lazy `IDatabaseRpc` stub for the computed `palette-<hash>` database ID. */
  openDatabase(dbId: string): IDatabaseRpc | null;
}

export interface ICapabilitiesDatabaseActor {
  readonly capabilities: ReadonlySet<TSiteResourceCapability>;
  readonly readOnly: boolean;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}

function fail(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

function readOnlyHintResponse(operation: string): Response {
  return capabilityDeniedResponse('database.write', {
    code: 'DATABASE_READ_ONLY',
    message: `Database write blocked (${operation}): only database.read is granted. Pass --remote-write for staging or --local-db for ephemeral local SQLite.`,
  });
}

function parseDatabaseRoute(subpath: string): { readonly palette: string; readonly op: 'query' | 'batch' | 'migrate' } | null {
  const slash = subpath.lastIndexOf('/');
  if (slash <= 0) return null;
  const rawPalette = subpath.slice(0, slash);
  const op = subpath.slice(slash + 1);
  if (op !== 'query' && op !== 'batch' && op !== 'migrate') return null;
  let palette: string;
  try {
    palette = decodeURIComponent(rawPalette);
  } catch {
    // safe: malformed URI encoding rejected as invalid route
    return null;
  }
  if (!isValidPackageName(palette)) return null;
  return { palette, op };
}

async function readBodyObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    // safe: malformed JSON rejected with 400
    return null;
  }
}

function hasAnyDatabaseCapability(actor: ICapabilitiesDatabaseActor): boolean {
  return actor.capabilities.has('database.read') || actor.capabilities.has('database.write');
}

async function isEligibleDatabasePalette(port: ICapabilitiesDatabasePort, palette: string): Promise<boolean> {
  const palettes = await port.listPalettes();
  return palettes.some((entry) => entry.palette === palette && entry.hasDatabase);
}

type TDatabaseOpener = () => Promise<IDatabaseRpc | null>;

async function handleQuery(
  openRpc: TDatabaseOpener,
  body: Record<string, unknown>,
  actor: ICapabilitiesDatabaseActor,
): Promise<Response> {
  const sql = typeof body.sql === 'string' ? body.sql : '';
  const params = Array.isArray(body.params) ? body.params : [];
  if (!sql.trim()) return fail(400, 'INVALID_SQL', 'A non-empty SQL string is required');
  const readOnlyQuery = isReadOnlySql(sql);
  if (readOnlyQuery) {
    if (!hasAnyDatabaseCapability(actor)) {
      return capabilityDeniedResponse('database.read');
    }
  } else if (actor.readOnly || !actor.capabilities.has('database.write')) {
    return readOnlyHintResponse('query');
  }
  const rpc = await openRpc();
  if (!rpc) return fail(501, 'DATABASE_UNAVAILABLE', 'Database runtime is unavailable for this site');
  const result = await rpc.query(sql, params);
  return json(200, result);
}

async function handleBatch(
  openRpc: TDatabaseOpener,
  body: Record<string, unknown>,
  actor: ICapabilitiesDatabaseActor,
): Promise<Response> {
  const raw = body.statements;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
    return fail(400, 'INVALID_BATCH', 'Expected a non-empty statements array (max 100)');
  }
  const statements: IDatabaseStatement[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof (item as { sql?: unknown }).sql !== 'string') {
      return fail(400, 'INVALID_BATCH', 'Each statement must have a SQL string');
    }
    const entry = item as { sql: string; params?: unknown };
    statements.push({ sql: entry.sql, params: Array.isArray(entry.params) ? entry.params : [] });
  }
  const allReadOnly = isStatementBatchReadOnly(statements);
  if (allReadOnly) {
    if (!hasAnyDatabaseCapability(actor)) {
      return capabilityDeniedResponse('database.read');
    }
  } else if (actor.readOnly || !actor.capabilities.has('database.write')) {
    return readOnlyHintResponse('batch');
  }
  const rpc = await openRpc();
  if (!rpc) return fail(501, 'DATABASE_UNAVAILABLE', 'Database runtime is unavailable for this site');
  const results = await rpc.batch(statements);
  return json(200, { results });
}

async function handleMigrate(
  openRpc: TDatabaseOpener,
  body: Record<string, unknown>,
  actor: ICapabilitiesDatabaseActor,
): Promise<Response> {
  if (actor.readOnly || !actor.capabilities.has('database.write')) {
    return readOnlyHintResponse('migrate');
  }
  const raw = body.migrations;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) {
    return fail(400, 'INVALID_MIGRATIONS', 'Expected a non-empty migrations array');
  }
  const migrations: IMigration[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return fail(400, 'INVALID_MIGRATIONS', 'Invalid migration entry');
    const entry = item as { name?: unknown; sql?: unknown };
    if (typeof entry.name !== 'string' || !entry.name.trim() || typeof entry.sql !== 'string' || !entry.sql.trim()) {
      return fail(400, 'INVALID_MIGRATIONS', 'Each migration requires non-empty name and sql');
    }
    migrations.push({ name: entry.name.trim(), sql: entry.sql });
  }
  const rpc = await openRpc();
  if (!rpc) return fail(501, 'DATABASE_UNAVAILABLE', 'Database runtime is unavailable for this site');
  const applied = await rpc.migrate(migrations);
  return json(200, { applied });
}

async function handleDatabaseList(request: Request, port: ICapabilitiesDatabasePort, actor: ICapabilitiesDatabaseActor): Promise<Response> {
  if (request.method !== 'GET') return fail(405, 'METHOD_NOT_ALLOWED', 'GET required');
  if (!hasAnyDatabaseCapability(actor)) {
    return capabilityDeniedResponse('database.read');
  }
  const palettes = await port.listPalettes();
  return json(200, { palettes, writable: !actor.readOnly && actor.capabilities.has('database.write') });
}

async function runDatabaseOperation(
  openRpc: TDatabaseOpener,
  op: 'query' | 'batch' | 'migrate',
  input: { readonly body: Record<string, unknown>; readonly actor: ICapabilitiesDatabaseActor },
): Promise<Response> {
  try {
    if (op === 'query') return await handleQuery(openRpc, input.body, input.actor);
    if (op === 'batch') return await handleBatch(openRpc, input.body, input.actor);
    return await handleMigrate(openRpc, input.body, input.actor);
  } catch (caught) {
    // fallback: convert domain/SQL errors into structured HTTP JSON without leaking internals
    if (caught instanceof HostPlatformError) {
      return json(caught.status ?? 400, { error: { code: caught.appErrorType, message: caught.publicMessage ?? caught.message } });
    }
    const message = caught instanceof Error ? caught.message : 'Database operation failed';
    return fail(400, 'DATABASE_QUERY_FAILED', message);
  }
}

/** Handles `/__mosetta__/capabilities/database` and `/__mosetta__/capabilities/database/<palette>/(query|batch|migrate)`. */
export async function handleCapabilitiesDatabase(
  request: Request,
  subpath: string,
  options: { readonly port: ICapabilitiesDatabasePort | null | undefined; readonly actor: ICapabilitiesDatabaseActor },
): Promise<Response> {
  const { port, actor } = options;
  if (!port) return fail(501, 'DATABASE_UNAVAILABLE', 'Per-palette database API is unavailable on this host');
  if (!subpath) return handleDatabaseList(request, port, actor);
  if (request.method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED', 'POST required');
  if (!hasAnyDatabaseCapability(actor)) return capabilityDeniedResponse('database.read');
  const route = parseDatabaseRoute(subpath);
  if (!route) return fail(400, 'INVALID_DATABASE_ROUTE', 'Expected /__mosetta__/capabilities/database/<palette>/(query|batch|migrate)');
  const body = await readBodyObject(request);
  if (!body) return fail(400, 'INVALID_JSON', 'Request body must be a JSON object');
  if (!(await isEligibleDatabasePalette(port, route.palette))) {
    return fail(404, 'PALETTE_NOT_FOUND', `Palette "${route.palette}" is not installed with database access on this site`);
  }
  const openRpc: TDatabaseOpener = async () => port.openDatabase(await paletteDatabaseId({ projectId: port.projectId, palette: route.palette }));
  return runDatabaseOperation(openRpc, route.op, { body, actor });
}
