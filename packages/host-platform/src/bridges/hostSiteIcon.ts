import { IdentityError, IdentityBodies } from '@mosetta/identity';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import type { IRootSourceAdmission } from './sourcePolicyPort';
import type { IHostContentIdentity, IHostContentReply } from './hostContent';

export interface IHostSiteIconAuthority {
  siteIcon?(projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission): Promise<IHostContentReply>;
}
/** Pure server bridge. Only native server wiring can attach the source admission. */
export function hostSiteIconThrough(
  ...args: [projectId: string, origin: string, identity: IHostContentIdentity, binding: IHostSiteIconAuthority | undefined, source?: IRootSourceAdmission]
): ((request: Request) => Promise<Response>) | null {
  const [projectId, origin, identity, binding, source] = args;
  if (!binding?.siteIcon) return null;
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== SITE_ICON_COMMAND_PATH || url.search || url.hash || request.method !== 'POST') throw new IdentityError('INVALID_REQUEST');
    if (!request.headers.has('authorization') && request.headers.get('origin') !== origin) throw new IdentityError('FORBIDDEN');
    const input = await IdentityBodies.json(request, 450000);
    const target = new Request(origin + '/__mosetta__/private/site-icon/' + encodeURIComponent(projectId), { method: 'POST' });
    return identity.forward(target, async (forwarded) => {
      const pass = /^Bearer (.+)$/.exec(forwarded.headers.get('authorization') ?? '');
      const answer = await binding.siteIcon!(projectId, pass?.[1] ?? null, JSON.stringify(input), source);
      return Response.json(answer.body, { status: answer.status, headers: { 'cache-control': 'no-store' } });
    });
  };
}
