// The interview's state and its talk with the cabinet: the questions every move starts with, the
// model's own after them, and what scouting the site found meanwhile. Kept apart from the page so
// the order of the questions can be read (and tested) as a list.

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

export const HAS_SITE: IQuestion = {
  id: 'has-site',
  question: 'Do you have a site already?',
  hint: null,
  options: ['Yes, I want to move it here', 'No, I am starting a new one'],
  multi: false,
  other: false,
};

export const WHERE: IQuestion = {
  id: 'where',
  question: 'Where is it?',
  hint: 'Its address. We take a look at it while you answer the next questions; nothing changes there.',
  options: [],
  multi: false,
  other: false,
  address: true,
};

/** asked of a site being moved when the platform has its GitHub app: the code is the best source */
export const CODE: IQuestion = {
  id: 'code',
  question: 'Is the site\'s code on GitHub?',
  hint: 'Connect it and the assistant carries over the real components and effects, not copies made from pictures. It only reads the repositories you choose.',
  options: ['No, it is made in a builder (Tilda, Webflow, Wix…)', 'It is on GitHub, but not now', 'I do not know'],
  multi: false,
  other: false,
  connect: 'github',
};

export const SCOPE: IQuestion = {
  id: 'scope',
  question: 'What should come over?',
  hint: null,
  options: ['The whole site', 'The home page first', 'Some pages, I will say which', 'Only the look, with new content'],
  multi: false,
  other: true,
};

export const KIND: IQuestion = {
  id: 'kind',
  question: 'What kind of site is it going to be?',
  hint: null,
  options: ['A portfolio or a personal page', 'A business site', 'An online school or courses', 'A blog', 'A landing page for a product'],
  multi: false,
  other: true,
};

/** the questions every move starts with, given the answers so far — null: the model asks on.
 * Where the code is comes right after the address, when the platform can read it from GitHub */
export function fixedQuestion(answers: readonly IAnswer[], github = false): IQuestion | null {
  const has = answers.find((a) => a.question === HAS_SITE.question);
  if (!has) return HAS_SITE;
  const moving = has.answer === HAS_SITE.options[0];
  const asked = (q: IQuestion): boolean => answers.some((a) => a.question === q.question);
  if (moving) {
    if (!asked(WHERE)) return WHERE;
    if (github && !asked(CODE)) return CODE;
    if (!asked(SCOPE)) return SCOPE;
    return null;
  }
  return asked(KIND) ? null : KIND;
}

/** the address the person gave, if they move a site */
export const addressOf = (answers: readonly IAnswer[]): string | null => answers.find((a) => a.question === WHERE.question)?.answer ?? null;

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

export const scout = (url: string): Promise<IFacts> => post<IFacts>('scout', { url });

export const look = (url: string): Promise<{ picture: string }> => post<{ picture: string }>('look', { url });

export async function nextQuestion(answers: readonly IAnswer[], facts: IFacts | null, asked: number): Promise<IQuestion | null> {
  const next = await post<{ done: boolean; question?: Omit<IQuestion, 'id'> }>('next', { answers, facts, asked });
  return next.done || !next.question ? null : { ...next.question, id: `model-${asked}` };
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

/** whether the platform has a GitHub app, and whether the person installed it anywhere */
export async function githubStatus(): Promise<{ configured: boolean; installations: number }> {
  try {
    const res = await fetch('/__mosetta__/github');
    const body = (await res.json()) as { configured?: unknown; installations?: unknown };
    return { configured: body.configured === true, installations: Number(body.installations) || 0 };
  } catch {
    return { configured: false, installations: 0 };
  }
}

export async function githubRepositories(): Promise<IRepository[]> {
  const res = await fetch('/__mosetta__/github/repositories');
  const body = (await res.json().catch(() => null)) as { repositories?: IRepository[]; error?: { message?: string } } | null;
  if (!res.ok || !body?.repositories) throw new Error(body?.error?.message ?? `the platform answered ${res.status}`);
  return body.repositories;
}

export const NO_REPOSITORY = 'None of these';

/** the question that picks the repository, once some are connected */
export const repositoryQuestion = (repositories: readonly IRepository[]): IQuestion => ({
  id: 'repository',
  question: 'Which repository holds the site\'s code?',
  hint: 'The assistant reads it to carry the real components over.',
  options: [...repositories.slice(0, 8).map((r) => r.fullName), NO_REPOSITORY],
  multi: false,
  other: false,
});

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
