import { IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IProjectRecord } from '@mosetta/tenancy';
import { SqlProjectIo, SqlProjectCataloguePublish, SqlProjectResourceCatalogues } from '@mosetta/tenancy';
import type { IProjectIoOperation } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import { rootResourceRuntime } from './resourceRuntime';
import type { IRootResourceRuntimeConfig } from './resourceRuntime';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { FixedCredentialProjectAuthority } from './projectIoAuthority';
import { codeIoPermission, codeProviderGeneration, mutableCodeIo } from './codeIo';
import type { TCodeIoOperation } from './codeIo';
import type { ICodeIoRuntime } from './codeIoProtocol';

interface ICodeInvocation {
  readonly credential: string;
  readonly expiresAtMs: number;
  readonly operation: IProjectIoOperation;
  readonly codeOperation: TCodeIoOperation;
}
/** Native props only. A Root route never claims that a router module ran. */
export type TCodeIoProps = ICodeInvocation & (
  | { readonly mode: 'root-route' }
  | { readonly mode: 'source'; readonly sourceAdmission: IRootSourceAdmission }
);
export interface IRootCodeIoConfig extends IRootResourceRuntimeConfig {
  readonly cabinetProjectId: string;
  readonly operatorPermission?: string | null;
  readonly sources: IRootSourcePolicyPort;
  /** Return null if the actual primary descriptor no longer owns this configured target. */
  target(project: IProjectRecord, name: string): { readonly public: IStoreConnector; readonly private: IStoreConnector } | null;
}

/** Recreate from each native event's env; neither the runtime nor RPCs enter a warm config. */
export async function rootCodeIoRuntime(config: IRootCodeIoConfig, props: TCodeIoProps): Promise<ICodeIoRuntime> {
  if (!props || !['root-route', 'source'].includes(props.mode) || props.codeOperation === undefined || props.mode === 'source' && ['release.sources', 'release.settle', 'builder.edit', 'builder.release'].includes(props.codeOperation)) throw new IdentityError('INVALID_PASS');
  const proof = await config.verifier.verify(props.credential);
  if (props.expiresAtMs !== proof.expiresAt * 1000 || proof.expiresAt * 1000 <= Date.now()
    || JSON.stringify(proof) !== JSON.stringify(props.operation.originalProof)
    || codeIoPermission(props.codeOperation) !== props.operation.permission) throw new IdentityError('INVALID_PASS');
  if (await IdentitySecrets.hash(props.credential) !== props.operation.credentialKey) throw new IdentityError('INVALID_PASS');
  const selected = props.operation.target;
  const sourcePolicy = props.mode !== 'source' ? undefined : async () => {
    if (props.sourceAdmission.slot !== 'platform') throw new IdentityError('FORBIDDEN');
    await config.sources.check(props.sourceAdmission);
    return { slot: 'platform' as const, ...props.sourceAdmission.seal };
  };
  if (sourcePolicy) {
    const selectedPolicy = await sourcePolicy();
    if (JSON.stringify(selectedPolicy) !== JSON.stringify(props.operation.sourcePolicy)) throw new IdentityError('FORBIDDEN');
  } else if (props.operation.sourcePolicy) throw new IdentityError('FORBIDDEN');
  const pending = await config.database.prepare('SELECT state FROM project_io_catalogues WHERE operation_id=?').bind(props.operation.id).first<{ state: string }>();
  const runtime = pending ? { source: await new SqlProjectResourceCatalogues(config.database).source(selected.projectId), current: null } : await rootResourceRuntime(config, selected.projectId, props.credential, { ...(sourcePolicy ? { sourcePolicy } : {}) });
  if (runtime.source.project.ready !== true || runtime.source.sourceKey !== selected.sourceKey || runtime.source.sourceGeneration !== selected.sourceGeneration + (pending ? 1 : 0)) throw new IdentityError('FORBIDDEN');
  const target = config.target(runtime.source.project, selected.name);
  if (!target) throw new IdentityError('FORBIDDEN');
  const providerGeneration = await codeProviderGeneration([target.public, target.private]);
  if (providerGeneration !== selected.providerGeneration) throw new IdentityError('FORBIDDEN');
  const palette = selected.name.startsWith('palettes/');
  const operatorPermission = (config.operatorPermission ?? '').trim();
  if (!palette && (selected.projectId !== config.cabinetProjectId || !operatorPermission)) throw new IdentityError('FORBIDDEN');
  const authority = new FixedCredentialProjectAuthority(props.credential, selected.projectId, props.operation.permission,
    config.verifier, runtime.current!, sourcePolicy, palette ? [] : [operatorPermission]);
  const executor = new SqlProjectIo(config.database, () => authority.read(selected));
  const catalogue = new SqlProjectCataloguePublish(config.database, props.operation, () => authority.read(selected));
  return { ...target, operation: props.codeOperation,
    physical: { executor, operation: props.operation, handle: mutableCodeIo(props.codeOperation) ? await executor.resume(props.operation) : null, providerGeneration, catalogue } };
}
