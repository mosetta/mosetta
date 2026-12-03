import { resourceIdOf } from '@mosetta/tenancy';
import type { IPerson, IProjectResource, TResourceLink } from '@mosetta/tenancy';
import { planLines, planOf } from './onboardingPlanSchema';
import type { IOnboardingPlan } from './onboardingPlanSchema';
import { NOTES_MAX } from '../notes/notes';

// MOVING A SITE IN, the words of it: the cabinet's interview (its page `/start`) ends with a new
// site, and what the person told it — the address of the site they are leaving, their answers,
// their own words, what scouting the site found — becomes the new site's first notes, what it links
// from outside, and the TASK its workbench's assistant is set to: left in the site's own content for
// the person who started it, handed over once by the site's memory (the editor's own code). The
// task is made of their words here, never of an address — a link can set no site's assistant to work.

const FROM_MAX = 2048;
const ABOUT_MAX = 2000;
const ANSWERS_MAX = 16;
const ANSWER_MAX = 600;
const FACTS_MAX = 24 * 1024;

export interface IOnboardingAnswer {
  readonly question: string;
  readonly answer: string;
}

export interface IOnboarding {
  /** the site being moved from — an http(s) address */
  readonly from: string | null;
  /** what the site is about, in the person's words */
  readonly about: string | null;
  /** the interview, question by question */
  readonly answers: readonly IOnboardingAnswer[];
  /** what scouting the site found, as the cabinet received it */
  readonly facts: Record<string, unknown> | null;
  /** the language the person talks in (English, Russian, or theirs in their words) — the assistant answers in it */
  readonly language?: string | null;
  /** who they are: developer, product, designer, owner (just needs a site), or their own words */
  readonly role?: string | null;
  /** what should come over: whole, home, some, look, section (a section beside the site) — or null, when they said it in their words */
  readonly scope?: string | null;
  /** the site's code, connected through the platform's GitHub app (the cabinet checked it is the person's) */
  readonly repository?: { readonly fullName: string; readonly installationId: number } | null;
  /** the plan the person agreed to: what is built now, what waits for later */
  readonly plan?: IOnboardingPlan | null;
  /** who started it (their login), the only one who takes it */
  readonly by: string;
  readonly at: string;
}

/** what should come over — `section`: the person's site stays where it is, a section of it (a blog) is made here */
const SCOPES = new Set(['whole', 'home', 'some', 'look', 'section']);

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function parseOnboardingFrom(from: unknown): { readonly ok: true; readonly address: string | null } | { readonly ok: false; readonly error: string } {
  if (typeof from !== 'string' || !from.trim()) return { ok: true, address: null };
  const typed = from.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  } catch {
    // fallback: invalid URL syntax is returned as a validation message
    return { ok: false, error: 'onboarding.from: not a web address' };
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.toString().length > FROM_MAX) {
    return { ok: false, error: 'onboarding.from: not a web address' };
  }
  return { ok: true, address: url.toString() };
}

function parseOnboardingRepository(repository: unknown): { readonly fullName: string; readonly installationId: number } | null {
  const repo = repository as { fullName?: unknown; installationId?: unknown } | null | undefined;
  if (!repo || typeof repo.fullName !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo.fullName) || !Number.isInteger(repo.installationId)) {
    return null;
  }
  return { fullName: repo.fullName, installationId: Number(repo.installationId) };
}

function parseOnboardingAnswers(answers: unknown): IOnboardingAnswer[] {
  if (!Array.isArray(answers)) return [];
  return answers
    .slice(0, ANSWERS_MAX)
    .map((a: { question?: unknown; answer?: unknown }) => ({ question: clip(a?.question, 200), answer: clip(a?.answer, ANSWER_MAX) }))
    .filter((a) => Boolean(a.question && a.answer));
}

function parseOnboardingFacts(facts: unknown): Record<string, unknown> | null {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return null;
  return JSON.stringify(facts).length <= FACTS_MAX ? facts as Record<string, unknown> : null;
}

function parseOnboardingExtras(raw: { language?: unknown; role?: unknown; scope?: unknown; repository?: unknown; plan?: unknown }): Partial<IOnboarding> {
  const code = parseOnboardingRepository(raw.repository);
  const lang = clip(raw.language, 40);
  const roleText = clip(raw.role, 80);
  const agreed = raw.plan ? planOf(raw.plan) : null;
  return {
    ...(lang ? { language: lang } : {}),
    ...(roleText ? { role: roleText } : {}),
    ...(typeof raw.scope === 'string' && SCOPES.has(raw.scope) ? { scope: raw.scope } : {}),
    ...(code ? { repository: code } : {}),
    ...(agreed ? { plan: agreed } : {}),
  };
}

/** The person's word as the cabinet received it, or why it is no onboarding. */
export function onboardingOf(input: unknown, by: string, now: Date = new Date()): IOnboarding | string {
  if (!input || typeof input !== 'object') return 'onboarding: an object with "from" and/or "about"';
  const raw = input as {
    from?: unknown; about?: unknown; answers?: unknown; facts?: unknown; repository?: unknown; language?: unknown; role?: unknown; scope?: unknown; plan?: unknown;
  };
  const parsedFrom = parseOnboardingFrom(raw.from);
  if (!parsedFrom.ok) return parsedFrom.error;
  const words = clip(raw.about, ABOUT_MAX) || null;
  const said = parseOnboardingAnswers(raw.answers);
  if (!parsedFrom.address && !words && !said.length) return 'onboarding: the site\'s address, the answers, or a few words about it';
  return {
    from: parsedFrom.address,
    about: words,
    answers: said,
    facts: parseOnboardingFacts(raw.facts),
    ...parseOnboardingExtras(raw),
    by,
    at: now.toISOString(),
  };
}

/** what scouting found — the parts that steer the work, a line each */
function factsList(facts: Record<string, unknown> | null): string[] {
  if (!facts) return [];
  const pick = (key: string): unknown => facts[key];
  const list = (key: string, n: number): string => (Array.isArray(pick(key)) ? (pick(key) as unknown[]).slice(0, n).join(', ') : '');
  const motion = [Number(pick('animations')) || 0, Number(pick('canvases')) || 0, Number(pick('videos')) || 0];
  const builtWith = [pick('platform'), pick('host') ? `on ${String(pick('host'))}` : ''].filter(Boolean).join(' ');
  const articles = [list('feeds', 2), pick('wordpressApi') ? `WordPress API ${String(pick('wordpressApi'))}` : ''].filter(Boolean).join('; ');
  return [
    builtWith ? `- built with: ${builtWith}` : '',
    list('fonts', 4) ? `- typefaces: ${list('fonts', 4)}` : '',
    list('colors', 6) ? `- colours, most used first: ${list('colors', 6)}` : '',
    motion.some(Boolean) ? `- motion: ${motion[0]} CSS animations, ${motion[1]} canvas, ${motion[2]} videos` : '',
    list('pages', 20) ? `- its pages: ${list('pages', 20)}` : '',
    list('outline', 24) ? `- the first page, in order: ${list('outline', 24)}` : '',
    list('github', 3) ? `- code linked from it: ${list('github', 3)}` : '',
    articles ? `- articles: ${articles}` : '',
  ].filter(Boolean);
}

/** what scouting found, as the task tells it */
function factsLines(facts: Record<string, unknown> | null): string {
  const lines = factsList(facts);
  return lines.length ? `\n\nWhat a quick look at it found:\n${lines.join('\n')}` : '';
}

/** a page draft shows the site's prefabs as they are live: on a site nobody sees yet, the new frame
 * goes live as soon as it is ready, so the drafts of the pages show it — the pages stay drafts */
const FRAME_LIVE = 'This site is new and nobody sees it yet: once its frame is ready (the prefabs every page is framed with — the theme, the page preset), publish them, so my page drafts show the new look. Publish nothing else: the pages stay drafts for me.';

/** the notes the project keeps — what the build decided goes there for later conversations */
const NOTES_LINE = 'Before you finish, add to the project\'s notes (edit_notes) what you decided about its look and its blocks, in a few lines — the next conversations start with them.';

/** the plan agreed in the cabinet, as the build is told it: build the now, stand placeholders in for the later */
function planTask(plan: IOnboardingPlan | null | undefined): string {
  if (!plan) return '';
  return `\n\nWe agreed on a plan — build exactly its "now" part, nothing more:\n${planLines(plan)}

For what waits ("later"), put the block @mosetta/ui-kit-react/planned in its place, so the site is whole and its gaps are in sight:
- a later page: a page at its path holding one planned block (size "page", title — the page's title, note — why it waits), its meta noindex; it stays out of the menu;
- a later section of a page built now: a planned block (size "section", title — the section's title) where the section goes.
Read its settings with describe_block first.`;
}

/** how to talk to the person, by who they are */
const ROLE_LINES: Record<string, string> = {
  developer: 'I am a developer: speak of the code and the blocks freely.',
  product: 'I am a product or project manager: speak of what the site does and what changed; technical words only where they are needed.',
  designer: 'I am a designer: the look matters most to me — be exact about it; keep the talk of code short.',
  owner: 'I am not technical and just need a site: plain words only, no talk of code — tell me what I will see.',
};

/** the assistant's first task on the new site, made of the person's words */
export function onboardingTask(o: IOnboarding): string {
  const answers = o.answers.length ? `\n\nWhat I answered:\n${o.answers.map((a) => `- ${a.question} ${a.answer}`).join('\n')}` : '';
  const about = o.about ? `\n\nIn my own words: ${o.about}` : '';
  const who = o.role ? `\n${ROLE_LINES[o.role] ?? `About me: ${o.role}.`}` : '';
  const language = `${o.language
    ? `Answer me in ${o.language}.${o.from ? ' The pages\' texts stay in the language my site has them in.' : ` Write the site's texts in ${o.language} unless I said otherwise.`}`
    : 'Answer me in the language of my own words and answers above, or in English if they are in English or there are none.'}${who}`;
  if (!o.from) {
    return `I am starting my site on mosetta, and this new site is where it goes. Make a first version I will want to keep: distinctive, not a template.${answers}${about}${planTask(o.plan)}

First let me choose with my eyes, quickly: make 2 or 3 drafts of the home page from the kit's blocks, each a different direction — colours, typefaces, how the first screen is laid out — with my words in them, and show them side by side (show_options). Then stop and wait for my pick; no code yet.

Once I have picked, work in this order:
1. Set the look I picked in this site's theme: its colours and typefaces.
2. Write the blocks it needs to stand out (the code tools): a hero worth remembering and whatever my kind of site calls for, each with settings for its words. Check them, then release them.
3. Build the home page from those blocks and the kit's, on the draft I picked; discard the other options' drafts.
4. Look at your draft with look_at_page and fix what looks wrong.
5. Tell me what you built, give me the preview link and ask what to change.
${FRAME_LIVE}
${NOTES_LINE}
${language}`;
  }
  if (o.scope === 'section') {
    return `My site stays where it is. This new site is a SECTION of it I do not have yet — what it is, my words and answers say (a blog, a help center): it will be served under my own domain (mysite.com/blog), so it must look like part of my site.

My site: ${o.from}${answers}${about}${factsLines(o.facts)}${planTask(o.plan)}

Work in this order:
${o.repository ? `0. My site's code is in the repository ${o.repository.fullName}: read its header, footer, typefaces and colours (read_repository, read_repository_file) — the section takes them.\n` : ''}1. Look at my site (look_at_page ${o.from}, read_web_page): its header, footer, colours, typefaces, the way its pages are laid out. Do not carry its pages over — they stay where they are.
2. This site's theme and page preset take my site's look: a header and a footer like my site's, linking back to its pages.
3. Build the section's pages from the kit's blocks (and the site's own where the look needs one), with real starting content from what I said — not lorem ipsum.
4. Look at your draft with look_at_page beside my site and fix what does not match.
5. Last, tell me what you built, give me the preview link, and tell me how to put it under my domain: the rewrite rules for where my site runs (Next.js/Vercel \`rewrites\`, Cloudflare, Nginx) to this site's address, in a few lines my developer can paste.
${FRAME_LIVE}
${NOTES_LINE}
${language}`;
  }
  return `I am moving my site to mosetta, and this new site is where it goes. Make the first version of it here — one I will want to keep: it must look like my site, not like a template made of the same words.

My site: ${o.from}${answers}${about}${factsLines(o.facts)}${planTask(o.plan)}

Work in this order, and do not skip steps to finish sooner:
${o.repository ? `0. My site's code is in the repository ${o.repository.fullName}: read it first (read_repository, read_repository_file) — its components, styles and effects are what to carry into this site's blocks, rather than imitating them from pictures.\n` : ''}1. Look at it closely: look_at_page ${o.from} (the first screen and further down) for how it looks and what moves, read_web_page for its words and pictures. Look at my site's own pages only — not at the sites it links to (demos, shops, other projects): those stay links.
2. Match its look: this site's theme takes my site's colours and typefaces (the page preset frames every page).
3. Write the blocks that make my site recognisable — the kit has headings, texts, pictures, cards and columns; anything more (an animated background, a hero with an effect, a terminal-style window, an unusual gallery or layout) becomes this site's own block, written with the code tools, its words as settings. Check them, then release them.
4. Build the home page from those blocks and the kit's, with my texts in their order and my pictures copied in (upload_media_from_url).
5. Compare: look_at_page your draft and my site, fix what differs — at most two rounds.
6. ${o.scope === 'whole' || (!o.scope && o.answers.some((a) => /whole site/i.test(a.answer))) ? 'Then carry over my other pages the same way.' : 'Then name my other pages you saw and ask which to carry over next.'}
Last, tell me what you built and give me the preview link.
${FRAME_LIVE}
${NOTES_LINE}
${language}`;
}

/**
 * What moving a site in links to the new project for good: the repository its code is in — the
 * assistant reads it on every later turn, not only while moving in — and the address of the site
 * it moved away from.
 */
export function onboardingResources(o: IOnboarding, by: IPerson, now: Date = new Date()): IProjectResource[] {
  const links: { link: TResourceLink; title: string }[] = [];
  if (o.repository) links.push({ link: { kind: 'github', fullName: o.repository.fullName, installationId: o.repository.installationId }, title: o.repository.fullName });
  if (o.from) links.push({ link: { kind: 'web', url: o.from }, title: new URL(o.from).host });
  return links.map(({ link, title }) => ({ id: resourceIdOf(link), link, title, addedBy: { id: by.id, via: by.via, login: by.login }, addedAt: now.toISOString() }));
}

/** who the person is, in the notes' words */
const ROLE_NOTES: Record<string, string> = {
  developer: 'a developer — code and blocks may be spoken of freely',
  product: 'a product or project manager — what the site does matters; technical words only where needed',
  designer: 'a designer — the look matters most',
  owner: 'not technical, just needs a site — plain words, no talk of code',
};

/**
 * The project's first notes, from moving it in: who works on it, what they asked for, what the
 * original is — the assistant adds what it decides. Clipped to what notes may hold.
 */
export function onboardingNotes(o: IOnboarding): string {
  const origin = o.from
    ? `Moved in from ${o.from}${o.repository ? ` (its code: the repository ${o.repository.fullName})` : ''}, started ${o.at.slice(0, 10)}.`
    : `A new site, started on mosetta ${o.at.slice(0, 10)}.`;
  const person = [
    o.role ? `- ${o.by} is ${ROLE_NOTES[o.role] ?? o.role}` : `- started by ${o.by}`,
    o.language ? `- talks in ${o.language}` : '',
  ].filter(Boolean);
  const asked = [
    ...o.answers.map((a) => `- ${a.question} ${a.answer}`),
    o.about ? `- In their words: ${o.about}` : '',
  ].filter(Boolean);
  const original = factsList(o.facts);
  const parts = [
    '# About this project',
    origin,
    `## Who works on it\n${person.join('\n')}`,
    asked.length ? `## What they asked for\n${asked.join('\n')}` : '',
    original.length ? `## The original site\n${original.join('\n')}` : '',
    o.plan ? `## The plan\n${o.plan.summary ? `${o.plan.summary}\n` : ''}${planLines(o.plan)}` : '',
    '## Decisions',
  ].filter(Boolean);
  return parts.join('\n\n').slice(0, NOTES_MAX);
}

/** the task as it waits in the new site's content for its workbench (the editor's memory hands it over — its `takeTask`) */
export interface IWaitingTask {
  /** who started it (their id), the only one it is handed to */
  readonly by: string;
  /** the assistant's first message */
  readonly task: string;
  /** the site being moved in, if there is one */
  readonly from: string | null;
  readonly at: string;
}

export const waitingTaskOf = (o: IOnboarding, person: { readonly id: string }): IWaitingTask => ({ by: person.id, task: onboardingTask(o), from: o.from, at: o.at });
