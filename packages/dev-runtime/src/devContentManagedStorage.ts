// Managed-local content reading and listing helpers used by `DevContentProject`.
import type { IContentMutationTarget } from '@mosetta/content';
import { parseContentPath } from '@mosetta/content/policy';
import type { DevContentCommands } from './devContentCommands';
import type { IDevContentEnv } from './devContentProject';
import { DevDiskTransport } from './devContentTransport';
import type { DevIconObjects } from './devIconObjects';
import type { DevProjectMemory } from './devMemory';
import { isIconStorageKey, sha256Hex } from './devUtils';
import { detectVirtualWorkbench, VIRTUAL_WORKBENCH_TARGET } from './devVirtualWorkbench';
import { DevContentFailure } from './errors';

export interface IManagedReadResult {
  readonly status: number;
  readonly body: string | null;
  readonly etag?: string;
  readonly target?: IContentMutationTarget;
}

export interface IManagedListEntry {
  readonly Key: string;
  readonly Size: number;
  readonly ETag: string;
  readonly Target: IContentMutationTarget;
}

export interface IManagedStorageContext {
  readonly env: IDevContentEnv;
  readonly commands: DevContentCommands;
  readonly iconObjects: DevIconObjects;
  readonly memory: DevProjectMemory;
  readonly check: () => void;
}

async function readVirtualWorkbenchManaged(
  env: IDevContentEnv,
  parsed: NonNullable<ReturnType<typeof parseContentPath>>,
  options: { readonly etag: string | null; readonly expected?: IContentMutationTarget },
): Promise<IManagedReadResult> {
  if (!('name' in parsed) || parsed.collection !== 'pages' || parsed.name !== 'workbench') {
    return { status: 404, body: null };
  }
  const vw = await detectVirtualWorkbench(env);
  if (!vw || (options.expected && JSON.stringify(VIRTUAL_WORKBENCH_TARGET) !== JSON.stringify(options.expected))) {
    return { status: 404, body: null };
  }
  const body = parsed.kind === 'meta' ? vw.metaJson : parsed.kind === 'version' && parsed.rev === 1 ? vw.docJson : null;
  if (body === null) return { status: 404, body: null };
  const actual = `"${await sha256Hex(body)}"`;
  return {
    status: options.etag === actual ? 304 : 200,
    body: options.etag === actual ? null : body,
    etag: actual,
    target: VIRTUAL_WORKBENCH_TARGET,
  };
}

export async function readManagedObject(
  ctx: IManagedStorageContext,
  options: { readonly key: string; readonly etag: string | null; readonly expected?: IContentMutationTarget },
): Promise<IManagedReadResult> {
  const { key, etag, expected } = options;
  if (isIconStorageKey(key)) {
    ctx.commands.assertQuiescent();
    ctx.memory.assertQuiescent();
    const body = await new DevDiskTransport({ env: { ...ctx.env, iconObjects: ctx.iconObjects }, check: ctx.check }).bytes(key);
    if (body === null) return { status: 404, body: null };
    const actual = `"${await sha256Hex(body)}"`;
    return { status: etag === actual ? 304 : 200, body: etag === actual ? null : body, etag: actual };
  }
  const parsed = parseContentPath(key);
  if (!parsed || !('name' in parsed) || !['meta', 'draft', 'version'].includes(parsed.kind)) {
    throw new DevContentFailure(403, 'UNMANAGED_CONTENT');
  }
  const target = await ctx.commands.target(parsed.collection, parsed.name);
  if (!target) return readVirtualWorkbenchManaged(ctx.env, parsed, { etag, expected });
  if (expected && JSON.stringify(target) !== JSON.stringify(expected)) return { status: 404, body: null };
  const body = await new DevDiskTransport({ env: ctx.env, check: ctx.check }).bytes(key);
  if (body === null) return { status: 404, body: null };
  const actual = `"${await sha256Hex(body)}"`;
  return { status: etag === actual ? 304 : 200, body: etag === actual ? null : body, etag: actual, target };
}

export async function listManagedObjects(ctx: IManagedStorageContext, prefix: string): Promise<IManagedListEntry[]> {
  const result: IManagedListEntry[] = [];
  const disk = new DevDiskTransport({ env: ctx.env, check: ctx.check });
  for (const key of await disk.keys(prefix)) {
    const parsed = parseContentPath(key);
    if (!parsed || !('name' in parsed) || !['meta', 'draft', 'version'].includes(parsed.kind)) continue;
    const target = await ctx.commands.target(parsed.collection, parsed.name);
    if (!target) continue;
    const bytes = await disk.bytes(key);
    if (bytes === null) continue;
    result.push({
      Key: key,
      Size: new TextEncoder().encode(bytes).length,
      ETag: `"${await sha256Hex(bytes)}"`,
      Target: target,
    });
  }
  return result;
}
