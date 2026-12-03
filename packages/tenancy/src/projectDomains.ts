import { SqlHelpers } from './sql/database';
import type { ISqlDatabase } from './sql/database';

export type TProjectDomainStatus = 'pending' | 'verified';

export interface IProjectDomainRecord {
  readonly id: string;
  readonly projectId: string;
  /** Canonical lowercase hostname without trailing dot (e.g. `shop.example.com`). */
  readonly domain: string;
  readonly status: TProjectDomainStatus;
  /** Expected value in `TXT _mosetta.<domain>`. */
  readonly verificationToken: string;
  readonly verifiedAt: string | null;
  readonly createdAt: string;
}

export type TAddProjectDomainResult
  = | { readonly ok: true; readonly record: IProjectDomainRecord }
    | { readonly ok: false; readonly code: 'INVALID_DOMAIN' | 'DOMAIN_TAKEN' | 'NOT_FOUND'; readonly message: string };

export interface IProjectDomainsStore {
  list(projectId: string): Promise<IProjectDomainRecord[]>;
  byId(projectId: string, id: string): Promise<IProjectDomainRecord | null>;
  add(projectId: string, rawDomain: string): Promise<TAddProjectDomainResult>;
  markVerified(projectId: string, id: string): Promise<IProjectDomainRecord | null>;
  remove(projectId: string, id: string): Promise<IProjectDomainRecord | null>;
  findVerifiedProjectId(domain: string): Promise<string | null>;
}

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^\d+\.\d+\.\d+\.\d+$/;
const BLOCKED_TLDS = new Set(['localhost', 'local', 'internal', 'invalid']);

/** Validates and normalizes a custom hostname. Returns `null` if malformed or disallowed. */
export class ProjectDomainName {
  static normalize(raw: string): string | null {
    const cleaned = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!cleaned || cleaned.length > 253 || IPV4_RE.test(cleaned) || cleaned.includes(':')) return null;
    const labels = cleaned.split('.');
    if (labels.length < 2) return null;
    if (BLOCKED_TLDS.has(labels[labels.length - 1])) return null;
    if (!labels.every((label) => DOMAIN_LABEL_RE.test(label))) return null;
    return cleaned;
  }

  static txtRecordHost(domain: string): string {
    return `_mosetta.${domain}`;
  }
}

interface IProjectDomainRow {
  readonly id: string;
  readonly project_id: string;
  readonly domain: string;
  readonly status: string;
  readonly verification_token: string;
  readonly verified_at: string | null;
  readonly created_at: string;
}

function mapRow(row: IProjectDomainRow): IProjectDomainRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    domain: row.domain,
    status: row.status === 'verified' ? 'verified' : 'pending',
    verificationToken: row.verification_token,
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
  };
}

function makeVerificationToken(newId: () => string): string {
  return `mosetta-verify-${newId().replace(/-/g, '')}`;
}

// DNS propagation can take two days; an unverified claim reserves the name for three.
const pendingCutoff = (now: string): string => new Date(Date.parse(now) - 72 * 3_600_000).toISOString();

/** SQLite / D1 store for project custom domains. */
export class SqlProjectDomainsStore implements IProjectDomainsStore {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly now: () => string,
    private readonly newId: () => string,
  ) {}

  async list(projectId: string): Promise<IProjectDomainRecord[]> {
    const { results } = await this.db
      .prepare(
        'SELECT id, project_id, domain, status, verification_token, verified_at, created_at '
          + 'FROM project_domains WHERE project_id = ? AND (status = \'verified\' OR julianday(created_at) > julianday(?)) ORDER BY created_at, id',
      )
      .bind(projectId, pendingCutoff(this.now()))
      .all<IProjectDomainRow>();
    return results.map(mapRow);
  }

  async byId(projectId: string, id: string): Promise<IProjectDomainRecord | null> {
    const row = await this.db
      .prepare(
        'SELECT id, project_id, domain, status, verification_token, verified_at, created_at '
        + 'FROM project_domains WHERE project_id = ? AND id = ? AND (status = \'verified\' OR julianday(created_at) > julianday(?))',
      )
      .bind(projectId, id, pendingCutoff(this.now()))
      .first<IProjectDomainRow>();
    return row ? mapRow(row) : null;
  }

  async add(projectId: string, rawDomain: string): Promise<TAddProjectDomainResult> {
    const domain = ProjectDomainName.normalize(rawDomain);
    if (!domain) return { ok: false, code: 'INVALID_DOMAIN', message: 'Enter a valid public domain name (e.g. shop.yourdomain.com)' };
    const id = `dom_${this.newId().replace(/-/g, '').slice(0, 16)}`;
    const verificationToken = makeVerificationToken(this.newId);
    const createdAt = this.now();
    try {
      const [, result] = await this.db.batch([
        this.db.prepare('DELETE FROM project_domains WHERE domain = ? AND status = \'pending\' AND julianday(created_at) <= julianday(?) AND EXISTS (SELECT 1 FROM projects WHERE id = ?)')
          .bind(domain, pendingCutoff(createdAt), projectId),
        this.db.prepare(
          'INSERT INTO project_domains (id, project_id, domain, status, verification_token, verified_at, created_at) '
          + 'SELECT ?, id, ?, \'pending\', ?, NULL, ? FROM projects WHERE id = ?',
        )
          .bind(id, domain, verificationToken, createdAt, projectId),
      ]);
      if (SqlHelpers.changed(result) === 0) return { ok: false, code: 'NOT_FOUND', message: 'Project not found' };
      return {
        ok: true,
        record: { id, projectId, domain, status: 'pending', verificationToken, verifiedAt: null, createdAt },
      };
    } catch (error) {
      if (SqlHelpers.isUniqueViolation(error)) {
        return { ok: false, code: 'DOMAIN_TAKEN', message: `${domain} is already attached to a site` };
      }
      throw error;
    }
  }

  async markVerified(projectId: string, id: string): Promise<IProjectDomainRecord | null> {
    const verifiedAt = this.now();
    const row = await this.db.prepare('UPDATE project_domains SET status = \'verified\', verified_at = COALESCE(verified_at, ?) '
      + 'WHERE project_id = ? AND id = ? AND (status = \'verified\' OR julianday(created_at) > julianday(?)) RETURNING *')
      .bind(verifiedAt, projectId, id, pendingCutoff(verifiedAt)).first<IProjectDomainRow>();
    return row ? mapRow(row) : null;
  }

  async remove(projectId: string, id: string): Promise<IProjectDomainRecord | null> {
    const existing = await this.byId(projectId, id);
    if (!existing) return null;
    await this.db.prepare('DELETE FROM project_domains WHERE project_id = ? AND id = ?').bind(projectId, id).run();
    return existing;
  }

  async findVerifiedProjectId(rawDomain: string): Promise<string | null> {
    const domain = ProjectDomainName.normalize(rawDomain);
    if (!domain) return null;
    const row = await this.db
      .prepare('SELECT project_id FROM project_domains WHERE domain = ? AND status = \'verified\'')
      .bind(domain)
      .first<{ project_id: string }>();
    return row?.project_id ?? null;
  }
}

/** In-memory store for project custom domains (used by `MemoryRegistry`). */
export class MemoryProjectDomainsStore implements IProjectDomainsStore {
  private readonly records = new Map<string, IProjectDomainRecord>();

  constructor(
    private readonly hasProject: (id: string) => boolean,
    private readonly now: () => string,
    private readonly newId: () => string,
  ) {}

  list(projectId: string): Promise<IProjectDomainRecord[]> {
    return Promise.resolve(
      [...this.records.values()]
        .filter((r) => r.projectId === projectId && this.current(r))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map((r) => ({ ...r })),
    );
  }

  byId(projectId: string, id: string): Promise<IProjectDomainRecord | null> {
    const found = this.records.get(id);
    return Promise.resolve(found && found.projectId === projectId && this.current(found) ? { ...found } : null);
  }

  private current(record: IProjectDomainRecord): boolean {
    return record.status === 'verified' || Date.parse(record.createdAt) > Date.parse(pendingCutoff(this.now()));
  }

  add(projectId: string, rawDomain: string): Promise<TAddProjectDomainResult> {
    if (!this.hasProject(projectId)) return Promise.resolve({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
    const domain = ProjectDomainName.normalize(rawDomain);
    if (!domain) return Promise.resolve({ ok: false, code: 'INVALID_DOMAIN', message: 'Enter a valid public domain name (e.g. shop.yourdomain.com)' });
    for (const existing of this.records.values()) {
      if (existing.domain === domain) {
        if (!this.current(existing)) {
          this.records.delete(existing.id);
          break;
        }
        return Promise.resolve({ ok: false, code: 'DOMAIN_TAKEN', message: `${domain} is already attached to a site` });
      }
    }
    const id = `dom_${this.newId().replace(/-/g, '').slice(0, 16)}`;
    const record: IProjectDomainRecord = {
      id,
      projectId,
      domain,
      status: 'pending',
      verificationToken: makeVerificationToken(this.newId),
      verifiedAt: null,
      createdAt: this.now(),
    };
    this.records.set(id, record);
    return Promise.resolve({ ok: true, record: { ...record } });
  }

  markVerified(projectId: string, id: string): Promise<IProjectDomainRecord | null> {
    const found = this.records.get(id);
    if (!found || found.projectId !== projectId || !this.current(found)) return Promise.resolve(null);
    if (found.status === 'verified') return Promise.resolve({ ...found });
    const updated: IProjectDomainRecord = { ...found, status: 'verified', verifiedAt: this.now() };
    this.records.set(id, updated);
    return Promise.resolve({ ...updated });
  }

  remove(projectId: string, id: string): Promise<IProjectDomainRecord | null> {
    const found = this.records.get(id);
    if (!found || found.projectId !== projectId) return Promise.resolve(null);
    this.records.delete(id);
    return Promise.resolve({ ...found });
  }

  findVerifiedProjectId(rawDomain: string): Promise<string | null> {
    const domain = ProjectDomainName.normalize(rawDomain);
    if (!domain) return Promise.resolve(null);
    for (const record of this.records.values()) {
      if (record.domain === domain && record.status === 'verified') return Promise.resolve(record.projectId);
    }
    return Promise.resolve(null);
  }

  clearProject(projectId: string): void {
    for (const [id, record] of this.records) {
      if (record.projectId === projectId) this.records.delete(id);
    }
  }
}
