import type { IProjectMediaStorageBinding } from '../resources/sqlMediaStorageBindings';
import type { IProjectRecord } from '../model';
import type { IResourceCatalogueSource } from '../resources/sqlCatalogue';
import type { IResourceOwnership } from '../resources/model';

export interface IProjectTemplateEntry { readonly kind: 'pages' | 'prefabs'; readonly name: string; readonly locked?: boolean }
export interface IProjectCreationResource { readonly resourceId: string; readonly incarnation: string; readonly accessVersion: number; readonly kind: 'pages' | 'prefabs'; readonly lookupKey: string }
export interface IProjectTemplateSource {
  readonly manifest?: readonly IProjectTemplateEntry[];
  readonly source: IResourceCatalogueSource;
  readonly ownership: readonly IResourceOwnership[];
}
export interface IProjectCreationIntent {
  readonly mediaBinding: IProjectMediaStorageBinding;
  readonly id: string;
  readonly requestId: string;
  readonly requestDigest: string;
  readonly request: Readonly<Record<string, unknown>>;
  readonly project: IProjectRecord;
  readonly template: IProjectTemplateSource;
  readonly sourceKey: string;
  readonly newcomerLimit: number;
}
export interface IProjectCreationReceipt {
  readonly id: string;
  readonly requestId: string;
  readonly personId: string;
  readonly projectId: string;
  readonly requestDigest: string;
  readonly state: 'running' | 'uncertain' | 'completed';
  readonly project: IProjectRecord | null;
  readonly completedAtMs: number | null;
}
export type TProjectCreationAllocation = { readonly ok: true; readonly handle: object }
 | { readonly ok: false; readonly code: 'REQUEST_EXISTS' | 'SUBDOMAIN_TAKEN' | 'LIMIT_REACHED' | 'TEMPLATE_CHANGED' };
