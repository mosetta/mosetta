// MOVING A SITE IN — `/start`, where the landing's "move your site" leads: an INTERVIEW, a question
// at a time with answers to pick. The questions every move starts with come at once (the language —
// the page speaks it from then on — who the person is, is there a site, where, its code, what should
// come over); the model asks the rest (interview.ts) from the answers and
// from what scouting the site found meanwhile — shown beside the questions as it arrives, the first
// sign the site has been understood. Last, the person's own words (typed or said), the site's
// address here, and the new site, whose workbench opens with the assistant at work on all of it.
// The answers ride along with the new site (`moveIn`, start.server.ts — the cabinet's own code): they
// wait in its own content until its workbench takes them. Client-rendered: it all depends on the
// person's session.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { defineComponentSide, Link } from '@mosetta/react';
import { useServerActionCall } from '@mosetta/react/server-action';
import { Composer } from '@mosetta/ui';
import type { IComposerHandle, IComposerLabels } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import { PROBLEMS, SignIn, TopBar, useAccount } from '../projects/cabinet';
import type { IAccount } from '../projects/cabinet';
import { addressFrom } from './startAddress';
import { addressOf, fixedQuestion, presetAnswer, presetOf, wishAnswer, NO_GITHUB, guessLang, languageOf, rankRepositories, REPOSITORIES_SHOWN, repositoryWords, roleOf, saveInterview, scopeOf, takeSavedInterview, useInterviewSteps, useTranscribe } from './interview';
import { creationAttempt } from '../projects/creationAttempt';
import { moveInToken } from './startCommon';
import type { IAnswer, IFacts, IGithubStatus, IPick, IPlan, IQuestion, IRepository, IWishRead, TPreset } from './interview';
import { PlanPages } from './planView';
import { TEXT } from './startText';
import type { TLang, TText } from './startText';
import '../projects/projects.styles.css';
import './start.styles.css';

interface IGiven extends IPick {
  /** asked by the model (not one of the questions every move starts with) */
  readonly byModel: boolean;
}

type TStage = 'questions' | 'words' | 'plan' | 'name';

/** the interview, kept while the person is away installing the GitHub app */
interface ISavedInterview {
  readonly given: readonly IGiven[];
  readonly facts: IFacts | null;
  readonly picture: string | null;
  readonly subdomain: string;
  readonly named: boolean;
  /** the question that sent them there — answered by going */
  readonly pending: { readonly id: string; readonly question: string; readonly byModel: boolean } | null;
  /** a repository was being picked out of the questions' order — picked on, back from GitHub */
  readonly picking?: boolean;
  /** what the person came with from the landing — its address loses them on the way back */
  readonly came?: ICame;
  /** what their wish was read to say */
  readonly wishRead?: IWishRead | null;
}
type TLoad<T> = { state: 'idle' } | { state: 'loading' } | { state: 'ready'; value: T } | { state: 'failed'; message: string };

/** the browser's language does not change under the page */
const noChange = (): (() => void) => () => undefined;

/** what the landing sends a person in with: their wish in their own words, the showcase they picked */
interface ICame {
  readonly wish: string;
  readonly preset: TPreset | null;
}

/** what the person came with — the landing passes the site along as `from`, a wish as `wish`, a showcase as `preset` */
const cameWith = (name: string): string => {
  try {
    return new URLSearchParams(window.location.search).get(name) ?? '';
  } catch {
    return '';
  }
};

/** one question: its answers to pick, and words of one's own where welcome */
function Question({ question, text, onAnswer, onConnect }: {
  question: IQuestion;
  text: TText;
  /** the answer, and the option it is (null — own words, or several picked) */
  onAnswer: (answer: string, option: number | null) => void;
  onConnect?: () => void;
}) {
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [own, setOwn] = useState(() => (question.address ? cameWith('from') : ''));
  const submitOwn = (event: FormEvent): void => {
    event.preventDefault();
    const words = own.trim();
    if (question.address) {
      if (words) onAnswer(words, null);
      return;
    }
    const all = [...picked, ...(words ? [words] : [])];
    if (all.length) onAnswer(all.join('; '), null);
  };
  return (
    <div className="iv-question"
         data-test-id="interview-question"
         data-question={question.id}>
      <h2 className={`iv-question__title${question.question.length > 80 ? ' iv-question__title--long' : ''}`}>{question.question}</h2>
      {question.hint ? <p className="iv-question__hint">{question.hint}</p> : null}
      {question.connect === 'github' && onConnect ? (
        <button type="button"
                className="cab-button cab-button--primary iv-connect"
                data-test-id="interview-connect-github"
                onClick={onConnect}>
          <svg viewBox="0 0 16 16"
               aria-hidden="true">
            <path fill="currentColor"
                  d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38v-1.33c-2.23.48-2.7-1.07-2.7-1.07-.36-.92-.89-1.17-.89-1.17-.73-.5.06-.49.06-.49.8.06 1.23.83 1.23.83.71 1.22 1.87.87 2.33.66.07-.52.28-.87.5-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.2c0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
          </svg>
          {text.connectGithub}
        </button>
      ) : null}
      {question.options.length ? (
        <div className="iv-options">
          {question.options.map((option, index) => {
            const on = picked.includes(option);
            return (
              <button key={option}
                      type="button"
                      className={`iv-option${on ? ' iv-option--on' : ''}`}
                      data-test-id="interview-option"
                      aria-pressed={question.multi ? on : undefined}
                      onClick={() => {
                        if (!question.multi) onAnswer(option, index);
                        else setPicked(on ? picked.filter((p) => p !== option) : [...picked, option]);
                      }}>{option}</button>
            );
          })}
        </div>
      ) : null}
      {question.address || question.other || question.multi ? (
        <form className="iv-own"
              onSubmit={submitOwn}>
          {question.address || question.other ? (
            <input className="iv-own__field"
                   data-test-id={question.address ? 'interview-address' : 'interview-own'}
                   type="text"
                   inputMode={question.address ? 'url' : 'text'}
                   autoComplete={question.address ? 'url' : 'off'}
                   spellCheck={!question.address}
                   autoFocus={question.address}
                   placeholder={question.address ? 'https://your-site.com' : question.id === 'language' ? text.ownLanguage : text.ownWords}
                   value={own}
                   onChange={(e) => setOwn(e.target.value)} />
          ) : null}
          {question.address || own.trim() || picked.length ? (
            <button className="cab-button cab-button--primary"
                    data-test-id="interview-next"
                    type="submit"
                    disabled={question.address ? !own.trim() : false}>{text.next}</button>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}

/**
 * The repository the site's code is in, picked from those the person let the app read — the one
 * named like the site first, a search past a few of them, and a way to add one on GitHub (a tab of
 * its own: the interview stays where it is) and read the list again.
 */
function RepositoryPicker({ id, repositories, address, lang, text, install, onPick, onRefresh, onAdd }: {
  id: string;
  /** null: still being read */
  repositories: readonly IRepository[] | null;
  address: string | null;
  lang: TLang;
  text: TText;
  install: string | null;
  onPick: (repository: IRepository | null, answer: string) => void;
  onRefresh: () => void;
  /** off to GitHub to add one — the interview kept, and picked on once GitHub sends the person back */
  onAdd: () => void;
}) {
  const words = repositoryWords(lang);
  const [find, setFind] = useState('');
  const sought = find.trim().toLowerCase();
  const shown = rankRepositories(repositories ?? [], address).filter((r) => r.fullName.toLowerCase().includes(sought)).slice(0, REPOSITORIES_SHOWN);
  return (
    <div className="iv-question"
         data-test-id="interview-question"
         data-question={id}>
      <h2 className="iv-question__title">{words.question}</h2>
      <p className="iv-question__hint">{words.hint}</p>
      {repositories === null ? (
        <div className="iv-question iv-question--thinking">
          <span className="iv-spinner" />
          <p>{text.readingRepositories}</p>
        </div>
      ) : (
        <>
          {repositories.length > REPOSITORIES_SHOWN ? (
            <input className="iv-own__field iv-find"
                   data-test-id="interview-repository-find"
                   type="search"
                   autoFocus
                   placeholder={words.find}
                   value={find}
                   onChange={(e) => setFind(e.target.value)} />
          ) : null}
          <div className="iv-options">
            {shown.map((repository) => (
              <button key={repository.fullName}
                      type="button"
                      className="iv-option iv-repo"
                      data-test-id="interview-repository"
                      onClick={() => onPick(repository, repository.fullName)}>
                <span>{repository.fullName}</span>
                {repository.private ? <span className="iv-repo__private">{text.privateRepository}</span> : null}
              </button>
            ))}
            {sought && !shown.length ? <p className="iv-found__quiet">{words.nothing}</p> : null}
            <button type="button"
                    className="iv-option"
                    data-test-id="interview-repository-none"
                    onClick={() => onPick(null, words.none)}>{words.none}</button>
          </div>
          <p className="iv-more"
             data-test-id="interview-repository-more">
            {text.notListed}{' '}
            {install ? <a href={install}
                          onClick={(e) => {
                            e.preventDefault();
                            onAdd();
                          }}>{text.addOnGithub}</a> : null}
            {' · '}
            <button type="button"
                    className="iv-more__refresh"
                    onClick={onRefresh}>{text.refreshList}</button>
          </p>
        </>
      )}
    </div>
  );
}

/** the composer's words in the page's language */
const composerLabels = (text: TText): Partial<IComposerLabels> => ({
  say: text.say,
  listening: text.listening,
  writing: text.writing,
  stop: text.micStop,
  dictate: text.micStart,
  noMic: text.noMic,
  micMissing: () => text.noMic,
  notWritten: text.notWritten,
  stopped: text.notWritten,
});

/** the person's own words about the site, typed or said */
function Words({ value, text, onChange, onDone }: { value: string; text: TText; onChange: (value: string) => void; onDone: () => void }) {
  const composer = useRef<IComposerHandle>(null);
  const transcribe = useTranscribe();
  const [dictating, setDictating] = useState(false);
  return (
    <div className="iv-question"
         data-test-id="interview-words">
      <h2 className="iv-question__title">{text.wordsTitle}</h2>
      <p className="iv-question__hint">{text.wordsHint}</p>
      <Composer ref={composer}
                size="roomy"
                testId="interview-about"
                rows={6}
                maxLength={2000}
                placeholder={text.wordsPlaceholder}
                value={value}
                onChange={onChange}
                transcribe={transcribe}
                labels={composerLabels(text)}
                onDictating={setDictating} />
      <div className="iv-actions">
        <button className="cab-button cab-button--primary"
                data-test-id="interview-words-done"
                type="button"
                disabled={dictating}
                onClick={() => void composer.current?.finish().then(onDone)}>{value.trim() ? text.next : text.skip}</button>
      </div>
    </div>
  );
}

/** what scouting the site found — as it arrives */
function Found({ address, facts, picture, text }: { address: string; facts: TLoad<IFacts>; picture: TLoad<string>; text: TText }) {
  const host = (() => {
    try {
      return new URL(/^[a-z]+:\/\//i.test(address) ? address : `https://${address}`).host;
    } catch {
      return address;
    }
  })();
  const f = facts.state === 'ready' ? facts.value : null;
  const pages = f ? Math.max(f.sitemapPages ?? 0, f.pages.length) : 0;
  const motion = f ? [f.animations ? text.animations(f.animations) : null, f.canvases ? text.drawn : null, f.videos ? text.videos(f.videos) : null].filter(Boolean) : [];
  return (
    <aside className="iv-found"
           data-test-id="interview-found"
           aria-live="polite">
      <div className="iv-found__shot">
        {picture.state === 'ready'
          ? <img src={picture.value}
                 alt={text.firstScreen(host)} />
          : <span className={`iv-found__ghost${picture.state === 'loading' ? ' iv-found__ghost--busy' : ''}`}>{picture.state === 'failed' ? text.noPicture : text.opening(host)}</span>}
      </div>
      <div className="iv-found__facts">
        {facts.state === 'loading' || facts.state === 'idle' ? <p className="iv-found__quiet">{text.reading(host)}</p> : null}
        {facts.state === 'failed' ? <p className="iv-found__quiet">{text.unreadable(host, facts.message)}</p> : null}
        {f ? (
          <>
            <p className="iv-found__title">{f.title ?? host}</p>
            <dl className="iv-found__list">
              {f.platform || f.host ? (
                <>
                  <dt>{text.builtWith}</dt>
                  <dd>{[f.platform, f.host ? text.on(f.host) : null].filter(Boolean).join(' ')}</dd>
                </>
              ) : null}
              {pages ? (
                <>
                  <dt>{text.pages}</dt>
                  <dd>{text.pageCount(pages)}</dd>
                </>
              ) : null}
              {f.fonts.length ? (
                <>
                  <dt>{text.typefaces}</dt>
                  <dd>{f.fonts.slice(0, 3).join(', ')}</dd>
                </>
              ) : null}
              {f.colors.length ? (
                <>
                  <dt>{text.colours}</dt>
                  <dd className="iv-found__swatches">
                    {f.colors.slice(0, 6).map((c) => (
                      <span key={c}
                            className="iv-found__swatch"
                            title={c}
                            style={{ background: c }} />
                    ))}
                  </dd>
                </>
              ) : null}
              {motion.length ? (
                <>
                  <dt>{text.motion}</dt>
                  <dd>{motion.join(', ')}</dd>
                </>
              ) : null}
              {f.feeds.length || f.wordpressApi ? (
                <>
                  <dt>{text.articles}</dt>
                  <dd>{f.wordpressApi ? text.wordpress : text.feed}</dd>
                </>
              ) : null}
              {f.github.length ? (
                <>
                  <dt>{text.code}</dt>
                  <dd>{f.github[0].replace('https://github.com/', '')}</dd>
                </>
              ) : null}
            </dl>
          </>
        ) : null}
      </div>
    </aside>
  );
}

function Interview({ account, lang, onLang }: { account: IAccount; lang: TLang; onLang: (lang: TLang | null) => void }) {
  const text = TEXT[lang];
  // the steps that ask a model or read the old site — the cabinet's own code, awaited one by one
  const { scout, look, nextQuestion, understand, drawPlan, githubStatus, githubRepositories } = useInterviewSteps();
  const transcribe = useTranscribe();
  const moveIn = useServerActionCall(moveInToken);
  // what the landing sent the person in with — kept through a trip to GitHub, whose way back drops the address's query
  const [came, setCame] = useState<ICame>(() => ({ wish: cameWith('wish').trim().slice(0, 2000), preset: presetOf(cameWith('preset')) }));
  const [given, setGiven] = useState<readonly IGiven[]>([]);
  const [modelQuestion, setModelQuestion] = useState<IQuestion | null>(null);
  const [modelDone, setModelDone] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [stage, setStage] = useState<TStage>('questions');
  const [facts, setFacts] = useState<TLoad<IFacts>>({ state: 'idle' });
  const [picture, setPicture] = useState<TLoad<string>>({ state: 'idle' });
  const [about, setAbout] = useState(() => cameWith('wish').trim().slice(0, 2000));
  // what the wish already says — read once, before the first question: undefined while it is read, null — nothing
  const [wishRead, setWishRead] = useState<IWishRead | null | undefined>(() => (cameWith('wish').trim() ? undefined : null));
  useEffect(() => {
    if (wishRead !== undefined || !came.wish) return undefined;
    let alive = true;
    // a reading that takes too long is let go: the questions are asked as they are
    const late = setTimeout(() => alive && setWishRead(null), 9000);
    void understand(came.wish)
      .then((read) => alive && setWishRead(read))
      .catch(() => alive && setWishRead(null))
      .finally(() => clearTimeout(late));
    return () => {
      alive = false;
      clearTimeout(late);
    };
  }, [came.wish]);
  // the plan of the first version — drawn once the person has said all, redrawn when they ask a change
  const [plan, setPlan] = useState<TLoad<IPlan>>({ state: 'idle' });
  const [correcting, setCorrecting] = useState(false);
  const [correction, setCorrection] = useState('');
  const correctionBox = useRef<IComposerHandle>(null);
  const [dictatingChange, setDictatingChange] = useState(false);
  const [subdomain, setSubdomain] = useState('');
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const factsRef = useRef<Promise<IFacts | null> | null>(null);
  const [github, setGithub] = useState<IGithubStatus>(NO_GITHUB);
  // the repositories the person let the app read (null: not read yet), the one picked, and a pick
  // asked for out of the questions' order (the model's GitHub question, connected meanwhile)
  const [repositories, setRepositories] = useState<readonly IRepository[] | null>(null);
  const [repository, setRepository] = useState<IRepository | null>(null);
  const [picking, setPicking] = useState(false);
  const left = account.limit - account.owned;

  // the language picked is the page's at once; going back past it returns to the browser's
  const language = languageOf(given);
  useEffect(() => onLang(language?.lang ?? null), [language?.lang]);

  /** the repositories the person's installations let the app read, read (again) */
  function readRepositories(): void {
    setRepositories(null);
    void githubRepositories().then(setRepositories).catch(() => setRepositories([]));
  }

  // back from GitHub: the interview as it was, the question that sent them answered, and their
  // repositories to pick the site's from
  useEffect(() => {
    void githubStatus().then(setGithub);
    const came = new URLSearchParams(window.location.search).get('github');
    if (!came) return;
    window.history.replaceState(window.history.state, '', window.location.pathname);
    const saved = takeSavedInterview<ISavedInterview>();
    if (!saved) return;
    const connected = came === 'connected';
    const back = TEXT[languageOf(saved.given)?.lang ?? guessLang()];
    const pending = saved.pending;
    // connected: the question that sent them there is answered by the repository picked next — the
    // fixed one about the code by the pick itself; a question of the model's by its word, then the pick
    const answered = pending && !(connected && pending.id === 'code');
    setGiven([...saved.given, ...(answered ? [{ id: pending.id, question: pending.question, answer: connected ? back.githubConnected : back.githubNotConnected, option: null, byModel: pending.byModel }] : [])]);
    if (connected && (saved.picking || (pending && pending.id !== 'code'))) setPicking(true);
    if (saved.facts) {
      setFacts({ state: 'ready', value: saved.facts });
      factsRef.current = Promise.resolve(saved.facts);
    }
    if (saved.picture) setPicture({ state: 'ready', value: saved.picture });
    if (saved.came) {
      setCame(saved.came);
      setAbout((held) => held || saved.came!.wish);
    }
    if (saved.wishRead !== undefined) setWishRead(saved.wishRead);
    setSubdomain(saved.subdomain);
    setNamed(saved.named);
  }, []);

  // connected before: the repositories read at once, so the question about the code is a pick
  useEffect(() => {
    if (github.installations > 0 && repositories === null) readRepositories();
  }, [github.installations]);

  const fixed = fixedQuestion(given, lang, github.configured);
  /** off to GitHub, the interview kept in this tab until GitHub sends the person back (?github=…) */
  const leaveForGithub = (to: string, pending: ISavedInterview['pending'], picking = false): void => {
    saveInterview({
      given,
      facts: facts.state === 'ready' ? facts.value : null,
      picture: picture.state === 'ready' ? picture.value : null,
      subdomain,
      named,
      pending,
      picking,
      came,
      wishRead: wishRead ?? null,
    } satisfies ISavedInterview);
    window.location.assign(to);
  };
  const connectGithub = (question: IQuestion): void => {
    // connected before: no trip to GitHub — the pick at once
    if (github.installations > 0) {
      setGiven([...given, { id: question.id, question: question.question, answer: text.githubConnected, option: null, byModel: !fixed }]);
      if (!fixed) setModelQuestion(null);
      setPicking(true);
      return;
    }
    leaveForGithub(`/github/connect?return=${encodeURIComponent('/start')}`, { id: question.id, question: question.question, byModel: !fixed });
  };
  const answers: IAnswer[] = given.map(({ question, answer }) => ({ question, answer }));
  // the model hears the wish the person came with before anything they answered here
  const asked0 = came.wish ? [{ question: text.wishQuestion, answer: came.wish }] : [];
  const told: IAnswer[] = [...asked0, ...answers];
  const address = addressOf(given);
  const role = roleOf(given);
  const asked = given.filter((g) => g.byModel).length;
  // the repository pick: the question about the code itself, once GitHub is connected — or one asked for
  const repositoryStep = picking && !repository ? 'repository' : fixed?.id === 'code' && github.installations > 0 ? 'code' : null;
  const current = repositoryStep ? null : fixed ?? modelQuestion;
  const pickRepository = (picked: IRepository | null, value: string): void => {
    setGiven([...given, { id: repositoryStep ?? 'repository', question: repositoryWords(lang).question, answer: value, option: null, byModel: false }]);
    setRepository(picked);
    setPicking(false);
  };

  // past the questions every move starts with, the model asks on — once the scouting has answered.
  // One question in flight at a time; an answer to an older state (the person went back) is dropped
  const asking = useRef(false);
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  generation.current = given.length;
  useEffect(() => {
    if (stage !== 'questions' || repositoryStep || fixed || modelQuestion || modelDone || asking.current) return;
    asking.current = true;
    setThinking(true);
    const at = given.length;
    void (async () => {
      const known = factsRef.current ? await factsRef.current : null;
      // a failed ask is asked once more before the interview goes on without the model's questions
      let next: IQuestion | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          next = await nextQuestion(told, known, asked, language?.name ?? null, role);
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
      asking.current = false;
      setThinking(false);
      // the person went back meanwhile: ask again, for where they are now
      if (generation.current !== at) return setRetry((n) => n + 1);
      if (next) setModelQuestion(next);
      else setModelDone(true);
    })();
  }, [stage, repositoryStep, fixed, modelQuestion, modelDone, given.length, retry]);

  useEffect(() => {
    if (stage === 'questions' && !current && !repositoryStep && modelDone) setStage('words');
  }, [stage, current, repositoryStep, modelDone]);

  const answer = (question: IQuestion, value: string, option: number | null): void => {
    const pick = { id: question.id, question: question.question, answer: value, option };
    setGiven([...given, { ...pick, byModel: !fixed }]);
    if (!fixed) setModelQuestion(null);
    if (question.id === 'where') {
      if (!named) setSubdomain(addressFrom(value));
      setFacts({ state: 'loading' });
      setPicture({ state: 'loading' });
      factsRef.current = scout(value)
        .then((found) => {
          setFacts({ state: 'ready', value: found });
          return found;
        })
        .catch((e: unknown) => {
          setFacts({ state: 'failed', message: (e as Error).message });
          return null;
        });
      look(value)
        .then((shot) => setPicture({ state: 'ready', value: shot.picture }))
        .catch((e: unknown) => setPicture({ state: 'failed', message: (e as Error).message }));
    }
  };

  /** the plan drawn — anew, or changed as the person asked */
  const draw = async (change: string | null): Promise<void> => {
    const previous = plan.state === 'ready' ? plan.value : null;
    setPlan({ state: 'loading' });
    try {
      const known = factsRef.current ? await factsRef.current : null;
      const drawn = await drawPlan({ answers: told, facts: known, about: about.trim(), language: language?.name ?? null, role, from: address, scope: scopeOf(given), correction: change, previous: change ? previous : null });
      setPlan(drawn ? { state: 'ready', value: drawn } : previous ? { state: 'ready', value: previous } : { state: 'failed', message: 'no plan' });
    } catch (e) {
      setPlan(previous ? { state: 'ready', value: previous } : { state: 'failed', message: (e as Error).message });
    }
    setCorrecting(false);
    setCorrection('');
  };
  useEffect(() => {
    if (stage === 'plan' && plan.state === 'idle') void draw(null);
  }, [stage, plan.state]);

  // a showcase, or the person's wish, answers for them what it already says (a shop: no site yet, a
  // shop; "a blog for my app at app.io": a site, its address, a section beside it) — once each; going
  // back past one shows the question as it is
  const answeredFor = useRef(new Set<string>());
  const readingWish = wishRead === undefined;
  useEffect(() => {
    if (!fixed || readingWish || answeredFor.current.has(fixed.id)) return;
    const pre = (came.preset ? presetAnswer(came.preset, fixed.id, lang) : null) ?? (wishRead ? wishAnswer(wishRead, fixed.id, lang) : null);
    if (!pre) return;
    answeredFor.current.add(fixed.id);
    answer(fixed, pre.value, pre.option);
  }, [fixed?.id, came.preset, wishRead]);

  const back = (): void => {
    if (stage === 'name') return setStage('plan');
    if (stage === 'plan') {
      // what they said may change: the plan is drawn again after it
      setPlan({ state: 'idle' });
      setCorrecting(false);
      return setStage('words');
    }
    if (stage === 'words') {
      setStage('questions');
      setModelDone(false);
    }
    const last = given[given.length - 1];
    if (!last) return undefined;
    setGiven(given.slice(0, -1));
    setModelQuestion(null);
    setModelDone(false);
    if (last.id === 'repository' || last.id === 'code') setRepository(null);
    setPicking(false);
    if (last.id === 'where') {
      factsRef.current = null;
      setFacts({ state: 'idle' });
      setPicture({ state: 'idle' });
    }
    return undefined;
  };

  const build = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || !subdomain.trim()) return;
    setBusy(true);
    setProblem(null);
    try {
      const intent = {
        subdomain: subdomain.trim(),
        onboarding: {
          from: address ?? '',
          about: about.trim(),
          answers,
          facts: facts.state === 'ready' ? facts.value : null,
          language: language?.name ?? null,
          role,
          scope: scopeOf(given),
          ...(plan.state === 'ready' ? { plan: plan.value } : {}),
          ...(repository ? { repository: { fullName: repository.fullName, installationId: repository.installationId } } : {}),
        },
      };
      const attempt = await creationAttempt(account.id, 'move-in', intent);
      const made = await moveIn({ ...intent, requestId: attempt.requestId });
      if (made.ok) {
        attempt.complete();
        // the page stays frozen until the workbench replaces it
        window.location.assign(made.workbench);
        return;
      }
      setProblem(`${PROBLEMS[made.code] ?? text.notCreated}${made.message ? ` — ${made.message}` : ''}`);
    } catch (e) {
      setProblem(`${text.notCreated} — ${String((e as Error).message ?? e)}`);
    }
    setBusy(false);
  };

  if (left <= 0) {
    return (
      <p className="cab-quiet">
        {account.limit === 0 ? text.byInvitation : text.allCreated(account.limit)}
        {account.limit > 0 ? <Link href="/">{text.openOne}</Link> : null}
      </p>
    );
  }
  const steps = given.length + (stage === 'questions' || stage === 'words' ? 1 : stage === 'plan' ? 2 : 3);
  return (
    <div className={`iv${address ? ' iv--found' : ''}`}
         data-test-id="interview"
         data-stage={stage}
         lang={lang}>
      <section className="iv-card">
        <div className="iv-card__top">
          <ol className="iv-progress"
              aria-label={`${steps}`}>
            {Array.from({ length: Math.max(steps, 5) }, (_, i) => (
              <li key={i}
                  className={`iv-progress__dot${i < steps - 1 ? ' iv-progress__dot--done' : i === steps - 1 ? ' iv-progress__dot--now' : ''}`} />
            ))}
          </ol>
          {given.length || stage !== 'questions' ? (
            <button type="button"
                    className="iv-back"
                    data-test-id="interview-back"
                    disabled={busy}
                    onClick={back}>{text.back}</button>
          ) : null}
        </div>
        {stage === 'questions' && repositoryStep ? <RepositoryPicker key={repositoryStep + given.length}
                                                                     id={repositoryStep}
                                                                     repositories={repositories}
                                                                     address={address}
                                                                     lang={lang}
                                                                     text={text}
                                                                     install={github.install}
                                                                     onPick={pickRepository}
                                                                     onRefresh={readRepositories}
                                                                     onAdd={() => leaveForGithub(github.install ?? '/', null, repositoryStep === 'repository')} /> : null}
        {stage === 'questions' && readingWish ? (
          <div className="iv-question iv-question--thinking"
               data-test-id="interview-reading-wish">
            <span className="iv-spinner" />
            <p>{text.readingWish}</p>
          </div>
        ) : null}
        {stage === 'questions' && current && !readingWish ? <Question key={current.id + given.length}
                                                                      question={current}
                                                                      text={text}
                                                                      onAnswer={(value, option) => answer(current, value, option)}
                                                                      onConnect={github.configured ? () => connectGithub(current) : undefined} /> : null}
        {stage === 'questions' && !current && !repositoryStep && (thinking || !modelDone) ? (
          <div className="iv-question iv-question--thinking"
               data-test-id="interview-thinking">
            <span className="iv-spinner" />
            <p>{address ? text.thinkingSite : text.thinkingAsk}</p>
          </div>
        ) : null}
        {stage === 'words' ? <Words value={about}
                                    text={text}
                                    onChange={setAbout}
                                    onDone={() => setStage('plan')} /> : null}
        {stage === 'plan' ? (
          <div className="iv-question iv-plan"
               data-test-id="interview-plan">
            <h2 className="iv-question__title">{text.planTitle}</h2>
            <p className="iv-question__hint">{text.planLead}</p>
            {plan.state === 'idle' || plan.state === 'loading' ? (
              <div className="iv-question iv-question--thinking"
                   data-test-id="interview-plan-drawing">
                <span className="iv-spinner" />
                <p>{text.planDrawing}</p>
              </div>
            ) : null}
            {plan.state === 'ready' && plan.value.summary ? <p className="pl-summary">{plan.value.summary}</p> : null}
            {plan.state === 'failed' ? <p className="iv-question__hint">{text.planFailed}</p> : null}
            {correcting ? (
              <Composer ref={correctionBox}
                        size="roomy"
                        testId="interview-plan-correction"
                        rows={3}
                        autoFocus
                        maxLength={1000}
                        placeholder={text.planChangePlaceholder}
                        value={correction}
                        onChange={setCorrection}
                        transcribe={transcribe}
                        labels={composerLabels(text)}
                        onDictating={setDictatingChange} />
            ) : null}
            {correcting ? <p className="iv-question__hint">{text.planChangeHint}</p> : null}
            <div className="iv-actions">
              <button className="cab-button cab-button--primary"
                      data-test-id="interview-plan-accept"
                      type="button"
                      disabled={plan.state === 'loading' || plan.state === 'idle'}
                      onClick={() => setStage('name')}>{plan.state === 'ready' ? text.planAccept : text.planSkip}</button>
              {plan.state === 'ready' ? (
                <button className="cab-button"
                        data-test-id="interview-plan-change"
                        type="button"
                        disabled={correcting && (dictatingChange || !correction.trim())}
                        onClick={() => (correcting
                          ? void (correctionBox.current?.finish() ?? Promise.resolve(correction)).then((said) => draw(said.trim()))
                          : setCorrecting(true))}>{correcting ? text.planRedraw : text.planChange}</button>
              ) : null}
            </div>
          </div>
        ) : null}
        {stage === 'name' ? (
          <form className="iv-question"
                data-test-id="interview-name"
                onSubmit={(event) => void build(event)}>
            <h2 className="iv-question__title">{text.nameTitle}</h2>
            <p className="iv-question__hint">{text.nameHint}</p>
            <div className="cab-new__address start-address">
              <input className="cab-new__input"
                     data-test-id="start-subdomain"
                     placeholder="my-site"
                     autoComplete="off"
                     spellCheck={false}
                     autoFocus
                     value={subdomain}
                     disabled={busy}
                     onChange={(e) => {
                       setNamed(true);
                       setSubdomain(e.target.value.toLowerCase());
                     }} />
              <span className="cab-new__domain">.{account.projectsDomain}</span>
            </div>
            {problem ? <p className="cab-new__problem"
                          role="alert">{problem}</p> : null}
            <div className="iv-actions">
              <button className="cab-button cab-button--primary iv-build"
                      data-test-id="start-build"
                      type="submit"
                      disabled={busy || !subdomain.trim()}>{busy ? text.creating : address ? text.move : text.build}</button>
              <span className="iv-actions__note">{text.buildNote}</span>
            </div>
          </form>
        ) : null}
      </section>
      {address ? <Found address={address}
                        facts={facts}
                        picture={picture}
                        text={text} /> : null}
      {/* the plan's pages, the width of the page under the interview */}
      {stage === 'plan' && plan.state === 'ready' ? (
        <div className="iv-plan-pages">
          <PlanPages plan={plan.value}
                     text={text} />
        </div>
      ) : null}
    </div>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const { load, auth, accountUrl } = useAccount();
    const account = load.state === 'ready' ? load.account : null;
    // the browser's language until one is picked — English while the page is rendered on a server
    const browser = useSyncExternalStore(noChange, guessLang, () => 'en' as const);
    const [picked, setPicked] = useState<TLang | null>(null);
    const lang = picked ?? browser;
    const text = TEXT[lang];
    // sent from the landing with a wish or a showcase: the sign-in comes at once, and leads back here
    useEffect(() => {
      if (load.state !== 'signed-out' || !auth || !(cameWith('wish') || cameWith('preset'))) return;
      window.location.assign(`${auth}/start?return=${encodeURIComponent(window.location.href)}`);
    }, [load.state, auth]);
    return (
      <div className="cab">
        <TopBar account={account}
                auth={auth}
                accountUrl={accountUrl} />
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
