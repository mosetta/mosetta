import { IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import { PaletteEnsureConflictError, SqlProjectIo, SqlProjectPaletteEnsurer, SqlRegistry, isPlatformReservedPaletteBrand } from '@mosetta/tenancy';
import type { IProjectIoOperation, IProjectIoTarget, IProjectRecord } from '@mosetta/tenancy';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IApiIdentity } from '../platform/apiAccess';
import { apiPaletteProject } from '../platform/apiHost';
import type { IPublishTarget } from '../platform/apiHost';
import { codeIoPermission, codeProviderGeneration } from './codeIo';
import type { TCodeIoOperation } from './codeIo';
import { openCodeMutation } from './codeIoMutations';
import { codeIoFetch } from './codeIoProtocol';
import { rootCodeIoRuntime } from './codeIoRuntime';
import type { IRootCodeIoConfig, TCodeIoProps } from './codeIoRuntime';
import { FixedCredentialProjectAuthority } from './projectIoAuthority';
import { rootResourceRuntime } from './resourceRuntime';
import type { IRootSourceAdmission } from './sourcePolicy';

export interface IApiCodeIoConfig extends IRootCodeIoConfig { readonly captures: Map<string, IProjectIoTarget> }

interface IBoundCodeIo {
  readonly port: ICallerFetch;
  readonly caller: IIdentityRequestCaller;
}

async function hasOperatorReservedClaimAuthority(
  ...args: [config: IApiCodeIoConfig, credential: string, brand: string, registry: SqlRegistry]
): Promise<boolean> {
  const [config, credential, brand, registry] = args;
  if (!isPlatformReservedPaletteBrand(brand)) return false;
  if (await registry.palette(brand)) return false;
  const operatorPermission = (config.operatorPermission ?? '').trim();
  if (!operatorPermission || !config.cabinetProjectId) return false;
  try {
    const cabinetRuntime = await rootResourceRuntime(config, config.cabinetProjectId, credential);
    const authority = new FixedCredentialProjectAuthority(
      credential,
      config.cabinetProjectId,
      null,
      config.verifier,
      cabinetRuntime.current,
      undefined,
      [operatorPermission],
    );
    await authority.resolve();
    return true;
  } catch (error) {
    if (error instanceof IdentityError && (error.code === 'FORBIDDEN' || error.code === 'INVALID_PASS')) {
      return false;
    }
    throw error;
  }
}

async function resolveTargetProject(config: IApiCodeIoConfig, target: IPublishTarget, credential: string): Promise<IProjectRecord> {
  const registry = new SqlRegistry(config.database);
  const allowPlatformReserved = target.palette
    ? await hasOperatorReservedClaimAuthority(config, credential, target.palette, registry)
    : false;
  const project = target.palette
    ? await apiPaletteProject(registry, target.palette, target.project, { allowPlatformReserved })
    : await registry.byId(config.cabinetProjectId);
  if (!project || project.status !== 'active' || project.ready !== true || (target.palette && target.name !== `palettes/${target.palette}`)) {
    throw new IdentityError('FORBIDDEN');
  }
  return project;
}

function sourcePolicyOf(config: IApiCodeIoConfig, admission?: IRootSourceAdmission): (() => Promise<{ slot: 'platform' } & IRootSourceAdmission['seal']>) | undefined {
  if (!admission) return undefined;
  return async () => {
    if (admission.slot !== 'platform') throw new IdentityError('FORBIDDEN');
    await config.sources.check(admission);
    return { slot: 'platform' as const, ...admission.seal };
  };
}

function openCodeIoFetcher(config: IApiCodeIoConfig, props: TCodeIoProps, options: { readonly ctx?: IHostContext; readonly admission?: IRootSourceAdmission }): ICallerFetch {
  if (!options.admission) {
    return { fetch: (request: Request) => codeIoFetch(request, () => rootCodeIoRuntime(config, props), config.storeFetch) };
  }
  const create = options.ctx?.exports?.CodeIo;
  if (typeof create !== 'function') throw new IdentityError('INVALID_CONFIG');
  return (create as (input: { props: TCodeIoProps }) => ICallerFetch)({ props });
}

/** The selected credential is visible only inside the trusted host's private binding factory. */
export async function apiCodeIoPort(
  ...args: [
    config: IApiCodeIoConfig,
    identity: IApiIdentity,
    target: IPublishTarget,
    operation: TCodeIoOperation,
    payloadDigest: string,
    ctx?: IHostContext,
    admission?: IRootSourceAdmission,
  ]
): Promise<IBoundCodeIo> {
  const [config, identity, target, operation, payloadDigest, ctx, admission] = args;
  let caller: IIdentityRequestCaller | undefined;
  const port = await identity.bindInvocation(async (selected) => {
    const project = await resolveTargetProject(config, target, selected.credential);
    const sourcePolicy = sourcePolicyOf(config, admission);
    const runtime = await rootResourceRuntime(config, project.id, selected.credential, { ...(sourcePolicy ? { sourcePolicy } : {}) });
    const pair = config.target(runtime.source.project, target.name);
    const operatorPermission = (config.operatorPermission ?? '').trim();
    if (!pair || (!target.palette && !operatorPermission)) throw new IdentityError('FORBIDDEN');

    const permission = codeIoPermission(operation);
    const authority = new FixedCredentialProjectAuthority(selected.credential, project.id, permission,
      config.verifier, runtime.current, sourcePolicy, target.palette ? [] : [operatorPermission]);
    let { check, current } = await authority.resolve();
    const targetPin: IProjectIoTarget = {
      projectId: project.id, name: target.name, sourceKey: check.catalogue.sourceKey,
      sourceGeneration: check.catalogue.sourceGeneration, providerGeneration: await codeProviderGeneration([pair.public, pair.private]),
    };
    const captured = config.captures.get(target.name);
    if (captured && JSON.stringify(captured) !== JSON.stringify(targetPin)) throw new IdentityError('FORBIDDEN');
    config.captures.set(target.name, Object.freeze(targetPin));

    const record: IProjectIoOperation = {
      id: crypto.randomUUID(), nonce: crypto.randomUUID(), capability: IdentitySecrets.random(),
      target: targetPin, permission, payloadDigest,
      credentialKey: await IdentitySecrets.hash(selected.credential), originalProof: selected.proof,
      ...(check.sourcePolicy ? { sourcePolicy: check.sourcePolicy } : {}),
    };
    const executor = new SqlProjectIo(config.database, async () => {
      ({ check, current } = await authority.resolve(record.target));
      return check;
    });
    await openCodeMutation(operation, pair, { operation: record, executor, send: config.storeFetch ?? fetch });
    const props: TCodeIoProps = {
      credential: selected.credential, expiresAtMs: selected.proof.expiresAt * 1000, operation: record, codeOperation: operation,
      ...(admission ? { mode: 'source', sourceAdmission: admission } : { mode: 'root-route' }),
    };
    caller = { person: selected.person, proof: check.proof, current };
    return openCodeIoFetcher(config, props, { ctx, admission });
  });
  if (!port || !caller) throw new IdentityError('INVALID_PASS');
  return { port, caller };
}

export type TApiEnsurePaletteResult
  = | { readonly ok: true; readonly paletteId: string; readonly synced: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** Record only the generation transition actually performed by the guarded SQL producer. */
export async function apiEnsurePalette(
  ...args: [
    config: IApiCodeIoConfig,
    identity: IApiIdentity,
    brand: string,
    permission: 'code.edit' | 'code.release',
    options?: { readonly project?: string; readonly paletteId?: string },
  ]
): Promise<TApiEnsurePaletteResult> {
  const [config, identity, brand, permission, options] = args;
  let outcome: TApiEnsurePaletteResult = { ok: false, code: 'NO_SUCH_PALETTE', message: `the palette ${brand} could not be made` };
  const port = await identity.bindInvocation(async (selected) => {
    const registry = new SqlRegistry(config.database);
    const allowPlatformReserved = await hasOperatorReservedClaimAuthority(config, selected.credential, brand, registry);
    const project = await apiPaletteProject(registry, brand, options?.project, { allowPlatformReserved });
    if (!project || project.status !== 'active' || project.ready !== true) throw new IdentityError('FORBIDDEN');
    const runtime = await rootResourceRuntime(config, project.id, selected.credential);
    const authority = new FixedCredentialProjectAuthority(selected.credential, project.id, permission, config.verifier, runtime.current);
    const name = `palettes/${brand}`;
    const captured = config.captures.get(name);
    if (captured && (captured.projectId !== project.id || captured.sourceKey !== runtime.source.sourceKey || captured.sourceGeneration !== runtime.source.sourceGeneration)) {
      throw new IdentityError('FORBIDDEN');
    }
    try {
      const result = await new SqlProjectPaletteEnsurer(config.database, () => authority.read(captured), Date.now).ensure({
        projectId: project.id,
        brand,
        credentialKey: await IdentitySecrets.hash(selected.credential),
        paletteId: options?.paletteId,
        allowPlatformReserved,
      });
      if (captured) {
        if (result.previous !== captured.sourceGeneration || ![result.previous, result.previous + 1].includes(result.next)) throw new IdentityError('FORBIDDEN');
        config.captures.set(name, Object.freeze({ ...captured, sourceGeneration: result.next }));
      }
      outcome = { ok: true, paletteId: result.paletteId, synced: result.synced };
    } catch (error) {
      if (error instanceof PaletteEnsureConflictError) {
        outcome = { ok: false, code: error.code, message: error.message };
      } else {
        throw error;
      }
    }
    return { fetch: () => Promise.resolve(new Response(null, { status: 204 })) };
  });
  if (!port) throw new IdentityError('INVALID_PASS');
  return outcome;
}
