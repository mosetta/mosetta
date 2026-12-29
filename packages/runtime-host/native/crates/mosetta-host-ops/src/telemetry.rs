//! Separate event delivery and delegated reads. Neither adds the collector
//! to the general internal origin list or changes project URL validation.
use super::delegations::{header, matched};
use mosetta_host_api::{
    CallScope, CollectorRead, EngineError, HttpRequest, HttpResponseData, InvocationGrant,
};
use reqwest::{Client, Url, header::HeaderValue};
use std::{path::Path, sync::Arc, time::Duration};
use subtle::ConstantTimeEq;

const SECRET: &str = "x-mosetta-ingest-secret";
const PROJECT: &str = "x-mosetta-project-id";
const SERVICE: &str = "/__mosetta__/bindings/collector/";
const QUERY_BYTES: usize = 96 * 1024;
const RESULT_BYTES: usize = 4 * 1024 * 1024;
const MAX_BYTES: usize = 512 * 1024;

#[derive(Clone)]
pub struct TelemetryIngest {
    endpoint: String,
    palette: String,
    client: Client,
}

impl TelemetryIngest {
    /// The existing HTTP sink accepts a base URL or its complete /v1/server
    /// endpoint. Other URLs keep the standard public fetch policy.
    pub fn loopback(base: &str) -> Result<Option<Self>, EngineError> {
        Self::configured(base, None)
    }

    /// An operator-selected socket changes only the underlying connection.
    /// JS still addresses the same logical loopback origin. Never fall back to
    /// TCP or a public fetch when the operator requires a private socket.
    pub fn configured(base: &str, socket: Option<&Path>) -> Result<Option<Self>, EngineError> {
        let Some(origin) = Self::origin(base) else {
            if socket.is_some() {
                return Err(EngineError::Internal(
                    "MOSETTA_RT_TELEMETRY_SOCKET requires a loopback TELEMETRY_INGEST_URL".into(),
                ));
            }
            return Ok(None);
        };
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(2));
        #[cfg(unix)]
        let client = if let Some(path) = socket {
            if !path.is_absolute()
                || path.file_name() != Some("events.sock".as_ref())
                || path
                    .components()
                    .any(|c| c == std::path::Component::ParentDir)
            {
                return Err(EngineError::Internal(
                    "MOSETTA_RT_TELEMETRY_SOCKET requires an absolute path to events.sock".into(),
                ));
            }
            client.unix_socket(path.to_owned())
        } else {
            client
        };
        #[cfg(not(unix))]
        if socket.is_some() {
            return Err(EngineError::Internal(
                "MOSETTA_RT_TELEMETRY_SOCKET is unsupported on this platform".into(),
            ));
        }
        let client = client
            .build()
            .map_err(|_| EngineError::Internal("collector transport unavailable".into()))?;
        Ok(Some(Self {
            endpoint: format!("{origin}/v1/server"),
            palette: format!("{origin}/v1/palette/"),
            client,
        }))
    }

    fn origin(base: &str) -> Option<&str> {
        let base = base.trim_end_matches('/');
        let origin = base.strip_suffix("/v1/server").unwrap_or(base);
        let url = Url::parse(origin).ok()?;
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
            return None;
        }
        Some(origin)
    }

    pub(super) fn matches(&self, req: &HttpRequest) -> bool {
        req.url == self.endpoint || req.url.starts_with(&self.palette)
    }

    /// The direct parent must present an exact issued descriptor. An INVOKE
    /// target shortcut alone is insufficient even for the same worker.
    pub fn delegated_read(
        parent: &CallScope,
        target: &str,
        req: &HttpRequest,
    ) -> Option<Arc<CollectorRead>> {
        if parent.system
            || target != "sys:platform"
            || req.url != "https://cap.internal/__mosetta_rt_cap__/fetcher"
            || header(req, "x-mosetta-cap-kind")? != "CallerOutbound"
            || req.body.len() > QUERY_BYTES
            || parent.cancel.is_cancelled()
        {
            return None;
        }
        let cap = matched(&parent.delegations, target, req)?;
        let props = &cap["props"];
        let binding = &props["binding"];
        let project = binding["projectId"].as_str()?;
        if binding["palette"] != "@mosetta/telemetry"
            || project.is_empty()
            || project.trim() != project
            || parent.quota.as_deref() != Some(project)
            || !props["credential"].is_null()
            || !props["expiresAtMs"].is_null()
        {
            return None;
        }
        let url = Url::parse(header(req, "x-mosetta-cap-orig-url")?).ok()?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        let origin = url.origin().ascii_serialization();
        let destination = props["destinations"]
            .as_array()?
            .iter()
            .find(|d| d["origin"] == origin)?;
        if !destination["paths"].as_array()?.iter().any(|rule| {
            rule["path"] == SERVICE
                && rule["prefix"] == true
                && rule["methods"]
                    .as_array()
                    .is_some_and(|methods| methods.iter().any(|m| m == &req.method))
        }) {
            return None;
        }
        let op = url.path().strip_prefix(SERVICE)?;
        match (req.method.as_str(), op) {
            ("GET", "schema") if req.body.is_empty() && url.query().is_none() => {}
            ("GET", "pipeline")
                if req.body.is_empty()
                    && url.query_pairs().all(|(k, _)| matches!(&*k, "from" | "q")) => {}
            ("POST", "query") if url.query().is_none() => {}
            _ => return None,
        }
        let mut operation = op.to_owned();
        if let Some(q) = url.query().filter(|q| !q.is_empty()) {
            operation.push('?');
            operation.push_str(q);
        }
        Some(Arc::new(CollectorRead::new(
            project.to_owned(),
            operation,
            req.body.clone(),
        )))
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
        if !grant.is_system() || grant.spec().project_id != "sys:platform" {
            return Err(denied());
        }
        grant.check_binding("SECRETS")?;
        let token = header(&req, SECRET)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(denied)?;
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
        if req.url != self.endpoint {
            return self
                .read(req, grant, key, host.max_fetch_response_bytes)
                .await;
        }
        if grant.is_nested()
            || grant.scope().has_project_ancestor
            || req.method != "POST"
            || req.body.len() > MAX_BYTES
        {
            return Err(denied());
        }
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

    async fn read(
        &self,
        req: HttpRequest,
        grant: &InvocationGrant,
        key: HeaderValue,
        host_limit: usize,
    ) -> Result<HttpResponseData, EngineError> {
        let denied = || EngineError::CapabilityRevoked {
            reason: "collector read not granted".into(),
        };
        let read = grant.scope().collector_read.as_ref().ok_or_else(denied)?;
        if !grant.is_nested() || !grant.scope().has_project_ancestor {
            return Err(denied());
        }
        let operation = req.url.strip_prefix(&self.palette).ok_or_else(denied)?;
        let project = read
            .claim(
                header(&req, PROJECT).ok_or_else(denied)?,
                operation,
                &req.body,
            )
            .ok_or_else(denied)?;
        let builder = match (req.method.as_str(), operation.split('?').next()) {
            ("GET", Some("schema" | "pipeline")) if req.body.is_empty() => {
                self.client.get(&req.url)
            }
            ("POST", Some("query")) if req.body.len() <= QUERY_BYTES => {
                let value: serde_json::Value =
                    serde_json::from_slice(&req.body).map_err(|_| denied())?;
                if !value.is_object() || value.get("projectId").is_some() {
                    return Err(denied());
                }
                self.client.post(&req.url).body(req.body)
            }
            _ => return Err(denied()),
        };
        let failed = || EngineError::HostOpError("collector read failed".into());
        let mut response = builder
            .timeout(Duration::from_secs(15))
            .header(PROJECT, project)
            .header(SECRET, key)
            .header("content-type", "application/json")
            .send()
            .await
            .map_err(|_| failed())?;
        if response.status().is_redirection() {
            return Err(failed());
        }
        let limit = RESULT_BYTES
            .min(grant.scope().max_response_bytes)
            .min(host_limit);
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
            if body.len().saturating_add(chunk.len()) > limit {
                return Err(failed());
            }
            body.extend_from_slice(&chunk);
        }
        grant.check_active()?;
        Ok(HttpResponseData {
            status: response.status().as_u16(),
            headers: vec![
                ("content-type".into(), "application/json".into()),
                ("cache-control".into(), "no-store".into()),
            ],
            body,
        })
    }
}
