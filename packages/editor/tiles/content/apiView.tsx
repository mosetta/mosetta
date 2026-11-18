// THE SITE'S ADDRESSES — its API (`/workbench/api`): routes of the site that answer with a HANDLER of
// one of its palettes instead of a page — whatever the palettes offer: a webhook, a feed, an
// assistant's connector (the editor palette's `mcp` handler is one such). The view knows no handler
// in particular: each says what it is (its title, its description) and brings its own form. An address is kept and published like a page (its storage name, its route, its
// revisions), so an address and a page never take one route; its root's settings are what the address
// sets for its handler, as a block's settings are its placement's. Their form is the handler tile's
// editor side — its `Endpoint()` — mounted the way a block's form is; a tile without one gets a form
// drawn from the handler's settings schema.
//
// What the site's palettes offer (handlers, tools) the site lists from its catalog
// (`GET /api/server-action/`). A palette's handler, or an action offering itself at an address, is
// "installed" from the palettes view: it comes to a new address with `?install=<module>/<name>&as=handler|action`.
//
// The list is CARDS — a route, what answers it, live or not; an address opens on a page of its own
// (`/workbench/api/<name>`, the editor page of the workbench shows it), and so does a new one
// (`/workbench/api/new`): no form shares a screen with the list.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, SETTINGS_DRAFT_TOKEN, useComponent, useRouter } from '@mosetta/react';
import type { ISettingsDraftContract } from '@mosetta/react';
import { DiContainer } from '@mosetta/di';
import { fullServerTileId, serverActionRoute } from '@mosetta/server-action/core';
import type { IDescribedAction, IDescribedHandler } from '@mosetta/server-action/core';
import { ENTITY_NAME_RE } from '@mosetta/content';
import type { ICatalogEntry, IPageDoc, IContentMutationTarget, ILoadedDraft } from '@mosetta/content';
import { Composer } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import { createPageDraftToken, createPageToken, deletePageToken, listComponentsToken, listPagesToken, loadPageToken, loadPageDraftToken, publishPageToken, savePageDraftToken } from './contentCommon';
import type { IPageListEntry } from './contentCommon';
import { basePathOf, NEW_ITEM, pathOfView } from '../workbench/workbenchAddress';
import { formRootOf } from './formRoot';
import { hostFallbackOf, hostedPage } from './mountedTree';
import { useMountedTree } from './useMountedTree';
import './apiView.css';
import './workbenchPage.css';
import { scopeHref, useSelectedScope } from '../workbench/selectedScope';

/** the address parameters: the address opened, and what a palette asked to install */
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

/**
 * What may answer at an address: a HANDLER a module offers (the request whole, a Response of its
 * own, settings of the address), or one of its ACTIONS (called as at its own route — the body its
 * input). An action that offers itself at an address says so (`offered`); any other may be bound too.
 */
export interface IOffered {
  readonly kind: 'handler' | 'action';
  readonly module: string;
  readonly name: string;
  /** what its editors call it where they pick it */
  readonly title: string;
  readonly description: string;
  /** the route it suggests */
  readonly route?: string;
  /** a handler's: what an address of it sets, as JSON Schema */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** an action's: what it takes, as JSON Schema */
  readonly input?: Readonly<Record<string, unknown>>;
  /** a handler, or an action that offers itself at an address */
  readonly offered: boolean;
}

const handlerOffered = (module: string, h: IDescribedHandler): IOffered => ({
  kind: 'handler', module, name: h.name, title: h.title ?? `${moduleParts(module).name}.${h.name}`, description: h.description,
  ...(h.route ? { route: h.route } : {}), ...(h.settings ? { settings: h.settings } : {}), offered: true,
});

const actionOffered = (module: string, a: IDescribedAction): IOffered => ({
  kind: 'action', module, name: a.name, title: `${moduleParts(module).name}.${a.name}`, description: a.description,
  ...(a.address?.route ? { route: a.address.route } : {}), input: a.input, offered: a.address !== undefined,
});

/** what the site's palettes offer at an address: every handler, every action — those offering themselves first */
const offeredOf = (modules: readonly IOfferingModule[]): IOffered[] => [
  ...modules.flatMap((m) => m.handlers.map((h) => handlerOffered(m.module, h))),
  ...modules.flatMap((m) => m.actions.map((a) => actionOffered(m.module, a))).sort((a, b) => Number(b.offered) - Number(a.offered)),
];

const keyOf = (offered: { kind: string; module: string; name: string }): string => `${offered.kind}:${offered.module}/${offered.name}`;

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
function HostedEndpointForm({ editor, handler, url, components, draft }: { editor: string; handler: string; url: string | null; components: readonly ICatalogEntry[]; draft: AddressDraft }) {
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
      tree: hostedPage(rootReference, [{ id: `endpoint-form-${handler}`, reference: editor, settings: { placement: 'endpoint', handler, ...(url ? { url } : {}) }, children: [] }], hostFallbackOf(self)),
    };
  }, [editor, handler, url, components, self.namespace, self.version]);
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

function AddressSettings({ offered, url, value, onChange, disabled, catalog }: { offered: IOffered; url: string | null; value: TSettings; onChange: (next: TSettings) => void; disabled: boolean; catalog: ICatalogCtx }) {
  const editor = offered.kind === 'handler' ? editorOf(offered.module, catalog.editors) : null;
  // one draft per form shown — the hosted form reads and writes it; its changes reach the address
  const latest = useRef(onChange);
  latest.current = onChange;
  const [draft] = useState(() => new AddressDraft(value, (next) => latest.current(next)));
  // an action takes no settings of the address: what it takes is its call's input
  if (offered.kind === 'action') {
    return (
      <div className="api-view__field">
        <span className="api-view__label">What it takes — the request's JSON body, or a GET's query</span>
        <pre className="api-view__schema"
             data-test-id="api-action-input">{JSON.stringify(offered.input ?? {}, null, 2)}</pre>
      </div>
    );
  }
  if (editor) {
    return (
      <fieldset className="api-view__fieldset"
                disabled={disabled}>
        <HostedEndpointForm editor={editor}
                            handler={offered.name}
                            url={url}
                            components={catalog.components}
                            draft={draft} />
      </fieldset>
    );
  }
  return offered.settings ? (
    <SchemaForm schema={offered.settings}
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
  readonly target: IContentMutationTarget;
  readonly route: string | null;
  readonly live: number | null;
}

const listedOf = (entries: readonly IPageListEntry[]): IAddressListed[] => entries
  .filter((e) => e.meta.endpoint)
  .map((e) => ({ name: e.name, target: e.target, route: e.livePattern ?? e.drafts[0]?.pattern ?? null, live: e.meta.live }))
  .sort((a, b) => (a.route ?? '').localeCompare(b.route ?? ''));

/** what an address answers with, among what is offered (the same tile at any version) */
const offeredFor = (doc: IPageDoc, offers: readonly IOffered[]): IOffered | null => {
  const at = moduleParts(doc.reference);
  const spec = doc.endpoint;
  const name = spec?.kind === 'action' ? spec.action : spec?.handler;
  return offers.find((o) => {
    const parts = moduleParts(o.module);
    return o.kind === spec?.kind && parts.palette === at.palette && parts.name === at.name && o.name === name;
  }) ?? null;
};

interface INewAddressProps {
  readonly offers: readonly IOffered[];
  readonly catalog: ICatalogCtx;
  readonly taken: ReadonlySet<string>;
  /** what a palette asked to install */
  readonly install: { readonly module: string; readonly name: string; readonly as: 'handler' | 'action' } | null;
  readonly onCreated: (name: string) => void;
  readonly onCancel: () => void;
}

function NewAddress({ offers, catalog, taken, install, onCreated, onCancel }: INewAddressProps) {
  const scopeId = useSelectedScope();
  const call = useContentCall();
  const asked = install ? offers.find((o) => o.kind === install.as && o.module === install.module && o.name === install.name) : undefined;
  // every action may be bound — those offering themselves are shown, the rest on asking
  const [everyAction, setEveryAction] = useState(Boolean(asked && !asked.offered));
  const shown = offers.filter((o) => o.offered || everyAction);
  const hidden = offers.length - offers.filter((o) => o.offered).length;
  const first = asked ?? shown[0];
  const [chosenKey, setChosenKey] = useState(first ? keyOf(first) : '');
  const chosen = offers.find((o) => keyOf(o) === chosenKey) ?? null;
  const [route, setRoute] = useState(first?.route ?? '');
  const [settings, setSettings] = useState<TSettings>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const routeIssue = route ? routeProblem(route) : 'Name the route';

  const create = async () => {
    if (!chosen) return;
    setBusy(true);
    setProblem(null);
    const name = addressNameOf(route, taken);
    const page: IPageDoc = chosen.kind === 'action'
      ? { id: name, reference: chosen.module, pattern: route, endpoint: { kind: 'action', action: chosen.name }, children: [] }
      : { id: name, reference: chosen.module, pattern: route, endpoint: { kind: 'handler', handler: chosen.name }, settings, children: [] };
    try {
      const { draftId, target } = await call<{ draftId: string; target: IContentMutationTarget }>(createPageToken.actionName, { scopeId, name, page });
      await call(publishPageToken.actionName, { name, target, draftId, title: 'Created in the API' });
      onCreated(name);
    } catch (e) {
      setProblem(String((e as Error)?.message ?? e));
      setBusy(false);
    }
  };

  if (!offers.length) {
    return <section className="api-view__pane api-view__pane--note">None of the site's palettes has server code yet.</section>;
  }
  return (
    <section className={`api-view__pane${busy ? ' api-view__pane--busy' : ''}`}
             data-test-id="api-new"
             aria-busy={busy}>
      <h2 className="api-view__title">A new address</h2>
      <fieldset className="api-view__kinds"
                disabled={busy}>
        {shown.map((o) => {
          const parts = moduleParts(o.module);
          return (
            <label key={keyOf(o)}
                   className={`api-view__kind${keyOf(o) === chosenKey ? ' api-view__kind--on' : ''}`}>
              <input type="radio"
                     name="api-handler"
                     data-test-id={`api-new-${o.kind}-${parts.palette}-${parts.name}-${o.name}`}
                     checked={keyOf(o) === chosenKey}
                     onChange={() => {
                       setChosenKey(keyOf(o));
                       setSettings({});
                       if (o.route && !route) setRoute(o.route);
                     }} />
              <span className="api-view__kind-name">{o.title}</span>
              <span className="api-view__kind-about">{o.description || 'It says nothing of itself'}</span>
              <span className="api-view__kind-palette">{`${parts.palette} · ${o.kind} ${parts.name}.${o.name}`}</span>
            </label>
          );
        })}
      </fieldset>
      {hidden ? (
        <label className="api-view__check">
          <input type="checkbox"
                 data-test-id="api-new-every-action"
                 checked={everyAction}
                 onChange={(e) => setEveryAction(e.target.checked)} />
          <span>{`Show every action of the site's palettes (${hidden} more) — any of them answers at an address as its blocks call it`}</span>
        </label>
      ) : null}

      <label className="api-view__field">
        <span className="api-view__label">Route</span>
        <input className="api-view__input"
               data-test-id="api-new-route"
               value={route}
               placeholder={chosen?.route ?? '/hooks/payments'}
               disabled={busy}
               onChange={(e) => setRoute(e.target.value.trim())} />
        {route && routeIssue ? <span className="api-view__hint api-view__hint--bad">{routeIssue}</span> : null}
      </label>

      {chosen ? (
        <AddressSettings key={chosenKey}
                         offered={chosen}
                         url={route && !routeIssue && typeof window !== 'undefined' ? `${window.location.origin}${route}` : null}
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
  readonly offers: readonly IOffered[];
  readonly catalog: ICatalogCtx;
  readonly onChanged: () => void;
  readonly onDeleted: () => void;
}

function Address({ listed, offers, catalog, onChanged, onDeleted }: IAddressProps) {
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
      const { draftId, target } = await call<{ draftId: string; target: IContentMutationTarget }>(createPageDraftToken.actionName, { name: listed.name, target: listed.target });
      const { draft } = await call<{ draft: ILoadedDraft<IPageDoc> }>(loadPageDraftToken.actionName, { name: listed.name, draftId });
      await call(savePageDraftToken.actionName, { name: listed.name, target, draftId, page: { ...draft.doc, seq: (draft.doc.seq ?? 1) + 1, settings } });
      await call(publishPageToken.actionName, { name: listed.name, target, draftId, title: 'Settings changed in the API' });
      onChanged();
    } catch (e) {
      setProblem(String((e as Error)?.message ?? e));
    }
    setBusy(false);
  };

  const remove = async () => {
    setBusy(true);
    try {
      await call(deletePageToken.actionName, { name: listed.name, target: listed.target });
      onDeleted();
    } catch (e) {
      setProblem(String((e as Error)?.message ?? e));
      setBusy(false);
    }
  };

  if (failed) return <section className="api-view__pane"><p className="api-view__problem">{failed}</p></section>;
  if (!doc || !settings) return <section className="api-view__pane api-view__pane--note">Reading the address…</section>;
  const offered = offeredFor(doc, offers);
  const parts = moduleParts(doc.reference);
  const named = doc.endpoint?.kind === 'action' ? doc.endpoint.action : doc.endpoint?.handler ?? '';
  const called = offered?.title ?? `${parts.name}.${named}`;
  const isAction = doc.endpoint?.kind === 'action';
  return (
    <section className={`api-view__pane${busy ? ' api-view__pane--busy' : ''}`}
             data-test-id="api-address"
             data-address={listed.name}
             aria-busy={busy}>
      <div className="api-view__head">
        <h2 className="api-view__title">{listed.route}</h2>
        <span className="api-view__badge api-view__badge--handler">{called}</span>
        <span className="api-view__status">{listed.live ? `Live · revision ${listed.live}` : 'Not published'}</span>
      </div>
      {url ? <CopyField value={url}
                        testId="api-address-url" /> : null}
      <p className="api-view__lead">
        {`Answered by ${isAction ? 'the action ' : ''}${called} of the palette ${parts.palette}${offered?.description ? ` — ${offered.description}` : ''}${isAction ? '. The request\'s JSON body is its input (a GET\'s query too), its answer JSON' : ''}.`}
      </p>
      {offered ? (
        <AddressSettings key={`${listed.name}@${listed.live ?? 0}`}
                         offered={offered}
                         url={url || null}
                         value={settings}
                         onChange={setSettings}
                         disabled={busy}
                         catalog={catalog} />
      ) : <p className="api-view__hint">{`The palette ${parts.palette} has no ${named} now (disconnected or changed) — the address answers nothing.`}</p>}

      {problem ? <p className="api-view__problem"
                    role="alert">{problem}</p> : null}
      <div className="api-view__actions">
        <button type="button"
                className="api-view__button api-view__button--main"
                data-test-id="api-address-publish"
                disabled={!changed || busy}
                hidden={isAction}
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

// ---- the view: the addresses as cards, each opened on a page of its own ----

/** where the workbench lives, read off the location */
const workbenchBase = (): string => basePathOf(null, typeof window === 'undefined' ? '/workbench' : window.location.pathname);

/** the list of addresses, or one of them (NEW_ITEM — a new one) */
export const apiHref = (address?: string): string => scopeHref(pathOfView(workbenchBase(), address ? { view: 'api', address } : { view: 'api' }).pathname,
  new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search).get('scope') ?? 'common');

/** a move inside the workbench: in place where the router moves, else the browser's */
function useGo(): (href: string, replace?: boolean) => void {
  const router = useRouter();
  return useCallback((href: string, replace = false) => {
    void (replace ? router.replace(href) : router.navigate(href)).then((moved) => {
      if (!moved) window.location.assign(href);
    });
  }, [router]);
}

/** the site's addresses, read again when `round` moves */
function useAddressEntries(round: number): { entries: readonly IPageListEntry[] | null; failed: string | null } {
  const call = useContentCall();
  const scopeId = useSelectedScope();
  const [entries, setEntries] = useState<readonly IPageListEntry[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    call<{ pages: IPageListEntry[] }>(listPagesToken.actionName, { kind: 'pages', scopeId })
      .then(({ pages }) => live && setEntries(pages))
      .catch((e: unknown) => live && setFailed(String((e as Error)?.message ?? e)));
    return () => {
      live = false;
    };
  }, [round, scopeId]);
  return { entries, failed };
}

/** one address as a card: its route, what answers it, whether it is live — its own page opens it */
function AddressCard({ listed, offers }: { listed: IAddressListed; offers: readonly IOffered[] }) {
  const call = useContentCall();
  const [doc, setDoc] = useState<IPageDoc | null>(null);
  useEffect(() => {
    if (!listed.live) return undefined;
    let live = true;
    call<{ page: { doc: IPageDoc } }>(loadPageToken.actionName, { name: listed.name })
      .then(({ page }) => live && setDoc(page.doc))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [listed.name, listed.live]);
  const offered = doc ? offeredFor(doc, offers) : null;
  const parts = doc ? moduleParts(doc.reference) : null;
  const named = doc?.endpoint?.kind === 'action' ? doc.endpoint.action : doc?.endpoint?.handler ?? '';
  return (
    <li className="wb-card"
        data-test-id="api-item"
        data-address={listed.name}>
      <div className="wb-card__top">
        <Link className="wb-card__title wb-card__title--mono"
              href={apiHref(listed.name)}>{listed.route ?? listed.name}</Link>
        <span className={`wb-pill${listed.live ? ' wb-pill--on' : ''}`}>{listed.live ? 'Live' : 'Not published'}</span>
      </div>
      <p className="wb-card__lead">
        {doc && parts
          ? offered
            ? `${offered.title}${offered.description ? ` — ${offered.description}` : ''}`
            : `${parts.name}.${named} — no longer among the site's palettes`
          : listed.live ? 'Reading what answers it…' : 'Nothing answers it until it is published.'}
      </p>
      <div className="wb-card__foot">
        <span className="wb-card__meta">{parts ? `${doc?.endpoint?.kind === 'action' ? 'Action' : 'Handler'} of ${parts.palette}` : listed.name}</span>
        <Link className="wb-button"
              data-test-id="api-item-edit"
              href={apiHref(listed.name)}>Edit</Link>
      </div>
    </li>
  );
}

export function ApiView() {
  const offers = useSiteOffers();
  const { entries, failed } = useAddressEntries(0);
  const addresses = useMemo(() => (entries ? listedOf(entries) : []), [entries]);
  const offered = useMemo(() => offeredOf(offers.modules ?? []), [offers.modules]);
  const loading = entries === null || offers.modules === null;
  return (
    <div className="wb-page"
         data-test-id="api-view">
      <div className="wb-page__header">
        <div>
          <h1 className="wb-page__heading">API</h1>
          <p className="wb-page__intro">Addresses of the site that answer with its code instead of a page: a connector for assistants (MCP), a webhook, a feed. Each is published like a page and lives at its own route.</p>
        </div>
        <Link className="wb-button wb-button--main"
              data-test-id="api-new-open"
              href={apiHref(NEW_ITEM)}>New address</Link>
      </div>
      {failed || offers.failed ? <p className="wb-problem">{`Could not read the site's addresses: ${failed ?? offers.failed}`}</p> : null}
      {loading && !failed && !offers.failed ? <p className="wb-note">Reading the site's addresses…</p> : null}
      {!loading ? (
        addresses.length ? (
          <ul className="wb-cards"
              data-test-id="api-list">
            {addresses.map((a) => <AddressCard key={a.name}
                                               listed={a}
                                               offers={offered} />)}
          </ul>
        ) : (
          <div className="wb-empty"
               data-test-id="api-list">
            <p>No addresses yet. An address is a route of the site answered by a handler one of its palettes offers — a connector for assistants, a webhook.</p>
            <Link className="wb-button wb-button--main"
                  href={apiHref(NEW_ITEM)}>Create the first one</Link>
          </div>
        )
      ) : null}
    </div>
  );
}

/** one address on a page of its own — its settings to change — or a new one (NEW_ITEM) */
export function ApiAddressPage({ name }: { name: string }) {
  const offers = useSiteOffers();
  const catalog = useCatalogCtx();
  const go = useGo();
  const [round, setRound] = useState(0);
  const { entries, failed } = useAddressEntries(round);
  const creating = name === NEW_ITEM;
  const [install] = useState<INewAddressProps['install']>(() => {
    const [module, asked] = (readParam(INSTALL_PARAM) ?? '').split('/');
    const as = readParam(INSTALL_AS_PARAM);
    return module && asked && (as === 'handler' || as === 'action') ? { module, name: asked, as } : null;
  });
  const listed = entries ? listedOf(entries).find((a) => a.name === name) ?? null : null;
  // a new address never takes the name that opens one
  const taken = useMemo(() => new Set([NEW_ITEM, ...(entries ?? []).map((e) => e.name)]), [entries]);
  const offered = useMemo(() => offeredOf(offers.modules ?? []), [offers.modules]);
  const loading = entries === null || offers.modules === null || catalog === null;
  return (
    <div className="wb-page wb-page--narrow"
         data-test-id="api-page">
      <Link className="wb-back"
            data-test-id="api-back"
            href={apiHref()}>All addresses</Link>
      {failed || offers.failed ? <p className="wb-problem">{`Could not read the site's addresses: ${failed ?? offers.failed}`}</p> : null}
      {loading && !failed && !offers.failed ? <p className="wb-note">Reading the address…</p> : null}
      {!loading && catalog ? (
        creating ? (
          <NewAddress key={`${install?.module ?? ''}/${install?.name ?? ''}`}
                      offers={offered}
                      catalog={catalog}
                      taken={taken}
                      install={install}
                      onCreated={(created) => go(apiHref(created), true)}
                      onCancel={() => go(apiHref())} />
        ) : listed ? (
          <Address key={listed.name}
                   listed={listed}
                   offers={offered}
                   catalog={catalog}
                   onChanged={() => setRound((n) => n + 1)}
                   onDeleted={() => go(apiHref(), true)} />
        ) : <p className="wb-note"
               data-test-id="api-missing">{`The site has no address called “${name}”.`}</p>
      ) : null}
    </div>
  );
}

/** where a palette's handler or tool is installed: the API view, asked to */
const installHref = (module: string, name: string, as: 'handler' | 'action'): string => {
  const params = new URLSearchParams({ [INSTALL_PARAM]: `${module}/${name}`, [INSTALL_AS_PARAM]: as });
  return `${apiHref(NEW_ITEM)}?${params.toString()}`;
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
  const atAddresses = own.flatMap((m) => m.actions.filter((a) => a.address).map((action) => ({ module: m.module, action })));
  if (!handlers.length && !tools.length && !atAddresses.length) return null;
  return (
    <section className="api-offers"
             data-test-id="palette-offers">
      <h2 className="api-offers__title">Server code</h2>
      <p className="api-offers__lead">What this palette's code offers the site: handlers — put one at an address of the site — and actions that offer themselves as tools to assistants.</p>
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
        {atAddresses.map((a) => (
          <li key={`${a.module}/a/${a.action.name}`}
              className="api-offers__item">
            <span className="api-view__badge api-view__badge--handler">Action</span>
            <span className="api-offers__name">{`${moduleParts(a.module).name}.${a.action.name}`}</span>
            <span className="api-offers__about">{a.action.description}</span>
            <Link className="api-offers__install"
                  data-test-id={`palette-offer-install-${a.action.name}`}
                  href={installHref(a.module, a.action.name, 'action')}>Install</Link>
          </li>
        ))}
        {tools.map((t) => (
          <li key={`${t.module}/t/${t.action.name}`}
              className="api-offers__item">
            <span className="api-view__badge api-view__badge--mcp">Tool</span>
            <span className="api-offers__name">{t.action.tool ?? t.action.name}</span>
            <span className="api-offers__about">{t.action.description}</span>
            <span />
          </li>
        ))}
      </ul>
    </section>
  );
}
