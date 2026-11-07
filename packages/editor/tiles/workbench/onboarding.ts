// MOVING A SITE IN, as the workbench sees it: a site the cabinet just made to move another one in
// opens with `?onboarding` in its address. The workbench takes the task waiting for it — once; the
// platform's Worker keeps it in the site's own content for the person who started it — and sets
// the assistant to it. A line of steps over the conversation follows the assistant's work: reading
// the old site, building the home page, checking the look, then the person's turn. The line stays
// for this tab of this site until the person puts it away; the task itself is sent only once.
import type { TChatItem } from './assistantChat';

export const ONBOARDING_PARAM = 'onboarding';

export interface IOnboardingTask {
  /** the assistant's first message, made of the person's answers in the cabinet */
  readonly task: string;
  /** the site being moved in, if there is one */
  readonly from: string | null;
  /** the model the platform builds it with */
  readonly model: string | null;
}

/** the task waiting for this person on this site, taken where the host keeps it; null — nothing waits (or it was taken) */
export async function takeOnboarding(path: string, fetchImpl: typeof fetch = fetch): Promise<IOnboardingTask | null> {
  try {
    const res = await fetchImpl(path, { method: 'POST', headers: { accept: 'application/json' } });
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
  readonly id: 'read' | 'choose' | 'blocks' | 'pages' | 'compare' | 'yours';
  readonly label: string;
  readonly state: TStepState;
}

// what the assistant does at each step of moving a site in, by the tools it calls
// (reading the code or a package to learn how is still reading)
const WRITING = new Set(['edit_code', 'check_code', 'build_draft', 'release_code']);
const BUILDING = new Set(['create_page', 'create_draft', 'edit_draft', 'save_draft', 'create_prefab', 'upload_media_from_url', 'media_upload_url']);

const ORDER: readonly IOnboardingStep['id'][] = ['read', 'choose', 'blocks', 'pages', 'compare', 'yours'];

/** options shown that the person has not picked from yet — the next turn is theirs, a pick */
export function waitingForPick(items: readonly TChatItem[]): boolean {
  let waiting = false;
  for (const item of items) {
    if (item.kind === 'tool' && item.name === 'show_options' && item.status === 'ok') waiting = true;
    else if (item.kind === 'user') waiting = false;
  }
  return waiting;
}

/**
 * Where the assistant is in moving the site in, from what the conversation shows — the furthest
 * step it has reached, read from its tools in order: a look at a page before anything was built is
 * reading the old site, after it is comparing. A new site (none moved in) starts with options to
 * pick a direction from; while they wait for a pick, picking is the step.
 */
export function onboardingSteps(items: readonly TChatItem[], working: boolean, from: string | null): IOnboardingStep[] {
  const labels: Record<IOnboardingStep['id'], string> = {
    read: 'Reading your site',
    choose: 'Picking a direction',
    blocks: 'Writing its blocks',
    pages: 'Building the pages',
    compare: from ? 'Comparing with your site' : 'Checking the look',
    yours: 'Your turn',
  };
  const shown = ORDER.filter((id) => (from ? id !== 'choose' : id !== 'read'));
  let reached = shown.indexOf(from ? 'read' : 'choose');
  let built = false;
  // a new site's options are drafts too: what was made for them is picking a direction, not building
  const lastOptions = from ? -1 : items.findLastIndex((item) => item.kind === 'tool' && item.name === 'show_options');
  for (const [at, item] of items.entries()) {
    if (item.kind !== 'tool') continue;
    const id: IOnboardingStep['id'] | null = at <= lastOptions ? 'choose'
      : WRITING.has(item.name) ? 'blocks'
        : BUILDING.has(item.name) ? 'pages'
          : item.name === 'look_at_page' && built ? 'compare'
            : null;
    if (id === 'blocks' || id === 'pages') built = true;
    if (id) reached = Math.max(reached, shown.indexOf(id));
  }
  // the turn ended in an error: it stopped where it was, it did not finish
  const stopped = !working && items[items.length - 1]?.kind === 'error';
  // options waiting for the person's pick: picking is where it stands, not the end
  const picking = !working && !from && waitingForPick(items);
  if (!working && items.length && !stopped && !picking) reached = shown.indexOf('yours');
  if (picking) reached = shown.indexOf('choose');
  return shown.map((id, i) => ({ id, label: labels[id], state: i < reached ? 'done' : i === reached ? (stopped ? 'stopped' : 'active') : 'waiting' }));
}
