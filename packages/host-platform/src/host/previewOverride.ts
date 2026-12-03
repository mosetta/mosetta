// A LOOK WITH DRAFT BLOCKS on a project's host: the site with some blocks taken from
// drafts of its palettes, in ONE TAB. What the tab looks at is its address — `?previewOverride=
// acme.button:12` (several comma-separated, `acme:12` a whole draft; empty: none yet) — kept as the
// tab moves about the site; two tabs side by side look at two things. Whether the browser may look
// so is a VIEW KEY (gateKeeper.ts) the site signed — "this holder may look at the site with any of
// its drafts", for a week — held in a cookie a link with the key left; who opens it is never asked.
// The host says the look to the runner in its own header, keeps such answers out of every cache and
// puts a button in the page's corner: its menu shows the palettes' drafts and changes the address.
// A block's server action is called with the look of the page it is on (its origin, `look=`).
import { parsePreviewOverride, PREVIEW_OVERRIDE_HEADER, PREVIEW_OVERRIDE_PARAM } from '@mosetta/server/previewOverride';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import { publicBaseOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { ANY_LOOK, cookieHeader, cookieValues, verifyOverrideGrant, verifyViewGrant } from '../tokens/tokens';

export { PREVIEW_OVERRIDE_PARAM };

/** where the corner menu reads the site's drafts from */
export const PREVIEW_DRAFTS_PATH = '/__mosetta__/preview/drafts';

/** the browser's leave to look at this site with draft blocks: a view key, as a link left it */
const LOOK_COOKIE = 'mosetta-look';

/** the cookie that holds a browser's leave to look, as a link's key left it */
export const lookCookie = (key: string, maxAge: number): string => cookieHeader(LOOK_COOKIE, key, { maxAge });

/** whether the browser may look at this host with the rules `override` (a key for any, or for exactly these) */
export async function mayLook(
  ...args: [request: Request, override: string, secret: string, now?: Date, projectId?: string | null]
): Promise<boolean> {
  const [request, override, secret, now = new Date(), projectId] = args;
  const host = new URL(request.url).hostname;
  for (const held of cookieValues(request, LOOK_COOKIE)) {
    if (await verifyOverrideGrant(held, host, override, secret, now, projectId)) return true;
  }
  return false;
}

/** whether the browser holds a leave to look at this host at all — what a closed installation lets on */
export async function holdsLook(...args: [request: Request, secret: string, now?: Date, projectId?: string]): Promise<boolean> {
  const [request, secret, now = new Date(), projectId] = args;
  const host = new URL(request.url).hostname;
  for (const held of cookieValues(request, LOOK_COOKIE)) {
    if ((await verifyViewGrant(held, host, secret, now, projectId))?.viewed.override) return true;
  }
  return false;
}

/** the address parameter that leaves the look */
const OFF = 'off';

/** the Workers runtime's streaming html rewriter — there where the host runs, not in a test */
declare const HTMLRewriter: (new () => {
  on(selector: string, handlers: { element(element: { append(content: string, options: { html: boolean }): void }): void }): { transform(response: Response): Response };
}) | undefined;

const page = (status: number, body: string): Response => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">${body}</body>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
);

export interface ILook {
  /** the answer instead of the page: the look left, or refused */
  readonly response?: Response;
  /** the rules this request is looked at with (their one spelling), or null — none */
  readonly key: string | null;
  /** a page in a look — rules or none yet: its corner gets the menu */
  readonly on: boolean;
}

/** the rules a request asks for: a page's address, or the look of the page a server action is called from */
function askedOf(request: Request): string | null {
  const url = new URL(request.url);
  if (request.method === 'GET' || request.method === 'HEAD') return url.searchParams.get(PREVIEW_OVERRIDE_PARAM);
  const origin = request.headers.get(BLOCK_ORIGIN_HEADER);
  return origin ? new URLSearchParams(origin).get('look') : null;
}

function leaveLook(request: Request): ILook {
  const back = new URL(request.url);
  back.searchParams.delete(PREVIEW_OVERRIDE_PARAM);
  return { response: new Response(null, { status: 302, headers: { location: back.toString(), 'cache-control': 'no-store' } }), key: null, on: false };
}

function rejectLook(reads: boolean, status: number, body: string): ILook {
  return reads ? { response: page(status, body), key: null, on: false } : { key: null, on: false };
}

/** The look a request is made with. `secret` — the key the host signs with (none: no looks here). */
export async function lookOf(
  ...args: [request: Request, secret: string | null | undefined, now?: Date, knownPalettes?: ReadonlySet<string> | readonly string[], projectId?: string | null]
): Promise<ILook> {
  const [request, secret, now = new Date(), knownPalettes, projectId] = args;
  const asked = askedOf(request);
  if (!secret || asked === null) return { key: null, on: false };
  const reads = request.method === 'GET' || request.method === 'HEAD';
  if (asked === OFF && reads) return leaveLook(request);
  const override = asked === '' ? null : parsePreviewOverride(asked, knownPalettes);
  if (asked !== '' && !override) {
    return rejectLook(reads, 400, '<p>This override is not one the site can read.</p><p>It names blocks as <code>palette.block:draft</code>, comma-separated — <code>acme.button:pr-42-v1</code> — or a whole draft, <code>acme:pr-42-v1</code>.</p>');
  }
  if (!(await mayLook(request, override?.key ?? ANY_LOOK, secret, now, projectId))) {
    // a call from a page that had no leave to look is answered as from the site as it is
    return rejectLook(reads, 403, '<p>Looking at this site with draft blocks takes a link with its key.</p><p>Ask whoever sent this one for the whole link — an editor opens it from the workbench.</p>');
  }
  return { key: override?.key ?? null, on: true };
}

/** the request as the runner gets it: the look said by the host alone */
export function withLook(request: Request, key: string | null): Request {
  const headers = new Headers(request.headers);
  headers.delete(PREVIEW_OVERRIDE_HEADER);
  if (key) headers.set(PREVIEW_OVERRIDE_HEADER, key);
  return new Request(request, { headers });
}

/**
 * THE CORNER MENU of a page in a look — the host's, not the site's: a button, and a panel with the
 * palettes' drafts (PREVIEW_DRAFTS_PATH) — a block of a draft chosen, or a whole draft, or the
 * released one — which changes this tab's address and nothing else. Plain script, its own styles,
 * all under one attribute: it never meets the page's code.
 */
const MENU = `<div data-mosetta-look style="all:initial"></div><script>(()=>{
const P='${PREVIEW_OVERRIDE_PARAM}',root=document.querySelector('[data-mosetta-look]');if(!root)return;
const host=root.attachShadow({mode:'open'});
const url=new URL(location.href),rules=(url.searchParams.get(P)||'').split(',').filter(Boolean);
const go=(next)=>{const u=new URL(location.href);if(next===null)u.searchParams.delete(P);else u.searchParams.set(P,next.join(','));location.assign(u.toString());};
const esc=(t)=>String(t).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]);
const badge=(s)=>({ 'github-pr':'PR','gitlab-mr':'MR','agent':'Agent','local':'Local','ci':'CI' }[s]||'');
const label=(d)=>{const b=badge(d.source);const head=(b?b+' · ':'')+(d.channel||d.id)+(d.revision?' v'+d.revision:'');const sub=d.title||d.note;return head+' ('+d.version+')'+(sub?' — '+sub:'');};
host.innerHTML='<style>:host{all:initial}*{box-sizing:border-box;font:13px/1.4 system-ui,sans-serif}.b{position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:6px;padding:8px 12px;border:1px solid #ef9f27;border-radius:999px;background:#faeeda;color:#633806;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.18)}.p{position:fixed;right:16px;bottom:60px;z-index:2147483647;width:min(380px,calc(100vw - 32px));max-height:70vh;overflow:auto;padding:12px;border:1px solid #e4e4e7;border-radius:12px;background:#fff;color:#18181b;box-shadow:0 8px 30px rgba(0,0,0,.2)}.h{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-weight:600}.g{margin:10px 0 4px;font-weight:600}.r{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:3px 0}select{max-width:220px;padding:2px 4px}button.x{padding:3px 10px;border:1px solid #d4d4d8;border-radius:6px;background:#fff;cursor:pointer}.n{color:#71717a}</style><div class="b" part="button">Draft blocks'+(rules.length?' · '+rules.length:'')+'</div>';
const button=host.querySelector('.b');let panel=null;
button.addEventListener('click',async()=>{if(panel){panel.remove();panel=null;return;}
panel=document.createElement('div');panel.className='p';panel.innerHTML='<div class="n">Reading the drafts…</div>';host.appendChild(panel);
let palettes=[],knownList=[];try{const r=await fetch('${PREVIEW_DRAFTS_PATH}',{credentials:'same-origin'});if(r.ok){const d=await r.json();palettes=d.palettes||[];knownList=d.known||[];}}catch(e){}
const known=new Set([...knownList,...palettes.map((x)=>x.palette)]);
const owner=(r)=>{const c=r.indexOf(':');if(c<1)return '';const w=r.slice(0,c);if(known.has(w))return w;const s=w.startsWith('@')?w.indexOf('/')+1:0,d=w.lastIndexOf('.');return d>=s?w.slice(0,d):w;};
const chosen=(p,b)=>{for(const r of rules){const c=r.indexOf(':');if(c<1)continue;const w=r.slice(0,c),id=r.slice(c+1);if(w===p)return id+'*';if(w===p+'.'+b&&owner(r)===p)return id;}return '';};
let html='<div class="h"><span>Draft blocks in this tab</span><button class="x" data-off>Leave</button></div>';
if(!palettes.length)html+='<div class="n">This site\\'s palettes keep no drafts.</div>';
for(const p of palettes){html+='<div class="g">'+esc(p.palette)+'</div>';
const whole=rules.find((r)=>r.startsWith(p.palette+':'));
html+='<div class="r"><span class="n">Every block of a draft</span><select data-whole="'+esc(p.palette)+'"><option value="">—</option>'+p.drafts.map((d)=>'<option value="'+esc(d.id)+'"'+(whole&&whole.split(':')[1]===d.id?' selected':'')+'>'+esc(label(d))+'</option>').join('')+'</select></div>';
const blocks=[...new Set(p.drafts.flatMap((d)=>d.blocks))].sort();
for(const b of blocks){const c=chosen(p.palette,b).replace('*','');
html+='<div class="r"><span>'+esc(b)+'</span><select data-palette="'+esc(p.palette)+'" data-block="'+esc(b)+'"><option value="">released</option>'+p.drafts.filter((d)=>d.blocks.includes(b)).map((d)=>'<option value="'+esc(d.id)+'"'+(c===d.id?' selected':'')+'>'+esc(label(d))+'</option>').join('')+'</select></div>';}}
panel.innerHTML=html;
panel.querySelector('[data-off]').addEventListener('click',()=>go(null));
for(const s of panel.querySelectorAll('select[data-whole]'))s.addEventListener('change',()=>{const p=s.dataset.whole;const kept=rules.filter((r)=>owner(r)!==p);go(s.value?[...kept,p+':'+s.value]:kept);});
for(const s of panel.querySelectorAll('select[data-block]'))s.addEventListener('change',()=>{const p=s.dataset.palette,b=s.dataset.block;
const whole=rules.find((r)=>r.startsWith(p+':'));const pd=palettes.find((x)=>x.palette===p);
let kept=rules.filter((r)=>r!==whole&&!(owner(r)===p&&r.startsWith(p+'.'+b+':')));
if(whole){const id=whole.split(':')[1];const d=pd&&pd.drafts.find((x)=>x.id===id);if(d)kept=[...kept,...d.blocks.filter((x)=>x!==b).map((x)=>p+'.'+x+':'+id)];}
go(s.value?[...kept,p+'.'+b+':'+s.value]:kept);});});})();</script>`;

/**
 * An answer made with a look: kept by no cache, shown to no search engine, and — a page the
 * browser opened itself, not a frame or a fetch — given the corner menu.
 */
export function asLooked(request: Request, response: Response, marked = true): Response {
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'no-store');
  headers.set('x-robots-tag', 'noindex, nofollow');
  const answer = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  const isPage = marked && (headers.get('content-type') ?? '').startsWith('text/html') && request.headers.get('sec-fetch-dest') !== 'iframe';
  if (!isPage || typeof HTMLRewriter === 'undefined' || !HTMLRewriter) return answer;
  return new HTMLRewriter().on('body', { element: (body) => body.append(MENU, { html: true }) }).transform(answer);
}

/** a draft as the corner menu shows it */
interface IShownDraft {
  readonly id: string;
  readonly pkg?: string;
  readonly channel?: string;
  readonly revision?: number;
  readonly version: string;
  readonly at?: string;
  readonly source?: string;
  readonly title?: string;
  readonly url?: string;
  readonly branch?: string;
  readonly actor?: string;
  readonly note?: string;
  readonly blocks: readonly string[];
}

function collectPoolDrafts(
  pool: { drafts?: IShownDraft[] },
  allowed: ReadonlySet<string>,
  byPalette: Map<string, IShownDraft[]>,
): void {
  const fallbackBrand = allowed.size === 1 ? [...allowed][0] : undefined;
  for (const draft of pool.drafts ?? []) {
    if (typeof draft?.id !== 'string' || !draft.id.length || !Array.isArray(draft.blocks)) continue;
    const brand = typeof draft.pkg === 'string' && draft.pkg ? draft.pkg : fallbackBrand;
    if (!brand || !allowed.has(brand)) continue;
    const list = byPalette.get(brand) ?? [];
    list.push(draft);
    byPalette.set(brand, list);
  }
}

/**
 * The site's drafts for the corner menu (PREVIEW_DRAFTS_PATH): every palette of the site, as its
 * public pool says — for a browser that may look; nobody else is told.
 */
export async function serveDrafts(
  ...args: [request: Request, providers: readonly IStoreConnector[], secret: string | null | undefined, fetchImpl?: typeof fetch, projectId?: string | null]
): Promise<Response> {
  const [request, providers, secret, fetchImpl = fetch, projectId] = args;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  if (!secret || !(await mayLook(request, ANY_LOOK, secret, undefined, projectId))) return json(403, { error: { code: 'NO_LOOK', message: 'a link with its key first' } });
  const known = [...new Set(providers.flatMap((p) => (p.palettes?.length ? p.palettes : (p.source ? [p.source] : []))))];
  const hostEntries = new Map<string, { readonly base: string; readonly allowed: Set<string> }>();
  for (const p of providers) {
    if (!p.source || p.store !== 'public-code') continue;
    const base = publicBaseOf(providers, p.source);
    if (!base) continue;
    const normBase = base.endsWith('/') ? base : `${base}/`;
    const entry = hostEntries.get(normBase) ?? { base: normBase, allowed: new Set<string>() };
    for (const brand of p.palettes?.length ? p.palettes : [p.source]) entry.allowed.add(brand);
    hostEntries.set(normBase, entry);
  }
  const byPalette = new Map<string, IShownDraft[]>();
  await Promise.all([...hostEntries.values()].map(async ({ base, allowed }) => {
    try {
      const res = await fetchImpl(`${base}drafts/pool.json`);
      if (!res.ok) {
        await res.body?.cancel();
        return;
      }
      collectPoolDrafts((await res.json()) as { drafts?: IShownDraft[] }, allowed, byPalette);
    } catch {
      // fallback: unreachable palette pool is omitted from the drafts menu
    }
  }));
  const palettes = [...byPalette.entries()].map(([palette, drafts]) => ({ palette, drafts }));
  return json(200, { palettes, known });
}
