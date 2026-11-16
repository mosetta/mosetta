// THE PORT: what the platform asks of the project registry — domain operations, not a database.
// No SQL, no "begin a transaction": an operation that must be atomic (creating a project with its
// owner, within the owner's limit) is atomic INSIDE the adapter. So an adapter can be written over
// D1, Postgres, or anything else that can keep those promises — the contract tests say which.
import type { IIdentity, IMember, IMembership, IPaletteRecord, IProjectRecord, IProjectRole, IUserRecord, IUserRef, TProjectMode, TProjectStatus, IProjectStorage } from './model';
import type { IProjectScopesRegistry } from './scopes';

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

export interface IProjectRegistry extends IProjectScopesRegistry {
  /** the project at `<subdomain>.<platform domain>`, or null */
  bySubdomain(subdomain: string): Promise<IProjectRecord | null>;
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

  /** the tile palette of this brand, or null */
  palette(brand: string): Promise<IPaletteRecord | null>;
  /**
   * ATOMIC: the project's OWN tile palette — its brand is the project's namespace — exists and is
   * attached to the project's site, made on the first call. null — no such project.
   */
  ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null>;
  /**
   * Another project's palette attached to the project's site as a SERVICE its publisher serves (ADR-0090):
   * the site takes its public code only. false — no such project or palette.
   */
  attachServed(projectId: string, brand: string, servedBy: string): Promise<boolean>;
  /** a palette taken as a service detached from the project's site; one taken as code stays */
  detachServed(projectId: string, brand: string): Promise<void>;

  /** the projects a person holds a role on, with the roles they hold there, newest first */
  listFor(user: IUserRef): Promise<IMembership[]>;
  /** every role held on the project — a person who holds several is there once for each */
  members(projectId: string): Promise<IMember[]>;
  /**
   * The role given to the person — for the whole site, or for a part of it (`where`); given already,
   * nothing changes. False — no such project or person, or the owner's role for a part of a site
   * (it is held whole).
   */
  grant(projectId: string, user: IUserRef, role: string, where?: string): Promise<boolean>;
  /** the role taken back; false — it was not held so, or it is the project's last owner's (a project always has one) */
  revoke(projectId: string, user: IUserRef, role: string, where?: string): Promise<boolean>;
  /** every role the person holds there taken back; false — they hold none, or they are the project's last owner */
  removeMember(projectId: string, user: IUserRef): Promise<boolean>;

  /** the project's own roles, by name */
  roles(projectId: string): Promise<IProjectRole[]>;
  /** a role of the project's own defined, or defined anew; false — no such project, or the owner's name */
  setRole(projectId: string, role: IProjectRole): Promise<boolean>;
  /** a role of the project's own gone, and taken back from whoever held it; false — no such role */
  removeRole(projectId: string, name: string): Promise<boolean>;

  /**
   * The person a sign-in names, their name kept as the provider calls them now. Known by the
   * provider's own id for them; else the one awaiting a first sign-in under that login (invited by
   * it — the id becomes theirs); else a new person.
   */
  signIn(identity: IIdentity): Promise<IUserRecord>;
  /**
   * The person called `login` at a provider — for naming somebody who may never have signed in (an
   * invitation, an operator's command). Whoever signed in under it last; else the one awaiting a
   * first sign-in under it, made when there is none.
   */
  personAt(issuer: string, login: string): Promise<IUserRecord>;
  user(user: IUserRef): Promise<IUserRecord | null>;
  /** null — no such person */
  setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord | null>;
}
