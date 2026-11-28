// The registry's schema as a module — the same SQL as ../migrations/*.sql, applied in order by
// hosts that run migrations themselves (a project's SQLite object, tests) instead of wrangler.
// Kept in sync with ../migrations by packages/tenancy/test/migrations.test.ts.
import { CONTENT_MANIFESTS_MIGRATIONS } from './migrations/contentManifests';
import { CORE_SCHEMA_MIGRATIONS } from './migrations/coreSchema';
import { IDENTITY_CORE_MIGRATIONS } from './migrations/identityCore';
import { MEDIA_AND_INVITATIONS_MIGRATIONS } from './migrations/mediaAndInvitations';
import { MEDIA_RESOURCES_AND_MEMORY_MIGRATIONS } from './migrations/mediaResourcesAndMemory';
import { PEOPLE_AND_ROLES_MIGRATIONS } from './migrations/peopleAndRoles';
import { POST_LOCK_MIGRATIONS } from './migrations/postLockMigrations';
import { PROVISIONING_AND_IO_MIGRATIONS } from './migrations/provisioningAndIo';
import { RESOURCE_AUTHORITY_MIGRATIONS } from './migrations/resourceAuthority';
import { SERVICE_IO_AND_CLEANUPS_MIGRATIONS } from './migrations/serviceIoAndCleanups';
import type { IMigration } from './migrations/types';

export type { IMigration };

export const REGISTRY_MIGRATIONS: readonly IMigration[] = [
  ...CORE_SCHEMA_MIGRATIONS,
  ...PEOPLE_AND_ROLES_MIGRATIONS,
  ...IDENTITY_CORE_MIGRATIONS,
  ...RESOURCE_AUTHORITY_MIGRATIONS,
  ...MEDIA_AND_INVITATIONS_MIGRATIONS,
  ...MEDIA_RESOURCES_AND_MEMORY_MIGRATIONS,
  ...PROVISIONING_AND_IO_MIGRATIONS,
  ...SERVICE_IO_AND_CLEANUPS_MIGRATIONS,
  ...CONTENT_MANIFESTS_MIGRATIONS,
  ...POST_LOCK_MIGRATIONS,
];
