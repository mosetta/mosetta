import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useIsPreviewMode } from '@mosetta/react';
import { useServerActionCall } from '@mosetta/react/server-action';
import type { IAccount } from '../projects/cabinet';
import { InterviewEngine, NO_GITHUB, useInterviewSteps } from './interview';
import type { IAnswer, IFacts, IGithubStatus, IPlan, IQuestion, IRepository, IWishRead } from './interview';
import { InterviewFlowController } from './interviewFlowActions';
import type { IInterviewStateBag } from './interviewFlowActions';
import {
  useGithubReturnHydration,
  useModelQuestionLoop,
  useWishUnderstanding,
} from './interviewFlowHelpers';
import type { ICame, IGivenPick, ISavedInterview, TInterviewStage } from './interviewFlowHelpers';
import { moveInToken } from './startCommon';
import type { TAsyncLoad } from './startFoundPanel';
import { cameWith } from './startSteps';
import { TEXT } from './startText';
import type { TLang } from './startText';

export type { IGivenPick, TInterviewStage } from './interviewFlowHelpers';

export interface IInterviewFlow {
  readonly stage: TInterviewStage;
  readonly steps: number;
  readonly givenCount: number;
  readonly readingWish: boolean;
  readonly thinking: boolean;
  readonly modelDone: boolean;
  readonly repositoryStep: 'repository' | 'code' | null;
  readonly current: IQuestion | null;
  readonly github: IGithubStatus;
  readonly repositories: readonly IRepository[] | null;
  readonly address: string | null;
  readonly facts: TAsyncLoad<IFacts>;
  readonly picture: TAsyncLoad<string>;
  readonly about: string;
  readonly plan: TAsyncLoad<IPlan>;
  readonly correcting: boolean;
  readonly subdomain: string;
  readonly busy: boolean;
  readonly problem: string | null;
  setStage(stage: TInterviewStage): void;
  setAbout(about: string): void;
  setCorrecting(correcting: boolean): void;
  setSubdomainNamed(value: string): void;
  answer(question: IQuestion, value: string, option: number | null): void;
  connectGithub(question: IQuestion): void;
  pickRepository(picked: IRepository | null, value: string): void;
  readRepositories(): void;
  leaveForGithub(to: string, pending: ISavedInterview['pending'], picking?: boolean): void;
  draw(change: string | null): Promise<void>;
  back(): void;
  build(event: FormEvent): Promise<void>;
}

function useInterviewState(preview: boolean): IInterviewStateBag {
  const [came, setCame] = useState<ICame>(() => (preview
    ? { wish: '', preset: null }
    : {
      wish: cameWith('wish').trim().slice(0, 2000),
      preset: InterviewEngine.presetOf(cameWith('preset')),
    }));
  const [given, setGiven] = useState<readonly IGivenPick[]>([]);
  const [modelQuestion, setModelQuestion] = useState<IQuestion | null>(null);
  const [modelDone, setModelDone] = useState(false);
  const [stage, setStage] = useState<TInterviewStage>('questions');
  const [facts, setFacts] = useState<TAsyncLoad<IFacts>>({ state: 'idle' });
  const [picture, setPicture] = useState<TAsyncLoad<string>>({ state: 'idle' });
  const [about, setAbout] = useState(() => (preview ? '' : cameWith('wish').trim().slice(0, 2000)));
  const [wishRead, setWishRead] = useState<IWishRead | null | undefined>(() => (preview || !cameWith('wish').trim() ? null : undefined));
  const [plan, setPlan] = useState<TAsyncLoad<IPlan>>({ state: 'idle' });
  const [correcting, setCorrecting] = useState(false);
  const [subdomain, setSubdomain] = useState('');
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [github, setGithub] = useState<IGithubStatus>(NO_GITHUB);
  const [repositories, setRepositories] = useState<readonly IRepository[] | null>(null);
  const [repository, setRepository] = useState<IRepository | null>(null);
  const [picking, setPicking] = useState(false);
  const factsRef = useRef<Promise<IFacts | null> | null>(null);
  const answeredFor = useRef(new Set<string>());
  return {
    came, setCame, given, setGiven, modelQuestion, setModelQuestion, modelDone, setModelDone,
    stage, setStage, facts, setFacts, picture, setPicture, about, setAbout, wishRead, setWishRead,
    plan, setPlan, correcting, setCorrecting, subdomain, setSubdomain, named, setNamed, busy, setBusy,
    problem, setProblem, github, setGithub, repositories, setRepositories, repository, setRepository,
    picking, setPicking, factsRef, answeredFor,
  };
}

function deriveInterviewView(s: IInterviewStateBag, lang: TLang) {
  const language = InterviewEngine.languageOf(s.given);
  const fixed = InterviewEngine.fixedQuestion(s.given, lang, s.github.configured);
  const answers: IAnswer[] = s.given.map(({ question, answer: ans }) => ({ question, answer: ans }));
  const told: IAnswer[] = [...(s.came.wish ? [{ question: TEXT[lang].wishQuestion, answer: s.came.wish }] : []), ...answers];
  const address = InterviewEngine.addressOf(s.given);
  const role = InterviewEngine.roleOf(s.given);
  const asked = s.given.filter((g) => g.byModel).length;
  const repositoryStep: 'repository' | 'code' | null = s.picking && !s.repository
    ? 'repository'
    : fixed?.id === 'code' && s.github.installations > 0 ? 'code' : null;
  const current = repositoryStep ? null : fixed ?? s.modelQuestion;
  const readingWish = s.wishRead === undefined;
  const steps = s.given.length + (s.stage === 'questions' || s.stage === 'words' ? 1 : s.stage === 'plan' ? 2 : 3);
  return { language, fixed, answers, told, address, role, asked, repositoryStep, current, readingWish, steps };
}

/** Coordinates the multi-stage onboarding interview, GitHub OAuth resume, scouting, plan drafting, and move-in. */
export function useInterviewFlow(options: {
  readonly account: IAccount;
  readonly lang: TLang;
  readonly onLang: (lang: TLang | null) => void;
}): IInterviewFlow {
  const { account, lang, onLang } = options;
  const preview = useIsPreviewMode();
  const api = useInterviewSteps();
  const moveIn = useServerActionCall(moveInToken);
  const s = useInterviewState(preview);
  const view = deriveInterviewView(s, lang);
  const controller = new InterviewFlowController(s, {
    account,
    lang,
    api,
    moveIn,
    fixed: view.fixed,
    answers: view.answers,
    told: view.told,
    address: view.address,
    languageName: view.language?.name ?? null,
    role: view.role,
    repositoryStep: view.repositoryStep,
  });

  useEffect(() => onLang(view.language?.lang ?? null), [view.language?.lang]);
  useWishUnderstanding(s.came.wish, s.wishRead, { disabled: preview, understand: api.understand, onResolved: s.setWishRead });
  useGithubReturnHydration({
    disabled: preview,
    githubStatus: api.githubStatus,
    onGithub: s.setGithub,
    onRestore: (saved, connected) => controller.hydrateSaved(saved, connected),
  });
  useEffect(() => {
    if (!preview && s.github.installations > 0 && s.repositories === null) controller.readRepositories();
  }, [preview, s.github.installations]);

  const thinking = useModelQuestionLoop({
    active: !preview && s.stage === 'questions' && !view.repositoryStep && !view.fixed && !s.modelQuestion && !s.modelDone,
    givenLength: s.given.length,
    factsRef: s.factsRef,
    ask: async () => api.nextQuestion({
      answers: view.told,
      facts: s.factsRef.current ? await s.factsRef.current : null,
      asked: view.asked,
      language: view.language?.name ?? null,
      role: view.role,
    }),
    onQuestion: s.setModelQuestion,
    onDone: () => s.setModelDone(true),
  });

  useEffect(() => {
    if (s.stage === 'questions' && !view.current && !view.repositoryStep && s.modelDone) s.setStage('words');
  }, [s.stage, view.current, view.repositoryStep, s.modelDone]);
  useEffect(() => {
    if (!preview && s.stage === 'plan' && s.plan.state === 'idle') void controller.draw(null);
  }, [preview, s.stage, s.plan.state]);
  useEffect(() => {
    if (preview || !view.fixed || view.readingWish || s.answeredFor.current.has(view.fixed.id)) return;
    const pre = (s.came.preset ? InterviewEngine.presetAnswer(s.came.preset, view.fixed.id, lang) : null)
      ?? (s.wishRead ? InterviewEngine.wishAnswer(s.wishRead, view.fixed.id, lang) : null);
    if (!pre) return;
    s.answeredFor.current.add(view.fixed.id);
    controller.answer(view.fixed, pre.value, pre.option);
  }, [preview, view.fixed?.id, s.came.preset, s.wishRead]);

  return {
    stage: s.stage, steps: view.steps, givenCount: s.given.length, readingWish: view.readingWish,
    thinking, modelDone: s.modelDone, repositoryStep: view.repositoryStep, current: view.current,
    github: s.github, repositories: s.repositories, address: view.address, facts: s.facts,
    picture: s.picture, about: s.about, plan: s.plan, correcting: s.correcting,
    subdomain: s.subdomain, busy: s.busy, problem: s.problem,
    setStage: s.setStage, setAbout: s.setAbout, setCorrecting: s.setCorrecting,
    setSubdomainNamed: (value) => {
      s.setNamed(true);
      s.setSubdomain(value);
    },
    answer: (q, value, option) => controller.answer(q, value, option),
    connectGithub: (q) => {
      if (!preview) controller.connectGithub(q);
    },
    pickRepository: (picked, value) => controller.pickRepository(picked, value),
    readRepositories: () => {
      if (!preview) controller.readRepositories();
    },
    leaveForGithub: (to, pending, picking) => {
      if (!preview) controller.leaveForGithub(to, pending, picking);
    },
    draw: (change) => (preview ? Promise.resolve() : controller.draw(change)),
    back: () => controller.back(),
    build: (event) => (preview ? Promise.resolve() : controller.build(event)),
  };
}
