import { Errors } from '@mosetta/core';
import { PREVIEW_SHARE_PATH } from '@mosetta/host-platform/internal';
import { HtmlContentExtractor, PageScreenshotService, ScreenshotError, SiteAddressValidator } from '@mosetta/web-scout';
import type { IBrowserBinding, IPagePhotographer, IShot } from '@mosetta/web-scout';
import { McpToolError } from '../errors';
import { PICTURES } from '../protocol/mcp';
import type { IMcpTool, IToolPicture } from '../protocol/mcp';
import { McpMediaToolset } from './mcpMediaToolset';
import { McpSiteCaller } from './mcpSiteCaller';
import { PREVIEW_HOURS } from './mcpSiteModels';
import { MCP_TOOL_SCHEMAS, McpToolArgs, PATTERN_RE } from './mcpToolSchemas';
import type { TToolArgs } from './mcpToolSchemas';

/** A web page read for its words — larger is no article. */
const WEB_PAGE_MAX = 5 * 1024 * 1024;
/** How far down a page look_at_page goes, in screens. */
const SCREENS_MAX = 30;
const PREVIEW_HOURS_MAX = 168;

const { DRAFT, KIND, NAME, OVERRIDE, SCOPE, SITE } = MCP_TOOL_SCHEMAS;

/**
 * MCP toolset for sharing signed previews, extracting readable markdown from external web pages,
 * and photographing live or draft pages in a browser (`look_at_page`).
 */
export class McpScoutToolset {
  constructor(
    private readonly site: McpSiteCaller,
    private readonly media: McpMediaToolset,
  ) {}

  tools(): IMcpTool[] {
    const browser = this.site.reach.browser;
    return [
      this.sharePreviewTool(),
      this.readWebPageTool(),
      ...(browser ? [this.lookAtPageTool(browser)] : []),
    ];
  }

  private sharePreviewTool(): IMcpTool {
    return {
      name: 'share_preview',
      title: 'Share a preview',
      description: 'A link that shows a draft (or a published revision) to whoever opens it — read only, no sign-in, no account — until it expires: a day unless asked, a week at most. For showing work to somebody who does not edit the site. Every draft the tools hand out already comes with a day-long one. With `override`, the link shows some blocks taken from a draft build of the site\'s palette (build_draft) — on every page of the site the person opens from it.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: NAME,
        draftId: { ...DRAFT, description: 'the draft to show' },
        rev: { type: 'integer', minimum: 1, description: 'a published revision to show instead' },
        hours: { type: 'integer', minimum: 1, maximum: PREVIEW_HOURS_MAX, description: 'how long the link works (default 24)' },
        kind: KIND,
        override: OVERRIDE,
      }, ['site', 'name']),
      call: (args) => this.sharePreview(args),
    };
  }

  private async sharePreview(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.name(args);
    const kind = McpToolArgs.kind(args);
    const hours = McpToolArgs.int(args, 'hours', 1) ?? PREVIEW_HOURS;
    if (hours > PREVIEW_HOURS_MAX) throw new McpToolError('hours: a week (168) at most');
    const { doc, about } = await this.site.pageOf({ site, kind, name, args });
    const draft = typeof about.draftId === 'string' ? about.draftId : `r${String(about.rev)}`;
    const override = McpToolArgs.override(args);
    const answer = await this.site.call({
      site,
      path: PREVIEW_SHARE_PATH,
      body: {
        previewToken: McpSiteCaller.previewTokenOf(kind, name, draft),
        path: McpSiteCaller.previewPathOf(kind, doc.pattern),
        hours,
        ...(override ? { previewOverride: override } : {}),
      },
    });
    return {
      name,
      ...(typeof about.draftId === 'string' ? { draftId: about.draftId } : { rev: about.rev }),
      url: answer.url,
      expiresAt: answer.expiresAt,
    };
  }

  private readWebPageTool(): IMcpTool {
    return {
      name: 'read_web_page',
      title: 'Read a web page',
      description: 'Reads a page of any public site — an article to carry over, say: its words as markdown (headings, paragraphs, lists, quotes, tables, links, pictures), its title, description, cover and language, and its pictures with their real addresses (copy them in with upload_media_from_url).',
      inputSchema: McpToolArgs.schema({ url: { type: 'string', description: 'the page\'s http(s) address' } }, ['url']),
      annotations: { readOnlyHint: true, openWorldHint: true },
      call: (args) => this.readWebPage(args),
    };
  }

  private async readWebPage(args: TToolArgs): Promise<unknown> {
    const url = McpToolArgs.publicHttpUrl(args, 'url');
    let res: Response;
    try {
      res = await this.site.fetchPublic(url, {
        redirect: 'follow',
        headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Mozilla/5.0 (compatible; mosetta-assistant)' },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (caught) {
      throw new McpToolError(`${url} could not be read: ${Errors.toError(caught).message}`);
    }
    if (res.url) {
      try {
        SiteAddressValidator.parseHttpUrl(res.url);
      } catch (caught) {
        await res.body?.cancel();
        throw new McpToolError(`url: ${Errors.toError(caught).message}`);
      }
    }
    if (!res.ok) throw new McpToolError(`${url} answered ${res.status}`);
    const type = res.headers.get('content-type') ?? '';
    if (!/html|xml|text\/plain/i.test(type)) {
      throw new McpToolError(`${url} is ${type || 'not a page'}, not a page to read`);
    }
    const html = new TextDecoder().decode(await McpMediaToolset.bytesUpTo(res, WEB_PAGE_MAX, 'the page is larger than 5 MB'));
    return new HtmlContentExtractor().extract(html, res.url || url);
  }

  private lookAtPageTool(browser: IPagePhotographer | IBrowserBinding): IMcpTool {
    return {
      name: 'look_at_page',
      title: 'Look at a page',
      description: 'Shows how a page looks in a browser: a page of any public site by its address (url), or a page of this site — a draft (name + draftId) as it will look published, or the live page (name); with `override`, some of its blocks taken from a draft build of the site\'s palette (build_draft). Gives pictures: the first screen as a visitor sees it and the whole page small — the layout, the order of the parts, the colours; read the words with read_web_page or read_page. `screen: n` shows the n-th screen alone at full size, to look closer further down. Look at the original before carrying a page over, and at your draft after building or reshaping one.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        scopeId: SCOPE,
        url: { type: 'string', description: 'a page of any site, its http(s) address' },
        name: { ...NAME, description: 'a page (or prefab) of this site, in place of url' },
        draftId: { ...DRAFT, description: 'its draft to look at (default: the live page)' },
        kind: KIND,
        path: { type: 'string', description: 'the address to open when the page\'s route has parameters (/blog/my-post for /blog/{slug})' },
        device: { type: 'string', enum: ['desktop', 'mobile'], description: 'desktop (default, 1280 px wide) or mobile (390 px)' },
        screen: { type: 'integer', minimum: 1, maximum: SCREENS_MAX, description: 'one screen at full size: 2 is the one below the first' },
        override: OVERRIDE,
      }, ['site', 'scopeId']),
      annotations: { readOnlyHint: false, openWorldHint: true },
      call: (args) => this.lookAtPage(browser, args),
    };
  }

  private async lookAtPage(browser: IPagePhotographer | IBrowserBinding, args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const device = McpToolArgs.device(args);
    const screen = McpToolArgs.int(args, 'screen', 1) ?? 1;
    if (screen > SCREENS_MAX) throw new McpToolError(`screen: at most ${SCREENS_MAX}`);
    if ((args.url === undefined) === (args.name === undefined)) {
      throw new McpToolError('name a page of this site (name) or of any site (url) — one of them');
    }
    const scopeId = McpToolArgs.scope(args);
    const url = args.url === undefined ? null : McpToolArgs.publicHttpUrl(args, 'url');
    await this.media.assertCanEdit(site, scopeId);
    const { link, shown } = url ? { link: url, shown: url } : await this.pageAddress(site, args);
    let shots: IShot[];
    try {
      shots = await new PageScreenshotService(browser).photograph({ url: link, device, screen });
    } catch (caught) {
      if (caught instanceof ScreenshotError) throw new McpToolError(caught.message);
      throw Errors.toError(caught);
    }
    const mark = crypto.randomUUID().slice(0, 8);
    const pictures: IToolPicture[] = [];
    for (const [index, shot] of shots.entries()) {
      const saved = await this.media.keepMedia({
        site,
        scopeId,
        name: `look-${mark}-${index + 1}.jpg`,
        type: shot.type,
        bytes: shot.bytes,
      });
      pictures.push({ ...shot, url: saved.reference });
    }
    return {
      page: shown,
      device,
      pictures: pictures.map((picture) => ({ caption: picture.caption, reference: picture.url })),
      [PICTURES]: pictures,
    };
  }

  private async pageAddress(site: string, args: TToolArgs): Promise<{ readonly link: string; readonly shown: string }> {
    const kind = McpToolArgs.kind(args);
    const name = McpToolArgs.name(args);
    let pattern: unknown;
    let version: string;
    if (args.draftId !== undefined) {
      const draftId = McpToolArgs.draft(args);
      pattern = (await this.site.draftOf({ site, kind, name, draftId })).doc.pattern;
      version = draftId;
    } else {
      if (kind === 'prefabs') throw new McpToolError('a prefab is seen in a draft: name its draftId');
      const { page } = await this.site.content(site, 'loadPage', { name, kind }) as {
        page: { rev: number; doc: { pattern?: unknown } };
      };
      pattern = page.doc.pattern;
      version = `r${page.rev}`;
    }
    const path = args.path === undefined
      ? McpSiteCaller.previewPathOf(kind, pattern)
      : McpToolArgs.stringArg(args, 'path', { pattern: PATTERN_RE, expected: 'the address to open, from /' });
    if (/[{}:*[]/.test(path)) {
      throw new McpToolError(`the route ${path} has parameters — name the address to open with path`);
    }
    const override = McpToolArgs.override(args);
    const { url } = await this.site.call({
      site,
      path: PREVIEW_SHARE_PATH,
      body: {
        previewToken: McpSiteCaller.previewTokenOf(kind, name, version),
        path,
        hours: 1,
        ...(override ? { previewOverride: override } : {}),
      },
    }) as { url: string };
    const revisionLabel = args.draftId === undefined ? `live, revision ${version.slice(1)}` : `draft ${version}`;
    const overrideLabel = override ? `, draft blocks ${override}` : '';
    return { link: url, shown: `${this.site.origin(site)}${path} (${revisionLabel}${overrideLabel})` };
  }
}
