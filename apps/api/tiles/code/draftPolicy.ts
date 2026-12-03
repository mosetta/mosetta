import { AppError } from '@mosetta/core';

/** Maximum number of active draft channels kept per palette. */
export const POOL_CHANNELS_MAX = 50;
/** Alias kept for callers inspecting the pool capacity. */
export const POOL_SIZE = POOL_CHANNELS_MAX;

export type TDraftSource = 'github-pr' | 'gitlab-mr' | 'agent' | 'local' | 'ci';

/** A file's content type, by its key. */
export type TContentTypeOf = (key: string) => string;

/** The store a draft is written to — a side of the palette, as the host granted it. */
export interface IDraftStore {
  get(key: string): Promise<Response>;
  put(
    key: string,
    body: string | Uint8Array,
    meta?: { contentType?: string; cacheControl?: string; ifMatch?: string; ifNoneMatch?: '*' },
  ): Promise<Response>;
  delete(key: string): Promise<Response>;
  list(prefix: string): Promise<readonly { key: string }[]>;
}

export interface IDraftStores {
  readonly public: IDraftStore;
  readonly private: IDraftStore;
}

export interface IDraftCatalogEntity {
  readonly id?: unknown;
  readonly reference?: {
    readonly type?: unknown;
    readonly namespace?: unknown;
    readonly name?: unknown;
    readonly version?: unknown;
  };
}

export interface IDraftBuild {
  readonly catalogs: {
    readonly public: readonly IDraftCatalogEntity[];
    readonly private: readonly IDraftCatalogEntity[];
  };
  readonly files: {
    readonly public: readonly string[];
    readonly private: readonly string[];
  };
  read(side: 'public' | 'private', key: string): Promise<Uint8Array | null>;
}

export interface IDraftAuthorRecord {
  readonly by: unknown;
  readonly provenance: Readonly<Record<string, unknown>>;
}

export interface IDraftRecord {
  /** Immutable folder/override slug (`<channel>-v<revision>`, e.g. `pr-42-v2`). */
  readonly id: string;
  /** Owning tile palette package name inside a shared project code store. */
  readonly pkg?: string;
  /** Logical channel name (e.g. `pr-42`, `mr-17`, `agent-john`, `local-feat-hero`). */
  readonly channel: string;
  /** Monotonic revision number inside `channel` (1, 2, 3, ...). */
  readonly revision: number;
  /** The version its tiles carry — the next release's. */
  readonly version: string;
  readonly at: string;
  readonly by: unknown;
  /** Origin kind used by the UI to render badges. */
  readonly source: TDraftSource;
  /** Human-readable title (e.g. PR title or task summary). */
  readonly title?: string;
  /** Optional https:// link to the PR / MR. */
  readonly url?: string;
  readonly branch?: string;
  readonly actor?: string;
  /** Where the build comes from: a snapshot of the palette's sources, a commit. */
  readonly provenance: Readonly<Record<string, unknown>>;
  /** What it is for, as whoever built it said. */
  readonly note?: string;
  /** The blocks it holds — the names a look takes them by. */
  readonly blocks: readonly string[];
}

export interface IAddDraftOptions {
  readonly contentTypeOf: TContentTypeOf;
  readonly now?: Date;
  readonly poolSize?: number;
}

export interface IPublishDraftOptions extends IAddDraftOptions {
  readonly brand: string;
  readonly build: IDraftBuild;
  readonly record: IDraftAuthorRecord;
}

export interface IAddDraftResult {
  readonly draft: IDraftRecord;
  readonly replaced?: string;
  readonly evicted: string[];
}

/** Raised when a draft submission violates palette version, integrity, or channel rules. */
export class DraftRefused extends AppError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'DRAFT_REFUSED',
      message,
      status: 409,
      exposure: 'public',
      parentError,
    });
  }
}

/** Raised when reading or writing draft objects in the underlying store fails. */
export class ApiDraftError extends AppError {
  constructor(message: string, options: { readonly status?: number; readonly parentError?: Error } = {}) {
    super({
      appErrorType: 'API_DRAFT_ERROR',
      message,
      status: options.status ?? 502,
      exposure: 'internal',
      parentError: options.parentError,
    });
  }
}

const VALID_SOURCES: ReadonlySet<string> = new Set(['github-pr', 'gitlab-mr', 'agent', 'local', 'ci']);
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const TEXT_MAX = 140;
const CHANNEL_MAX = 48;

export interface IDraftMetadata {
  readonly source: TDraftSource;
  readonly channel: string;
  readonly title?: string;
  readonly url?: string;
  readonly branch?: string;
  readonly actor?: string;
  readonly note?: string;
}

/** Pure validation and normalization policy for draft channel metadata and semver ordering. */
export class DraftPolicy {
  static normalizeChannel(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    return raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, CHANNEL_MAX);
  }

  static extractMetadata(provenance: Readonly<Record<string, unknown>>): IDraftMetadata {
    const source = DraftPolicy.sourceFrom(provenance);
    const channel = DraftPolicy.channelFrom(provenance, source);
    return {
      source,
      channel,
      title: DraftPolicy.cleanLine(provenance.title),
      url: DraftPolicy.safeHttpsUrl(provenance.url),
      branch: DraftPolicy.cleanLine(provenance.branch, 120),
      actor: DraftPolicy.cleanLine(provenance.actor, 80),
      note: DraftPolicy.cleanLine(provenance.note),
    };
  }

  static isNewerVersion(candidate: string, baseline: string): boolean {
    const x = VERSION_RE.exec(candidate)!.slice(1).map(Number);
    const y = VERSION_RE.exec(baseline)!.slice(1).map(Number);
    for (let i = 0; i < 3; i++) {
      if (x[i] !== y[i]) return x[i] > y[i];
    }
    return false;
  }

  static versionOf(catalog: readonly IDraftCatalogEntity[], brand: string): string | null {
    let latest: string | null = null;
    for (const entity of catalog) {
      const ref = entity.reference;
      if (
        ref?.type !== 'distribution'
        || ref.namespace !== brand
        || typeof ref.version !== 'string'
        || !VERSION_RE.test(ref.version)
      ) {
        continue;
      }
      if (latest === null || DraftPolicy.isNewerVersion(ref.version, latest)) {
        latest = ref.version;
      }
    }
    return latest;
  }

  static blocksOf(catalog: readonly IDraftCatalogEntity[], brand: string): string[] {
    return [...new Set(
      catalog
        .filter((entity) => (
          entity.reference?.type === 'component'
          && entity.reference.namespace === brand
          && typeof entity.reference.name === 'string'
        ))
        .map((entity) => entity.reference!.name as string),
    )].sort();
  }

  static byNewest(a: IDraftRecord, b: IDraftRecord): number {
    const diff = Date.parse(b.at) - Date.parse(a.at);
    if (Number.isFinite(diff) && diff !== 0) return diff;
    if (b.revision !== a.revision) return b.revision - a.revision;
    return b.id.localeCompare(a.id);
  }

  private static cleanLine(raw: unknown, max = TEXT_MAX): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const line = raw.split('\n')[0].trim();
    return line ? line.slice(0, max) : undefined;
  }

  private static channelFrom(provenance: Readonly<Record<string, unknown>>, source: TDraftSource): string {
    const explicit = DraftPolicy.normalizeChannel(provenance.channel);
    if (explicit) return explicit;
    if (source === 'agent') {
      const actor = DraftPolicy.normalizeChannel(provenance.actor);
      return actor ? `agent-${actor}`.slice(0, CHANNEL_MAX) : 'agent';
    }
    const branch = DraftPolicy.normalizeChannel(provenance.branch);
    return branch ? `local-${branch}`.slice(0, CHANNEL_MAX) : 'default';
  }

  private static sourceFrom(provenance: Readonly<Record<string, unknown>>): TDraftSource {
    const raw = typeof provenance.source === 'string' ? provenance.source.trim().toLowerCase() : '';
    if (VALID_SOURCES.has(raw)) return raw as TDraftSource;
    if (provenance.built === 'platform' || provenance.built === 'browser') return 'agent';
    return 'local';
  }

  private static safeHttpsUrl(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 512) return undefined;
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === 'https:' ? parsed.toString() : undefined;
    } catch {
      // safe: malformed provenance URLs are omitted from public metadata
      return undefined;
    }
  }
}
