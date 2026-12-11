// Preview sharing, media upload/completion/publish, and site icon MCP tools.
import {
  CONTENT_REPOSITORY_TOKEN,
  ContentError,
  ContentRepository,
  TContentSchemas,
  ContentTransportError,
} from '@mosetta/content';
import { MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_UPLOAD_PATH } from '@mosetta/content/media';
import { PageEditError } from '@mosetta/content/pageEdits';
import { ICON_BYTES_MAX, SVG_MAX } from '@mosetta/content/siteIcon';
import { SiteIconClient, SiteIconMutationError } from '@mosetta/content/siteIconMutations';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { DiInject, DiServerAction, ICreateSchema, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import type { ZodType } from 'zod';
import { CONTENT_EDIT, ContentAction } from './contentBase';
import { setSiteIconToken } from './contentCommon';
import type { ISiteIconAsk } from './contentCommon';
import { ContentToolsSupport, TKindArg, TToolArgs } from './contentToolsSupport';

type TShareArgs = { name: string; draftId?: string; rev?: number; hours?: number; override?: string } & TKindArg;
type TPlaceArgs = { scopeId: string; name: string; type: string; size: number; sha256: string };
type TPublishMedia = { resourceId: string; incarnation: string };
type TCopyArgs = { scopeId: string; source: string; name?: string };

const shareToken = ContentToolsSupport.token<TShareArgs, unknown>('toolSharePreview');
const placeToken = ContentToolsSupport.token<TPlaceArgs, unknown>('toolMediaUploadUrl');
const finalizeMediaToken = ContentToolsSupport.token<{ ticket: string }, TToolArgs>('toolFinalizeMedia');
const publishMediaToken = ContentToolsSupport.token<TPublishMedia, TToolArgs>('toolPublishMedia');
const copyToken = ContentToolsSupport.token<TCopyArgs, unknown>('toolUploadMediaFromUrl');

/** @action-case editor.tools.media.share [auth,validation,happy,error,e2e] — Mint a read-only preview link for a draft or published revision */
@DiServerAction(shareToken, {
  description: 'A link that shows a draft (or a published revision) to whoever opens it — read only, no sign-in, no account — until it expires: a day unless asked, a week at most. For showing work to somebody who does not edit the site. With `override`, the link shows some blocks taken from a draft build of the site\'s palette — on every page of the site the person opens from it.',
  tool: { name: 'share_preview' },
  readOnly: true,
  capabilities: ['content.read', 'host.outbound'],
})
class ToolSharePreview extends ContentAction<TShareArgs, TToolArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<TShareArgs> {
    return builder.object({
      name: s.entityName.describe('the page'),
      draftId: s.draftId.optional().describe('the draft to show'),
      rev: s.revision.optional().describe('a published revision to show instead'),
      hours: builder.number().int().min(1).max(ContentToolsSupport.SHARE_HOURS_MAX).optional().describe('how long the link works (default 24)'),
      kind: s.contentKind.optional().describe(ContentToolsSupport.KIND_WORDS),
      override: builder.string().max(1000).optional().describe('blocks taken from drafts of the site\'s palette: `<palette>.<block>:<draft>`, comma-separated, or a whole draft `<palette>:<draft>`'),
    });
  }

  protected async run({ name, draftId, rev, hours = 24, kind = 'pages', override }: TShareArgs): Promise<TToolArgs> {
    const { page, about } = await ContentToolsSupport.documentOf({ content: this.content, kind, name, draftId, rev });
    const shown = draftId ?? `r${String((about as { rev?: number }).rev)}`;
    const { ok, status, said } = await ContentToolsSupport.hostDoor(this.site, ContentToolsSupport.PREVIEW_SHARE_PATH, {
      previewToken: ContentToolsSupport.previewTokenOf(kind, name, shown),
      path: ContentToolsSupport.previewPathOf(kind, page.pattern),
      hours,
      ...(override ? { previewOverride: override } : {}),
    });
    if (!ok || typeof said?.url !== 'string') {
      throw new PageEditError(`no preview link: ${ContentToolsSupport.doorRefusal(status, said)}`);
    }
    return {
      name,
      ...(draftId ? { draftId } : { rev: (about as { rev?: number }).rev }),
      url: said.url,
      ...(typeof said.expiresAt === 'string' ? { expiresAt: said.expiresAt } : {}),
    };
  }
}

/** @action-case editor.tools.media.place [auth,validation,happy,error,e2e] — Request a short-lived staged media upload slot */
@DiServerAction(placeToken, {
  description: 'A short-lived PUT to private staging for one image or video (png, jpeg, gif, webp, avif up to 20 MB; mp4, webm up to 100 MB; no SVG). PUT the bytes with exactly the headers given, before expiresAtMs. This only fills private staging; call complete_media after PUT to save a private reference; publish_media is a separate operation.',
  tool: { name: 'media_upload_url' },
  capabilities: ['host.outbound'],
})
class ToolMediaUploadUrl extends ContentAction<TPlaceArgs, TToolArgs> {
  protected override readonly targetScope = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<TPlaceArgs> {
    return builder.object({
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).describe('the target resource scope ID; use common when no other scope is selected'),
      name: builder.string().min(1).max(200).describe('the file name'),
      type: builder.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/).describe('its media type, e.g. image/png'),
      size: builder.number().int().positive().describe('its size in bytes'),
      sha256: builder.string().regex(/^[a-f0-9]{64}$/).describe('SHA256 of the bytes in lowercase hex'),
    });
  }

  protected async run(input: TPlaceArgs): Promise<TToolArgs> {
    const { ok, status, said } = await ContentToolsSupport.hostDoor(this.site, MEDIA_UPLOAD_PATH, input);
    if (!ok || !said) throw new ContentError('MEDIA', `no place for the file: ${ContentToolsSupport.doorRefusal(status, said)}`);
    return said;
  }
}

/** @action-case editor.tools.media.finalize [auth,validation,happy,error,e2e] — Finalize staged media upload into a private reference */
@DiServerAction(finalizeMediaToken, {
  description: 'Saves staged bytes after a fresh content.edit check by the original uploader; returns a private resource reference.',
  tool: { name: 'complete_media' },
  capabilities: ['host.outbound'],
})
class ToolFinalizeMedia extends ServerAction<{ ticket: string }, TToolArgs> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{ ticket: string }>): boolean {
    return typeof caller?.id === 'string' && caller.id.length > 0;
  }

  createSchema({ builder }: ICreateSchema): ZodType<{ ticket: string }> {
    return builder.object({ ticket: builder.string().regex(/^[a-f0-9]{64}$/) });
  }

  async action({ input }: IServerActionPayload<{ ticket: string }>): Promise<TToolArgs> {
    // Root selects the saved resource/scope and original credential; no permission claims cross this door.
    const { ok, status, said } = await ContentToolsSupport.hostDoor(this.site, MEDIA_COMPLETE_PATH, input);
    if (!ok || !said) throw new ContentError('MEDIA', ContentToolsSupport.doorRefusal(status, said));
    return said;
  }
}

/** @action-case editor.tools.media.publish [auth,validation,happy,error,e2e] — Publish saved media in its persisted scope */
@DiServerAction(publishMediaToken, {
  description: 'Publishes immutable saved media with content.publish in its actual saved scope; content.read is not required.',
  tool: { name: 'publish_media' },
  capabilities: ['host.outbound'],
})
class ToolPublishMedia extends ServerAction<TPublishMedia, TToolArgs> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize({ caller }: IServerActionAccess<TPublishMedia>): boolean {
    return typeof caller?.id === 'string' && caller.id.length > 0;
  }

  createSchema({ builder }: ICreateSchema): ZodType<TPublishMedia> {
    return builder.object({ resourceId: builder.string().uuid(), incarnation: builder.string().uuid() });
  }

  async action({ input }: IServerActionPayload<TPublishMedia>): Promise<TToolArgs> {
    const { ok, status, said } = await ContentToolsSupport.hostDoor(this.site, MEDIA_PUBLISH_PATH, input);
    if (!ok || !said) throw new ContentError('MEDIA', ContentToolsSupport.doorRefusal(status, said));
    return said;
  }
}

/** @action-case editor.tools.media.copy [auth,validation,happy,error] — Copy a public image URL into the site media store */
@DiServerAction(copyToken, {
  description: 'Copies an image from a public address into the site\'s media store (png, jpeg, gif, webp, avif up to 20 MB) and gives its public address for a block\'s settings.',
  tool: { name: 'upload_media_from_url' },
  capabilities: ['host.outbound'],
})
class ToolUploadMediaFromUrl extends ContentAction<TCopyArgs, TToolArgs> {
  protected override readonly targetScope = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<TCopyArgs> {
    return builder.object({
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).describe('the target resource scope ID; use common when no other scope is selected'),
      source: builder.string().regex(/^https?:\/\/\S+$/).max(2048).describe('the image\'s http(s) address'),
      name: builder.string().min(1).max(200).optional().describe('the file name to keep (default: from the address)'),
    });
  }

  private async downloadSource(source: string): Promise<{ bytes: ArrayBuffer; type: string }> {
    const fetched = await fetch(source, { redirect: 'follow' });
    if (!fetched.ok) {
      await fetched.body?.cancel();
      throw new ContentError('MEDIA', `${source} answered ${fetched.status}`);
    }
    if (Number(fetched.headers.get('content-length') ?? '0') > ContentToolsSupport.COPIED_MEDIA_MAX) {
      await fetched.body?.cancel();
      throw new ContentError('TOO_LARGE', 'the file is more than 20 MB; use media_upload_url');
    }
    const bytes = await ContentToolsSupport.bytesUpTo(fetched, ContentToolsSupport.COPIED_MEDIA_MAX);
    const type = (fetched.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    return { bytes, type };
  }

  private async requestUploadSlot(input: { scopeId: string; name: string; type: string; size: number; sha256: string }): Promise<{ method: string; url: string; headers: Record<string, string>; ticket: string }> {
    const { ok, status, said } = await ContentToolsSupport.hostDoor(this.site, MEDIA_UPLOAD_PATH, input);
    const place = said as { upload?: { method?: string; url?: string; headers?: Record<string, string> }; ticket?: string } | null;
    if (!ok || !place?.upload?.url || typeof place.ticket !== 'string') {
      throw new ContentError('MEDIA', `no place for the file: ${ContentToolsSupport.doorRefusal(status, said)}`);
    }
    return { method: place.upload.method ?? 'PUT', url: place.upload.url, headers: place.upload.headers ?? {}, ticket: place.ticket };
  }

  protected async run({ source, name, scopeId }: TCopyArgs): Promise<TToolArgs> {
    const { bytes, type } = await this.downloadSource(source);
    const kept = name ?? (decodeURIComponent(new URL(source).pathname.split('/').pop() || '') || 'image');
    const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
      .map((one) => one.toString(16).padStart(2, '0'))
      .join('');
    const slot = await this.requestUploadSlot({ scopeId, name: kept.slice(0, 200), type, size: bytes.byteLength, sha256 });
    const put = await fetch(slot.url, { method: slot.method, headers: slot.headers, body: bytes });
    await put.body?.cancel();
    if (!put.ok) throw new ContentError('MEDIA', `the media store refused the file: ${put.status}`);
    const final = await ContentToolsSupport.hostDoor(this.site, MEDIA_COMPLETE_PATH, { ticket: slot.ticket });
    if (!final.ok || typeof final.said?.reference !== 'string') {
      throw new ContentError('MEDIA', ContentToolsSupport.doorRefusal(final.status, final.said));
    }
    return { reference: final.said.reference, type, size: bytes.byteLength };
  }
}

/** @action-case editor.tools.media.set-site-icon [auth,validation,happy,error] — Set or remove the site icon in the common scope */
@DiServerAction(setSiteIconToken, {
  description: 'Sets the site\'s icon — the project\'s face in the workbench and the icon every page shows in the browser\'s tab (a page may name its own in its meta). '
    + 'Give an SVG you draw (viewBox 0 0 64 64, a few bold shapes that read at 16 px, at most three colours, shapes only) or the https address of a picture '
    + '(png, ico, webp, gif, jpeg or svg — the old site\'s favicon is copied in); remove: true goes back to none.',
  tool: { name: 'set_site_icon' },
  capabilities: ['host.outbound'],
})
class ToolSetSiteIcon extends ContentAction<ISiteIconAsk, { icon: string | null }> {
  protected override readonly fixedScope = 'common';

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<ISiteIconAsk> {
    return builder.object({
      svg: builder.string().max(SVG_MAX * 2).optional().describe(`the icon as SVG, up to ${SVG_MAX} characters`),
      url: builder.string().max(2048).optional().describe('an https address of a picture: png, ico, webp, gif, jpeg or svg'),
      // a picture's bytes, base64 — a third longer than the bytes
      picture: builder.object({ type: builder.string().max(100), base64: builder.string().max(Math.ceil(ICON_BYTES_MAX / 3) * 4) }).optional(),
      remove: builder.boolean().optional(),
    });
  }

  protected run(asked: ISiteIconAsk): Promise<{ icon: string | null }> {
    return new SiteIconClient(this.site).set(asked).catch((error: unknown) => {
      if (error instanceof SiteIconMutationError) {
        if (error.status === 400) throw new ContentError('MEDIA', error.message);
        throw new ContentTransportError(error.status, error.message);
      }
      throw error;
    });
  }
}

export const CONTENT_MEDIA_TOOLS = [
  ToolSharePreview,
  ToolMediaUploadUrl,
  ToolFinalizeMedia,
  ToolPublishMedia,
  ToolUploadMediaFromUrl,
  ToolSetSiteIcon,
];
