//! `mosetta-storage` — streaming self-host S3 storage with `.objects.sqlite` compatibility
//! (`@mosetta/fs-media`), pure-Rust AWS SigV4 (header + presigned URL), CAS, `ListObjectsV2`,
//! `vps_mutable_objects` over `mosetta-sql`, and `operator gc`.
//!
//! Strictly isolated from `v8` (zero V8 dependencies).

pub mod error;
pub mod gateway;
pub mod index;
pub mod key;
pub mod mutable_objects;
pub mod sigv4;
pub mod store;

pub use error::StorageError;
pub use gateway::{S3Gateway, S3GatewayConfig, S3RequestHead, S3Response, S3ResponseBody};
pub use index::{ObjectIndex, ObjectMeta};
pub use key::{
    StorageLayout, bytes_to_hex, etag_matches, normalize_etag, retained_metadata, validate_bucket,
    validate_key,
};
pub use mutable_objects::{MutableObject, SqlMutableObjects, WriteMutableObject};
pub use sigv4::{
    EMPTY_SHA256_HEX, MAX_PRESIGN_SECONDS, MAX_SKEW_SECS, S3Credentials, SIGV4_ALGORITHM,
    SIGV4_DEFAULT_REGION, SIGV4_SERVICE, SIGV4_UNSIGNED_PAYLOAD, SignedRequestHeaders,
    VerifiedSigV4, presign_url, sign_request, verify_header_request, verify_presigned_request,
};
pub use store::{
    ByteRange, GcOptions, GcReport, ListObjectsV2Request, ListObjectsV2Response, ObjectStore,
    ObjectStoreConfig, PutOptions, ReadOptions, StreamingObject,
};
