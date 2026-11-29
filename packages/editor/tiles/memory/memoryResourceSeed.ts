// Resource identifiers, web address normalization, database row decoding, and seed validation.
import type { IPersonRef, IResource, TResourceLink } from './memoryCommon';

export interface IResourceRow {
  readonly id: string;
  readonly kind: string;
  readonly ref: string;
  readonly title: string;
  readonly added_by_via: string;
  readonly added_by_login: string;
  readonly added_by_id: string | null;
  readonly added_at: string;
}

export interface IResourceSeed {
  readonly link: TResourceLink;
  readonly title: string;
  readonly addedBy: IPersonRef;
  readonly addedAt: string;
}

const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PERSON_ID_RE = /^[A-Za-z0-9_.-]{1,200}$/;
const SEED_KEYS = ['id', 'link', 'title', 'addedBy', 'addedAt'];
const PERSON_KEYS = ['id', 'via', 'login'];
const GITHUB_LINK_KEYS = ['kind', 'fullName', 'installationId'];
const WEB_LINK_KEYS = ['kind', 'url'];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

/** Encodes, decodes, and validates linked site resources and migration seeds. */
export class MemoryResources {
  /** Returns the canonical comparison id for a repository or web link. */
  static idOf(link: TResourceLink): string {
    return link.kind === 'github' ? `github:${link.fullName.toLowerCase()}` : `web:${link.url}`;
  }

  /** Normalizes a user-entered web address (`acme.com` or `https://acme.com/blog`), or null. */
  static webAddressOf(input: unknown): string | null {
    if (typeof input !== 'string' || !input.trim() || input.length > 2048) return null;
    const raw = input.trim();
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname.includes('.') || url.username || url.password) return null;
      url.hash = '';
      return url.toString();
    } catch {
      // fallback: malformed URL input is rejected as null
      return null;
    }
  }

  /** Serializes a link reference payload for database storage. */
  static refOf(link: TResourceLink): string {
    return JSON.stringify(link.kind === 'github' ? { fullName: link.fullName, installationId: link.installationId } : { url: link.url });
  }

  /** Decodes a database row into a resource model for `person`, or null if malformed. */
  static fromRow(row: IResourceRow, person: IPersonRef | null): IResource | null {
    let held: Record<string, unknown>;
    try {
      held = JSON.parse(row.ref) as Record<string, unknown>;
    } catch {
      // fallback: corrupt ref JSON row is skipped rather than breaking the entire listing
      return null;
    }
    const link = MemoryResources.decodeRowLink(row.kind, held);
    if (!link) return null;
    return {
      id: row.id,
      kind: link.kind,
      link,
      title: row.title,
      href: link.kind === 'github' ? `https://github.com/${link.fullName}` : link.url,
      addedBy: { via: row.added_by_via, login: row.added_by_login },
      addedAt: row.added_at,
      removable: person !== null && (row.added_by_id === null || row.added_by_id === person.id),
    };
  }

  /** Validates a single seed entry; returns null when any field or key is invalid. */
  static parseSeed(input: unknown): IResourceSeed | null {
    if (!isPlainRecord(input) || !hasOnlyKeys(input, SEED_KEYS)) return null;
    if (typeof input.title !== 'string' || input.title.length > 200) return null;
    if (typeof input.addedAt !== 'string' || !Number.isFinite(Date.parse(input.addedAt))) return null;
    const addedBy = MemoryResources.parseSeedPerson(input.addedBy);
    const link = MemoryResources.parseSeedLink(input.link);
    if (!addedBy || !link) return null;
    if (input.id !== undefined && input.id !== MemoryResources.idOf(link)) return null;
    return { link, title: input.title, addedBy, addedAt: input.addedAt };
  }

  private static decodeRowLink(kind: string, held: Record<string, unknown>): TResourceLink | null {
    if (kind === 'github' && typeof held.fullName === 'string' && Number.isSafeInteger(held.installationId)) {
      return { kind: 'github', fullName: held.fullName, installationId: Number(held.installationId) };
    }
    if (kind === 'web' && typeof held.url === 'string') return { kind: 'web', url: held.url };
    return null;
  }

  private static parseSeedPerson(input: unknown): IPersonRef | null {
    if (!isPlainRecord(input) || !hasOnlyKeys(input, PERSON_KEYS)) return null;
    if (typeof input.id !== 'string' || !PERSON_ID_RE.test(input.id)) return null;
    if (typeof input.via !== 'string' || !input.via || typeof input.login !== 'string' || !input.login) return null;
    return { id: input.id, via: input.via, login: input.login };
  }

  private static parseSeedLink(input: unknown): TResourceLink | null {
    if (!isPlainRecord(input)) return null;
    if (
      input.kind === 'github'
      && typeof input.fullName === 'string'
      && GITHUB_REPO_RE.test(input.fullName)
      && Number.isSafeInteger(input.installationId)
      && Number(input.installationId) > 0
      && hasOnlyKeys(input, GITHUB_LINK_KEYS)
    ) {
      return { kind: 'github', fullName: input.fullName, installationId: Number(input.installationId) };
    }
    if (input.kind === 'web' && typeof input.url === 'string' && MemoryResources.webAddressOf(input.url) && hasOnlyKeys(input, WEB_LINK_KEYS)) {
      return { kind: 'web', url: input.url };
    }
    return null;
  }
}
