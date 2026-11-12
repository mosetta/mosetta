// THE SITE'S SERVICES (ADR-0090) — palettes whose server runs at another site: their blocks join
// this site's, their actions run at their publisher and work here as the person who uses them,
// within what the site's owner allowed. The host keeps the connections (capability `services`); the
// workbench shows them and asks the host to change them — it knows no service in particular.
//
//   /workbench/services          → cards: the services the site takes, those the host offers every
//                                  site that this one turned down, and those the site offers others
//   /workbench/services/<brand>  → one of them: what it may do here, its state at its publisher,
//                                  disconnecting — or, for one the site offers, the sites using it
//   /workbench/services/new      → connecting another: a publisher's address, what it offers, and
//                                  the consent — what the service gets, in words — before connecting
//
// What a grant means is read off the site itself: a palette word (`brand` or `brand/tile`) is the
// tools of those modules on this site's own list; the host's doors (`@previews`, `@media`…) are words
// of the protocol.
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useRouter } from '@mosetta/react';
import type { IDescribedAction } from '@mosetta/server-action/core';
import { basePathOf, NEW_ITEM, pathOfView } from '../workbench/workbenchAddress';
import { useHostDescription } from '../workbench/projectInfo';
import { moduleParts } from './apiView';
import './workbenchPage.css';

// ---- what the host and the site say ----

/** the parts a service plays in a workbench */
interface IRoles {
  readonly assistant?: string;
  readonly transcribe?: string;
}

/** a service the site takes, as its host lists it for the editors (never its key) */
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

/** a service the host gives every site — whether this one has it, and whether its owner turned it down */
interface IDefaultShown {
  readonly publisher: string;
  readonly brand: string;
  readonly connected: boolean;
  readonly declined: boolean;
}

interface IServicesListed {
  readonly services: readonly ITaken[];
  readonly defaults: readonly IDefaultShown[];
  /** the person may connect and disconnect (the site's owner) */
  readonly mayChange: boolean;
}

/** a service a site offers — what the consent shows */
interface IOffer {
  readonly brand: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly grant: readonly string[];
  readonly workbench?: IRoles;
}

/** an installation of one of this site's services at another site */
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

/** where the host keeps the services — `known` false until it said; null path: it keeps none */
function useServicesPath(): { readonly path: string | null; readonly known: boolean } {
  const { info, known } = useHostDescription();
  return { path: info?.capabilities.services ?? null, known };
}

/** the site's own list: its modules (what a grant means here) and the services it offers others */
function useSiteListing(): IAsked<{ modules: readonly IListedModule[]; services: readonly IOffer[] }> {
  const asked = useAsked<{ modules?: IListedModule[]; services?: IOffer[] }>('/api/server-action/');
  return {
    value: asked.value ? { modules: asked.value.modules ?? [], services: asked.value.services ?? [] } : null,
    failed: asked.failed,
  };
}

// ---- addresses and moves ----

const workbenchBase = (): string => basePathOf(null, typeof window === 'undefined' ? '/workbench' : window.location.pathname);

/** the services, one of them, or connecting another (NEW_ITEM) */
export const servicesHref = (service?: string): string => pathOfView(workbenchBase(), service ? { view: 'services', service } : { view: 'services' }).pathname;

/** connecting a service of a publisher's — the consent, when the brand is named */
const connectHref = (publisher: string, brand?: string): string => {
  const params = new URLSearchParams({ publisher, ...(brand ? { brand } : {}) });
  return `${servicesHref(NEW_ITEM)}?${params.toString()}`;
};

function useGo(): (href: string, replace?: boolean) => void {
  const router = useRouter();
  return useCallback((href: string, replace = false) => {
    void (replace ? router.replace(href) : router.navigate(href)).then((moved) => {
      if (!moved) window.location.assign(href);
    });
  }, [router]);
}

const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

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

/** the host's own doors a service may be given, as the consent says them */
const DOORS: Record<string, { readonly title: string; readonly about: string }> = {
  '@previews': { title: 'Share previews', about: 'Make links that show a draft to whoever holds them, for up to a week.' },
  '@media': { title: 'Upload media', about: 'Put pictures and files into the site\'s media.' },
  '@code': { title: 'Change the site\'s own blocks', about: 'Read, change, check and release the code of the site\'s tile palette.' },
  '@icon': { title: 'Set the site\'s icon', about: 'Draw the icon every page of the site shows and set it.' },
  '@repositories': { title: 'Read linked repositories', about: 'Read the GitHub repositories linked to the site that the person can reach.' },
};

/** the parts a service plays in the workbench, as the consent says them */
const ROLE_WORDS: Record<keyof IRoles, string> = {
  assistant: 'The workbench\'s assistant: the chat and the assistant\'s room talk to it',
  transcribe: 'Dictation: what you say into the workbench\'s fields is written out by it',
};

const rolesOf = (roles: IRoles | undefined): (keyof IRoles)[] => (Object.keys(ROLE_WORDS) as (keyof IRoles)[]).filter((role) => roles?.[role]);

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
 * What a grant lets a service do, a line a word: the host's doors by their words, a palette's
 * modules by the tools they give on this site — `modules` null: the site the grant is for is
 * another one, its tools unknown here.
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
                ? 'Its tools on the site that takes it, as the person using it.'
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
                                 className="wb-chip wb-chip--role">{role === 'assistant' ? 'Assistant' : 'Dictation'}</span>)}
    </span>
  ) : null;
}

/** how a connection stands at its publisher, as a pill */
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

/** an installation's status, as a pill */
function InstallationPill({ status }: { status: string }) {
  const [modifier, words] = status === 'active' ? ['on', 'Using it']
    : status === 'removed' ? ['', 'Disconnected it']
      : status === 'revoked' ? ['off', 'Stopped by you']
        : ['off', status];
  return <span className={`wb-pill${modifier ? ` wb-pill--${modifier}` : ''}`}>{words}</span>;
}

// ---- the list ----

function TakenCard({ service }: { service: ITaken }) {
  return (
    <li className="wb-card"
        data-test-id="services-taken"
        data-brand={service.brand}>
      <div className="wb-card__top">
        <Link className="wb-card__title"
              href={servicesHref(service.brand)}>{service.brand}</Link>
        <span className="wb-pill">{`v${service.version}`}</span>
      </div>
      <p className="wb-card__lead">{`From ${hostOf(service.publisher)}. ${service.byDefault ? 'The platform gives it every site.' : `Connected by ${service.by}.`}`}</p>
      <RoleChips roles={service.workbench} />
      <div className="wb-card__foot">
        <span className="wb-card__meta">{`${service.grant.length} ${service.grant.length === 1 ? 'permission' : 'permissions'} · since ${dayOf(service.at)}`}</span>
        <Link className="wb-button"
              data-test-id="services-open"
              href={servicesHref(service.brand)}>Details</Link>
      </div>
    </li>
  );
}

function OfferedCard({ offer, using }: { offer: IOffer; using: number | null }) {
  return (
    <li className="wb-card"
        data-test-id="services-offered"
        data-brand={offer.brand}>
      <div className="wb-card__top">
        <Link className="wb-card__title"
              href={servicesHref(offer.brand)}>{offer.title}</Link>
        <span className="wb-pill">{`v${offer.version}`}</span>
      </div>
      <p className="wb-card__lead">{offer.description ?? `The palette ${offer.brand}, served from this site.`}</p>
      <div className="wb-card__foot">
        <span className="wb-card__meta">{using === null ? 'Reading who uses it…' : using ? `${using} ${using === 1 ? 'site uses' : 'sites use'} it` : 'No site uses it yet'}</span>
        <Link className="wb-button"
              href={servicesHref(offer.brand)}>Who uses it</Link>
      </div>
    </li>
  );
}

export function ServicesView() {
  const { path, known } = useServicesPath();
  const listed = useAsked<IServicesListed>(path);
  const listing = useSiteListing();
  const offered = listing.value?.services ?? [];
  const installations = useAsked<{ installations: IInstallationShown[] }>(path && offered.length ? `${path}?installations` : null);
  const using = (brand: string): number | null => (installations.value
    ? new Set(installations.value.installations.filter((i) => i.brand === brand && i.status === 'active').map((i) => i.consumer)).size
    : null);
  const turnedDown = (listed.value?.defaults ?? []).filter((d) => !d.connected);

  if (known && !path) {
    return (
      <div className="wb-page"
           data-test-id="services-view">
        <h1 className="wb-page__heading">Services</h1>
        <p className="wb-page__intro">This site's host keeps no services: its palettes are all its own code.</p>
      </div>
    );
  }
  return (
    <div className="wb-page"
         data-test-id="services-view">
      <div className="wb-page__header">
        <div>
          <h1 className="wb-page__heading">Services</h1>
          <p className="wb-page__intro">Palettes another site runs for this one. Their blocks join the site's; their server stays with the site that publishes them and works here as the person using it — only as far as you allowed.</p>
        </div>
        {listed.value?.mayChange ? (
          <Link className="wb-button wb-button--main"
                data-test-id="services-connect-open"
                href={servicesHref(NEW_ITEM)}>Connect a service</Link>
        ) : null}
      </div>
      {listed.failed ? <p className="wb-problem">{`Could not read the site's services: ${listed.failed}`}</p> : null}
      {!listed.value && !listed.failed ? <p className="wb-note">Reading the site's services…</p> : null}
      {listed.value ? (
        listed.value.services.length ? (
          <ul className="wb-cards"
              data-test-id="services-list">
            {listed.value.services.map((service) => <TakenCard key={service.brand}
                                                               service={service} />)}
          </ul>
        ) : (
          <div className="wb-empty"
               data-test-id="services-list">
            <p>The site takes no services. A service is a palette another site runs — an assistant, a shop's checkout — connected here with what it may do in words.</p>
            {listed.value.mayChange ? <Link className="wb-button wb-button--main"
                                            href={servicesHref(NEW_ITEM)}>Connect a service</Link> : null}
          </div>
        )
      ) : null}

      {turnedDown.length ? (
        <section className="wb-section"
                 data-test-id="services-defaults">
          <h2 className="wb-section__title">Offered to every site</h2>
          <p className="wb-section__lead">The platform connects these to every site. This one does not have them — it stays so until you connect them again.</p>
          <ul className="wb-cards">
            {turnedDown.map((d) => (
              <li key={`${d.publisher}|${d.brand}`}
                  className="wb-card"
                  data-brand={d.brand}>
                <div className="wb-card__top">
                  <span className="wb-card__title">{d.brand}</span>
                  <span className="wb-pill">{d.declined ? 'Disconnected' : 'Not connected'}</span>
                </div>
                <p className="wb-card__lead">{`From ${hostOf(d.publisher)}.`}</p>
                {listed.value?.mayChange ? (
                  <div className="wb-card__foot">
                    <span />
                    <Link className="wb-button"
                          data-test-id="services-default-connect"
                          href={connectHref(d.publisher, d.brand)}>Connect again</Link>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {offered.length ? (
        <section className="wb-section"
                 data-test-id="services-own">
          <h2 className="wb-section__title">This site offers</h2>
          <p className="wb-section__lead">Palettes of this site that other sites take as services: they run here, on this site's keys.</p>
          <ul className="wb-cards">
            {offered.map((offer) => <OfferedCard key={offer.brand}
                                                 offer={offer}
                                                 using={using(offer.brand)} />)}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

// ---- one service ----

function Facts({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="wb-facts">
      {rows.map(([term, value]) => [<dt key={`${term}-t`}>{term}</dt>, <dd key={`${term}-d`}>{value}</dd>])}
    </dl>
  );
}

/** a service the site takes: what it may do here, how it stands, disconnecting it */
function TakenService({ service, path, mayChange, modules }: { service: ITaken; path: string; mayChange: boolean; modules: readonly IListedModule[] | null }) {
  const go = useGo();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const disconnect = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await askHost(`${path}?brand=${encodeURIComponent(service.brand)}`, { method: 'DELETE' });
      go(servicesHref(), true);
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  };
  const roles = rolesOf(service.workbench);
  return (
    <div className={busy ? 'wb-busy' : undefined}
         aria-busy={busy}
         data-test-id="services-service"
         data-brand={service.brand}>
      <section className="wb-panel">
        <div className="wb-card__top">
          <h1 className="wb-page__heading">{service.brand}</h1>
          <StatePill state={service.state} />
        </div>
        <Facts rows={[
          ['Published by', <a key="p"
                              href={service.publisher}
                              target="_blank"
                              rel="noreferrer">{hostOf(service.publisher)}</a>],
          ['Version', service.version],
          ['Connected', service.byDefault ? `${dayOf(service.at)} — the platform gives it every site` : `${dayOf(service.at)} by ${service.by}`],
        ]} />
        {service.state && service.state !== 'active' ? (
          <p className="wb-panel__lead">{service.state === 'unreachable'
            ? 'Its publisher does not answer now: its blocks and tools fail until it does.'
            : 'Its publisher no longer serves this site: its blocks and tools are refused. Disconnect it, or ask the publisher.'}</p>
        ) : null}
      </section>

      <section className="wb-panel">
        <h2 className="wb-panel__title">What it may do on this site</h2>
        <p className="wb-panel__lead">It works as the person who uses it — never beyond what that person may do here, and only this:</p>
        <GrantWords grant={service.grant}
                    modules={modules} />
      </section>

      {roles.length ? (
        <section className="wb-panel">
          <h2 className="wb-panel__title">In the workbench</h2>
          <ul className="services-grant">
            {roles.map((role) => <li key={role}
                                     className="services-grant__line">{ROLE_WORDS[role]}</li>)}
          </ul>
        </section>
      ) : null}

      <section className="wb-panel">
        <h2 className="wb-panel__title">Disconnect</h2>
        <p className="wb-panel__lead">
          {`Its blocks leave the site's palettes and it can do nothing here any more; its publisher is told.${service.byDefault ? ' The platform will not connect it again until you do.' : ''}`}
        </p>
        {problem ? <p className="wb-problem"
                      role="alert">{problem}</p> : null}
        {!mayChange ? <p className="wb-note">Only the site's owner connects and disconnects services.</p> : asking ? (
          <div className="wb-actions">
            <span>{`Disconnect ${service.brand}?`}</span>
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
        )}
      </section>
    </div>
  );
}

/** installations of a service as a table: the site, the version, who connected it and when, its state */
function InstallationsTable({ rows, mayChange, busy, onChange }: { rows: readonly IInstallationShown[]; mayChange: boolean; busy: string | null; onChange: (installation: IInstallationShown) => void }) {
  return (
    <table className="wb-table">
      <thead>
        <tr>
          <th>Site</th>
          <th>Version</th>
          <th>Connected</th>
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

/** a service the site offers: what it asks of a site, the sites using it — its owner stops and resumes serving one */
function OfferedService({ offer, path }: { offer: IOffer; path: string }) {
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
  const held = busy !== null;
  return (
    <div data-test-id="services-own-service"
         data-brand={offer.brand}>
      <section className="wb-panel">
        <div className="wb-card__top">
          <h1 className="wb-page__heading">{offer.title}</h1>
          <span className="wb-pill">{`v${offer.version}`}</span>
        </div>
        {offer.description ? <p className="wb-panel__lead">{offer.description}</p> : null}
        <p className="wb-panel__lead">{`Other sites connect it as the palette ${offer.brand}: it runs here, on this site's keys.`}</p>
      </section>

      <section className="wb-panel">
        <h2 className="wb-panel__title">What it asks of a site</h2>
        <GrantWords grant={offer.grant}
                    modules={null} />
        <RoleChips roles={offer.workbench} />
      </section>

      <section className={`wb-panel${held ? ' wb-busy' : ''}`}
               aria-busy={held}
               data-test-id="services-installations">
        <h2 className="wb-panel__title">Sites using it</h2>
        {asked.failed ? <p className="wb-problem">{`Could not read who uses it: ${asked.failed}`}</p> : null}
        {problem ? <p className="wb-problem"
                      role="alert">{problem}</p> : null}
        {!asked.value && !asked.failed ? <p className="wb-note">Reading who uses it…</p> : null}
        {asked.value && !rows.length ? <p className="wb-note">{ended.length ? 'No site uses it now.' : 'No site has connected it yet.'}</p> : null}
        {rows.length ? <InstallationsTable rows={rows}
                                           mayChange={Boolean(asked.value?.mayChange)}
                                           busy={busy}
                                           onChange={(installation) => void change(installation)} /> : null}
        {ended.length ? (
          <details className="services-ended"
                   data-test-id="services-ended">
            <summary>{`Ended connections (${ended.length}) — sites that disconnected it, or moved to a newer version`}</summary>
            <InstallationsTable rows={ended}
                                mayChange={false}
                                busy={busy}
                                onChange={() => undefined} />
          </details>
        ) : null}
      </section>
    </div>
  );
}

// ---- connecting a service ----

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

/** the consent: who publishes it, what it gets on this site in words — then the owner connects it */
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
  const connect = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await askHost(path, { method: 'POST', body: JSON.stringify({ publisher, brand: offer.brand, version: offer.version, grant: offer.grant }) });
      go(servicesHref(offer.brand), true);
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
        <h1 className="wb-page__heading">{`Connect ${offer.title}?`}</h1>
        {offer.description ? <p className="wb-panel__lead">{offer.description}</p> : null}
        <Facts rows={[
          ['Published by', hostOf(publisher)],
          ['Palette', offer.brand],
          ['Version', !taken ? offer.version
            : taken.version === offer.version ? `${offer.version} (connected already — connecting again replaces the connection)`
              : `${offer.version} (this site has ${taken.version} now — connecting moves it)`],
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
                    onClick={() => void connect()}>{busy ? 'Connecting…' : `Connect ${offer.title}`}</button>
            <button type="button"
                    className="wb-button"
                    onClick={onCancel}>Cancel</button>
          </div>
        ) : <p className="wb-note">Only the site's owner connects services.</p>}
      </section>
    </div>
  );
}

/** connecting a service: a publisher's address, its offers, the consent for the one chosen */
function ConnectService({ path, listed, modules }: { path: string; listed: IServicesListed; modules: readonly IListedModule[] | null }) {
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
               modules={modules}
               onCancel={() => choose(null)} />
    );
  }
  const typedProblem = typed.trim() && !originOfTyped(typed) ? 'An address of a site: assistant.example.com' : null;
  return (
    <div data-test-id="services-connect-page">
      <section className="wb-panel">
        <h1 className="wb-page__heading">Connect a service</h1>
        <p className="wb-panel__lead">A service is offered by a site: give its address to see what it offers. Nothing is connected before you agree to what it gets.</p>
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
          {offered && !offered.length ? <p className="wb-note">It offers no services.</p> : null}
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
                    <span className="wb-card__meta">{`${offer.grant.length} ${offer.grant.length === 1 ? 'permission' : 'permissions'} asked`}</span>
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

/** one service on a page of its own — taken, offered by this site — or connecting another (NEW_ITEM) */
export function ServicePage({ name }: { name: string }) {
  const { path, known } = useServicesPath();
  const listed = useAsked<IServicesListed>(path ? `${path}?check` : null);
  const listing = useSiteListing();
  const modules = listing.value?.modules ?? (listing.failed ? [] : null);
  const body = (() => {
    if (known && !path) return <p className="wb-note">This site's host keeps no services.</p>;
    if (listed.failed) return <p className="wb-problem">{`Could not read the site's services: ${listed.failed}`}</p>;
    if (!path || !listed.value || (!listing.value && !listing.failed)) return <p className="wb-note">Reading the site's services…</p>;
    if (name === NEW_ITEM) return <ConnectService path={path}
                                                  listed={listed.value}
                                                  modules={modules} />;
    const taken = listed.value.services.find((s) => s.brand === name);
    if (taken) return <TakenService service={taken}
                                    path={path}
                                    mayChange={listed.value.mayChange}
                                    modules={modules} />;
    const offer = listing.value?.services.find((s) => s.brand === name);
    if (offer) return <OfferedService offer={offer}
                                      path={path} />;
    return <p className="wb-note"
              data-test-id="services-missing">{`The site neither takes nor offers a service called “${name}”.`}</p>;
  })();
  return (
    <div className="wb-page wb-page--narrow"
         data-test-id="services-page">
      <Link className="wb-back"
            data-test-id="services-back"
            href={servicesHref()}>All services</Link>
      {body}
    </div>
  );
}
