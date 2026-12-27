import { IdentityError } from '@mosetta/identity';
import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { IRootSourceAdmission } from './sourcePolicyPort';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';

/** Private host-to-Root service binding. Never included in a palette env or SITE metadata. */
export interface IProjectMemoryAuthorityBinding {
  bindProjectMemory(target: IExecutionTarget): Promise<IRootSourceAdmission | null>;
  projectMemory(projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission): Promise<{ readonly status: number; readonly body: unknown }>;
}
export interface IProjectMemoryIdentityForward {
  forward(request: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}

/** The host selects the actual project and source privately; the original selected pass is unchanged. */
export function hostProjectMemoryThrough(
  ...args: [projectId: string, identity: IProjectMemoryIdentityForward, binding: IProjectMemoryAuthorityBinding | null | undefined, source?: IRootSourceAdmission]
): ((request: Request) => Promise<Response>) | null {
  const [projectId, identity, binding, source] = args;
  if (!binding) return null;
  if (!projectId) throw new IdentityError('INVALID_CONFIG');
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== PROJECT_MEMORY_PATH || url.search || url.hash || request.method !== 'POST') throw new IdentityError('INVALID_REQUEST');
    return identity.forward(request, async (forwarded) => {
      const bearer = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(forwarded.headers.get('authorization') ?? '');
      const reader = forwarded.body?.getReader(); const parts: Uint8Array[] = []; let length = 0;
      if (reader) for (let next = await reader.read(); !next.done; next = await reader.read()) {
        length += next.value.byteLength;
        if (length > 64 * 1024) {
          await reader.cancel();
          return Response.json({ error: { code: 'PAYLOAD_TOO_LARGE' } }, { status: 413, headers: { 'cache-control': 'no-store' } });
        }
        parts.push(next.value);
      }
      const bytes = new Uint8Array(length); let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset); offset += part.byteLength;
      }
      const result = await binding.projectMemory(projectId, bearer?.[1] ?? null, new TextDecoder().decode(bytes), source);
      return Response.json(result.body, { status: result.status, headers: { 'cache-control': 'no-store' } });
    });
  };
}
