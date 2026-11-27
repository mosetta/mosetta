import { AccessPassVerifier } from '../access/accessPass';
import { CurrentIdentity } from '../authorization/currentIdentity';
import { IdentityError } from '../errors/identityError';
import { IdentityOAuthClients } from '../oauth/clients';
import { IdentityAuthorizationCodes } from './authorizationCodes';
import { IdentityAuthorizationRequests } from './authorizationRequests';
import { AccessPolicy, ProjectAllowances } from '../authorization/policy';
import type { IProjectAllowance } from '../authorization/policy';
import { GrantCeilings } from '../grants/ceilings';
import { IdentityRedirects } from '../oauth/redirectUris';
import type { IAccessProof } from '../access/model';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader } from '../authorization/currentModel';
import type { IIdentityAuthorizationRequest, IIdentityConsentTemplate } from './authorizationModel';

export interface IIdentityConsentSource {
  templates(personId: string, resource?: string): Promise<readonly IIdentityConsentTemplate[]>;
  browser(origin: string, projectId?: string): Promise<boolean>;
}

export interface IProgramAuthorizationInput {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly state: string;
  readonly resource?: string;
}

export interface IProgramApproveOptions {
  readonly staticPass?: boolean;
  readonly programTtlSeconds?: number;
}
export class IdentityAuthorizationService {
  constructor(
    private readonly verifier: AccessPassVerifier,
    private readonly identity: CurrentIdentity,
    private readonly requests: IdentityAuthorizationRequests,
    private readonly clients: IdentityOAuthClients,
    private readonly codes: IdentityAuthorizationCodes,
    private readonly current: ICurrentProjectAccessReader,
    private readonly source: IIdentityConsentSource,
  ) {}

  private async proof(token: string): Promise<IAccessProof> {
    const proof = await this.verifier.verify(token);
    if (proof.kind !== 'session') throw new IdentityError('INVALID_PASS');
    await this.identity.read(proof);
    return proof;
  }

  async programRequest(input: IProgramAuthorizationInput) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['clientId', 'redirectUri', 'challenge', 'state', 'resource'].includes(key))) throw new IdentityError('INVALID_REQUEST');
    const client = await this.clients.read(input.clientId);
    if (!client || !client.grantTypes.includes('authorization_code') || !client.redirectUris.includes(input.redirectUri)) throw new IdentityError('INVALID_REQUEST');
    return this.requests.create({ ...input, mode: 'program', label: client.name });
  }

  async browserRequest(input: { readonly origin: string; readonly projectId?: string; readonly challenge: string; readonly state: string }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['origin', 'projectId', 'challenge', 'state'].includes(key))
      || !IdentityRedirects.valid(input.origin)) throw new IdentityError('INVALID_REQUEST');
    const origin = new URL(input.origin).origin;
    if (input.origin !== origin || !IdentityRedirects.valid(origin)) throw new IdentityError('INVALID_REQUEST');
    if (!await this.source.browser(origin, input.projectId)) throw new IdentityError('INVALID_REQUEST');
    return this.requests.create({ mode: 'browser', clientId: 'browser:' + origin, redirectUri: origin + '/__mosetta__/identity/callback',
      challenge: input.challenge, state: input.state, label: 'Mosetta',
      ...(input.projectId === undefined ? {} : { browserProjectId: input.projectId }) });
  }

  async view(nonce: string, token: string): Promise<IIdentityAuthorizationRequest> {
    const proof = await this.proof(token);
    const request = await this.requests.read(nonce);
    if (request.view) {
      if (request.view.personId !== proof.personId || request.view.sessionId !== proof.sessionId) throw new IdentityError('INVALID_PASS');
      return request;
    }
    const templates = request.mode === 'browser' ? [] : await this.source.templates(proof.personId, request.resource);
    return this.requests.bind(nonce, proof, { personId: proof.personId, sessionId: proof.sessionId, templates });
  }

  /** Reads an already displayed proposal without binding or replacing it on a confirmation POST. */
  async confirmation(nonce: string, token: string): Promise<IIdentityAuthorizationRequest> {
    const proof = await this.proof(token);
    const request = await this.requests.read(nonce);
    if (request.view?.personId !== proof.personId || request.view.sessionId !== proof.sessionId) throw new IdentityError('INVALID_PASS');
    return request;
  }

  /** Reads fresh consent templates for an authenticated interactive session (used by /account/program/edit). */
  async templates(token: string, resource?: string): Promise<readonly IIdentityConsentTemplate[]> {
    const proof = await this.proof(token);
    return this.source.templates(proof.personId, resource);
  }

  /** Verifies that an interactive actor currently holds every requested allowance across all projects. */
  async verifyCeiling(token: string, allowances: readonly IProjectAllowance[]): Promise<readonly IProjectAllowance[]> {
    const proof = await this.proof(token);
    const may = GrantCeilings.parse(ProjectAllowances.unique(allowances));
    if (!may?.length) throw new IdentityError('INVALID_REQUEST');
    await this.verifyProjectCoverage(proof, may);
    return may;
  }

  private async verifyProjectCoverage(proof: IAccessProof, may: readonly IProjectAllowance[]): Promise<void> {
    let ordinal = 0;
    for (const projectId of new Set(may.map((one) => one.projectId))) {
      ordinal += 1;
      const started = Date.now();
      let current: ICurrentProjectAccess;
      try {
        current = await this.current.read(proof, projectId, { fresh: true });
      } catch (error) {
        console.warn('Consent current access rejected', { ordinal, elapsedMs: Math.max(0, Date.now() - started),
          code: error instanceof IdentityError ? error.code : 'IDENTITY_UNAVAILABLE' });
        throw error;
      }
      if (!new AccessPolicy(projectId, current.scopeIds).covers(current, may.filter((one) => one.projectId === projectId))) throw new IdentityError('FORBIDDEN');
    }
  }

  private async ceiling(request: IIdentityAuthorizationRequest, proof: IAccessProof, selected: readonly string[], operations: readonly { readonly template: number; readonly index: number }[]) {
    if (!Array.isArray(selected) || selected.length > 256 || !selected.every((one) => typeof one === 'string')
      || new Set(selected).size !== selected.length) throw new IdentityError('INVALID_REQUEST');
    if (!Array.isArray(operations) || selected.length + operations.length > 256 || operations.some((one: { readonly template: number; readonly index: number }) => !one
      || !Number.isSafeInteger(one.template) || one.template < 0 || !Number.isSafeInteger(one.index) || one.index < 0)
      || new Set(operations.map((one: { readonly template: number; readonly index: number }) => one.template + ':' + one.index)).size !== operations.length) throw new IdentityError('INVALID_REQUEST');
    if (request.mode === 'browser') {
      if (!await this.source.browser(new URL(request.redirectUri).origin, request.browserProjectId)) throw new IdentityError('FORBIDDEN');
      if (selected.length || operations.length) throw new IdentityError('INVALID_REQUEST');
      return null;
    }
    const templates = request.view?.templates ?? [];
    const chosen = selected.map((id) => templates.find((one) => one.id === id));
    const atomic = operations.map((one: { readonly template: number; readonly index: number }) => templates[one.template]?.may[one.index]);
    if (!chosen.length && !atomic.length || chosen.some((one) => !one) || atomic.some((one) => !one)) throw new IdentityError('INVALID_REQUEST');
    const may = GrantCeilings.parse(ProjectAllowances.unique([...chosen.flatMap((one) => one!.may), ...atomic]));
    if (!may?.length) throw new IdentityError('INVALID_REQUEST');
    await this.verifyProjectCoverage(proof, may);
    return may;
  }

  async approve(
    nonce: string,
    token: string,
    selected: readonly string[],
    operations: readonly { readonly template: number; readonly index: number }[] = [],
    options?: IProgramApproveOptions,
  ): Promise<string> {
    const started = Date.now();
    let phase = 'proof';
    try {
      const proof = await this.proof(token);
      phase = 'request';
      const request = await this.requests.read(nonce);
      if (request.view?.personId !== proof.personId || request.view.sessionId !== proof.sessionId) throw new IdentityError('INVALID_PASS');
      if (options && (request.mode !== 'program' || typeof options !== 'object' || Array.isArray(options))) throw new IdentityError('INVALID_REQUEST');
      phase = 'ceiling';
      const ceiling = await this.ceiling(request, proof, selected, operations);
      phase = 'take';
      const taken = await this.requests.take(nonce, proof);
      phase = 'issue';
      const issued = await this.codes.issue({ mode: taken.mode, clientId: taken.clientId, redirectUri: taken.redirectUri,
        challenge: taken.challenge, personId: proof.personId, sessionId: proof.sessionId, label: taken.label, ceiling,
        ...(options?.staticPass ? { staticPass: true } : {}),
        ...(options?.programTtlSeconds !== undefined ? { programTtlSeconds: options.programTtlSeconds } : {}) });
      const callback = new URL(taken.redirectUri);
      callback.searchParams.set('code', issued.code);
      callback.searchParams.set('state', taken.state);
      return callback.href;
    } catch (error) {
      console.warn('Consent approval rejected', { phase, elapsedMs: Math.max(0, Date.now() - started),
        code: error instanceof IdentityError ? error.code : 'IDENTITY_UNAVAILABLE' });
      throw error;
    }
  }

  async deny(nonce: string, token: string): Promise<string> {
    const proof = await this.proof(token);
    const request = await this.requests.take(nonce, proof);
    const callback = new URL(request.redirectUri);
    callback.searchParams.set('error', 'access_denied');
    callback.searchParams.set('state', request.state);
    return callback.href;
  }
}
