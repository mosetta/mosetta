import { siteIconAskOf } from '@mosetta/content/siteIconMutations';
import type { ISiteIconAsk } from '@mosetta/content/siteIconMutations';
import { CurrentIdentity, GrantCeilings, IdentityError } from '@mosetta/identity';
import type { IIdentityPersonAccess } from '@mosetta/identity';
import { ModelCatalog } from '@mosetta/models';
import { createPlatformStartSchemas, serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IPlatformMoveIn, IPlatformSite } from '@mosetta/server-action/server';
import {
  ACCOUNT_PROJECT_ID,
  ACCOUNT_SITE_CREATE_PERMISSION,
  SqlIdentitySessions,
  SqlProjectCreations,
  limitOf,
} from '@mosetta/tenancy';
import type { IProjectRecord } from '@mosetta/tenancy';
import { PlatformActor } from '../authorities/platform/platformActor';
import { PlatformControl, PlatformControlFailure } from '../authorities/platform/platformControl';
import type { IPlatformControlRuntime } from '../authorities/platform/platformControl';
import { PortableRootProjectCreation } from '../authorities/platform/platformCreation';
import type { IPortableProjectCreationRuntime } from '../authorities/platform/platformCreation';
import { PlatformGithub } from '../authorities/platform/platformGithub';
import type { IGithubSetup } from '../authorities/platform/platformGithub';
import type { IPortableProjectMemoryRuntime } from '../authorities/projectMemory/projectMemoryRuntime';
import { rootPlatformSiteIcon } from '../authorities/siteIcon/siteIconRuntime';
import type { IRootPlatformInvocationProps } from '../bridges/platformAuthorityPort';
import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import { boundedPlatformBody } from '../host/platformExecution';
import { onboardingNotes, onboardingOf, onboardingResources, waitingTaskOf } from '../platform/onboarding';
import type { IOnboarding } from '../platform/onboarding';
import { hostOf } from '../platform/provisioning';
import type { IProvisioning } from '../platform/provisioning';
import { defaultFastModelOf } from '../platform/fastModel';
import { logTelemetry, safeErrorOf } from '../platform/telemetry';
import { createProjectAccessBatcher } from './platformProjectBatcher';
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
  removeProject(...args: [originalPass: string, project: IProjectRecord, confirm: string, source: IRootSourceAdmission]): Promise<void>;
  /** Optional host-provided screenshot and audio transcription services for the onboarding flow. */
  readonly startServices?: IPlatformStartServices;
}

const GITHUB_SETTING_NAMES = [
  'GITHUB_APP_SLUG', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET', 'GITHUB_CALLBACK_URL', 'GITHUB_STATE_SECRET',
] as const;

async function buildPlatformGithub(actor: PlatformActor, config: IPortablePlatformRuntime): Promise<PlatformGithub> {
  await actor.identity(true);
  const [slug, appId, privateKey, clientId, clientSecret, callback, stateSecret] = (
    await Promise.all(GITHUB_SETTING_NAMES.map((name) => actor.io(() => config.setting('github', name), true)))
  ).map((value) => value?.trim() ?? '');
  const setup: IGithubSetup | null = slug && appId && privateKey && clientId && clientSecret && callback && stateSecret
    ? { slug, appId, privateKey, clientId, clientSecret, callback, stateSecret }
    : null;
  return new PlatformGithub(actor, config.database, setup, config.provisioning.projectsDomain, config.fetch);
}

function createSiteIconHandler(
  props: IRootPlatformInvocationProps,
  config: IPortablePlatformRuntime,
  actor: PlatformActor,
): (projectId: string, ask: ISiteIconAsk) => Promise<{ readonly icon: string | null }> {
  return (projectId, ask) => rootPlatformSiteIcon(projectId, props.credential, ask, {
    ...config,
    draw: async (brief, transport) => {
      const started = Date.now();
      const [openai, anthropic, openrouter, named] = await Promise.all(
        ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'ICON_MODEL'].map((name) => actor.io(() => config.setting('site', name))),
      );
      const selected = defaultFastModelOf({ openai, anthropic, openrouter }, named);
      if (!selected) {
        logTelemetry('warn', 'platform.siteIcon.draw', { projectId, ok: false, durationMs: Date.now() - started, model: null, skipped: 'no-model-key' });
        return null;
      }
      try {
        const svg = await new RootSiteIconDrawing(selected).draw(brief, transport);
        logTelemetry('info', 'platform.siteIcon.draw', { projectId, ok: Boolean(svg), durationMs: Date.now() - started, model: selected.model, provider: ModelCatalog.providerOf(selected.model) });
        return svg;
      } catch (error) {
        logTelemetry('error', 'platform.siteIcon.draw', { projectId, ok: false, durationMs: Date.now() - started, model: selected.model, provider: ModelCatalog.providerOf(selected.model), error: safeErrorOf(error) });
        throw error;
      }
    },
  }, props.sourcePolicy);
}

interface IMoveInContext {
  readonly props: IRootPlatformInvocationProps;
  readonly config: IPortablePlatformRuntime;
  readonly actor: PlatformActor;
  readonly github: () => Promise<PlatformGithub>;
  readonly creationRuntime: () => IPortableProjectCreationRuntime;
  readonly siteIcon: (projectId: string, ask: ISiteIconAsk) => Promise<{ readonly icon: string | null }>;
}

async function applyMoveInIcon(
  ctx: IMoveInContext,
  options: { readonly projectId: string; readonly subdomain: string; readonly onboarding: IOnboarding },
): Promise<{ readonly iconMs: number; readonly iconOk: boolean | null }> {
  const { projectId, subdomain, onboarding } = options;
  const facts = onboarding.facts;
  const ask: ISiteIconAsk = {
    ...(typeof facts?.icon === 'string' ? { url: facts.icon } : {}),
    draw: true,
    about: [onboarding.about, facts?.title, facts?.description].filter((value) => typeof value === 'string').join(' — ').slice(0, 2000),
    colors: Array.isArray(facts?.colors) ? facts.colors.filter((value): value is string => typeof value === 'string').slice(0, 8) : [],
  };
  if (!siteIconAskOf(ask)) return { iconMs: 0, iconOk: null };
  const iconStarted = Date.now();
  try {
    const set = await ctx.siteIcon(projectId, ask);
    return { iconMs: Date.now() - iconStarted, iconOk: Boolean(set.icon) };
  } catch (error) {
    // safe: move-in icon generation is best-effort and non-fatal after site creation
    logTelemetry('warn', 'platform.moveIn.icon', { projectId, subdomain, durationMs: Date.now() - iconStarted, error: safeErrorOf(error) });
    return { iconMs: Date.now() - iconStarted, iconOk: false };
  }
}

async function executeMoveIn(
  ctx: IMoveInContext,
  options: { readonly requestId: string; readonly subdomain: string; readonly given: Readonly<Record<string, unknown>> },
): Promise<IPlatformMoveIn> {
  const { requestId, subdomain, given } = options;
  const started = Date.now();
  await ctx.actor.identity(true);
  const parsed = onboardingOf(given, '', new Date(0));
  if (typeof parsed === 'string') throw new IdentityError('INVALID_REQUEST');
  const { by: _by, at: _at, ...intent } = parsed;
  const creation = new PortableRootProjectCreation(ctx.props.credential, ctx.props.sourcePolicy, ctx.creationRuntime());
  const generated: { onboarding: IOnboarding | null } = { onboarding: null };
  const result = await creation.createInitialized({ requestId, subdomain, intent }, async (context) => {
    const onboarding = onboardingOf(intent, context.person.login, new Date(context.createdAt));
    if (typeof onboarding === 'string') throw new IdentityError('INVALID_REQUEST');
    generated.onboarding = onboarding;
    if (onboarding.repository && !(await (await ctx.github()).repositories()).some((one) => one.fullName === onboarding.repository!.fullName && one.installationId === onboarding.repository!.installationId)) {
      throw new IdentityError('FORBIDDEN');
    }
    return {
      notes: onboardingNotes(onboarding),
      resources: onboardingResources(onboarding, context.person, new Date(context.createdAt)).map((one) => one.link),
      task: { ...waitingTaskOf(onboarding, context.person) },
    };
  });
  const createMs = Date.now() - started;
  if (!result.ok) {
    logTelemetry('warn', 'platform.moveIn', { subdomain, ok: false, code: result.code, createMs });
    throw new PlatformControlFailure(result.code, result.code === 'INVALID_SUBDOMAIN' ? 400 : 409);
  }
  const project = result.receipt.project;
  if (!project || project.status !== 'active' || project.ready !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const iconResult = result.createdNow && generated.onboarding
    ? await applyMoveInIcon(ctx, { projectId: project.id, subdomain, onboarding: generated.onboarding })
    : { iconMs: 0, iconOk: null };
  logTelemetry('info', 'platform.moveIn', { projectId: project.id, subdomain, ok: true, createdNow: result.createdNow, createMs, ...iconResult, totalMs: Date.now() - started });
  const host = hostOf(project, ctx.config.provisioning);
  return { id: project.id, host, workbench: `https://${host}/workbench?onboarding=1`, onboarding: true };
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
  const sessions = new SqlIdentitySessions(config.database);
  const currentIdentity = new CurrentIdentity(sessions, sessions);
  const startSchemas = createPlatformStartSchemas(serverSchemaBuilder);
  const github = (): Promise<PlatformGithub> => buildPlatformGithub(actor, config);
  const siteIcon = createSiteIconHandler(props, config, actor);
  const creationRuntime = (): IPortableProjectCreationRuntime => ({
    ...config.creation(),
    repositories: {
      mine: async (person) => {
        if (person.id !== props.personId) throw new IdentityError('FORBIDDEN');
        return [...await (await github()).repositories()];
      },
    },
  });
  const canCreateSite = async (): Promise<boolean> => {
    const selected = await identity();
    if (selected.proof.kind === 'session') return true;
    if (selected.proof.kind !== 'program') return false;
    const { grants: chain } = await currentIdentity.read(selected.proof);
    if (chain.length !== 1 || chain[0].kind !== 'program' || chain[0].parentId !== undefined) return false;
    return GrantCeilings.current(chain[0].ceiling, ACCOUNT_PROJECT_ID, [], [{ name: ACCOUNT_SITE_CREATE_PERMISSION, target: 'project' }])
      .some((one) => one.permission === ACCOUNT_SITE_CREATE_PERMISSION && one.scopeId === '*');
  };
  const moveInCtx: IMoveInContext = { props, config, actor, github, creationRuntime, siteIcon };
  return {
    hostProjectId: props.projectId,
    cabinetProjectId: config.cabinetProjectId,
    provisioning: config.provisioning,
    identity,
    canCreateSite,
    interactiveQuota: async () => {
      const selected = await identity();
      const interactive = selected.proof.kind === 'session';
      return new SqlProjectCreations(
        config.database,
        { authorize: async () => ({ proof: (await actor.identity(interactive)).proof, sourcePolicy: source.seal }), io: (operation) => actor.io(operation, interactive) },
        { allowProgramSiteCreate: !interactive },
      ).quota(limitOf(config.provisioning.newcomerLimit));
    },
    project: createProjectAccessBatcher({
      database: config.database, ttlMs: config.ttlMs, providers: config.providers,
      permissions: config.permissions, actor, currentIdentity, identity,
    }),
    github: {
      status: async () => (await github()).status(),
      repositories: async () => (await github()).repositories(),
      go: async (input) => (await github()).go(input),
      done: async (input) => (await github()).done(input),
    },
    start: new PlatformStart(actor, startSchemas, (name) => config.setting('start', name), config.fetch, config.startServices),
    startSchemas,
    create: async (_identity, requestId, subdomain): Promise<IPlatformSite> => {
      const creation = new PortableRootProjectCreation(props.credential, source, creationRuntime(), { allowProgramSiteCreate: true });
      const result = await creation.create({ requestId, subdomain });
      if (!result.ok) throw new PlatformControlFailure(result.code, result.code === 'INVALID_SUBDOMAIN' ? 400 : 409);
      const project = result.receipt.project;
      if (!project || project.status !== 'active' || project.ready !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { id: project.id, subdomain: project.subdomain, host: hostOf(project, config.provisioning) };
    },
    moveIn: (...args) => executeMoveIn(moveInCtx, { requestId: args[1], subdomain: args[2], given: args[3] }),
    siteIcon,
    remove: async (_identity, project, confirm) => {
      await identity();
      return config.removeProject(props.credential, project, confirm, source);
    },
  };
}

export async function portablePlatformControlFetch(request: Request, props: IRootPlatformInvocationProps, config: IPortablePlatformRuntime): Promise<Response> {
  const bounded = await boundedPlatformBody(request);
  if (bounded instanceof Response) return bounded;
  return new PlatformControl(await portablePlatformRuntimeOf(props, config)).fetch(bounded);
}
