import type { TLang } from './startText';
import type { IGithubStatus, IRepository } from '../github/githubCommon';
import {
  FIXED_QUESTIONS,
  LANGUAGES,
  NO_GITHUB,
  PRESET_WORDS,
  PRESETS,
  REPOSITORIES_SHOWN,
  REPOSITORY_WORDS,
  ROLES,
  SCOPES,
} from './interviewQuestions';
import type {
  IAnswer,
  IFacts,
  IPick,
  IPlan,
  IPlanAsk,
  IPlanPage,
  IPlanSection,
  IQuestion,
  IWishRead,
  TFixedId,
  TPreset,
} from './interviewQuestions';
export { useInterviewSteps, useTranscribe } from './interviewHooks';
export type { IInterviewSteps, INextQuestionInput } from './interviewHooks';

export { NO_GITHUB, PRESETS, REPOSITORIES_SHOWN, ROLES, SCOPES };
export type {
  IAnswer,
  IFacts,
  IGithubStatus,
  IPick,
  IPlan,
  IPlanAsk,
  IPlanPage,
  IPlanSection,
  IQuestion,
  IRepository,
  IWishRead,
  TFixedId,
  TPreset,
};

const SAVED_KEY = 'mosetta-interview';

const pickOf = (picks: readonly IPick[], id: string): IPick | undefined => picks.find((p) => p.id === id);

/** Pure onboarding interview state machine: fixed question progression, presets, wish extraction, and repository ranking. */
export class InterviewEngine {
  static presetOf(value: string): TPreset | null {
    return (PRESETS as readonly string[]).includes(value) ? value as TPreset : null;
  }

  static fixed(id: TFixedId, lang: TLang): IQuestion {
    return { id, ...FIXED_QUESTIONS[lang][id] };
  }

  static presetAnswer(preset: TPreset, id: string, lang: TLang): { readonly value: string; readonly option: number | null } | null {
    const pick = (question: TFixedId, option: number) => ({ value: FIXED_QUESTIONS[lang][question].options[option], option });
    const moving = preset === 'move' || preset === 'blog';
    if (id === 'has-site') return pick('has-site', moving ? 0 : 1);
    if (id === 'scope' && preset === 'blog') return pick('scope', 4);
    if (id === 'kind' && !moving) {
      if (preset === 'landing') return pick('kind', 4);
      if (preset === 'portfolio') return pick('kind', 0);
      const words = PRESET_WORDS[lang][preset];
      return words ? { value: words, option: null } : null;
    }
    return null;
  }

  static wishAnswer(read: IWishRead, id: string, lang: TLang): { readonly value: string; readonly option: number | null } | null {
    if (id === 'language' && read.language) {
      if (/^(russian|русск)/i.test(read.language)) return { value: LANGUAGES[1], option: 1 };
      if (/^english/i.test(read.language)) return { value: LANGUAGES[0], option: 0 };
      return { value: read.language, option: null };
    }
    if (id === 'has-site' && read.hasSite !== null) {
      const option = read.hasSite ? 0 : 1;
      return { value: FIXED_QUESTIONS[lang]['has-site'].options[option], option };
    }
    if (id === 'where' && read.address) return { value: read.address, option: null };
    if (id === 'scope' && read.section) return { value: FIXED_QUESTIONS[lang].scope.options[4], option: 4 };
    if (id === 'kind' && read.kind) return { value: read.kind, option: null };
    return null;
  }

  static languageOf(picks: readonly IPick[]): { lang: TLang; name: string } | null {
    const pick = pickOf(picks, 'language');
    if (!pick) return null;
    if (pick.option === 0) return { lang: 'en', name: 'English' };
    if (pick.option === 1) return { lang: 'ru', name: 'Russian' };
    const name = pick.answer.trim().slice(0, 40);
    return { lang: /^(ru|рус|russ)/i.test(name) ? 'ru' : 'en', name };
  }

  static roleOf(picks: readonly IPick[]): string | null {
    const pick = pickOf(picks, 'role');
    if (!pick) return null;
    return pick.option !== null ? ROLES[pick.option] ?? null : pick.answer.trim().slice(0, 80) || null;
  }

  static scopeOf(picks: readonly IPick[]): string | null {
    const pick = pickOf(picks, 'scope');
    return pick?.option != null ? SCOPES[pick.option] ?? null : null;
  }

  static fixedQuestion(picks: readonly IPick[], lang: TLang, github = false): IQuestion | null {
    const asked = (id: TFixedId): boolean => Boolean(pickOf(picks, id));
    if (!asked('language')) return InterviewEngine.fixed('language', lang);
    if (!asked('role')) return InterviewEngine.fixed('role', lang);
    const has = pickOf(picks, 'has-site');
    if (!has) return InterviewEngine.fixed('has-site', lang);
    if (has.option === 0) {
      if (!asked('where')) return InterviewEngine.fixed('where', lang);
      if (github && InterviewEngine.roleOf(picks) !== 'owner' && !asked('code')) return InterviewEngine.fixed('code', lang);
      return asked('scope') ? null : InterviewEngine.fixed('scope', lang);
    }
    return asked('kind') ? null : InterviewEngine.fixed('kind', lang);
  }

  static addressOf(picks: readonly IPick[]): string | null {
    return pickOf(picks, 'where')?.answer ?? null;
  }

  static guessLang(): TLang {
    try {
      return /^ru\b/i.test(navigator.language) ? 'ru' : 'en';
    } catch {
      // safe: SSR and restricted environments default cleanly to English
      return 'en';
    }
  }

  static repositoryWords(lang: TLang): (typeof REPOSITORY_WORDS)['en'] {
    return REPOSITORY_WORDS[lang];
  }

  static rankRepositories(repositories: readonly IRepository[], address: string | null): IRepository[] {
    let host = '';
    try {
      host = address
        ? new URL(/^[a-z]+:\/\//i.test(address) ? address : `https://${address}`).hostname.replace(/^www\./, '').toLowerCase()
        : '';
    } catch {
      // safe: malformed site addresses simply leave repositories in GitHub's default order
    }
    const label = host.split('.')[0] ?? '';
    const score = (repository: IRepository): number => {
      const name = repository.fullName.split('/')[1]?.toLowerCase() ?? '';
      if (!host) return 0;
      if (name === host) return 3;
      if (name.includes(host)) return 2;
      return label.length > 2 && name.includes(label) ? 1 : 0;
    };
    return [...repositories].sort((a, b) => score(b) - score(a));
  }
}

/** Browser sessionStorage bridge preserving interview state across GitHub OAuth redirects. */
export class InterviewSessionStorage {
  static save(state: unknown): void {
    try {
      window.sessionStorage.setItem(SAVED_KEY, JSON.stringify(state));
    } catch {
      // safe: denied storage means the interview restarts cleanly on return
    }
  }

  static take<T>(): T | null {
    try {
      const raw = window.sessionStorage.getItem(SAVED_KEY);
      window.sessionStorage.removeItem(SAVED_KEY);
      return raw ? JSON.parse(raw) as T : null;
    } catch {
      // safe: unreadable or corrupted saved interview state starts fresh
      return null;
    }
  }
}

/** @deprecated Use `InterviewEngine.presetOf(value)` instead. */
export function presetOf(value: string): TPreset | null {
  return InterviewEngine.presetOf(value);
}

/** @deprecated Use `InterviewEngine.presetAnswer(preset, id, lang)` instead. */
export function presetAnswer(preset: TPreset, id: string, lang: TLang): { readonly value: string; readonly option: number | null } | null {
  return InterviewEngine.presetAnswer(preset, id, lang);
}

/** @deprecated Use `InterviewEngine.wishAnswer(read, id, lang)` instead. */
export function wishAnswer(read: IWishRead, id: string, lang: TLang): { readonly value: string; readonly option: number | null } | null {
  return InterviewEngine.wishAnswer(read, id, lang);
}

/** @deprecated Use `InterviewEngine.fixed(id, lang)` instead. */
export function fixed(id: TFixedId, lang: TLang): IQuestion {
  return InterviewEngine.fixed(id, lang);
}

/** @deprecated Use `InterviewEngine.languageOf(picks)` instead. */
export function languageOf(picks: readonly IPick[]): { lang: TLang; name: string } | null {
  return InterviewEngine.languageOf(picks);
}

/** @deprecated Use `InterviewEngine.roleOf(picks)` instead. */
export function roleOf(picks: readonly IPick[]): string | null {
  return InterviewEngine.roleOf(picks);
}

/** @deprecated Use `InterviewEngine.scopeOf(picks)` instead. */
export function scopeOf(picks: readonly IPick[]): string | null {
  return InterviewEngine.scopeOf(picks);
}

/** @deprecated Use `InterviewEngine.fixedQuestion(picks, lang, github)` instead. */
export function fixedQuestion(picks: readonly IPick[], lang: TLang, github = false): IQuestion | null {
  return InterviewEngine.fixedQuestion(picks, lang, github);
}

/** @deprecated Use `InterviewEngine.addressOf(picks)` instead. */
export function addressOf(picks: readonly IPick[]): string | null {
  return InterviewEngine.addressOf(picks);
}

/** @deprecated Use `InterviewEngine.guessLang()` instead. */
export function guessLang(): TLang {
  return InterviewEngine.guessLang();
}

/** @deprecated Use `InterviewEngine.repositoryWords(lang)` instead. */
export function repositoryWords(lang: TLang): (typeof REPOSITORY_WORDS)['en'] {
  return InterviewEngine.repositoryWords(lang);
}

/** @deprecated Use `InterviewEngine.rankRepositories(repositories, address)` instead. */
export function rankRepositories(repositories: readonly IRepository[], address: string | null): IRepository[] {
  return InterviewEngine.rankRepositories(repositories, address);
}

/** @deprecated Use `InterviewSessionStorage.save(state)` instead. */
export function saveInterview(state: unknown): void {
  InterviewSessionStorage.save(state);
}

/** @deprecated Use `InterviewSessionStorage.take<T>()` instead. */
export function takeSavedInterview<T>(): T | null {
  return InterviewSessionStorage.take<T>();
}
