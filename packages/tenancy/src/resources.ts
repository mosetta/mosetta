// A PROJECT'S RESOURCES — what lies outside the platform and belongs to the project: the repository
// its site's code came from, the address of the site it moved away from. In memory for tests, over
// SQL for the platform (../migrations/0009_project_resources.sql).
import { normalizeUser } from './model';
import type { IUserRef } from './model';
import type { ISqlDatabase } from './sql';

/** what a resource names, by its kind */
export type TResourceLink
  = | { readonly kind: 'github'; readonly fullName: string; readonly installationId: number }
  | { readonly kind: 'web'; readonly url: string };

export interface IProjectResource {
  /** its kind and what it names — one resource a repository, one an address */
  readonly id: string;
  readonly link: TResourceLink;
  /** a few words for people: the repository's name, the old site's host */
  readonly title: string;
  /** who linked it — a repository is read through their installation */
  readonly addedBy: IUserRef;
  readonly addedAt: string;
}

export interface IProjectResources {
  list(projectId: string): Promise<IProjectResource[]>;
  /** linked — or, linked already, its title and link renewed */
  put(projectId: string, resource: IProjectResource): Promise<void>;
  remove(projectId: string, id: string): Promise<boolean>;
}

/** the id a link is kept under: a repository's name and an address, as compared */
export function resourceIdOf(link: TResourceLink): string {
  return link.kind === 'github' ? `github:${link.fullName.toLowerCase()}` : `web:${link.url}`;
}

/** a link as kept, read back — null for one this code does not know */
function linkOf(kind: string, ref: unknown): TResourceLink | null {
  const held = (ref ?? {}) as Record<string, unknown>;
  if (kind === 'github' && typeof held.fullName === 'string' && Number.isSafeInteger(held.installationId)) {
    return { kind, fullName: held.fullName, installationId: Number(held.installationId) };
  }
  if (kind === 'web' && typeof held.url === 'string') return { kind, url: held.url };
  return null;
}

export class MemoryProjectResources implements IProjectResources {
  private readonly held = new Map<string, Map<string, IProjectResource>>();

  list(projectId: string): Promise<IProjectResource[]> {
    return Promise.resolve([...(this.held.get(projectId)?.values() ?? [])].sort((a, b) => a.addedAt.localeCompare(b.addedAt)));
  }

  put(projectId: string, resource: IProjectResource): Promise<void> {
    const own = this.held.get(projectId) ?? new Map<string, IProjectResource>();
    const before = own.get(resource.id);
    own.set(resource.id, before ? { ...resource, addedBy: before.addedBy, addedAt: before.addedAt } : { ...resource, addedBy: normalizeUser(resource.addedBy) });
    this.held.set(projectId, own);
    return Promise.resolve();
  }

  remove(projectId: string, id: string): Promise<boolean> {
    return Promise.resolve(this.held.get(projectId)?.delete(id) ?? false);
  }
}

interface IResourceRow {
  id: string;
  kind: string;
  title: string;
  ref: string;
  added_via: string;
  added_login: string;
  added_at: string;
}

export class SqlProjectResources implements IProjectResources {
  constructor(private readonly db: ISqlDatabase) {}

  async list(projectId: string): Promise<IProjectResource[]> {
    const { results } = await this.db.prepare('SELECT id, kind, title, ref, added_via, added_login, added_at FROM project_resources WHERE project_id = ? ORDER BY added_at, id')
      .bind(projectId).all<IResourceRow>();
    return results.flatMap((row) => {
      let ref: unknown;
      try {
        ref = JSON.parse(row.ref);
      } catch {
        return [];
      }
      const link = linkOf(row.kind, ref);
      return link ? [{ id: row.id, link, title: row.title, addedBy: { via: row.added_via, login: row.added_login }, addedAt: row.added_at }] : [];
    });
  }

  async put(projectId: string, resource: IProjectResource): Promise<void> {
    const { kind, ...ref } = resource.link;
    const by = normalizeUser(resource.addedBy);
    // linked again: what it names and its title renewed — who linked it first, and when, stay
    await this.db.prepare('INSERT INTO project_resources (project_id, id, kind, title, ref, added_via, added_login, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
      + 'ON CONFLICT (project_id, id) DO UPDATE SET title = excluded.title, ref = excluded.ref')
      .bind(projectId, resource.id, kind, resource.title, JSON.stringify(ref), by.via, by.login, resource.addedAt).run();
  }

  async remove(projectId: string, id: string): Promise<boolean> {
    const result = await this.db.prepare('DELETE FROM project_resources WHERE project_id = ? AND id = ?').bind(projectId, id).run();
    return Number(result.meta.changes ?? 0) > 0;
  }
}
