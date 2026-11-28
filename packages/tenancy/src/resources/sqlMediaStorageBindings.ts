import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
/** Server configuration only. Native bindings are resolved independently in each Root event. */
export interface IManagedMediaProfile {
  readonly id: string;
  readonly endpoint: string;
  readonly privateBucket: string;
  readonly publicBucket: string;
  readonly publicBase: string;
}
/** One immutable physical identity for the lifetime of an actual primary project. */
export interface IProjectMediaStorageBinding {
  readonly projectId: string;
  readonly bindingId: string;
  readonly profileId: string;
  readonly physicalFingerprint: string;
  readonly endpoint: string;
  readonly privateBucket: string;
  readonly privatePrefix: string;
  readonly publicBucket: string;
  readonly publicPrefix: string;
  readonly publicBase: string;
}
export const mediaStorageFingerprint = (
  binding: Omit<IProjectMediaStorageBinding, 'bindingId' | 'physicalFingerprint'>,
): Promise<string> => ProjectCataloguePolicy.hash(JSON.stringify([
  binding.projectId, binding.profileId, binding.endpoint, binding.privateBucket, binding.privatePrefix, binding.publicBucket, binding.publicPrefix, binding.publicBase,
]));
export const MEDIA_BINDING_COLUMNS = 'project_id,binding_id,profile_id,physical_fingerprint,endpoint,private_bucket,private_prefix,public_bucket,public_prefix,public_base';
export const mediaBindingValues = (binding: IProjectMediaStorageBinding): string[] => [
  binding.projectId, binding.bindingId, binding.profileId, binding.physicalFingerprint, binding.endpoint,
  binding.privateBucket, binding.privatePrefix, binding.publicBucket, binding.publicPrefix, binding.publicBase,
];
interface IRow { project_id: string; binding_id: string; profile_id: string; physical_fingerprint: string; endpoint: string; private_bucket: string; private_prefix: string; public_bucket: string; public_prefix: string; public_base: string }
/** Read-only runtime adapter. Enrollment is allocation or an explicit offline operator seed. */
export class SqlMediaStorageBindings {
  constructor(private readonly database: ISqlDatabase) {}

  async byProject(projectId: string): Promise<IProjectMediaStorageBinding | null> {
    const row = await this.database.prepare('SELECT * FROM project_media_storage_bindings WHERE project_id=?').bind(projectId).first<IRow>();
    if (!row) return null;
    const binding = { projectId: row.project_id, bindingId: row.binding_id, profileId: row.profile_id, physicalFingerprint: row.physical_fingerprint,
      endpoint: row.endpoint, privateBucket: row.private_bucket, privatePrefix: row.private_prefix, publicBucket: row.public_bucket, publicPrefix: row.public_prefix, publicBase: row.public_base };
    if (await mediaStorageFingerprint(binding) !== binding.physicalFingerprint) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return binding;
  }
}
