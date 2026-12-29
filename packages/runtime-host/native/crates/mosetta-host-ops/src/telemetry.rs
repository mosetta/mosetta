//! One write-only local endpoint. This capability never adds the collector
//! to the general internal origin list or changes project URL validation.
use mosetta_host_api::{EngineError, HttpRequest, HttpResponseData, InvocationGrant};
use reqwest::{Client, Url, header::HeaderValue};
use std::time::Duration;
use subtle::ConstantTimeEq;

const SECRET: &str = "x-mosetta-ingest-secret";
const MAX_BYTES: usize = 512 * 1024;

#[derive(Clone)]
pub struct TelemetryIngest {
    endpoint: String,
    client: Client,
}

impl TelemetryIngest {
    /// The existing HTTP sink accepts a base URL or its complete /v1/server
    /// endpoint. Other URLs keep the standard public fetch policy.
    pub fn loopback(base: &str) -> Result<Option<Self>, EngineError> {
        let base = base.trim_end_matches('/');
        let origin = base.strip_suffix("/v1/server").unwrap_or(base);
        let Ok(url) = Url::parse(origin) else {
            return Ok(None);
        };
        if url.scheme() != "http"
            || !url
                .host_str()
                .is_some_and(|h| matches!(h, "127.0.0.1" | "[::1]"))
            || !matches!(url.port(), Some(1..))
            || url.as_str() != format!("{origin}/")
            || url.path() != "/"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Ok(None);
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(2))
            .build()
            .map_err(|_| EngineError::Internal("collector transport unavailable".into()))?;
        Ok(Some(Self {
            endpoint: format!("{origin}/v1/server"),
            client,
        }))
    }

    pub(super) fn matches(&self, req: &HttpRequest) -> bool {
        req.url == self.endpoint
    }

    pub(super) async fn send(
        &self,
        req: HttpRequest,
        grant: &InvocationGrant,
        host: &super::RealHostOps,
    ) -> Result<HttpResponseData, EngineError> {
        let denied = || EngineError::CapabilityRevoked {
            reason: "collector operation not granted".into(),
        };
        if !grant.is_system()
            || grant.spec().project_id != "sys:platform"
            || grant.is_nested()
            || grant.scope().has_project_ancestor
            || req.method != "POST"
            || req.body.len() > MAX_BYTES
        {
            return Err(denied());
        }
        grant.check_binding("SECRETS")?;
        let mut tokens = req
            .headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case(SECRET));
        let (_, token) = tokens.next().ok_or_else(denied)?;
        if tokens.next().is_some() || token.trim().is_empty() {
            return Err(denied());
        }
        // Recheck the live grant's secret, without holding the map lock across I/O.
        let valid = host
            .secrets
            .get(&(
                grant.spec().project_id.clone(),
                "TELEMETRY_INGEST_SECRET".into(),
            ))
            .is_some_and(|key| bool::from(key.as_bytes().ct_eq(token.as_bytes())));
        if !valid {
            return Err(denied());
        }
        let mut key = HeaderValue::from_str(token).map_err(|_| denied())?;
        key.set_sensitive(true);
        let failed = || EngineError::HostOpError("collector delivery failed".into());
        let response = self
            .client
            .post(&self.endpoint)
            .header(SECRET, key)
            .header("content-type", "application/json; charset=utf-8")
            .body(req.body)
            .send()
            .await
            .map_err(|_| failed())?;
        if response.status().is_redirection() {
            return Err(failed());
        }
        Ok(HttpResponseData {
            status: response.status().as_u16(),
            headers: Vec::new(),
            body: Vec::new(),
        })
    }
}
