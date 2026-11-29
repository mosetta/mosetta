import { ModelCatalog } from '@mosetta/models';
import type { IModelKeys } from '@mosetta/models';
import type { IScoutFacts } from '@mosetta/web-scout';

// THE INTERVIEW before a site moves here: after the few questions every move starts with, a model
// asks the rest — two or three, each with answers to pick — from what the person said and what the
// scouting found. What it asks is what decides a good first version: where the code is, which
// pages, what must stay exactly as it is. It never asks what the scouting already knows.

const ASKED_MAX = 3;
const ANSWER_MAX = 600;
const OPTION_MAX = 80;

export interface IInterviewAnswer {
  readonly question: string;
  readonly answer: string;
}

export interface IInterviewInput {
  readonly answers: readonly IInterviewAnswer[];
  readonly facts: IScoutFacts | null;
  /** how many of the model's own questions were asked already */
  readonly asked: number;
  /** the language the person picked to talk in (English, Russian, or theirs in their words) */
  readonly language?: string | null;
  /** who they are: developer, product, designer, owner (just needs a site), or their own words */
  readonly role?: string | null;
}

export interface IQuestion {
  readonly question: string;
  /** a line under it, when the question needs one */
  readonly hint: string | null;
  readonly options: readonly string[];
  /** more than one option may be picked */
  readonly multi: boolean;
  /** an answer of one's own words is welcome too */
  readonly other: boolean;
  /** a way to answer by connecting something, instead of words — a GitHub repository */
  readonly connect: 'github' | null;
}

export type TNextQuestion = { readonly done: true } | { readonly done: false; readonly question: IQuestion };

export interface IInterviewModel {
  /** the platform's keys: the model is asked with its provider's */
  readonly keys: IModelKeys;
  readonly model: string;
}

const SYSTEM = `You run a short interview before an assistant moves a person's website to mosetta: a platform where a site is made of blocks that its owner edits in the browser. The assistant reads the old site, writes the blocks the site needs in React (custom ones when the kit has none like them — animations, unusual layouts), lays out the pages and shows a draft before anything is published. It can read the site's code from a GitHub repository the person connects.

Ask what decides a great first version, one question at a time, and only what the facts and the answers do not tell already:
- where the source is: is the code in a GitHub repository (ask to connect it — that gives the most faithful result), an export from the builder the site is made with (Tilda, Webflow, …);
- which pages matter most, and whether to carry the whole site or a part;
- what must stay exactly (the look, animations, texts) and what they want better;
- content that lives elsewhere: a blog, articles, a shop.

Rules:
- At most ${ASKED_MAX} questions in all. Stop sooner when you know enough.
- Offer only what the platform does: connecting a GitHub repository, or carrying the site over from its live pages. There is no upload of files, archives or exports — never offer one.
- Each question short and plain — one sentence, at most 90 characters; the why goes into "hint". 2 to 5 short answer options (a few words each).
- Write the question, the hint and the options in the language the person picked (given below); in the language of their answers when none is given.
- Talk to the person as who they are: a developer or a product person may be asked about code, frameworks and hosting; a designer — about the look and what must stay exact; somebody who just needs a site — in plain words only, never about code or technology.
- Ask about GitHub at most once, and never when the answers already say where the code is; when you do, set "connect": "github".
- When they keep their site and add a section beside it (a blog for their product, a help center), their site stays as it is: ask about that section — what it will hold, who writes it, in which languages — never about carrying their site over or what must stay unchanged.
- Reply with JSON only, nothing around it:
  {"done": false, "question": "…", "hint": "…" or null, "options": ["…"], "multi": false, "other": true, "connect": null}
  or {"done": true}`;

/** the facts, short — what the model needs of the scouting */
function factsBrief(facts: IScoutFacts | null): string {
  if (!facts) return 'No site was scouted: the person has none, or gave no address.';
  return JSON.stringify({
    url: facts.url,
    title: facts.title,
    description: facts.description,
    platform: facts.platform,
    host: facts.host,
    pages: facts.pages.length,
    sitemapPages: facts.sitemapPages,
    fonts: facts.fonts,
    colors: facts.colors.slice(0, 5),
    animations: facts.animations,
    canvases: facts.canvases,
    videos: facts.videos,
    outline: facts.outline.slice(0, 12),
    feeds: facts.feeds.length,
    wordpress: Boolean(facts.wordpressApi),
    github: facts.github,
  });
}

const ROLE_WORDS: Record<string, string> = {
  developer: 'a developer',
  product: 'a product or project manager',
  designer: 'a designer',
  owner: 'somebody who just needs a site — not technical',
};

/** who is asked, and in which language */
function personBrief(input: IInterviewInput): string {
  const lines = [
    input.language ? `Ask in: ${input.language}` : '',
    input.role ? `The person is: ${ROLE_WORDS[input.role] ?? input.role}` : '',
  ].filter(Boolean);
  return lines.length ? `${lines.join('\n')}\n\n` : '';
}

/** the first JSON object in a model's words */
export function jsonOf(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    // fallback: malformed JSON from LLM output is treated as absent
    return null;
  }
}

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** what the model said, as a question to show — or done, when it said so or said nothing usable */
export function questionOf(said: unknown): TNextQuestion {
  if (!said || typeof said !== 'object' || (said as { done?: unknown }).done === true) return { done: true };
  const raw = said as Record<string, unknown>;
  const question = clip(raw.question, 200);
  const options = Array.isArray(raw.options) ? raw.options.map((o) => clip(o, OPTION_MAX)).filter(Boolean).slice(0, 5) : [];
  if (!question || options.length < 2) return { done: true };
  return {
    done: false,
    question: {
      question,
      hint: clip(raw.hint, 240) || null,
      options,
      multi: raw.multi === true,
      other: raw.other !== false,
      connect: raw.connect === 'github' ? 'github' : null,
    },
  };
}

/** the model's next question, or done */
export async function nextQuestion(model: IInterviewModel, input: IInterviewInput, fetchImpl?: typeof fetch): Promise<TNextQuestion> {
  if (input.asked >= ASKED_MAX) return { done: true };
  const answers = input.answers.slice(0, 12).map((a) => ({ question: clip(a.question, 200), answer: clip(a.answer, ANSWER_MAX) }));
  const provider = ModelCatalog.providerOf(model.model);
  // the SDK starts up when a question is asked, not with the Worker
  const { generateText, ModelClientFactory } = await import('@mosetta/models/client');
  const { text } = await generateText({
    model: ModelClientFactory.create({ keys: model.keys, model: model.model, fetchImpl }),
    instructions: SYSTEM,
    messages: [{ role: 'user', content: `${personBrief(input)}What the scouting found:\n${factsBrief(input.facts)}\n\nThe answers so far (${input.asked} of your own questions asked):\n${JSON.stringify(answers)}` }],
    // a question is quick to think of; the thinking counts in the room too
    maxOutputTokens: 4_000,
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(30_000),
    ...(provider === 'anthropic'
      ? { providerOptions: { anthropic: { effort: 'low' } } }
      : provider === 'openai'
        ? { providerOptions: { openai: { store: false, reasoningEffort: 'low' } } }
        : { temperature: 0.3 }),
  });
  return questionOf(jsonOf(text));
}

// ---- a wish read before the interview: what it already says need not be asked ----

/** what a person's wish says of itself — each null where it does not say */
export interface IWishRead {
  /** the language it is written in, as its English name: "Russian", "English", "German" */
  readonly language: string | null;
  /** true — they have a site (to move, or to add to); false — they start a new one */
  readonly hasSite: boolean | null;
  /** the address of their site, when the wish gives one */
  readonly address: string | null;
  /** they keep their site and want a section beside it (a blog, a help center) */
  readonly section: boolean;
  /** what kind of site, a few words in the wish's language: "an online shop" */
  readonly kind: string | null;
}

const WISH_SYSTEM = `A person wrote what they want from mosetta (a platform that builds sites of blocks) before an interview about it. Read what their words already say, so the interview does not ask it again. Say only what the words make clear; anything unsure is null.

Reply with JSON only:
{"language": the language the words are written in, its English name ("Russian", "English") or null,
 "hasSite": true when they have a site already (to move here, or to add a section to), false when they start a new one, null when the words do not say,
 "address": their site's address when the words give one (a domain or a URL), else null,
 "section": true only when they keep their site and want a part beside it (a blog for their product, a help center), else false,
 "kind": what kind of site they want, a few words in their language ("интернет-магазин", "a portfolio"), or null}`;

/** what the model said of a wish, held to its shape */
export function wishReadOf(said: unknown): IWishRead {
  const raw = (said && typeof said === 'object' ? said : {}) as Record<string, unknown>;
  const address = clip(raw.address, 300);
  return {
    language: clip(raw.language, 40) || null,
    hasSite: raw.hasSite === true ? true : raw.hasSite === false ? false : null,
    address: address && /^(https?:\/\/)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(address) ? address : null,
    section: raw.section === true,
    kind: clip(raw.kind, 80) || null,
  };
}

/** what a wish already says, read by the interview's model */
export async function readWish(model: IInterviewModel, wish: string, fetchImpl?: typeof fetch): Promise<IWishRead> {
  const provider = ModelCatalog.providerOf(model.model);
  const { generateText, ModelClientFactory } = await import('@mosetta/models/client');
  const { text } = await generateText({
    model: ModelClientFactory.create({ keys: model.keys, model: model.model, fetchImpl }),
    instructions: WISH_SYSTEM,
    messages: [{ role: 'user', content: clip(wish, 2000) }],
    maxOutputTokens: 2_000,
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(20_000),
    ...(provider === 'anthropic'
      ? { providerOptions: { anthropic: { effort: 'low' } } }
      : provider === 'openai'
        ? { providerOptions: { openai: { store: false, reasoningEffort: 'low' } } }
        : { temperature: 0 }),
  });
  return wishReadOf(jsonOf(text));
}
