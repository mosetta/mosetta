import { parsePreviewToken, previewDocPath } from '@mosetta/server/previewToken';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import type { IContentMutationTarget } from '@mosetta/content';
import type { IPreviewReadView } from '@mosetta/server/previewGrant';
import { devPreviewTarget } from './devContentCommands';
import { parseContentPath } from '@mosetta/content/policy';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { devManagedReadFor, devManagedListFor, devContentFailure, DevContentFailure } from './devContentCommands';
import type { IDevContentEnv, IDevContentPrincipal } from './devContentCommands';
import type { IHostContext, IManagedStoreReadPort } from '@mosetta/server/storeCapability';

/** Same persistent local actor, same server-issued principal, never an HTTP identity claim. */
export class DevStoreRead extends WorkerEntrypoint<IDevContentEnv, { readonly principal: IDevContentPrincipal; readonly expected?: { readonly key: string; readonly target: IContentMutationTarget } }> {
  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (request.method !== 'POST' || !['/get', '/list'].includes(path)) throw new DevContentFailure(400, 'INVALID_REQUEST');
      const text = await request.text();
      if (new TextEncoder().encode(text).length > 16_384) throw new DevContentFailure(413, 'TOO_LARGE');
      const input = JSON.parse(text) as { providerKey?: unknown; key?: unknown; etag?: unknown; prefix?: unknown };
      const fields = path === '/get' ? ['providerKey', 'key', 'etag'] : ['providerKey', 'prefix'];
      if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !fields.includes(key)) || input.providerKey !== 'host') throw new DevContentFailure(403, 'UNMANAGED_CONTENT');
      const expected = this.ctx.props.expected;
      if (expected && (path === '/get' ? input.key !== expected.key : typeof input.prefix !== 'string' || !expected.key.startsWith(input.prefix))) return new Response(null, { status: 404 });
      if (path === '/list') {
        if (typeof input.prefix !== 'string') throw new DevContentFailure(400, 'INVALID_REQUEST');
        if (expected) {
          const response = await devManagedReadFor(this.env, this.ctx.props.principal, expected.key, null, expected.target);
          const bytes = await response.arrayBuffer();
          return Response.json(response.ok ? [{ key: expected.key, size: bytes.byteLength, etag: response.headers.get('etag') ?? '', target: expected.target }] : []);
        }
        return Response.json(await devManagedListFor(this.env, this.ctx.props.principal, input.prefix));
      }
      if (typeof input.key !== 'string' || input.etag !== null && typeof input.etag !== 'string') throw new DevContentFailure(400, 'INVALID_REQUEST');
      const target = parseContentPath(input.key);
      if (!target || !['meta', 'draft', 'version'].includes(target.kind)) return new Response(null, { status: 404 });
      return await devManagedReadFor(this.env, this.ctx.props.principal, input.key, input.etag, expected?.target);
    } catch (error) {
      return devContentFailure(error);
    }
  }
}

export function devStoreReadsThrough(ctx: IHostContext | undefined, principal: IDevContentPrincipal | null): IManagedStoreReadPort | undefined {
  const entry = ctx?.exports?.DevStoreRead as ((options: { props: { readonly principal: IDevContentPrincipal } }) => IManagedStoreReadPort) | undefined;
  return principal && typeof entry === 'function' ? entry({ props: { principal } }) : undefined;
}


/** Event-only local preview bound to the same saved tuple and original local principal. */
export async function devPreviewReadsThrough(request: Request, env: IDevContentEnv, ctx: IHostContext | undefined, principal: IDevContentPrincipal | null): Promise<IPreviewReadView | undefined> {
  if (!principal) return undefined;
  const selected = new URL(request.url).searchParams.get('previewToken') ?? new URLSearchParams(request.headers.get(BLOCK_ORIGIN_HEADER) ?? '').get('preview');
  const parsed = selected ? parsePreviewToken(selected) : null; if (!parsed) return undefined;
  const target = await devPreviewTarget(env, principal, parsed.kind, parsed.page); if (!target) return undefined;
  const entry = ctx?.exports?.DevStoreRead as ((options: { props: { principal: IDevContentPrincipal; expected: { key: string; target: IContentMutationTarget } } }) => IManagedStoreReadPort) | undefined;
  if (typeof entry !== 'function') return undefined;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([principal.session, selected, target]))));
  return { reader: entry({ props: { principal, expected: { key: previewDocPath(parsed), target } } }), isolationKey: [...digest].map((one) => one.toString(16).padStart(2, '0')).join('') };
}
