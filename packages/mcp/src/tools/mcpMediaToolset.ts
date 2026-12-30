import { PROJECT_INFO_PATH } from '@mosetta/content/host';
import { MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_UPLOAD_PATH } from '@mosetta/content/media';
import { Errors } from '@mosetta/core';
import { SiteAddressValidator } from '@mosetta/web-scout';
import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import { McpMediaReadToolset } from './mcpMediaReadToolset';
import type { McpSiteCaller } from './mcpSiteCaller';
import { MCP_TOOL_SCHEMAS, McpToolArgs } from './mcpToolSchemas';
import type { TToolArgs } from './mcpToolSchemas';

/** Maximum image size fetched by the platform directly; larger media use `media_upload_url`. */
const FETCHED_MEDIA_MAX = 20 * 1024 * 1024;
const { SCOPE, SITE } = MCP_TOOL_SCHEMAS;

export interface ISavedMediaResult {
  readonly reference: string;
  readonly resourceId: string;
  readonly incarnation: string;
}

export interface IKeepMediaOptions {
  readonly site: string;
  readonly scopeId: string;
  readonly name: string;
  readonly type: string;
  readonly bytes: ArrayBuffer;
}

function grantsContentEdit(may: readonly unknown[], scopeId: string): boolean {
  return may.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const { permission, scopeId: grantedScope } = entry as { permission?: unknown; scopeId?: unknown };
    const permOk = permission === '*' || permission === 'content.edit';
    const scopeOk = grantedScope === '*' || grantedScope === scopeId;
    return permOk && scopeOk;
  });
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * MCP toolset for staging, completing, publishing, and importing site media assets.
 * Also provides bounded streaming download and media-store persistence helpers reused by scout tools.
 */
export class McpMediaToolset {
  constructor(private readonly site: McpSiteCaller) {}

  /** Reads a fetched response body up to `max` bytes so unbounded streams cannot exhaust memory. */
  static async bytesUpTo(
    res: Response,
    max: number,
    refusal = 'the file is more than 20 MB; use media_upload_url',
  ): Promise<ArrayBuffer> {
    const reader = res.body?.getReader();
    if (!reader) return new ArrayBuffer(0);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new McpToolError(refusal);
      }
      chunks.push(value);
    }
    const buffer = new ArrayBuffer(size);
    const bytes = new Uint8Array(buffer);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return buffer;
  }

  tools(): IMcpTool[] {
    const readTools = new McpMediaReadToolset(this.site, McpMediaToolset.bytesUpTo).tools();
    return [
      ...readTools,
      this.mediaUploadUrlTool(),
      this.completeMediaTool(),
      this.publishMediaTool(),
      this.uploadMediaFromUrlTool(),
    ];
  }

  /** Verifies site membership and `content.edit` permission in `scopeId` before external I/O. */
  async assertCanEdit(site: string, scopeId: string): Promise<void> {
    const info = await this.site.call({ site, path: PROJECT_INFO_PATH });
    if (info.editor !== true) {
      throw new McpToolError(`${this.site.caller.login} does not edit ${site}`);
    }
    if (info.may !== undefined) {
      if (!Array.isArray(info.may) || !grantsContentEdit(info.may, scopeId)) {
        throw new McpToolError(`${this.site.caller.login} cannot edit content in scope ${scopeId} on ${site}`);
      }
    }
  }

  /** Uploads bytes into private staging and finalizes them into a managed private media reference. */
  async keepMedia(options: IKeepMediaOptions): Promise<ISavedMediaResult> {
    const sha256 = await sha256Hex(options.bytes);
    const place = await this.site.call({
      site: options.site,
      path: MEDIA_UPLOAD_PATH,
      body: {
        scopeId: options.scopeId,
        name: options.name,
        type: options.type,
        size: options.bytes.byteLength,
        sha256,
      },
    }) as { upload: { method: string; url: string; headers: Record<string, string> }; ticket: string };
    const put = await fetch(place.upload.url, {
      method: place.upload.method,
      headers: place.upload.headers,
      body: options.bytes,
    });
    if (!put.ok) throw new McpToolError(`the media store refused the file: ${put.status}`);
    await put.body?.cancel();
    const completed = await this.site.call({
      site: options.site,
      path: MEDIA_COMPLETE_PATH,
      body: { ticket: place.ticket },
    });
    return completed as unknown as ISavedMediaResult;
  }

  private mediaUploadUrlTool(): IMcpTool {
    return {
      name: 'media_upload_url',
      title: 'A place for a file',
      description: 'A short-lived PUT to private staging for one image or video (png, jpeg, gif, webp, avif up to 20 MB; mp4, webm up to 100 MB; no SVG). PUT the bytes with exactly the headers given, before expiresAtMs. This only fills private staging; call complete_media after PUT to save a private reference; publish_media is a separate permission-checked operation.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        scopeId: SCOPE,
        name: { type: 'string', description: 'the file name' },
        type: { type: 'string', description: 'its media type, e.g. image/png' },
        size: { type: 'integer', minimum: 1, description: 'its size in bytes' },
        sha256: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'SHA256 of the bytes in lowercase hex' },
      }, ['site', 'scopeId', 'name', 'type', 'size', 'sha256']),
      call: (args) => this.mediaUploadUrl(args),
    };
  }

  private mediaUploadUrl(args: TToolArgs): Promise<Record<string, unknown>> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.stringArg(args, 'name', { pattern: /^.{1,200}$/, expected: 'a file name' });
    const type = McpToolArgs.stringArg(args, 'type', { pattern: /^[a-z]+\/[a-z0-9.+-]+$/, expected: 'a media type' });
    const size = McpToolArgs.int(args, 'size', 1)!;
    const sha256 = McpToolArgs.stringArg(args, 'sha256', { pattern: /^[a-f0-9]{64}$/, expected: 'a SHA256 hex digest' });
    return this.site.call({
      site,
      path: MEDIA_UPLOAD_PATH,
      body: { scopeId: McpToolArgs.scope(args), name, type, size, sha256 },
    });
  }

  private completeMediaTool(): IMcpTool {
    return {
      name: 'complete_media',
      title: 'Save uploaded media',
      description: 'After PUT, verifies actual bytes and content.edit in the saved scope, then returns a stable private reference. Use the original uploader continuation. The file remains private until publish_media.',
      inputSchema: McpToolArgs.schema({ site: SITE, ticket: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, ['site', 'ticket']),
      call: (args) => this.site.call({
        site: McpToolArgs.site(args),
        path: MEDIA_COMPLETE_PATH,
        body: { ticket: McpToolArgs.stringArg(args, 'ticket', { pattern: /^[a-f0-9]{64}$/, expected: 'the opaque media ticket' }) },
      }),
    };
  }

  private publishMediaTool(): IMcpTool {
    return {
      name: 'publish_media',
      title: 'Publish saved media',
      description: 'Publishes already saved immutable bytes with content.publish in their actual saved scope. Any authorized publisher can publish; content.read is not required.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        resourceId: { type: 'string' },
        incarnation: { type: 'string' },
      }, ['site', 'resourceId', 'incarnation']),
      call: (args) => this.site.call({
        site: McpToolArgs.site(args),
        path: MEDIA_PUBLISH_PATH,
        body: {
          resourceId: McpToolArgs.stringArg(args, 'resourceId', { pattern: /^[a-f0-9-]{36}$/, expected: 'a media resource ID' }),
          incarnation: McpToolArgs.stringArg(args, 'incarnation', { pattern: /^[a-f0-9-]{36}$/, expected: 'the saved incarnation' }),
        },
      }),
    };
  }

  private uploadMediaFromUrlTool(): IMcpTool {
    return {
      name: 'upload_media_from_url',
      title: 'Copy an image in',
      description: 'Copies an image from a public address into the site\'s media store (png, jpeg, gif, webp, avif up to 20 MB) and returns a private resource reference for block settings. Publish the saved resource separately.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        scopeId: SCOPE,
        source: { type: 'string', description: 'the image\'s https address' },
        name: { type: 'string', description: 'the file name to keep (default: from the address)' },
      }, ['site', 'scopeId', 'source']),
      annotations: { openWorldHint: true },
      call: (args) => this.uploadMediaFromUrl(args),
    };
  }

  private async uploadMediaFromUrl(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const scopeId = McpToolArgs.scope(args);
    const source = McpToolArgs.publicHttpUrl(args, 'source');
    await this.assertCanEdit(site, scopeId);
    const fetched = await this.site.fetchPublic(source, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    if (fetched.url) {
      try {
        SiteAddressValidator.parseHttpUrl(fetched.url);
      } catch (caught) {
        await fetched.body?.cancel();
        throw new McpToolError(`source: ${Errors.toError(caught).message}`);
      }
    }
    if (!fetched.ok) {
      await fetched.body?.cancel();
      throw new McpToolError(`${source} answered ${fetched.status}`);
    }
    const declared = Number(fetched.headers.get('content-length') ?? '0');
    if (declared > FETCHED_MEDIA_MAX) {
      await fetched.body?.cancel();
      throw new McpToolError(`the file is ${declared} bytes — more than 20 MB; use media_upload_url`);
    }
    const bytes = await McpMediaToolset.bytesUpTo(fetched, FETCHED_MEDIA_MAX);
    const type = (fetched.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const name = typeof args.name === 'string' && args.name
      ? args.name.slice(0, 200)
      : decodeURIComponent(new URL(source).pathname.split('/').pop() || 'image');
    const saved = await this.keepMedia({ site, scopeId, name, type, bytes });
    return { ...saved, type, size: bytes.byteLength };
  }
}
