// What the start page and its server module (`start.server.ts`) share: the interview's steps —
// what a site tells of itself and how it looks, the person's words said aloud, the next question,
// what a wish already says, the plan of the first version — and a site made with the person's words
// riding along, all as actions of the cabinet's own code.
import { ServerActionToken } from '@mosetta/server-action/core';
import { ACCOUNT_TAG } from '../projects/projectsCommon';
import type { IAnswer, IFacts, IPlan, IQuestion, IWishRead } from './interview';

const START = 'start';

/** what the model is told of the person so far */
export interface IInterviewAsk {
  readonly answers: readonly IAnswer[];
  readonly facts: IFacts | null;
  /** how many of the model's own questions were asked already */
  readonly asked: number;
  readonly language: string | null;
  readonly role: string | null;
}

export type TNext = { readonly done: true } | { readonly done: false; readonly question: Omit<IQuestion, 'id'> };

export interface IPlanAskInput {
  readonly answers: readonly IAnswer[];
  readonly facts: IFacts | null;
  readonly about: string;
  readonly language: string | null;
  readonly role: string | null;
  readonly from: string | null;
  readonly scope?: string | null;
  readonly correction?: string | null;
  readonly previous?: IPlan | null;
}

/** the site made, its workbench where the person goes on — or why not */
export type TMoveIn
  = | { readonly ok: true; readonly id: string; readonly host: string; readonly workbench: string; readonly onboarding: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string };

export const scoutToken = new ServerActionToken<{ url: string }, IFacts>({ actionName: 'scout', serverModuleName: START });
/** the site's first screen, small — a data address of a JPEG, to show the person */
export const lookToken = new ServerActionToken<{ url: string }, { picture: string }>({ actionName: 'look', serverModuleName: START });
/** the person's words said aloud — `audio`: the recording, base64 */
export const transcribeToken = new ServerActionToken<{ audio: string }, { text: string; language: string | null }>({ actionName: 'transcribe', serverModuleName: START });
export const nextQuestionToken = new ServerActionToken<IInterviewAsk, TNext>({ actionName: 'nextQuestion', serverModuleName: START });
export const understandToken = new ServerActionToken<{ wish: string }, IWishRead>({ actionName: 'understand', serverModuleName: START });
export const planToken = new ServerActionToken<IPlanAskInput, { plan: IPlan | null }>({ actionName: 'plan', serverModuleName: START });
/** `onboarding` is what the interview gathered — checked by the platform's words (onboardingOf) */
export const moveInToken = new ServerActionToken<{ requestId: string; subdomain: string; onboarding: Record<string, unknown> }, TMoveIn>({ actionName: 'moveIn', serverModuleName: START, invalidates: [ACCOUNT_TAG] });
