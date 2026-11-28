import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { IIdentityPersonAccess } from '@mosetta/identity';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';

export interface IPersonalMemoryReleasePin {
  readonly moduleId: string;
  readonly path: string;
  readonly provider?: string;
  readonly integrity: string;
  readonly sourceUrl: string;
}

/** An explicit host policy, never a localhost heuristic or a value from the module/request. */
export interface IPersonalMemoryDevelopmentPolicy {
  allows(target: IExecutionTarget, resolvedSourceUrl: string): boolean;
}

/** Data only. A caller able to forge this object has not proved routing or materialized bytes. */
export interface IPersonalMemoryAdmission {
  readonly moduleId: string;
  readonly source: Readonly<IExecutionTarget['source']>;
  readonly sourceUrl: string;
  readonly mode: 'release' | 'development';
}

const sri = /^sha256-[A-Za-z0-9+/]{43}=$/;
const text = (value: unknown): value is string => AccessPassPolicy.text(value, 2048);
const local = (url: URL): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost');

/** StoreResolver's cache word is the first 16 URL-safe digest characters, not an arbitrary query. */
function versionedSource(pin: IPersonalMemoryReleasePin): string {
  const token = pin.integrity.slice('sha256-'.length).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 16);
  return pin.sourceUrl + (pin.sourceUrl.includes('?') ? '&' : '?') + 'v=' + token;
}

function sourceUrl(value: string): URL {
  try {
    const url = new URL(value);
    if (url.href === value && !url.username && !url.password && !url.hash
      && (url.protocol === 'https:' || url.protocol === 'http:' && local(url))) return url;
  } catch {
    // safe: malformed host policy URL falls through to INVALID_CONFIG
  }
  throw new IdentityError('INVALID_CONFIG');
}

/** Host-owned allowlist. Matching SRI alone never authorizes a foreign module/provider/URL. */
export class PersonalMemoryReleases {
  private readonly pins: readonly IPersonalMemoryReleasePin[];

  constructor(pins: readonly IPersonalMemoryReleasePin[], private readonly development?: IPersonalMemoryDevelopmentPolicy) {
    this.pins = pins.map((pin) => {
      if (!text(pin.moduleId) || !text(pin.path) || pin.path.startsWith('/') || pin.path.split('/').includes('..')
        || pin.provider !== undefined && !text(pin.provider) || !sri.test(pin.integrity)) throw new IdentityError('INVALID_CONFIG');
      sourceUrl(pin.sourceUrl);
      return Object.freeze({ ...pin });
    });
  }

  admit(target: IExecutionTarget, resolvedSourceUrl: string): IPersonalMemoryAdmission {
    if (target.endpoint !== null || target.source.store !== 'provider-private') throw new IdentityError('FORBIDDEN');
    const pin = this.pins.find((one) => one.moduleId === target.moduleId && one.path === target.source.path && one.provider === target.source.provider
      && (resolvedSourceUrl === one.sourceUrl || resolvedSourceUrl === versionedSource(one)));
    if (!pin) throw new IdentityError('FORBIDDEN');
    const isLocal = local(sourceUrl(pin.sourceUrl));
    const released = !isLocal && target.source.integrity === pin.integrity;
    const development = !released && (target.source.integrity === undefined || isLocal && target.source.integrity === pin.integrity)
      && this.development?.allows(target, resolvedSourceUrl) === true;
    if (!released && !development) throw new IdentityError('FORBIDDEN');
    return Object.freeze({ moduleId: target.moduleId, source: Object.freeze({ ...target.source }), sourceUrl: resolvedSourceUrl,
      mode: released ? 'release' : 'development' });
  }

  /** Re-evaluate current host policy; a frozen admission does not outlive a release revocation. */
  require(admission: IPersonalMemoryAdmission): void {
    const found = this.admit({ moduleId: admission.moduleId, source: { ...admission.source }, endpoint: null }, admission.sourceUrl);
    if (found.mode !== admission.mode) throw new IdentityError('FORBIDDEN');
  }
}

export interface IPersonalConversationHead {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface IPersonalConversationState {
  readonly items: readonly unknown[];
  readonly history: readonly unknown[];
}

export interface IPersonalConversation extends IPersonalConversationHead {
  readonly state: IPersonalConversationState;
}

export type TPersonalConversationKept = { readonly ok: true; readonly conversations: readonly IPersonalConversationHead[] }
  | { readonly ok: false; readonly code: 'TOO_LARGE' | 'NOT_WRITTEN'; readonly message: string };

export interface IPersonalWaitingTask {
  readonly task: string;
  readonly from: string | null;
}

/** Root binds both selectors once; the module gets domain methods, never folders/SQL/raw stores. */
export interface IPersonalMemoryRepository {
  listConversations(): Promise<readonly IPersonalConversationHead[]>;
  readConversation(id: string): Promise<IPersonalConversation | null>;
  keepConversation(id: string, title: string, state: IPersonalConversationState): Promise<TPersonalConversationKept>;
  removeConversation(id: string): Promise<readonly IPersonalConversationHead[]>;
  /** Atomic compare-and-consume for this signed self. Never implement as separate read/delete. */
  takeTask(): Promise<IPersonalWaitingTask | null>;
}

/** Private Root binding. Admission JSON alone is not a way to construct a module capability. */
export interface IPersonalMemoryBinding {
  readonly projectId: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly tokenId: string;
  readonly expiresAtMs: number;
  readonly admission: IPersonalMemoryAdmission;
}

/** Root-only primitive I/O runner. Repository adapters invoke every read/write/consume through it. */
export type TPersonalMemoryIo = <T>(operation: () => Promise<T>) => Promise<T>;

export interface IPersonalMemoryPorts {
  /** Fresh global identity on every operation, e.g. IdentityRequestAccess.interactive(), never cached WHO/project may. */
  session(): Promise<IIdentityPersonAccess | null>;
  releases(): PersonalMemoryReleases;
  /** No I/O in this factory. Every primitive I/O and commit must use the supplied runner. */
  repository(subject: { readonly projectId: string; readonly personId: string }, io: TPersonalMemoryIo): IPersonalMemoryRepository;
}

const conversationId = /^[a-z0-9-]{8,64}$/;
const stateMax = 4 * 1024 * 1024;

function checkedId(value: string): string {
  if (typeof value !== 'string' || !conversationId.test(value)) throw new IdentityError('INVALID_REQUEST');
  return value;
}

function isState(value: unknown): value is IPersonalConversationState {
  return !!value && typeof value === 'object' && 'items' in value && Array.isArray(value.items) && value.items.length <= 10_000
    && 'history' in value && Array.isArray(value.history) && value.history.length <= 10_000;
}

function stateOf(value: IPersonalConversationState): IPersonalConversationState {
  try {
    const cloned: unknown = structuredClone(value);
    if (!isState(cloned)) throw new IdentityError('INVALID_REQUEST');
    const json = JSON.stringify(cloned);
    if (json.length > stateMax) throw new IdentityError('INVALID_REQUEST');
    const result: unknown = JSON.parse(json);
    if (isState(result)) return result;
  } catch {
    // safe: invalid or oversized state falls through to INVALID_REQUEST
  }
  throw new IdentityError('INVALID_REQUEST');
}

/** Per-invocation domain executor. It never derives personal identity from project membership. */
export class PersonalMemoryExecutor implements IPersonalMemoryRepository {
  private readonly binding: IPersonalMemoryBinding;

  constructor(binding: IPersonalMemoryBinding, private readonly ports: IPersonalMemoryPorts) {
    if (![binding.projectId, binding.personId, binding.sessionId, binding.tokenId].every(text)
      || !Number.isSafeInteger(binding.expiresAtMs) || binding.expiresAtMs < 1) throw new IdentityError('INVALID_CONFIG');
    this.binding = Object.freeze({ ...binding, admission: Object.freeze({ ...binding.admission, source: Object.freeze({ ...binding.admission.source }) }) });
  }

  private deadline(): void {
    if (this.binding.expiresAtMs <= Date.now()) throw new IdentityError('INVALID_PASS');
  }

  private async authorize(): Promise<void> {
    this.deadline();
    this.ports.releases().require(this.binding.admission);
    let selected: IIdentityPersonAccess | null;
    try {
      selected = await this.ports.session();
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
    this.deadline();
    this.ports.releases().require(this.binding.admission);
    if (!selected) throw new IdentityError('INVALID_PASS');
    const { proof, person } = selected;
    if (proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
    if (proof.kind !== 'session' || proof.personId !== this.binding.personId || person.id !== this.binding.personId
      || proof.sessionId !== this.binding.sessionId || proof.tokenId !== this.binding.tokenId
      || proof.expiresAt * 1000 !== this.binding.expiresAtMs) throw new IdentityError('FORBIDDEN');
  }

  private async io<T>(operation: () => Promise<T>): Promise<T> {
    await this.authorize();
    // No await separates the final deadline/source check from starting this protected I/O.
    this.deadline();
    this.ports.releases().require(this.binding.admission);
    return operation();
  }

  private async run<T>(use: (repository: IPersonalMemoryRepository) => Promise<T>): Promise<T> {
    await this.authorize();
    return use(this.ports.repository(Object.freeze({ projectId: this.binding.projectId, personId: this.binding.personId }),
      (operation) => this.io(operation)));
  }

  listConversations(): Promise<readonly IPersonalConversationHead[]> {
    return this.run((repository) => repository.listConversations());
  }

  readConversation(id: string): Promise<IPersonalConversation | null> {
    const checked = checkedId(id);
    return this.run((repository) => repository.readConversation(checked));
  }

  keepConversation(id: string, title: string, state: IPersonalConversationState): Promise<TPersonalConversationKept> {
    const checked = checkedId(id);
    if (typeof title !== 'string' || title.length > 1000) throw new IdentityError('INVALID_REQUEST');
    const copied = stateOf(state);
    return this.run((repository) => repository.keepConversation(checked, title, copied));
  }

  removeConversation(id: string): Promise<readonly IPersonalConversationHead[]> {
    const checked = checkedId(id);
    return this.run((repository) => repository.removeConversation(checked));
  }

  takeTask(): Promise<IPersonalWaitingTask | null> {
    return this.run((repository) => repository.takeTask());
  }
}
