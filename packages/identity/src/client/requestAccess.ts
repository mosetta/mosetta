import { IdentityError } from '../errors/identityError';
import { IdentityClient } from './identityClient';
import { IdentityCallerProfiles } from './callerProfiles';
import type { IResolvedAccess, IIdentityPersonAccess } from './identityClient';
import type { IIdentityPerson } from '../server/identityService';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest, IIdentityDelegationTransport } from '../grants/delegation';

export interface IIdentityBrowserAccess {
  /** Private host lookup. This credential must never become an application response. */
  access(request: Request): Promise<string | null>;
}

export interface IIdentityRequestCaller extends IResolvedAccess {
  readonly person: IIdentityPerson;
}

/** Trusted event factory input. Never expose this callback or credential to application code. */
export interface IIdentityInvocation {
  readonly credential: string;
  readonly proof: IIdentityRequestCaller['proof'];
  readonly person: IIdentityPerson;
}

/** A native Fetcher is the only allowed result of binding the selected credential. */
export interface IIdentityPrivatePort {
  fetch(request: Request): Promise<Response>;
}

export type TIdentityInvocationFactory<T extends IIdentityPrivatePort> = (input: IIdentityInvocation) => T | null | Promise<T | null>;

/** One credential selection for every protected host path, preserving kind and the effective ceiling. */
export class IdentityRequestAccess {
  // This consumer belongs to one host event. Never retain it in a shared configuration cache.
  private readonly credentials = new WeakMap<Request, Promise<string | null>>();

  private readonly client: IdentityClient;

  private readonly browser?: IIdentityBrowserAccess;

  private readonly delegation?: IIdentityDelegationTransport;

  private readonly profiles: IdentityCallerProfiles;

  constructor(
    ...args: [
      client: IdentityClient,
      browser?: IIdentityBrowserAccess,
      delegation?: IIdentityDelegationTransport,
      profiles?: IdentityCallerProfiles,
    ]
  ) {
    const [client, browser, delegation, profiles = new IdentityCallerProfiles()] = args;
    this.client = client;
    this.browser = browser;
    this.delegation = delegation;
    this.profiles = profiles;
  }

  private credential(request: Request): Promise<string | null> {
    let selected = this.credentials.get(request);
    if (!selected) {
      selected = this.readCredential(request);
      this.credentials.set(request, selected);
    }
    return selected;
  }

  private async readCredential(request: Request): Promise<string | null> {
    const authorization = request.headers.get('authorization');
    if (authorization !== null) {
      const match = /^Bearer[ \t]+([A-Za-z0-9_.-]+)$/i.exec(authorization);
      if (!match || match[1].length > 16_384) throw new IdentityError('INVALID_PASS');
      // An explicit program credential never falls back to a more privileged browser identity.
      return match[1];
    }
    return this.browser ? this.browser.access(request) : null;
  }

  async resolve(request: Request, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<IResolvedAccess | null> {
    const token = await this.credential(request);
    return token === null ? null : this.client.resolve(token, projectId, options);
  }

  async caller(request: Request, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<IIdentityRequestCaller | null> {
    const token = await this.credential(request);
    if (token === null) return null;
    const resolved = await this.client.resolve(token, projectId, options);
    const person = await this.profiles.read(resolved, () => this.client.cachedProfile(token, options), options);
    if (person.id !== resolved.proof.personId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { ...resolved, person };
  }

  /** Identity metadata retains the credential kind even when no project membership is needed. */
  async identity(request: Request): Promise<IIdentityPersonAccess | null> {
    const token = await this.credential(request);
    return token === null ? null : this.client.identity(token);
  }

  /** Bounded display/status data for non-interactive WHO admission, preserving actual proof kind. */
  async cachedIdentity(request: Request, options: { readonly fresh?: boolean } = {}): Promise<IIdentityPersonAccess | null> {
    const token = await this.credential(request);
    return token === null ? null : this.client.cachedIdentity(token, options);
  }

  /** Personal interactive history is independent of project permissions, but never opens to a program. */
  async interactive(request: Request): Promise<IIdentityPersonAccess | null> {
    const identity = await this.identity(request);
    if (identity && identity.proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    return identity;
  }

  /** Server-only native binding. A Root factory with its own fresh family check may reuse the bounded display profile. */
  async bindInvocation<T extends IIdentityPrivatePort>(request: Request, create: TIdentityInvocationFactory<T>,
    options: { readonly freshProfile?: boolean } = {}): Promise<T | null> {
    const token = await this.credential(request);
    if (token === null) return null;
    const access = await this.client.cachedIdentity(token, { fresh: options.freshProfile !== false });
    return create({ credential: token, proof: access.proof, person: access.person });
  }

  /** Trusted destination-bound host transport only. The selected pass never becomes a return value. */
  async forward(request: Request, target: Request, send: (request: Request) => Promise<Response>): Promise<Response> {
    const token = await this.credential(request);
    const headers = new Headers(target.headers);
    headers.delete('authorization');
    headers.delete('cookie');
    if (token !== null) headers.set('authorization', `Bearer ${token}`);
    return send(new Request(target, { headers, redirect: 'manual' }));
  }

  /** Trusted host only: the caller and its parent ceiling come from the actual selected credential. */
  async delegate(request: Request, selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess> {
    if (!this.delegation) throw new IdentityError('INVALID_CONFIG');
    const token = await this.credential(request);
    if (token === null) throw new IdentityError('INVALID_PASS');
    return this.delegation.delegate(token, selection);
  }
}
