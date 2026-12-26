import { blobPath, DRAFT_ID_RE, ENTITY_NAME_RE, isBlobPath } from '@mosetta/content';
import type { TContentKind, ISiteManifestIcon, TPrefabType } from '@mosetta/content';
import { routePatternIssue } from '@mosetta/core/internal';
import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import { ResourceAuthorityCodec } from '../authorityCodec';
import type { IResourceAuthorityCheck } from '../model';

export const SHA256_RE = /^[a-f0-9]{64}$/;
export const ICON_TAG_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_ACCESS_VERSION = 9007199254740991;
export const MAX_SEED_ENTITIES = 256;
export const MAX_LEASE_ASSETS = 128;

export interface IEntityTargetFields {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
}

export interface IEntityDescriptorFields {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly scopeId: string;
  readonly kind: TContentKind;
  readonly name: string;
  readonly type?: TPrefabType | null;
  readonly endpoint?: 'handler' | 'action' | null;
}

/** Input validation and authority serialization for `SqlContentManifest` sub-stores. */
export class ContentManifestValidator {
  static isKind(value: unknown): value is TContentKind {
    return value === 'pages' || value === 'prefabs';
  }

  static isPrefabType(value: unknown): value is TPrefabType {
    return value === 'page' || value === 'unit';
  }

  static isEndpointKind(value: unknown): value is 'handler' | 'action' {
    return value === 'handler' || value === 'action';
  }

  static assertBlobPair(blobKey: string, blobSha256: string): void {
    if (!SHA256_RE.test(blobSha256) || !isBlobPath(blobKey) || blobKey !== blobPath(blobSha256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  static assertPositiveInt(value: number): void {
    if (!Number.isSafeInteger(value) || value < 1) throw new IdentityError('INVALID_REQUEST');
  }

  static assertNonNegativeInt(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new IdentityError('INVALID_REQUEST');
  }

  static assertEntityName(name: string): void {
    if (typeof name !== 'string' || !ENTITY_NAME_RE.test(name)) throw new IdentityError('INVALID_REQUEST');
  }

  static assertDraftId(draftId: string): void {
    if (typeof draftId !== 'string' || !DRAFT_ID_RE.test(draftId)) throw new IdentityError('INVALID_REQUEST');
  }

  static assertPattern(pattern: string | null | undefined): string | null {
    if (pattern === undefined || pattern === null) return null;
    if (typeof pattern !== 'string' || routePatternIssue(pattern) !== null) {
      throw new IdentityError('INVALID_REQUEST');
    }
    return pattern;
  }

  static assertIcon(icon: ISiteManifestIcon | null): void {
    if (icon !== null && (!ICON_TAG_RE.test(icon.tag) || !AccessPassPolicy.text(icon.type, 128))) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  static assertEntityTarget(input: IEntityTargetFields | null | undefined): void {
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.resourceId, 512)
      || !AccessPassPolicy.text(input.incarnation, 512)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    ContentManifestValidator.assertPositiveInt(input.accessVersion);
  }

  static assertOptionalEntityKinds(type: TPrefabType | null | undefined, endpoint: 'handler' | 'action' | null | undefined): void {
    if ((type !== undefined && type !== null && !ContentManifestValidator.isPrefabType(type))
      || (endpoint !== undefined && endpoint !== null && !ContentManifestValidator.isEndpointKind(endpoint))) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  static assertEntityDescriptor(entity: IEntityDescriptorFields | null | undefined): void {
    if (!entity
      || !AccessPassPolicy.text(entity.resourceId, 512)
      || !AccessPassPolicy.text(entity.incarnation, 512)
      || !AccessPassPolicy.text(entity.scopeId, 512)
      || !ContentManifestValidator.isKind(entity.kind)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    ContentManifestValidator.assertOptionalEntityKinds(entity.type, entity.endpoint);
    ContentManifestValidator.assertEntityName(entity.name);
  }

  static resolveNowMs(inputNowMs: number | undefined, clock: () => number): number {
    const nowMs = inputNowMs ?? clock();
    ContentManifestValidator.assertNonNegativeInt(nowMs);
    return nowMs;
  }

  /** Sanitize and validate an authority check so raw credentials can never enter SQL bindings. */
  static serializeAuthority(source: IResourceAuthorityCheck): string {
    return ResourceAuthorityCodec.serialize(source, 'INVALID_REQUEST');
  }
}
