import { ErrorGate } from '@mosetta/core/internal';
import type { TResult } from '@mosetta/core/internal';
import type { IMediaBackendOpen, IMediaStorageBackend } from '@mosetta/media';
import type { IS3Connector, IS3Credentials, IStoreConnector, IWebConnector } from '@mosetta/stores';
import { mediaStorageFingerprint } from '@mosetta/tenancy';
import type {
  IManagedMediaProfile,
  IProjectMediaStorageBinding,
  IResourceCatalogueSource,
} from '@mosetta/tenancy';
import { S3MediaConfigError, S3MediaError, S3MediaIntegrityError, S3MediaUpstreamError } from './errors';
import { S3Client } from './s3Client';
import { S3MediaKeyCodec } from './s3MediaKeyCodec';
import { S3MediaPreviewReader } from './s3MediaPreviewReader';
import { S3MediaStorage } from './s3MediaStorage';
import { S3SigV4Signer } from './s3SigV4Signer';

export interface IS3MediaBackendConfig {
  readonly profile: IManagedMediaProfile;
  /** Optional internal server-to-S3 endpoint (e.g. `http://garage:3900/`); defaults to `profile.endpoint`. */
  readonly internalEndpoint?: string;
  /** Optional public HTTPS S3 endpoint for browser presigned PUT URLs; defaults to `profile.endpoint`. */
  readonly presignEndpoint?: string;
  /** Optional SigV4 signing region (defaults to `'auto'`). */
  readonly region?: string;
  /** Optional fallback S3 credentials if not supplied on the provider connector. */
  readonly credentials?: IS3Credentials;
  /** Allow `http:` for `profile.endpoint` and `profile.publicBase` (e.g. local development/tests). Defaults to `false`. */
  readonly allowInsecureEndpoints?: boolean;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

interface IResolvedBackendBinding {
  readonly credentials: IS3Credentials;
  readonly sourceKey: string;
}

interface ISelectedProviders {
  readonly working: IS3Connector;
  readonly published: IS3Connector;
  readonly web: IWebConnector;
}

interface IValidatedConnectors {
  readonly credentials: IS3Credentials;
  readonly workingPrefix: string;
  readonly publishedPrefix: string;
  readonly publicBase: string;
}

function isContentS3Provider(one: IStoreConnector): one is IStoreConnector & { readonly connector: IS3Connector } {
  return one.store === 'content' && one.intent === 'read-write' && one.connector.transport === 's3';
}

function isMediaS3Provider(one: IStoreConnector): one is IStoreConnector & { readonly connector: IS3Connector } {
  return one.store === 'media' && one.connector.transport === 's3';
}

function isMediaWebProvider(one: IStoreConnector): one is IStoreConnector & { readonly connector: IWebConnector } {
  return one.store === 'media' && one.connector.transport === 'web';
}

function hasValidCredentials(value: IS3Credentials | undefined): value is IS3Credentials {
  return Boolean(value && value.accessKeyId && value.secretAccessKey);
}

function selectProviders(providers: readonly IStoreConnector[]): TResult<ISelectedProviders, S3MediaConfigError> {
  const content = providers.filter(isContentS3Provider);
  const pub = providers.filter(isMediaS3Provider);
  const web = providers.filter(isMediaWebProvider);
  if (content.length !== 1 || pub.length !== 1 || web.length !== 1) {
    return ErrorGate.fail(new S3MediaConfigError('Media backend requires exactly one content S3, media S3, and media web provider'));
  }
  return ErrorGate.ok({
    working: content[0].connector,
    published: pub[0].connector,
    web: web[0].connector,
  });
}

/**
 * Portable `IMediaStorageBackend` backed by any S3-compatible object store (Garage, MinIO, AWS S3, R2).
 */
export class S3MediaStorageBackend implements IMediaStorageBackend {
  readonly #profile: IManagedMediaProfile;

  readonly #internalEndpoint: string;

  readonly #presignEndpoint: string;

  readonly #region?: string;

  readonly #fallbackCredentials?: IS3Credentials;

  readonly #allowHttp: boolean;

  readonly #fetch?: typeof fetch;

  readonly #now?: () => number;

  constructor(config: IS3MediaBackendConfig) {
    const allowHttp = config.allowInsecureEndpoints === true;
    this.#profile = S3MediaKeyCodec.validateProfile(config.profile, allowHttp);
    this.#internalEndpoint = config.internalEndpoint !== undefined
      ? S3SigV4Signer.normalizeEndpointUrl(config.internalEndpoint, true)
      : this.#profile.endpoint;
    this.#presignEndpoint = config.presignEndpoint !== undefined
      ? S3SigV4Signer.normalizeEndpointUrl(config.presignEndpoint, allowHttp)
      : this.#profile.endpoint;
    this.#region = config.region;
    this.#fallbackCredentials = config.credentials;
    this.#allowHttp = allowHttp;
    this.#fetch = config.fetch;
    this.#now = config.now;
  }

  #connectorsMatchProfile(
    selected: ISelectedProviders,
    endpoints: { readonly working: string; readonly published: string; readonly publicBase: string },
    publishedPrefix: string,
  ): boolean {
    const allowed = new Set([this.#profile.endpoint, this.#internalEndpoint]);
    return selected.working.bucket === this.#profile.privateBucket
      && selected.published.bucket === this.#profile.publicBucket
      && allowed.has(endpoints.working)
      && allowed.has(endpoints.published)
      && endpoints.publicBase === new URL(publishedPrefix, this.#profile.publicBase).toString();
  }

  #validateConnectors(selected: ISelectedProviders): TResult<IValidatedConnectors, S3MediaError> {
    const publicBaseRes = S3SigV4Signer.tryNormalizeEndpointUrl(selected.web.url, this.#allowHttp);
    if (!publicBaseRes.ok) return publicBaseRes;
    const workingEndpointRes = S3SigV4Signer.tryNormalizeEndpointUrl(selected.working.endpoint, true);
    if (!workingEndpointRes.ok) return workingEndpointRes;
    const publishedEndpointRes = S3SigV4Signer.tryNormalizeEndpointUrl(selected.published.endpoint, true);
    if (!publishedEndpointRes.ok) return publishedEndpointRes;

    const credentials = selected.working.credentials ?? this.#fallbackCredentials;
    const workingPrefix = selected.working.prefix;
    const publishedPrefix = selected.published.prefix;
    const endpoints = {
      working: workingEndpointRes.value,
      published: publishedEndpointRes.value,
      publicBase: publicBaseRes.value,
    };
    if (
      !hasValidCredentials(credentials)
      || !S3MediaKeyCodec.isValidPrefix(workingPrefix)
      || !S3MediaKeyCodec.isValidPrefix(publishedPrefix)
      || !this.#connectorsMatchProfile(selected, endpoints, publishedPrefix)
    ) {
      return ErrorGate.fail(new S3MediaIntegrityError('Provider connectors do not match the managed media profile', {
        code: 'IDENTITY_UNAVAILABLE',
      }));
    }
    return ErrorGate.ok({
      credentials,
      workingPrefix,
      publishedPrefix,
      publicBase: publicBaseRes.value,
    });
  }

  #bindingMatches(
    source: IResourceCatalogueSource,
    binding: IProjectMediaStorageBinding,
    connectors: IValidatedConnectors,
  ): boolean {
    const storageBucket = source.project.storage.bucket;
    return binding.projectId === source.project.id
      && source.project.storage.prefix === binding.privatePrefix
      && (storageBucket === null || storageBucket === this.#profile.privateBucket)
      && binding.profileId === this.#profile.id
      && binding.endpoint === this.#profile.endpoint
      && binding.privateBucket === this.#profile.privateBucket
      && binding.publicBucket === this.#profile.publicBucket
      && binding.privatePrefix === connectors.workingPrefix
      && binding.publicPrefix === connectors.publishedPrefix
      && binding.publicBase === connectors.publicBase;
  }

  async #resolve(
    source: IResourceCatalogueSource,
    providers: readonly IStoreConnector[],
    binding: IProjectMediaStorageBinding,
  ): Promise<TResult<IResolvedBackendBinding, S3MediaError>> {
    if (!binding || !source.sourceKey) {
      return ErrorGate.fail(new S3MediaUpstreamError('Media binding or sourceKey is unavailable', {
        code: 'IDENTITY_UNAVAILABLE',
        retryable: false,
      }));
    }
    const selected = selectProviders(providers);
    if (!selected.ok) return selected;

    const connectors = this.#validateConnectors(selected.value);
    if (!connectors.ok) return connectors;

    const matches = this.#bindingMatches(source, binding, connectors.value);
    if (!matches || (await mediaStorageFingerprint(binding)) !== binding.physicalFingerprint) {
      return ErrorGate.fail(new S3MediaIntegrityError('Media storage binding failed profile or fingerprint verification', {
        code: 'IDENTITY_UNAVAILABLE',
      }));
    }
    return ErrorGate.ok({ credentials: connectors.value.credentials, sourceKey: source.sourceKey });
  }

  async open(
    source: IResourceCatalogueSource,
    providers: readonly IStoreConnector[],
    binding: IProjectMediaStorageBinding,
  ): Promise<IMediaBackendOpen> {
    const resolved = await this.#resolve(source, providers, binding);
    if (!resolved.ok) {
      throw resolved.error;
    }
    const client = new S3Client({
      internalEndpoint: this.#internalEndpoint,
      presignEndpoint: this.#presignEndpoint,
      credentials: resolved.value.credentials,
      region: this.#region,
      fetch: this.#fetch,
      now: this.#now,
    });
    const storage = new S3MediaStorage({
      projectId: source.project.id,
      sourceKey: resolved.value.sourceKey,
      sourceGeneration: source.sourceGeneration,
      binding,
      client,
      now: this.#now,
    });
    const previewReader = new S3MediaPreviewReader({
      client,
      bucket: binding.privateBucket,
      privatePrefix: binding.privatePrefix,
    });
    return {
      storage,
      readPreview: (target, ownership) => previewReader.read(target, ownership),
    };
  }

  async available(
    source: IResourceCatalogueSource,
    providers: readonly IStoreConnector[],
    binding: IProjectMediaStorageBinding,
  ): Promise<boolean> {
    const resolved = await this.#resolve(source, providers, binding);
    return resolved.ok;
  }
}
