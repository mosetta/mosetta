import { userIdOf } from '@mosetta/tenancy';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { cleanPair, cleanupStatements, retirementStatements } from './e2eRetirement';

const capacity = 30;
const rotation = 5;
const leaseMs = 60 * 60 * 1000;

// The only writer of this table is the stage-only auth endpoint. Avoid a production migration.
// User references are checked inside the retirement transaction before deleting the pair.
const schema = `CREATE TABLE IF NOT EXISTS e2e_pairs (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL UNIQUE, editor_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, lease TEXT UNIQUE, expires_at INTEGER, retiring TEXT, last_used INTEGER,
  CHECK (owner_id <> editor_id), CHECK ((lease IS NULL) = (expires_at IS NULL))
)`;

// A failed test can leave a real site behind. Never lend its accounts to another suite or
// erase its owner. They become eligible only after the normal site cleanup has succeeded.
const eligible = `p.lease IS NULL AND p.retiring IS NULL AND ${cleanPair}
  AND NOT EXISTS (SELECT 1 FROM grants g JOIN projects j ON j.id=g.project_id
    WHERE g.user_id IN (p.owner_id,p.editor_id) AND j.status NOT IN ('deleting','deleted'))
  AND NOT EXISTS (SELECT 1 FROM project_creations c WHERE c.person_id IN (p.owner_id,p.editor_id)
    AND c.state IN ('running','uncertain'))`;
const freeCount = `(SELECT count(*) FROM e2e_pairs p WHERE ${eligible})`;
const activeCount = '(SELECT count(*) FROM e2e_pairs WHERE lease IS NOT NULL)';

async function fingerprint(lease: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lease));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function candidates(count: number): string {
  return JSON.stringify(Array.from({ length: count }, () => ({
    id: crypto.randomUUID(), owner: userIdOf(crypto.randomUUID()), editor: userIdOf(crypto.randomUUID()),
  })));
}

interface ICounts {
  readonly available: number;
  readonly active: number;
}

/** Stage account pairs. Every transition uses the registry's transactional batch port. */
export class E2ePool {
  constructor(private readonly db: ISqlDatabase, private readonly now = Date.now) {}

  // Generate only synthetic identities. No login, issuer or user ID comes from the client.
  // The marker is transaction-local. Any collision aborts the entire change.
  private provision(limit: string, count: number, now: number): ISqlStatement[] {
    const marker = crypto.randomUUID();
    const created = new Date(now).toISOString();
    const ids = 'SELECT owner_id AS id FROM e2e_pairs WHERE retiring=? UNION ALL SELECT editor_id FROM e2e_pairs WHERE retiring=?';
    return [
      this.db.prepare(`INSERT INTO e2e_pairs(id,owner_id,editor_id,created_at,retiring)
        SELECT json_extract(value,'$.id'),json_extract(value,'$.owner'),json_extract(value,'$.editor'),?,?
        FROM json_each(?) LIMIT ${limit}`).bind(now, marker, candidates(count)),
      this.db.prepare(`INSERT INTO users(id,via,login,project_limit,created_at)
        SELECT id,'mosetta:e2e-pool',id||'@pool.invalid',1,? FROM (${ids})`).bind(created, marker, marker),
      this.db.prepare(`INSERT INTO identities(user_id,issuer,subject,login,created_at)
        SELECT id,via,id,login,? FROM users WHERE id IN (${ids})`).bind(created, marker, marker),
      this.db.prepare('UPDATE e2e_pairs SET retiring=NULL WHERE retiring=?').bind(marker),
    ];
  }

  private async reclaim(where: string, value: string | number): Promise<boolean> {
    const marker = crypto.randomUUID();
    const [claimed] = await this.db.batch([
      this.db.prepare(`UPDATE e2e_pairs AS p SET retiring=?,lease=NULL,expires_at=NULL
        WHERE p.retiring IS NULL AND ${where} AND ${cleanPair}`).bind(marker, value),
      ...cleanupStatements(this.db, marker),
      this.db.prepare('UPDATE e2e_pairs SET retiring=NULL WHERE retiring=?').bind(marker),
    ]);
    return Number(claimed.meta.changes) > 0;
  }

  private async expire(now: number): Promise<void> {
    if (await this.db.prepare('SELECT 1 FROM e2e_pairs WHERE expires_at<=? LIMIT 1').bind(now).first()) {
      // Re-evaluate the deadline in the write transaction, even if a different runner got here first.
      await this.reclaim('expires_at<=?', now);
    }
  }

  private async installed(): Promise<boolean> {
    return !!await this.db.prepare('SELECT 1 FROM sqlite_master WHERE type=\'table\' AND name=\'e2e_pairs\'').first();
  }

  async rotate(): Promise<ICounts & { created: number; removed: number }> {
    await this.db.prepare(schema).run();
    const now = this.now();
    await this.expire(now);
    const marker = crypto.randomUUID();
    const additions = this.provision(`max(${rotation},${capacity}-${freeCount}-${activeCount})`, capacity, now);
    const results = await this.db.batch([
      // Trim any temporary reserve on the next rotation. Keep at least five new pairs
      // even when nearly the entire normal pool is checked out.
      this.db.prepare(`UPDATE e2e_pairs SET retiring=? WHERE id IN (
        SELECT p.id FROM e2e_pairs p WHERE ${eligible} ORDER BY p.created_at,p.rowid
        LIMIT max(${rotation},${freeCount}+${activeCount}-${capacity - rotation}))`).bind(marker),
      ...retirementStatements(this.db, marker),
      this.db.prepare('DELETE FROM e2e_pairs WHERE retiring=?').bind(marker),
      ...additions,
    ]);
    const counts = await this.db.prepare(`SELECT ${freeCount} AS available,${activeCount} AS active`).first<ICounts>();
    return { available: Number(counts?.available), active: Number(counts?.active),
      created: Number(results[results.length - additions.length].meta.changes), removed: Number(results[0].meta.changes) };
  }

  async acquire(): Promise<{ lease: string; expiresAt: number } | null> {
    const now = this.now();
    if (!await this.installed()) return null;
    await this.expire(now);
    const lease = (crypto.randomUUID() + crypto.randomUUID()).replaceAll('-', '');
    const expiresAt = now + leaseMs;
    const hash = await fingerprint(lease);
    const [claim] = await this.db.batch([
      this.db.prepare(`UPDATE e2e_pairs SET lease=?,expires_at=?,last_used=? WHERE id=(
        SELECT p.id FROM e2e_pairs p WHERE ${eligible} ORDER BY p.last_used,p.created_at,p.rowid LIMIT 1)`).bind(hash, expiresAt, now),
      // A low-water refill is for subsequent jobs. The current job can only take an existing pair.
      ...this.provision(`CASE WHEN ${freeCount}<${rotation} THEN ${rotation} ELSE 0 END`, rotation, now),
    ]);
    return Number(claim.meta.changes) === 1 ? { lease, expiresAt } : null;
  }

  async release(lease: string): Promise<boolean> {
    if (!await this.installed()) return false;
    return this.reclaim('lease=?', await fingerprint(lease));
  }

  async person(lease: string, role: 'owner' | 'editor'): Promise<string | null> {
    return (await this.session(lease, role))?.id ?? null;
  }

  async session(lease: string, role: 'owner' | 'editor'): Promise<{ id: string; expiresAt: number } | null> {
    if (!await this.installed()) return null;
    const column = role === 'owner' ? 'owner_id' : 'editor_id';
    return this.db.prepare(`SELECT p.${column} AS id,p.expires_at AS expiresAt FROM e2e_pairs p
      WHERE p.lease=? AND p.expires_at>? AND p.retiring IS NULL AND ${cleanPair}`)
      .bind(await fingerprint(lease), this.now()).first<{ id: string; expiresAt: number }>();
  }
}
