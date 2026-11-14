// MOVING A SITE IN, the words without the action around them (start.server.ts holds the action):
// the person's word checked, a repository kept only through an installation of theirs, the site
// made as any new one, and into its content: its repository and old address to link (the site's own
// memory takes them in on first reading — RESOURCES_SEED_KEY, the editor's memory module), its first
// notes and the task for its workbench's assistant (TASK_KEY — the site's memory hands it to the
// person who started it, once); and its icon — never the reason the site is not made.
import { hostOf, provision } from '@mosetta/cloudflare/provisioning';
import type { IProvisioning } from '@mosetta/cloudflare/provisioning';
import { onboardingNotes, onboardingOf, onboardingResources, waitingTaskOf } from '@mosetta/cloudflare/onboarding';
import { writeNotes } from '@mosetta/cloudflare/notes';
import type { IGithubInstallations, IProjectRecord, IPerson } from '@mosetta/tenancy';

/** where the new site's memory finds what it links, to take in once — the editor's own name for it (memoryLogic.ts) */
export const RESOURCES_SEED_KEY = 'resources.seed.json';
/** where the task for the new site's assistant waits — the editor's own name for it (memoryLogic.ts) */
export const TASK_KEY = 'task.json';
import type { TMoveIn } from './startCommon';

/** where the person goes on in the new site */
export const WORKBENCH = '/workbench';

/** what the old site's facts tell its icon to start from */
export interface IIconBrief {
  /** its favicon, to copy in */
  readonly url: string | null;
  readonly about: string | null;
  readonly colors: readonly string[];
}

export interface IMoveInWorld {
  readonly p: IProvisioning;
  readonly installations: Pick<IGithubInstallations, 'list'>;
  /** its icon, once the site is made */
  readonly icon?: (project: IProjectRecord, brief: IIconBrief) => Promise<void>;
}

/** the icon's brief from what scouting the old site found */
export function iconBriefOf(facts: Record<string, unknown> | null, about: string | null): IIconBrief {
  const told = [about, typeof facts?.title === 'string' ? facts.title : null, typeof facts?.description === 'string' ? facts.description : null].filter(Boolean).join(' — ');
  return {
    url: typeof facts?.icon === 'string' ? facts.icon : null,
    about: told || null,
    colors: Array.isArray(facts?.colors) ? (facts.colors as unknown[]).filter((c): c is string => typeof c === 'string') : [],
  };
}

export async function moveIn(world: IMoveInWorld, person: IPerson, subdomain: string, given: unknown): Promise<TMoveIn> {
  const told = onboardingOf(given, person.login);
  if (typeof told === 'string') return { ok: false, code: 'BAD_REQUEST', message: told };
  let onboarding = told;
  // a repository rides along only through an installation that is the person's own
  const repository = onboarding.repository;
  if (repository) {
    const own = await world.installations.list(person);
    if (!own.some((i) => i.installationId === repository.installationId)) onboarding = { ...onboarding, repository: null };
  }
  const made = await provision(world.p, person, subdomain);
  if (!made.ok) return { ok: false, code: made.code, message: made.message };
  const { project } = made;
  const content = world.p.contentOf(project);
  // its repository and old address stay the project's, past moving in — a failure here loses only those
  const seeded = await content.put(RESOURCES_SEED_KEY, JSON.stringify(onboardingResources(onboarding, person)), { contentType: 'application/json; charset=utf-8' })
    .catch((e: unknown) => {
      console.error('moveIn: what the site moved in links was not left for it', e);
      return null;
    });
  await seeded?.body?.cancel();
  // the project's first notes: who works on it, what they asked for, what the original is
  await writeNotes(content, onboardingNotes(onboarding), person.login, 0)
    .catch((e: unknown) => console.error('moveIn: the notes of the site moved in were not written', e));
  // the task made of the person's word waits in the new site's own content for its workbench to take
  const written = await content.put(TASK_KEY, JSON.stringify(waitingTaskOf(onboarding, person)), { contentType: 'application/json; charset=utf-8' });
  await written.body?.cancel();
  if (world.icon) await world.icon(project, iconBriefOf(onboarding.facts, onboarding.about)).catch((e: unknown) => console.error('moveIn: no icon for the new site', e));
  const host = hostOf(project, world.p);
  return { ok: true, id: project.id, host, workbench: `https://${host}${WORKBENCH}${written.ok ? '?onboarding=1' : ''}`, onboarding: written.ok };
}
