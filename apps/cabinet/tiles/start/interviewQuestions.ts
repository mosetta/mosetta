import type { TLang } from './startText';
import type { IGithubStatus } from '../github/githubCommon';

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
  readonly address?: boolean;
  readonly connect?: 'github' | null;
}

export interface IPick extends IAnswer {
  readonly id: string;
  readonly option: number | null;
}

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

export interface IWishRead {
  readonly language: string | null;
  readonly hasSite: boolean | null;
  readonly address: string | null;
  readonly section: boolean;
  readonly kind: string | null;
}

export interface IPlanSection {
  readonly kind: string;
  readonly title: string;
  readonly now: boolean;
}

export interface IPlanPage {
  readonly path: string;
  readonly title: string;
  readonly now: boolean;
  readonly why: string | null;
  readonly sections: readonly IPlanSection[];
}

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
  readonly scope?: string | null;
  readonly correction?: string | null;
  readonly previous?: IPlan | null;
}

export type TFixedId = 'language' | 'role' | 'has-site' | 'where' | 'code' | 'scope' | 'kind';

export const LANGUAGES = ['English', 'Русский'];
export const ROLES = ['developer', 'product', 'designer', 'owner'] as const;
export const SCOPES = ['whole', 'home', 'some', 'look', 'section'] as const;
export const PRESETS = ['blog', 'move', 'landing', 'portfolio', 'docs', 'shop'] as const;
export type TPreset = typeof PRESETS[number];

export const NO_GITHUB: IGithubStatus = { configured: false, installations: 0, install: null };
export const REPOSITORIES_SHOWN = 8;

export const FIXED_QUESTIONS: Record<TLang, Record<TFixedId, Omit<IQuestion, 'id'>>> = {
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

export const PRESET_WORDS: Record<TLang, Partial<Record<TPreset, string>>> = {
  en: { docs: 'A help center or documentation for a product', shop: 'An online shop' },
  ru: { docs: 'Справка или документация продукта', shop: 'Интернет-магазин' },
};

export const REPOSITORY_WORDS = {
  en: {
    question: 'Which repository holds the site\'s code?',
    hint: 'The assistant reads it to carry the real components and effects over.',
    none: 'None of these',
    find: 'Find a repository',
    nothing: 'No repository by that name.',
  },
  ru: {
    question: 'В каком репозитории код сайта?',
    hint: 'Ассистент прочитает его, чтобы перенести настоящие компоненты и эффекты.',
    none: 'Ни в одном из этих',
    find: 'Найти репозиторий',
    nothing: 'Репозитория с таким именем нет.',
  },
};
