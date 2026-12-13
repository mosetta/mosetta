/**
 * @ui-surface cabinet.site — Project settings, portability, and handoffs to Workbench
 * @ui-case cabinet.site.domains-and-portability [browser] — Owner opens the Domains and Secrets handoffs from Cabinet settings
 */
// A SITE'S SETTINGS in the cabinet — `/sites/<name>/<tab>`: the site on top with its doors (the
// editor, the site), and what can be set of it, a tab each. The list of sites keeps its cards
// compact and leads here; a new setting is a new tab, not a longer card. Client-rendered like the
// list: the answer depends on the person's session (the same account, read by the cabinet's own code).
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { defineComponentSide, Link, useIsPreviewMode, useRouteParam } from '@mosetta/react';
import '@mosetta/ui/platform-theme.css';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { CabinetHelpers, ICONS, SignIn, SiteFace, STATUS_LABEL, TopBar, useAccount } from '../projects/cabinet';
import type { IProject } from '../projects/cabinet';
import { PortabilitySettings } from './portability';
import { siteIconToken } from './siteCommon';
import type { IIconAsk } from './siteCommon';
import '../projects/projects.styles.css';
import './site.styles.css';

interface ITab {
  readonly id: string;
  readonly title: string;
  render(): ReactNode;
}

function SecretsMovedNotice({ site }: { site: IProject }) {
  return (
    <section className="cab-settings__section"
             data-test-id="site-secrets-moved">
      <h2 className="cab-settings__title">Secrets moved to Workbench</h2>
      <p className="cab-settings__text">
        Manage project secrets and server settings directly inside this site&apos;s Workbench so permissions, scopes, and palettes stay in one place.
      </p>
      <div>
        <a className="cab-button cab-button--primary"
           data-test-id="site-secrets-workbench-link"
           href={`https://${site.host}/workbench/secrets`}>
          Open Secrets in Workbench
        </a>
      </div>
    </section>
  );
}

function DomainsMovedNotice({ site }: { readonly site: IProject }) {
  return (
    <section className="cab-settings__section"
             data-test-id="site-domains-moved">
      <h2 className="cab-settings__title">Domains moved to Workbench</h2>
      <p className="cab-settings__text">
        Find your site address, connect custom domains, and check DNS in this site&apos;s Workbench.
      </p>
      <div>
        <a className="cab-button cab-button--primary"
           data-test-id="site-domains-workbench-link"
           href={`https://${site.host}/workbench/domains`}>
          Open Domains in Workbench
        </a>
      </div>
    </section>
  );
}

// the site's tile palettes, domains and secrets are managed inside its workbench
function tabsOf(site: IProject): ITab[] {
  return [
    ...(site.secrets ? [{
      id: 'export',
      title: 'Export & Import',
      render: () => <PortabilitySettings site={site} />,
    }] : []),
    {
      id: 'domain',
      title: 'Your domain',
      render: () => <DomainsMovedNotice site={site} />,
    },
  ];
}

/**
 * The site's icon — its face here and in its editor, and the icon of every page in the
 * browser's tab unless a page names its own: a new one drawn, a picture from an address copied in,
 * or none.
 */
function IconSettings({ site }: { site: IProject }) {
  const preview = useIsPreviewMode();
  const [work, setWork] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [address, setAddress] = useState('');
  // the cabinet's own code sets it (site.server.ts); the account is read anew by itself once it is set
  const setIcon = useServerAction({ token: siteIconToken, start: EServerActionStart.START_MANUAL });
  useEffect(() => {
    if (!work) return;
    if (setIcon.isSuccess()) {
      const answer = setIcon.serverData;
      if (answer.ok) {
        setAsking(false);
        setAddress('');
      } else setFailure(answer.message);
      setWork(null);
    } else if (setIcon.isError()) {
      setFailure(setIcon.serverError.message ?? setIcon.serverError.code);
      setWork(null);
    }
  }, [setIcon, work]);
  const run = (words: string, ask: Omit<IIconAsk, 'id'>) => {
    if (preview) return;
    setWork(words);
    setFailure(null);
    setIcon.start?.({ id: site.id, ...ask });
  };
  return (
    <div className={`cab-icon-settings${work ? ' cab-icon-settings--frozen' : ''}`}
         data-test-id="site-icon-settings"
         aria-busy={work ? true : undefined}>
      {work ? <span>{work}</span> : (
        <>
          <button type="button"
                  className="cab-link-button"
                  data-test-id="site-icon-draw"
                  onClick={() => run('Drawing a new icon…', { draw: true })}>
            {site.icon ? 'Draw a new icon' : 'Draw an icon'}
          </button>
          <button type="button"
                  className="cab-link-button"
                  onClick={() => setAsking((open) => !open)}>
            From an address
          </button>
          {site.icon ? (
            <button type="button"
                    className="cab-link-button"
                    data-test-id="site-icon-remove"
                    onClick={() => run('Removing…', { remove: true })}>
              Remove
            </button>
          ) : null}
        </>
      )}
      {asking && !work ? (
        <form className="cab-icon-settings__address"
              onSubmit={(e) => {
                e.preventDefault();
                run('Copying the picture in…', { url: address.trim() });
              }}>
          <input type="url"
                 placeholder="https://example.com/favicon.png"
                 aria-label="The picture's address"
                 value={address}
                 onChange={(e) => setAddress(e.target.value)} />
          <button type="submit"
                  className="cab-button"
                  disabled={!address.trim()}>
            Use it
          </button>
        </form>
      ) : null}
      {failure ? <span className="cab-icon-settings__failure">{failure}</span> : null}
    </div>
  );
}

function SiteSettings({ site }: { site: IProject }) {
  const asked = useRouteParam('tab');
  const tabs = tabsOf(site);
  const secretsRedirect = asked === 'secrets';
  // a tab the address names, or the first there is
  const tab = tabs.find((candidate) => candidate.id === asked) ?? tabs[0];
  const live = site.status === 'active';
  return (
    <div className="cab-settings"
         data-test-id="site-settings"
         data-project={site.host}>
      <Link className="cab-back"
            href="/">← Your sites</Link>
      <div className="cab-settings__head">
        <SiteFace site={site}
                  size={44} />
        <div className="cab-card__title">
          <div className="cab-card__name-row">
            <h1 className="cab-card__name">{site.subdomain}</h1>
            <span className="cab-chip">{site.roles.join(', ')}</span>
            {!live ? <span className="cab-chip">{STATUS_LABEL[site.status]}</span> : null}
          </div>
          <span className="cab-card__host">{site.host}</span>
          {live ? <IconSettings site={site} /> : null}
        </div>
        {live ? (
          <div className="cab-settings__doors">
            <a className="cab-button cab-button--primary"
               href={`https://${site.host}/workbench`}>
              {ICONS.editor}
              Open the editor
            </a>
            <a className="cab-button"
               href={`https://${site.host}/`}>
              {ICONS.site}
              Open the site
            </a>
          </div>
        ) : null}
      </div>
      <nav className="cab-tabs"
           aria-label="Settings">
        {tabs.map((candidate) => (
          <Link key={candidate.id}
                className={`cab-tabs__tab${!secretsRedirect && candidate.id === tab.id ? ' cab-tabs__tab--on' : ''}`}
                data-test-id="site-settings-tab"
                data-tab={candidate.id}
                aria-current={!secretsRedirect && candidate.id === tab.id ? 'page' : undefined}
                replace
                href={CabinetHelpers.settingsPath(site, candidate.id)}>
            {candidate.title}
          </Link>
        ))}
      </nav>
      <div className="cab-settings__body"
           data-tab={secretsRedirect ? 'secrets' : tab.id}>
        {secretsRedirect ? <SecretsMovedNotice site={site} /> : tab.render()}
      </div>
    </div>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const preview = useIsPreviewMode();
    const { load, auth, accountUrl, theme } = useAccount();
    const name = useRouteParam('name');
    const account = load.state === 'ready' ? load.account : null;
    const site = account?.projects.find((candidate) => candidate.subdomain === name)
      ?? (preview ? (account?.projects[0] ?? null) : null);
    return (
      <div className="cab"
           data-test-id="cabinet-shell"
           data-theme={theme}>
        <TopBar account={account}
                auth={auth}
                accountUrl={accountUrl}
                status={load.state} />
        <main className="cab-main">
          {load.state === 'signed-out' && <SignIn auth={auth} />}
          {load.state === 'failed' && <p className="cab-problem">The site could not be loaded — {load.message}. Reload the page to try again.</p>}
          {load.state === 'loading' && <div className="cab-card cab-card--ghost cab-settings__ghost" />}
          {account && site && <SiteSettings site={site} />}
          {account && !site && (
            <p className="cab-quiet">
              {`None of your sites is called ${name ?? '…'} — `}
              <Link href="/">back to your sites</Link>
            </p>
          )}
        </main>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
