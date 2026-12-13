import { ServerActionToken } from '@mosetta/server-action/core';

export const MANAGE_DOMAINS_PERMISSION = '@mosetta/editor.domains.manage';

export interface IProjectDomain {
  readonly id: string;
  readonly domain: string;
  readonly status: 'pending' | 'verified';
  readonly verificationToken: string;
}

export interface IDomainsSnapshot {
  readonly domains: readonly IProjectDomain[];
  readonly cnameTarget: string;
  readonly canManage: boolean;
}

export interface IDomainVerification extends IDomainsSnapshot {
  readonly verified: boolean;
  readonly reason?: string;
}

export interface IDomainId { readonly id: string }
export interface IDomainName { readonly domain: string }

const CONTENT_MODULE = 'content';

export const listProjectDomainsToken = new ServerActionToken<{}, IDomainsSnapshot>({ actionName: 'listProjectDomains', serverModuleName: CONTENT_MODULE });
export const addProjectDomainToken = new ServerActionToken<IDomainName, IDomainsSnapshot>({ actionName: 'addProjectDomain', serverModuleName: CONTENT_MODULE });
export const verifyProjectDomainToken = new ServerActionToken<IDomainId, IDomainVerification>({ actionName: 'verifyProjectDomain', serverModuleName: CONTENT_MODULE });
export const removeProjectDomainToken = new ServerActionToken<IDomainId, IDomainsSnapshot>({ actionName: 'removeProjectDomain', serverModuleName: CONTENT_MODULE });
