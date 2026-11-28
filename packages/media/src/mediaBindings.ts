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
import { MediaAuthError } from './errors';
import { MediaBindingConfig } from './mediaBindingConfig';
import type {
  IMediaBaseUrlOptions,
  IMediaBindingsOptions,
  IMediaResolvedConnectors,
} from './mediaBindingConfig';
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

export type TCreateManagedMediaBindingArgs = [
  profileInput: IManagedMediaProfile | null,
  project: IProjectRecord,
  providers: readonly IStoreConnector[],
  options?: IMediaBindingsOptions,
];

export type TPresignMediaStagingUploadArgs = [
  input: IMediaStagingPresignTarget,
  ticket: IMediaTicketRecord,
  checkpoint: () => void,
  now?: () => number,
];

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
    const headers = {
      'content-type': ticket.type,
      'if-none-match': '*',
      'cache-control': 'private, no-store',
    };
    const key = target.privatePrefix + PRIVATE_MEDIA_PREFIX + safeStoreKey(ticket.stagingKey);
    const signingBase = target.publicEndpoint ? target.publicEndpoint.replace(/\/?$/, '/') : target.endpoint;
    const url = new URL(`${target.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`, signingBase);
    checkpoint();
    const signed = await presignUrl({
      url: url.toString(),
      credentials: target.credentials,
      method: 'PUT',
      headers: { ...headers, 'content-length': String(ticket.size) },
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

/** @deprecated Use `MediaBindingConfig.parseBaseUrl(...)` instead. */
export function parseMediaBaseUrl(value: unknown, options?: IMediaBaseUrlOptions): string {
  return MediaBindingConfig.parseBaseUrl(value, options);
}

/** @deprecated Use `MediaBindingConfig.parseProfile(...)` instead. */
export function profileOf(value: unknown, options?: IMediaBindingsOptions): IManagedMediaProfile {
  return MediaBindingConfig.parseProfile(value, options);
}

/** @deprecated Use `MediaBindingConfig.extractConnectors(...)` instead. */
export function connectors(
  profile: IManagedMediaProfile,
  providers: readonly IStoreConnector[],
  options?: IMediaBindingsOptions,
): IMediaResolvedConnectors {
  return MediaBindingConfig.extractConnectors(profile, providers, options);
}

/** @deprecated Use `MediaBindingAllocator.create(...)` instead. */
export function createManagedMediaBinding(
  ...args: TCreateManagedMediaBindingArgs
): Promise<IProjectMediaStorageBinding> {
  const [profileInput, project, providers, options] = args;
  return MediaBindingAllocator.create({ profileInput, project, providers, options });
}

/** @deprecated Use `MediaBindingAllocator.presignStagingUpload(...)` instead. */
export function presignMediaStagingUpload(
  ...args: TPresignMediaStagingUploadArgs
): ReturnType<IMediaStorageBinding['issue']> {
  const [target, ticket, checkpoint, now] = args;
  return MediaBindingAllocator.presignStagingUpload({ target, ticket, checkpoint, now });
}
