import { IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import { PaletteEnsureConflictError, SqlProjectIo, SqlProjectPaletteEnsurer, SqlRegistry, isPlatformReservedPaletteBrand } from '@mosetta/tenancy';
import type { IEnsuredProjectPalette, IProjectIoOperation, IProjectIoTarget, IProjectRecord, IResourceCatalogueSource } from '@mosetta/tenancy';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IApiIdentity } from '../platform/apiAccess';
import { resolveOwnNamespacePaletteOwner } from '../platform/apiAuth';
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
  ...args: [config: IApiCodeIoConfig, credential: string, brand: string, registry: SqlRegistry, projectHint?: string]
): Promise<boolean> {
  const [config, credential, brand, registry, projectHint] = args;
  if (!isPlatformReservedPaletteBrand(brand)) return false;
  if (await registry.palette(brand)) return false;
  if (await resolveOwnNamespacePaletteOwner(registry, brand, projectHint)) return false;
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
    ? await hasOperatorReservedClaimAuthority(config, credential, target.palette, registry, target.project)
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
    return { fetch: (request: Request) => codeIoFetch(request, (runtimeOpts) => rootCodeIoRuntime(config, props, runtimeOpts), config.storeFetch) };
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
    const props: TCodeIoProps = {
      credential: selected.credential, expiresAtMs: selected.proof.expiresAt * 1000, operation: record, codeOperation: operation,
      ...(admission ? { mode: 'source', sourceAdmission: admission } : { mode: 'root-route' }),
    };
    // Resolve the host binding before reserving a durable operation. No I/O is exposed until admission succeeds.
    const bound = openCodeIoFetcher(config, props, { ctx, admission });
    await openCodeMutation(operation, pair, { operation: record, executor, send: config.storeFetch ?? fetch });
    caller = { person: selected.person, proof: check.proof, current };
    return bound;
  });
  if (!port || !caller) throw new IdentityError('INVALID_PASS');
  return { port, caller };
}

export type TApiEnsurePaletteResult
  = | { readonly ok: true; readonly paletteId: string; readonly synced: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string };

async function paletteCapture(
  config: IApiCodeIoConfig, source: IResourceCatalogueSource, { name, draft }: { readonly name: string; readonly draft: boolean },
): Promise<IProjectIoTarget | undefined> {
  const captured = config.captures.get(name);
  if (!captured) return undefined;
  if (captured.projectId !== source.project.id || captured.sourceKey !== source.sourceKey
    || (!draft && captured.sourceGeneration !== source.sourceGeneration)) throw new IdentityError('FORBIDDEN');
  if (draft) {
    const pair = config.target(source.project, name);
    if (!pair || captured.providerGeneration !== await codeProviderGeneration([pair.public, pair.private])) throw new IdentityError('FORBIDDEN');
  }
  return captured;
}

function updatePaletteCapture(config: IApiCodeIoConfig, captured: IProjectIoTarget | undefined, result: IEnsuredProjectPalette): void {
  if (!captured) return;
  if ((result.concurrentAttachmentFrom ?? result.previous) !== captured.sourceGeneration
    || ![result.previous, result.previous + 1].includes(result.next)) throw new IdentityError('FORBIDDEN');
  config.captures.set(captured.name, Object.freeze({ ...captured, sourceGeneration: result.next }));
}

/** Record only the generation transition actually performed by the guarded SQL producer. */
export async function apiEnsurePalette(
  ...args: [
    config: IApiCodeIoConfig,
    identity: IApiIdentity,
    brand: string,
    permission: 'code.edit' | 'code.release',
    options?: { readonly project?: string; readonly paletteId?: string; readonly draft?: true },
  ]
): Promise<TApiEnsurePaletteResult> {
  const [config, identity, brand, permission, options] = args;
  let outcome: TApiEnsurePaletteResult = { ok: false, code: 'NO_SUCH_PALETTE', message: `the palette ${brand} could not be made` };
  const port = await identity.bindInvocation(async (selected) => {
    const registry = new SqlRegistry(config.database);
    const allowPlatformReserved = await hasOperatorReservedClaimAuthority(config, selected.credential, brand, registry, options?.project);
    const project = await apiPaletteProject(registry, brand, options?.project, { allowPlatformReserved });
    if (!project || project.status !== 'active' || project.ready !== true) throw new IdentityError('FORBIDDEN');
    const runtime = await rootResourceRuntime(config, project.id, selected.credential);
    const authority = new FixedCredentialProjectAuthority(selected.credential, project.id, permission, config.verifier, runtime.current);
    const captured = await paletteCapture(config, runtime.source, { name: `palettes/${brand}`, draft: options?.draft === true });
    const draftCatalogue = options?.draft ? captured : undefined;
    try {
      const result = await new SqlProjectPaletteEnsurer(config.database, () => authority.read(draftCatalogue ? undefined : captured), Date.now).ensure({
        projectId: project.id,
        brand,
        credentialKey: await IdentitySecrets.hash(selected.credential),
        paletteId: options?.paletteId,
        allowPlatformReserved,
        ...(draftCatalogue ? { draftCatalogue } : {}),
      });
      updatePaletteCapture(config, captured, result);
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
