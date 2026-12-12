/**
 * @ui-surface cabinet.github — GitHub integration callback and error view
 * @ui-case cabinet.github.error-feedback [browser] — Invalid /github callback parameters render clear error feedback
 */
// CONNECTING GITHUB — `/github/<step>`, where GitHub's addresses of the platform's app lead (the
// cabinet's Worker sends /__mosetta__/github/<step> here as it came): the person signed in, the page
// asks the cabinet's own code (github.server.ts) where to go — to GitHub with a signed state, or back
// from it to the interview or a site's workbench — and goes there at once. Nothing to press: it only
// shows that it is talking to GitHub, or why it could not.
import { useEffect, useState } from 'react';
import { defineComponentSide, Link, useIsPreviewMode, useRouteParam } from '@mosetta/react';
import { ErrorNotice } from '@mosetta/ui';
import '@mosetta/ui/error-notice.css';
import '@mosetta/ui/platform-theme.css';
import { ServerActionCallError, useServerActionCall } from '@mosetta/react/server-action';
import { SignIn, TopBar, useAccount } from '../projects/cabinet';
import { githubDoneToken, githubGoToken } from './githubCommon';
import type { TGithubTo } from './githubCommon';
import '../projects/projects.styles.css';
import '../site/site.styles.css';

const GOING = new Set(['connect', 'add', 'setup']);

function Step({ step, preview }: { step: string; preview: boolean }) {
  const go = useServerActionCall(githubGoToken);
  const done = useServerActionCall(githubDoneToken);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (preview) return;
    const query = new URLSearchParams(window.location.search);
    const asked: Promise<TGithubTo> | null = step === 'callback'
      ? done({ code: query.get('code'), state: query.get('state'), setupAction: query.get('setup_action') })
      : GOING.has(step)
        ? go({ step: step as 'connect' | 'add' | 'setup', back: query.get('return'), state: query.get('state') })
        : null;
    if (!asked) {
      setProblem('There is no such step of connecting GitHub.');
      return;
    }
    asked.then(
      (answer) => {
        if (answer.ok) window.location.replace(answer.to);
        else setProblem(answer.code === 'NO_GITHUB' ? 'GitHub connections require an app configured for this platform.' : answer.message);
      },
      (e: unknown) => setProblem(e instanceof ServerActionCallError ? e.message : String((e as Error)?.message ?? e)),
    );
  }, [preview, step, go, done]);
  if (preview) {
    return (
      <section className="cab-settings__section"
               data-test-id="cab-github"
               data-state="preview">
        <h1 className="cab-settings__title">Connect GitHub</h1>
        <p className="cab-settings__text">
          Authorize your GitHub account to import repositories and keep your site in sync.
          {' '}
          <Link href="/start">Back to moving your site</Link>
        </p>
      </section>
    );
  }
  return (
    <section className="cab-settings__section"
             data-test-id="cab-github"
             data-state={problem ? 'failed' : 'going'}>
      <h1 className="cab-settings__title">{problem ? 'GitHub was not connected' : 'Talking to GitHub…'}</h1>
      {problem ? (
        <ErrorNotice message={problem}
                     testId="cab-github-error"
                     action={<Link className="cab-button"
                                   href="/start">Back to moving your site</Link>} />
      ) : <p className="cab-settings__text">You go on in a moment.</p>}
    </section>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const preview = useIsPreviewMode();
    const { load, auth, accountUrl, theme } = useAccount();
    const step = useRouteParam('step') ?? '';
    const account = load.state === 'ready' ? load.account : null;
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
          {load.state === 'failed' && <p className="cab-problem">Your account could not be read — {load.message}. Reload the page to try again.</p>}
          {account ? <Step step={step}
                           preview={preview} /> : null}
        </main>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
