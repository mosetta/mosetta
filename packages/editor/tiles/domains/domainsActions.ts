import type { ZodType } from 'zod';
import { ProjectAccess, ProjectAllowances } from '@mosetta/server-action/access';
import { CallerFetchError } from '@mosetta/server-action/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { DiInject, DiServerAction, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { addProjectDomainToken, listProjectDomainsToken, MANAGE_DOMAINS_PERMISSION, removeProjectDomainToken, verifyProjectDomainToken } from './domainsCommon';
import type { IDomainId, IDomainName, IDomainVerification, IDomainsSnapshot } from './domainsCommon';

const DOMAINS_PATH = '/__mosetta__/domains';
const idSchema = ({ builder }: ICreateSchema) => builder.object({ id: builder.string().trim().min(1).max(128) }).strict();

function projectMembership(access: IServerActionAccess<unknown>, needsManagement: boolean): boolean {
  const target = ProjectAccess.read(access.request);
  return target !== null && ProjectAllowances.of(access.caller).some((entry) => entry.projectId === target.projectId
    && (!needsManagement || (entry.scopeId === '*' && (entry.permission === '*' || entry.permission === MANAGE_DOMAINS_PERMISSION))));
}

interface IDomainsReply extends Partial<IDomainVerification> {
  readonly owner?: boolean;
  readonly error?: { readonly code?: string; readonly message?: string };
}

function domainsFailure(status = 502, error?: IDomainsReply['error']): CallerFetchError {
  return new CallerFetchError(status, error?.code ?? 'DOMAINS_UNAVAILABLE', error?.message ?? 'Custom domains could not be reached.');
}

function domainsSnapshot<T extends IDomainsSnapshot>(reply: IDomainsReply | null, method: string): T {
  const canManage = reply?.canManage ?? reply?.owner;
  if (!Array.isArray(reply?.domains) || typeof reply.cnameTarget !== 'string' || typeof canManage !== 'boolean'
    || (method === 'PUT' && typeof reply.verified !== 'boolean')) throw domainsFailure();
  return { ...reply, canManage } as T;
}

abstract class DomainsAction<TInput, TOutput extends IDomainsSnapshot> extends ServerAction<TInput, TOutput> {
  constructor(private readonly site: ISiteOfCall) {
    super();
  }

  authorize(access: IServerActionAccess<TInput>): boolean {
    return projectMembership(access, true);
  }

  protected async send(method: 'GET' | 'POST' | 'PUT' | 'DELETE', body?: IDomainId | IDomainName): Promise<TOutput> {
    let response: Response;
    try {
      response = await this.site.fetch(DOMAINS_PATH, {
        method,
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw error instanceof CallerFetchError ? error : domainsFailure(503);
    }
    let reply: IDomainsReply | null;
    try {
      reply = await response.json() as IDomainsReply | null;
    } catch {
      throw domainsFailure(response.ok ? 502 : response.status);
    }
    if (!response.ok) throw domainsFailure(response.status, reply?.error);
    return domainsSnapshot<TOutput>(reply, method);
  }
}

/** @action-case editor.domains.list [auth,validation,happy,error,e2e] — List custom domains for a member of this project */
@DiServerAction(listProjectDomainsToken, { description: 'List custom domains of the current project', readOnly: true, capabilities: ['host.outbound'] })
export class ListProjectDomainsAction extends DomainsAction<{}, IDomainsSnapshot> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  override authorize(access: IServerActionAccess<{}>): boolean {
    return projectMembership(access, false);
  }

  createSchema({ builder }: ICreateSchema): ZodType<{}> {
    return builder.object({}).strict();
  }

  action(): Promise<IDomainsSnapshot> {
    return this.send('GET');
  }
}

/** @action-case editor.domains.add [auth,validation,happy,error,e2e] — A permitted project member adds a hostname */
@DiServerAction(addProjectDomainToken, { description: 'Add a custom domain to the current project', capabilities: ['host.outbound'] })
export class AddProjectDomainAction extends DomainsAction<IDomainName, IDomainsSnapshot> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema({ builder }: ICreateSchema): ZodType<IDomainName> {
    return builder.object({ domain: builder.string().trim().min(1).max(254) }).strict();
  }

  action({ input }: IServerActionPayload<IDomainName>): Promise<IDomainsSnapshot> {
    return this.send('POST', input);
  }
}

/** @action-case editor.domains.verify [auth,validation,happy,error,e2e] — A permitted project member verifies DNS ownership */
@DiServerAction(verifyProjectDomainToken, { description: 'Check the DNS ownership record for a custom domain', capabilities: ['host.outbound'] })
export class VerifyProjectDomainAction extends DomainsAction<IDomainId, IDomainVerification> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema(builder: ICreateSchema): ZodType<IDomainId> {
    return idSchema(builder);
  }

  action({ input }: IServerActionPayload<IDomainId>): Promise<IDomainVerification> {
    return this.send('PUT', input);
  }
}

/** @action-case editor.domains.remove [auth,validation,happy,error,e2e] — A permitted project member disconnects a hostname */
@DiServerAction(removeProjectDomainToken, { description: 'Disconnect a custom domain from the current project', capabilities: ['host.outbound'] })
export class RemoveProjectDomainAction extends DomainsAction<IDomainId, IDomainsSnapshot> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema(builder: ICreateSchema): ZodType<IDomainId> {
    return idSchema(builder);
  }

  action({ input }: IServerActionPayload<IDomainId>): Promise<IDomainsSnapshot> {
    return this.send('DELETE', input);
  }
}
