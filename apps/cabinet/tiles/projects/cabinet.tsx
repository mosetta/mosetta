// What the cabinet's pages share: the person's account as the cabinet's own code reads it from the
// registry (`myAccount`, projects.server.ts), the bar on top, the sign-in, and the settings of a
// site — the pages are the list of sites (projects) and one site's settings (site).
import { useEffect, useRef, useState } from 'react';
import { useAddToHead } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { Mosaic } from '@mosetta/ui';
import { myAccountToken } from './projectsCommon';

/** the host's description of itself — its sign-in service among the rest */
const PROJECT = '/__mosetta__/project';
const FONTS = 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500..750&family=IBM+Plex+Mono:wght@400;500&display=swap';

export interface IProject {
  readonly id: string;
  readonly subdomain: string;
  readonly host: string;
  readonly status: 'provisioning' | 'active' | 'suspended' | 'deleting';
  readonly mode: 'shared' | 'dedicated';
  /** the roles the person holds there, by name */
  readonly roles: readonly string[];
  readonly publicOrigin: string | null;
  /** the distributions it disconnected, by namespace */
  readonly disabledDistributions?: readonly string[];
  /** Removal is supported and allowed for this shared, unprotected site. */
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
  readonly id: string;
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
  REMOVE_FAILED: 'The site could not be removed. Check its status and try again',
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
  deleting: 'Removed',
};

/** where a site's settings live in the cabinet */
export const settingsPath = (site: Pick<IProject, 'subdomain'>, tab?: string): string => `/sites/${encodeURIComponent(site.subdomain)}${tab ? `/${tab}` : ''}`;

/**
 * A hint, on the platform's domain, of who signed in in this browser — for the landing to show their
 * name in place of "Sign in" (`mosetta_who`). A name to show, nothing it lets in: the cabinet asks for
 * a sign-in again whenever the session has gone. null — the hint is taken away (signing out).
 */
export function hintSignedIn(login: string | null): void {
  try {
    const labels = window.location.hostname.split('.');
    // platform.mosetta.org leaves it on mosetta.org, where the landing is; a host of two labels or an address keeps it its own
    const domain = labels.length > 2 && !/^\d+$/.test(labels[labels.length - 1]) ? `; Domain=${labels.slice(1).join('.')}` : '';
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = login
      ? `mosetta_who=${encodeURIComponent(login)}; Path=/; Max-Age=${60 * 60 * 24 * 30}; SameSite=Lax${domain}${secure}`
      : `mosetta_who=; Path=/; Max-Age=0; SameSite=Lax${domain}${secure}`;
  } catch { /* cookies denied: the landing says "Sign in" */ }
}

/**
 * The person's account and the sign-in service. Client-side: the answer depends on the person the
 * browser's session names. Read by the cabinet's own code; a site made, removed or changed asks it
 * again by itself (the actions invalidate the account's tag).
 */
export function useAccount(): { load: TLoad; auth: string | null | undefined; accountUrl: string | null } {
  const addToHead = useAddToHead();
  addToHead('cab-fonts', 'link', { rel: 'stylesheet', href: FONTS });
  const [auth, setAuth] = useState<string | null | undefined>(undefined);
  const [accountUrl, setAccountUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(PROJECT).then(async (res) => {
      const described = res.ok ? (await res.json()) as { authOrigin?: unknown; accountUrl?: unknown } : null;
      if (alive) {
        setAuth(typeof described?.authOrigin === 'string' ? described.authOrigin : null);
        setAccountUrl(typeof described?.accountUrl === 'string' ? described.accountUrl : null);
      }
    }).catch(() => alive && setAuth(null));
    return () => {
      alive = false;
    };
  }, []);
  const read = useServerAction({ token: myAccountToken, input: {} });
  const load: TLoad = read.isSuccess()
    ? read.serverData.ok
      ? { state: 'ready', account: read.serverData.account }
      : read.serverData.code === 'SIGN_IN_REQUIRED'
        ? { state: 'signed-out' }
        : { state: 'failed', message: read.serverData.message }
    : read.isError()
      ? read.serverError.code === 'INVALID_PASS'
        ? { state: 'signed-out' }
        : { state: 'failed', message: read.serverError.message ?? read.serverError.code }
      : { state: 'loading' };
  const login = load.state === 'ready' ? load.account.login : load.state === 'signed-out' ? null : undefined;
  useEffect(() => {
    if (login !== undefined) hintSignedIn(login);
  }, [login]);
  return { load, auth, accountUrl };
}

export function TopBar({ account, auth, accountUrl }: { account: IAccount | null; auth: string | null | undefined; accountUrl?: string | null }) {
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const accountMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const menu = accountMenu.current;
      if (menu?.open && !event.composedPath().includes(menu)) menu.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  const signOutHere = async () => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      const reply = await fetch('/__mosetta__/identity/logout?return=%2F', { method: 'POST', credentials: 'same-origin', redirect: 'follow' });
      const landed = new URL(reply.url);
      if (!reply.ok || landed.origin !== window.location.origin || landed.pathname !== '/__mosetta__/identity/signed-out') {
        throw new Error('Sign out did not finish. Please try again.');
      }
      hintSignedIn(null);
      window.location.assign(landed.toString());
    } catch {
      setSignOutError('Sign out did not finish. Please try again.');
    } finally {
      setSigningOut(false);
    }
  };
  return (
    <header className="cab-bar">
      <a className="cab-brand"
         href="/">
        <Mosaic seed="mosetta"
                size={22} />
        <span className="cab-brand__name">mosetta</span>
      </a>
      {account && auth ? (
        <details className="cab-who"
                 ref={accountMenu}
                 onBlur={(event) => {
                   if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
                 }}
                 onKeyDown={(event) => {
                   if (event.key !== 'Escape' || !event.currentTarget.open) return;
                   event.stopPropagation();
                   event.currentTarget.open = false;
                   event.currentTarget.querySelector('summary')?.focus();
                 }}>
          <summary className="cab-who__trigger"
                   aria-label={`Account: ${account.login}`}>
            <Mosaic seed={account.login.toLowerCase()}
                    size={24}
                    className="cab-who__tile" />
            <span className="cab-who__login">{account.login}</span>
          </summary>
          <div className="cab-who__panel">
            {accountUrl ? <a className="cab-who__action"
                             data-test-id="cab-account-link"
                             href={accountUrl}>Sessions and keys</a> : null}
            <button type="button"
                    className="cab-who__action"
                    aria-disabled={signingOut}
                    onClick={() => void signOutHere()}>{signingOut ? 'Signing out…' : 'Sign out'}</button>
            {signOutError ? <p className="cab-who__error"
                               role="alert">{signOutError}</p> : null}
          </div>
        </details>
      ) : accountUrl ? <a className="cab-who__trigger cab-who__trigger--link"
                          data-test-id="cab-account-link"
                          href={accountUrl}>Sessions and keys</a> : null}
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

