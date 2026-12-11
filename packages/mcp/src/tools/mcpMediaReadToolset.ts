import { MEDIA_LIST_PATH, mediaReference } from '@mosetta/content/media';
import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import type { McpSiteCaller } from './mcpSiteCaller';
import { MCP_TOOL_SCHEMAS, McpToolArgs } from './mcpToolSchemas';
import type { TToolArgs } from './mcpToolSchemas';

const MAX_INLINE_MEDIA_BYTES = 16 * 1024 * 1024;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const { SITE } = MCP_TOOL_SCHEMAS;

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Read-only MCP tools for project media inventory and bounded private/public media retrieval.
 * Used by `mosetta content push/pull` for SHA-256 deduplication and bidirectional media sync.
 */
export class McpMediaReadToolset {
  constructor(
    private readonly site: McpSiteCaller,
    private readonly readBytesUpTo: (res: Response, max: number, refusal: string) => Promise<ArrayBuffer>,
  ) {}

  tools(): IMcpTool[] {
    return [
      this.listMediaTool(),
      this.readMediaTool(),
    ];
  }

  private listMediaTool(): IMcpTool {
    return {
      name: 'list_media',
      title: 'List project media',
      description: 'Lists saved media resources readable by the caller in the target site, with SHA-256 digests and public/private status. Optionally filters by exact sha256 digest.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        sha256: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional lowercase hex SHA-256 digest filter' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum number of media records to return' },
      }, ['site']),
      annotations: { readOnlyHint: true },
      call: (args) => this.listMedia(args),
    };
  }

  private listMedia(args: TToolArgs): Promise<Record<string, unknown>> {
    const site = McpToolArgs.site(args);
    const sha256 = args.sha256 === undefined || args.sha256 === null || args.sha256 === ''
      ? undefined
      : McpToolArgs.stringArg(args, 'sha256', { pattern: SHA256_RE, expected: 'a 64-char lowercase hex SHA-256 digest' });
    const limit = McpToolArgs.int(args, 'limit', 1);
    return this.site.call({
      site,
      path: MEDIA_LIST_PATH,
      body: {
        ...(sha256 ? { sha256 } : {}),
        ...(limit ? { limit } : {}),
      },
    });
  }

  private readMediaTool(): IMcpTool {
    return {
      name: 'read_media',
      title: 'Read saved media',
      description: 'Reads a project media asset readable by the caller. Returns a public CDN URL for published assets, or base64-encoded bytes (up to 16 MB) for private assets without making them public.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        resourceId: { type: 'string', description: 'Media resource UUID' },
        incarnation: { type: 'string', description: 'Media incarnation UUID' },
      }, ['site', 'resourceId', 'incarnation']),
      annotations: { readOnlyHint: true },
      call: (args) => this.readMedia(args),
    };
  }

  private async readMedia(args: TToolArgs): Promise<Record<string, unknown>> {
    const site = McpToolArgs.site(args);
    const resourceId = McpToolArgs.stringArg(args, 'resourceId', { pattern: UUID_RE, expected: 'a media resource UUID' });
    const incarnation = McpToolArgs.stringArg(args, 'incarnation', { pattern: UUID_RE, expected: 'a media incarnation UUID' });
    const reference = mediaReference({ resourceId, incarnation });
    const res = await this.site.fetchSite(site, reference, 'GET');
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel();
      if (!location) throw new McpToolError('media redirect did not include a location header');
      return { resourceId, incarnation, reference, published: true, publicUrl: location };
    }
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) {
        throw new McpToolError('caller is not allowed to read this media resource');
      }
      if (res.status === 404) {
        throw new McpToolError(`media resource ${reference} was not found`);
      }
      throw new McpToolError(`${site} answered ${res.status} while reading ${reference}`);
    }
    const bytes = await this.readBytesUpTo(
      res,
      MAX_INLINE_MEDIA_BYTES,
      'private media file exceeds the 16 MB inline sync limit',
    );
    const type = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const sha256 = await sha256Hex(bytes);
    return {
      resourceId,
      incarnation,
      reference,
      published: false,
      type,
      size: bytes.byteLength,
      sha256,
      dataBase64: bytesToBase64(bytes),
    };
  }
}
