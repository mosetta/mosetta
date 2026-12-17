import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { IIdentityConsentTemplate, IProjectAuthorizationSnapshot } from '@mosetta/identity';
import { ProjectAllowances } from '@mosetta/identity/authorization';
import { ServerTiming, withServerTiming } from '@mosetta/server/serverTiming';
import { asFetch, INTERNAL_SECRET_HEADER, InternalSecretGuard, normalizeBaseUrl, normalizeInternalSecret } from '../internal/internalAuth';
import type { TInternalFetch } from '../internal/internalAuth';
import type { IProjectAuthorizationBinding } from './projectAuthorization';

export const PROJECT_AUTHORIZATION_PREFIX = '/internal/project-authorization';

const SNAPSHOT_PATH = `${PROJECT_AUTHORIZATION_PREFIX}/snapshot`;
const MUTATION_SNAPSHOT_PATH = `${PROJECT_AUTHORIZATION_PREFIX}/mutation-snapshot`;
const CONSENT_TEMPLATES_PATH = `${PROJECT_AUTHORIZATION_PREFIX}/consent-templates`;
const BROWSER_ORIGIN_PATH = `${PROJECT_AUTHORIZATION_PREFIX}/browser-origin`;

const json = (status: number, body: unknown): Response => Response.json(body, {
  status, headers: { 'cache-control': 'no-store' },
});

function errorResponse(error: unknown): Response {
  const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  return json(failure.status, { error: { code: failure.code, message: failure.message } });
}

/** Portable internal HTTP handler exposing project authorization reads behind a shared secret. */
export class ProjectAuthorizationHttp {
  private readonly guard: InternalSecretGuard;

  constructor(
    private readonly source: IProjectAuthorizationBinding,
    internalSecret: string | undefined,
  ) {
    this.guard = new InternalSecretGuard(internalSecret);
  }

  private requireId(value: unknown): string {
    if (!ProjectAllowances.isId(value)) throw new IdentityError('INVALID_REQUEST');
    return value;
  }

  private async dispatch(path: string, input: Record<string, unknown>): Promise<Response> {
    if (path === SNAPSHOT_PATH) {
      if (typeof input.fresh !== 'boolean') throw new IdentityError('INVALID_REQUEST');
      return json(200, await this.source.snapshot(this.requireId(input.personId), this.requireId(input.projectId), input.fresh));
    }
    if (path === MUTATION_SNAPSHOT_PATH) {
      if (!this.source.mutationSnapshot) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return json(200, await this.source.mutationSnapshot(this.requireId(input.personId), this.requireId(input.projectId)));
    }
    if (path === CONSENT_TEMPLATES_PATH) {
      if (input.resource !== undefined && typeof input.resource !== 'string') throw new IdentityError('INVALID_REQUEST');
      return json(200, { templates: await this.source.consentTemplates(this.requireId(input.personId), input.resource) });
    }
    if (typeof input.origin !== 'string' || (input.projectId !== undefined && typeof input.projectId !== 'string')) {
      throw new IdentityError('INVALID_REQUEST');
    }
    return json(200, { allowed: await this.source.browserOrigin(input.origin, input.projectId) });
  }

  async handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (![SNAPSHOT_PATH, MUTATION_SNAPSHOT_PATH, CONSENT_TEMPLATES_PATH, BROWSER_ORIGIN_PATH].includes(path)) return null;
    const denied = this.guard.check(request);
    if (denied) return denied;
    if (request.method !== 'POST') return json(405, { error: { code: 'INVALID_REQUEST', message: 'POST required' } });
    const timing = new ServerTiming();
    const op = path.slice(PROJECT_AUTHORIZATION_PREFIX.length + 1);
    const started = Date.now();
    try {
      const body = await IdentityBodies.json(request, 16_384);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new IdentityError('INVALID_REQUEST');
      const response = await this.dispatch(path, body as Record<string, unknown>);
      timing.add('authz', Date.now() - started, op);
      return withServerTiming(response, timing);
    } catch (error) {
      // safe: internal HTTP boundary translates errors into sanitized JSON failure responses
      timing.add('authz', Date.now() - started, op);
      return withServerTiming(errorResponse(error), timing);
    }
  }
}

export interface IProjectAuthorizationHttpClientConfig {
  readonly baseUrl: string;
  readonly secret: string;
  readonly fetch?: TInternalFetch;
}

/** Portable HTTP client for ProjectAuthorizationHttp over any fetch transport (CF Service Binding or HTTPS). */
export class ProjectAuthorizationHttpClient implements IProjectAuthorizationBinding {
  private readonly baseUrl: string;

  private readonly secret: string;

  private readonly send: (request: Request) => Promise<Response>;

  constructor(config: IProjectAuthorizationHttpClientConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.secret = normalizeInternalSecret(config.secret);
    this.send = asFetch(config.fetch ?? ((request) => fetch(request)));
  }

  private async post<T>(path: string, payload: Record<string, unknown>): Promise<T> {
    let response: Response;
    try {
      response = await this.send(new Request(this.baseUrl + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          [INTERNAL_SECRET_HEADER]: this.secret,
        },
        body: JSON.stringify(payload),
      }));
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    if (!response.ok) {
      const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
      throw typeof code === 'string' ? IdentityError.fromCode(code) : new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return body as T;
  }

  snapshot(personId: string, projectId: string, fresh: boolean): Promise<IProjectAuthorizationSnapshot> {
    return this.post<IProjectAuthorizationSnapshot>(SNAPSHOT_PATH, { personId, projectId, fresh });
  }

  mutationSnapshot(personId: string, projectId: string): Promise<IProjectAuthorizationSnapshot> {
    return this.post<IProjectAuthorizationSnapshot>(MUTATION_SNAPSHOT_PATH, { personId, projectId });
  }

  async consentTemplates(personId: string, resource?: string): Promise<readonly IIdentityConsentTemplate[]> {
    const result = await this.post<{ templates?: unknown }>(CONSENT_TEMPLATES_PATH, {
      personId, ...(resource === undefined ? {} : { resource }),
    });
    if (!Array.isArray(result?.templates)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return result.templates as readonly IIdentityConsentTemplate[];
  }

  async browserOrigin(origin: string, projectId?: string): Promise<boolean> {
    const result = await this.post<{ allowed?: unknown }>(BROWSER_ORIGIN_PATH, {
      origin, ...(projectId === undefined ? {} : { projectId }),
    });
    if (typeof result?.allowed !== 'boolean') throw new IdentityError('IDENTITY_UNAVAILABLE');
    return result.allowed;
  }
}
