use crate::error::StorageError;
use crate::key::{retained_metadata, validate_bucket, validate_key};
use crate::sigv4::{
    S3Credentials, SIGV4_DEFAULT_REGION, SIGV4_UNSIGNED_PAYLOAD, verify_header_request,
    verify_presigned_request,
};
use crate::store::{
    ListObjectsV2Request, ObjectStore, PutOptions, ReadOptions, StreamingObject,
};
use percent_encoding::percent_decode_str;
use std::sync::Arc;
use std::time::SystemTime;
use tokio::io::AsyncRead;
use url::Url;

/// S3 Gateway authentication & routing configuration.
#[derive(Debug, Clone)]
pub struct S3GatewayConfig {
    pub credentials: S3Credentials,
    pub read_only_credentials: Option<(S3Credentials, Vec<String>)>,
    pub region: String,
}

impl S3GatewayConfig {
    pub fn new(credentials: S3Credentials) -> Self {
        Self {
            credentials,
            read_only_credentials: None,
            region: SIGV4_DEFAULT_REGION.to_string(),
        }
    }
}

/// Incoming HTTP-like S3 request metadata (body passed separately as `AsyncRead` for streaming).
#[derive(Debug, Clone)]
pub struct S3RequestHead {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub external_presigned_only: bool,
}

impl S3RequestHead {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Response body returned by [`S3Gateway::handle`].
pub enum S3ResponseBody {
    Empty,
    Bytes(Vec<u8>),
    Stream(Box<StreamingObject>),
}

/// Response returned by [`S3Gateway::handle`].
pub struct S3Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: S3ResponseBody,
}

/// Self-host S3 HTTP gateway with pure-Rust SigV4 auth + streaming [`ObjectStore`].
pub struct S3Gateway {
    store: Arc<ObjectStore>,
    config: S3GatewayConfig,
}

impl S3Gateway {
    pub fn new(store: Arc<ObjectStore>, config: S3GatewayConfig) -> Self {
        Self { store, config }
    }

    /// Parse `(bucket, key)` and verify SigV4 authentication (header or presigned URL) without
    /// touching the underlying disk store. Used by `mosetta-ingress` when routing SQL-backed
    /// mutable pointers (`vps_mutable_objects`) through the `s3.*` endpoint.
    pub fn authorize_request(
        &self,
        req: &S3RequestHead,
        now: SystemTime,
    ) -> Result<(String, String), StorageError> {
        if req.header("x-amz-copy-source").is_some() {
            return Err(StorageError::BadRequest("x-amz-copy-source not supported".into()));
        }
        let url = Url::parse(&req.url).map_err(|_| StorageError::BadRequest("invalid URL".into()))?;
        let (bucket, key) = parse_bucket_and_key(&url, &req.method)?;
        let has_presign = url.query_pairs().any(|(k, _)| k == "X-Amz-Signature");

        if req.external_presigned_only || has_presign {
            if key.is_empty()
                || !(req.method.eq_ignore_ascii_case("GET")
                    || req.method.eq_ignore_ascii_case("PUT"))
            {
                return Err(StorageError::Forbidden(
                    "presigned URLs only allow GET/PUT on object keys".into(),
                ));
            }
            verify_presigned_request(
                &req.method,
                &req.url,
                &req.headers,
                &self.config.region,
                |id| {
                    if id == self.config.credentials.access_key_id {
                        Some(self.config.credentials.secret_access_key.clone())
                    } else {
                        None
                    }
                },
                now,
            )?;
        } else {
            if !key.is_empty() && url.query().is_some() {
                return Err(StorageError::BadRequest(
                    "unexpected query string on object request".into(),
                ));
            }
            self.authorize_header(req, &bucket, &key, now)?;
        }
        Ok((bucket, key))
    }

    pub async fn handle<R: AsyncRead + Unpin + Send>(
        &self,
        req: S3RequestHead,
        body: R,
        now: SystemTime,
    ) -> S3Response {
        match self.handle_inner(req, body, now).await {
            Ok(resp) => resp,
            Err(StorageError::NotModified { etag }) => S3Response {
                status: 304,
                headers: vec![("etag".into(), etag)],
                body: S3ResponseBody::Empty,
            },
            Err(StorageError::RangeNotSatisfiable { size }) => S3Response {
                status: 416,
                headers: vec![("content-range".into(), format!("bytes */{size}"))],
                body: S3ResponseBody::Empty,
            },
            Err(err) => S3Response {
                status: err.http_status(),
                headers: Vec::new(),
                body: S3ResponseBody::Empty,
            },
        }
    }

    async fn handle_inner<R: AsyncRead + Unpin + Send>(
        &self,
        req: S3RequestHead,
        body: R,
        now: SystemTime,
    ) -> Result<S3Response, StorageError> {
        if req.header("x-amz-copy-source").is_some() {
            return Err(StorageError::BadRequest("x-amz-copy-source not supported".into()));
        }

        let url = Url::parse(&req.url).map_err(|_| StorageError::BadRequest("invalid URL".into()))?;
        let (bucket, key) = parse_bucket_and_key(&url, &req.method)?;
        let has_presign = url.query_pairs().any(|(k, _)| k == "X-Amz-Signature");

        if req.external_presigned_only || has_presign {
            if key.is_empty()
                || !(req.method.eq_ignore_ascii_case("GET")
                    || req.method.eq_ignore_ascii_case("PUT"))
            {
                return Err(StorageError::Forbidden(
                    "presigned URLs only allow GET/PUT on object keys".into(),
                ));
            }
            verify_presigned_request(
                &req.method,
                &req.url,
                &req.headers,
                &self.config.region,
                |id| {
                    if id == self.config.credentials.access_key_id {
                        Some(self.config.credentials.secret_access_key.clone())
                    } else {
                        None
                    }
                },
                now,
            )?;
        } else {
            if !key.is_empty() && url.query().is_some() {
                return Err(StorageError::BadRequest(
                    "unexpected query string on object request".into(),
                ));
            }
            self.authorize_header(&req, &bucket, &key, now)?;
        }

        // Dispatch bucket-level vs object-level operation
        if key.is_empty() {
            if req.method.eq_ignore_ascii_case("HEAD") {
                return Ok(S3Response {
                    status: 200,
                    headers: Vec::new(),
                    body: S3ResponseBody::Empty,
                });
            }
            if req.method.eq_ignore_ascii_case("GET") {
                let mut list_req = ListObjectsV2Request::default();
                for (k, v) in url.query_pairs() {
                    match k.as_ref() {
                        "prefix" => list_req.prefix = v.into_owned(),
                        "delimiter" => list_req.delimiter = Some(v.into_owned()),
                        "continuation-token" => list_req.continuation_token = Some(v.into_owned()),
                        "start-after" => list_req.start_after = Some(v.into_owned()),
                        "max-keys" => {
                            let n: usize = v.parse().map_err(|_| {
                                StorageError::BadRequest("invalid max-keys".into())
                            })?;
                            if n == 0 {
                                return Err(StorageError::BadRequest("max-keys must be >= 1".into()));
                            }
                            list_req.max_keys = n;
                        }
                        _ => {}
                    }
                }
                let xml = self.store.list_v2(&bucket, list_req)?.to_s3_xml();
                return Ok(S3Response {
                    status: 200,
                    headers: vec![("content-type".into(), "application/xml".into())],
                    body: S3ResponseBody::Bytes(xml.into_bytes()),
                });
            }
            return Err(StorageError::MethodNotAllowed);
        }

        match req.method.to_ascii_uppercase().as_str() {
            "GET" | "HEAD" => {
                let head_only = req.method.eq_ignore_ascii_case("HEAD");
                let stream = self
                    .store
                    .get_stream(
                        &bucket,
                        &key,
                        ReadOptions {
                            if_match: req.header("if-match").map(str::to_string),
                            if_none_match: req.header("if-none-match").map(str::to_string),
                            range: req.header("range").map(str::to_string),
                            head_only,
                        },
                    )
                    .await?;
                let mut headers = Vec::new();
                for (k, v) in &stream.meta.metadata {
                    headers.push((k.clone(), v.clone()));
                }
                headers.push(("etag".into(), stream.meta.etag.clone()));
                headers.push(("content-length".into(), stream.content_length.to_string()));
                headers.push(("content-type".into(), stream.meta.content_type.clone()));
                headers.push(("accept-ranges".into(), "bytes".into()));
                headers.push((
                    "last-modified".into(),
                    httpdate::fmt_http_date(stream.meta.last_modified),
                ));
                if let Some(r) = stream.range {
                    headers.push((
                        "content-range".into(),
                        format!("bytes {}-{}/{}", r.start, r.end, stream.meta.size),
                    ));
                }
                if !stream.meta.cache_control.is_empty() {
                    headers.push(("cache-control".into(), stream.meta.cache_control.clone()));
                }
                let status = stream.status;
                Ok(S3Response {
                    status,
                    headers,
                    body: if head_only {
                        S3ResponseBody::Empty
                    } else {
                        S3ResponseBody::Stream(Box::new(stream))
                    },
                })
            }
            "PUT" => {
                let content_length = match req.header("content-length") {
                    Some(raw) => Some(
                        raw.parse::<u64>()
                            .map_err(|_| StorageError::BadRequest("invalid Content-Length".into()))?,
                    ),
                    None => None,
                };
                let sha_hdr = req
                    .header("x-amz-content-sha256")
                    .filter(|v| *v != SIGV4_UNSIGNED_PAYLOAD)
                    .map(str::to_string);
                let metadata =
                    retained_metadata(req.headers.iter().map(|(k, v)| (k.as_str(), v.as_str())));

                let meta = self
                    .store
                    .put_stream(
                        &bucket,
                        &key,
                        body,
                        PutOptions {
                            content_type: req.header("content-type").map(str::to_string),
                            cache_control: req.header("cache-control").map(str::to_string),
                            content_length,
                            if_match: req.header("if-match").map(str::to_string),
                            if_none_match: req.header("if-none-match").map(str::to_string),
                            expected_sha256_hex: sha_hdr,
                            expected_checksum_sha256_b64: req
                                .header("x-amz-checksum-sha256")
                                .map(str::to_string),
                            expected_content_md5_b64: req
                                .header("content-md5")
                                .map(str::to_string),
                            metadata,
                        },
                    )
                    .await?;
                Ok(S3Response {
                    status: 200,
                    headers: vec![("etag".into(), meta.etag)],
                    body: S3ResponseBody::Empty,
                })
            }
            "DELETE" => {
                self.store.delete(&bucket, &key).await?;
                Ok(S3Response {
                    status: 204,
                    headers: Vec::new(),
                    body: S3ResponseBody::Empty,
                })
            }
            _ => Err(StorageError::MethodNotAllowed),
        }
    }

    fn authorize_header(
        &self,
        req: &S3RequestHead,
        bucket: &str,
        key: &str,
        now: SystemTime,
    ) -> Result<(), StorageError> {
        let primary_ok = verify_header_request(
            &req.method,
            &req.url,
            &req.headers,
            &self.config.region,
            |id| {
                if id == self.config.credentials.access_key_id {
                    Some(self.config.credentials.secret_access_key.clone())
                } else {
                    None
                }
            },
            now,
        );
        if primary_ok.is_ok() {
            return Ok(());
        }
        if let Some((ref ro_creds, ref ro_buckets)) = self.config.read_only_credentials {
            let allowed_method = req.method.eq_ignore_ascii_case("HEAD")
                || (req.method.eq_ignore_ascii_case("GET") && !key.is_empty());
            if allowed_method && ro_buckets.iter().any(|b| b == bucket) {
                verify_header_request(
                    &req.method,
                    &req.url,
                    &req.headers,
                    &self.config.region,
                    |id| {
                        if id == ro_creds.access_key_id {
                            Some(ro_creds.secret_access_key.clone())
                        } else {
                            None
                        }
                    },
                    now,
                )?;
                return Ok(());
            }
        }
        Err(StorageError::Forbidden("SigV4 authorization failed".into()))
    }
}

fn parse_bucket_and_key(url: &Url, method: &str) -> Result<(String, String), StorageError> {
    let raw_path = url.path().strip_prefix('/').unwrap_or(url.path());
    let mut parts = raw_path.split('/');
    let raw_bucket = parts
        .next()
        .ok_or_else(|| StorageError::BadRequest("missing bucket".into()))?;
    let bucket = percent_decode_str(raw_bucket)
        .decode_utf8()
        .map_err(|_| StorageError::BadRequest("invalid bucket encoding".into()))?
        .into_owned();
    validate_bucket(&bucket)?;

    let mut key_parts = Vec::new();
    for seg in parts {
        let decoded = percent_decode_str(seg)
            .decode_utf8()
            .map_err(|_| StorageError::BadRequest("invalid key encoding".into()))?;
        if decoded.contains('/') {
            return Err(StorageError::InvalidKey("encoded slash in segment".into()));
        }
        key_parts.push(decoded.into_owned());
    }
    let key = key_parts.join("/");
    let is_list = method.eq_ignore_ascii_case("GET")
        && url.query_pairs().any(|(k, v)| k == "list-type" && v == "2");
    if key.is_empty() && key_parts.len() <= 1 && (is_list || (method.eq_ignore_ascii_case("HEAD") && url.query().is_none())) {
        return Ok((bucket, String::new()));
    }
    validate_key(&key)?;
    Ok((bucket, key))
}
