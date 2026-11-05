// What the cabinet's pages share: the person's account as the platform's Worker answers it
// (/__mosetta__/projects), the bar on top, the sign-in, and the settings of a site — the pages
// are the list of sites (projects) and one site's settings (site).
import { useCallback, useEffect, useState } from 'react';
import { Link, useAddToHead } from '@mosetta/react';
import { Mosaic } from '@mosetta/ui';

export const API = '/__mosetta__/projects';
/** the host's description of itself — its sign-in service among the rest */
const PROJECT = '/__mosetta__/project';
const FONTS = 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500..750&family=IBM+Plex+Mono:wght@400;500&display=swap';

export interface IProject {
  readonly id: string;
  readonly subdomain: string;
  readonly host: string;
  readonly status: 'provisioning' | 'active' | 'suspended' | 'deleting';
  readonly mode: 'shared' | 'dedicated';
  readonly role: 'owner' | 'editor';
  readonly publicOrigin: string | null;
  /** the distributions it disconnected, by namespace */
  readonly disabledDistributions?: readonly string[];
  /** the person may remove it — its owner, a shared site, not the template */
  readonly removable?: boolean;
  /** the namespace of its own code */
  readonly namespace?: string;
  /** the person sets its secrets — its owner, a shared site, on a platform that keeps them */
  readonly secrets?: boolean;
  /** its icon — its face here and every page's icon; none: its mosaic */
  readonly icon?: string | null;
}

/** a site's face: its icon, else the mosaic of its name */
export function SiteFace({ site, size }: { site: IProject; size: number }) {
  return site.icon ? (
    <img className="cab-face"
         src={site.icon}
         width={size}
         height={size}
         alt=""
         data-test-id="site-face" />
  ) : (
    <Mosaic seed={site.subdomain}
            size={size} />
  );
}

/** a distribution of the platform — what a site's owner connects or disconnects */
export interface IDistribution {
  readonly namespace: string;
  readonly title: string;
  readonly description?: string;
  readonly iconUrl?: string;
  /** the one the others are built on: always connected */
  readonly base: boolean;
}

export interface IAccount {
  readonly login: string;
  readonly limit: number;
  readonly owned: number;
  readonly projectsDomain: string;
  readonly projects: readonly IProject[];
  readonly distributions?: readonly IDistribution[];
}

export type TLoad = { state: 'loading' } | { state: 'signed-out' } | { state: 'failed'; message: string } | { state: 'ready'; account: IAccount };

export const PROBLEMS: Record<string, string> = {
  INVALID_SUBDOMAIN: 'This address cannot be used',
  SUBDOMAIN_TAKEN: 'This address is taken',
  LIMIT_REACHED: 'You have created as many sites as you may',
  TEMPLATE_MISSING: 'New sites cannot be created right now',
  SEED_FAILED: 'The site was created but its pages were not written — create it again with the same address',
  CROSS_ORIGIN: 'The request was refused',
  SIGN_IN_REQUIRED: 'Sign in again',
  OWNER_ONLY: 'Only an owner of the site connects tile palettes',
  UNKNOWN_DISTRIBUTION: 'The platform has no such tile palette',
  BASE_DISTRIBUTION: 'The UI kit stays connected — the others are built on it',
  CONFIRMATION_MISMATCH: 'The name typed is not the site\'s',
  TEMPLATE_PROTECTED: 'New sites are copied from this one — it stays',
  DEDICATED_PROJECT: 'A dedicated site is retired by the platform',
  REMOVE_FAILED: 'Not everything of the site could be removed — delete it again to finish',
  NO_SUCH_TOKEN: 'This token is already gone',
  SIGN_IN_GONE: 'No sign-in waits under this code — it expired or was already used. Run mosetta login again',
};

/** the cabinet's icons — drawn in the text's colour */
const icon = (path: string) => (
  <svg className="cab-icon"
       viewBox="0 0 16 16"
       aria-hidden="true">
    <path d={path}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

export const ICONS = {
  /** a pencil — the editor */
  editor: icon('M10.5 2.5l3 3L6 13H3v-3zM9 4l3 3'),
  /** out of here — the site in its own tab */
  site: icon('M9 3h4v4M13 3L7.5 8.5M11 9.5V13H3V5h3.5'),
  /** a cog — the settings */
  settings: icon('M14.94 7.12L14.94 8.88L13.15 9.24L12.52 10.77L13.53 12.29L12.29 13.53L10.77 12.52L9.24 13.15L8.88 14.94L7.12 14.94L6.76 13.15L5.23 12.52L3.71 13.53L2.47 12.29L3.48 10.77L2.85 9.24L1.06 8.88L1.06 7.12L2.85 6.76L3.48 5.23L2.47 3.71L3.71 2.47L5.23 3.48L6.76 2.85L7.12 1.06L8.88 1.06L9.24 2.85L10.77 3.48L12.29 2.47L13.53 3.71L12.52 5.23L13.15 6.76ZM10.2 8a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0Z'),
  /** a bin — removing */
  remove: icon('M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 9h6.6l.7-9M6.7 7v4.5M9.3 7v4.5'),
  /** a key — access tokens */
  key: icon('M8.4 7.6L2.5 13.5M4.5 11.5L6 13M6.2 9.8l1.5 1.5M13.5 5.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z'),
  /** two sheets — copying */
  copy: icon('M5.5 5.5v-2h7v7h-2M3.5 5.5h7v7h-7Z'),
};

export const STATUS_LABEL: Record<IProject['status'], string> = {
  provisioning: 'Being created',
  active: 'Live',
  suspended: 'Suspended',
  deleting: 'Being deleted',
};

/** the person's access tokens — programs acting as them */
export const TOKENS_PAGE = '/tokens';

/** where a site's settings live in the cabinet */
export const settingsPath = (site: Pick<IProject, 'subdomain'>, tab?: string): string => `/sites/${encodeURIComponent(site.subdomain)}${tab ? `/${tab}` : ''}`;

/**
 * The person's account and the sign-in service. Client-side: the answer depends on the session the
 * browser carries. `setAccount` takes the account an answer carried (a site created, a switch turned).
 */
export function useAccount(): { load: TLoad; auth: string | null | undefined; setAccount: (account: IAccount) => void } {
  const addToHead = useAddToHead();
  addToHead('cab-fonts', 'link', { rel: 'stylesheet', href: FONTS });
  const [load, setLoad] = useState<TLoad>({ state: 'loading' });
  const [auth, setAuth] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    fetch(PROJECT).then(async (res) => {
      const described = res.ok ? (await res.json()) as { authOrigin?: unknown } : null;
      if (alive) setAuth(typeof described?.authOrigin === 'string' ? described.authOrigin : null);
    }).catch(() => alive && setAuth(null));
    fetch(API).then(async (res) => {
      if (!alive) return;
      if (res.status === 401) return setLoad({ state: 'signed-out' });
      if (!res.ok) return setLoad({ state: 'failed', message: `the platform answered ${res.status}` });
      setLoad({ state: 'ready', account: (await res.json()) as IAccount });
    }).catch((e) => alive && setLoad({ state: 'failed', message: String((e as Error).message ?? e) }));
    return () => {
      alive = false;
    };
  }, []);
  const setAccount = useCallback((account: IAccount) => setLoad({ state: 'ready', account }), []);
  return { load, auth, setAccount };
}

export function TopBar({ account, auth }: { account: IAccount | null; auth: string | null | undefined }) {
  return (
    <header className="cab-bar">
      <a className="cab-brand"
         href="/">
        <Mosaic seed="mosetta"
                size={22} />
        <span className="cab-brand__name">mosetta</span>
      </a>
      {account && auth && (
        <div className="cab-who">
          <Mosaic seed={account.login.toLowerCase()}
                  size={22}
                  className="cab-who__tile" />
          <span className="cab-who__login">{account.login}</span>
          <Link className="cab-who__out"
                data-test-id="cab-tokens-link"
                href={TOKENS_PAGE}>Access tokens</Link>
          <a className="cab-who__out"
             href={`${auth}/logout?return=${encodeURIComponent(`${window.location.origin}/`)}`}>Sign out</a>
        </div>
      )}
    </header>
  );
}

/** the sign-in service: undefined while the host is asked, null when it names none */
export function SignIn({ auth }: { auth: string | null | undefined }) {
  return (
    <section className="cab-signin">
      <Mosaic seed="mosetta"
              size={96}
              className="cab-signin__tile" />
      <h1 className="cab-signin__title">Your sites, block by block</h1>
      <p className="cab-signin__text">Sign in to open your sites and the editor that builds their pages.</p>
      {auth === undefined
        ? null
        : auth
          ? <a className="cab-button cab-button--primary"
               href={`${auth}/start?return=${encodeURIComponent(window.location.href)}`}>Sign in</a>
          : <p className="cab-problem">Signing in is not set up for this installation.</p>}
    </section>
  );
}

/** the rewrite rules a client puts in front of their domain — the shape a Vercel project takes */
function rewritesFor(host: string): string {
  const origin = `https://${host}`;
  return JSON.stringify({
    trailingSlash: false,
    rewrites: [
      { source: '/blog', destination: `${origin}/blog` },
      { source: '/blog/:path*', destination: `${origin}/blog/:path*` },
      { source: '/:lang([a-z]{2})/blog', destination: `${origin}/:lang/blog` },
      { source: '/:lang([a-z]{2})/blog/:path*', destination: `${origin}/:lang/blog/:path*` },
      { source: '/blog-sitemap.xml', destination: `${origin}/sitemap.xml` },
    ],
  }, null, 2);
}

/** a site's blog served on the client's own domain: the rules for its Vercel project */
export function DomainSettings({ site }: { site: IProject }) {
  return (
    <section className="cab-settings__section"
             data-test-id="site-domain">
      <h2 className="cab-settings__title">Serve it on your own domain</h2>
      <p className="cab-settings__text">Put these rules in the Vercel project of your domain: the blog paths are then served by this site while every address stays yours.</p>
      <textarea className="cab-settings__code"
                readOnly
                rows={12}
                spellCheck={false}
                value={rewritesFor(site.host)} />
    </section>
  );
}

/**
 * The distributions a site is built with, its owner's to choose (ADR-0059). Disconnecting one has
 * its consequences at once: the editor offers its blocks no more, and its blocks leave every page
 * of the site — the page says so before the switch is turned.
 */
export function DistributionSettings({ site, distributions, onAccount }: { site: IProject; distributions: readonly IDistribution[]; onAccount: (account: IAccount) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const disabled = site.disabledDistributions ?? [];
  const connected = distributions.length - disabled.filter((n) => distributions.some((d) => d.namespace === n)).length;
  const toggle = async (namespace: string, on: boolean) => {
    setBusy(namespace);
    setProblem(null);
    const next = on ? disabled.filter((n) => n !== namespace) : [...disabled, namespace];
    try {
      const res = await fetch(`${API}/${encodeURIComponent(site.id)}/distributions`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ disabled: next }),
      });
      const body = (await res.json()) as { account?: IAccount; error?: { code: string; message?: string } };
      if (res.ok && body.account) onAccount(body.account);
      else setProblem(PROBLEMS[body.error?.code ?? ''] ?? `The change was not saved (${res.status})`);
    } catch (e) {
      setProblem(`The change was not saved — ${String((e as Error).message ?? e)}`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="cab-settings__section cab-distributions"
             data-test-id="site-distributions">
      <h2 className="cab-settings__title">{`Tile palettes · ${connected} of ${distributions.length} connected`}</h2>
      <p className="cab-settings__text">Turning one off takes its blocks off every page of this site at once — published or previewed — and the editor stops offering them. The pages keep them: the editor marks each one, to delete or to keep until you turn the tile palette back on.</p>
      <ul className="cab-distributions__list">
        {distributions.map((d) => {
          const on = !disabled.includes(d.namespace);
          return (
            <li key={d.namespace}
                className="cab-distributions__item"
                data-distribution={d.namespace}>
              {d.iconUrl ? <img className="cab-distributions__icon"
                                src={d.iconUrl}
                                alt="" /> : null}
              <span className="cab-distributions__words">
                <span className="cab-distributions__title">{d.title}</span>
                {d.description ? <span className="cab-distributions__description">{d.description}</span> : null}
              </span>
              <label className="cab-switch"
                     title={d.base ? 'The others are built on it — it stays connected' : on ? 'Disconnect' : 'Connect'}>
                <input type="checkbox"
                       role="switch"
                       data-test-id="site-distribution-switch"
                       checked={on}
                       disabled={d.base || busy !== null}
                       onChange={(e) => void toggle(d.namespace, e.target.checked)} />
                <span className="cab-switch__track"
                      aria-hidden="true" />
              </label>
            </li>
          );
        })}
      </ul>
      {problem ? <p className="cab-distributions__problem"
                    role="alert">{problem}</p> : null}
    </section>
  );
}
