// Lazy read-through media cache and local-only media uploads for local site twin mode (zero remote writes).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isAllowedMediaType, MEDIA_COMPLETE_PATH, MEDIA_LIST_PATH, MEDIA_RESOURCE_PATH, MEDIA_UPLOAD_PATH, parseMediaReference,
} from '@mosetta/content/media';
import type { IDevContentPrincipal } from '../devContentProject';
import type { ICachedSiteMediaRecord } from './twinCache';
import { authHeadersFor, callReadOnlyMcp } from './twinRemoteContent';
import type { ISyncedLocalSiteTwin } from './twinSiteSync';

const LOCAL_MEDIA_PREFIX = '/__mosetta__/twin-media-upload/';
const NO_STORE = 'private, no-store';

interface ILocalUploadRecord {
  readonly resourceId: string; readonly incarnation: string; readonly name: string; readonly contentType: string;
  readonly size: number; readonly sha256: string; readonly scopeId: string; readonly isPublic: boolean;
}

interface IPendingUploadTicket {
  readonly resourceId: string; readonly incarnation: string; readonly name: string;
  readonly contentType: string; readonly scopeId: string; readonly stagedPath: string;
}

interface IFetchedRemoteMedia {
  readonly bytes: Uint8Array; readonly contentType: string; readonly isPublic: boolean;
}

export interface ITwinMediaSessionOptions {
  readonly principal: IDevContentPrincipal | null;
  readonly expectedRoot?: string;
}

function hasValidLocalSession({ principal, expectedRoot }: ITwinMediaSessionOptions): boolean {
  return Boolean(
    principal
    && (!expectedRoot || principal.root === expectedRoot)
    && /^[a-f0-9]{64}$/.test(principal.session)
    && principal.expiresAtMs > Date.now(),
  );
}

function buildMediaReply(
  bytes: Uint8Array,
  meta: { readonly contentType: string; readonly isPublic: boolean; readonly head: boolean },
): Response {
  const headers = new Headers({
    'content-type': meta.contentType,
    'content-length': String(bytes.byteLength),
    'cache-control': meta.isPublic ? 'public, max-age=60' : NO_STORE,
    'x-content-type-options': 'nosniff',
  });
  if (meta.isPublic) headers.set('access-control-allow-origin', '*');
  else headers.set('cross-origin-resource-policy', 'same-origin');
  return new Response(meta.head ? null : new Uint8Array(bytes), { status: 200, headers });
}

const cleanContentType = (raw: string | null, fallback?: string): string => (raw ?? fallback ?? 'application/octet-stream').split(';')[0].trim();

/** Handles lazy read-through remote media caching and local-only media uploads inside `mosetta dev --site`. */
export class DevTwinMediaHandler {
  private readonly mediaIndex = new Map<string, ICachedSiteMediaRecord>();

  private readonly localUploads = new Map<string, ILocalUploadRecord>();

  private readonly pendingTickets = new Map<string, IPendingUploadTicket>();

  constructor(
    private readonly synced: ISyncedLocalSiteTwin,
    private readonly safeRemoteFetch: typeof fetch,
  ) {
    for (const item of synced.snapshot.media) {
      this.mediaIndex.set(`${item.resourceId}/${item.incarnation}`, item);
    }
    this.loadLocalUploadsIndex();
  }

  async handle(request: Request, url: URL, options: ITwinMediaSessionOptions): Promise<Response | null> {
    if (url.pathname.startsWith(LOCAL_MEDIA_PREFIX)) return this.handleLocalMediaPut(request, url.pathname);
    if (
      url.pathname === MEDIA_UPLOAD_PATH
      || url.pathname === MEDIA_COMPLETE_PATH
      || url.pathname === MEDIA_LIST_PATH
      || url.pathname === '/__mosetta__/media/library'
    ) {
      return this.handleLocalMediaControl(request, url, options);
    }
    if (url.pathname.startsWith(MEDIA_RESOURCE_PATH)) return this.handleReadThroughMedia(request, url.pathname, options);
    return null;
  }

  private serveLocalOrCached(
    ref: { readonly resourceId: string; readonly incarnation: string },
    access: { readonly hasSession: boolean; readonly head: boolean },
  ): Response | null {
    const key = `${ref.resourceId}/${ref.incarnation}`;
    const localUpload = this.localUploads.get(key);
    if (localUpload) {
      if (!localUpload.isPublic && !access.hasSession) return new Response(null, { status: 401, headers: { 'cache-control': NO_STORE } });
      const filePath = path.join(this.synced.workspace.localMediaDir, `${localUpload.resourceId}-${localUpload.incarnation}.bin`);
      if (!fs.existsSync(filePath)) return new Response(null, { status: 404, headers: { 'cache-control': NO_STORE } });
      return buildMediaReply(new Uint8Array(fs.readFileSync(filePath)), {
        contentType: localUpload.contentType, isPublic: localUpload.isPublic, head: access.head,
      });
    }
    const cached = this.synced.cache.getMedia(this.synced.snapshot.siteOrigin, ref);
    if (!cached) return null;
    if (!cached.isPublic && !access.hasSession) return new Response(null, { status: 401, headers: { 'cache-control': NO_STORE } });
    return buildMediaReply(cached.bytes, { contentType: cached.contentType, isPublic: cached.isPublic, head: access.head });
  }

  private async handleReadThroughMedia(request: Request, pathname: string, options: ITwinMediaSessionOptions): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': NO_STORE } });
    }
    const parsed = parseMediaReference(pathname);
    if (!parsed) return new Response(null, { status: 404, headers: { 'cache-control': NO_STORE } });
    const hasSession = hasValidLocalSession(options);
    const head = request.method === 'HEAD';

    const hit = this.serveLocalOrCached(parsed, { hasSession, head });
    if (hit) return hit;

    const meta = this.mediaIndex.get(`${parsed.resourceId}/${parsed.incarnation}`) ?? null;
    if (meta && !meta.isPublic && !hasSession) return new Response(null, { status: 401, headers: { 'cache-control': NO_STORE } });

    const fetched = await this.fetchRemoteMedia(parsed, meta, hasSession);
    if (!fetched) return new Response(null, { status: 404, headers: { 'cache-control': NO_STORE } });
    if (!fetched.isPublic && !hasSession) return new Response(null, { status: 401, headers: { 'cache-control': NO_STORE } });

    const stored = this.synced.cache.putMedia(this.synced.snapshot.siteOrigin, parsed, {
      contentType: fetched.contentType, isPublic: fetched.isPublic, scopeId: meta?.scopeId ?? 'common',
      expectedSha256: meta?.sha256, bytes: fetched.bytes,
    });
    return buildMediaReply(stored.bytes, { contentType: stored.contentType, isPublic: stored.isPublic, head });
  }

  private async fetchRemotePublicMedia(
    ref: { readonly resourceId: string; readonly incarnation: string },
    meta: ICachedSiteMediaRecord | null,
  ): Promise<IFetchedRemoteMedia | null> {
    if (meta?.isPublic === false) return null;
    const publicUrl = meta?.publicUrl ?? `${this.synced.snapshot.mediaBase}${ref.resourceId}/${ref.incarnation}`;
    try {
      const res = await this.safeRemoteFetch(publicUrl, { method: 'GET', signal: AbortSignal.timeout(15_000) });
      if (res.ok) {
        return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: cleanContentType(res.headers.get('content-type'), meta?.contentType), isPublic: true };
      }
      await res.body?.cancel();
    } catch {
      // fallback: try authenticated read-only MCP/direct fetch when session is present
    }
    return null;
  }

  private async fetchRemoteMcpMedia(
    ref: { readonly resourceId: string; readonly incarnation: string },
    meta: ICachedSiteMediaRecord | null,
  ): Promise<IFetchedRemoteMedia | null> {
    const { remoteAuth } = this.synced;
    if (!remoteAuth.apiOrigin || !remoteAuth.token || !remoteAuth.allowedTokenOrigins.has(new URL(remoteAuth.apiOrigin).origin)) {
      return null;
    }
    const read = await callReadOnlyMcp<{ readonly dataBase64?: string; readonly type?: string }>({
      fetchImpl: this.safeRemoteFetch, apiOrigin: remoteAuth.apiOrigin, token: remoteAuth.token,
      name: 'read_media', args: { site: this.synced.snapshot.subdomain, resourceId: ref.resourceId, incarnation: ref.incarnation },
    });
    if (!read?.dataBase64) return null;
    return {
      bytes: new Uint8Array(Buffer.from(read.dataBase64, 'base64')),
      contentType: read.type ?? meta?.contentType ?? 'application/octet-stream',
      isPublic: meta?.isPublic === true,
    };
  }

  private async fetchRemoteDirectMedia(
    ref: { readonly resourceId: string; readonly incarnation: string },
    meta: ICachedSiteMediaRecord | null,
  ): Promise<IFetchedRemoteMedia | null> {
    const directUrl = `${this.synced.snapshot.mediaBase}${ref.resourceId}/${ref.incarnation}`;
    const headers = authHeadersFor(directUrl, this.synced.remoteAuth);
    if (!headers.authorization) return null;
    try {
      const res = await this.safeRemoteFetch(directUrl, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: cleanContentType(res.headers.get('content-type'), meta?.contentType), isPublic: meta?.isPublic === true };
    } catch {
      // fallback: remote media unreachable while offline
      return null;
    }
  }

  private async fetchRemoteMedia(
    ref: { readonly resourceId: string; readonly incarnation: string },
    meta: ICachedSiteMediaRecord | null,
    hasSession: boolean,
  ): Promise<IFetchedRemoteMedia | null> {
    const publicHit = await this.fetchRemotePublicMedia(ref, meta);
    if (publicHit || !hasSession) return publicHit;
    return (await this.fetchRemoteMcpMedia(ref, meta)) ?? this.fetchRemoteDirectMedia(ref, meta);
  }

  private async handleLocalMediaControl(request: Request, url: URL, options: ITwinMediaSessionOptions): Promise<Response> {
    if (!hasValidLocalSession(options)) {
      return Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401, headers: { 'cache-control': NO_STORE } });
    }
    if (url.pathname === MEDIA_LIST_PATH || url.pathname === '/__mosetta__/media/library') {
      const items = [
        ...[...this.localUploads.values()].map((item) => ({
          ...item, type: item.contentType, published: item.isPublic,
          reference: `${MEDIA_RESOURCE_PATH}${item.resourceId}/${item.incarnation}`, localOnly: true,
        })),
        ...[...this.mediaIndex.values()].map((item) => ({
          ...item, type: item.contentType, published: item.isPublic,
          reference: `${MEDIA_RESOURCE_PATH}${item.resourceId}/${item.incarnation}`, localOnly: false,
        })),
      ];
      return Response.json({ items }, { status: 200, headers: { 'cache-control': NO_STORE } });
    }
    if (url.pathname === MEDIA_UPLOAD_PATH && request.method === 'POST') return this.issueLocalUploadTicket(request, url);
    if (url.pathname === MEDIA_COMPLETE_PATH && request.method === 'POST') return this.completeLocalUpload(request);
    return new Response(null, { status: 405, headers: { 'cache-control': NO_STORE } });
  }

  private async issueLocalUploadTicket(request: Request, url: URL): Promise<Response> {
    const body = (await request.json().catch(() => null)) as { readonly name?: string; readonly type?: string; readonly scopeId?: string } | null;
    const contentType = body?.type ?? '';
    if (!isAllowedMediaType(contentType)) {
      return Response.json({ error: { code: 'UNSUPPORTED_MEDIA_TYPE' } }, { status: 400, headers: { 'cache-control': NO_STORE } });
    }
    const ticket = crypto.randomUUID();
    const resourceId = crypto.randomUUID();
    const incarnation = crypto.randomUUID();
    const stagedPath = path.join(this.synced.workspace.localMediaDir, `${resourceId}-${incarnation}.bin`);
    this.pendingTickets.set(ticket, {
      resourceId, incarnation, name: body?.name || 'upload', contentType, scopeId: body?.scopeId || 'common', stagedPath,
    });
    return Response.json({
      ticket,
      upload: { url: `${url.origin}${LOCAL_MEDIA_PREFIX}${ticket}`, method: 'PUT', headers: { 'content-type': contentType } },
    }, { status: 200, headers: { 'cache-control': NO_STORE } });
  }

  private async completeLocalUpload(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as { readonly ticket?: string; readonly isPublic?: boolean } | null;
    const pending = body?.ticket ? this.pendingTickets.get(body.ticket) : undefined;
    if (!pending || !fs.existsSync(pending.stagedPath)) {
      return Response.json({ error: { code: 'INVALID_TICKET' } }, { status: 400, headers: { 'cache-control': NO_STORE } });
    }
    this.pendingTickets.delete(body!.ticket!);
    const bytes = fs.readFileSync(pending.stagedPath);
    const record: ILocalUploadRecord = {
      resourceId: pending.resourceId, incarnation: pending.incarnation, name: pending.name, contentType: pending.contentType,
      size: bytes.byteLength, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      scopeId: pending.scopeId, isPublic: body?.isPublic === true,
    };
    this.localUploads.set(`${record.resourceId}/${record.incarnation}`, record);
    this.saveLocalUploadsIndex();
    return Response.json({ ...record, reference: `${MEDIA_RESOURCE_PATH}${record.resourceId}/${record.incarnation}` }, {
      status: 200, headers: { 'cache-control': NO_STORE },
    });
  }

  private async handleLocalMediaPut(request: Request, pathname: string): Promise<Response> {
    if (request.method !== 'PUT') return new Response(null, { status: 405 });
    const pending = this.pendingTickets.get(pathname.slice(LOCAL_MEDIA_PREFIX.length));
    if (!pending) return new Response(null, { status: 404 });
    const bytes = new Uint8Array(await request.arrayBuffer());
    fs.mkdirSync(path.dirname(pending.stagedPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(pending.stagedPath, bytes, { mode: 0o600 });
    return new Response(null, { status: 200 });
  }

  private localUploadsIndexPath(): string {
    return path.join(this.synced.workspace.localMediaDir, 'local-uploads.json');
  }

  private loadLocalUploadsIndex(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.localUploadsIndexPath(), 'utf8')) as ILocalUploadRecord[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) this.localUploads.set(`${item.resourceId}/${item.incarnation}`, item);
      }
    } catch {
      // safe: no local uploads persisted yet
    }
  }

  private saveLocalUploadsIndex(): void {
    fs.mkdirSync(this.synced.workspace.localMediaDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.localUploadsIndexPath(), `${JSON.stringify([...this.localUploads.values()], null, 2)}\n`, { mode: 0o600 });
  }
}
