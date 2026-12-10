import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { useAddToHead, useIsPreviewMode } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { Mosaic, PlatformTheme, ThemeToggle, usePlatformTheme } from '@mosetta/ui';
import type { TPlatformTheme } from '@mosetta/ui';
import { CabinetError } from './cabinetErrors';
import {
  CabinetHelpers,
  PREVIEW_ACCOUNT,
  PREVIEW_ACCOUNT_URL,
  PREVIEW_AUTH_ORIGIN,
  PROBLEMS,
  STATUS_LABEL,
} from './cabinetModel';
import type { IAccount, IDistribution, IProject, TLoad } from './cabinetModel';
import { myAccountToken } from './projectsCommon';
import type { TMyAccount } from './projectsCommon';

export { CabinetError, CabinetHelpers, PROBLEMS, STATUS_LABEL };
export type { IAccount, IDistribution, IProject, TLoad };

const PROJECT = '/__mosetta__/project';
const FONTS = 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500..750&family=IBM+Plex+Mono:wght@400;500&display=swap';

/** A site's face: its icon, else the mosaic of its name. */
export function SiteFace({ site, size }: { site: IProject; size: number }): ReactElement {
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

const icon = (path: string): ReactElement => (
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
  editor: icon('M10.5 2.5l3 3L6 13H3v-3zM9 4l3 3'),
  site: icon('M9 3h4v4M13 3L7.5 8.5M11 9.5V13H3V5h3.5'),
  settings: icon('M14.94 7.12L14.94 8.88L13.15 9.24L12.52 10.77L13.53 12.29L12.29 13.53L10.77 12.52L9.24 13.15L8.88 14.94L7.12 14.94L6.76 13.15L5.23 12.52L3.71 13.53L2.47 12.29L3.48 10.77L2.85 9.24L1.06 8.88L1.06 7.12L2.85 6.76L3.48 5.23L2.47 3.71L3.71 2.47L5.23 3.48L6.76 2.85L7.12 1.06L8.88 1.06L9.24 2.85L10.77 3.48L12.29 2.47L13.53 3.71L12.52 5.23L13.15 6.76ZM10.2 8a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0Z'),
  remove: icon('M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 9h6.6l.7-9M6.7 7v4.5M9.3 7v4.5'),
  key: icon('M8.4 7.6L2.5 13.5M4.5 11.5L6 13M6.2 9.8l1.5 1.5M13.5 5.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z'),
  copy: icon('M5.5 5.5v-2h7v7h-2M3.5 5.5h7v7h-7Z'),
  signOut: icon('M6 3H3.5A1.5 1.5 0 0 0 2 4.5v7A1.5 1.5 0 0 0 3.5 13H6M10.5 11.5L14 8l-3.5-3.5M14 8H6'),
};

function resolveAccountLoad(read: ReturnType<typeof useServerAction<{}, TMyAccount>>): TLoad {
  if (read.isSuccess()) {
    if (read.serverData.ok) return { state: 'ready', account: read.serverData.account };
    if (read.serverData.code === 'SIGN_IN_REQUIRED') return { state: 'signed-out' };
    return { state: 'failed', message: read.serverData.message };
  }
  if (read.isError()) {
    if (read.serverError.code === 'INVALID_PASS') return { state: 'signed-out' };
    return {
      state: 'failed',
      message: read.serverError.message ?? read.serverError.code,
      ...(read.serverError.traceId ? { traceId: read.serverError.traceId } : {}),
    };
  }
  return { state: 'loading' };
}

export function useAccount(): { load: TLoad; auth: string | null | undefined; accountUrl: string | null; theme: TPlatformTheme } {
  const preview = useIsPreviewMode();
  const addToHead = useAddToHead();
  addToHead('cab-fonts', 'link', { rel: 'stylesheet', href: FONTS });
  addToHead('nc-theme-boot', 'script', {}, PlatformTheme.bootstrapScript());
  const { theme } = usePlatformTheme('dark');
  const [auth, setAuth] = useState<string | null | undefined>(undefined);
  const [accountUrl, setAccountUrl] = useState<string | null>(null);
  useEffect(() => {
    if (preview) return undefined;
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
  }, [preview]);
  const read = useServerAction({
    token: myAccountToken,
    input: {},
    start: preview ? EServerActionStart.START_MANUAL : undefined,
  });
  const load: TLoad = preview ? { state: 'ready', account: PREVIEW_ACCOUNT } : resolveAccountLoad(read);
  const login = load.state === 'ready' ? load.account.login : load.state === 'signed-out' ? null : undefined;
  useEffect(() => {
    if (!preview && login !== undefined) CabinetHelpers.setSignedInHint(login);
  }, [preview, login]);
  if (preview) return { load, auth: PREVIEW_AUTH_ORIGIN, accountUrl: PREVIEW_ACCOUNT_URL, theme };
  return { load, auth, accountUrl, theme };
}

function AuthenticatedHeaderControls({
  account,
  auth,
  accountUrl,
  signingOut,
  signOutError,
  onSignOut,
}: {
  readonly account: IAccount;
  readonly auth: string | null | undefined;
  readonly accountUrl?: string | null;
  readonly signingOut: boolean;
  readonly signOutError: string | null;
  readonly onSignOut: () => void;
}): ReactElement {
  return (
    <div className="cab-who-wrap">
      <div className="cab-who"
           data-test-id="cab-account-controls">
        <span className="cab-who__identity"
              data-test-id="cab-account-identity"
              aria-label={`Account: ${account.login}`}
              data-tooltip={account.login}>
          <Mosaic seed={account.login.toLowerCase()}
                  size={24}
                  className="cab-who__tile" />
          <span className="cab-who__login">{account.login}</span>
        </span>
        {accountUrl ? (
          <a className="cab-who__link"
             data-test-id="cab-account-link"
             href={accountUrl}
             aria-label="Sessions and keys"
             title="Sessions and keys"
             data-tooltip="Sessions and keys">
            {ICONS.key}
            <span className="cab-who__label">Sessions and keys</span>
          </a>
        ) : null}
        {auth ? (
          <button type="button"
                  className="cab-who__signout"
                  data-test-id="cab-sign-out"
                  data-pending={signingOut || undefined}
                  disabled={signingOut}
                  aria-busy={signingOut || undefined}
                  aria-label={signingOut ? 'Signing out…' : 'Sign out'}
                  title={signingOut ? 'Signing out…' : 'Sign out'}
                  data-tooltip={signingOut ? 'Signing out…' : 'Sign out'}
                  onClick={onSignOut}>
            {ICONS.signOut}
          </button>
        ) : null}
      </div>
      {signOutError ? (
        <p className="cab-who__error"
           data-test-id="cab-sign-out-error"
           role="alert">{signOutError}</p>
      ) : null}
    </div>
  );
}

export function TopBar({ account, auth, accountUrl, status }: {
  account: IAccount | null;
  auth: string | null | undefined;
  accountUrl?: string | null;
  status?: TLoad['state'];
}): ReactElement {
  const preview = useIsPreviewMode();
  const { theme, toggleTheme } = usePlatformTheme('dark');
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const signingOutRef = useRef(false);
  const resolvedStatus: TLoad['state'] = account ? 'ready' : (status ?? 'signed-out');

  const signOutHere = async (): Promise<void> => {
    if (preview || signingOutRef.current) return;
    signingOutRef.current = true;
    setSigningOut(true);
    setSignOutError(null);
    try {
      const reply = await fetch('/__mosetta__/identity/logout?return=%2F', {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'follow',
      });
      const landed = new URL(reply.url, window.location.origin);
      if (!reply.ok || landed.origin !== window.location.origin || landed.pathname !== '/__mosetta__/identity/signed-out') {
        throw new CabinetError('Sign out did not finish. Please try again.', { status: reply.status });
      }
      CabinetHelpers.setSignedInHint(null);
      window.location.assign(landed.toString());
    } catch (caught) {
      setSignOutError(Errors.toError(caught).message || 'Sign out did not finish. Please try again.');
    } finally {
      signingOutRef.current = false;
      setSigningOut(false);
    }
  };
  return (
    <header className="cab-bar"
            data-auth-state={resolvedStatus}>
      <a className="cab-brand"
         href="/">
        <Mosaic seed="mosetta"
                size={22} />
        <span className="cab-brand__name">mosetta</span>
      </a>
      <div className="cab-bar__actions">
        <ThemeToggle theme={theme}
                     onToggle={toggleTheme}
                     testId="cabinet-theme-toggle" />
        {resolvedStatus === 'loading' ? (
          <div className="cab-who cab-who--skeleton"
               data-test-id="cab-account-skeleton"
               aria-hidden="true">
            <span className="cab-who__sk-avatar" />
            <span className="cab-who__sk-line" />
          </div>
        ) : resolvedStatus === 'ready' && account ? (
          <AuthenticatedHeaderControls account={account}
                                       auth={auth}
                                       accountUrl={accountUrl}
                                       signingOut={signingOut}
                                       signOutError={signOutError}
                                       onSignOut={() => void signOutHere()} />
        ) : null}
      </div>
    </header>
  );
}

export function SignIn({ auth }: { auth: string | null | undefined }): ReactElement {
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

export function DomainSettings({ site }: { site: IProject }): ReactElement {
  return (
    <section className="cab-settings__section"
             data-test-id="site-domain">
      <h2 className="cab-settings__title">Serve it on your own domain</h2>
      <p className="cab-settings__text">Put these rules in the Vercel project of your domain: the blog paths are then served by this site while every address stays yours.</p>
      <textarea className="cab-settings__code"
                readOnly
                rows={12}
                spellCheck={false}
                value={CabinetHelpers.vercelRewrites(site.host)} />
    </section>
  );
}
