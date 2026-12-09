/**
 * @ui-surface cabinet.start — Guided /start onboarding interview and project launch
 * @ui-case cabinet.start.interview-and-launch [browser] — User completes /start onboarding interview (EN/RU) and launches a new site
 */
// Moving a site in — `/start`: multi-stage onboarding interview, scouted site preview, plan view, and creation.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import { defineComponentSide, Link, useIsPreviewMode } from '@mosetta/react';
import '@mosetta/ui/composer.css';
import '@mosetta/ui/platform-theme.css';
import { SignIn, TopBar, useAccount } from '../projects/cabinet';
import type { IAccount } from '../projects/cabinet';
import { InterviewEngine } from './interview';
import { PlanPages } from './planView';
import { FoundPanel } from './startFoundPanel';
import { NameStage, PlanStage } from './startPlanNameStages';
import { cameWith, QuestionStep, RepositoryPicker, WordsStep } from './startSteps';
import { TEXT } from './startText';
import type { TLang, TText } from './startText';
import { useInterviewFlow } from './useInterviewFlow';
import type { IInterviewFlow } from './useInterviewFlow';
import '../projects/projects.styles.css';
import './start.styles.css';

const noChange = (): (() => void) => () => undefined;

function QuestionsStage({ flow, lang, text }: {
  flow: IInterviewFlow;
  lang: TLang;
  text: TText;
}): ReactElement | null {
  if (flow.stage !== 'questions') return null;
  if (flow.repositoryStep) {
    return (
      <RepositoryPicker key={flow.repositoryStep + flow.givenCount}
                        id={flow.repositoryStep}
                        repositories={flow.repositories}
                        address={flow.address}
                        lang={lang}
                        text={text}
                        install={flow.github.install}
                        onPick={flow.pickRepository}
                        onRefresh={flow.readRepositories}
                        onAdd={() => flow.leaveForGithub(flow.github.install ?? '/', null, flow.repositoryStep === 'repository')} />
    );
  }
  if (flow.readingWish) {
    return (
      <div className="iv-question iv-question--thinking"
           data-test-id="interview-reading-wish">
        <span className="iv-spinner" />
        <p>{text.readingWish}</p>
      </div>
    );
  }
  if (flow.current) {
    return (
      <QuestionStep key={flow.current.id + flow.givenCount}
                    question={flow.current}
                    text={text}
                    onAnswer={(value, option) => flow.answer(flow.current!, value, option)}
                    onConnect={flow.github.configured ? () => flow.connectGithub(flow.current!) : undefined} />
    );
  }
  if (flow.thinking || !flow.modelDone) {
    return (
      <div className="iv-question iv-question--thinking"
           data-test-id="interview-thinking">
        <span className="iv-spinner" />
        <p>{flow.address ? text.thinkingSite : text.thinkingAsk}</p>
      </div>
    );
  }
  return null;
}

function Interview({ account, lang, onLang }: {
  account: IAccount;
  lang: TLang;
  onLang: (lang: TLang | null) => void;
}): ReactElement {
  const text = TEXT[lang];
  const flow = useInterviewFlow({ account, lang, onLang });
  if (account.limit - account.owned <= 0) {
    return (
      <p className="cab-quiet">
        {account.limit === 0 ? text.byInvitation : text.allCreated(account.limit)}
        {account.limit > 0 ? <Link href="/">{text.openOne}</Link> : null}
      </p>
    );
  }

  return (
    <div className={`iv${flow.address ? ' iv--found' : ''}`}
         data-test-id="interview"
         data-stage={flow.stage}
         lang={lang}>
      <section className="iv-card">
        <div className="iv-card__top">
          <ol className="iv-progress"
              aria-label={`${flow.steps}`}>
            {Array.from({ length: Math.max(flow.steps, 5) }, (_, i) => (
              <li key={i}
                  className={`iv-progress__dot${i < flow.steps - 1 ? ' iv-progress__dot--done' : i === flow.steps - 1 ? ' iv-progress__dot--now' : ''}`} />
            ))}
          </ol>
          {flow.givenCount || flow.stage !== 'questions' ? (
            <button type="button"
                    className="iv-back"
                    data-test-id="interview-back"
                    disabled={flow.busy}
                    onClick={flow.back}>{text.back}</button>
          ) : null}
        </div>
        <QuestionsStage flow={flow}
                        lang={lang}
                        text={text} />
        {flow.stage === 'words' ? (
          <WordsStep value={flow.about}
                     text={text}
                     onChange={flow.setAbout}
                     onDone={() => flow.setStage('plan')} />
        ) : null}
        {flow.stage === 'plan' ? (
          <PlanStage plan={flow.plan}
                     text={text}
                     correcting={flow.correcting}
                     onStartCorrecting={() => flow.setCorrecting(true)}
                     onRedraw={(change) => flow.draw(change)}
                     onAccept={() => flow.setStage('name')} />
        ) : null}
        {flow.stage === 'name' ? (
          <NameStage projectsDomain={account.projectsDomain}
                     subdomain={flow.subdomain}
                     address={flow.address}
                     busy={flow.busy}
                     problem={flow.problem}
                     text={text}
                     onSubdomainChange={flow.setSubdomainNamed}
                     onSubmit={flow.build} />
        ) : null}
      </section>
      {flow.address ? (
        <FoundPanel address={flow.address}
                    facts={flow.facts}
                    picture={flow.picture}
                    text={text} />
      ) : null}
      {flow.stage === 'plan' && flow.plan.state === 'ready' ? (
        <div className="iv-plan-pages">
          <PlanPages plan={flow.plan.value}
                     text={text} />
        </div>
      ) : null}
    </div>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const preview = useIsPreviewMode();
    const { load, auth, accountUrl, theme } = useAccount();
    const account = load.state === 'ready' ? load.account : null;
    const browser = useSyncExternalStore(noChange, () => InterviewEngine.guessLang(), () => 'en' as const);
    const [picked, setPicked] = useState<TLang | null>(null);
    const lang = picked ?? browser;
    const text = TEXT[lang];
    useEffect(() => {
      if (preview) return;
      if (load.state !== 'signed-out' || !auth || !(cameWith('wish') || cameWith('preset'))) return;
      window.location.assign(`${auth}/start?return=${encodeURIComponent(window.location.href)}`);
    }, [preview, load.state, auth]);
    return (
      <div className="cab"
           data-test-id="cabinet-shell"
           data-theme={theme}>
        <TopBar account={account}
                auth={auth}
                accountUrl={accountUrl}
                status={load.state} />
        <main className="cab-main start">
          <div className="start-head"
               lang={lang}>
            <h1 className="cab-heading__title">{text.title}</h1>
            <p className="start-head__lead">{text.lead}</p>
          </div>
          {load.state === 'signed-out' && <SignIn auth={auth} />}
          {load.state === 'failed' && <p className="cab-problem">Your account could not be loaded — {load.message}. Reload the page to try again.</p>}
          {load.state === 'loading' && <div className="iv-card iv-card--ghost"
                                            aria-busy="true" />}
          {account && <Interview account={account}
                                 lang={lang}
                                 onLang={setPicked} />}
        </main>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
