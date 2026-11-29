// MOVING A SITE IN, as the workbench sees it: a site the cabinet just made to move another one in
// opens with `?onboarding` in its address. The workbench takes the task waiting for it once and
// tracks the assistant's progress through a line of steps over the conversation.
import type { TChatItem } from './assistantChat';

export const ONBOARDING_PARAM = 'onboarding';

export interface IOnboardingTask {
  /** the assistant's first message, made of the person's answers in the cabinet */
  readonly task: string;
  /** the site being moved in, if there is one */
  readonly from: string | null;
}

export type TStepState = 'done' | 'active' | 'waiting' | 'stopped';

export interface IOnboardingStep {
  readonly id: 'read' | 'choose' | 'blocks' | 'pages' | 'compare' | 'yours';
  readonly label: string;
  readonly state: TStepState;
}

const WRITING = new Set(['edit_code', 'check_code', 'build_draft', 'release_code']);
const BUILDING = new Set(['create_page', 'create_draft', 'edit_draft', 'save_draft', 'create_prefab', 'upload_media_from_url', 'media_upload_url']);
const ORDER: readonly IOnboardingStep['id'][] = ['read', 'choose', 'blocks', 'pages', 'compare', 'yours'];

const storageKey = (): string => `mosetta-onboarding:${window.location.host}`;

function stepIdOfTool(name: string, beforeOrAtLastOptions: boolean, built: boolean): IOnboardingStep['id'] | null {
  if (beforeOrAtLastOptions) return 'choose';
  if (WRITING.has(name)) return 'blocks';
  if (BUILDING.has(name)) return 'pages';
  if (name === 'look_at_page' && built) return 'compare';
  return null;
}

function stepStateOf(index: number, reached: number, stopped: boolean): TStepState {
  if (index < reached) return 'done';
  if (index === reached) return stopped ? 'stopped' : 'active';
  return 'waiting';
}

/** Manages one-shot onboarding task handoff, tab persistence, and conversation progress steps. */
export class WorkbenchOnboarding {
  /** Takes the one-shot onboarding task from site memory, returning null when absent or unreachable. */
  static async take(take: () => Promise<{ task: IOnboardingTask | null }>): Promise<IOnboardingTask | null> {
    try {
      const { task } = await take();
      return task && typeof task.task === 'string' && task.task
        ? { task: task.task, from: typeof task.from === 'string' ? task.from : null }
        : null;
    } catch {
      // fallback: missing or unreachable onboarding task simply starts normal workbench mode
      return null;
    }
  }

  static read(): { from: string | null } | null {
    try {
      const raw = window.sessionStorage.getItem(storageKey());
      if (!raw) return null;
      const held = JSON.parse(raw) as { from?: unknown };
      return { from: typeof held.from === 'string' ? held.from : null };
    } catch {
      // fallback: denied or malformed sessionStorage treats onboarding banner as dismissed
      return null;
    }
  }

  static write(value: { from: string | null } | null): void {
    try {
      if (value) window.sessionStorage.setItem(storageKey(), JSON.stringify(value));
      else window.sessionStorage.removeItem(storageKey());
    } catch {
      // safe: storage denied; onboarding state remains in memory for the current page
    }
  }

  /** Strips `?onboarding` from `href` so a reload does not re-trigger task handoff. */
  static withoutParam(href: string): string {
    const url = new URL(href);
    url.searchParams.delete(ONBOARDING_PARAM);
    return `${url.pathname}${url.search}${url.hash}`;
  }

  /** True when the assistant showed options that the person has not answered yet. */
  static waitingForPick(items: readonly TChatItem[]): boolean {
    let waiting = false;
    for (const item of items) {
      if (item.kind === 'tool' && item.name === 'show_options' && item.status === 'ok') waiting = true;
      else if (item.kind === 'user') waiting = false;
    }
    return waiting;
  }

  /** Computes the ordered onboarding progress steps from the conversation's tool history. */
  static steps(items: readonly TChatItem[], working: boolean, from: string | null): IOnboardingStep[] {
    const labels: Record<IOnboardingStep['id'], string> = {
      read: 'Reading your site',
      choose: 'Picking a direction',
      blocks: 'Writing its blocks',
      pages: 'Building the pages',
      compare: from ? 'Comparing with your site' : 'Checking the look',
      yours: 'Your turn',
    };
    const shown = ORDER.filter((id) => (from ? id !== 'choose' : id !== 'read'));
    const stopped = !working && items[items.length - 1]?.kind === 'error';
    const reached = WorkbenchOnboarding.reachedIndex({ items, shown, working, from, stopped });
    return shown.map((id, index) => ({ id, label: labels[id], state: stepStateOf(index, reached, stopped) }));
  }

  private static reachedIndex(options: {
    readonly items: readonly TChatItem[];
    readonly shown: readonly IOnboardingStep['id'][];
    readonly working: boolean;
    readonly from: string | null;
    readonly stopped: boolean;
  }): number {
    const { items, shown, working, from, stopped } = options;
    const picking = !working && !from && WorkbenchOnboarding.waitingForPick(items);
    if (picking) return shown.indexOf('choose');
    if (!working && items.length && !stopped) return shown.indexOf('yours');
    return WorkbenchOnboarding.furthestToolIndex(items, shown, from);
  }

  private static furthestToolIndex(
    items: readonly TChatItem[],
    shown: readonly IOnboardingStep['id'][],
    from: string | null,
  ): number {
    let reached = shown.indexOf(from ? 'read' : 'choose');
    let built = false;
    const lastOptions = from ? -1 : items.findLastIndex((item) => item.kind === 'tool' && item.name === 'show_options');
    for (const [at, item] of items.entries()) {
      if (item.kind !== 'tool') continue;
      const id = stepIdOfTool(item.name, at <= lastOptions, built);
      if (id === 'blocks' || id === 'pages') built = true;
      if (id) reached = Math.max(reached, shown.indexOf(id));
    }
    return reached;
  }
}

/** @deprecated Use WorkbenchOnboarding.take(...) instead. */
export function takeOnboarding(take: () => Promise<{ task: IOnboardingTask | null }>): Promise<IOnboardingTask | null> {
  return WorkbenchOnboarding.take(take);
}

/** @deprecated Use WorkbenchOnboarding.read() instead. */
export function readOnboarding(): { from: string | null } | null {
  return WorkbenchOnboarding.read();
}

/** @deprecated Use WorkbenchOnboarding.write(...) instead. */
export function writeOnboarding(value: { from: string | null } | null): void {
  WorkbenchOnboarding.write(value);
}

/** @deprecated Use WorkbenchOnboarding.withoutParam(...) instead. */
export function withoutOnboardingParam(href: string): string {
  return WorkbenchOnboarding.withoutParam(href);
}

/** @deprecated Use WorkbenchOnboarding.waitingForPick(...) instead. */
export function waitingForPick(items: readonly TChatItem[]): boolean {
  return WorkbenchOnboarding.waitingForPick(items);
}

/** @deprecated Use WorkbenchOnboarding.steps(...) instead. */
export function onboardingSteps(items: readonly TChatItem[], working: boolean, from: string | null): IOnboardingStep[] {
  return WorkbenchOnboarding.steps(items, working, from);
}
