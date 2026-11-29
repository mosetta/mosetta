import { ModelCatalog } from '@mosetta/models';
import type { IScoutFacts } from '@mosetta/web-scout';
import { jsonOf } from './interview';
import type { IInterviewAnswer, IInterviewModel } from './interview';
import { NOW_PAGES_MAX, SECTION_KINDS, planLines, planOf } from './onboardingPlanSchema';
import type { IOnboardingPlan, IPlanPage, IPlanSection, TSectionKind } from './onboardingPlanSchema';

export { NOW_PAGES_MAX, SECTION_KINDS, planLines, planOf };
export type { IOnboardingPlan, IPlanPage, IPlanSection, TSectionKind };

export interface IPlanInput {
  readonly answers: readonly IInterviewAnswer[];
  readonly facts: IScoutFacts | null;
  /** the person's own words, typed or said */
  readonly about?: string | null;
  readonly language?: string | null;
  readonly role?: string | null;
  /** the site moving in, if there is one */
  readonly from?: string | null;
  /** what should come over — `section`: the site stays, only a section beside it is planned */
  readonly scope?: string | null;
  /** what the person asked to change in the last plan */
  readonly correction?: string | null;
  /** the plan they asked to change */
  readonly previous?: IOnboardingPlan | null;
}

const SECTIONS_MAX = 8;

const SYSTEM = `You draw up the plan of a person's first version of their site on mosetta, before it is built. mosetta builds sites of blocks: the person edits them in the browser, an assistant builds the first version on a limited budget.

What the platform builds now:
- pages of words and pictures, landing sections, galleries, video;
- a blog: an article list, articles, categories;
- a catalog shown as content: products or services as cards with pictures, prices and descriptions, a page for each — the person edits them like texts;
- links out for what lives elsewhere: a booking widget's link, a payment link (Stripe Payment Links), a shop on another platform;
- the site's own blocks with a distinctive look (animations, unusual layouts).
What it cannot build yet — always later:
- a shopping cart, checkout and payment on the site, orders and their processing;
- customer accounts and sign-in, personal areas;
- stock, inventory, search over a database, anything stored per visitor;
- booking with availability, forms that store submissions.

Rules:
- NOW: the home page and at most ${NOW_PAGES_MAX - 1} more pages — the ones that matter most for what the person wants. Everything else they will want is LATER: list it as pages too, so they see the whole site.
- A page built now may have a section that waits (now: false) — a reviews block before there are reviews, a cart button before a cart.
- Moving an existing site: the home page and its key pages now, its other pages later (they carry over in the workbench).
- Give each later page a "why" in plain words, one short line: "needs payments — the platform does not take them yet", "comes after the first version".
- Titles and "why" in the person's language (given below), short; paths like /catalog, /product, /cart.
- Every page — the later ones too — gets its sections, 2 to ${SECTIONS_MAX}, in order from the top, so the person sees what each will hold; kinds only from: ${SECTION_KINDS.join(', ')}.
- "summary": one short sentence, at most 160 characters — what the first version is.
- When the person asked to change the previous plan, change it as they asked, within the rules.
- Reply with JSON only:
  {"summary": "…", "pages": [{"path": "/", "title": "…", "now": true, "why": null, "sections": [{"kind": "hero", "title": "…", "now": true}]}]}`;

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '');

/** the plan for this person's first version, drawn up by the interview's model */
export async function onboardingPlan(model: IInterviewModel, input: IPlanInput, fetchImpl?: typeof fetch): Promise<IOnboardingPlan | null> {
  const answers = input.answers.slice(0, 16).map((a) => ({ question: clip(a.question, 200), answer: clip(a.answer, 600) }));
  const facts = input.facts ? { url: input.facts.url, title: input.facts.title, description: input.facts.description, platform: input.facts.platform, pages: input.facts.pages.slice(0, 20), outline: input.facts.outline.slice(0, 12) } : null;
  const brief = [
    input.language ? `Write in: ${input.language}` : '',
    input.role ? `The person is: ${input.role}` : '',
    input.from && input.scope === 'section'
      ? `They keep their site where it is (${input.from}) and add a section beside it, served under their domain: plan ONLY that section's pages — its home is the section's front page (a blog's list of articles), never a copy of their site.`
      : input.from ? `They are moving their site: ${input.from}` : 'They are starting a new site.',
    `Their answers: ${JSON.stringify(answers)}`,
    input.about ? `In their own words: ${clip(input.about, 2000)}` : '',
    facts ? `What scouting their site found: ${JSON.stringify(facts)}` : '',
    input.previous && input.correction ? `The previous plan: ${JSON.stringify(input.previous)}\nThey asked to change it: ${clip(input.correction, 1000)}` : '',
  ].filter(Boolean).join('\n\n');
  const provider = ModelCatalog.providerOf(model.model);
  const { generateText, ModelClientFactory } = await import('@mosetta/models/client');
  const { text } = await generateText({
    model: ModelClientFactory.create({ keys: model.keys, model: model.model, fetchImpl }),
    instructions: SYSTEM,
    messages: [{ role: 'user', content: brief }],
    maxOutputTokens: 6_000,
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(45_000),
    ...(provider === 'anthropic'
      ? { providerOptions: { anthropic: { effort: 'low' } } }
      : provider === 'openai'
        ? { providerOptions: { openai: { store: false, reasoningEffort: 'low' } } }
        : { temperature: 0.3 }),
  });
  return planOf(jsonOf(text));
}
