// The interview's state and its talk with the cabinet: the questions every move starts with, the
// model's own after them, and what scouting the site found meanwhile. Kept apart from the page so
// the order of the questions can be read (and tested) as a list.
//
// The first question is the language: the interview goes on in it at once (English and Russian are
// the page's own; any other the person names, the model asks in it), and the assistant answers in it
// later. The second is who the person is — the model and the assistant talk to a developer and to
// somebody who just needs a site differently.
//
// The steps that ask a model or read another site are the cabinet's own code (start.server.ts),
// called and awaited (useInterviewSteps); a look at the site and the person's words said aloud are
// still the cabinet Worker's (/__mosetta__/onboarding/look, /transcribe).

import { useMemo } from 'react';
import { useServerActionCall } from '@mosetta/react/server-action';
import type { TLang } from './startText';
import { nextQuestionToken, planToken, scoutToken, understandToken } from './startCommon';

export interface IAnswer {
  readonly question: string;
  readonly answer: string;
}

export interface IQuestion {
  readonly id: string;
  readonly question: string;
  readonly hint: string | null;
  readonly options: readonly string[];
  readonly multi: boolean;
  readonly other: boolean;
  /** answered with an address rather than an option */
  readonly address?: boolean;
  readonly connect?: 'github' | null;
}

/** an answer as the page keeps it: to which question, and which option was picked (null — own words) */
export interface IPick extends IAnswer {
  readonly id: string;
  readonly option: number | null;
}

/** what scouting tells of a site — the platform's IScoutFacts, as the page shows it */
export interface IFacts {
  readonly url: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly platform: string | null;
  readonly host: string | null;
  readonly pages: readonly string[];
  readonly sitemapPages: number | null;
  readonly fonts: readonly string[];
  readonly colors: readonly string[];
  readonly animations: number;
  readonly canvases: number;
  readonly videos: number;
  readonly outline: readonly string[];
  readonly feeds: readonly string[];
  readonly wordpressApi: string | null;
  readonly github: readonly string[];
}

type TFixedId = 'language' | 'role' | 'has-site' | 'where' | 'code' | 'scope' | 'kind';

const LANGUAGES = ['English', 'Русский'];

/** who the person is, by the role question's options */
export const ROLES = ['developer', 'product', 'designer', 'owner'] as const;
/** what should come over, by the scope question's options — `section`: the site stays, a section is added beside it */
export const SCOPES = ['whole', 'home', 'some', 'look', 'section'] as const;

/** what the landing's showcases start with (`/start?preset=`) — each answers some questions for the person */
export const PRESETS = ['blog', 'move', 'landing', 'portfolio', 'docs', 'shop'] as const;
export type TPreset = typeof PRESETS[number];

export const presetOf = (value: string): TPreset | null => ((PRESETS as readonly string[]).includes(value) ? value as TPreset : null);

const FIXED: Record<TLang, Record<TFixedId, Omit<IQuestion, 'id'>>> = {
  en: {
    language: { question: 'Which language shall we talk in?', hint: null, options: LANGUAGES, multi: false, other: true },
    role: {
      question: 'Who are you?',
      hint: 'So the questions and the assistant talk to you the right way — plainly or technically.',
      options: ['A developer', 'A product or project manager', 'A designer', 'I just need a site'],
      multi: false,
      other: true,
    },
    'has-site': { question: 'Do you have a site already?', hint: null, options: ['Yes, I want to move it here', 'No, I am starting a new one'], multi: false, other: false },
    where: {
      question: 'Where is it?',
      hint: 'Its address. We take a look at it while you answer the next questions; nothing changes there.',
      options: [],
      multi: false,
      other: false,
      address: true,
    },
    code: {
      question: 'Is the site\'s code on GitHub?',
      hint: 'Connect it and the assistant carries over the real components and effects, not copies made from pictures. It only reads the repositories you choose.',
      options: ['No, it is made in a builder (Tilda, Webflow, Wix…)', 'It is on GitHub, but not now', 'I do not know'],
      multi: false,
      other: false,
      connect: 'github',
    },
    scope: {
      question: 'What should come over?',
      hint: null,
      options: ['The whole site', 'The home page first', 'Some pages, I will say which', 'Only the look, with new content', 'Keep it, add a section beside it (a blog, a help center)'],
      multi: false,
      other: true,
    },
    kind: {
      question: 'What kind of site is it going to be?',
      hint: null,
      options: ['A portfolio or a personal page', 'A business site', 'An online school or courses', 'A blog', 'A landing page for a product'],
      multi: false,
      other: true,
    },
  },
  ru: {
    language: { question: 'На каком языке поговорим?', hint: null, options: LANGUAGES, multi: false, other: true },
    role: {
      question: 'Кто вы?',
      hint: 'Чтобы вопросы и ассистент говорили с вами как надо — просто или технически.',
      options: ['Разработчик', 'Продакт или менеджер проекта', 'Дизайнер', 'Мне просто нужен сайт'],
      multi: false,
      other: true,
    },
    'has-site': { question: 'У вас уже есть сайт?', hint: null, options: ['Да, хочу перенести его сюда', 'Нет, начинаю новый'], multi: false, other: false },
    where: {
      question: 'Где он?',
      hint: 'Его адрес. Мы посмотрим на сайт, пока вы отвечаете на следующие вопросы; там ничего не изменится.',
      options: [],
      multi: false,
      other: false,
      address: true,
    },
    code: {
      question: 'Код сайта лежит на GitHub?',
      hint: 'Подключите его — и ассистент перенесёт настоящие компоненты и эффекты, а не копии по картинкам. Он только читает репозитории, которые вы выберете.',
      options: ['Нет, он сделан в конструкторе (Tilda, Webflow, Wix…)', 'На GitHub, но не сейчас', 'Не знаю'],
      multi: false,
      other: false,
      connect: 'github',
    },
    scope: {
      question: 'Что перенести?',
      hint: null,
      options: ['Весь сайт', 'Сначала главную', 'Некоторые страницы, скажу какие', 'Только внешний вид, тексты новые', 'Оставить его, добавить рядом раздел (блог, справку)'],
      multi: false,
      other: true,
    },
    kind: {
      question: 'Какой это будет сайт?',
      hint: null,
      options: ['Портфолио или личная страница', 'Сайт компании', 'Онлайн-школа или курсы', 'Блог', 'Лендинг продукта'],
      multi: false,
      other: true,
    },
  },
};

/** a showcase's answer to one of the questions every move starts with: an option of it, or words of its own */
const PRESET_WORDS: Record<TLang, Partial<Record<TPreset, string>>> = {
  en: { docs: 'A help center or documentation for a product', shop: 'An online shop' },
  ru: { docs: 'Справка или документация продукта', shop: 'Интернет-магазин' },
};

export function presetAnswer(preset: TPreset, id: string, lang: TLang): { readonly value: string; readonly option: number | null } | null {
  const pick = (question: TFixedId, option: number) => ({ value: FIXED[lang][question].options[option], option });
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

/** what a wish the person came with already says (the platform's interview.ts) — null where it does not */
export interface IWishRead {
  readonly language: string | null;
  readonly hasSite: boolean | null;
  readonly address: string | null;
  readonly section: boolean;
  readonly kind: string | null;
}

/** what the wish says of one of the questions every move starts with — its answer, or null: it is asked */
export function wishAnswer(read: IWishRead, id: string, lang: TLang): { readonly value: string; readonly option: number | null } | null {
  if (id === 'language' && read.language) {
    if (/^(russian|русск)/i.test(read.language)) return { value: LANGUAGES[1], option: 1 };
    if (/^english/i.test(read.language)) return { value: LANGUAGES[0], option: 0 };
    return { value: read.language, option: null };
  }
  if (id === 'has-site' && read.hasSite !== null) {
    const option = read.hasSite ? 0 : 1;
    return { value: FIXED[lang]['has-site'].options[option], option };
  }
  if (id === 'where' && read.address) return { value: read.address, option: null };
  if (id === 'scope' && read.section) return { value: FIXED[lang].scope.options[4], option: 4 };
  if (id === 'kind' && read.kind) return { value: read.kind, option: null };
  return null;
}

/** one of the questions every move starts with, in the page's language */
export const fixed = (id: TFixedId, lang: TLang): IQuestion => ({ id, ...FIXED[lang][id] });

const pickOf = (picks: readonly IPick[], id: string): IPick | undefined => picks.find((p) => p.id === id);

/** the language picked: the page's own one to show, and its name for the model and the assistant */
export function languageOf(picks: readonly IPick[]): { lang: TLang; name: string } | null {
  const pick = pickOf(picks, 'language');
  if (!pick) return null;
  if (pick.option === 0) return { lang: 'en', name: 'English' };
  if (pick.option === 1) return { lang: 'ru', name: 'Russian' };
  const name = pick.answer.trim().slice(0, 40);
  return { lang: /^(ru|рус|russ)/i.test(name) ? 'ru' : 'en', name };
}

/** who the person is: one of ROLES, or their own words */
export function roleOf(picks: readonly IPick[]): string | null {
  const pick = pickOf(picks, 'role');
  if (!pick) return null;
  return pick.option !== null ? ROLES[pick.option] ?? null : pick.answer.trim().slice(0, 80) || null;
}

/** what should come over: one of SCOPES, or null (own words — the answer says it) */
export function scopeOf(picks: readonly IPick[]): string | null {
  const pick = pickOf(picks, 'scope');
  return pick?.option != null ? SCOPES[pick.option] ?? null : null;
}

/** the questions every move starts with, given the answers so far — null: the model asks on.
 * Where the code is comes right after the address, when the platform can read it from GitHub —
 * not for somebody who just needs a site (the model asks if scouting found a repository) */
export function fixedQuestion(picks: readonly IPick[], lang: TLang, github = false): IQuestion | null {
  const asked = (id: TFixedId): boolean => Boolean(pickOf(picks, id));
  if (!asked('language')) return fixed('language', lang);
  if (!asked('role')) return fixed('role', lang);
  const has = pickOf(picks, 'has-site');
  if (!has) return fixed('has-site', lang);
  if (has.option === 0) {
    if (!asked('where')) return fixed('where', lang);
    if (github && roleOf(picks) !== 'owner' && !asked('code')) return fixed('code', lang);
    if (!asked('scope')) return fixed('scope', lang);
    return null;
  }
  return asked('kind') ? null : fixed('kind', lang);
}

/** the address the person gave, if they move a site */
export const addressOf = (picks: readonly IPick[]): string | null => pickOf(picks, 'where')?.answer ?? null;

/** the browser's language, while the person has not picked one */
export function guessLang(): TLang {
  try {
    return /^ru\b/i.test(navigator.language) ? 'ru' : 'en';
  } catch {
    return 'en';
  }
}

async function post<T>(step: string, body: unknown): Promise<T> {
  const res = await fetch(`/__mosetta__/onboarding/${step}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const answer = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
  if (!res.ok || !answer) throw new Error(answer?.error?.message ?? `the platform answered ${res.status}`);
  return answer;
}

export const look = (url: string): Promise<{ picture: string }> => post<{ picture: string }>('look', { url });

/** a section of a planned page, as its outline draws it (the platform's onboardingPlan.ts) */
export interface IPlanSection {
  readonly kind: string;
  readonly title: string;
  /** built now; false — a placeholder until later */
  readonly now: boolean;
}

export interface IPlanPage {
  readonly path: string;
  readonly title: string;
  readonly now: boolean;
  /** why it waits, for a page built later */
  readonly why: string | null;
  readonly sections: readonly IPlanSection[];
}

/** the first version's plan: what is built now, what waits for later */
export interface IPlan {
  readonly summary: string;
  readonly pages: readonly IPlanPage[];
}

export interface IPlanAsk {
  readonly answers: readonly IAnswer[];
  readonly facts: IFacts | null;
  readonly about: string;
  readonly language: string | null;
  readonly role: string | null;
  readonly from: string | null;
  /** what should come over (SCOPES) — `section`: the site stays, a section is planned beside it */
  readonly scope?: string | null;
  /** what the person asked to change, with the plan they asked it of */
  readonly correction?: string | null;
  readonly previous?: IPlan | null;
}

/** the interview's steps as the cabinet's own code answers them — each called and awaited */
export interface IInterviewSteps {
  /** what the site tells of itself */
  scout(url: string): Promise<IFacts>;
  /** the model's next question, or null: it asked enough */
  nextQuestion(answers: readonly IAnswer[], facts: IFacts | null, asked: number, language: string | null, role: string | null): Promise<IQuestion | null>;
  /** what the wish already says */
  understand(wish: string): Promise<IWishRead>;
  /** the plan of the first version — null: none could be drawn */
  drawPlan(ask: IPlanAsk): Promise<IPlan | null>;
}

export function useInterviewSteps(): IInterviewSteps {
  const scout = useServerActionCall(scoutToken);
  const next = useServerActionCall(nextQuestionToken);
  const understand = useServerActionCall(understandToken);
  const plan = useServerActionCall(planToken);
  return useMemo(() => ({
    scout: (url) => scout({ url }),
    nextQuestion: async (answers, facts, asked, language, role) => {
      const said = await next({ answers, facts, asked, language, role });
      return said.done ? null : { ...said.question, id: `model-${asked}` };
    },
    understand: (wish) => understand({ wish }),
    drawPlan: async (ask) => (await plan({ ...ask, answers: ask.answers.map(({ question, answer }) => ({ question, answer })) })).plan,
  }), [scout, next, understand, plan]);
}

export async function transcribe(audio: Blob): Promise<string> {
  const res = await fetch('/__mosetta__/onboarding/transcribe', { method: 'POST', headers: { 'content-type': audio.type || 'audio/webm' }, body: audio });
  const answer = (await res.json().catch(() => null)) as { text?: string; error?: { message?: string } } | null;
  if (!res.ok || typeof answer?.text !== 'string') throw new Error(answer?.error?.message ?? `the platform answered ${res.status}`);
  return answer.text.trim();
}

// ---- GitHub: the site's code, connected through the platform's app ----

export interface IRepository {
  readonly fullName: string;
  readonly installationId: number;
  readonly private: boolean;
  readonly description: string | null;
}

export interface IGithubStatus {
  /** the platform has a GitHub app */
  readonly configured: boolean;
  /** how many of its installations the platform knows to be the person's */
  readonly installations: number;
  /** where the app is installed, or the repositories it reads are chosen */
  readonly install: string | null;
}

export const NO_GITHUB: IGithubStatus = { configured: false, installations: 0, install: null };

/** whether the platform has a GitHub app, and whether the person installed it anywhere */
export async function githubStatus(): Promise<IGithubStatus> {
  try {
    const res = await fetch('/__mosetta__/github');
    const body = (await res.json()) as { configured?: unknown; installations?: unknown; install?: unknown };
    return { configured: body.configured === true, installations: Number(body.installations) || 0, install: typeof body.install === 'string' ? body.install : null };
  } catch {
    return NO_GITHUB;
  }
}

export async function githubRepositories(): Promise<IRepository[]> {
  const res = await fetch('/__mosetta__/github/repositories');
  const body = (await res.json().catch(() => null)) as { repositories?: IRepository[]; error?: { message?: string } } | null;
  if (!res.ok || !body?.repositories) throw new Error(body?.error?.message ?? `the platform answered ${res.status}`);
  return body.repositories;
}

const REPOSITORY = {
  en: { question: 'Which repository holds the site\'s code?', hint: 'The assistant reads it to carry the real components and effects over.', none: 'None of these', find: 'Find a repository', nothing: 'No repository by that name.' },
  ru: { question: 'В каком репозитории код сайта?', hint: 'Ассистент прочитает его, чтобы перенести настоящие компоненты и эффекты.', none: 'Ни в одном из этих', find: 'Найти репозиторий', nothing: 'Репозитория с таким именем нет.' },
};

/** the words of the repository pick, in the page's language */
export const repositoryWords = (lang: TLang): (typeof REPOSITORY)['en'] => REPOSITORY[lang];

/** how many repositories the pick shows at once — past that, a search finds the rest */
export const REPOSITORIES_SHOWN = 8;

/** the repositories, the one named like the site first (`andy-web.dev` → `someone/andy-web.dev`) */
export function rankRepositories(repositories: readonly IRepository[], address: string | null): IRepository[] {
  let host = '';
  try {
    host = address ? new URL(/^[a-z]+:\/\//i.test(address) ? address : `https://${address}`).hostname.replace(/^www\./, '').toLowerCase() : '';
  } catch { /* no address: as GitHub listed them */ }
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

const SAVED = 'mosetta-interview';

/** the interview, kept while the person is away on GitHub — read back once */
export function saveInterview(state: unknown): void {
  try {
    window.sessionStorage.setItem(SAVED, JSON.stringify(state));
  } catch { /* storage denied: the interview starts over */ }
}

export function takeSavedInterview<T>(): T | null {
  try {
    const raw = window.sessionStorage.getItem(SAVED);
    window.sessionStorage.removeItem(SAVED);
    return raw ? JSON.parse(raw) as T : null;
  } catch {
    return null;
  }
}
