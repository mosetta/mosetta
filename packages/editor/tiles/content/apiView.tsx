// THE SITE'S ADDRESSES — its API (`/workbench/api`): routes of the site that answer with a HANDLER of
// one of its palettes instead of a page — an assistant's connector (the editor's own `mcp` handler), a
// webhook, a feed. An address is kept and published like a page (its storage name, its route, its
// revisions), so an address and a page never take one route; its root's settings are what the address
// sets for its handler, as a block's settings are its placement's. Their form is the handler tile's
// editor side — its `Endpoint()` — mounted the way a block's form is; a tile without one gets a form
// drawn from the handler's settings schema.
//
// What the site's palettes offer (handlers, tools) the site lists from its catalog
// (`GET /api/server-action/`). A palette's handler or tool is "installed" from the palettes view: it
// comes here with `?install=<module>/<name>&as=handler|tool`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, SETTINGS_DRAFT_TOKEN, useComponent } from '@mosetta/react';
import type { ISettingsDraftContract } from '@mosetta/react';
import { DiContainer } from '@mosetta/di';
import { fullServerTileId, serverActionRoute } from '@mosetta/server-action/core';
import type { IDescribedAction, IDescribedHandler } from '@mosetta/server-action/core';
import { ENTITY_NAME_RE } from '@mosetta/content';
import type { ICatalogEntry, IPageDoc } from '@mosetta/content';
import { Composer } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import { createPageDraftToken, createPageToken, deletePageToken, listComponentsToken, listPagesToken, loadPageToken, publishPageToken, savePageDraftToken } from './contentCommon';
import type { IPageListEntry } from './contentCommon';
import { basePathOf, pathOfView } from '../workbench/workbenchAddress';
import { formRootOf } from './formRoot';
import { hostFallbackOf, hostedPage } from './mountedTree';
import { useMountedTree } from './useMountedTree';
import './apiView.css';

/** the address parameters: the address opened, and what a palette asked to install */
export const ADDRESS_PARAM = 'address';
export const INSTALL_PARAM = 'install';
export const INSTALL_AS_PARAM = 'as';

/** a module of the site with what it offers, as the site lists it */
export interface IOfferingModule {
  readonly module: string;
  readonly actions: readonly IDescribedAction[];
  readonly handlers: readonly IDescribedHandler[];
}

/** a module's palette and name, read off its full id: `_ns_shop_t_server_n_orders_v_1_2_0` */
export function moduleParts(module: string): { palette: string; name: string; version: string } {
  const parts = /^_ns_(.+?)_t_server_n_(.+?)_v_(.+)$/.exec(module);
  return parts ? { palette: parts[1], name: parts[2], version: parts[3].replace(/_/g, '.') } : { palette: '?', name: module, version: '' };
}

/** what the site's palettes offer — read once per view */
export function useSiteOffers(): { modules: readonly IOfferingModule[] | null; failed: string | null } {
  const [modules, setModules] = useState<readonly IOfferingModule[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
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
  }, []);
  return { modules, failed };
}

/** a handler a module offers, with the module it is of */
export interface IOfferedHandler {
  readonly module: string;
  readonly handler: IDescribedHandler;
}

/** an assistant's connector: the handler speaks MCP (the editor's own, or any handler called so) */
const isConnector = (handler: { readonly name: string }): boolean => handler.name === 'mcp';

/** every handler the site's palettes offer — the connectors for assistants first */
const handlersOffered = (modules: readonly IOfferingModule[]): IOfferedHandler[] => modules
  .flatMap((m) => m.handlers.map((handler) => ({ module: m.module, handler })))
  .sort((a, b) => Number(isConnector(b.handler)) - Number(isConnector(a.handler)));

const keyOf = (offered: { module: string; handler: { name: string } }): string => `${offered.module}/${offered.handler.name}`;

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

// ---- an address's settings: the handler tile's own form, or one drawn from its schema ----

type TSettings = Record<string, unknown>;

/** the draft an address's form edits — the store a hosted form reads through `useSettingsDraft` */
class AddressDraft implements ISettingsDraftContract<TSettings> {
  private value: TSettings;

  private readonly listeners = new Set<() => void>();

  constructor(initial: TSettings, private readonly changed: (next: TSettings) => void) {
    this.value = initial;
  }

  snapshot = (): TSettings => this.value;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  update = (patch: Partial<TSettings>): void => {
    const next: TSettings = { ...this.value };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.value = next;
    for (const listener of [...this.listeners]) listener();
    this.changed(next);
  };
}

/** what a form of an address needs of the catalog: the editor sides there are, the blocks for its root */
interface ICatalogCtx {
  readonly components: readonly ICatalogEntry[];
  readonly editors: ReadonlySet<string>;
}

/** the editor side of a handler's tile, mounted for an address (its `Endpoint`), editing `draft` */
function HostedEndpointForm({ editor, handler, components, draft }: { editor: string; handler: string; components: readonly ICatalogEntry[]; draft: AddressDraft }) {
  const self = useComponent().reference;
  const [parentDi] = useState(() => {
    const di = new DiContainer();
    di.registerValueOfToken(SETTINGS_DRAFT_TOKEN, draft);
    return di;
  });
  const spec = useMemo(() => {
    const rootReference = formRootOf(components, editor, self);
    return {
      rootReference,
      tree: hostedPage(rootReference, [{ id: `endpoint-form-${handler}`, reference: editor, settings: { placement: 'endpoint', handler }, children: [] }], hostFallbackOf(self)),
    };
  }, [editor, handler, components, self.namespace, self.version]);
  const { ref, failed } = useMountedTree(spec, parentDi);
  return (
    <div className="api-view__form"
         data-test-id="api-endpoint-form">
      {failed ? <p className="api-view__problem">Could not show this handler's form</p> : null}
      {/* the form's own application lives in it; while it loads, the element says so (css) */}
      <div ref={ref}
           className="api-view__form-host" />
    </div>
  );
}

interface ISchemaProperty {
  readonly type?: string;
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly maxLength?: number;
  readonly items?: ISchemaProperty;
}

/** a form of a handler's settings drawn from their JSON Schema: words, a choice, a flag, a set of choices */
function SchemaForm({ schema, value, onChange, disabled }: { schema: Readonly<Record<string, unknown>>; value: TSettings; onChange: (next: TSettings) => void; disabled: boolean }) {
  const properties = Object.entries((schema.properties ?? {}) as Record<string, ISchemaProperty>);
  if (!properties.length) return <p className="api-view__hint">This handler takes no settings.</p>;
  const set = (key: string, next: unknown) => {
    const out = { ...value };
    if (next === undefined || next === '') delete out[key];
    else out[key] = next;
    onChange(out);
  };
  return (
    <div className="api-view__form"
         data-test-id="api-schema-form">
      {properties.map(([key, property]) => {
        const label = property.description ?? key;
        const current = value[key];
        if (property.type === 'boolean') {
          return (
            <label key={key}
                   className="api-view__check">
              <input type="checkbox"
                     disabled={disabled}
                     checked={current === true}
                     onChange={(e) => set(key, e.target.checked || undefined)} />
              <span>{label}</span>
            </label>
          );
        }
        if (property.enum) {
          return (
            <label key={key}
                   className="api-view__field">
              <span className="api-view__label">{label}</span>
              <select className="api-view__input"
                      disabled={disabled}
                      value={typeof current === 'string' ? current : ''}
                      onChange={(e) => set(key, e.target.value || undefined)}>
                <option value="">—</option>
                {property.enum.map((option) => (
                  <option key={String(option)}
                          value={String(option)}>{String(option)}</option>
                ))}
              </select>
            </label>
          );
        }
        if (property.type === 'array' && property.items?.enum) {
          const held = new Set(Array.isArray(current) ? current.map(String) : []);
          return (
            <fieldset key={key}
                      className="api-view__field">
              <legend className="api-view__label">{label}</legend>
              {property.items.enum.map((option) => (
                <label key={String(option)}
                       className="api-view__check">
                  <input type="checkbox"
                         disabled={disabled}
                         checked={held.has(String(option))}
                         onChange={(e) => {
                           const next = new Set(held);
                           if (e.target.checked) next.add(String(option));
                           else next.delete(String(option));
                           set(key, next.size ? [...next] : undefined);
                         }} />
                  <span>{String(option)}</span>
                </label>
              ))}
            </fieldset>
          );
        }
        if (property.type === 'string') {
          const words = (property.maxLength ?? 0) > 200;
          return (
            <div key={key}
                 className="api-view__field">
              <span className="api-view__label">{label}</span>
              {words ? (
                <Composer size="roomy"
                          rows={3}
                          maxHeight={200}
                          maxLength={property.maxLength}
                          value={typeof current === 'string' ? current : ''}
                          disabled={disabled}
                          onChange={(next) => set(key, next)} />
              ) : (
                <input className="api-view__input"
                       disabled={disabled}
                       maxLength={property.maxLength}
                       value={typeof current === 'string' ? current : ''}
                       onChange={(e) => set(key, e.target.value)} />
              )}
            </div>
          );
        }
        return (
          <p key={key}
             className="api-view__hint">{`${label}: no field for it here`}</p>
        );
      })}
    </div>
  );
}

/** the editor side of the handler's tile, when the catalog has one */
const editorOf = (module: string, editors: ReadonlySet<string>): string | null => {
  const editor = module.replace('_t_server_', '_t_editor_');
  return editors.has(editor) ? editor : null;
};

function AddressSettings({ offered, value, onChange, disabled, catalog }: { offered: IOfferedHandler; value: TSettings; onChange: (next: TSettings) => void; disabled: boolean; catalog: ICatalogCtx }) {
  const editor = editorOf(offered.module, catalog.editors);
  // one draft per form shown — the hosted form reads and writes it; its changes reach the address
  const latest = useRef(onChange);
  latest.current = onChange;
  const [draft] = useState(() => new AddressDraft(value, (next) => latest.current(next)));
  if (editor) {
    return (
      <fieldset className="api-view__fieldset"
                disabled={disabled}>
        <HostedEndpointForm editor={editor}
                            handler={offered.handler.name}
                            components={catalog.components}
                            draft={draft} />
      </fieldset>
    );
  }
  return offered.handler.settings ? (
    <SchemaForm schema={offered.handler.settings}
                value={value}
                onChange={onChange}
                disabled={disabled} />
  ) : <p className="api-view__hint">This handler takes no settings.</p>;
}

function useCatalogCtx(): ICatalogCtx | null {
  const call = useContentCall();
  const [ctx, setCtx] = useState<ICatalogCtx | null>(null);
  useEffect(() => {
    let live = true;
    call<{ components: ICatalogEntry[] }>(listComponentsToken.actionName, { types: ['component', 'editor'] })
      .then(({ components }) => live && setCtx({ components, editors: new Set(components.filter((c) => c.reference.type === 'editor').map((c) => c.id)) }))
      .catch(() => live && setCtx({ components: [], editors: new Set() }));
    return () => {
      live = false;
    };
  }, []);
  return ctx;
}

// ---- the addresses ----

interface IAddressListed {
  readonly name: string;
  readonly route: string | null;
  readonly live: number | null;
}

const listedOf = (entries: readonly IPageListEntry[]): IAddressListed[] => entries
  .filter((e) => e.meta.endpoint)
  .map((e) => ({ name: e.name, route: e.livePattern ?? e.drafts[0]?.pattern ?? null, live: e.meta.live }))
  .sort((a, b) => (a.route ?? '').localeCompare(b.route ?? ''));

/** the handler an address points at, among the offered ones (the same tile at any version) */
const offeredFor = (doc: IPageDoc, handlers: readonly IOfferedHandler[]): IOfferedHandler | null => {
  const at = moduleParts(doc.reference);
  return handlers.find((h) => {
    const parts = moduleParts(h.module);
    return parts.palette === at.palette && parts.name === at.name && h.handler.name === doc.endpoint?.handler;
  }) ?? null;
};

function ConnectHint({ url, name }: { url: string; name: string }) {
  return (
    <details className="api-view__connect">
      <summary>How to connect an assistant</summary>
      <ol>
        <li><b>Claude</b> (claude.ai or the app): Settings → Connectors → Add custom connector, paste the address above. Claude opens this site to sign in; allow it.</li>
        <li><b>Claude Code</b>: <code>{`claude mcp add --transport http ${name} ${url}`}</code>, then <code>/mcp</code> to sign in.</li>
        <li>Any other MCP client: the address speaks MCP over HTTP and signs in with OAuth.</li>
      </ol>
    </details>
  );
}

interface INewAddressProps {
  readonly handlers: readonly IOfferedHandler[];
  readonly catalog: ICatalogCtx;
  readonly taken: ReadonlySet<string>;
  /** what a palette asked to install */
  readonly install: { readonly module: string; readonly name: string; readonly as: 'handler' | 'tool' } | null;
  readonly onCreated: (name: string) => void;
  readonly onCancel: () => void;
}

function NewAddress({ handlers, catalog, taken, install, onCreated, onCancel }: INewAddressProps) {
  const call = useContentCall();
  const asked = install?.as === 'handler' ? handlers.find((h) => h.module === install.module && h.handler.name === install.name) : undefined;
  const first = asked ?? handlers[0];
  const [chosenKey, setChosenKey] = useState(first ? keyOf(first) : '');
  const chosen = handlers.find((h) => keyOf(h) === chosenKey) ?? null;
  const [route, setRoute] = useState(first?.handler.route ?? '');
  const [settings, setSettings] = useState<TSettings>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const routeIssue = route ? routeProblem(route) : 'Name the route';

  const create = async () => {
    if (!chosen) return;
    setBusy(true);
    setProblem(null);
    const name = addressNameOf(route, taken);
    const page: IPageDoc = { id: name, reference: chosen.module, pattern: route, endpoint: { kind: 'handler', handler: chosen.handler.name }, settings, children: [] };
    try {
      const { draftId } = await call<{ draftId: string }>(createPageToken.actionName, { name, page });
      await call(publishPageToken.actionName, { name, draftId, title: 'Created in the API' });
      onCreated(name);
    } catch (e) {
      setProblem(String((e as Error)?.message ?? e));
      setBusy(false);
    }
  };

  if (!handlers.length) {
    return <section className="api-view__pane api-view__pane--note">None of the site's palettes offers a handler yet.</section>;
  }
  return (
    <section className={`api-view__pane${busy ? ' api-view__pane--busy' : ''}`}
             data-test-id="api-new"
             aria-busy={busy}>
      <h2 className="api-view__title">A new address</h2>
      <fieldset className="api-view__kinds"
                disabled={busy}>
        {handlers.map((h) => {
          const parts = moduleParts(h.module);
          return (
            <label key={keyOf(h)}
                   className={`api-view__kind${keyOf(h) === chosenKey ? ' api-view__kind--on' : ''}`}>
              <input type="radio"
                     name="api-handler"
                     data-test-id={`api-new-handler-${parts.palette}-${parts.name}-${h.handler.name}`}
                     checked={keyOf(h) === chosenKey}
                     onChange={() => {
                       setChosenKey(keyOf(h));
                       setSettings({});
                       if (h.handler.route && !route) setRoute(h.handler.route);
                     }} />
              <span className="api-view__kind-name">{isConnector(h.handler) ? 'A connector for assistants (MCP)' : `${parts.name}.${h.handler.name}`}</span>
              <span className="api-view__kind-about">{h.handler.description || `A handler of ${parts.palette}`}</span>
            </label>
          );
        })}
      </fieldset>

      <label className="api-view__field">
        <span className="api-view__label">Route</span>
        <input className="api-view__input"
               data-test-id="api-new-route"
               value={route}
               placeholder={chosen?.handler.route ?? '/hooks/payments'}
               disabled={busy}
               onChange={(e) => setRoute(e.target.value.trim())} />
        {route && routeIssue ? <span className="api-view__hint api-view__hint--bad">{routeIssue}</span> : null}
      </label>

      {chosen ? (
        <AddressSettings key={chosenKey}
                         offered={chosen}
                         value={settings}
                         onChange={setSettings}
                         disabled={busy}
                         catalog={catalog} />
      ) : null}

      {problem ? <p className="api-view__problem"
                    role="alert">{problem}</p> : null}
      <div className="api-view__actions">
        <button type="button"
                className="api-view__button api-view__button--main"
                data-test-id="api-new-create"
                disabled={!chosen || Boolean(routeIssue) || busy}
                onClick={() => void create()}>{busy ? 'Publishing…' : 'Create and publish'}</button>
        <button type="button"
                className="api-view__button"
                disabled={busy}
                onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

interface IAddressProps {
  readonly listed: IAddressListed;
  readonly handlers: readonly IOfferedHandler[];
  readonly catalog: ICatalogCtx;
  readonly onChanged: () => void;
  readonly onDeleted: () => void;
}

function Address({ listed, handlers, catalog, onChanged, onDeleted }: IAddressProps) {
  const call = useContentCall();
  const [doc, setDoc] = useState<IPageDoc | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [settings, setSettings] = useState<TSettings | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let live = true;
    setDoc(null);
    setSettings(null);
    call<{ page: { doc: IPageDoc } }>(loadPageToken.actionName, { name: listed.name })
      .then(({ page }) => {
        if (!live) return;
        setDoc(page.doc);
        setSettings((page.doc.settings ?? {}));
      })
      .catch((e: unknown) => live && setFailed(String((e as Error)?.message ?? e)));
    return () => {
      live = false;
    };
  }, [listed.name, listed.live]);

  const url = typeof window === 'undefined' || !listed.route ? '' : `${window.location.origin}${listed.route}`;
  const changed = doc !== null && settings !== null && JSON.stringify(settings) !== JSON.stringify(doc.settings ?? {});

  /** the address as published, its settings changed — a draft of it saved and published at once */
  const publish = async () => {
    if (!settings) return;
    setBusy(true);
    setProblem(null);
    try {
      const { draftId, page } = await call<{ draftId: string; page: IPageDoc & { seq?: number } }>(createPageDraftToken.actionName, { name: listed.name });
      await call(savePageDraftToken.actionName, { name: listed.name, draftId, page: { ...page, seq: (page.seq ?? 1) + 1, settings } });
      await call(publishPageToken.actionName, { name: listed.name, draftId, title: 'Settings changed in the API' });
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
  if (!doc || !settings) return <section className="api-view__pane api-view__pane--note">Reading the address…</section>;
  const offered = offeredFor(doc, handlers);
  const parts = moduleParts(doc.reference);
  const connector = isConnector({ name: doc.endpoint?.handler ?? '' });
  return (
    <section className={`api-view__pane${busy ? ' api-view__pane--busy' : ''}`}
             data-test-id="api-address"
             data-address={listed.name}
             aria-busy={busy}>
      <div className="api-view__head">
        <h2 className="api-view__title">{listed.route}</h2>
        <span className={`api-view__badge api-view__badge--${connector ? 'mcp' : 'handler'}`}>{connector ? 'MCP' : 'Handler'}</span>
        <span className="api-view__status">{listed.live ? `Live · revision ${listed.live}` : 'Not published'}</span>
      </div>
      {url ? <CopyField value={url}
                        testId="api-address-url" /> : null}
      <p className="api-view__lead">
        {connector
          ? 'An assistant connects here and uses the tools of the site\'s palettes as the person who signs in — each tool decides by itself what that person may do.'
          : `Answered by ${parts.name}.${doc.endpoint?.handler ?? ''} of the palette ${parts.palette}: the request comes to it whole, and it answers by itself.`}
      </p>
      {connector && url ? <ConnectHint url={url}
                                       name={listed.name} /> : null}
      {offered ? (
        <AddressSettings key={`${listed.name}@${listed.live ?? 0}`}
                         offered={offered}
                         value={settings}
                         onChange={setSettings}
                         disabled={busy}
                         catalog={catalog} />
      ) : <p className="api-view__hint">{`The palette ${parts.palette} offers no handler ${doc.endpoint?.handler ?? ''} now (disconnected or changed) — the address answers nothing.`}</p>}

      {problem ? <p className="api-view__problem"
                    role="alert">{problem}</p> : null}
      <div className="api-view__actions">
        <button type="button"
                className="api-view__button api-view__button--main"
                data-test-id="api-address-publish"
                disabled={!changed || busy}
                onClick={() => void publish()}>{busy ? 'Publishing…' : 'Publish the settings'}</button>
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
  const catalog = useCatalogCtx();
  const [entries, setEntries] = useState<readonly IPageListEntry[] | null>(null);
  const [listFailed, setListFailed] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [opened, setOpened] = useState<string | null>(() => readParam(ADDRESS_PARAM));
  const [creating, setCreating] = useState(false);
  const [install, setInstall] = useState<INewAddressProps['install']>(() => {
    const [module, name] = (readParam(INSTALL_PARAM) ?? '').split('/');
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
  const handlers = useMemo(() => handlersOffered(offers.modules ?? []), [offers.modules]);
  // a handler installed from a palette opens a new address of it; a TOOL is served by the site's
  // connector — every tool of the connected palettes, unless the connector names some — so it opens
  // the connector (a new one when the site has none)
  useEffect(() => {
    if (!install || !entries || !offers.modules) return;
    if (install.as === 'tool') {
      const connector = addresses.find((a) => /mcp/i.test(a.name)) ?? null;
      if (connector) {
        setOpened(connector.name);
        setCreating(false);
        return;
      }
      const editorConnector = handlers.find((h) => isConnector(h.handler));
      if (editorConnector) setInstall({ module: editorConnector.module, name: editorConnector.handler.name, as: 'handler' });
    }
    setCreating(true);
  }, [install, entries, offers.modules]);
  const open = (name: string | null) => {
    setParams({ [ADDRESS_PARAM]: name, [INSTALL_PARAM]: null, [INSTALL_AS_PARAM]: null });
    setInstall(null);
    setCreating(false);
    setOpened(name);
  };
  const shown = addresses.find((a) => a.name === opened) ?? (creating ? null : addresses[0] ?? null);
  const loading = entries === null || offers.modules === null || catalog === null;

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
                  <span className="api-view__item-meta">{a.live ? 'live' : 'not published'}</span>
                </button>
              </li>
            ))}
            {!addresses.length ? <li className="api-view__empty">No addresses yet. Start with a connector for assistants: Claude then works with this site's pages through it.</li> : null}
          </ul>
          {creating || !shown ? (
            <NewAddress key={`${install?.module ?? ''}/${install?.name ?? ''}`}
                        handlers={handlers}
                        catalog={catalog}
                        taken={taken}
                        install={install}
                        onCreated={(name) => {
                          open(name);
                          setRound((n) => n + 1);
                        }}
                        onCancel={() => open(null)} />
          ) : (
            <Address key={shown.name}
                     listed={shown}
                     handlers={handlers}
                     catalog={catalog}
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
  const handlers = own.flatMap((m) => m.handlers.map((handler) => ({ module: m.module, handler })));
  const tools = own.flatMap((m) => m.actions.filter((a) => a.tool).map((action) => ({ module: m.module, action })));
  if (!handlers.length && !tools.length) return null;
  return (
    <section className="api-offers"
             data-test-id="palette-offers">
      <h2 className="api-offers__title">Server code</h2>
      <p className="api-offers__lead">What this palette's code can answer for the site: a handler at an address, or a tool for assistants — served by the site's connector (MCP).</p>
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
