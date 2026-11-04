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

/** the questions every move starts with, given the answers so far — null: the model asks on */
export function fixedQuestion(answers: readonly IAnswer[]): IQuestion | null {
  const has = answers.find((a) => a.question === HAS_SITE.question);
  if (!has) return HAS_SITE;
  const moving = has.answer === HAS_SITE.options[0];
  const asked = (q: IQuestion): boolean => answers.some((a) => a.question === q.question);
  if (moving) {
    if (!asked(WHERE)) return WHERE;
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
