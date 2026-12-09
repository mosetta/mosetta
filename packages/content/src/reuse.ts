import { SingleDiToken } from '@mosetta/di';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import type { IPrefabDoc } from './model';
import type { IContentTransport } from './transport';
import { ContentTransportError } from './transport';
import { metaRejection } from './policy';
import { metaPath, versionPath } from './paths';
import { CONTENT_COMMAND_PATH } from './hostMutations';

export interface IContentPublishedPrefab { readonly name: string; readonly rev: number; readonly doc?: IPrefabDoc }
export interface IContentReuseInput { readonly names?: readonly string[] }
export interface IContentReuseResult { readonly ok: true; readonly namespace: string | null; readonly prefabs: readonly IContentPublishedPrefab[] }
export interface IContentReusePort { publishedPrefabs(input: IContentReuseInput): Promise<IContentReuseResult> }
export const CONTENT_REUSE_TOKEN = new SingleDiToken<IContentReusePort>('@mosetta/content/reuse');

export function requireContentReuseInput(value: unknown): IContentReuseInput {
  const input = value as IContentReuseInput | null;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => key !== 'names')
    || input.names !== undefined && (!Array.isArray(input.names) || input.names.length > 100 || input.names.some((name) => typeof name !== 'string' || !/^[a-z][A-Za-z0-9]*$/.test(name)))) throw new ContentTransportError(400, 'Invalid published prefab selection');
  return input.names === undefined ? {} : { names: [...new Set(input.names)] };
}

/** Public reuse projects only live revisions. Private scopes, targets, draft names and metadata never cross this port. */
export async function publishedPrefabProjection(transport: IContentTransport, namespace: string | null, value: unknown): Promise<IContentReuseResult> {
  const input = requireContentReuseInput(value);
  const names = input.names ?? await transport.list('prefabs/');
  const prefabs: IContentPublishedPrefab[] = [];
  for (const name of names) {
    if (!/^[a-z][A-Za-z0-9]*$/.test(name)) continue;
    const meta = await transport.read(metaPath('prefabs', name)) as { live?: number | null; versions?: Record<string, string> } | null;
    if (!meta || metaRejection(null, meta) !== null || !Number.isSafeInteger(meta.live) || meta.live! < 1 || meta.versions?.[String(meta.live)] !== 'published') continue;
    const doc = input.names ? await transport.read(versionPath('prefabs', name, meta.live!)) : undefined;
    if (input.names && !doc) continue;
    prefabs.push({ name, rev: meta.live!, ...(doc ? { doc: doc as IPrefabDoc } : {}) });
  }
  const result: IContentReuseResult = { ok: true, namespace, prefabs };
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 16 * 1024 * 1024) throw new ContentTransportError(413, 'Published prefab selection is too large');
  return result;
}

export class HostContentReuse implements IContentReusePort {
  constructor(private readonly site: ISiteOfCall) {}

  async publishedPrefabs(input: IContentReuseInput): Promise<IContentReuseResult> {
    const response = await this.site.fetch(CONTENT_COMMAND_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'publishedPrefabs', input: requireContentReuseInput(input) }) });
    if (!response.ok) throw new ContentTransportError(response.status, 'Published prefab catalogue refused');
    const value = await response.json() as IContentReuseResult;
    if (value?.ok !== true || !Array.isArray(value.prefabs)) throw new ContentTransportError(503, 'Invalid published prefab catalogue');
    return value;
  }
}
