// A SITE'S SETTINGS in the cabinet — `/sites/<name>/<tab>`: the site on top with its doors (the
// editor, the site), and what can be set of it, a tab each. The list of sites keeps its cards
// compact and leads here; a new setting is a new tab, not a longer card. Client-rendered like the
// list: the answer depends on the person's session (the same /__mosetta__/projects).
//
// The tabs a person sees are the ones that apply: the distributions and the secrets are a shared
// site's owner's (a dedicated site has its own code and keys); the own-domain rules are anyone's to read.
import { useState } from 'react';
import type { ReactNode } from 'react';
import { defineComponentSide, Link, useRouteParam } from '@mosetta/react';
import { DistributionSettings, DomainSettings, ICONS, settingsPath, SignIn, SiteFace, STATUS_LABEL, TopBar, useAccount } from '../projects/cabinet';
import type { IAccount, IDistribution, IProject } from '../projects/cabinet';
import { SecretsSettings } from './secrets';
import '../projects/projects.styles.css';
import './site.styles.css';

interface ITab {
  readonly id: string;
  readonly title: string;
  render(): ReactNode;
}

function tabsOf(site: IProject, distributions: readonly IDistribution[], onAccount: (account: IAccount) => void): ITab[] {
  return [
    ...(site.role === 'owner' && site.mode === 'shared' && distributions.length ? [{
      id: 'palettes',
      title: 'Tile palettes',
      render: () => <DistributionSettings site={site}
                                          distributions={distributions}
                                          onAccount={onAccount} />,
    }] : []),
    ...(site.secrets ? [{
      id: 'secrets',
      title: 'Secrets',
      render: () => <SecretsSettings site={site}
                                     distributions={distributions} />,
    }] : []),
    {
      id: 'domain',
      title: 'Your domain',
      render: () => <DomainSettings site={site} />,
    },
  ];
}

/**
 * The site's icon (ADR-0082) — its face here and in its editor, and the icon of every page in the
 * browser's tab unless a page names its own: a new one drawn, a picture from an address copied in,
 * or none.
 */
function IconSettings({ site, onAccount }: { site: IProject; onAccount: (account: IAccount) => void }) {
  const [work, setWork] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [address, setAddress] = useState('');
  const run = async (words: string, init: RequestInit) => {
    setWork(words);
    setFailure(null);
    try {
      const res = await fetch(`/__mosetta__/projects/${encodeURIComponent(site.id)}/icon`, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json' } });
      const body = (await res.json().catch(() => null)) as { account?: IAccount; error?: { message?: string } } | null;
      if (!res.ok || !body?.account) throw new Error(body?.error?.message ?? `the platform answered ${res.status}`);
      onAccount(body.account);
      setAsking(false);
      setAddress('');
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setWork(null);
    }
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
                  onClick={() => void run('Drawing a new icon…', { method: 'POST' })}>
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
                    onClick={() => void run('Removing…', { method: 'DELETE' })}>
              Remove
            </button>
          ) : null}
        </>
      )}
      {asking && !work ? (
        <form className="cab-icon-settings__address"
              onSubmit={(e) => {
                e.preventDefault();
                void run('Copying the picture in…', { method: 'PUT', body: JSON.stringify({ url: address.trim() }) });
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

function SiteSettings({ site, account, onAccount }: { site: IProject; account: IAccount; onAccount: (account: IAccount) => void }) {
  const asked = useRouteParam('tab');
  const tabs = tabsOf(site, account.distributions ?? [], onAccount);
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
            <span className="cab-chip">{site.role}</span>
            {!live ? <span className="cab-chip">{STATUS_LABEL[site.status]}</span> : null}
          </div>
          <span className="cab-card__host">{site.host}</span>
          {live ? <IconSettings site={site}
                                onAccount={onAccount} /> : null}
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
                className={`cab-tabs__tab${candidate.id === tab.id ? ' cab-tabs__tab--on' : ''}`}
                data-test-id="site-settings-tab"
                data-tab={candidate.id}
                aria-current={candidate.id === tab.id ? 'page' : undefined}
                replace
                href={settingsPath(site, candidate.id)}>
            {candidate.title}
          </Link>
        ))}
      </nav>
      <div className="cab-settings__body"
           data-tab={tab.id}>
        {tab.render()}
      </div>
    </div>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const { load, auth, setAccount } = useAccount();
    const name = useRouteParam('name');
    const account = load.state === 'ready' ? load.account : null;
    const site = account?.projects.find((candidate) => candidate.subdomain === name) ?? null;
    return (
      <div className="cab">
        <TopBar account={account}
                auth={auth} />
        <main className="cab-main">
          {load.state === 'signed-out' && <SignIn auth={auth} />}
          {load.state === 'failed' && <p className="cab-problem">The site could not be loaded — {load.message}. Reload the page to try again.</p>}
          {load.state === 'loading' && <div className="cab-card cab-card--ghost cab-settings__ghost" />}
          {account && site && <SiteSettings site={site}
                                            account={account}
                                            onAccount={setAccount} />}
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
