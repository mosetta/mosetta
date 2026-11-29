import type { Dispatch, FormEvent, MutableRefObject, SetStateAction } from 'react';
import { Errors } from '@mosetta/core';
import { PROBLEMS } from '../projects/cabinet';
import type { IAccount } from '../projects/cabinet';
import { CreationAttemptStore } from '../projects/creationAttempt';
import { InterviewEngine, InterviewSessionStorage } from './interview';
import type { IAnswer, IFacts, IGithubStatus, IInterviewSteps, IPlan, IQuestion, IRepository, IWishRead } from './interview';
import { InterviewFlowHelpers } from './interviewFlowHelpers';
import type { ICame, IGivenPick, ISavedInterview, TInterviewStage } from './interviewFlowHelpers';
import { StartAddress } from './startAddress';
import type { TMoveIn } from './startCommon';
import type { TAsyncLoad } from './startFoundPanel';
import { TEXT } from './startText';
import type { TLang } from './startText';

export interface IInterviewStateBag {
  readonly came: ICame;
  readonly setCame: Dispatch<SetStateAction<ICame>>;
  readonly given: readonly IGivenPick[];
  readonly setGiven: Dispatch<SetStateAction<readonly IGivenPick[]>>;
  readonly modelQuestion: IQuestion | null;
  readonly setModelQuestion: Dispatch<SetStateAction<IQuestion | null>>;
  readonly modelDone: boolean;
  readonly setModelDone: Dispatch<SetStateAction<boolean>>;
  readonly stage: TInterviewStage;
  readonly setStage: Dispatch<SetStateAction<TInterviewStage>>;
  readonly facts: TAsyncLoad<IFacts>;
  readonly setFacts: Dispatch<SetStateAction<TAsyncLoad<IFacts>>>;
  readonly picture: TAsyncLoad<string>;
  readonly setPicture: Dispatch<SetStateAction<TAsyncLoad<string>>>;
  readonly about: string;
  readonly setAbout: Dispatch<SetStateAction<string>>;
  readonly wishRead: IWishRead | null | undefined;
  readonly setWishRead: Dispatch<SetStateAction<IWishRead | null | undefined>>;
  readonly plan: TAsyncLoad<IPlan>;
  readonly setPlan: Dispatch<SetStateAction<TAsyncLoad<IPlan>>>;
  readonly correcting: boolean;
  readonly setCorrecting: Dispatch<SetStateAction<boolean>>;
  readonly subdomain: string;
  readonly setSubdomain: Dispatch<SetStateAction<string>>;
  readonly named: boolean;
  readonly setNamed: Dispatch<SetStateAction<boolean>>;
  readonly busy: boolean;
  readonly setBusy: Dispatch<SetStateAction<boolean>>;
  readonly problem: string | null;
  readonly setProblem: Dispatch<SetStateAction<string | null>>;
  readonly github: IGithubStatus;
  readonly setGithub: Dispatch<SetStateAction<IGithubStatus>>;
  readonly repositories: readonly IRepository[] | null;
  readonly setRepositories: Dispatch<SetStateAction<readonly IRepository[] | null>>;
  readonly repository: IRepository | null;
  readonly setRepository: Dispatch<SetStateAction<IRepository | null>>;
  readonly picking: boolean;
  readonly setPicking: Dispatch<SetStateAction<boolean>>;
  readonly factsRef: MutableRefObject<Promise<IFacts | null> | null>;
  readonly answeredFor: MutableRefObject<Set<string>>;
}

export interface IInterviewActionDeps {
  readonly account: IAccount;
  readonly lang: TLang;
  readonly api: IInterviewSteps;
  readonly moveIn: (input: { requestId: string; subdomain: string; onboarding: Record<string, unknown> }) => Promise<TMoveIn>;
  readonly fixed: IQuestion | null;
  readonly answers: readonly IAnswer[];
  readonly told: readonly IAnswer[];
  readonly address: string | null;
  readonly languageName: string | null;
  readonly role: string | null;
  readonly repositoryStep: 'repository' | 'code' | null;
}

/** Encapsulates imperative user transitions (answering, scouting, GitHub redirect, plan redraw, back, build). */
export class InterviewFlowController {
  constructor(
    private readonly state: IInterviewStateBag,
    private readonly deps: IInterviewActionDeps,
  ) {}

  hydrateSaved(saved: ISavedInterview, connected: boolean): void {
    const s = this.state;
    s.setGiven(InterviewFlowHelpers.restorePendingPicks(saved, connected));
    if (connected && (saved.picking || (saved.pending && saved.pending.id !== 'code'))) s.setPicking(true);
    if (saved.facts) {
      s.setFacts({ state: 'ready', value: saved.facts });
      s.factsRef.current = Promise.resolve(saved.facts);
    }
    if (saved.picture) s.setPicture({ state: 'ready', value: saved.picture });
    if (saved.came) {
      s.setCame(saved.came);
      s.setAbout((held) => held || saved.came!.wish);
    }
    if (saved.wishRead !== undefined) s.setWishRead(saved.wishRead);
    s.setSubdomain(saved.subdomain);
    s.setNamed(saved.named);
  }

  readRepositories(): void {
    this.state.setRepositories(null);
    void this.deps.api.githubRepositories().then(this.state.setRepositories).catch(() => this.state.setRepositories([]));
  }

  answer(question: IQuestion, value: string, option: number | null): void {
    const s = this.state;
    s.setGiven([...s.given, { id: question.id, question: question.question, answer: value, option, byModel: !this.deps.fixed }]);
    if (!this.deps.fixed) s.setModelQuestion(null);
    if (question.id !== 'where') return;
    if (!s.named) s.setSubdomain(StartAddress.fromInput(value));
    s.setFacts({ state: 'loading' });
    s.setPicture({ state: 'loading' });
    s.factsRef.current = this.deps.api.scout(value)
      .then((found) => {
        s.setFacts({ state: 'ready', value: found });
        return found;
      })
      .catch((caught: unknown) => {
        s.setFacts({ state: 'failed', message: Errors.toError(caught).message });
        return null;
      });
    this.deps.api.look(value)
      .then((shot) => s.setPicture({ state: 'ready', value: shot.picture }))
      .catch((caught: unknown) => s.setPicture({ state: 'failed', message: Errors.toError(caught).message }));
  }

  async draw(change: string | null): Promise<void> {
    const s = this.state;
    const previous = s.plan.state === 'ready' ? s.plan.value : null;
    s.setPlan({ state: 'loading' });
    try {
      const known = s.factsRef.current ? await s.factsRef.current : null;
      const drawn = await this.deps.api.drawPlan({
        answers: this.deps.told,
        facts: known,
        about: s.about.trim(),
        language: this.deps.languageName,
        role: this.deps.role,
        from: this.deps.address,
        scope: InterviewEngine.scopeOf(s.given),
        correction: change,
        previous: change ? previous : null,
      });
      s.setPlan(drawn ? { state: 'ready', value: drawn } : previous ? { state: 'ready', value: previous } : { state: 'failed', message: 'no plan' });
    } catch (caught) {
      s.setPlan(previous ? { state: 'ready', value: previous } : { state: 'failed', message: Errors.toError(caught).message });
    }
    s.setCorrecting(false);
  }

  leaveForGithub(to: string, pending: ISavedInterview['pending'], isPicking = false): void {
    const s = this.state;
    InterviewSessionStorage.save({
      given: s.given,
      facts: s.facts.state === 'ready' ? s.facts.value : null,
      picture: s.picture.state === 'ready' ? s.picture.value : null,
      subdomain: s.subdomain,
      named: s.named,
      pending,
      picking: isPicking,
      came: s.came,
      wishRead: s.wishRead ?? null,
    } satisfies ISavedInterview);
    window.location.assign(to);
  }

  connectGithub(question: IQuestion): void {
    const s = this.state;
    const text = TEXT[this.deps.lang];
    if (s.github.installations > 0) {
      s.setGiven([...s.given, { id: question.id, question: question.question, answer: text.githubConnected, option: null, byModel: !this.deps.fixed }]);
      if (!this.deps.fixed) s.setModelQuestion(null);
      s.setPicking(true);
      return;
    }
    this.leaveForGithub(`/github/connect?return=${encodeURIComponent('/start')}`, {
      id: question.id,
      question: question.question,
      byModel: !this.deps.fixed,
    });
  }

  pickRepository(picked: IRepository | null, value: string): void {
    const s = this.state;
    s.setGiven([...s.given, {
      id: this.deps.repositoryStep ?? 'repository',
      question: InterviewEngine.repositoryWords(this.deps.lang).question,
      answer: value,
      option: null,
      byModel: false,
    }]);
    s.setRepository(picked);
    s.setPicking(false);
  }

  back(): void {
    const s = this.state;
    if (s.stage === 'name') return s.setStage('plan');
    if (s.stage === 'plan') {
      s.setPlan({ state: 'idle' });
      s.setCorrecting(false);
      return s.setStage('words');
    }
    if (s.stage === 'words') {
      s.setStage('questions');
      s.setModelDone(false);
    }
    const last = s.given[s.given.length - 1];
    if (!last) return;
    s.setGiven(s.given.slice(0, -1));
    s.setModelQuestion(null);
    s.setModelDone(false);
    if (last.id === 'repository' || last.id === 'code') s.setRepository(null);
    s.setPicking(false);
    if (last.id === 'where') {
      s.factsRef.current = null;
      s.setFacts({ state: 'idle' });
      s.setPicture({ state: 'idle' });
    }
  }

  async build(event: FormEvent): Promise<void> {
    event.preventDefault();
    const s = this.state;
    const text = TEXT[this.deps.lang];
    if (s.busy || !s.subdomain.trim()) return;
    s.setBusy(true);
    s.setProblem(null);
    try {
      const intent = InterviewFlowHelpers.buildMoveInIntent({
        subdomain: s.subdomain,
        address: this.deps.address,
        about: s.about,
        answers: this.deps.answers,
        facts: s.facts,
        language: this.deps.languageName,
        role: this.deps.role,
        given: s.given,
        plan: s.plan,
        repository: s.repository,
      });
      const attempt = await CreationAttemptStore.open(this.deps.account.id, 'move-in', intent);
      const made = await this.deps.moveIn({ ...intent, requestId: attempt.requestId });
      if (made.ok) {
        attempt.complete();
        window.location.assign(made.workbench);
        return;
      }
      s.setProblem(`${PROBLEMS[made.code] ?? text.notCreated}${made.message ? ` — ${made.message}` : ''}`);
    } catch (caught) {
      s.setProblem(`${text.notCreated} — ${Errors.toError(caught).message}`);
    }
    s.setBusy(false);
  }
}
