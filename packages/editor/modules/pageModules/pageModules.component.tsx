// THE MODULES OF A PAGE (ADR-0062) — an editor tool: what the document open in the canvas makes a
// reader's browser fetch, as modules. It reads the canvas's clean preview (the page as the server
// serves it, no editor in it): the blocks and the packages with their versions and sizes, the
// edges a rule took over crossed out, the page's images and the fonts its styles name; at the
// bottom the weight by kind, the first visit and the repeat one. Above, the page's version rules:
// the built-in one, and the page's own — set and removed as steps of the draft.
//
// Sizes are what the files weigh as fetched (from the browser's cache — the canvas fetched them);
// gzip is a real gzip made here, for text only: images and fonts are compressed already.
import { defineComponentModule, markInternalModule, useDiOptional } from '@mosetta/react';
import type { IEditingState } from '@mosetta/content';
import { FormEvent, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { CANVAS_TOOL_TOKEN } from '../canvas/canvasTools';
import type { ICanvasToolContext } from '../canvas/canvasTools';
import {
  addWeights, BUILT_IN_RULES, describeRule, formatBytes, isText, markUnusedFonts, pageModules, pageRulesOf, readFontFaces, readServedPage, readStylesheet, versionsOf, weightOf, withRule,
} from './servedPage';
import type { ICatalogItem, IDependencyEdge, IFileSize, IFontFace, IModuleRow, IServedFile, IWeight, TFileKind } from './servedPage';
import './pageModules.css';

interface IMeasured {
  readonly files: readonly IServedFile[];
  readonly sizes: ReadonlyMap<string, IFileSize>;
  readonly html: IFileSize;
  /** the font faces the page's stylesheets declare */
  readonly faces: readonly IFontFace[];
  readonly catalog: readonly ICatalogItem[];
  readonly at: Date;
}

/** the catalog of a store, fetched once per window */
const catalogs = new Map<string, Promise<ICatalogItem[]>>();

function catalogAt(url: string): Promise<ICatalogItem[]> {
  let known = catalogs.get(url);
  if (!known) {
    known = fetch(url)
      .then((res) => (res.ok ? res.json() as Promise<unknown> : []))
      .then((raw) => (Array.isArray(raw) ? raw as ICatalogItem[] : []))
      .catch(() => {
        catalogs.delete(url);
        return [];
      });
    catalogs.set(url, known);
  }
  return known;
}

/** a real gzip of the bytes, where the browser can make one */
async function gzipped(bytes: ArrayBuffer): Promise<number | null> {
  const Compression = (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream;
  const body = new Response(bytes).body;
  if (!Compression || !body) return null;
  return (await new Response(body.pipeThrough(new Compression('gzip'))).arrayBuffer()).byteLength;
}

/** each item through `work`, a few at a time */
async function inTurns<T>(items: readonly T[], work: (item: T) => Promise<void>, width = 6): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane));
}

/** the page as the server serves it, every file it fetches measured */
async function measurePage(pageUrl: string, signal: AbortSignal): Promise<IMeasured> {
  const res = await fetch(pageUrl, { credentials: 'same-origin', signal });
  if (!res.ok) throw new Error(`the preview answered ${res.status}`);
  const page = await res.arrayBuffer();
  const html: IFileSize = { bytes: page.byteLength, gzip: await gzipped(page) };
  const served = readServedPage(new TextDecoder().decode(page), res.url || pageUrl);
  const module = served.files.find((file) => file.moduleId);
  const catalog = module ? await catalogAt(`${module.url.slice(0, module.url.indexOf('/modules/') + 1)}modules.json`) : [];
  const sizes = new Map<string, IFileSize>();
  const files = [...served.files];
  const faces: IFontFace[] = [];
  // a file the page loaded without CORS (a stylesheet's <link>, a <script>) sits in the browser's
  // cache without the CDN's CORS headers, and a CORS fetch of it fails there: asked again past the cache
  const fetchFile = (url: string): Promise<Response> => fetch(url, { signal }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    return fetch(url, { signal, cache: 'no-store' });
  });
  const measure = async (file: IServedFile): Promise<void> => {
    try {
      const got = await fetchFile(file.url);
      if (!got.ok) return;
      const bytes = await got.arrayBuffer();
      sizes.set(file.url, { bytes: bytes.byteLength, gzip: isText(file) ? await gzipped(bytes) : null });
      // a stylesheet fetches in its turn what its url()s name
      if (file.kind === 'css') {
        const css = new TextDecoder().decode(bytes);
        faces.push(...readFontFaces(css, file.url));
        for (const more of readStylesheet(css, file.url)) {
          if (!files.some((known) => known.url === more.url)) files.push(more);
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
    }
  };
  await inTurns(served.files, measure);
  await inTurns(files.slice(served.files.length), measure);
  return { files, sizes, html, faces, catalog, at: new Date() };
}

const KIND_LABELS: Readonly<Record<TFileKind, string>> = { js: 'JS', css: 'CSS', image: 'Images', font: 'Fonts', other: 'Other' };

function Weight({ weight, testId, quiet }: { weight: IWeight; testId?: string; quiet?: boolean }) {
  return (
    <span className={`page-modules__weight${quiet ? ' page-modules__weight--quiet' : ''}`}
          data-test-id={testId}
          data-bytes={weight.bytes}>
      {formatBytes(weight.bytes)}
      <span className="page-modules__gzip">{weight.gzip === null ? '' : ` · ${formatBytes(weight.gzip)} gz`}</span>
    </span>
  );
}

function Dependency({ edge }: { edge: IDependencyEdge }) {
  return (
    <span className={`page-modules__dep${edge.lower ? ' page-modules__dep--lower' : ''}${edge.given === null ? ' page-modules__dep--absent' : ''}`}
          data-test-id="page-modules-dep"
          data-dep={edge.label}
          data-crossed={edge.crossed || undefined}
          data-tooltip={edge.lower
            ? `Asks for ${edge.asked}; the page gives it an older ${edge.given} — a rule pins it lower`
            : edge.crossed
              ? `Asks for ${edge.asked}; the page runs ${edge.given} — one copy for the whole page`
              : edge.given === null ? 'Not fetched up front' : undefined}>
      {edge.label}
      {' '}
      {edge.crossed ? (
        <>
          <s>{edge.asked}</s>
          {` → ${edge.given}`}
        </>
      ) : edge.asked}
    </span>
  );
}

function ModuleRow({ row, sizes }: { row: IModuleRow; sizes: ReadonlyMap<string, IFileSize> }) {
  const kinds = [...new Set(row.files.map((file) => file.kind))].map((kind) => KIND_LABELS[kind].toLowerCase()).join(' + ');
  return (
    <div className="page-modules__row"
         data-test-id={row.kind === 'block' ? 'page-modules-block' : 'page-modules-package'}
         data-module={row.id}>
      <div className="page-modules__what">
        <span className="page-modules__name">{row.title}</span>
        <span className="page-modules__meta">
          {row.namespace ? `${row.namespace}@${row.version}` : row.version}
          {kinds ? ` · ${kinds}` : ''}
          {row.usedBy.length ? ` · for ${row.usedBy.join(', ')}` : ''}
        </span>
        {row.dependencies.length ? (
          <div className="page-modules__deps">
            {row.dependencies.map((edge) => <Dependency key={edge.id}
                                                        edge={edge} />)}
          </div>
        ) : null}
      </div>
      <Weight weight={weightOf(row.files, sizes)} />
    </div>
  );
}

const fileName = (url: string): string => decodeURIComponent(new URL(url).pathname.split('/').pop() ?? url);

function Rules({ tool, state, catalog, specifiers }: {
  tool: ICanvasToolContext;
  state: IEditingState;
  catalog: readonly ICatalogItem[];
  specifiers: readonly string[];
}) {
  const doc = state.doc;
  const own = pageRulesOf(doc?.settings);
  const editable = state.revision == null && doc !== null;
  const [key, setKey] = useState('');
  const [mode, setMode] = useState<'highest' | 'exact'>('highest');
  const [version, setVersion] = useState('');
  const [error, setError] = useState<string | null>(null);
  const wildcard = key.trim().endsWith('/*');
  const versions = useMemo(() => (key.trim() && !wildcard ? versionsOf(catalog, key.trim()) : []), [catalog, key, wildcard]);
  const set = (name: string, rule: Parameters<typeof withRule>[2]) => {
    if (!doc) return;
    tool.session.updateNodeSettings(doc.id, withRule(doc.settings, name, rule));
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    const name = key.trim();
    if (!name) {
      setError('Name a package — @scope/name, or @scope/* for a family');
      return;
    }
    const exact = mode === 'exact' && !wildcard;
    if (exact && !(version || versions[0])) {
      setError(`The catalog holds no version of ${name}`);
      return;
    }
    set(name, { singleton: true, version: exact ? version || versions[0] : 'highest' });
    setKey('');
    setVersion('');
    setError(null);
  };
  return (
    <section className="page-modules__section"
             data-test-id="page-modules-rules">
      <h3 className="page-modules__heading">Rules</h3>
      {Object.entries(BUILT_IN_RULES).map(([name, rule]) => (
        <div key={name}
             className="page-modules__rule"
             data-test-id="page-modules-rule"
             data-rule={name}
             data-built-in>
          <code className="page-modules__key">{name}</code>
          <span className="page-modules__rule-text">{describeRule(rule)}</span>
          <span className="page-modules__tag">built in</span>
        </div>
      ))}
      {Object.entries(own).map(([name, rule]) => (
        <div key={name}
             className="page-modules__rule"
             data-test-id="page-modules-rule"
             data-rule={name}>
          <code className="page-modules__key">{name}</code>
          <span className="page-modules__rule-text">{describeRule(rule)}</span>
          {editable ? (
            <button type="button"
                    className="page-modules__link"
                    data-test-id="page-modules-rule-remove"
                    onClick={() => set(name, null)}>
              Remove
            </button>
          ) : <span className="page-modules__tag page-modules__tag--quiet">this page</span>}
        </div>
      ))}
      {editable ? (
        <form className="page-modules__add"
              data-test-id="page-modules-rule-add"
              onSubmit={add}>
          <input className="page-modules__input"
                 data-test-id="page-modules-rule-key"
                 list="page-modules-specifiers"
                 placeholder="@mosetta/di or @scope/*"
                 value={key}
                 aria-label="Package"
                 onChange={(event) => {
                   setKey(event.target.value);
                   setVersion('');
                   setError(null);
                 }} />
          <datalist id="page-modules-specifiers">
            {specifiers.map((name) => <option key={name}
                                              value={name} />)}
          </datalist>
          <select className="page-modules__input"
                  data-test-id="page-modules-rule-mode"
                  value={wildcard ? 'highest' : mode}
                  disabled={wildcard}
                  aria-label="Which version"
                  onChange={(event) => setMode(event.target.value === 'exact' ? 'exact' : 'highest')}>
            <option value="highest">one copy, the newest asked</option>
            <option value="exact">one copy, exactly</option>
          </select>
          {mode === 'exact' && !wildcard ? (
            <select className="page-modules__input"
                    data-test-id="page-modules-rule-version"
                    value={version || versions[0] || ''}
                    aria-label="Version"
                    onChange={(event) => setVersion(event.target.value)}>
              {versions.length ? versions.map((v) => <option key={v}
                                                             value={v}>{v}</option>) : <option value="">no versions known</option>}
            </select>
          ) : null}
          <button type="submit"
                  className="page-modules__button"
                  data-test-id="page-modules-rule-submit">
            Add rule
          </button>
          {error ? <span className="page-modules__error"
                         role="alert">{error}</span> : null}
        </form>
      ) : (
        <p className="page-modules__note">A published revision — make a draft of it to change its rules.</p>
      )}
    </section>
  );
}

function Panel({ tool }: { tool: ICanvasToolContext }) {
  const state = useSyncExternalStore(tool.session.subscribe, tool.session.snapshot, tool.session.snapshot);
  const [measured, setMeasured] = useState<IMeasured | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState(0);
  // the preview answers the SAVED document: read again on open, after each save, and on demand
  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    measurePage(new URL(tool.previewHref(), window.location.href).href, abort.signal)
      .then((done) => {
        setMeasured(done);
        setFailure(null);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setFailure(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, [tool, state.savedCount, asked]);

  const catalogById = useMemo(() => new Map((measured?.catalog ?? []).map((item) => [item.id, item])), [measured]);
  // the fonts the text never asks for are declared, not fetched: what the preview fetched tells
  const files = useMemo(() => (measured ? markUnusedFonts(measured.files, measured.faces, tool.loadedFonts()) : []), [measured, tool]);
  const counted = useMemo(() => files.filter((file) => !file.unused), [files]);
  const modules = useMemo(() => (measured ? pageModules(files, catalogById) : null), [measured, files, catalogById]);
  const specifiers = useMemo(() => [...new Set((modules?.packages ?? []).map((row) => row.title))].sort(), [modules]);
  const sizes = measured?.sizes ?? new Map<string, IFileSize>();
  const packages = useMemo(() => [...(modules?.packages ?? [])]
    .sort((a, b) => weightOf(b.files, sizes).bytes - weightOf(a.files, sizes).bytes), [modules, sizes]);
  const byKind = (['js', 'css', 'image', 'font'] as const).map((kind) => ({
    kind,
    weight: weightOf(counted.filter((file) => file.kind === kind), sizes),
    used: counted.filter((file) => file.kind === kind).length,
    declared: files.filter((file) => file.kind === kind).length,
  }));
  // a file the browser could not read for us (refused, gone) is in no sum — said, not hidden
  const unread = counted.filter((file) => !sizes.has(file.url)).length;
  const html: IWeight = measured ? { count: 1, bytes: measured.html.bytes, gzip: measured.html.gzip } : { count: 0, bytes: 0, gzip: 0 };
  const first = addWeights(html, weightOf(counted, sizes));

  return (
    <div className="page-modules"
         data-test-id="page-modules"
         data-busy={busy || undefined}>
      <header className="page-modules__head">
        <span className="page-modules__title">Modules of this page</span>
        <span className="page-modules__status"
              data-test-id="page-modules-status">
          {state.dirty
            ? 'saving — the numbers follow the saved draft'
            : busy ? 'reading the page…' : measured
              ? `as a reader gets it · ${measured.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${unread ? ` · ${unread} file(s) could not be read` : ''}`
              : ''}
        </span>
        <button type="button"
                className="page-modules__action"
                data-test-id="page-modules-refresh"
                data-tooltip="Read the page again"
                aria-label="Read the page again"
                onClick={() => setAsked((n) => n + 1)}>
          ↻
        </button>
        <button type="button"
                className="page-modules__action"
                data-test-id="page-modules-close"
                data-tooltip="Close"
                aria-label="Close"
                onClick={() => tool.close()}>
          ×
        </button>
      </header>
      <div className="page-modules__body">
        <Rules tool={tool}
               state={state}
               catalog={measured?.catalog ?? []}
               specifiers={specifiers} />
        {failure ? <p className="page-modules__error"
                      role="alert">{`Could not read the page: ${failure}`}</p> : null}
        {modules ? (
          <>
            <section className="page-modules__section">
              <h3 className="page-modules__heading">{`Blocks · ${modules.blocks.length}`}</h3>
              {modules.blocks.map((row) => <ModuleRow key={row.id}
                                                      row={row}
                                                      sizes={sizes} />)}
            </section>
            <section className="page-modules__section">
              <h3 className="page-modules__heading">{`Packages · ${packages.length} — one copy each, shared by the blocks`}</h3>
              {packages.map((row) => <ModuleRow key={row.id}
                                                row={row}
                                                sizes={sizes} />)}
            </section>
            {modules.assets.length ? (
              <section className="page-modules__section">
                <h3 className="page-modules__heading">Files of no module — the loader, images, fonts</h3>
                {modules.assets.map((file) => (
                  <div key={file.url}
                       className="page-modules__row"
                       data-test-id="page-modules-asset">
                    <div className="page-modules__what">
                      <span className="page-modules__name">{fileName(file.url)}</span>
                      <span className="page-modules__meta">
                        {KIND_LABELS[file.kind]}
                        {file.lazy ? ' · when it comes into view' : ''}
                        {file.unused ? ' · declared, the text does not use it — not fetched' : ''}
                      </span>
                    </div>
                    <Weight weight={weightOf([file], sizes)}
                            quiet={file.unused} />
                  </div>
                ))}
              </section>
            ) : null}
          </>
        ) : null}
      </div>
      <footer className="page-modules__sum"
              data-test-id="page-modules-sum">
        {byKind.filter(({ declared }) => declared > 0).map(({ kind, weight, used, declared }) => (
          <div key={kind}
               className="page-modules__cell"
               data-kind={kind}>
            <span className="page-modules__cell-label">{`${KIND_LABELS[kind]} · ${used === declared ? used : `${used} of ${declared}`}`}</span>
            <Weight weight={weight} />
          </div>
        ))}
        <div className="page-modules__cell"
             data-kind="html">
          <span className="page-modules__cell-label">HTML</span>
          <Weight weight={html} />
        </div>
        <div className="page-modules__cell page-modules__cell--total"
             data-tooltip="Everything a new visitor fetches for this page">
          <span className="page-modules__cell-label">First visit</span>
          <Weight weight={first}
                  testId="page-modules-first-visit" />
        </div>
        <div className="page-modules__cell"
             data-tooltip="Modules never change under their address: the browser keeps them, a return fetches the HTML">
          <span className="page-modules__cell-label">Repeat visit</span>
          <Weight weight={html} />
        </div>
      </footer>
    </div>
  );
}

function PageModules() {
  const tool = useDiOptional(CANVAS_TOOL_TOKEN);
  if (!tool) {
    return <div className="page-modules page-modules--bare">The modules of a page show over its canvas: open them from the canvas’s bar.</div>;
  }
  return <Panel tool={tool} />;
}

export default markInternalModule(defineComponentModule({
  Component: PageModules,
  defaultSettings() {
    return { label: 'Modules of this page' };
  },
}));
