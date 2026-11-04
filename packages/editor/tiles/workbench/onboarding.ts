// MOVING A SITE IN, as the workbench sees it: a site the cabinet just made to move another one in
// opens with `?onboarding` in its address. The workbench takes the task waiting for it — once; the
// platform's Worker keeps it in the site's own content for the person who started it — and sets
// the assistant to it. A line of steps over the conversation follows the assistant's work: reading
// the old site, building the home page, checking the look, then the person's turn. The line stays
// for this tab of this site until the person puts it away; the task itself is sent only once.
import type { TChatItem } from './assistantChat';

export const ONBOARDING_PATH = '/__mosetta__/onboarding';
export const ONBOARDING_PARAM = 'onboarding';

export interface IOnboardingTask {
  /** the assistant's first message, made of the person's answers in the cabinet */
  readonly task: string;
  /** the site being moved in, if there is one */
  readonly from: string | null;
  /** the model the platform builds it with */
  readonly model: string | null;
}

/** the task waiting for this person on this site, taken; null — nothing waits (or it was taken) */
export async function takeOnboarding(fetchImpl: typeof fetch = fetch): Promise<IOnboardingTask | null> {
  try {
    const res = await fetchImpl(ONBOARDING_PATH, { method: 'POST', headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const body = (await res.json()) as { task?: unknown; from?: unknown; model?: unknown };
    return typeof body.task === 'string' && body.task
      ? { task: body.task, from: typeof body.from === 'string' ? body.from : null, model: typeof body.model === 'string' ? body.model : null }
      : null;
  } catch {
    return null;
  }
}

/** the steps line, kept for this tab of this site: where the site comes from */
const storageKey = (): string => `mosetta-onboarding:${window.location.host}`;

export function readOnboarding(): { from: string | null; model: string | null } | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey());
    if (!raw) return null;
    const held = JSON.parse(raw) as { from?: unknown; model?: unknown };
    return { from: typeof held.from === 'string' ? held.from : null, model: typeof held.model === 'string' ? held.model : null };
  } catch {
    return null;
  }
}

export function writeOnboarding(value: { from: string | null; model: string | null } | null): void {
  try {
    if (value) window.sessionStorage.setItem(storageKey(), JSON.stringify(value));
    else window.sessionStorage.removeItem(storageKey());
  } catch { /* storage denied: the line lasts as long as the page */ }
}

/** the address without `?onboarding` — a reload asks for nothing again */
export function withoutOnboardingParam(href: string): string {
  const url = new URL(href);
  url.searchParams.delete(ONBOARDING_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

export type TStepState = 'done' | 'active' | 'waiting' | 'stopped';

export interface IOnboardingStep {
  readonly id: 'read' | 'blocks' | 'pages' | 'compare' | 'yours';
  readonly label: string;
  readonly state: TStepState;
}

// what the assistant does at each step of moving a site in, by the tools it calls
// (reading the code or a package to learn how is still reading)
const WRITING = new Set(['edit_code', 'check_code', 'build_draft', 'release_code']);
const BUILDING = new Set(['create_page', 'create_draft', 'edit_draft', 'save_draft', 'create_prefab', 'upload_media_from_url', 'media_upload_url']);

const ORDER: readonly IOnboardingStep['id'][] = ['read', 'blocks', 'pages', 'compare', 'yours'];

/**
 * Where the assistant is in moving the site in, from what the conversation shows — the furthest
 * step it has reached, read from its tools in order: a look at a page before anything was built is
 * reading the old site, after it is comparing.
 */
export function onboardingSteps(items: readonly TChatItem[], working: boolean, from: string | null): IOnboardingStep[] {
  const labels: Record<IOnboardingStep['id'], string> = {
    read: 'Reading your site',
    blocks: 'Writing its blocks',
    pages: 'Building the pages',
    compare: from ? 'Comparing with your site' : 'Checking the look',
    yours: 'Your turn',
  };
  const shown = ORDER.filter((id) => from || id !== 'read');
  let reached = shown.indexOf(from ? 'read' : 'blocks');
  let built = false;
  for (const item of items) {
    if (item.kind !== 'tool') continue;
    const id: IOnboardingStep['id'] | null = WRITING.has(item.name) ? 'blocks'
      : BUILDING.has(item.name) ? 'pages'
        : item.name === 'look_at_page' && built ? 'compare'
          : null;
    if (id === 'blocks' || id === 'pages') built = true;
    if (id) reached = Math.max(reached, shown.indexOf(id));
  }
  // the turn ended in an error: it stopped where it was, it did not finish
  const stopped = !working && items[items.length - 1]?.kind === 'error';
  if (!working && items.length && !stopped) reached = shown.indexOf('yours');
  return shown.map((id, i) => ({ id, label: labels[id], state: i < reached ? 'done' : i === reached ? (stopped ? 'stopped' : 'active') : 'waiting' }));
}
