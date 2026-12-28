//! Read-only access to the single object owner on a private cluster link.
//! Never route a caller-provided URL, forward inbound headers or follow redirects.
use super::{EngineError, HostOpResponse, InvocationGrant, RealHostOpsConfig, BASE64_STD};
use base64::Engine as _;
use mosetta_storage::{
    sign_request, sigv4::rfc3986_encode, validate_bucket, validate_key, S3GatewayConfig,
    EMPTY_SHA256_HEX,
};
use reqwest::{header, Client, Method, StatusCode};
use serde_json::{json, Value};
use std::{
    net::SocketAddr,
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::Semaphore;

const HOST: &str = "rt-objects.internal";
const LIMIT: usize = 16 * 1024 * 1024;
fn unavailable() -> EngineError {
    EngineError::HostOpError("Primary object read unavailable".into())
}

pub struct PrimaryObjects {
    client: Client,
    peer: SocketAddr,
    auth: S3GatewayConfig,
    slots: Semaphore,
}
pub(crate) enum Read<'a> {
    Get(&'a str),
    Head(&'a str),
    List(&'a str, usize),
}
impl PrimaryObjects {
    pub fn new(peer: SocketAddr, auth: S3GatewayConfig) -> Result<Self, EngineError> {
        if peer.port() == 0
            || !(peer.ip().is_loopback()
                || matches!(peer.ip(),std::net::IpAddr::V4(a) if a.is_private()))
        {
            return Err(EngineError::Internal(
                "Object reader expects a private cluster address".into(),
            ));
        }
        let client = Client::builder()
            .http1_only()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| unavailable())?;
        Ok(Self {
            peer,
            client,
            auth,
            slots: Semaphore::new(16),
        })
    }

    pub async fn probe(&self, bucket: &str) -> bool {
        matches!(
            tokio::time::timeout(
                Duration::from_secs(2),
                self.request(bucket, Read::List("", 1))
            )
            .await,
            Ok(Ok(Value::Object(_)))
        )
    }

    pub(crate) async fn read(
        &self,
        cfg: &RealHostOpsConfig,
        grant: &InvocationGrant,
        bucket: &str,
        read: Read<'_>,
    ) -> Result<HostOpResponse, EngineError> {
        grant.check_binding("STORE")?;
        if !grant.is_system()
            || ![
                &cfg.code_bucket,
                &cfg.code_private_bucket,
                &cfg.cdn_bucket,
                &cfg.projects_bucket,
            ]
            .iter()
            .any(|b| b.as_str() == bucket)
        {
            return Err(EngineError::CapabilityRevoked {
                reason: "Object read outside system scope".into(),
            });
        }
        let ttl = grant.deadline().map_or(Duration::from_secs(8), |at| {
            at.saturating_duration_since(Instant::now())
        });
        let cancel = grant.cancel_token();
        let work = async {
            let _slot = self.slots.acquire().await.map_err(|_| unavailable())?;
            grant.check_active()?;
            self.request(bucket, read).await
        };
        let result = tokio::select! {
            biased;
            _=cancel.cancelled()=>return Err(EngineError::Cancelled),
            r=tokio::time::timeout(ttl,work)=>r.map_err(|_|unavailable())??,
        };
        grant.check_active()?;
        Ok(HostOpResponse::Json(result))
    }

    async fn request(&self, bucket: &str, op: Read<'_>) -> Result<Value, EngineError> {
        validate_bucket(bucket).map_err(|_| unavailable())?;
        let method = if matches!(op, Read::Head(_)) {
            Method::HEAD
        } else {
            Method::GET
        };
        let path = match op {
            Read::List(prefix, limit) => {
                if prefix.len() > 1024 {
                    return Err(unavailable());
                }
                format!(
                    "/{bucket}?list-type=2&prefix={}&max-keys={}",
                    rfc3986_encode(prefix),
                    if limit == 0 { 1000 } else { limit.min(1000) }
                )
            }
            Read::Get(key) | Read::Head(key) => {
                validate_key(key).map_err(|_| unavailable())?;
                format!(
                    "/{bucket}/{}",
                    key.split('/')
                        .map(rfc3986_encode)
                        .collect::<Vec<_>>()
                        .join("/")
                )
            }
        };
        let auth = sign_request(
            method.as_str(),
            &format!("http://{HOST}{path}"),
            &self.auth.credentials,
            &self.auth.region,
            EMPTY_SHA256_HEX,
            &Default::default(),
            SystemTime::now(),
        )
        .map_err(|_| unavailable())?;
        let mut res = self
            .client
            .request(method, format!("http://{}{path}", self.peer))
            .header(header::HOST, HOST)
            .header("x-amz-date", auth.x_amz_date)
            .header("x-amz-content-sha256", auth.x_amz_content_sha256)
            .header(header::AUTHORIZATION, auth.authorization)
            .send()
            .await
            .map_err(|_| unavailable())?;
        let list = matches!(op, Read::List(..));
        if !list && res.status() == StatusCode::NOT_FOUND {
            return Ok(json!({"found":false}));
        }
        if res.status() != StatusCode::OK {
            return Err(unavailable());
        }
        let val = |k| {
            res.headers()
                .get(k)
                .and_then(|x| x.to_str().ok())
                .map(str::to_owned)
        };
        let etag = val(header::ETAG);
        let content = val(header::CONTENT_TYPE);
        let length = val(header::CONTENT_LENGTH).and_then(|n| n.parse::<usize>().ok());
        if matches!(op, Read::Head(_)) {
            return Ok(
                json!({"found":true,"contentType":content,"etag":etag,"size":length.ok_or_else(unavailable)?}),
            );
        }
        if length.is_some_and(|n| n > LIMIT) {
            return Err(unavailable());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| unavailable())? {
            if chunk.len() > LIMIT - bytes.len() {
                return Err(unavailable());
            }
            bytes.extend_from_slice(&chunk);
        }
        if list {
            let page: Value = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
            if !page["items"].is_array() || !page["isTruncated"].is_boolean() {
                return Err(unavailable());
            }
            return Ok(page);
        }
        Ok(
            json!({"found":true,"body":String::from_utf8_lossy(&bytes),"bodyBase64":BASE64_STD.encode(&bytes),
             "contentType":content,"etag":etag,"size":bytes.len()}),
        )
    }
}
