import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { IdentityRedirects } from '../oauth/redirectUris';
import { GrantCeilings } from '../grants/ceilings';
import { IdentityValidation } from '../validation';
import type { IAccessProof, TIdentityClock } from '../access/model';
import type { IIdentityAuthorizationInput, IIdentityAuthorizationRequest, IIdentityAuthorizationRequests, IIdentityConsentTemplate, IIdentityConsentView } from './authorizationModel';

const CREATE_KEYS = ['mode', 'clientId', 'redirectUri', 'challenge', 'state', 'label', 'resource', 'browserProjectId'] as const;

/** Server-owned permission proposals and one-use confirmation, never client-asserted grants. */
export class IdentityAuthorizationRequests {
  constructor(private readonly store: IIdentityAuthorizationRequests, private readonly now: TIdentityClock = AccessPassPolicy.now, private readonly ttlSeconds = 600) {
    if (!IdentityValidation.isSafeIntInRange(ttlSeconds, 1, 3600)) throw new IdentityError('INVALID_CONFIG');
  }

  private static parseTemplate(item: unknown, seen: Set<string>): IIdentityConsentTemplate | null {
    if (!IdentityValidation.isPlainObject(item)) return null;
    const may = GrantCeilings.parse(item.may);
    if (!AccessPassPolicy.text(item.id, 512) || seen.has(item.id) || !AccessPassPolicy.text(item.name, 200)
      || !AccessPassPolicy.text(item.projectId) || !AccessPassPolicy.text(item.projectName, 200)
      || !may || may.some((one) => one.projectId !== item.projectId)) return null;
    seen.add(item.id);
    return { id: item.id, name: item.name, projectId: item.projectId, projectName: item.projectName, may };
  }

  static view(input: unknown): IIdentityConsentView | null {
    if (!IdentityValidation.isPlainObject(input)) return null;
    if (!AccessPassPolicy.text(input.personId) || !AccessPassPolicy.text(input.sessionId)
      || !Array.isArray(input.templates) || input.templates.length > 256) return null;
    const templates: IIdentityConsentTemplate[] = [];
    const seen = new Set<string>();
    let size = 0;
    for (const item of input.templates as unknown[]) {
      const template = IdentityAuthorizationRequests.parseTemplate(item, seen);
      if (!template) return null;
      size += template.may.length;
      if (size > 16_384) return null;
      templates.push(template);
    }
    return { personId: input.personId, sessionId: input.sessionId, templates };
  }

  private static hasValidOptionals(input: IIdentityAuthorizationInput): boolean {
    if (input.resource !== undefined && !IdentityRedirects.valid(input.resource)) return false;
    return input.browserProjectId === undefined || (input.mode === 'browser' && AccessPassPolicy.text(input.browserProjectId));
  }

  private static validateInput(input: IIdentityAuthorizationInput): void {
    if (!IdentityValidation.isPlainObject(input) || !IdentityValidation.hasOnlyKeys(input, CREATE_KEYS)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    if ((input.mode !== 'browser' && input.mode !== 'program') || !AccessPassPolicy.text(input.clientId, 512)
      || !IdentityRedirects.valid(input.redirectUri) || !IdentitySecrets.isToken(input.challenge)
      || typeof input.state !== 'string' || input.state.length > 2048 || !AccessPassPolicy.text(input.label, 200)
      || !IdentityAuthorizationRequests.hasValidOptionals(input)) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  private hash(nonce: string): Promise<string> {
    if (!IdentitySecrets.isToken(nonce)) return Promise.reject(new IdentityError('INVALID_REQUEST'));
    return IdentitySecrets.hash(nonce);
  }

  private interactive(proof: IAccessProof): void {
    // The transport already verified the actual access and current session before calling here.
    if (proof.kind !== 'session' || proof.expiresAt <= this.now() || !AccessPassPolicy.text(proof.personId)
      || !AccessPassPolicy.text(proof.sessionId)) throw new IdentityError('INVALID_PASS');
  }

  async create(input: IIdentityAuthorizationInput): Promise<{ nonce: string; expiresAt: number }> {
    IdentityAuthorizationRequests.validateInput(input);
    const now = this.now();
    if (!IdentityValidation.isSafeIntInRange(now, 0) || !Number.isSafeInteger(now + this.ttlSeconds)) throw new IdentityError('INVALID_CONFIG');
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
