// WHERE A PALETTE'S SERVER RUNS (ADR-0090). A palette's blocks are always the site's; its server
// comes one of two ways: as CODE — it runs on this site, as the site's own — or from the SITE THAT
// PUBLISHES it, which runs it and works here as the person using it, within what the site's owner
// allowed. The second is a "service" in the protocol (the host keeps the connections: capability
// `services`); in the workbench it is a property of the palette, not a thing of its own:
//
//   Tile palettes                          → a card says where the palette's server runs
//   /workbench/palettes?palette=<brand>    → its page: where its server runs, how it stands, what
//                                            it may do here, disconnecting; for a palette of this
//                                            site's that other sites add — the sites using it
//   /workbench/palettes/new                → adding a palette from another site: its address, what
//                                            it offers, the consent in words, then its blocks join
//
// What a grant means is read off the site itself: a palette word (`brand` or `brand/tile`) is the
// tools of those modules on this site's own list; the host's doors (`@previews`, `@media`…) are words
// of the protocol. The workbench knows no palette in particular.
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useRouter } from '@mosetta/react';
import type { IDescribedAction } from '@mosetta/server-action/core';
import { WORKBENCH_ROLES } from '@mosetta/content/workbench';
import type { TWorkbenchRole, TWorkbenchRoles } from '@mosetta/content/workbench';
import { basePathOf, pathOfView } from '../workbench/workbenchAddress';
import { useHostDescription } from '../workbench/projectInfo';
import { moduleParts } from './apiView';
import './workbenchPage.css';

// ---- what the host and the site say ----

/** the parts a palette plays in a workbench */
type IRoles = TWorkbenchRoles;

/** a palette whose server runs at its publisher, as the host lists it for the editors (never its key) */
interface ITaken {
  readonly brand: string;
  readonly publisher: string;
  readonly installation: string;
  readonly version: string;
  readonly grant: readonly string[];
  readonly at: string;
  readonly by: string;
  readonly workbench?: IRoles;
  /** how the connection stands at its publisher, where it was asked */
  readonly state?: string;
  /** the host gives it every site */
  readonly byDefault?: boolean;
}

/** a palette the host gives every site from its publisher — whether this one has it, whether its owner turned it down */
interface IDefaultShown {
  readonly publisher: string;
  readonly brand: string;
  readonly connected: boolean;
  readonly declined: boolean;
}

interface IServedListed {
  readonly services: readonly ITaken[];
  readonly defaults: readonly IDefaultShown[];
  /** the person may add and disconnect (the site's owner) */
  readonly mayChange: boolean;
}

/** a palette a site offers others, its server running there — what the consent shows */
interface IOffer {
  readonly brand: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly grant: readonly string[];
  readonly workbench?: IRoles;
}

/** a site that added one of this site's palettes, its server running here */
interface IInstallationShown {
  readonly id: string;
  readonly consumer: string;
  readonly brand: string;
  readonly version: string;
  readonly person: { readonly via: string; readonly login: string } | null;
  readonly status: string;
  readonly createdAt: string;
}

/** a module of the site with its actions, as the site lists them */
interface IListedModule {
  readonly module: string;
  readonly actions: readonly IDescribedAction[];
}

/** a site's host, as its origin is shown */
const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/** a JSON answer of the host, or its refusal's words as the error */
async function askHost<T>(input: string, init?: RequestInit): Promise<T> {
  const res = await fetch(input, {
    credentials: 'same-origin',
    ...init,
    headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
  });
  const body = (await res.json().catch(() => null)) as (T & { error?: { code?: string; message?: string } }) | null;
  if (!res.ok || !body) throw new Error(body?.error?.message ?? body?.error?.code ?? `the site answered ${res.status}`);
  return body;
}

const errorText = (e: unknown): string => String((e as Error)?.message ?? e);

/** an answer still coming, come, or failed */
interface IAsked<T> {
  readonly value: T | null;
  readonly failed: string | null;
}

/** one GET of the host's — none while `path` is null; `reload` asks again and settles once the answer is in */
function useAsked<T>(path: string | null): IAsked<T> & { readonly reload: () => Promise<void> } {
  const [state, setState] = useState<IAsked<T>>({ value: null, failed: null });
  const load = useCallback(async (live: () => boolean = () => true) => {
    if (!path) return;
    try {
      const value = await askHost<T>(path);
      if (live()) setState({ value, failed: null });
    } catch (e) {
      if (live()) setState({ value: null, failed: errorText(e) });
    }
  }, [path]);
  useEffect(() => {
    let live = true;
    void load(() => live);
    return () => {
      live = false;
    };
  }, [load]);
  return { ...state, reload: () => load() };
}

/**
 * Where the palettes' servers run, as the host and the site say: the palettes whose server runs at
 * their publisher (`check` — how each stands there, asked), those the host gives every site, this
 * site's modules (what a grant means here) and the palettes it offers others. `path` null: the host
 * keeps no such connections — every palette's server is the site's own code.
 */
export interface IPaletteServers {
  readonly path: string | null;
  /** the host has said whether it keeps them */
  readonly known: boolean;
  readonly listed: IServedListed | null;
  readonly failed: string | null;
  readonly modules: readonly IListedModule[] | null;
  readonly offered: readonly IOffer[];
}

export function usePaletteServers(check = false): IPaletteServers {
  const { info, known } = useHostDescription();
  const path = info?.capabilities.services ?? null;
  const listed = useAsked<IServedListed>(path ? `${path}${check ? '?check' : ''}` : null);
  const listing = useAsked<{ modules?: IListedModule[]; services?: IOffer[] }>('/api/server-action/');
  return {
    path,
    known,
    listed: listed.value,
    failed: listed.failed,
    modules: listing.value?.modules ?? (listing.failed ? [] : null),
    offered: listing.value?.services ?? [],
  };
}

/** where a palette's server runs, as the host of its publisher — null: on this site (or nowhere) */
export function servedFrom(servers: IPaletteServers, namespace: string): string | null {
  const taken = servers.listed?.services.find((s) => s.brand === namespace);
  return taken ? hostOf(taken.publisher) : null;
}

/** the palettes whose server runs at their publisher — the version each was added at */
export const takenPalettes = (servers: IPaletteServers): readonly { readonly brand: string; readonly version: string }[] => servers.listed?.services ?? [];

// ---- addresses and moves ----

const workbenchBase = (): string => basePathOf(null, typeof window === 'undefined' ? '/workbench' : window.location.pathname);

/** the tile palettes, or one of them opened */
export const paletteHref = (namespace?: string): string => {
  const list = pathOfView(workbenchBase(), { view: 'distributions' }).pathname;
  return namespace ? `${list}?${new URLSearchParams({ palette: namespace }).toString()}` : list;
};

/** adding a palette from another site — at its consent, when the palette is named */
export const addPaletteHref = (publisher?: string, brand?: string): string => {
  const query = new URLSearchParams({ ...(publisher ? { publisher } : {}), ...(brand ? { brand } : {}) }).toString();
  const page = pathOfView(workbenchBase(), { view: 'distributions', adding: true }).pathname;
  return query ? `${page}?${query}` : page;
};

function useGo(): (href: string, replace?: boolean) => void {
  const router = useRouter();
  return useCallback((href: string, replace = false) => {
    void (replace ? router.replace(href) : router.navigate(href)).then((moved) => {
      if (!moved) window.location.assign(href);
    });
  }, [router]);
}

const dayOf = (at: string): string => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

/** what a person typed for a site: its origin — `assistant.example.com` → `https://assistant.example.com` */
export function originOfTyped(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

// ---- a grant, in words ----

/** the host's own doors a palette's server may be given, as the consent says them */
const DOORS: Record<string, { readonly title: string; readonly about: string }> = {
  '@previews': { title: 'Share previews', about: 'Make links that show a draft to whoever holds them, for up to a week.' },
  '@media': { title: 'Upload media', about: 'Put pictures and files into the site\'s media.' },
  '@code': { title: 'Change the site\'s own blocks', about: 'Read, change, check and release the code of the site\'s tile palette.' },
  '@repositories': { title: 'Read linked repositories', about: 'Read the GitHub repositories linked to the site that the person can reach.' },
};

/** the parts a palette plays in the workbench, as the consent says them */
const ROLE_WORDS: Record<TWorkbenchRole, string> = {
  assistant: 'The workbench\'s assistant: the chat and the assistant\'s room talk to it',
  transcribe: 'Dictation: what you say into the workbench\'s fields is written out by it',
  translate: 'Translation: missing languages in a page\'s i18n block are translated by it',
  tools: 'Tools for assistants: a program you let into the site (its connector) works with the palette\'s own tools too',
  icon: 'The site\'s icon: it draws one from the site\'s name and notes when you ask',
};

/** a part, in a chip's few words */
const ROLE_CHIPS: Record<TWorkbenchRole, string> = {
  assistant: 'The workbench\'s assistant',
  transcribe: 'Dictation',
  translate: 'Translation',
  tools: 'Tools for assistants',
  icon: 'Draws the icon',
};

const rolesOf = (roles: IRoles | undefined): TWorkbenchRole[] => WORKBENCH_ROLES.filter((role) => roles?.[role]);

const permissions = (n: number): string => `${n} ${n === 1 ? 'permission' : 'permissions'}`;

/** the tools of this site a palette word reaches: its modules' actions that are tools */
function toolsOf(word: string, modules: readonly IListedModule[]): { name: string; changes: boolean }[] {
  const [brand, tile] = word.split('/');
  return modules
    .filter((m) => {
      const parts = moduleParts(m.module);
      return parts.palette === brand && (!tile || parts.name === tile);
    })
    .flatMap((m) => m.actions.flatMap((a) => (a.tool ? [{ name: a.tool, changes: !a.readOnly }] : [])))
    .sort((a, b) => Number(a.changes) - Number(b.changes) || a.name.localeCompare(b.name));
}

/**
 * What a grant lets a palette's server do, a line a word: the host's doors by their words, a
 * palette's modules by the tools they give on this site — `modules` null: the site the grant is for
 * is another one, its tools unknown here.
 */
function GrantWords({ grant, modules }: { grant: readonly string[]; modules: readonly IListedModule[] | null }) {
  if (!grant.length) return <p className="wb-note">Nothing on the site: it works with its own data only.</p>;
  return (
    <ul className="services-grant"
        data-test-id="services-grant">
      {grant.map((word) => {
        const door = DOORS[word];
        if (door) {
          return (
            <li key={word}
                className="services-grant__line"
                data-grant={word}>
              <span className="services-grant__title">{door.title}</span>
              <span className="services-grant__about">{door.about}</span>
            </li>
          );
        }
        const [brand, tile] = word.split('/');
        const tools = modules ? toolsOf(word, modules) : [];
        const changing = tools.filter((t) => t.changes).length;
        return (
          <li key={word}
              className="services-grant__line"
              data-grant={word}>
            <span className="services-grant__title">{tile ? `${tile} of the palette ${brand}` : `Everything of the palette ${brand}`}</span>
            <span className="services-grant__about">
              {modules === null
                ? 'Its tools on the site that adds it, as the person using it.'
                : tools.length
                  ? `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'} of this site, ${changing ? `${changing} of them change it` : 'all of them only read'}:`
                  : 'This site has nothing of it now — it gets nothing here until the site has.'}
            </span>
            {tools.length ? (
              <span className="wb-card__chips">
                {tools.map((t) => <span key={t.name}
                                        className={`wb-chip${t.changes ? ' wb-chip--change' : ''}`}
                                        title={t.changes ? 'Changes the site' : 'Only reads'}>{t.name}</span>)}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function RoleChips({ roles }: { roles: IRoles | undefined }) {
  const shown = rolesOf(roles);
  return shown.length ? (
    <span className="wb-card__chips">
      {shown.map((role) => <span key={role}
                                 className="wb-chip wb-chip--role"
                                 title={ROLE_WORDS[role]}>{ROLE_CHIPS[role]}</span>)}
    </span>
  ) : null;
}

/** how a palette's server stands at its publisher, as a pill */
function StatePill({ state }: { state: string | undefined }) {
  if (state === undefined) return null;
  const [modifier, words] = state === 'active' ? ['on', 'Working']
    : state === 'unreachable' ? ['warn', 'Publisher not answering']
      : state === 'removed' ? ['off', 'Ended at its publisher']
        : state === 'unknown' ? ['off', 'Unknown to its publisher']
          : ['off', 'Stopped by its publisher'];
  return <span className={`wb-pill wb-pill--${modifier}`}
               data-test-id="services-state"
               data-state={state}>{words}</span>;
}

/** a site using one of this site's palettes, as a pill */
function InstallationPill({ status }: { status: string }) {
  const [modifier, words] = status === 'active' ? ['on', 'Using it']
    : status === 'removed' ? ['', 'Disconnected it']
      : status === 'revoked' ? ['off', 'Stopped by you']
        : ['off', status];
  return <span className={`wb-pill${modifier ? ` wb-pill--${modifier}` : ''}`}>{words}</span>;
}

function Facts({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="wb-facts">
      {rows.map(([term, value]) => [<dt key={`${term}-t`}>{term}</dt>, <dd key={`${term}-d`}>{value}</dd>])}
    </dl>
  );
}

// ---- a palette's page: where its server runs ----

/** a palette whose server runs at its publisher: where, how it stands, what it may do here, disconnecting */
function ServerAtPublisher({ taken, path, mayChange, modules }: { taken: ITaken; path: string; mayChange: boolean; modules: readonly IListedModule[] | null }) {
  const go = useGo();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const disconnect = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await askHost(`${path}?brand=${encodeURIComponent(taken.brand)}`, { method: 'DELETE' });
      go(paletteHref(), true);
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  };
  return (
    <section className={`wb-panel palette-server${busy ? ' wb-busy' : ''}`}
             aria-busy={busy}
             data-test-id="palette-server"
             data-server="publisher"
             data-brand={taken.brand}>
      <div className="wb-card__top">
        <h2 className="wb-panel__title">{`Its server runs at ${hostOf(taken.publisher)}`}</h2>
        <StatePill state={taken.state} />
      </div>
      <p className="wb-panel__lead">Not on this site: the site that publishes it runs it, and it works here as the person who uses it — never beyond what that person may do here, and only as far as this site allowed.</p>
      <Facts rows={[
        ['Published by', <a key="p"
                            href={taken.publisher}
                            target="_blank"
                            rel="noreferrer">{hostOf(taken.publisher)}</a>],
        ['Version', taken.version],
        ['Added', taken.byDefault ? `${dayOf(taken.at)} — the platform gives it every site` : `${dayOf(taken.at)} by ${taken.by}`],
      ]} />
      <RoleChips roles={taken.workbench} />
      {taken.state && taken.state !== 'active' ? (
        <p className="wb-panel__lead">{taken.state === 'unreachable'
          ? 'Its publisher does not answer now: its blocks and tools fail until it does.'
          : 'Its publisher no longer serves this site: its blocks and tools are refused. Disconnect it, or ask the publisher.'}</p>
      ) : null}
      <details className="palette-server__grant"
               data-test-id="palette-server-grant">
        <summary>{`What it may do on this site — ${permissions(taken.grant.length)}`}</summary>
        <GrantWords grant={taken.grant}
                    modules={modules} />
      </details>
      {problem ? <p className="wb-problem"
                    role="alert">{problem}</p> : null}
      {mayChange ? (
        asking ? (
          <div className="wb-actions">
            <span>{`Disconnect it? Its blocks leave the site and it can do nothing here any more.${taken.byDefault ? ' The platform will not add it again until you do.' : ''}`}</span>
            <button type="button"
                    className="wb-button wb-button--danger"
                    data-test-id="services-disconnect-confirm"
                    onClick={() => void disconnect()}>Disconnect</button>
            <button type="button"
                    className="wb-button"
                    onClick={() => setAsking(false)}>Keep it</button>
          </div>
        ) : (
          <div className="wb-actions">
            <button type="button"
                    className="wb-button"
                    data-test-id="services-disconnect"
                    onClick={() => setAsking(true)}>Disconnect…</button>
          </div>
        )
      ) : null}
    </section>
  );
}

/** installations of a palette as a table: the site, the version, who added it and when, its state */
function InstallationsTable({ rows, mayChange, busy, onChange }: { rows: readonly IInstallationShown[]; mayChange: boolean; busy: string | null; onChange: (installation: IInstallationShown) => void }) {
  return (
    <table className="wb-table">
      <thead>
        <tr>
          <th>Site</th>
          <th>Version</th>
          <th>Added</th>
          <th>State</th>
          <th aria-label="Change" />
        </tr>
      </thead>
      <tbody>
        {rows.map((installation) => (
          <tr key={installation.id}
              data-test-id="services-installation"
              data-installation={installation.id}>
            <td>
              <a href={installation.consumer}
                 target="_blank"
                 rel="noreferrer">{hostOf(installation.consumer)}</a>
            </td>
            <td>{installation.version}</td>
            <td>{`${dayOf(installation.createdAt)}${installation.person ? ` by ${installation.person.login}` : ''}`}</td>
            <td><InstallationPill status={installation.status} /></td>
            <td>
              {mayChange && (installation.status === 'active' || installation.status === 'revoked') ? (
                <button type="button"
                        className="wb-button"
                        data-test-id="services-installation-change"
                        disabled={busy !== null}
                        onClick={() => onChange(installation)}>{installation.status === 'active' ? 'Stop serving' : 'Serve again'}</button>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** a palette of this site's other sites add, its server running here: the sites using it — its owner stops and resumes serving one */
function ServerForOthers({ offer, path }: { offer: IOffer; path: string }) {
  const asked = useAsked<{ installations: IInstallationShown[]; mayChange: boolean }>(`${path}?installations`);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const all = (asked.value?.installations ?? []).filter((i) => i.brand === offer.brand);
  // the sites using it, or stopped by this one; the connections their sites ended — folded away
  const rows = all.filter((i) => i.status !== 'removed');
  const ended = all.filter((i) => i.status === 'removed');
  const change = async (installation: IInstallationShown) => {
    setBusy(installation.id);
    setProblem(null);
    try {
      await askHost(`${path}?installation=${encodeURIComponent(installation.id)}`, { method: installation.status === 'active' ? 'DELETE' : 'PUT' });
      // the area stays still from the request until the list read again arrives (code-conventions §14)
      await asked.reload();
    } catch (e) {
      setProblem(errorText(e));
    }
    setBusy(null);
  };
  return (
    <section className={`wb-panel palette-server${busy !== null ? ' wb-busy' : ''}`}
             aria-busy={busy !== null}
             data-test-id="palette-server"
             data-server="others"
             data-brand={offer.brand}>
      <h2 className="wb-panel__title">Other sites add it from here</h2>
      <p className="wb-panel__lead">{`Its server runs on this site, on this site's keys, for every site that adds it — version ${offer.version} is offered.`}</p>
      <RoleChips roles={offer.workbench} />
      <details className="palette-server__grant">
        <summary>{`What it asks of a site — ${permissions(offer.grant.length)}`}</summary>
        <GrantWords grant={offer.grant}
                    modules={null} />
      </details>
      {asked.failed ? <p className="wb-problem">{`Could not read who uses it: ${asked.failed}`}</p> : null}
      {problem ? <p className="wb-problem"
                    role="alert">{problem}</p> : null}
      {!asked.value && !asked.failed ? <p className="wb-note">Reading who uses it…</p> : null}
      {asked.value && !rows.length ? <p className="wb-note">{ended.length ? 'No site uses it now.' : 'No site has added it yet.'}</p> : null}
      {rows.length ? (
        <div data-test-id="services-installations">
          <InstallationsTable rows={rows}
                              mayChange={Boolean(asked.value?.mayChange)}
                              busy={busy}
                              onChange={(installation) => void change(installation)} />
        </div>
      ) : null}
      {ended.length ? (
        <details className="services-ended"
                 data-test-id="services-ended">
          <summary>{`Ended (${ended.length}) — sites that disconnected it, or moved to a newer version`}</summary>
          <InstallationsTable rows={ended}
                              mayChange={false}
                              busy={busy}
                              onChange={() => undefined} />
        </details>
      ) : null}
    </section>
  );
}

/**
 * Where a palette's server runs, on its page: at its publisher (what it may do here, disconnecting),
 * here for other sites too (the sites using it), or here as the site's own code.
 */
export function PaletteServer({ namespace, servers, roles }: { namespace: string; servers: IPaletteServers; roles?: IRoles }) {
  const taken = servers.listed?.services.find((s) => s.brand === namespace);
  if (taken && servers.path) {
    return <ServerAtPublisher taken={taken}
                              path={servers.path}
                              mayChange={servers.listed?.mayChange ?? false}
                              modules={servers.modules} />;
  }
  const offer = servers.offered.find((o) => o.brand === namespace);
  if (offer && servers.path) return <ServerForOthers offer={offer}
                                                     path={servers.path} />;
  const own = servers.modules?.some((m) => moduleParts(m.module).palette === namespace);
  // the parts it plays in the workbench are the palette's own, wherever its server runs
  return own ? (
    <>
      <p className="palette-server__here"
         data-test-id="palette-server"
         data-server="here">Its server runs on this site, as the site's own code.</p>
      <RoleChips roles={roles} />
    </>
  ) : null;
}

/** the palettes the host gives every site that this one does not have — its owner adds them again */
export function PalettesNotAdded({ servers }: { servers: IPaletteServers }) {
  const missing = (servers.listed?.defaults ?? []).filter((d) => !d.connected);
  if (!missing.length) return null;
  return (
    <section className="wb-section"
             data-test-id="services-defaults">
      <h2 className="wb-section__title">Given to every site</h2>
      <p className="wb-section__lead">The platform adds these palettes to every site, their server running at their publisher. This one does not have them — it stays so until you add them again.</p>
      <ul className="wb-cards">
        {missing.map((d) => (
          <li key={`${d.publisher}|${d.brand}`}
              className="wb-card"
              data-brand={d.brand}>
            <div className="wb-card__top">
              <span className="wb-card__title">{d.brand}</span>
              <span className="wb-pill">{d.declined ? 'Disconnected' : 'Not added'}</span>
            </div>
            <p className="wb-card__lead">{`Its server runs at ${hostOf(d.publisher)}.`}</p>
            {servers.listed?.mayChange ? (
              <div className="wb-card__foot">
                <span />
                <Link className="wb-button"
                      data-test-id="services-default-connect"
                      href={addPaletteHref(d.publisher, d.brand)}>Add again</Link>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---- adding a palette from another site ----

const readQuery = (name: string): string | null => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(name));

/** the query of the address in the browser's bar, the page staying where it is */
function replaceQuery(params: Record<string, string | null>): void {
  const url = new URL(window.location.href);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
  }
  window.history.replaceState(window.history.state, '', url);
}

/** the consent: who publishes it, what its server gets on this site in words — then the owner adds it */
function Consent({ publisher, offer, taken, path, mayChange, modules, onCancel }: {
  publisher: string;
  offer: IOffer;
  taken: ITaken | null;
  path: string;
  mayChange: boolean;
  modules: readonly IListedModule[] | null;
  onCancel: () => void;
}) {
  const go = useGo();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const add = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await askHost(path, { method: 'POST', body: JSON.stringify({ publisher, brand: offer.brand, version: offer.version, grant: offer.grant }) });
      go(paletteHref(offer.brand), true);
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  };
  const roles = rolesOf(offer.workbench);
  return (
    <div className={busy ? 'wb-busy' : undefined}
         aria-busy={busy}
         data-test-id="services-consent"
         data-brand={offer.brand}>
      <section className="wb-panel">
        <h1 className="wb-page__heading">{`Add ${offer.title}?`}</h1>
        {offer.description ? <p className="wb-panel__lead">{offer.description}</p> : null}
        <Facts rows={[
          ['From', hostOf(publisher)],
          ['Palette', offer.brand],
          ['Version', !taken ? offer.version
            : taken.version === offer.version ? `${offer.version} (added already — adding again replaces the connection)`
              : `${offer.version} (this site has ${taken.version} now — adding moves it)`],
        ]} />
      </section>

      <section className="wb-panel">
        <h2 className="wb-panel__title">What it gets</h2>
        <p className="wb-panel__lead">{`Its blocks join the site's palettes; in the workbench they work with the rights of the editor using them. Its server stays at ${hostOf(publisher)} and works on this site as the person who uses it — never beyond what that person may do here, and only this:`}</p>
        <GrantWords grant={offer.grant}
                    modules={modules} />
      </section>

      {roles.length ? (
        <section className="wb-panel">
          <h2 className="wb-panel__title">In the workbench it becomes</h2>
          <ul className="services-grant">
            {roles.map((role) => <li key={role}
                                     className="services-grant__line">{ROLE_WORDS[role]}</li>)}
          </ul>
        </section>
      ) : null}

      <section className="wb-panel">
        {problem ? <p className="wb-problem"
                      role="alert">{problem}</p> : null}
        {mayChange ? (
          <div className="wb-actions">
            <button type="button"
                    className="wb-button wb-button--main"
                    data-test-id="services-connect"
                    onClick={() => void add()}>{busy ? 'Adding…' : `Add ${offer.title}`}</button>
            <button type="button"
                    className="wb-button"
                    onClick={onCancel}>Cancel</button>
          </div>
        ) : <p className="wb-note">Only the site's owner adds palettes from other sites.</p>}
      </section>
    </div>
  );
}

/** a publishing site's address, the palettes it offers, the consent for the one chosen */
function AddPalette({ servers }: { servers: IPaletteServers }) {
  const path = servers.path!;
  const listed = servers.listed!;
  const [typed, setTyped] = useState(() => readQuery('publisher') ?? '');
  const [publisher, setPublisher] = useState<string | null>(() => originOfTyped(readQuery('publisher') ?? ''));
  const [brand, setBrand] = useState<string | null>(() => readQuery('brand'));
  const offers = useAsked<{ publisher: string; offered: IOffer[] }>(publisher ? `${path}?publisher=${encodeURIComponent(publisher)}` : null);
  const look = () => {
    const origin = originOfTyped(typed);
    setPublisher(origin);
    setBrand(null);
    replaceQuery({ publisher: origin, brand: null });
  };
  const choose = (chosen: string | null) => {
    setBrand(chosen);
    replaceQuery({ brand: chosen });
  };
  const offered = offers.value?.publisher === publisher ? offers.value.offered : null;
  const chosen = offered && brand ? offered.find((o) => o.brand === brand) ?? null : null;

  if (publisher && chosen) {
    return (
      <Consent publisher={publisher}
               offer={chosen}
               taken={listed.services.find((s) => s.brand === chosen.brand) ?? null}
               path={path}
               mayChange={listed.mayChange}
               modules={servers.modules}
               onCancel={() => choose(null)} />
    );
  }
  const typedProblem = typed.trim() && !originOfTyped(typed) ? 'An address of a site: assistant.example.com' : null;
  return (
    <div data-test-id="services-connect-page">
      <section className="wb-panel">
        <h1 className="wb-page__heading">Add a palette from another site</h1>
        <p className="wb-panel__lead">A site can offer its palettes to others: their blocks join this site's, their server stays at that site. Give its address to see what it offers — nothing is added before you agree to what it gets.</p>
        <form className="wb-actions"
              onSubmit={(e) => {
                e.preventDefault();
                look();
              }}>
          <input className="wb-input"
                 data-test-id="services-publisher"
                 aria-label="The publishing site's address"
                 placeholder="assistant.example.com"
                 value={typed}
                 onChange={(e) => setTyped(e.target.value)} />
          <button type="submit"
                  className="wb-button wb-button--main"
                  data-test-id="services-look"
                  disabled={!originOfTyped(typed)}>See what it offers</button>
        </form>
        {typedProblem ? <p className="wb-note">{typedProblem}</p> : null}
      </section>

      {publisher ? (
        <section className="wb-section"
                 data-test-id="services-offers">
          <h2 className="wb-section__title">{`What ${hostOf(publisher)} offers`}</h2>
          {offers.failed ? <p className="wb-problem">{offers.failed}</p> : null}
          {!offered && !offers.failed ? <p className="wb-note">Asking the site…</p> : null}
          {offered && !offered.length ? <p className="wb-note">It offers no palettes to other sites.</p> : null}
          {offered?.length ? (
            <ul className="wb-cards">
              {offered.map((offer) => (
                <li key={offer.brand}
                    className="wb-card"
                    data-test-id="services-offer"
                    data-brand={offer.brand}>
                  <div className="wb-card__top">
                    <span className="wb-card__title">{offer.title}</span>
                    <span className="wb-pill">{`v${offer.version}`}</span>
                  </div>
                  <p className="wb-card__lead">{offer.description ?? `The palette ${offer.brand}.`}</p>
                  <RoleChips roles={offer.workbench} />
                  <div className="wb-card__foot">
                    <span className="wb-card__meta">{`${permissions(offer.grant.length)} asked`}</span>
                    <button type="button"
                            className="wb-button"
                            data-test-id="services-review"
                            onClick={() => choose(offer.brand)}>Review</button>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

/** adding a palette from another site, on a page of its own (`/workbench/palettes/new`) */
export function AddPalettePage() {
  const servers = usePaletteServers();
  const body = (() => {
    if (servers.known && !servers.path) return <p className="wb-note">This site's host adds no palettes from other sites: every palette's server is the site's own code.</p>;
    if (servers.failed) return <p className="wb-problem">{`Could not read the site's palettes: ${servers.failed}`}</p>;
    if (!servers.path || !servers.listed || servers.modules === null) return <p className="wb-note">Reading the site's palettes…</p>;
    return <AddPalette servers={servers} />;
  })();
  return (
    <div className="wb-page wb-page--narrow"
         data-test-id="palette-add-page">
      <Link className="wb-back"
            data-test-id="palette-add-back"
            href={paletteHref()}>All tile palettes</Link>
      {body}
    </div>
  );
}

/** the button on the palettes' list that opens adding one — for the site's owner, where the host can */
export function AddPaletteButton({ servers }: { servers: IPaletteServers }) {
  return servers.path && servers.listed?.mayChange ? (
    <Link className="wb-button"
          data-test-id="palette-add-open"
          href={addPaletteHref()}>Add from another site</Link>
  ) : null;
}

