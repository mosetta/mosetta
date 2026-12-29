// THE PORT: what the platform asks of the project registry — domain operations, not a database.
// No SQL, no "begin a transaction": an operation that must be atomic (creating a project with its
// owner, within the owner's limit) is atomic INSIDE the adapter. So an adapter can be written over
// D1, Postgres, or anything else that can keep those promises — the contract tests say which.
import type { IExternalTileHostsStore } from './externalTileHosts';
import type { IProjectMcpOverridesStore } from './mcpOverrides';
import type { IPaletteCapabilityStore } from './paletteCapabilities';
import type { IPaletteExtensionStore } from './paletteExtensions';
import type { IProjectDomainsStore } from './projectDomains';
import type { IIdentity, IMember, IMembership, IPaletteRecord, IProjectRecord, IProjectRole, IUserRecord, IUserRef, TProjectMode, TProjectStatus, IProjectStorage } from './model';
import type { IProjectScopesRegistry } from './scopes';
import type { IProjectRolesRegistry } from './roleRegistry';

export type THandlerRuntimeContextPolicy = 'inherit' | 'isolated' | 'reusable';

export interface IRuntimeContextTarget {
  readonly kind: 'ssr' | 'action';
  readonly id: string;
}

export interface IProjectRuntimeContext {
  readonly policy: 'isolated' | 'reusable';
  /** Changes cut off previously cached JS state, including on a return to reusable. */
  readonly revision: number;
  readonly handlerPolicy?: THandlerRuntimeContextPolicy;
  readonly handlerRevision?: number;
}

export interface IHandlerRuntimeContext extends IProjectRuntimeContext {
  readonly handlerPolicy: THandlerRuntimeContextPolicy;
  readonly handlerRevision: number;
}

export interface IProjectRuntimeContexts {
  read(id: string): Promise<IProjectRuntimeContext>;
  read(id: string, target: IRuntimeContextTarget): Promise<IHandlerRuntimeContext>;
  read(id: string, target?: IRuntimeContextTarget): Promise<IProjectRuntimeContext>;
  /** Requires current ownership at admission and in the mutation itself. */
  set(id: string, actorId: string, policy: IProjectRuntimeContext['policy']): Promise<boolean>;
  /** Requires current ownership at admission and in the mutation itself. */
  setHandler(
    ...args: [id: string, actorId: string, target: IRuntimeContextTarget, policy: THandlerRuntimeContextPolicy]
  ): Promise<boolean>;
}

export interface IRegistryClock {
  /** ISO time of a record's creation */
  readonly now?: () => string;
  /** a new opaque identity for a record */
  readonly newId?: () => string;
}

export interface ICreateProjectInput {
  readonly subdomain: string;
  /** default: the subdomain */
  readonly namespace?: string;
  readonly owner: IUserRef;
  /** default: shared */
  readonly mode?: TProjectMode;
  /** default: the platform's shared bucket, the project's own folder in it */
  readonly storage?: IProjectStorage;
  /** default: provisioning — the caller activates it once the content is seeded */
  readonly status?: TProjectStatus;
  /** how many projects an owner nobody set a limit for may own; default 0 — none */
  readonly newcomerLimit?: number;
}

export type TCreateProjectResult
  = | { readonly ok: true; readonly project: IProjectRecord }
  | {
    readonly ok: false;
    /** INVALID_SUBDOMAIN — malformed or reserved; SUBDOMAIN_TAKEN; LIMIT_REACHED — the owner owns
     *  as many projects as they may (their own limit, or the newcomer's where nobody set one) */
    readonly code: 'INVALID_SUBDOMAIN' | 'SUBDOMAIN_TAKEN' | 'LIMIT_REACHED';
    readonly message: string;
  };

export type TEnsurePaletteResult
  = | { readonly ok: true; readonly palette: IPaletteRecord; readonly synced: boolean }
  | {
    readonly ok: false;
    readonly code: 'PROJECT_NOT_FOUND' | 'INVALID_BRAND' | 'INVALID_PALETTE_ID' | 'BRAND_TAKEN' | 'PALETTE_ID_CONFLICT';
    readonly message: string;
  };

export interface IProjectRegistry extends IProjectScopesRegistry, IProjectRolesRegistry {
  /** Independent of the public project TTL. */
  readonly runtimeContexts: IProjectRuntimeContexts;
  /** the project at `<subdomain>.<platform domain>`, or null */
  bySubdomain(subdomain: string): Promise<IProjectRecord | null>;
  /** the project bound to a verified custom domain (e.g. `shop.example.com`), or null */
  byCustomDomain(domain: string): Promise<IProjectRecord | null>;
  byId(id: string): Promise<IProjectRecord | null>;
  /** the project whose namespace — the brand of its prefabs and its own tile palette — this is, or null */
  byNamespace(namespace: string): Promise<IProjectRecord | null>;
  /**
   * ATOMIC: the subdomain is free, the owner owns fewer projects than their limit, and then the
   * project and the owner's membership exist together — or nothing changed.
   */
  create(input: ICreateProjectInput): Promise<TCreateProjectResult>;
  /** false — no such project */
  setStatus(id: string, status: TProjectStatus): Promise<boolean>;
  /**
   * The project, its memberships and its palettes' records gone, together — its address free again,
   * its owner's count one less. Its content and code are the caller's to remove first; false — no
   * such project.
   */
  remove(id: string): Promise<boolean>;
  /** the project's public origin (an https origin), or null for its own site; false — no such project or not an origin */
  setPublicOrigin(id: string, origin: string | null): Promise<boolean>;
  /** the namespaces the project disconnects (an empty list connects every one); false — no such project or not namespaces */
  setDisabledDistributions(id: string, namespaces: readonly string[]): Promise<boolean>;
  /** the legacy `pkg@ver` releases retired from ServerAction calls; false — no such project or invalid entries */
  setRetiredPaletteVersions(id: string, versions: readonly string[]): Promise<boolean>;
  /** external HTTPS redirect origins (exact or `https://*.domain`); false — no such project or invalid entries */
  setAllowedRedirectOrigins(id: string, origins: readonly string[]): Promise<boolean>;

  /** the tile palette of this brand, or null */
  palette(brand: string): Promise<IPaletteRecord | null>;
  /** the tile palette of this GUID (`tile_palettes.id`), or null */
  paletteById(id: string): Promise<IPaletteRecord | null>;
  /**
   * ATOMIC: ensures a palette of `brand` owned by `projectId` exists and is attached to it.
   * When `brand` already belongs to `projectId`, returns its canonical record (signalling `synced: true`
   * if the caller passed a different `paletteId`). Refuses reserved brands, brands owned by another
   * project (or matching another project's namespace), and a `paletteId` already used by another brand.
   */
  ensurePalette(
    ...args: [projectId: string, brand: string, paletteId?: string, options?: { readonly allowPlatformReserved?: boolean }]
  ): Promise<TEnsurePaletteResult>;
  /**
   * ATOMIC: the project's OWN tile palette — its brand is the project's namespace — exists and is
   * attached to the project's site, made on the first call. null — no such project.
   */
  ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null>;
  /**
   * Another same-instance active project's palette attached to this project's site as trusted code
   * (`served_by = NULL`, mounting both public and private code from the owner project).
   * Returns false when the project, palette, or owner subdomain does not match, or it is already attached.
   */
  attachPalette(projectId: string, brand: string, ownerSubdomain: string): Promise<boolean>;
  /**
   * Another project's palette attached to the project's site as a SERVICE its publisher serves:
   * the site takes its public code only. false — no such project or palette.
   */
  attachServed(projectId: string, brand: string, servedBy: string): Promise<boolean>;
  /** a palette taken as a service detached from the project's site; one taken as code stays */
  detachServed(projectId: string, brand: string): Promise<void>;
  /** External public HTTPS tile hosts attached to a project. */
  readonly externalTileHosts: IExternalTileHostsStore;
  readonly paletteCapabilities: IPaletteCapabilityStore;
  readonly paletteExtensions: IPaletteExtensionStore;
  /** Per-project MCP palette and action exposure overrides. */
  readonly mcpOverrides: IProjectMcpOverridesStore;
  /** Custom domains attached to a project. */
  readonly domains: IProjectDomainsStore;

  /** the projects a person holds a role on, with the roles they hold there, newest first */
  listFor(user: IUserRef): Promise<IMembership[]>;
  /** every role held on the project — a person who holds several is there once for each */
  members(projectId: string): Promise<IMember[]>;
  /** Every stored definition, including the project's initial roles. */
  roles(projectId: string): Promise<IProjectRole[]>;

  /**
   * The person identified by an already verified, exact issuer/subject pair, otherwise a new
   * person. Matching display names or email addresses never bind an existing record.
   */
  signIn(identity: IIdentity): Promise<IUserRecord>;
  /**
   * The person called `login` at a provider — for naming somebody who may never have signed in (an
   * legacy operator command). Whoever signed in under it last; else an unbound record, made
   * when there is none. This lookup never authorizes linking an external identity.
   */
  personAt(issuer: string, login: string): Promise<IUserRecord>;
  user(user: IUserRef): Promise<IUserRecord | null>;
  /** null — no such person */
  setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord | null>;
}
