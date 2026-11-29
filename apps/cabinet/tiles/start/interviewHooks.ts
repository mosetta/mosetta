import { useCallback, useMemo } from 'react';
import { useServerActionCall } from '@mosetta/react/server-action';
import { lookToken, nextQuestionToken, planToken, scoutToken, transcribeToken, understandToken } from './startCommon';
import { githubRepositoriesToken, githubStatusToken } from '../github/githubCommon';
import type { IGithubStatus, IRepository } from '../github/githubCommon';
import { NO_GITHUB } from './interviewQuestions';
import type { IAnswer, IFacts, IPlan, IPlanAsk, IQuestion, IWishRead } from './interviewQuestions';

export interface INextQuestionInput {
  readonly answers: readonly IAnswer[];
  readonly facts: IFacts | null;
  readonly asked: number;
  readonly language: string | null;
  readonly role: string | null;
}

export interface IInterviewSteps {
  scout(url: string): Promise<IFacts>;
  look(url: string): Promise<{ picture: string }>;
  nextQuestion(input: INextQuestionInput): Promise<IQuestion | null>;
  understand(wish: string): Promise<IWishRead>;
  drawPlan(ask: IPlanAsk): Promise<IPlan | null>;
  githubStatus(): Promise<IGithubStatus>;
  githubRepositories(): Promise<IRepository[]>;
}

async function base64Of(audio: Blob): Promise<string> {
  const view = new Uint8Array(await audio.arrayBuffer());
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) {
    binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

/** Binds onboarding server actions (scouting, questioning, planning, GitHub) into a stable hook handle. */
export function useInterviewSteps(): IInterviewSteps {
  const scout = useServerActionCall(scoutToken);
  const look = useServerActionCall(lookToken);
  const next = useServerActionCall(nextQuestionToken);
  const understand = useServerActionCall(understandToken);
  const plan = useServerActionCall(planToken);
  const github = useServerActionCall(githubStatusToken);
  const repositories = useServerActionCall(githubRepositoriesToken);
  return useMemo(() => ({
    scout: (url) => scout({ url }),
    look: (url) => look({ url }),
    nextQuestion: async ({ answers, facts, asked, language, role }) => {
      const said = await next({ answers, facts, asked, language, role });
      return said.done ? null : { ...said.question, id: `model-${asked}` };
    },
    understand: (wish) => understand({ wish }),
    drawPlan: async (ask) => (await plan({ ...ask, answers: ask.answers.map(({ question, answer }) => ({ question, answer })) })).plan,
    githubStatus: () => github({}).catch(() => NO_GITHUB),
    githubRepositories: async () => (await repositories({})).repositories,
  }), [scout, look, next, understand, plan, github, repositories]);
}

/** Encodes browser dictation audio as base64 and transcribes it via the cabinet's server action. */
export function useTranscribe(): (audio: Blob) => Promise<string> {
  const written = useServerActionCall(transcribeToken);
  return useCallback(async (audio: Blob) => (await written({ audio: await base64Of(audio) })).text.trim(), [written]);
}
