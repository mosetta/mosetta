// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./cloudflareWorkers.d.ts" />
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { IContentMutationTarget } from '@mosetta/content';
import { parseContentPath } from '@mosetta/content/policy';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import type { IPreviewReadView } from '@mosetta/server/previewGrant';
import { parsePreviewToken, previewDocPath } from '@mosetta/server/previewToken';
import type { IHostContext, IManagedStoreReadPort } from '@mosetta/server/storeCapability';
import { devManagedListFor, devManagedReadFor, devPreviewTarget } from './devContentRoutes';
import { isManagedContentKind } from './devContentTransport';
import type { IDevContentEnv, IDevContentPrincipal } from './devContentTypes';
import { sha256Hex, utf8ByteLength } from './devShared';
import { devContentFailure, DevContentFailure } from './errors';

const MAX_STORE_READ_BODY_BYTES = 16_384;
const GET_FIELDS = ['providerKey', 'key', 'etag'];
const LIST_FIELDS = ['providerKey', 'prefix'];

interface IStoreReadInput {
  readonly providerKey?: unknown;
  readonly key?: unknown;
  readonly etag?: unknown;
  readonly prefix?: unknown;
}

export interface IDevStoreReadExpected {
  readonly key: string;
  readonly target: IContentMutationTarget;
}

export interface IDevStoreReadProps {
  readonly principal: IDevContentPrincipal;
  readonly expected?: IDevStoreReadExpected;
}

async function parseStoreReadInput(request: Request, path: string): Promise<IStoreReadInput> {
  if (request.method !== 'POST' || (path !== '/get' && path !== '/list')) {
    throw new DevContentFailure(400, 'INVALID_REQUEST');
  }
  const text = await request.text();
  if (utf8ByteLength(text) > MAX_STORE_READ_BODY_BYTES) {
    throw new DevContentFailure(413, 'TOO_LARGE');
  }
  const input = JSON.parse(text) as IStoreReadInput;
  const fields = path === '/get' ? GET_FIELDS : LIST_FIELDS;
  if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !fields.includes(key)) || input.providerKey !== 'host') {
    throw new DevContentFailure(403, 'UNMANAGED_CONTENT');
  }
  return input;
}

/** Same persistent local actor, same server-issued principal, never an HTTP identity claim. */
export class DevStoreRead extends WorkerEntrypoint<IDevContentEnv, IDevStoreReadProps> {
  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      const input = await parseStoreReadInput(request, path);
      return path === '/list' ? await this.handleList(input) : await this.handleGet(input);
    } catch (error) {
      // fallback: translate store read errors into uniform managed-local error response
      return devContentFailure(error);
    }
  }

  private async handleList(input: IStoreReadInput): Promise<Response> {
    const expected = this.ctx.props.expected;
    if (expected && (typeof input.prefix !== 'string' || !expected.key.startsWith(input.prefix))) {
      return new Response(null, { status: 404 });
    }
    if (typeof input.prefix !== 'string') throw new DevContentFailure(400, 'INVALID_REQUEST');
    if (expected) {
      const response = await devManagedReadFor(this.env, this.ctx.props.principal, expected.key, null, expected.target);
      const bytes = await response.arrayBuffer();
      const items = response.ok
        ? [{ key: expected.key, size: bytes.byteLength, etag: response.headers.get('etag') ?? '', target: expected.target }]
        : [];
      return Response.json(items);
    }
    return Response.json(await devManagedListFor(this.env, this.ctx.props.principal, input.prefix));
  }

  private async handleGet(input: IStoreReadInput): Promise<Response> {
    const expected = this.ctx.props.expected;
    if (expected && input.key !== expected.key) {
      return new Response(null, { status: 404 });
    }
    if (typeof input.key !== 'string' || (input.etag !== null && typeof input.etag !== 'string')) {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const target = parseContentPath(input.key);
    if (!target || !isManagedContentKind(target.kind)) return new Response(null, { status: 404 });
    return devManagedReadFor(this.env, this.ctx.props.principal, input.key, input.etag, expected?.target);
  }
}

export function devStoreReadsThrough(
  ctx: IHostContext | undefined,
  principal: IDevContentPrincipal | null,
): IManagedStoreReadPort | undefined {
  const entry = ctx?.exports?.DevStoreRead as ((options: { props: { readonly principal: IDevContentPrincipal } }) => IManagedStoreReadPort) | undefined;
  return principal && typeof entry === 'function' ? entry({ props: { principal } }) : undefined;
}

/** Event-only local preview bound to the same saved tuple and original local principal. */
export async function devPreviewReadsThrough(
  ...[request, env, ctx, principal]: [request: Request, env: IDevContentEnv, ctx: IHostContext | undefined, principal: IDevContentPrincipal | null]
): Promise<IPreviewReadView | undefined> {
  if (!principal) return undefined;
  const selected = new URL(request.url).searchParams.get('previewToken')
    ?? new URLSearchParams(request.headers.get(BLOCK_ORIGIN_HEADER) ?? '').get('preview');
  const parsed = selected ? parsePreviewToken(selected) : null;
  if (!parsed) return undefined;
  const target = await devPreviewTarget(env, principal, parsed.kind, parsed.page);
  if (!target) return undefined;
  const entry = ctx?.exports?.DevStoreRead as ((options: { props: IDevStoreReadProps }) => IManagedStoreReadPort) | undefined;
  if (typeof entry !== 'function') return undefined;
  const isolationKey = await sha256Hex(JSON.stringify([principal.session, selected, target]));
  return {
    reader: entry({ props: { principal, expected: { key: previewDocPath(parsed), target } } }),
    isolationKey,
  };
}
