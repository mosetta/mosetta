import type { IHostSiteIconAuthority } from './hostSiteIcon';
import { IdentityError } from '@mosetta/identity';
import { CONTENT_COMMAND_PATH } from '@mosetta/content';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IRootSourceAdmission } from './sourcePolicyPort';

/** A private server binding. It is never part of an application env or public SITE metadata. */
export interface IHostContentReply { readonly status: number; readonly body: unknown }
export interface IContentAuthorityBinding extends IHostSiteIconAuthority {
  bindContent(target: IExecutionTarget): Promise<IRootSourceAdmission | null>;
  command(projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission): Promise<IHostContentReply>;
}
export interface IHostContentIdentity { forward(target: Request, send: (request: Request) => Promise<Response>): Promise<Response> }
export const CONTENT_BRIDGE_PATH = '/__mosetta__/private/content/';

/** Pure host bridge: only the selected credential and host-configured project reach Root. */
export function hostContentThrough(
  ...args: [projectId: string, origin: string, identity: IHostContentIdentity, binding: IContentAuthorityBinding | undefined, source?: IRootSourceAdmission]
): ((request: Request) => Promise<Response>) | null {
  const [projectId, origin, identity, binding, source] = args;
  if (!binding) return null;
  if (!projectId) throw new IdentityError('INVALID_CONFIG');
  return (request) => {
    if (new URL(request.url).pathname !== CONTENT_COMMAND_PATH) throw new IdentityError('INVALID_REQUEST');
    const target = new Request(new URL(CONTENT_BRIDGE_PATH + encodeURIComponent(projectId), origin), request);
    return identity.forward(target, async (forwarded) => {
      const authorization = /^Bearer (.+)$/.exec(forwarded.headers.get('authorization') ?? '');
      const reader = forwarded.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      if (reader) for (let next = await reader.read(); !next.done; next = await reader.read()) {
        size += next.value.byteLength;
        if (size > 16 * 1024 * 1024) {
          await reader.cancel(); return Response.json({ error: { code: 'TOO_LARGE' } }, { status: 413 });
        }
        chunks.push(next.value);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset); offset += chunk.byteLength;
      }
      const response = await binding.command(projectId, authorization?.[1] ?? null, new TextDecoder().decode(bytes), source);
      return Response.json(response.body, { status: response.status, headers: { 'cache-control': 'no-store' } });
    });
  };
}
