import type { TWorkbenchRoles } from '@mosetta/content/workbench';
import { INSTALLATIONS_PATH, REPOSITORIES_GRANT, SERVICES_PATH } from '@mosetta/host-platform/host';
import type { IDefaultService, IServiceConnection, IServicesComposition } from '@mosetta/host-platform/host';
import type { ISession } from '@mosetta/host-platform/tokens';
import type { IServiceInvocationPort } from './serviceInvocation';
import type { IServiceTechnicalPort } from './serviceTechnicalIo';

export { INSTALLATIONS_PATH, REPOSITORIES_GRANT, SERVICES_PATH };
export type { IDefaultService, IServiceConnection, IServicesComposition, TWorkbenchRoles };

/** A connection's key, as the publisher gave it: `msi_<installation>.<secret>`. */
export const INSTALLATION_KEY_PREFIX = 'msi_';

/** Reserved legacy HTTP word: stripped at admission, never a human identity source. */
export const SERVICE_PERSON_HEADER = 'x-mosetta-service-person';

/** Reserved legacy credential-bearing site word; not accepted by private invocation. */
export const SERVICE_SITE_HEADER = 'x-mosetta-service-site';

/** The block the call comes from, as the consumer's runner read it off the consumer's page. */
export const SERVICE_BLOCK_HEADER = 'x-mosetta-service-block';

/** Maximum serialized size of a forwarded block context. */
export const SERVICE_BLOCK_MAX = 48 * 1024;

/** The server tile a palette offers itself as a service by, and the action that decides who connects. */
export const SERVICE_TILE = 'service';
export const INSTALL_ACTION = 'install';

/** Host-door grants a service may request beside the site's palettes. */
export const PREVIEWS_GRANT = '@previews';
export const MEDIA_GRANT = '@media';

/** The connection permits code callbacks; the child's code.edit/code.release still gate every API call. */
export const CODE_GRANT = '@code';

/** Reserved legacy code-key word; private invocation carries only safe code routing metadata. */
export const SERVICE_CODE_HEADER = 'x-mosetta-service-code';

export const PROOF_PREFIX = 'msp_';
export const PROOF_MAX_LENGTH = 8_192;
export const PROOF_TTL_SECONDS = 5 * 60;
export const GRANT_MAX = 32;
export const LISTING_PATH = '/api/server-action/';
export const REVOKED_STATUS = 'revoked';

/** Parsed address of a server-action HTTP path. */
export interface IServiceActionAddress {
  readonly fullId: string;
  readonly brand: string;
  readonly tile: string;
  readonly action: string;
}

/** Unverified contact metadata on an installation record; never an identity or permission source. */
export interface IServicePerson {
  /** Contact identifier supplied by the consumer; never used to authorize human operations. */
  readonly id: string;
  readonly via: string;
  readonly login: string;
  readonly email?: string;
}

/** The parts a service plays in a workbench (`@mosetta/content/workbench`), each `<tile>.<action>`. */
export interface IWorkbenchRoles {
  readonly assistant?: string;
  readonly transcribe?: string;
  readonly translate?: string;
  readonly tools?: string;
  readonly icon?: string;
}

/** The consumer's connections, kept where no code of the site reads them. */
export interface IServiceConnections {
  list(): Promise<IServiceConnection[]>;
  get(brand: string): Promise<IServiceConnection | null>;
  put(connection: IServiceConnection): Promise<void>;
  remove(brand: string): Promise<boolean>;
  /** The owner ended a service the host gives every site: it stays ended — the host connects it no more. */
  decline(brand: string, by: string): Promise<void>;
  /** The brands the owner ended so — a connection made again takes the word back. */
  declined(): Promise<Set<string>>;
}

/** An installation of one of this site's palettes at another site, as the publisher keeps it. */
export interface IInstallation {
  readonly id: string;
  readonly keyHash: string;
  readonly consumer: string;
  readonly brand: string;
  readonly version: string;
  readonly grant: readonly string[];
  readonly person: IServicePerson | null;
  /** `active`; `removed` — the consumer ended it; anything else (e.g. `revoked`) — refused. */
  readonly status: string;
  readonly createdAt: string;
}

/** The publisher's installations repository contract. */
export interface IInstallations {
  create(installation: IInstallation): Promise<void>;
  byId(id: string): Promise<IInstallation | null>;
  /** Every installation, the newest first — who uses the site's services. */
  list(): Promise<IInstallation[]>;
  setStatus(id: string, status: string): Promise<void>;
}

/** Scoped mutation session opened by the host's private service management port. */
export interface IServiceMutationSession {
  readonly host: IServicesHost;
  finish(): Promise<void>;
}

/** Trusted event-only factories; these ports are never application env or HTTP authority. */
export interface IServiceManagementPort {
  human(request: Request): Promise<IServiceMutationSession>;
  defaults(wanted: IDefaultService): Promise<IServiceMutationSession>;
}

/** Host dependencies required to serve cross-site service handshakes and management. */
export interface IServicesHost {
  /** Root-only one-use technical proof and local SQL fence. No human identity authority. */
  readonly technical?: IServiceTechnicalPort | null;
  readonly management?: IServiceManagementPort | null;
  /** A request-local trusted same-installation bridge; absent means human handoff is unavailable. */
  readonly invocation?: IServiceInvocationPort | null;
  /** The site's composition — none: a service's actions are forwarded, its blocks are the site's own business. */
  readonly composition?: IServicesComposition | null;
  /** Only the technical connection-confirmation proof uses this host secret. */
  readonly secret: string | null;
  /** This site's connections — the consumer's side; none: it takes no services. */
  readonly connections: IServiceConnections | null;
  /** This site's installations — the publisher's side; none: it offers no services. */
  readonly installations: IInstallations | null;
  /** Outbound transport to another site. */
  readonly fetch: typeof fetch;
  /** An action of this site's own run as the host asks (the publisher's `install`). */
  readonly runAction: ((request: Request) => Promise<Response>) | null;
  /** The services the host gives every site of its own (e.g. the platform's assistant). */
  readonly defaults?: readonly IDefaultService[];
  readonly now?: () => Date;
}

/** Where a host keeps what only it may read — the site's secrets, in the host's own scope. */
export interface IHeldValues {
  hold(projectId: string, name: string, value: string, by: string | null): Promise<void>;
  held(projectId: string, name: string): Promise<string | null>;
  heldNames(projectId: string): Promise<string[]>;
  release(projectId: string, name: string): Promise<boolean>;
}

/** Parameters a consumer asks to connect and signs in its confirmation proof. */
export interface IServiceAsked {
  readonly publisher: string;
  readonly brand: string;
  readonly version: string;
  readonly grant: readonly string[];
}

/** Normalized description of a service offered by a publishing site. */
export interface IServiceOffer {
  readonly brand: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly grant: readonly string[];
  readonly workbench?: TWorkbenchRoles;
}

/** Minimal session fields carried into handshake requests and default connections. */
export type TServiceSessionIdentity = Pick<ISession, 'sub' | 'via' | 'login'> & Partial<Pick<ISession, 'exp'>>;
