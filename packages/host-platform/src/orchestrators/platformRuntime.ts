import { siteIconAskOf } from '@mosetta/content/siteIconMutations';
import type { ISiteIconAsk } from '@mosetta/content/siteIconMutations';
import { CurrentIdentity, GrantCeilings, IdentityError, ProjectAccessRevisions, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IIdentityPersonAccess, IIdentityRequestCaller } from '@mosetta/identity';
import { AccessPolicy, ProjectAllowances, RolePolicy } from '@mosetta/identity/authorization';
import type { IOperationDefinition, IRoleDefinition } from '@mosetta/identity/authorization';
import { providerOf } from '@mosetta/models';
import { createPlatformStartSchemas, serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IPlatformMoveIn, IPlatformSite } from '@mosetta/server-action/server';
import {
  ACCOUNT_PROJECT_ID,
  ACCOUNT_SITE_CREATE_PERMISSION,
  SqlIdentitySessions,
  SqlProjectCreations,
  limitOf,
} from '@mosetta/tenancy';
import type { IProjectRecord, TProjectMode, TProjectStatus } from '@mosetta/tenancy';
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

interface IBatchedProjectRow {
  readonly id: string;
  readonly subdomain: string;
  readonly namespace: string | null;
  readonly status: TProjectStatus;
  readonly ready: number;
  readonly mode: TProjectMode;
  readonly storage_bucket: string | null;
  readonly storage_prefix: string;
  readonly created_at: string;
  readonly public_origin: string | null;
  readonly disabled_distributions: string | null;
  readonly source_key: string | null;
  readonly operations_json: string | null;
  readonly revision: number | null;
  readonly scope_ids: string;
  readonly roles: string;
  readonly member_roles: string;
  readonly attachments: string;
  readonly is_human: number;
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

  type TPendingProject = {
    readonly projectId: string;
    readonly resolve: (value: IIdentityRequestCaller | null) => void;
    readonly reject: (error: unknown) => void;
  };
  let pendingProjects: TPendingProject[] | null = null;

  const flushProjects = async (batch: readonly TPendingProject[]): Promise<void> => {
    try {
      const started = Date.now();
      const selected = await identity();
      const { proof } = selected;
      if (proof.expiresAt * 1000 <= started) throw new IdentityError('INVALID_PASS');
      const ids = [...new Set(batch.map((one) => one.projectId))];
      const [{ session, grants: chain }, { results: rows }] = await Promise.all([
        currentIdentity.read(proof),
        config.database.prepare(
          'SELECT p.id, p.subdomain, p.namespace, p.status, p.ready, p.mode, '
          + 'p.storage_bucket, p.storage_prefix, p.created_at, p.public_origin, p.disabled_distributions, '
          + 'c.source_key, c.operations_json, v.revision, '
          + '(SELECT json_group_array(id) FROM project_scopes WHERE project_id = p.id) AS scope_ids, '
          + '(SELECT json_group_array(json_object(\'projectId\', project_id, \'id\', id, \'title\', title, \'allowances\', json(allowances), \'includes\', json(includes))) '
          + 'FROM (SELECT * FROM project_roles WHERE project_id = p.id ORDER BY id)) AS roles, '
          + '(SELECT json_group_array(role_id) FROM (SELECT role_id FROM grants WHERE project_id = p.id AND user_id = ? ORDER BY role_id)) AS member_roles, '
          + '(SELECT json_group_array(json_object(\'brand\', brand, \'served\', served_by)) '
          + 'FROM (SELECT brand, served_by FROM palette_attachments WHERE project_id = p.id ORDER BY attached_at, brand)) AS attachments, '
          + 'EXISTS (SELECT 1 FROM identities WHERE user_id = ? AND subject IS NOT NULL) AS is_human '
          + 'FROM projects p '
          + 'LEFT JOIN project_resource_catalogues c ON c.project_id = p.id '
          + 'LEFT JOIN project_access_versions v ON v.project_id = p.id '
          + 'WHERE p.id IN (SELECT value FROM json_each(?))',
        ).bind(proof.personId, proof.personId, JSON.stringify(ids)).all<IBatchedProjectRow>(),
      ]);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const fallbackOps = new Map<string, Promise<{ readonly operations: readonly IOperationDefinition[]; readonly checkedAtMs: number; readonly expiresAtMs: number }>>();
      const operationsFor = (row: IBatchedProjectRow, disabled: readonly string[], attached: readonly { brand: string; served: string | null }[]) => {
        if (row.operations_json !== null) {
          const parsed = ProjectCataloguePolicy.operations(JSON.parse(row.operations_json) as IOperationDefinition[]);
          return Promise.resolve({ operations: parsed, checkedAtMs: started, expiresAtMs: Number.MAX_SAFE_INTEGER });
        }
        const record: IProjectRecord = {
          id: row.id, subdomain: row.subdomain, namespace: row.namespace ?? row.subdomain,
          status: row.status, ready: row.ready === 1, mode: row.mode,
          storage: { bucket: row.storage_bucket, prefix: row.storage_prefix },
          createdAt: row.created_at, publicOrigin: row.public_origin,
          disabledDistributions: disabled,
          palettes: attached.map((one) => one.brand),
          servedPalettes: attached.filter((one) => one.served !== null).map((one) => one.brand),
        };
        const providers = config.providers(record);
        const codeProviders = providers.filter((one) => one.store === 'public-code' || one.store === 'private-code');
        const key = JSON.stringify([codeProviders, [...new Set(disabled)].sort()]);
        let held = fallbackOps.get(key);
        if (!held) {
          held = config.permissions.snapshot(providers, disabled, false).then((snap) => ({
            operations: ProjectCataloguePolicy.operations(snap.entries),
            checkedAtMs: Math.min(started, snap.checkedAtMs),
            expiresAtMs: snap.expiresAtMs ?? Number.MAX_SAFE_INTEGER,
          }));
          fallbackOps.set(key, held);
        }
        return held;
      };
      const resolved = new Map<string, { readonly ok: true; readonly value: IIdentityRequestCaller | null } | { readonly ok: false; readonly error: unknown }>();
      await Promise.all(ids.map(async (projectId) => {
        try {
          if (!ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_REQUEST');
          const row = byId.get(projectId);
          if (!row || row.status !== 'active' || row.ready !== 1) {
            resolved.set(projectId, { ok: true, value: null });
            return;
          }
          if (!row.source_key || row.revision === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
          ProjectAccessRevisions.require(row.revision);
          const disabled = row.disabled_distributions === null ? [] : JSON.parse(row.disabled_distributions) as unknown;
          const attached = JSON.parse(row.attachments) as { brand: string; served: string | null }[];
          if (!Array.isArray(disabled) || !disabled.every((one: unknown) => typeof one === 'string') || !Array.isArray(attached)) {
            throw new IdentityError('IDENTITY_UNAVAILABLE');
          }
          const scopeIds = JSON.parse(row.scope_ids) as string[];
          const roles = JSON.parse(row.roles) as IRoleDefinition[];
          const memberRoles = JSON.parse(row.member_roles) as string[];
          const { operations, checkedAtMs: sourceCheckedAtMs, expiresAtMs: sourceExpiresAtMs } = await operationsFor(row, disabled, attached);
          const now = Date.now();
          if (sourceExpiresAtMs <= now) throw new IdentityError('IDENTITY_UNAVAILABLE');
          const rolePolicy = new RolePolicy(projectId, roles, scopeIds, operations);
          const expanded = row.is_human === 1 ? rolePolicy.expand(memberRoles.map((roleId) => ({ roleId }))) : [];
          const accessPolicy = new AccessPolicy(projectId, scopeIds);
          let may = ProjectAllowances.of({ may: expanded }).filter((one) => one.projectId === projectId);
          for (const grant of chain) {
            may = accessPolicy.intersect({ may }, GrantCeilings.current(grant.ceiling, projectId, scopeIds, operations));
          }
          const checkedAtMs = Math.min(started, sourceCheckedAtMs);
          const expiresAtMs = Math.min(
            checkedAtMs + config.ttlMs, sourceExpiresAtMs, proof.expiresAt * 1000,
            session.expiresAt * 1000, ...chain.map((grant) => grant.expiresAt * 1000),
          );
          const completed = Date.now();
          if (proof.expiresAt * 1000 <= completed) throw new IdentityError('INVALID_PASS');
          if (sourceExpiresAtMs <= completed || config.ttlMs > 0 && expiresAtMs <= completed) throw new IdentityError('IDENTITY_UNAVAILABLE');
          actor.checkpoint();
          resolved.set(projectId, {
            ok: true,
            value: {
              ...selected,
              current: {
                cacheable: config.ttlMs > 0, personId: proof.personId, sessionId: proof.sessionId,
                tokenId: proof.tokenId, audience: proof.audience, kind: proof.kind,
                ...(proof.grantId ? { grantId: proof.grantId } : {}),
                projectId, accessRevision: row.revision, scopeIds, may, checkedAtMs, expiresAtMs,
              },
            },
          });
        } catch (error) {
          resolved.set(projectId, { ok: false, error });
        }
      }));
      for (const item of batch) {
        const outcome = resolved.get(item.projectId);
        if (!outcome) item.resolve(null);
        else if (outcome.ok) item.resolve(outcome.value);
        else item.reject(outcome.error);
      }
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  };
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
    const creation = new PortableRootProjectCreation(props.credential, source, creationRuntime(), { allowProgramSiteCreate: true });
    const result = await creation.create({ requestId, subdomain });
    if (!result.ok) throw new PlatformControlFailure(result.code);
    const project = result.receipt.project;
    if (!project || project.status !== 'active' || project.ready !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { result, project };
  };
  const canCreateSite = async (): Promise<boolean> => {
    const selected = await identity();
    if (selected.proof.kind === 'session') return true;
    if (selected.proof.kind !== 'program') return false;
    const { grants: chain } = await currentIdentity.read(selected.proof);
    if (chain.length !== 1 || chain[0].kind !== 'program' || chain[0].parentId !== undefined) return false;
    return GrantCeilings.current(chain[0].ceiling, ACCOUNT_PROJECT_ID, [], [{ name: ACCOUNT_SITE_CREATE_PERMISSION, target: 'project' }])
      .some((one) => one.permission === ACCOUNT_SITE_CREATE_PERMISSION && one.scopeId === '*');
  };
  return {
    hostProjectId: props.projectId, cabinetProjectId: config.cabinetProjectId, provisioning: config.provisioning,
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
    project: (projectId) => new Promise<IIdentityRequestCaller | null>((resolve, reject) => {
      if (!pendingProjects) {
        pendingProjects = [];
        void Promise.resolve().then(() => {
          const batch = pendingProjects!;
          pendingProjects = null;
          return flushProjects(batch);
        });
      }
      pendingProjects.push({ projectId, resolve, reject });
    }),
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
