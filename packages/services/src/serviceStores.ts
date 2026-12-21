import type { IServiceConnection } from '@mosetta/host-platform/host';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import {
  CONNECTION_SECRET_PREFIX,
  DECLINED_SECRET_PREFIX,
  ServiceProtocolCodec,
} from './protocolCodec';
import type { IHeldValues, IInstallation, IInstallations, IServiceConnections } from './protocolTypes';

/** How long an isolate believes which services a site takes — every action call asks. */
export const CONNECTION_NAMES_TTL_MS = 60_000;

const MAX_CONNECTION_NAME_CACHE = 4096;
const COALESCE_POLL_MS = 5;
const COALESCE_WAIT_MAX_MS = 150;
const namesKept = new Map<string, { at: number; names: Set<string> }>();
const namesInFlight = new Map<string, { readonly at: number }>();
const mutationListeners = new Set<(projectId: string) => void>();

/** Immediately clears cached service connection names for a project (or all projects when omitted). */
export function invalidateServiceConnections(projectId?: string): void {
  if (projectId === undefined) {
    namesKept.clear();
    namesInFlight.clear();
    return;
  }
  namesKept.delete(projectId);
  namesInFlight.delete(projectId);
}

/** Subscribes to synchronous service-connection mutations (used by multi-node cluster invalidation). */
export function onServiceConnectionsMutated(listener: (projectId: string) => void): () => void {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}

function notifyConnectionMutated(projectId: string): void {
  invalidateServiceConnections(projectId);
  for (const listener of mutationListeners) {
    try {
      listener(projectId);
    } catch {
      // safe: cluster broadcast errors never abort a committed service mutation
    }
  }
}

const INSTALLATIONS_TABLE = `CREATE TABLE IF NOT EXISTS mosetta_installations (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  consumer TEXT NOT NULL,
  brand TEXT NOT NULL,
  version TEXT NOT NULL,
  grant_list TEXT NOT NULL,
  person TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
)`;

const INSTALLATION_COLUMNS = 'id, key_hash, consumer, brand, version, grant_list, person, status, created_at';
const INSTALLATIONS_LISTED = 500;

/** Configuration for `SealedServiceConnections`. */
export interface ISealedServiceConnectionsOptions {
  readonly values: IHeldValues;
  readonly projectId: string;
  readonly now?: () => number;
  readonly cacheMs?: number;
}

function parseDeclinedBrand(raw: string | null): string[] {
  try {
    const brand = (JSON.parse(raw ?? 'null') as { brand?: unknown } | null)?.brand;
    return typeof brand === 'string' ? [brand] : [];
  } catch {
    // fallback: corrupted declined-brand JSON entry is ignored so listing stays available
    return [];
  }
}

function parseJsonColumn(value: unknown): unknown {
  try {
    return typeof value === 'string' ? JSON.parse(value) : null;
  } catch {
    // fallback: malformed JSON column degrades to null so row decoding does not fail
    return null;
  }
}

function installationOfRow(columns: readonly string[], row: readonly unknown[]): IInstallation {
  const at = (name: string): unknown => row[columns.indexOf(name)];
  return {
    id: String(at('id')),
    keyHash: String(at('key_hash')),
    consumer: String(at('consumer')),
    brand: String(at('brand')),
    version: String(at('version')),
    grant: ServiceProtocolCodec.grantOf(parseJsonColumn(at('grant_list'))) ?? [],
    person: ServiceProtocolCodec.personOf(parseJsonColumn(at('person'))),
    status: String(at('status')),
    createdAt: String(at('created_at')),
  };
}

/**
 * Consumer-side service connections stored as host-held sealed values
 * (`SERVICE_<BRAND>` / `NO_SERVICE_<BRAND>`) with short-lived name caching.
 */
export class SealedServiceConnections implements IServiceConnections {
  private readonly values: IHeldValues;

  private readonly projectId: string;

  private readonly now: () => number;

  private readonly cacheMs: number;

  constructor(options: ISealedServiceConnectionsOptions) {
    this.values = options.values;
    this.projectId = options.projectId;
    this.now = options.now ?? (() => Date.now());
    this.cacheMs = options.cacheMs ?? CONNECTION_NAMES_TTL_MS;
  }

  private readCachedNames(): Set<string> | null {
    const kept = namesKept.get(this.projectId);
    return this.cacheMs > 0 && kept && this.now() - kept.at < this.cacheMs ? kept.names : null;
  }

  private async heldNames(): Promise<Set<string>> {
    const cached = this.readCachedNames();
    if (cached) return cached;
    if (this.cacheMs > 0) {
      const started = namesInFlight.get(this.projectId);
      if (started !== undefined && this.now() - started.at < COALESCE_WAIT_MAX_MS) {
        const deadline = Date.now() + COALESCE_WAIT_MAX_MS;
        while (namesInFlight.has(this.projectId) && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, COALESCE_POLL_MS));
          const settled = this.readCachedNames();
          if (settled) return settled;
        }
      }
    }
    // Different requests can start in the same millisecond. Only the current owner may refill the cache.
    const ownStart = { at: this.now() };
    if (this.cacheMs > 0) namesInFlight.set(this.projectId, ownStart);
    try {
      const all = await this.values.heldNames(this.projectId);
      const found = new Set(
        all.filter((name) => name.startsWith(CONNECTION_SECRET_PREFIX) || name.startsWith(DECLINED_SECRET_PREFIX)),
      );
      if (this.cacheMs > 0 && namesInFlight.get(this.projectId) === ownStart) {
        if (!namesKept.has(this.projectId) && namesKept.size >= MAX_CONNECTION_NAME_CACHE) {
          const oldest = namesKept.keys().next().value;
          if (oldest !== undefined) namesKept.delete(oldest);
        }
        namesKept.set(this.projectId, { at: this.now(), names: found });
      }
      return found;
    } finally {
      if (namesInFlight.get(this.projectId) === ownStart) namesInFlight.delete(this.projectId);
    }
  }

  private async connectionNames(): Promise<Set<string>> {
    const names = await this.heldNames();
    return new Set([...names].filter((name) => name.startsWith(CONNECTION_SECRET_PREFIX)));
  }

  async get(brand: string): Promise<IServiceConnection | null> {
    const name = ServiceProtocolCodec.brandSecretName(brand);
    if (!(await this.connectionNames()).has(name)) return null;
    const found = ServiceProtocolCodec.connectionOf(await this.values.held(this.projectId, name));
    return found?.brand === brand ? found : null;
  }

  async list(): Promise<IServiceConnection[]> {
    const names = await this.connectionNames();
    const found = await Promise.all(
      [...names].map((name) => this.values.held(this.projectId, name).then((raw) => ServiceProtocolCodec.connectionOf(raw))),
    );
    return found
      .filter((entry): entry is IServiceConnection => entry !== null)
      .sort((a, b) => a.brand.localeCompare(b.brand));
  }

  async put(connection: IServiceConnection): Promise<void> {
    const secretName = ServiceProtocolCodec.brandSecretName(connection.brand);
    await this.values.hold(this.projectId, secretName, JSON.stringify(connection), connection.by);
    const declinedName = ServiceProtocolCodec.declinedSecretName(connection.brand);
    if ((await this.heldNames()).has(declinedName)) {
      await this.values.release(this.projectId, declinedName);
    }
    notifyConnectionMutated(this.projectId);
  }

  async remove(brand: string): Promise<boolean> {
    const removed = await this.values.release(this.projectId, ServiceProtocolCodec.brandSecretName(brand));
    notifyConnectionMutated(this.projectId);
    return removed;
  }

  async decline(brand: string, by: string): Promise<void> {
    await this.values.hold(this.projectId, ServiceProtocolCodec.declinedSecretName(brand), JSON.stringify({ brand, by }), by);
    notifyConnectionMutated(this.projectId);
  }

  async declined(): Promise<Set<string>> {
    const names = [...await this.heldNames()].filter((name) => name.startsWith(DECLINED_SECRET_PREFIX));
    const found = await Promise.all(names.map((name) => this.values.held(this.projectId, name)));
    return new Set(found.flatMap(parseDeclinedBrand));
  }
}

/**
 * Publisher-side installation repository backed by `mosetta_installations` in the
 * site's SQL database; stores only the SHA-256 hash of each connection key.
 */
export class SqlServiceInstallations implements IInstallations {
  private ready: Promise<unknown> | null = null;

  constructor(private readonly database: () => IDatabaseRpc) {}

  private async openDb(): Promise<IDatabaseRpc> {
    const stub = this.database();
    this.ready ??= stub.query(INSTALLATIONS_TABLE, []).catch((error: unknown) => {
      this.ready = null;
      throw error;
    });
    await this.ready;
    return stub;
  }

  async create(installation: IInstallation): Promise<void> {
    const stub = await this.openDb();
    await stub.query(
      'INSERT INTO mosetta_installations (id, key_hash, consumer, brand, version, grant_list, person, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        installation.id,
        installation.keyHash,
        installation.consumer,
        installation.brand,
        installation.version,
        JSON.stringify(installation.grant),
        installation.person ? JSON.stringify(installation.person) : null,
        installation.status,
        installation.createdAt,
      ],
    );
  }

  async byId(id: string): Promise<IInstallation | null> {
    const stub = await this.openDb();
    const { columns, rows } = await stub.query(
      `SELECT ${INSTALLATION_COLUMNS} FROM mosetta_installations WHERE id = ?`,
      [id],
    );
    return rows[0] ? installationOfRow(columns, rows[0]) : null;
  }

  async list(): Promise<IInstallation[]> {
    const stub = await this.openDb();
    const { columns, rows } = await stub.query(
      `SELECT ${INSTALLATION_COLUMNS} FROM mosetta_installations ORDER BY created_at DESC LIMIT ${INSTALLATIONS_LISTED}`,
      [],
    );
    return rows.map((row) => installationOfRow(columns, row));
  }

  async setStatus(id: string, status: string): Promise<void> {
    const stub = await this.openDb();
    await stub.query('UPDATE mosetta_installations SET status = ? WHERE id = ?', [status, id]);
  }
}
