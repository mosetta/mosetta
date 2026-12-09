import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { InterviewEngine, InterviewSessionStorage } from './interview';
import type { IAnswer, IFacts, IGithubStatus, IInterviewSteps, IPick, IPlan, IQuestion, IRepository, IWishRead, TPreset } from './interview';
import type { TAsyncLoad } from './startFoundPanel';
import { TEXT } from './startText';

export interface IGivenPick extends IPick {
  readonly byModel: boolean;
}

export type TInterviewStage = 'questions' | 'words' | 'plan' | 'name';

export interface ICame {
  readonly wish: string;
  readonly preset: TPreset | null;
}

export interface ISavedInterview {
  readonly given: readonly IGivenPick[];
  readonly facts: IFacts | null;
  readonly picture: string | null;
  readonly subdomain: string;
  readonly named: boolean;
  readonly pending: { readonly id: string; readonly question: string; readonly byModel: boolean } | null;
  readonly picking?: boolean;
  readonly came?: ICame;
  readonly wishRead?: IWishRead | null;
}

export interface IMoveInIntent {
  readonly subdomain: string;
  readonly onboarding: Record<string, unknown>;
}

/** Pure helpers for restoring GitHub OAuth state and assembling onboarding move-in payloads. */
export class InterviewFlowHelpers {
  static restorePendingPicks(saved: ISavedInterview, connected: boolean): IGivenPick[] {
    const back = TEXT[InterviewEngine.languageOf(saved.given)?.lang ?? InterviewEngine.guessLang()];
    const pending = saved.pending;
    const answered = pending && !(connected && pending.id === 'code');
    if (!answered) return [...saved.given];
    return [
      ...saved.given,
      {
        id: pending.id,
        question: pending.question,
        answer: connected ? back.githubConnected : back.githubNotConnected,
        option: null,
        byModel: pending.byModel,
      },
    ];
  }

  static buildMoveInIntent(input: {
    readonly subdomain: string;
    readonly address: string | null;
    readonly about: string;
    readonly answers: readonly IAnswer[];
    readonly facts: TAsyncLoad<IFacts>;
    readonly language: string | null;
    readonly role: string | null;
    readonly given: readonly IGivenPick[];
    readonly plan: TAsyncLoad<IPlan>;
    readonly repository: IRepository | null;
  }): IMoveInIntent {
    return {
      subdomain: input.subdomain.trim(),
      onboarding: {
        from: input.address ?? '',
        about: input.about.trim(),
        answers: input.answers,
        facts: input.facts.state === 'ready' ? input.facts.value : null,
        language: input.language,
        role: input.role,
        scope: InterviewEngine.scopeOf(input.given),
        ...(input.plan.state === 'ready' ? { plan: input.plan.value } : {}),
        ...(input.repository ? { repository: { fullName: input.repository.fullName, installationId: input.repository.installationId } } : {}),
      },
    };
  }

  static async askNextWithRetry(ask: () => Promise<IQuestion | null>): Promise<IQuestion | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await ask();
      } catch {
        // safe: transient model timeout retries once before proceeding without extra model questions
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    return null;
  }
}

export function useWishUnderstanding(
  wish: string,
  wishRead: IWishRead | null | undefined,
  options: {
    readonly disabled?: boolean;
    readonly understand: IInterviewSteps['understand'];
    readonly onResolved: (read: IWishRead | null) => void;
  },
): void {
  useEffect(() => {
    if (options.disabled || wishRead !== undefined || !wish) return undefined;
    let alive = true;
    const late = setTimeout(() => alive && options.onResolved(null), 9000);
    void options.understand(wish)
      .then((read) => alive && options.onResolved(read))
      .catch(() => alive && options.onResolved(null))
      .finally(() => clearTimeout(late));
    return () => {
      alive = false;
      clearTimeout(late);
    };
  }, [wish, options.disabled]);
}

export function useGithubReturnHydration(options: {
  readonly disabled?: boolean;
  readonly githubStatus: IInterviewSteps['githubStatus'];
  readonly onGithub: (status: IGithubStatus) => void;
  readonly onRestore: (saved: ISavedInterview, connected: boolean) => void;
}): void {
  useEffect(() => {
    if (options.disabled) return;
    void options.githubStatus().then(options.onGithub);
    const returned = new URLSearchParams(window.location.search).get('github');
    if (!returned) return;
    window.history.replaceState(window.history.state, '', window.location.pathname);
    const saved = InterviewSessionStorage.take<ISavedInterview>();
    if (saved) options.onRestore(saved, returned === 'connected');
  }, [options.disabled]);
}

export function useModelQuestionLoop(options: {
  readonly active: boolean;
  readonly givenLength: number;
  readonly factsRef: MutableRefObject<Promise<IFacts | null> | null>;
  readonly ask: () => Promise<IQuestion | null>;
  readonly onQuestion: (question: IQuestion) => void;
  readonly onDone: () => void;
}): boolean {
  const [thinking, setThinking] = useState(false);
  const [retry, setRetry] = useState(0);
  const asking = useRef(false);
  const generation = useRef(0);
  generation.current = options.givenLength;

  useEffect(() => {
    if (!options.active || asking.current) return;
    asking.current = true;
    setThinking(true);
    const at = options.givenLength;
    void (async () => {
      if (options.factsRef.current) await options.factsRef.current;
      const next = await InterviewFlowHelpers.askNextWithRetry(options.ask);
      asking.current = false;
      setThinking(false);
      if (generation.current !== at) return setRetry((n) => n + 1);
      if (next) options.onQuestion(next);
      else options.onDone();
    })();
  }, [options.active, options.givenLength, retry]);

  return thinking;
}
