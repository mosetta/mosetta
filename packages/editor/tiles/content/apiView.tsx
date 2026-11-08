// THE SITE'S ADDRESSES — its API (`/workbench/api`): routes of the site that answer with server code
// instead of a page. Two kinds:
//   - an assistant's CONNECTOR (MCP): the tools on it are actions of the site's modules that offer
//     themselves as tools (the editor's own content tools among them), called as the person the
//     assistant signed in as — the address is what a person pastes into Claude's "Add connector";
//   - a HANDLER of the site's code: the request comes to it whole and it answers itself — a webhook,
//     a feed, a protocol of its own.
// What the site's modules offer the runner asks the modules themselves (`GET /api/server-action/`);
// an address is kept and published like a page (its storage name, its route, its revisions), so
// an address and a page never take one route. A palette's handler or tool is "installed" from the
// palettes view: it comes here with `?install=<module>/<name>&as=handler|tool`.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useComponent } from '@mosetta/react';
import { fullServerTileId, serverActionRoute } from '@mosetta/server-action/core';
import type { IDescribedAction, IDescribedHandler } from '@mosetta/server-action/core';
import { ENTITY_NAME_RE, MCP_ENDPOINT_REFERENCE } from '@mosetta/content';
import type { IBlueprintNodeDoc, IPageDoc } from '@mosetta/content';
import { Composer } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import { createPageDraftToken, createPageToken, deletePageToken, listPagesToken, loadPageToken, publishPageToken, savePageDraftToken } from './contentCommon';
import type { IPageListEntry } from './contentCommon';
import { basePathOf, pathOfView } from '../workbench/workbenchAddress';
import './apiView.css';

/** the address parameters: the address opened, and what a palette asked to install */
export const ADDRESS_PARAM = 'address';
export const INSTALL_PARAM = 'install';
export const INSTALL_AS_PARAM = 'as';

/** a module of the site with what it offers, as the runner heard it from the module */
export interface IOfferingModule {
  readonly module: string;
  readonly actions: readonly IDescribedAction[];
  readonly handlers: readonly IDescribedHandler[];
  /** the module could not say (built before modules could describe themselves) */
  readonly unknown?: boolean;
}

/** a module's palette and name, read off its full id: `_ns_shop_t_server_n_orders_v_1_2_0` */
export function moduleParts(module: string): { palette: string; name: string; version: string } {
  const parts = /^_ns_(.+?)_t_server_n_(.+?)_v_(.+)$/.exec(module);
  return parts ? { palette: parts[1], name: parts[2], version: parts[3].replace(/_/g, '.') } : { palette: '?', name: module, version: '' };
}

/** what the site's modules offer — read once per view, read again on demand */
export function useSiteOffers(): { modules: readonly IOfferingModule[] | null; failed: string | null; reload: () => void } {
  const [modules, setModules] = useState<readonly IOfferingModule[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    fetch('/api/server-action/', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`the site answered ${res.status}`);
        const body = await res.json() as { modules?: IOfferingModule[] };
        if (live) setModules(body.modules ?? []);
      })
      .catch((e: unknown) => {
        if (live) setFailed(String((e as Error)?.message ?? e));
      });
    return () => {
      live = false;
    };
  }, [round]);
  return { modules, failed, reload: useCallback(() => setRound((n) => n + 1), []) };
}

/** a tool a module offers, with the module it is of */
interface IOfferedTool {
  readonly module: string;
  readonly action: IDescribedAction;
}

/** a handler a module offers, with the module it is of */
interface IOfferedHandler {
  readonly module: string;
  readonly handler: IDescribedHandler;
}

const toolsOffered = (modules: readonly IOfferingModule[]): IOfferedTool[] => modules.flatMap((m) => m.actions.filter((a) => a.tool).map((action) => ({ module: m.module, action })));

const handlersOffered = (modules: readonly IOfferingModule[]): IOfferedHandler[] => modules.flatMap((m) => m.handlers.map((handler) => ({ module: m.module, handler })));

/** the editor's own content tools: what a first assistant's address starts with */
const isContentTool = (tool: IOfferedTool): boolean => moduleParts(tool.module).name === 'content';

/** a storage name for an address at a route: `/hooks/stripe` → `hooksStripe`, never one taken */
export function addressNameOf(route: string, taken: ReadonlySet<string>): string {
  const words = route.split(/[^A-Za-z0-9]+/).filter(Boolean);
  let name = words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join('') || 'address';
  if (!/^[a-z]/.test(name)) name = `api${name}`;
  name = name.slice(0, 40);
  if (!ENTITY_NAME_RE.test(name)) name = 'address';
  let candidate = name;
  for (let n = 2; taken.has(candidate); n++) candidate = `${name}${n}`;
  return candidate;
}

/** a route an address may take: the site's own, a path */
export function routeProblem(route: string): string | null {
  if (!route.startsWith('/')) return 'A route starts with /';
  if (/\s/.test(route)) return 'A route has no spaces';
  const lower = route.toLowerCase();
  if (lower === '/__mosetta__' || lower.startsWith('/__mosetta__/') || lower.startsWith('/api/server-action')) return 'This route belongs to the site\'s host';
  return null;
}

/** one of the content module's actions, called from this block — its structured answer */
type TCall = <T>(action: string, input: unknown) => Promise<{ ok: true } & T>;

function useContentCall(): TCall {
  const { reference } = useComponent();
  const module = fullServerTileId({ namespace: reference.namespace, version: reference.version, name: 'content' });
  return useCallback(async <T, >(action: string, input: unknown) => {
    const res = await fetch(serverActionRoute(module, action), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), credentials: 'same-origin' });
    const body = await res.json().catch(() => null) as ({ ok?: boolean; message?: string; issues?: string[]; error?: { code?: string; message?: string } } & T) | null;
    if (!res.ok || !body) throw new Error(body?.error?.message ?? body?.error?.code ?? `the site answered ${res.status}`);
    if (body.ok === false) throw new Error(body.issues?.length ? body.issues.join('; ') : body.message ?? 'refused');
    return body as { ok: true } & T;
  }, [module]);
}

/** the address in the browser's bar: shallow, Back finds it again */
function setParams(params: Record<string, string | null>): void {
  const url = new URL(window.location.href);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
  }
  window.history.pushState(window.history.state, '', url);
}

const readParam = (name: string): string | null => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(name));

/** what a tool node of an MCP address names */
const toolNodeOf = (id: string, tool: IOfferedTool): IBlueprintNodeDoc => ({ id, reference: tool.module, settings: { action: tool.action.name }, children: [] });

/** a node id not on the page yet */
const freshId = (prefix: string, taken: ReadonlySet<string>): string => {
  let id = prefix.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || 'tool';
  for (let n = 2; taken.has(id); n++) id = `${prefix}-${n}`;
  return id;
};

function CopyField({ value, testId }: { value: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="api-view__copy">
      <code className="api-view__url"
            data-test-id={testId}>{value}</code>
      <button type="button"
              className="api-view__button"
              onClick={() => {
                void navigator.clipboard?.writeText(value).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

interface IAddressListed {
  readonly name: string;
  readonly kind: 'handler' | 'mcp';
  readonly route: string | null;
  readonly live: number | null;
  readonly drafts: number;
}

const listedOf = (entries: readonly IPageListEntry[]): IAddressListed[] => entries
  .filter((e) => e.meta.endpoint)
  .map((e) => ({ name: e.name, kind: e.meta.endpoint!, route: e.livePattern ?? e.drafts[0]?.pattern ?? null, live: e.meta.live, drafts: e.drafts.length }))
  .sort((a, b) => (a.route ?? '').localeCompare(b.route ?? ''));

function ToolPicker({ tools, picked, disabled, onChange }: { tools: readonly IOfferedTool[]; picked: ReadonlySet<string>; disabled: boolean; onChange: (next: ReadonlySet<string>) => void }) {
  const byPalette = useMemo(() => {
    const groups = new Map<string, IOfferedTool[]>();
    for (const tool of tools) {
      const { palette } = moduleParts(tool.module);
      groups.set(palette, [...groups.get(palette) ?? [], tool]);
    }
    return [...groups.entries()];
  }, [tools]);
  if (!tools.length) return <p className="api-view__hint">None of the site's palettes offers a tool yet.</p>;
  return (
    <div className="api-view__field"
         data-test-id="api-tool-picker">
      <span className="api-view__label">Tools</span>
      {byPalette.map(([palette, group]) => (
        <div key={palette}
             className="api-view__tool-group">
          <span className="api-view__tool-palette">{palette}</span>
          {group.map((tool) => {
            const key = `${tool.module}/${tool.action.name}`;
            return (
              <label key={key}
                     className="api-view__tool">
                <input type="checkbox"
                       data-test-id={`api-tool-${tool.action.tool ?? tool.action.name}`}
                       checked={picked.has(key)}
                       disabled={disabled}
                       onChange={(e) => {
                         const next = new Set(picked);
                         if (e.target.checked) next.add(key);
                         else next.delete(key);
                         onChange(next);
                       }} />
                <span className="api-view__tool-name">{tool.action.tool ?? tool.action.name}</span>
                {tool.action.readOnly ? <span className="api-view__badge">reads</span> : null}
                <span className="api-view__tool-about">{tool.action.description}</span>
              </label>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// ---- a new address ----

interface INewAddressProps {
  readonly offers: readonly IOfferingModule[];
  readonly taken: ReadonlySet<string>;
  readonly hasMcp: boolean;
  /** what a palette asked to install */
  readonly install: { readonly module: string; readonly name: string; readonly as: 'handler' | 'tool' } | null;
  readonly onCreated: (name: string) => void;
  readonly onCancel: () => void;
}

function NewAddress({ offers, taken, hasMcp, install, onCreated, onCancel }: INewAddressProps) {
  const call = useContentCall();
  const handlers = handlersOffered(offers);
  const tools = toolsOffered(offers);
  const installedHandler = install?.as === 'handler' ? handlers.find((h) => h.module === install.module && h.handler.name === install.name) ?? null : null;
  const [kind, setKind] = useState<'mcp' | 'handler'>(installedHandler || (hasMcp && !install) ? 'handler' : 'mcp');
  const [handlerKey, setHandlerKey] = useState(installedHandler ? `${installedHandler.module}/${installedHandler.handler.name}` : handlers[0] ? `${handlers[0].module}/${handlers[0].handler.name}` : '');
  const chosenHandler = handlers.find((h) => `${h.module}/${h.handler.name}` === handlerKey) ?? null;
  const [route, setRoute] = useState(installedHandler?.handler.route ?? (hasMcp ? '' : '/mcp'));
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(tools
    .filter((t) => (install?.as === 'tool' ? t.module === install.module && t.action.name === install.name : isContentTool(t)))
    .map((t) => `${t.module}/${t.action.name}`)));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const routeIssue = route ? routeProblem(route) : 'Name the route';
  const ready = !routeIssue && (kind === 'mcp' ? picked.size > 0 : chosenHandler !== null);

  const create = async () => {
    setBusy(true);
    setProblem(null);
    const name = addressNameOf(route, taken);
    const page: IPageDoc = kind === 'mcp'
      ? {
        id: name,
        reference: MCP_ENDPOINT_REFERENCE,
        pattern: route,
        endpoint: { kind: 'mcp' },
        settings: { ...(title.trim() ? { title: title.trim() } : {}), ...(instructions.trim() ? { instructions: instructions.trim() } : {}) },
        children: tools.filter((t) => picked.has(`${t.module}/${t.action.name}`)).map((t, i, all) => toolNodeOf(freshId(t.action.tool ?? t.action.name, new Set(all.slice(0, i).map((x) => x.action.tool ?? x.action.name))), t)),
      }
      : { id: name, reference: chosenHandler!.module, pattern: route, endpoint: { kind: 'handler', handler: chosenHandler!.handler.name }, children: [] };
    try {
      const { draftId } = await call<{ draftId: string }>(createPageToken.actionName, { name, page });
      await call(publishPageToken.actionName, { name, draftId, title: 'Created in the API' });
      onCreated(name);
    } catch (e) {
      setProblem(String((e as Error)?.message ?? e));
      setBusy(false);
    }
  };

  return (
    <section className={`api-view__pane${busy ? ' api-view__pane--busy' : ''}`}
             data-test-id="api-new"
             aria-busy={busy}>
      <h2 className="api-view__title">A new address</h2>
      <fieldset className="api-view__kinds"
                disabled={busy}>
        <label className={`api-view__kind${kind === 'mcp' ? ' api-view__kind--on' : ''}`}>
          <input type="radio"
                 name="api-kind"
                 data-test-id="api-new-kind-mcp"
                 checked={kind === 'mcp'}
                 onChange={() => setKind('mcp')} />
          <span className="api-view__kind-name">A connector for assistants (MCP)</span>
          <span className="api-view__kind-about">Claude and other assistants connect here and use the tools you put on it, as the person who signed in.</span>
        </label>
        <label className={`api-view__kind${kind === 'handler' ? ' api-view__kind--on' : ''}`}>
          <input type="radio"
                 name="api-kind"
                 data-test-id="api-new-kind-handler"
                 checked={kind === 'handler'}
                 disabled={!handlers.length}
                 onChange={() => setKind('handler')} />
          <span className="api-view__kind-name">A handler of the site's code</span>
          <span className="api-view__kind-about">{handlers.length ? 'A webhook, a feed, anything the site\'s code answers by itself.' : 'None of the site\'s palettes offers a handler yet.'}</span>
        </label>
      </fieldset>

      <label className="api-view__field">
        <span className="api-view__label">Route</span>
        <input className="api-view__input"
               data-test-id="api-new-route"
               value={route}
               placeholder={kind === 'mcp' ? '/mcp' : '/hooks/payments'}
               disabled={busy}
               onChange={(e) => setRoute(e.target.value.trim())} />
        {route && routeIssue ? <span className="api-view__hint api-view__hint--bad">{routeIssue}</span> : null}
      </label>

      {kind === 'handler' ? (
        <label className="api-view__field">
          <span className="api-view__label">What answers there</span>
          <select className="api-view__input"
                  data-test-id="api-new-handler"
                  value={handlerKey}
                  disabled={busy}
                  onChange={(e) => {
                    setHandlerKey(e.target.value);
                    const next = handlers.find((h) => `${h.module}/${h.handler.name}` === e.target.value);
                    if (next?.handler.route && !route) setRoute(next.handler.route);
                  }}>
            {handlers.map((h) => {
              const parts = moduleParts(h.module);
              return (
                <option key={`${h.module}/${h.handler.name}`}
                        value={`${h.module}/${h.handler.name}`}>{`${parts.palette} · ${parts.name} · ${h.handler.name}${h.handler.description ? ` — ${h.handler.description}` : ''}`}</option>
              );
            })}
          </select>
        </label>
      ) : (
        <>
          <label className="api-view__field">
            <span className="api-view__label">Name in the assistant</span>
            <input className="api-view__input"
                   data-test-id="api-new-title"
                   value={title}
                   placeholder={typeof window === 'undefined' ? '' : window.location.hostname}
                   disabled={busy}
                   onChange={(e) => setTitle(e.target.value)} />
          </label>
          <div className="api-view__field">
            <span className="api-view__label">What the assistant is told about the site</span>
            <Composer size="roomy"
                      rows={3}
                      maxHeight={200}
                      maxLength={4000}
                      testId="api-new-instructions"
                      placeholder="Optional: what the site is, what to be careful with"
                      value={instructions}
                      disabled={busy}
                      onChange={setInstructions} />
          </div>
          <ToolPicker tools={tools}
                      picked={picked}
                      disabled={busy}
                      onChange={setPicked} />
        </>
      )}

      {problem ? <p className="api-view__problem"
                    role="alert">{problem}</p> : null}
      <div className="api-view__actions">
        <button type="button"
                className="api-view__button api-view__button--main"
                data-test-id="api-new-create"
                disabled={!ready || busy}
                onClick={() => void create()}>{busy ? 'Publishing…' : 'Create and publish'}</button>
        <button type="button"
                className="api-view__button"
                disabled={busy}
                onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

// ---- one address ----

interface IAddressProps {
  readonly listed: IAddressListed;
  readonly offers: readonly IOfferingModule[];
  readonly install: INewAddressProps['install'];
  readonly onChanged: () => void;
  readonly onDeleted: () => void;
}

function Address({ listed, offers, install, onChanged, onDeleted }: IAddressProps) {
  const call = useContentCall();
  const [doc, setDoc] = useState<IPageDoc | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [deleting, setDeleting] = useState(false);
  const tools = toolsOffered(offers);

  useEffect(() => {
    let live = true;
    setDoc(null);
    setPicked(null);
    call<{ page: { doc: IPageDoc } }>(loadPageToken.actionName, { name: listed.name })
      .then(({ page }) => {
        if (!live) return;
        setDoc(page.doc);
        const held = new Set((page.doc.children ?? []).map((c) => `${c.reference}/${String((c.settings as { action?: unknown } | undefined)?.action)}`));
        if (install?.as === 'tool') held.add(`${install.module}/${install.name}`);
        setPicked(held);
      })
      .catch((e: unknown) => live && setFailed(String((e as Error)?.message ?? e)));
    return () => {
      live = false;
    };
  }, [listed.name, listed.live]);

  const url = typeof window === 'undefined' || !listed.route ? '' : `${window.location.origin}${listed.route}`;
  const mcp = listed.kind === 'mcp';
  const held = useMemo(() => new Set((doc?.children ?? []).map((c) => `${c.reference}/${String((c.settings as { action?: unknown } | undefined)?.action)}`)), [doc]);
  const changed = picked !== null && (picked.size !== held.size || [...picked].some((k) => !held.has(k)));

  /** the address as published, changed — a draft of it saved and published at once */
  const publishTools = async () => {
    if (!doc || !picked) return;
    setBusy(true);
    setProblem(null);
    try {
      const { draftId, page } = await call<{ draftId: string; page: IPageDoc & { seq?: number } }>(createPageDraftToken.actionName, { name: listed.name });
      const kept = (page.children ?? []).filter((c) => picked.has(`${c.reference}/${String((c.settings as { action?: unknown } | undefined)?.action)}`));
      const keptKeys = new Set(kept.map((c) => `${c.reference}/${String((c.settings as { action?: unknown } | undefined)?.action)}`));
      const ids = new Set(kept.map((c) => c.id));
      const added = tools.filter((t) => picked.has(`${t.module}/${t.action.name}`) && !keptKeys.has(`${t.module}/${t.action.name}`)).map((t) => {
        const id = freshId(t.action.tool ?? t.action.name, ids);
        ids.add(id);
        return toolNodeOf(id, t);
      });
      await call(savePageDraftToken.actionName, { name: listed.name, draftId, page: { ...page, seq: (page.seq ?? 1) + 1, children: [...kept, ...added] } });
      await call(publishPageToken.actionName, { name: listed.name, draftId, title: 'Tools changed in the API' });
      onChanged();
    } catch (e) {
      setProblem(String((e as Error)?.message ?? e));
    }
    setBusy(false);
  };

  const remove = async () => {
    setBusy(true);
    try {
      await call(deletePageToken.actionName, { name: listed.name });
      onDeleted();
    } catch (e) {
      setProblem(String((e as Error)?.message ?? e));
      setBusy(false);
    }
  };

  if (failed) return <section className="api-view__pane"><p className="api-view__problem">{failed}</p></section>;
  if (!doc) return <section className="api-view__pane api-view__pane--note">Reading the address…</section>;
  const target = !mcp ? moduleParts(doc.reference) : null;
  const unknownTools = (doc.children ?? []).filter((c) => !tools.some((t) => t.module === c.reference && t.action.name === (c.settings as { action?: unknown } | undefined)?.action));
  return (
    <section className={`api-view__pane${busy ? ' api-view__pane--busy' : ''}`}
             data-test-id="api-address"
             data-address={listed.name}
             aria-busy={busy}>
      <div className="api-view__head">
        <h2 className="api-view__title">{listed.route}</h2>
        <span className={`api-view__badge api-view__badge--${listed.kind}`}>{mcp ? 'MCP' : 'Handler'}</span>
        <span className="api-view__status">{listed.live ? `Live · revision ${listed.live}` : 'Not published'}</span>
      </div>
      {url ? <CopyField value={url}
                        testId="api-address-url" /> : null}

      {mcp ? (
        <>
          <p className="api-view__lead">An assistant connects here and uses these tools as the person who signs in — each tool decides by itself what that person may do.</p>
          <details className="api-view__connect"
                   open={!listed.live || listed.live === 1}>
            <summary>How to connect an assistant</summary>
            <ol>
              <li><b>Claude</b> (claude.ai or the app): Settings → Connectors → Add custom connector, paste the address above. Claude opens this site to sign in; allow it.</li>
              <li><b>Claude Code</b>: <code>{`claude mcp add --transport http ${listed.name} ${url}`}</code>, then <code>/mcp</code> to sign in.</li>
              <li>Any other MCP client: the address speaks MCP over HTTP and signs in with OAuth.</li>
            </ol>
          </details>
          {picked ? <ToolPicker tools={tools}
                                picked={picked}
                                disabled={busy}
                                onChange={setPicked} /> : null}
          {unknownTools.length ? (
            <p className="api-view__hint">{`${unknownTools.length} tool${unknownTools.length === 1 ? '' : 's'} on this address ${unknownTools.length === 1 ? 'is' : 'are'} not offered by the site's modules now (a palette disconnected or changed) — the assistant does not see ${unknownTools.length === 1 ? 'it' : 'them'}.`}</p>
          ) : null}
        </>
      ) : (
        <p className="api-view__lead">
          {`Answered by ${target!.name}.${doc.endpoint?.handler ?? ''} of the palette ${target!.palette} (version ${target!.version}): the request comes to it whole, and it answers by itself.`}
        </p>
      )}

      {problem ? <p className="api-view__problem"
                    role="alert">{problem}</p> : null}
      <div className="api-view__actions">
        {mcp ? (
          <button type="button"
                  className="api-view__button api-view__button--main"
                  data-test-id="api-address-publish"
                  disabled={!changed || busy}
                  onClick={() => void publishTools()}>{busy ? 'Publishing…' : 'Publish the tools'}</button>
        ) : null}
        {deleting ? (
          <>
            <span className="api-view__hint">{`Delete ${listed.route}? Whoever calls it gets “gone”.`}</span>
            <button type="button"
                    className="api-view__button api-view__button--danger"
                    data-test-id="api-address-delete-confirm"
                    disabled={busy}
                    onClick={() => void remove()}>Delete</button>
            <button type="button"
                    className="api-view__button"
                    onClick={() => setDeleting(false)}>Keep it</button>
          </>
        ) : (
          <button type="button"
                  className="api-view__button"
                  data-test-id="api-address-delete"
                  disabled={busy}
                  onClick={() => setDeleting(true)}>Delete…</button>
        )}
      </div>
    </section>
  );
}

// ---- the view ----

export function ApiView() {
  const call = useContentCall();
  const offers = useSiteOffers();
  const [entries, setEntries] = useState<readonly IPageListEntry[] | null>(null);
  const [listFailed, setListFailed] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [opened, setOpened] = useState<string | null>(() => readParam(ADDRESS_PARAM));
  const [creating, setCreating] = useState(false);
  const installAsked = readParam(INSTALL_PARAM);
  const [install, setInstall] = useState<INewAddressProps['install']>(() => {
    const [module, name] = (installAsked ?? '').split('/');
    const as = readParam(INSTALL_AS_PARAM);
    return module && name && (as === 'handler' || as === 'tool') ? { module, name, as } : null;
  });

  useEffect(() => {
    let live = true;
    call<{ pages: IPageListEntry[] }>(listPagesToken.actionName, { kind: 'pages' })
      .then(({ pages }) => live && setEntries(pages))
      .catch((e: unknown) => live && setListFailed(String((e as Error)?.message ?? e)));
    return () => {
      live = false;
    };
  }, [round]);
  useEffect(() => {
    const follow = () => setOpened(readParam(ADDRESS_PARAM));
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);

  const addresses = useMemo(() => (entries ? listedOf(entries) : []), [entries]);
  const taken = useMemo(() => new Set((entries ?? []).map((e) => e.name)), [entries]);
  const firstMcp = addresses.find((a) => a.kind === 'mcp') ?? null;
  // what a palette asked to install decides what opens: a tool goes onto the site's first
  // assistant's address (a new one when there is none), a handler gets a new address
  useEffect(() => {
    if (!install || !entries) return;
    if (install.as === 'tool' && firstMcp) {
      setOpened(firstMcp.name);
      setCreating(false);
    } else {
      setCreating(true);
    }
  }, [install, entries]);
  const open = (name: string | null) => {
    setParams({ [ADDRESS_PARAM]: name, [INSTALL_PARAM]: null, [INSTALL_AS_PARAM]: null });
    setInstall(null);
    setCreating(false);
    setOpened(name);
  };
  const shown = addresses.find((a) => a.name === opened) ?? (creating ? null : addresses[0] ?? null);
  const loading = entries === null || offers.modules === null;

  return (
    <div className="api-view"
         data-test-id="api-view">
      <div className="api-view__header">
        <div>
          <h1 className="api-view__heading">API</h1>
          <p className="api-view__intro">Addresses of the site that answer with its code instead of a page: a connector for assistants (MCP), a webhook, a feed. Each is published like a page and lives at its own route.</p>
        </div>
        <button type="button"
                className="api-view__button api-view__button--main"
                data-test-id="api-new-open"
                disabled={loading}
                onClick={() => {
                  setInstall(null);
                  setCreating(true);
                }}>New address</button>
      </div>
      {listFailed || offers.failed ? <p className="api-view__problem">{`Could not read the site's addresses: ${listFailed ?? offers.failed}`}</p> : null}
      {loading && !listFailed && !offers.failed ? <p className="api-view__note">Reading the site's addresses…</p> : null}
      {!loading ? (
        <div className="api-view__body">
          <ul className="api-view__list"
              data-test-id="api-list">
            {addresses.map((a) => (
              <li key={a.name}>
                <button type="button"
                        className={`api-view__item${shown?.name === a.name && !creating ? ' api-view__item--on' : ''}`}
                        data-test-id="api-item"
                        data-address={a.name}
                        onClick={() => open(a.name)}>
                  <span className="api-view__item-route">{a.route ?? a.name}</span>
                  <span className="api-view__item-meta">{`${a.kind === 'mcp' ? 'MCP' : 'Handler'} · ${a.live ? 'live' : 'not published'}`}</span>
                </button>
              </li>
            ))}
            {!addresses.length ? <li className="api-view__empty">No addresses yet. Start with a connector for assistants: Claude then works with this site's pages through it.</li> : null}
          </ul>
          {creating || !shown ? (
            <NewAddress key={`${install?.module ?? ''}/${install?.name ?? ''}`}
                        offers={offers.modules!}
                        taken={taken}
                        hasMcp={firstMcp !== null}
                        install={install}
                        onCreated={(name) => {
                          open(name);
                          setRound((n) => n + 1);
                        }}
                        onCancel={() => open(null)} />
          ) : (
            <Address key={shown.name}
                     listed={shown}
                     offers={offers.modules!}
                     install={install && install.as === 'tool' && shown.kind === 'mcp' ? install : null}
                     onChanged={() => setRound((n) => n + 1)}
                     onDeleted={() => {
                       open(null);
                       setRound((n) => n + 1);
                     }} />
          )}
        </div>
      ) : null}
    </div>
  );
}

/** where a palette's handler or tool is installed: the API view, asked to */
const installHref = (module: string, name: string, as: 'handler' | 'tool'): string => {
  const base = basePathOf(null, typeof window === 'undefined' ? '/workbench' : window.location.pathname);
  const params = new URLSearchParams({ [INSTALL_PARAM]: `${module}/${name}`, [INSTALL_AS_PARAM]: as });
  return `${pathOfView(base, { view: 'api' }).pathname}?${params.toString()}`;
};

/**
 * What a palette's server code offers the site — its handlers and its tools — shown in the
 * palette's page with a way to put each to use: Install takes it to the site's API.
 */
export function PaletteOffers({ namespace }: { namespace: string }) {
  const { modules } = useSiteOffers();
  const own = (modules ?? []).filter((m) => moduleParts(m.module).palette === namespace);
  const handlers = handlersOffered(own);
  const tools = toolsOffered(own);
  if (!handlers.length && !tools.length) return null;
  return (
    <section className="api-offers"
             data-test-id="palette-offers">
      <h2 className="api-offers__title">Server code</h2>
      <p className="api-offers__lead">What this palette's code can answer for the site: put a handler at an address, or a tool on a connector for assistants.</p>
      <ul className="api-offers__list">
        {handlers.map((h) => (
          <li key={`${h.module}/h/${h.handler.name}`}
              className="api-offers__item">
            <span className="api-view__badge api-view__badge--handler">Handler</span>
            <span className="api-offers__name">{`${moduleParts(h.module).name}.${h.handler.name}`}</span>
            <span className="api-offers__about">{h.handler.description}</span>
            <Link className="api-offers__install"
                  data-test-id={`palette-offer-install-${h.handler.name}`}
                  href={installHref(h.module, h.handler.name, 'handler')}>Install</Link>
          </li>
        ))}
        {tools.map((t) => (
          <li key={`${t.module}/t/${t.action.name}`}
              className="api-offers__item">
            <span className="api-view__badge api-view__badge--mcp">Tool</span>
            <span className="api-offers__name">{t.action.tool ?? t.action.name}</span>
            <span className="api-offers__about">{t.action.description}</span>
            <Link className="api-offers__install"
                  data-test-id={`palette-offer-install-${t.action.tool ?? t.action.name}`}
                  href={installHref(t.module, t.action.name, 'tool')}>Install</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
