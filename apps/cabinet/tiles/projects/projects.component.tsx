/**
 * @ui-surface cabinet.projects — Projects list, site creation, limit banner, and retirement
 * @ui-case cabinet.projects.create-limit-and-retire [browser] — Owner creates site, sees project limit banner when at quota, and retires site cleanly
 * @ui-case cabinet.projects.new-site-layout [browser] — The empty-state creation card and its compound address field fit in both platform themes
 */
import { useEffect } from 'react';
import type { ReactElement } from 'react';
import { defineComponentSide, Link, useIsPreviewMode } from '@mosetta/react';
import { ErrorNotice } from '@mosetta/ui';
import '@mosetta/ui/error-notice.css';
import '@mosetta/ui/platform-theme.css';
import { SignIn, TopBar, useAccount } from './cabinet';
import type { IAccount } from './cabinet';
import { LoadingSites, NewSiteCard, SiteCard } from './projectsCards';
import './projects.styles.css';

function ProjectsHeader({ account }: { account: IAccount | null }): ReactElement {
  const canCreate = Boolean(account && account.limit > account.owned);
  return (
    <div className="cab-heading">
      <h1 className="cab-heading__title">Your sites</h1>
      <span className="cab-heading__aside">
        {canCreate && <Link className="cab-button"
                            data-test-id="cab-move-site"
                            href="/start">Move a site here</Link>}
        {account && account.limit > 0 && <span className="cab-heading__count">{account.owned} of {account.limit} created</span>}
      </span>
    </div>
  );
}

function ProjectsBody({ account, loading }: { account: IAccount | null; loading: boolean }): ReactElement {
  const sites = account?.projects ?? [];
  const atLimit = Boolean(account && account.limit <= account.owned);
  const showGrid = Boolean(account && (sites.length || account.limit > account.owned));
  return (
    <>
      <ProjectsHeader account={account} />
      {atLimit && account ? (
        <p className="cab-quiet">
          {account.limit === 0 ? 'Creating sites is by invitation for now.' : `You have created all ${account.limit} of your sites.`}
        </p>
      ) : null}
      {loading && <LoadingSites />}
      {account && (showGrid ? (
        <div className="cab-grid"
             data-test-id="cabinet-sites">
          <NewSiteCard account={account} />
          {sites.map((site) => <SiteCard key={site.id}
                                         site={site} />)}
        </div>
      ) : <p className="cab-quiet">No sites yet.</p>)}
    </>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const preview = useIsPreviewMode();
    const { load, auth, accountUrl, theme } = useAccount();
    const account = load.state === 'ready' ? load.account : null;
    useEffect(() => {
      if (preview) return;
      if (new URLSearchParams(window.location.search).has('onboarding')) window.location.replace('/start');
    }, [preview]);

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
          {load.state === 'failed' && (
            <ErrorNotice className="cab-problem"
                         testId="cab-load-error"
                         message={`Your sites could not be loaded — ${load.message}. Reload the page to try again.`}
                         traceId={load.traceId} />
          )}
          {(load.state === 'loading' || account) && <ProjectsBody account={account}
                                                                  loading={load.state === 'loading'} />}
        </main>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
