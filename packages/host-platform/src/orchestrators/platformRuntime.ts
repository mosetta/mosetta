import { siteIconAskOf } from '@mosetta/content/siteIconMutations';
import type { ISiteIconAsk } from '@mosetta/content/siteIconMutations';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityPersonAccess } from '@mosetta/identity';
import { providerOf } from '@mosetta/models';
import { createPlatformStartSchemas, serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IPlatformMoveIn, IPlatformSite } from '@mosetta/server-action/server';
import { SqlProjectCreations, SqlRegistry, limitOf } from '@mosetta/tenancy';
import type { IProjectRecord } from '@mosetta/tenancy';
import { PlatformActor } from '../authorities/platform/platformActor';
import { PlatformControl, PlatformControlFailure } from '../authorities/platform/platformControl';
import type { IPlatformControlRuntime } from '../authorities/platform/platformControl';
import { PortableRootProjectCreation } from '../authorities/platform/platformCreation';
import type { IPortableProjectCreationRuntime } from '../authorities/platform/platformCreation';
import { PlatformGithub } from '../authorities/platform/platformGithub';
import type { IGithubSetup } from '../authorities/platform/platformGithub';
import type { IPortableProjectMemoryRuntime } from '../authorities/projectMemory/projectMemoryRuntime';
import { rootResourceRuntime } from '../authorities/resourceRuntime';
import { rootPlatformSiteIcon } from '../authorities/siteIcon/siteIconRuntime';
import type { IRootPlatformInvocationProps } from '../bridges/platformAuthorityPort';
import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import { boundedPlatformBody } from '../host/platformExecution';
import { onboardingNotes, onboardingOf, onboardingResources, waitingTaskOf } from '../platform/onboarding';
import type { IOnboarding } from '../platform/onboarding';
import { hostOf } from '../platform/provisioning';
import type { IProvisioning } from '../platform/provisioning';
import { defaultFastModelOf, logTelemetry, safeErrorOf } from '../platform/telemetry';
import { PlatformStart } from './platformStart';
import type { IPlatformStartServices } from './platformStart';
import { RootSiteIconDrawing } from './siteIconDrawing';

export interface IPortablePlatformRuntime extends IPortableProjectMemoryRuntime {
  readonly fetch: typeof fetch;
  creation(): IPortableProjectCreationRuntime;
  readonly cabinetProjectId: string;
  readonly provisioning: IProvisioning;
  /** Root's private settings resolver, bound to the real cabinet project and named module. */
  setting(module: 'github' | 'start' | 'site', name: string): Promise<string | null>;
  /** Private lifecycle implementation; no generic template/R2 deletion fallback. */
  removeProject(originalPass: string, project: IProjectRecord, confirm: string, source: IRootSourceAdmission): Promise<void>;
  /** Optional host-provided screenshot and audio transcription services for the onboarding flow. */
  readonly startServices?: IPlatformStartServices;
}

/** Constructed inside the private native Root entrypoint for one actual module invocation. */
export async function portablePlatformRuntimeOf(props: IRootPlatformInvocationProps, config: IPortablePlatformRuntime): Promise<IPlatformControlRuntime> {
  const source = props.sourcePolicy;
  if (props.projectId !== config.cabinetProjectId || source.slot !== 'platform' || source.admission.mode !== 'release'
    || JSON.stringify(props.admission) !== JSON.stringify(source.admission)) throw new IdentityError('FORBIDDEN');
  const actor = new PlatformActor(props.credential, config.verifier, config.database, source, config.sourcePolicy);
  const identity = async (): Promise<IIdentityPersonAccess> => {
    const selected = await actor.identity();
    if (selected.person.id !== props.personId || selected.proof.sessionId !== props.sessionId || selected.proof.tokenId !== props.tokenId
      || selected.proof.expiresAt * 1000 !== props.expiresAtMs) throw new IdentityError('INVALID_PASS');
    return selected;
  };
  await identity();
  const registry = new SqlRegistry(config.database);
  const startSchemas = createPlatformStartSchemas(serverSchemaBuilder);
  const github = async (): Promise<PlatformGithub> => {
    await actor.identity(true);
    const names = ['GITHUB_APP_SLUG', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET', 'GITHUB_CALLBACK_URL', 'GITHUB_STATE_SECRET'] as const;
    const [slug, appId, privateKey, clientId, clientSecret, callback, stateSecret] = (await Promise.all(names.map((name) => actor.io(() => config.setting('github', name), true)))).map((value) => value?.trim() ?? '');
    const setup: IGithubSetup | null = slug && appId && privateKey && clientId && clientSecret && callback && stateSecret
      ? { slug, appId, privateKey, clientId, clientSecret, callback, stateSecret } : null;
    return new PlatformGithub(actor, config.database, setup, config.provisioning.projectsDomain, config.fetch);
  };
  const siteIcon = async (projectId: string, ask: ISiteIconAsk) => rootPlatformSiteIcon(projectId, props.credential, ask, {
    ...config,
    draw: async (brief, transport) => {
      const started = Date.now();
      const [openai, anthropic, openrouter, named] = await Promise.all(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'ICON_MODEL'].map((name) => actor.io(() => config.setting('site', name))));
      const selected = defaultFastModelOf({ openai, anthropic, openrouter }, named);
      if (!selected) {
        logTelemetry('warn', 'platform.siteIcon.draw', { projectId, ok: false, durationMs: Date.now() - started, model: null, skipped: 'no-model-key' });
        return null;
      }
      try {
        const svg = await new RootSiteIconDrawing(selected).draw(brief, transport);
        logTelemetry('info', 'platform.siteIcon.draw', { projectId, ok: Boolean(svg), durationMs: Date.now() - started, model: selected.model, provider: providerOf(selected.model) });
        return svg;
      } catch (error) {
        logTelemetry('error', 'platform.siteIcon.draw', { projectId, ok: false, durationMs: Date.now() - started, model: selected.model, provider: providerOf(selected.model), error: safeErrorOf(error) });
        throw error;
      }
    },
  }, source);
  const creationRuntime = (): IPortableProjectCreationRuntime => ({ ...config.creation(), repositories: {
    mine: async (person) => {
      if (person.id !== props.personId) throw new IdentityError('FORBIDDEN');
      return [...await (await github()).repositories()];
    },
  } });
  const createdSite = async (requestId: string, subdomain: string) => {
    const creation = new PortableRootProjectCreation(props.credential, source, creationRuntime());
    const result = await creation.create({ requestId, subdomain });
    if (!result.ok) throw new PlatformControlFailure(result.code);
    const project = result.receipt.project;
    if (!project || project.status !== 'active' || project.ready !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { result, project };
  };
  return {
    hostProjectId: props.projectId, cabinetProjectId: config.cabinetProjectId, provisioning: config.provisioning,
    identity,
    interactiveQuota: async () => new SqlProjectCreations(config.database, { authorize: async () => ({ proof: (await actor.identity(true)).proof, sourcePolicy: source.seal }), io: (operation) => actor.io(operation, true) }).quota(limitOf(config.provisioning.newcomerLimit)),
    project: async (projectId) => {
      const selected = await identity();
      const target = await registry.byId(projectId);
      if (!target || target.status !== 'active' || target.ready !== true) return null;
      const resource = await rootResourceRuntime(config, projectId, props.credential);
      const current = await resource.current.read(selected.proof, projectId, { fresh: true });
      actor.checkpoint();
      return { ...selected, current };
    },
    github: {
      status: async () => (await github()).status(), repositories: async () => (await github()).repositories(),
      go: async (input) => (await github()).go(input), done: async (input) => (await github()).done(input),
    },
    start: new PlatformStart(actor, startSchemas, (name) => config.setting('start', name), config.fetch, config.startServices),
    startSchemas,
    create: async (_identity, requestId, subdomain): Promise<IPlatformSite> => {
      const { project } = await createdSite(requestId, subdomain);
      return { id: project.id, subdomain: project.subdomain, host: hostOf(project, config.provisioning) };
    },
    moveIn: async (_selected, requestId, subdomain, given): Promise<IPlatformMoveIn> => {
      const started = Date.now();
      await actor.identity(true);
      const parsed = onboardingOf(given, '', new Date(0));
      if (typeof parsed === 'string') throw new IdentityError('INVALID_REQUEST');
      const { by: _by, at: _at, ...intent } = parsed;
      const creation = new PortableRootProjectCreation(props.credential, source, creationRuntime());
      const generated: { onboarding: IOnboarding | null } = { onboarding: null };
      const result = await creation.createInitialized({ requestId, subdomain, intent }, async (context) => {
        const onboarding = onboardingOf(intent, context.person.login, new Date(context.createdAt));
        if (typeof onboarding === 'string') throw new IdentityError('INVALID_REQUEST');
        generated.onboarding = onboarding;
        if (onboarding.repository && !(await (await github()).repositories()).some((one) => one.fullName === onboarding.repository!.fullName && one.installationId === onboarding.repository!.installationId)) throw new IdentityError('FORBIDDEN');
        return { notes: onboardingNotes(onboarding), resources: onboardingResources(onboarding, context.person, new Date(context.createdAt)).map((one) => one.link), task: { ...waitingTaskOf(onboarding, context.person) } };
      });
      const createMs = Date.now() - started;
      if (!result.ok) {
        logTelemetry('warn', 'platform.moveIn', { subdomain, ok: false, code: result.code, createMs });
        throw new PlatformControlFailure(result.code);
      }
      const project = result.receipt.project;
      if (!project || project.status !== 'active' || project.ready !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const onboarding = generated.onboarding;
      let iconMs = 0;
      let iconOk: boolean | null = null;
      if (result.createdNow && onboarding && typeof onboarding !== 'string') {
        const facts = onboarding.facts;
        const ask: ISiteIconAsk = { ...(typeof facts?.icon === 'string' ? { url: facts.icon } : {}), draw: true,
          about: [onboarding.about, facts?.title, facts?.description].filter((value) => typeof value === 'string').join(' — ').slice(0, 2000),
          colors: Array.isArray(facts?.colors) ? facts.colors.filter((value): value is string => typeof value === 'string').slice(0, 8) : [] };
        if (siteIconAskOf(ask)) {
          const iconStarted = Date.now();
          try {
            const set = await siteIcon(project.id, ask);
            iconOk = Boolean(set.icon);
          } catch (error) {
            iconOk = false;
            logTelemetry('warn', 'platform.moveIn.icon', { projectId: project.id, subdomain, durationMs: Date.now() - iconStarted, error: safeErrorOf(error) });
          }
          iconMs = Date.now() - iconStarted;
        }
      }
      logTelemetry('info', 'platform.moveIn', { projectId: project.id, subdomain, ok: true, createdNow: result.createdNow, createMs, iconMs, iconOk, totalMs: Date.now() - started });
      const host = hostOf(project, config.provisioning);
      return { id: project.id, host, workbench: `https://${host}/workbench?onboarding=1`, onboarding: true };
    },
    siteIcon,
    remove: async (_identity, project, confirm) => {
      await identity();
      // The retirement helper owns current/floor, BUSY and historical replay in one private path.
      return config.removeProject(props.credential, project, confirm, source);
    },
  };
}

export async function portablePlatformControlFetch(request: Request, props: IRootPlatformInvocationProps, config: IPortablePlatformRuntime): Promise<Response> {
  const bounded = await boundedPlatformBody(request);
  if (bounded instanceof Response) return bounded;
  return new PlatformControl(await portablePlatformRuntimeOf(props, config)).fetch(bounded);
}
