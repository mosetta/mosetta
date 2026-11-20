import type { IProjectMutationAccess } from '@mosetta/identity';
import type { IRootSourceAdmission } from './sourcePolicyPort';

export const PLATFORM_INTERNAL_PREFIX = '/internal/platform';

export interface IResourceReadInvocationProps {
  readonly projectId: string;
  readonly originalPass: string;
  readonly original: IProjectMutationAccess;
  readonly invocationId: string;
  readonly credentialExpiresAtMs: number;
}

export interface IPreviewClaims {
  readonly type: 'mosetta.resource-preview.v1';
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly kind: 'pages' | 'prefabs';
  readonly lookupKey: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  readonly expiresAtMs: number;
  readonly previewToken: string;
  readonly nonce: string;
}

/** Internal verified preview props carried across secret-authenticated internal transport only. */
export interface IPreviewInvocationProps {
  readonly claims: IPreviewClaims;
}

export interface IOpenedPreviewProps {
  readonly props: IPreviewInvocationProps;
  readonly isolationKey: string;
}

export interface IMediaAuthorityProps {
  readonly projectId?: string;
  readonly source?: IRootSourceAdmission;
}
