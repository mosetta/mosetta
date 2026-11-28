// Pure onboarding plan schema, validation, and formatting (zero AI SDK dependencies).

/** what a section of a page is, as its outline draws it */
export const SECTION_KINDS = [
  'header', 'hero', 'text', 'features', 'gallery', 'catalog', 'product', 'articles', 'article', 'pricing',
  'testimonials', 'faq', 'contact', 'form', 'map', 'cart', 'checkout', 'account', 'footer', 'other',
] as const;
export type TSectionKind = typeof SECTION_KINDS[number];

export interface IPlanSection {
  readonly kind: TSectionKind;
  readonly title: string;
  /** built now; false — a placeholder until later */
  readonly now: boolean;
}

export interface IPlanPage {
  readonly path: string;
  readonly title: string;
  readonly now: boolean;
  /** why it waits, in plain words — for a page built later */
  readonly why: string | null;
  readonly sections: readonly IPlanSection[];
}

export interface IOnboardingPlan {
  /** what the first version is, one sentence */
  readonly summary: string;
  readonly pages: readonly IPlanPage[];
}

/** pages built now — the home page and at most two more: what the first build's budget lays well */
export const NOW_PAGES_MAX = 3;
const PAGES_MAX = 9;
const SECTIONS_MAX = 8;

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '');

/** words cut to a length at the end of a sentence (or a word) — never mid-word */
function sentenceOf(value: unknown, max: number): string {
  const words = clip(value, 2000);
  if (words.length <= max) return words;
  const cut = words.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > max / 3 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}…`;
}

const KINDS = new Set<string>(SECTION_KINDS);

function parsePlanSections(rawSections: unknown): IPlanSection[] {
  if (!Array.isArray(rawSections)) return [];
  return rawSections.slice(0, SECTIONS_MAX).map((s): IPlanSection => {
    const section = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
    const kind = typeof section.kind === 'string' && KINDS.has(section.kind) ? section.kind as TSectionKind : 'other';
    return { kind, title: clip(section.title, 60) || kind, now: section.now !== false };
  });
}

function parsePlanPage(entry: unknown, seen: Set<string>, nowCount: number): { readonly page: IPlanPage; readonly nextNowCount: number } | null {
  const p = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
  const path = clip(p.path, 80);
  const title = clip(p.title, 60);
  if (!/^\/[\w\-/{}.~]*$/.test(path) || !title || seen.has(path)) return null;
  seen.add(path);
  const sections = parsePlanSections(p.sections);
  const wantsNow = path === '/' || p.now === true;
  const isNow = wantsNow && (path === '/' || nowCount < NOW_PAGES_MAX - 1);
  const nextNowCount = isNow && path !== '/' ? nowCount + 1 : nowCount;
  return {
    nextNowCount,
    page: {
      path,
      title,
      now: isNow,
      why: isNow ? null : clip(p.why, 120) || null,
      sections: sections.length ? (isNow ? sections : sections.map((s) => ({ ...s, now: false }))) : [{ kind: 'other', title, now: isNow }],
    },
  };
}

/** What the model said, as a plan within the rules — home first and now, at most NOW_PAGES_MAX now; null — nothing usable. */
export function planOf(said: unknown): IOnboardingPlan | null {
  if (!said || typeof said !== 'object') return null;
  const raw = said as { summary?: unknown; pages?: unknown };
  if (!Array.isArray(raw.pages)) return null;
  const seen = new Set<string>();
  let now = 0;
  const pages: IPlanPage[] = [];
  for (const entry of raw.pages.slice(0, PAGES_MAX)) {
    const parsed = parsePlanPage(entry, seen, now);
    if (!parsed) continue;
    now = parsed.nextNowCount;
    pages.push(parsed.page);
  }
  if (!pages.length) return null;
  const home = pages.find((p) => p.path === '/') ?? { path: '/', title: 'Home', now: true, why: null, sections: [{ kind: 'hero' as const, title: 'Home', now: true }] };
  return { summary: sentenceOf(raw.summary, 240), pages: [home, ...pages.filter((p) => p !== home)] };
}

/** the plan, short — what the build is told and the site's notes keep */
export function planLines(plan: IOnboardingPlan): string {
  const sectionsOf = (page: IPlanPage): string => page.sections.map((s) => `${s.title}${s.now ? '' : ' (later)'}`).join(', ');
  const now = plan.pages.filter((p) => p.now).map((p) => `- ${p.path} — ${p.title}: ${sectionsOf(p)}`);
  const later = plan.pages.filter((p) => !p.now).map((p) => `- ${p.path} — ${p.title}${p.why ? ` (${p.why})` : ''}`);
  return [`Build now:\n${now.join('\n')}`, later.length ? `Later:\n${later.join('\n')}` : ''].filter(Boolean).join('\n');
}
