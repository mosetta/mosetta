// THE PORT: what the platform asks of the project registry — domain operations, not a database.
// No SQL, no "begin a transaction": an operation that must be atomic (creating a project with its
// owner, within the owner's limit) is atomic INSIDE the adapter. So an adapter can be written over
// D1, Postgres, or anything else that can keep those promises — the contract tests say which.
import type { IMember, IMembership, IPaletteRecord, IProjectRecord, IUserRecord, IUserRef, TProjectMode, TProjectStatus, TRole, IProjectStorage } from './model';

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
  /** how many projects an owner the registry does not know may own; default 0 — none (a known one has a limit of their own) */
  readonly newcomerLimit?: number;
}

export type TCreateProjectResult
  = | { readonly ok: true; readonly project: IProjectRecord }
  | {
    readonly ok: false;
    /** INVALID_SUBDOMAIN — malformed or reserved; SUBDOMAIN_TAKEN; LIMIT_REACHED — the owner owns
     *  as many projects as they may (a person the registry does not know may own the newcomer's limit) */
    readonly code: 'INVALID_SUBDOMAIN' | 'SUBDOMAIN_TAKEN' | 'LIMIT_REACHED';
    readonly message: string;
  };

export interface IProjectRegistry {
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
  /** the project's icon (an https address of a picture), or null for none; false — no such project or not an address */
  setIcon(id: string, icon: string | null): Promise<boolean>;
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

  /** the projects a person is a member of, with their role, newest first */
  listFor(user: IUserRef): Promise<IMembership[]>;
  members(projectId: string): Promise<IMember[]>;
  /** adds or changes a membership; false — no such project */
  setMember(projectId: string, user: IUserRef, role: TRole): Promise<boolean>;
  /** false — no such membership, or it is the project's last owner (a project always has one) */
  removeMember(projectId: string, user: IUserRef): Promise<boolean>;

  /** the person's record, created on first sight with a project limit of 0 */
  ensureUser(user: IUserRef): Promise<IUserRecord>;
  user(user: IUserRef): Promise<IUserRecord | null>;
  /** creates the person's record when there is none */
  setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord>;
}
