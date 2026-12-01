// Architectural invariants for @mosetta/s3-media:
// - Portable streaming FIPS 180-4 SHA-256 (`Sha256Hasher` / `Sha256StreamHasher`) implemented in
//   pure TypeScript without `crypto.DigestStream`, so hashing works identically across
//   edge-runtime, Node, and Cloudflare Workers.
// - Split S3 endpoint contract: server/worker requests target the internal (`http://`) S3 endpoint,
//   while browser presigned URLs are signed against the public (`https://`) presign origin.
// - Idempotent immutable uploads use `If-None-Match: *` and treat HTTP `412` as idempotent success.
export {
  S3MediaConfigError,
  S3MediaError,
  S3MediaIntegrityError,
  S3MediaRequestError,
  S3MediaTicketError,
  S3MediaUpstreamError,
} from './errors';
export type {
  IS3MediaErrorMetadata,
  IS3MediaErrorOptions,
  IS3MediaIntegrityErrorOptions,
  IS3MediaUpstreamErrorOptions,
  TS3MediaAppErrorType,
  TS3MediaErrorCode,
} from './errors';
export {
  EMPTY_SHA256_HEX,
  Sha256Hasher,
  Sha256StreamHasher,
} from './streamingSha256';
export type {
  IIncrementalSha256,
  IStreamedSha256Result,
} from './streamingSha256';
export {
  S3_DEFAULT_REGION,
  S3_UNSIGNED_PAYLOAD,
  S3SigV4Signer,
} from './s3SigV4Signer';
export type {
  IS3PresignUrlOptions,
  IS3SignedHeaders,
  IS3SignRequestOptions,
} from './s3SigV4Signer';
export {
  S3Client,
  S3ObjectClient,
} from './s3Client';
export type {
  IS3ClientConfig,
  IS3GetOptions,
  IS3PresignOptions,
  IS3PutObjectRequest,
  IS3PutOptions,
  TS3EndpointTarget,
  TS3PutArgs,
} from './s3Client';
export {
  S3MediaKeyCodec,
} from './s3MediaKeyCodec';
export type {
  IMediaByteRange,
} from './s3MediaKeyCodec';
export {
  S3MediaUploadCoordinator,
} from './s3MediaUploadCoordinator';
export type {
  IS3CopyObjectRequest,
  IS3ExpectedObject,
  IS3InspectObjectRequest,
  IS3MediaUploadCoordinatorConfig,
  TS3CopyDestination,
  TS3VerificationMode,
} from './s3MediaUploadCoordinator';
export {
  S3MediaPreviewReader,
} from './s3MediaPreviewReader';
export type {
  IS3MediaPreviewReaderConfig,
} from './s3MediaPreviewReader';
export {
  S3MediaStorage,
} from './s3MediaStorage';
export type {
  IS3MediaReadOptions,
  IS3MediaStorageConfig,
} from './s3MediaStorage';
export {
  S3MediaStorageBackend,
} from './s3MediaStorageBackend';
export type {
  IS3MediaBackendConfig,
} from './s3MediaStorageBackend';
