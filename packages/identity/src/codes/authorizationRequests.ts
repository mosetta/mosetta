import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy, identityNow } from '../access/policy';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { IdentityRedirects } from '../oauth/redirectUris';
import { GrantCeilings } from '../grants/ceilings';
import type { IAccessProof, TIdentityClock } from '../access/model';
import type { IIdentityAuthorizationInput, IIdentityAuthorizationRequest, IIdentityAuthorizationRequests, IIdentityConsentView } from './authorizationModel';

/** Server-owned permission proposals and one-use confirmation, never client-asserted grants. */
export class IdentityAuthorizationRequests {
  constructor(private readonly store: IIdentityAuthorizationRequests, private readonly now: TIdentityClock = identityNow, private readonly ttlSeconds = 600) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600) throw new IdentityError('INVALID_CONFIG');
  }

  static view(input: unknown): IIdentityConsentView | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const value = input as Record<string, unknown>;
    if (!AccessPassPolicy.text(value.personId) || !AccessPassPolicy.text(value.sessionId)
      || !Array.isArray(value.templates) || value.templates.length > 256) return null;
    const templates = [];
    const seen = new Set<string>();
    let size = 0;
    for (const item of value.templates as unknown[]) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const template = item as Record<string, unknown>;
      const may = GrantCeilings.parse(template.may);
      if (!AccessPassPolicy.text(template.id, 512) || seen.has(template.id) || !AccessPassPolicy.text(template.name, 200)
        || !AccessPassPolicy.text(template.projectId) || !AccessPassPolicy.text(template.projectName, 200)
        || !may || may.some((one) => one.projectId !== template.projectId)) return null;
      size += may.length;
      if (size > 16_384) return null;
      seen.add(template.id);
      templates.push({ id: template.id, name: template.name, projectId: template.projectId, projectName: template.projectName, may });
    }
    return { personId: value.personId, sessionId: value.sessionId, templates };
  }

  private hash(nonce: string): Promise<string> {
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return Promise.reject(new IdentityError('INVALID_REQUEST'));
    return IdentitySecrets.hash(nonce);
  }

  private interactive(proof: IAccessProof): void {
    // The transport already verified the actual access and current session before calling here.
    if (proof.kind !== 'session' || proof.expiresAt <= this.now() || !AccessPassPolicy.text(proof.personId)
      || !AccessPassPolicy.text(proof.sessionId)) throw new IdentityError('INVALID_PASS');
  }

  async create(input: IIdentityAuthorizationInput): Promise<{ nonce: string; expiresAt: number }> {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['mode', 'clientId', 'redirectUri', 'challenge', 'state', 'label', 'resource', 'browserProjectId'].includes(key))
      || input.mode !== 'browser' && input.mode !== 'program' || !AccessPassPolicy.text(input.clientId, 512)
      || !IdentityRedirects.valid(input.redirectUri) || typeof input.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.challenge)
      || typeof input.state !== 'string' || input.state.length > 2048 || !AccessPassPolicy.text(input.label, 200)
      || input.resource !== undefined && !IdentityRedirects.valid(input.resource)
      || input.browserProjectId !== undefined && (input.mode !== 'browser' || !AccessPassPolicy.text(input.browserProjectId))) throw new IdentityError('INVALID_REQUEST');
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + this.ttlSeconds)) throw new IdentityError('INVALID_CONFIG');
    const nonce = IdentitySecrets.random();
    const expiresAt = now + this.ttlSeconds;
    await this.store.create({ mode: input.mode, clientId: input.clientId, redirectUri: input.redirectUri, challenge: input.challenge,
      state: input.state, label: input.label, ...(input.resource === undefined ? {} : { resource: input.resource }),
      ...(input.browserProjectId === undefined ? {} : { browserProjectId: input.browserProjectId }),
      hash: await this.hash(nonce), createdAt: now, expiresAt, view: null });
    return { nonce, expiresAt };
  }

  async read(nonce: string): Promise<IIdentityAuthorizationRequest> {
    const record = await this.store.read(await this.hash(nonce), this.now());
    if (!record || record.expiresAt <= this.now()) throw new IdentityError('INVALID_REQUEST');
    return record;
  }

  async bind(nonce: string, proof: IAccessProof, view: IIdentityConsentView): Promise<IIdentityAuthorizationRequest> {
    this.interactive(proof);
    const valid = IdentityAuthorizationRequests.view(view);
    if (!valid || valid.personId !== proof.personId || valid.sessionId !== proof.sessionId) throw new IdentityError('INVALID_REQUEST');
    const record = await this.store.bind(await this.hash(nonce), valid, this.now());
    if (!record || record.view?.personId !== proof.personId || record.view.sessionId !== proof.sessionId) throw new IdentityError('INVALID_PASS');
    return record;
  }

  async take(nonce: string, proof: IAccessProof): Promise<IIdentityAuthorizationRequest> {
    this.interactive(proof);
    const record = await this.store.take(await this.hash(nonce), proof.personId, proof.sessionId, this.now());
    if (!record || record.view?.personId !== proof.personId || record.view.sessionId !== proof.sessionId || record.expiresAt <= this.now()) throw new IdentityError('INVALID_REQUEST');
    return record;
  }
}
