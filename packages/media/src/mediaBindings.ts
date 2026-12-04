import { PRIVATE_MEDIA_PREFIX } from '@mosetta/content/media';
import { IdentityError } from '@mosetta/identity';
import { presignUrl, safeStoreKey } from '@mosetta/stores';
import type { IS3Connector, IStoreConnector } from '@mosetta/stores';
import { mediaStorageFingerprint } from '@mosetta/tenancy';
import type {
  IManagedMediaProfile,
  IMediaTicketRecord,
  IProjectMediaStorageBinding,
  IProjectRecord,
} from '@mosetta/tenancy';
import { MediaAuthError, MediaRequestError } from './errors';
import { MediaBindingConfig } from './mediaBindingConfig';
import type { IMediaBindingsOptions } from './mediaBindingConfig';
import { mediaStagingUploadHeaders } from './mediaUploadHeaders';
import type { IMediaStorageBinding } from './storageModel';

export { MediaBindingConfig } from './mediaBindingConfig';
export type {
  IMediaBaseUrlOptions,
  IMediaBindingsOptions,
  IMediaResolvedConnectors,
} from './mediaBindingConfig';

export interface IManagedMediaBindingInput {
  readonly profileInput: IManagedMediaProfile | null;
  readonly project: IProjectRecord;
  readonly providers: readonly IStoreConnector[];
  readonly options?: IMediaBindingsOptions;
}

export interface IMediaStagingPresignTarget {
  readonly endpoint: string;
  readonly publicEndpoint?: string;
  readonly bucket: string;
  readonly privatePrefix: string;
  readonly credentials: NonNullable<IS3Connector['credentials']>;
}

export interface IMediaPresignStagingOptions {
  readonly target: IMediaStagingPresignTarget;
  readonly ticket: IMediaTicketRecord;
  readonly checkpoint: () => void;
  readonly now?: () => number;
}

/** Allocates immutable project media storage bindings and presigns private staging uploads. */
export class MediaBindingAllocator {
  /** Root-only allocation plan from the trusted profile, actual primary descriptor and providers. */
  static async create(input: IManagedMediaBindingInput): Promise<IProjectMediaStorageBinding> {
    const profile = MediaBindingConfig.parseProfile(input.profileInput, input.options);
    const { working, published, publicBase } = MediaBindingConfig.extractConnectors(
      profile,
      input.providers,
      input.options,
    );
    const { project } = input;
    if (
      project.mode !== 'shared'
      || (project.storage.bucket !== null && project.storage.bucket !== profile.privateBucket)
      || working.prefix !== project.storage.prefix
      || !project.storage.prefix.split('/').includes(project.id)
      || !published.prefix!.split('/').includes(project.id)
    ) {
      throw new IdentityError('INVALID_CONFIG');
    }
    const physical = {
      projectId: project.id,
      profileId: profile.id,
      endpoint: profile.endpoint,
      privateBucket: profile.privateBucket,
      privatePrefix: working.prefix,
      publicBucket: profile.publicBucket,
      publicPrefix: published.prefix!,
      publicBase,
    };
    return {
      ...physical,
      bindingId: crypto.randomUUID(),
      physicalFingerprint: await mediaStorageFingerprint(physical),
    };
  }

  /** Issues a presigned S3 PUT URL for a private media staging ticket (supports separate public presign endpoint). */
  static async presignStagingUpload(
    options: IMediaPresignStagingOptions,
  ): ReturnType<IMediaStorageBinding['issue']> {
    const now = options.now ?? Date.now;
    const { target, ticket, checkpoint } = options;
    const at = now();
    if (ticket.expiresAtMs - at < 1000) {
      throw MediaAuthError.invalidPass('Media upload ticket has less than 1 second remaining');
    }
    const uploadHeaders = mediaStagingUploadHeaders(ticket);
    if (!uploadHeaders) throw new MediaRequestError('Invalid SHA-256 digest');
    const { headers, signedHeaders } = uploadHeaders;
    const key = target.privatePrefix + PRIVATE_MEDIA_PREFIX + safeStoreKey(ticket.stagingKey);
    const signingBase = target.publicEndpoint ? target.publicEndpoint.replace(/\/?$/, '/') : target.endpoint;
    const url = new URL(`${target.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`, signingBase);
    checkpoint();
    const signed = await presignUrl({
      url: url.toString(),
      credentials: target.credentials,
      method: 'PUT',
      headers: signedHeaders,
      expiresSeconds: Math.max(1, Math.floor((ticket.expiresAtMs - at) / 1000)),
      now: new Date(at),
    });
    checkpoint();
    if (ticket.expiresAtMs <= now()) {
      throw MediaAuthError.invalidPass('Media upload ticket expired during presigning');
    }
    return { method: 'PUT', url: signed, headers };
  }
}
