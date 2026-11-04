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
}

/** the task waiting for this person on this site, taken; null — nothing waits (or it was taken) */
export async function takeOnboarding(fetchImpl: typeof fetch = fetch): Promise<IOnboardingTask | null> {
  try {
    const res = await fetchImpl(ONBOARDING_PATH, { method: 'POST', headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const body = (await res.json()) as { task?: unknown; from?: unknown };
    return typeof body.task === 'string' && body.task ? { task: body.task, from: typeof body.from === 'string' ? body.from : null } : null;
  } catch {
    return null;
  }
}

/** the steps line, kept for this tab of this site: where the site comes from */
const storageKey = (): string => `mosetta-onboarding:${window.location.host}`;

export function readOnboarding(): { from: string | null } | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey());
    if (!raw) return null;
    const held = JSON.parse(raw) as { from?: unknown };
    return { from: typeof held.from === 'string' ? held.from : null };
  } catch {
    return null;
  }
}

export function writeOnboarding(value: { from: string | null } | null): void {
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

export type TStepState = 'done' | 'active' | 'waiting';

export interface IOnboardingStep {
  readonly id: 'read' | 'build' | 'look' | 'yours';
  readonly label: string;
  readonly state: TStepState;
}

// what the assistant does while it builds: pages, drafts, prefabs, pictures copied in
const BUILDING = new Set(['create_page', 'create_draft', 'edit_draft', 'save_draft', 'create_prefab', 'upload_media_from_url', 'media_upload_url']);

const STEPS: readonly Omit<IOnboardingStep, 'state'>[] = [
  { id: 'read', label: 'Reading your site' },
  { id: 'build', label: 'Building the home page' },
  { id: 'look', label: 'Checking the look' },
  { id: 'yours', label: 'Your turn' },
];

/** where the assistant is in moving the site in, from what the conversation shows */
export function onboardingSteps(items: readonly TChatItem[], working: boolean, from: string | null): IOnboardingStep[] {
  const tools = items.filter((item): item is Extract<TChatItem, { kind: 'tool' }> => item.kind === 'tool');
  const started = (names: (name: string) => boolean): boolean => tools.some((tool) => names(tool.name));
  const steps = from ? STEPS : STEPS.filter((step) => step.id !== 'read');
  let at: IOnboardingStep['id'];
  if (!working && items.length) at = 'yours';
  else if (started((name) => name === 'look_at_page')) at = 'look';
  else if (started((name) => BUILDING.has(name)) || !from) at = 'build';
  else at = 'read';
  const index = steps.findIndex((step) => step.id === at);
  return steps.map((step, i) => ({ ...step, state: i < index ? 'done' : i === index ? 'active' : 'waiting' }));
}
