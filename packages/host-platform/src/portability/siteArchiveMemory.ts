import { PROJECT_MEMORY_MIGRATIONS } from '@mosetta/tenancy';
import { databaseOf } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { BackupIntegrityError } from './errors';
import { parseArchiveJson } from './siteArchiveFormat';
import { MEMORY_KINDS } from './siteRegistrySections';
import type { SiteRegistryState } from './siteRegistryState';

export const SITE_MEMORY_PATH = 'registry/memory.json';

interface IMemoryRow {
  resource_id: string;
  incarnation: string;
  kind: string;
  rev: number;
  payload_json: string;
}

const kinds: readonly string[] = MEMORY_KINDS;
const listSql = `SELECT resource_id,incarnation,kind,rev,payload_json FROM root_project_memory_documents
  WHERE resource_id IN (SELECT value FROM json_each(?)) ORDER BY resource_id`;

function owners(state: SiteRegistryState) {
  return new Map((state.rows.get('resource_ownership') ?? [])
    .filter((row) => row.state === 'live' && kinds.includes(String(row.kind)))
    .map((row) => [row.resource_id, row]));
}

export class SiteArchiveMemory {
  constructor(private readonly open: ((project: string) => IDatabaseRpc | null) | undefined) {}

  async read(project: string, state: SiteRegistryState): Promise<IMemoryRow[]> {
    const expected = owners(state);
    if (!expected.size) return [];
    const rpc = this.open?.(project);
    if (!rpc) throw new BackupIntegrityError('Project memory database is unavailable');
    const { results } = await databaseOf(rpc).prepare(listSql).bind(JSON.stringify([...expected.keys()])).all<IMemoryRow>();
    this.validate(results, state);
    return results;
  }

  validate(rows: IMemoryRow[], state: SiteRegistryState): void {
    const expected = owners(state);
    if (!Array.isArray(rows) || rows.length !== expected.size) throw new BackupIntegrityError('Incomplete archived project memory');
    for (const row of rows) {
      const owner = expected.get(row?.resource_id);
      if (!owner || row.incarnation !== owner.incarnation || row.kind !== String(owner.kind).slice('project-'.length)
        || !Number.isSafeInteger(row.rev) || row.rev < 1 || typeof row.payload_json !== 'string') {
        throw new BackupIntegrityError('Invalid archived project memory');
      }
      const payload = parseArchiveJson(row.payload_json, 'Invalid archived project memory document');
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new BackupIntegrityError('Invalid archived project memory document');
      expected.delete(row.resource_id);
    }
  }

  async restore(project: string, state: SiteRegistryState, bytes: Uint8Array | undefined): Promise<void> {
    const rows = bytes ? parseArchiveJson(bytes, 'Invalid archived project memory') as IMemoryRow[] : [];
    this.validate(rows, state);
    if (!rows.length) return;
    const rpc = this.open?.(project);
    if (!rpc) throw new BackupIntegrityError('Project memory database is unavailable');
    await rpc.migrate(PROJECT_MEMORY_MIGRATIONS);
    const db = databaseOf(rpc);
    const payload = JSON.stringify(rows);
    await db.batch([
      db.prepare(`INSERT INTO root_project_memory_documents(resource_id,incarnation,kind,rev,payload_json)
        SELECT value->>'$.resource_id',value->>'$.incarnation',value->>'$.kind',value->>'$.rev',value->>'$.payload_json'
        FROM json_each(?) WHERE 1 ON CONFLICT(resource_id) DO NOTHING`).bind(payload),
      db.prepare(`INSERT INTO root_project_memory_assert(required)
        SELECT NULL FROM json_each(?) j LEFT JOIN root_project_memory_documents d ON d.resource_id=j.value->>'$.resource_id'
        WHERE d.incarnation IS NOT j.value->>'$.incarnation' OR d.kind IS NOT j.value->>'$.kind'
          OR d.rev IS NOT j.value->>'$.rev' OR d.payload_json IS NOT j.value->>'$.payload_json' LIMIT 1`).bind(payload),
    ]);
  }
}
