import { Errors } from '@mosetta/core';
import { hostOf, onboardingNotes, onboardingOf, onboardingResources, provision, waitingTaskOf } from '@mosetta/host-platform/platform';
import type { IProvisioning } from '@mosetta/host-platform/platform';
import { writeNotes } from '@mosetta/host-platform/notes';
import type { IGithubInstallations, IPerson, IProjectRecord } from '@mosetta/tenancy';
import type { TMoveIn } from './startCommon';

/** Where the new site's memory finds what it links, to take in once. */
export const RESOURCES_SEED_KEY = 'resources.seed.json';
/** Where the task for the new site's assistant waits. */
export const TASK_KEY = 'task.json';
/** Where the person goes on in the new site. */
export const WORKBENCH = '/workbench';

/** What the old site's facts tell its icon to start from. */
export interface IIconBrief {
  readonly url: string | null;
  readonly about: string | null;
  readonly colors: readonly string[];
}

export interface IMoveInWorld {
  readonly p: IProvisioning;
  readonly installations: Pick<IGithubInstallations, 'list'>;
  readonly icon?: (project: IProjectRecord, brief: IIconBrief) => Promise<void>;
}

export interface IMoveInRequest {
  readonly person: IPerson;
  readonly subdomain: string;
  readonly given: unknown;
}

/** Provisions a new site from onboarding interview answers, seeding resources, notes, task, and icon. */
export class MoveInService {
  static iconBriefOf(facts: Record<string, unknown> | null, about: string | null): IIconBrief {
    const told = [
      about,
      typeof facts?.title === 'string' ? facts.title : null,
      typeof facts?.description === 'string' ? facts.description : null,
    ].filter(Boolean).join(' — ');
    return {
      url: typeof facts?.icon === 'string' ? facts.icon : null,
      about: told || null,
      colors: Array.isArray(facts?.colors) ? (facts.colors as unknown[]).filter((c): c is string => typeof c === 'string') : [],
    };
  }

  constructor(private readonly world: IMoveInWorld) {}

  async execute(request: IMoveInRequest): Promise<TMoveIn> {
    const { person, subdomain, given } = request;
    const told = onboardingOf(given, person.login);
    if (typeof told === 'string') return { ok: false, code: 'BAD_REQUEST', message: told };
    let onboarding = told;
    const repository = onboarding.repository;
    if (repository) {
      const own = await this.world.installations.list(person);
      if (!own.some((i) => i.installationId === repository.installationId)) {
        onboarding = { ...onboarding, repository: null };
      }
    }
    const made = await provision(this.world.p, person, subdomain);
    if (!made.ok) return { ok: false, code: made.code, message: made.message };
    const { project } = made;
    const content = this.world.p.contentOf(project);
    const seeded = await content.put(RESOURCES_SEED_KEY, JSON.stringify(onboardingResources(onboarding, person)), {
      contentType: 'application/json; charset=utf-8',
    }).catch((caught: unknown) => {
      console.error('moveIn: what the site moved in links was not left for it', Errors.toError(caught));
      return null;
    });
    await seeded?.body?.cancel();
    await writeNotes(content, onboardingNotes(onboarding), person.login, 0).catch((caught: unknown) => {
      console.error('moveIn: the notes of the site moved in were not written', Errors.toError(caught));
    });
    const written = await content.put(TASK_KEY, JSON.stringify(waitingTaskOf(onboarding, person)), {
      contentType: 'application/json; charset=utf-8',
    });
    await written.body?.cancel();
    if (this.world.icon) {
      await this.world.icon(project, MoveInService.iconBriefOf(onboarding.facts, onboarding.about)).catch((caught: unknown) => {
        console.error('moveIn: no icon for the new site', Errors.toError(caught));
      });
    }
    const host = hostOf(project, this.world.p);
    return {
      ok: true,
      id: project.id,
      host,
      workbench: `https://${host}${WORKBENCH}${written.ok ? '?onboarding=1' : ''}`,
      onboarding: written.ok,
    };
  }
}

/** @deprecated Use `MoveInService.iconBriefOf(facts, about)` instead. */
export function iconBriefOf(facts: Record<string, unknown> | null, about: string | null): IIconBrief {
  return MoveInService.iconBriefOf(facts, about);
}

/** @deprecated Use `new MoveInService(world).execute({ person, subdomain, given })` instead. */
export function moveIn(
  ...args: [world: IMoveInWorld, person: IPerson, subdomain: string, given: unknown]
): Promise<TMoveIn> {
  const [world, person, subdomain, given] = args;
  return new MoveInService(world).execute({ person, subdomain, given });
}
