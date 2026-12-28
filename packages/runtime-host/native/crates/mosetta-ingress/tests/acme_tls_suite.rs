use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use dashmap::DashMap;
use http::{Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto;
use mosetta_host_api::{
    ExecutionLimits, HostOps, HttpResponseData, InvocationRequest, MockEngine, MockHostOps,
    ModuleGraph,
};
use mosetta_ingress::{
    AcmeConfig, AcmeManager, AcmeMode, IngressConfig, IngressServer, IngressState,
    StaticModuleResolver, SystemRole, bind_tls_listeners,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use parking_lot::Mutex;
use rcgen::{
    BasicConstraints, Certificate, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa,
    KeyPair, PublicKeyData, SignatureAlgorithm,
};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::convert::Infallible;
use std::io::Cursor;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tempfile::TempDir;
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsConnector;
use tokio_util::sync::CancellationToken;

// ---------------------------------------------------------------------------
// Built-in Mock Cloudflare DNS API v4 server
// ---------------------------------------------------------------------------

struct MockCloudflareDns {
    expected_token: String,
    zones: HashMap<String, String>,
    txt_records: DashMap<String, (String, String, tokio::time::Instant)>, // id -> (name, content, visible_at)
    created_count: AtomicU64,
    deleted_count: AtomicU64,
    addr: SocketAddr,
    shutdown: CancellationToken,
}

impl MockCloudflareDns {
    async fn start(expected_token: &str, zone_name: &str) -> Arc<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shutdown = CancellationToken::new();
        let mut zones = HashMap::new();
        zones.insert(zone_name.to_string(), "zone-mosetta-1".to_string());
        let state = Arc::new(Self {
            expected_token: expected_token.to_string(),
            zones,
            txt_records: DashMap::new(),
            created_count: AtomicU64::new(0),
            deleted_count: AtomicU64::new(0),
            addr,
            shutdown: shutdown.clone(),
        });
        let srv = state.clone();
        tokio::spawn(async move {
            loop {
                let res = tokio::select! {
                    _ = shutdown.cancelled() => break,
                    r = listener.accept() => r,
                };
                let Ok((stream, _)) = res else { continue };
                let st = srv.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let s = st.clone();
                        async move { Ok::<_, Infallible>(s.handle(req).await) }
                    });
                    let _ = auto::Builder::new(TokioExecutor::new())
                        .serve_connection(io, svc)
                        .await;
                });
            }
        });
        state
    }

    fn base_url(&self) -> String {
        format!("http://{}/client/v4", self.addr)
    }

    fn has_txt(&self, name: &str, expected_content: &str) -> bool {
        self.txt_records.iter().any(|e| {
            let (record, value, visible_at) = e.value();
            record == name
                && value == expected_content
                && tokio::time::Instant::now() >= *visible_at
        })
    }

    async fn handle(&self, req: Request<Incoming>) -> Response<Full<Bytes>> {
        let auth = req
            .headers()
            .get(http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth != format!("Bearer {}", self.expected_token) {
            return json_resp(StatusCode::UNAUTHORIZED, json!({ "success": false }));
        }
        let method = req.method().clone();
        let path = req.uri().path().to_string();
        let query = req.uri().query().unwrap_or("").to_string();

        if method == Method::GET && path == "/client/v4/zones" {
            let zone_name = url::form_urlencoded::parse(query.as_bytes())
                .find(|(k, _)| k == "name")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default();
            if let Some(id) = self.zones.get(&zone_name) {
                return json_resp(
                    StatusCode::OK,
                    json!({ "success": true, "result": [{ "id": id, "name": zone_name }] }),
                );
            }
            return json_resp(StatusCode::OK, json!({ "success": true, "result": [] }));
        }

        if method == Method::POST && path.ends_with("/dns_records") {
            let body = req.into_body().collect().await.unwrap().to_bytes();
            let val: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
            let name = val["name"].as_str().unwrap_or("").to_string();
            let content = val["content"].as_str().unwrap_or("").to_string();
            let id = format!(
                "rec-{}",
                self.created_count.fetch_add(1, Ordering::Relaxed) + 1
            );
            // The API returns success immediately, but the CA sees the record later.
            let visible_at = tokio::time::Instant::now() + Duration::from_millis(100);
            self.txt_records
                .insert(id.clone(), (name, content, visible_at));
            return json_resp(
                StatusCode::OK,
                json!({ "success": true, "result": { "id": id } }),
            );
        }

        if method == Method::DELETE && path.contains("/dns_records/") {
            if let Some(id) = path.rsplit('/').next()
                && self.txt_records.remove(id).is_some()
            {
                self.deleted_count.fetch_add(1, Ordering::Relaxed);
            }
            return json_resp(StatusCode::OK, json!({ "success": true, "result": {} }));
        }

        json_resp(StatusCode::NOT_FOUND, json!({ "success": false }))
    }
}

// ---------------------------------------------------------------------------
// Built-in RFC 8555 ACME Mock Server (supports real HTTP-01 + DNS-01 verification)
// ---------------------------------------------------------------------------

struct MockOrder {
    domain: String,
    token: String,
    authz_status: String,
    order_status: String,
    cert_pem: Option<Vec<u8>>,
}

struct MockAcmeServer {
    ca_cert: Certificate,
    ca_key: KeyPair,
    ca_pem: Vec<u8>,
    addr: SocketAddr,
    http01_port: Option<u16>,
    cf_dns: Option<Arc<MockCloudflareDns>>,
    issue_delay: Duration,
    account_thumbprints: Mutex<HashMap<String, String>>,
    orders: Mutex<HashMap<String, MockOrder>>,
    orders_created: AtomicU64,
    challenges_verified: AtomicU64,
    shutdown: CancellationToken,
}

impl MockAcmeServer {
    async fn start(
        http01_port: Option<u16>,
        cf_dns: Option<Arc<MockCloudflareDns>>,
        issue_delay: Duration,
    ) -> Arc<Self> {
        let mut ca_params = CertificateParams::default();
        ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca_params
            .distinguished_name
            .push(DnType::CommonName, "Mock ACME Test Root CA");
        let ca_key = KeyPair::generate().unwrap();
        let ca_cert = ca_params.self_signed(&ca_key).unwrap();
        let ca_pem = ca_cert.pem().into_bytes();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shutdown = CancellationToken::new();

        let state = Arc::new(Self {
            ca_cert,
            ca_key,
            ca_pem,
            addr,
            http01_port,
            cf_dns,
            issue_delay,
            account_thumbprints: Mutex::new(HashMap::new()),
            orders: Mutex::new(HashMap::new()),
            orders_created: AtomicU64::new(0),
            challenges_verified: AtomicU64::new(0),
            shutdown: shutdown.clone(),
        });

        let srv = state.clone();
        tokio::spawn(async move {
            loop {
                let res = tokio::select! {
                    _ = shutdown.cancelled() => break,
                    r = listener.accept() => r,
                };
                let Ok((stream, _)) = res else { continue };
                let st = srv.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let s = st.clone();
                        async move { Ok::<_, Infallible>(s.handle(req).await) }
                    });
                    let _ = auto::Builder::new(TokioExecutor::new())
                        .serve_connection(io, svc)
                        .await;
                });
            }
        });
        state
    }

    fn directory_url(&self) -> String {
        format!("http://{}/directory", self.addr)
    }

    fn base(&self) -> String {
        format!("http://{}", self.addr)
    }

    async fn handle(&self, req: Request<Incoming>) -> Response<Full<Bytes>> {
        let method = req.method().clone();
        let path = req.uri().path().to_string();
        let base = self.base();

        if method == Method::GET && path == "/directory" {
            return acme_json(
                StatusCode::OK,
                None,
                json!({
                    "newNonce": format!("{base}/new-nonce"),
                    "newAccount": format!("{base}/new-account"),
                    "newOrder": format!("{base}/new-order"),
                }),
            );
        }

        if method == Method::HEAD && path == "/new-nonce" {
            return Response::builder()
                .status(StatusCode::OK)
                .header("replay-nonce", format!("nonce-{}", uuid::Uuid::new_v4()))
                .body(Full::new(Bytes::new()))
                .unwrap();
        }

        let raw_body = req.into_body().collect().await.unwrap().to_bytes();
        let jws: serde_json::Value = serde_json::from_slice(&raw_body).unwrap_or_default();
        let protected_bytes = URL_SAFE_NO_PAD
            .decode(jws["protected"].as_str().unwrap_or(""))
            .unwrap_or_default();
        let protected: serde_json::Value =
            serde_json::from_slice(&protected_bytes).unwrap_or_default();
        let payload_str = jws["payload"].as_str().unwrap_or("");
        let payload: serde_json::Value = if payload_str.is_empty() {
            serde_json::Value::Null
        } else {
            let pbytes = URL_SAFE_NO_PAD.decode(payload_str).unwrap_or_default();
            serde_json::from_slice(&pbytes).unwrap_or_default()
        };

        if path == "/new-account" {
            let jwk = &protected["jwk"];
            let canonical = format!(
                r#"{{"crv":"{}","kty":"{}","x":"{}","y":"{}"}}"#,
                jwk["crv"].as_str().unwrap_or(""),
                jwk["kty"].as_str().unwrap_or(""),
                jwk["x"].as_str().unwrap_or(""),
                jwk["y"].as_str().unwrap_or(""),
            );
            let thumbprint = URL_SAFE_NO_PAD.encode(Sha256::digest(canonical.as_bytes()));
            let acct_url = format!("{base}/account/1");
            self.account_thumbprints
                .lock()
                .insert(acct_url.clone(), thumbprint);
            return acme_json(
                StatusCode::CREATED,
                Some(&acct_url),
                json!({ "status": "valid" }),
            );
        }

        if path == "/new-order" {
            if !self.issue_delay.is_zero() {
                tokio::time::sleep(self.issue_delay).await;
            }
            let domain = payload["identifiers"][0]["value"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let id = format!("ord-{}", self.orders_created.fetch_add(1, Ordering::Relaxed) + 1);
            let token = format!("tok-{}", uuid::Uuid::new_v4().simple());
            self.orders.lock().insert(
                id.clone(),
                MockOrder {
                    domain: domain.clone(),
                    token,
                    authz_status: "pending".to_string(),
                    order_status: "pending".to_string(),
                    cert_pem: None,
                },
            );
            let order_url = format!("{base}/order/{id}");
            return acme_json(
                StatusCode::CREATED,
                Some(&order_url),
                json!({
                    "status": "pending",
                    "identifiers": [{ "type": "dns", "value": domain }],
                    "authorizations": [format!("{base}/authz/{id}")],
                    "finalize": format!("{base}/finalize/{id}"),
                }),
            );
        }

        if let Some(id) = path.strip_prefix("/authz/") {
            let orders = self.orders.lock();
            let Some(ord) = orders.get(id) else {
                return acme_json(StatusCode::NOT_FOUND, None, json!({}));
            };
            let ident_val = ord.domain.trim_start_matches("*.").to_string();
            return acme_json(
                StatusCode::OK,
                None,
                json!({
                    "status": ord.authz_status,
                    "identifier": { "type": "dns", "value": ident_val },
                    "challenges": [
                        {
                            "type": "http-01",
                            "url": format!("{base}/challenge/http/{id}"),
                            "token": ord.token,
                            "status": ord.authz_status,
                        },
                        {
                            "type": "dns-01",
                            "url": format!("{base}/challenge/dns/{id}"),
                            "token": ord.token,
                            "status": ord.authz_status,
                        }
                    ]
                }),
            );
        }

        if let Some(id) = path.strip_prefix("/challenge/http/") {
            let kid = protected["kid"].as_str().unwrap_or("").to_string();
            let thumb = self
                .account_thumbprints
                .lock()
                .get(&kid)
                .cloned()
                .unwrap_or_default();
            let token = {
                let orders = self.orders.lock();
                orders.get(id).map(|o| o.token.clone()).unwrap_or_default()
            };
            let expected = format!("{token}.{thumb}");
            // ACTUALLY fetch HTTP-01 challenge from the ingress `:80` listener!
            let port = self.http01_port.expect("http01_port configured for HTTP-01 test");
            let url = format!("http://127.0.0.1:{port}/.well-known/acme-challenge/{token}");
            let fetched = reqwest::get(&url)
                .await
                .ok()
                .filter(|r| r.status().is_success());
            let body_ok = match fetched {
                Some(r) => r.text().await.unwrap_or_default() == expected,
                None => false,
            };
            let mut orders = self.orders.lock();
            if let Some(ord) = orders.get_mut(id) {
                if body_ok {
                    ord.authz_status = "valid".to_string();
                    ord.order_status = "ready".to_string();
                    self.challenges_verified.fetch_add(1, Ordering::Relaxed);
                } else {
                    ord.authz_status = "invalid".to_string();
                }
            }
            return acme_json(StatusCode::OK, None, json!({ "status": if body_ok { "valid" } else { "invalid" } }));
        }

        if let Some(id) = path.strip_prefix("/challenge/dns/") {
            let kid = protected["kid"].as_str().unwrap_or("").to_string();
            let thumb = self
                .account_thumbprints
                .lock()
                .get(&kid)
                .cloned()
                .unwrap_or_default();
            let (domain, token) = {
                let orders = self.orders.lock();
                orders
                    .get(id)
                    .map(|o| (o.domain.clone(), o.token.clone()))
                    .unwrap_or_default()
            };
            let key_auth = format!("{token}.{thumb}");
            let expected_txt = URL_SAFE_NO_PAD.encode(Sha256::digest(key_auth.as_bytes()));
            let txt_name = format!("_acme-challenge.{}", domain.trim_start_matches("*."));
            let dns_ok = self
                .cf_dns
                .as_ref()
                .map(|cf| cf.has_txt(&txt_name, &expected_txt))
                .unwrap_or(false);
            let mut orders = self.orders.lock();
            if let Some(ord) = orders.get_mut(id) {
                if dns_ok {
                    ord.authz_status = "valid".to_string();
                    ord.order_status = "ready".to_string();
                    self.challenges_verified.fetch_add(1, Ordering::Relaxed);
                } else {
                    ord.authz_status = "invalid".to_string();
                }
            }
            return acme_json(StatusCode::OK, None, json!({ "status": if dns_ok { "valid" } else { "invalid" } }));
        }

        if let Some(id) = path.strip_prefix("/finalize/") {
            let csr_b64 = payload["csr"].as_str().unwrap_or("");
            let csr_der = URL_SAFE_NO_PAD.decode(csr_b64).unwrap_or_default();
            let raw_pub_key = extract_csr_pubkey_bytes(&csr_der).expect("valid PKCS#10 CSR DER");
            let domain = {
                let orders = self.orders.lock();
                orders.get(id).map(|o| o.domain.clone()).unwrap_or_default()
            };
            let mut cert_params = CertificateParams::new(vec![domain.clone()]).unwrap();
            cert_params.distinguished_name.push(DnType::CommonName, &domain);
            cert_params
                .extended_key_usages
                .push(ExtendedKeyUsagePurpose::ServerAuth);
            let leaf_pub = CsrEcdsaP256PubKey(raw_pub_key);
            let leaf_cert = cert_params
                .signed_by(&leaf_pub, &self.ca_cert, &self.ca_key)
                .expect("sign leaf CSR");
            let mut chain = leaf_cert.pem().into_bytes();
            if !chain.ends_with(b"\n") {
                chain.push(b'\n');
            }
            chain.extend_from_slice(&self.ca_pem);

            let mut orders = self.orders.lock();
            if let Some(ord) = orders.get_mut(id) {
                ord.cert_pem = Some(chain);
                ord.order_status = "valid".to_string();
            }
            return acme_json(
                StatusCode::OK,
                None,
                json!({
                    "status": "valid",
                    "certificate": format!("{base}/cert/{id}"),
                }),
            );
        }

        if let Some(id) = path.strip_prefix("/order/") {
            let orders = self.orders.lock();
            let Some(ord) = orders.get(id) else {
                return acme_json(StatusCode::NOT_FOUND, None, json!({}));
            };
            return acme_json(
                StatusCode::OK,
                None,
                json!({
                    "status": ord.order_status,
                    "certificate": format!("{base}/cert/{id}"),
                }),
            );
        }

        if let Some(id) = path.strip_prefix("/cert/") {
            let orders = self.orders.lock();
            let pem = orders
                .get(id)
                .and_then(|o| o.cert_pem.clone())
                .unwrap_or_default();
            return Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "application/pem-certificate-chain")
                .header("replay-nonce", format!("nonce-{}", uuid::Uuid::new_v4()))
                .body(Full::new(Bytes::from(pem)))
                .unwrap();
        }

        acme_json(StatusCode::NOT_FOUND, None, json!({}))
    }
}

struct CsrEcdsaP256PubKey(Vec<u8>);

impl PublicKeyData for CsrEcdsaP256PubKey {
    fn der_bytes(&self) -> &[u8] {
        &self.0
    }

    fn algorithm(&self) -> &SignatureAlgorithm {
        &rcgen::PKCS_ECDSA_P256_SHA256
    }
}

fn read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let &tag = input.first()?;
    let &len_byte = input.get(1)?;
    let (len, hdr_len) = if len_byte & 0x80 == 0 {
        (len_byte as usize, 2usize)
    } else {
        let n = (len_byte & 0x7F) as usize;
        if n == 0 || n > 4 || input.len() < 2 + n {
            return None;
        }
        let mut len = 0usize;
        for &b in &input[2..2 + n] {
            len = (len << 8) | (b as usize);
        }
        (len, 2 + n)
    };
    let end = hdr_len.checked_add(len)?;
    if end > input.len() {
        return None;
    }
    Some((tag, &input[hdr_len..end], &input[end..]))
}

/// Extract the raw uncompressed ECDSA public key bytes from a PKCS#10 DER CSR.
fn extract_csr_pubkey_bytes(csr_der: &[u8]) -> Option<Vec<u8>> {
    let (0x30, csr_body, _) = read_tlv(csr_der)? else {
        return None;
    };
    let (0x30, info, _) = read_tlv(csr_body)? else {
        return None;
    };
    let (_, _, after_ver) = read_tlv(info)?;
    let (_, _, after_subj) = read_tlv(after_ver)?;
    let (0x30, spki, _) = read_tlv(after_subj)? else {
        return None;
    };
    let (_, _, after_alg) = read_tlv(spki)?;
    let (0x03, bitstring, _) = read_tlv(after_alg)? else {
        return None;
    };
    // First byte of ASN.1 BIT STRING is unused-bits count (0)
    Some(bitstring.get(1..)?.to_vec())
}

fn json_resp(status: StatusCode, val: serde_json::Value) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(val.to_string())))
        .unwrap()
}

fn acme_json(
    status: StatusCode,
    location: Option<&str>,
    val: serde_json::Value,
) -> Response<Full<Bytes>> {
    let mut b = Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("replay-nonce", format!("nonce-{}", uuid::Uuid::new_v4()));
    if let Some(loc) = location {
        b = b.header("location", loc);
    }
    b.body(Full::new(Bytes::from(val.to_string()))).unwrap()
}

// ---------------------------------------------------------------------------
// Test fixture helpers
// ---------------------------------------------------------------------------

async fn build_test_ingress_state(tmp: &TempDir) -> (Arc<IngressState>, Arc<SqlEngine>) {
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(tmp.path().join("sql"))).unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE projects (id TEXT PRIMARY KEY, subdomain TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 1);
             CREATE TABLE project_domains (domain TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL);
             INSERT INTO projects VALUES ('p-alpha', 'alpha', 'active', 'shared', 1);
             INSERT INTO projects VALUES ('p-beta', 'beta', 'active', 'shared', 1);
             INSERT INTO projects VALUES ('p-susp', 'suspended', 'suspended', 'shared', 1);
             INSERT INTO project_domains VALUES ('custom.example.test', 'p-alpha', 'verified');",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();

    let storage = ObjectStore::open(ObjectStoreConfig::new(tmp.path().join("storage"))).unwrap();
    let mock_engine = MockEngine::with_handler(Arc::new(
        |req: &InvocationRequest, _host: &Arc<dyn HostOps>| {
            let url = req.request.url.clone();
            Box::pin(async move {
                Ok(HttpResponseData {
                    status: 200,
                    headers: vec![("content-type".into(), "text/plain".into())],
                    body: format!("served:{url}").into_bytes(),
                })
            })
        },
    ));
    let orch = Orchestrator::new(
        Arc::new(mock_engine),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = StaticModuleResolver::new();
    let sys_mod = Arc::new(ModuleGraph::single_esm("sys:platform", 1, "index.mjs", "export default {}"));
    let prj_mod = Arc::new(ModuleGraph::single_esm("prj:default", 1, "index.mjs", "export default {}"));
    resolver.register_system(SystemRole::Platform, sys_mod, ExecutionLimits::default());
    resolver.set_default_project_module(prj_mod);

    let cfg = IngressConfig {
        platform_domain: "mosetta.link".to_string(),
        projects_domain: "sites.mosetta.link".to_string(),
        ..IngressConfig::default()
    };
    let state = IngressState::new(cfg, sql.clone(), storage, orch, resolver);
    (state, sql)
}

fn build_tls_client_config(root_ca_pem: &[u8], alpn: Vec<Vec<u8>>) -> Arc<ClientConfig> {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut roots = RootCertStore::empty();
    let mut cur = Cursor::new(root_ca_pem);
    for cert in rustls_pemfile::certs(&mut cur) {
        roots.add(cert.unwrap()).unwrap();
    }
    let mut cfg = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    cfg.alpn_protocols = alpn;
    Arc::new(cfg)
}

async fn tls_h2_get(
    addr: SocketAddr,
    sni: &str,
    path: &str,
    client_cfg: Arc<ClientConfig>,
) -> Result<(StatusCode, String, Option<Vec<u8>>), String> {
    let tcp = TcpStream::connect(addr).await.map_err(|e| e.to_string())?;
    let connector = TlsConnector::from(client_cfg);
    let server_name = ServerName::try_from(sni.to_string()).map_err(|e| e.to_string())?;
    let tls = connector
        .connect(server_name, tcp)
        .await
        .map_err(|e| e.to_string())?;
    let negotiated_alpn = tls.get_ref().1.alpn_protocol().map(|b| b.to_vec());

    let io = TokioIo::new(tls);
    let (mut sender, conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .handshake(io)
        .await
        .map_err(|e| e.to_string())?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let req = Request::builder()
        .method(Method::GET)
        .uri(format!("https://{sni}{path}"))
        .body(Full::new(Bytes::new()))
        .unwrap();
    let resp = sender.send_request(req).await.map_err(|e| e.to_string())?;
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    Ok((status, String::from_utf8_lossy(&bytes).into_owned(), negotiated_alpn))
}

// ---------------------------------------------------------------------------
// Integration Tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn acme_http01_issuance_port80_redirect_tls13_h2_and_encrypted_sql_persistence() {
    let tmp = TempDir::new().unwrap();
    let (state, sql) = build_test_ingress_state(&tmp).await;

    // Bind port-80 redirect/HTTP-01 listener first using a preliminary AcmeManager, or
    // bind an ephemeral TCP port via `bind_tls_listeners` after starting MockAcmeServer:
    // Reserve an ephemeral port for `:80` challenge responder first.
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http80_addr = probe.local_addr().unwrap();
    drop(probe);

    let mock_acme = MockAcmeServer::start(Some(http80_addr.port()), None, Duration::ZERO).await;
    let enc_key = [0x42u8; 32];

    let acme_cfg = AcmeConfig {
        mode: AcmeMode::Http01,
        directory_url: mock_acme.directory_url(),
        contact_email: Some("ops@mosetta.link".to_string()),
        persist_in_sql: true,
        certs_dir: Some(tmp.path().join("certs")),
        encryption_key: Some(enc_key),
        challenge_poll_interval: Duration::from_millis(10),
        ..AcmeConfig::default()
    };
    let acme = AcmeManager::new(acme_cfg.clone(), Some(sql.clone())).unwrap();
    acme.init_storage().await.unwrap();
    state.set_acme_manager(acme.clone());

    let tls_running = bind_tls_listeners(
        "127.0.0.1:0".parse().unwrap(),
        Some(http80_addr),
        state.clone(),
        acme.clone(),
    )
    .await
    .unwrap();

    // 1. Port `:80` non-challenge path must return 308 Permanent Redirect to HTTPS
    let client_no_redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let redir = client_no_redirect
        .get(format!("http://{http80_addr}/hello?x=1"))
        .header("host", "platform.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(redir.status(), reqwest::StatusCode::PERMANENT_REDIRECT);
    assert_eq!(
        redir.headers().get("location").unwrap().to_str().unwrap(),
        "https://platform.mosetta.link/hello?x=1"
    );

    // 2. Real TLS 1.3 + HTTP/2 (h2 ALPN) handshake triggers real RFC 8555 HTTP-01 challenge
    let tls_client_cfg =
        build_tls_client_config(&mock_acme.ca_pem, vec![b"h2".to_vec(), b"http/1.1".to_vec()]);
    let (status, body, alpn) = tls_h2_get(
        tls_running.https_addr,
        "platform.mosetta.link",
        "/ping",
        tls_client_cfg.clone(),
    )
    .await
    .expect("HTTPS HTTP-01 handshake must succeed");
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("https://platform.mosetta.link/ping"), "body={body}");
    assert_eq!(alpn.as_deref(), Some(b"h2".as_slice()), "expected HTTP/2 ALPN negotiation");
    assert_eq!(mock_acme.orders_created.load(Ordering::Relaxed), 1);
    assert_eq!(mock_acme.challenges_verified.load(Ordering::Relaxed), 1);

    // 3. Verify private key in `registry.sqlite` is AES-256-GCM encrypted (no plaintext PEM!)
    let qr = sql
        .query_prepared(
            "registry",
            PreparedSql::new(
                "SELECT key_pem_enc FROM vps_tls_certificates WHERE domain = ?",
                vec![SqlValue::Text("platform.mosetta.link".into())],
            ),
            QueryPriority::High,
        )
        .await
        .unwrap();
    let SqlValue::Blob(ref sealed) = qr.rows[0][0] else {
        panic!("expected blob");
    };
    assert!(sealed.starts_with(b"MENC1"), "private key must use encrypted envelope");
    assert!(
        !String::from_utf8_lossy(sealed).contains("BEGIN PRIVATE KEY"),
        "plaintext private key must never be stored when encryption_key is set"
    );

    // 4. Restarted AcmeManager reloads cert directly from `registry.sqlite` with 0 new ACME orders
    let acme2 = AcmeManager::new(acme_cfg, Some(sql.clone())).unwrap();
    acme2.init_storage().await.unwrap();
    let cert2 = acme2
        .resolve_for_sni("platform.mosetta.link", &state.registry)
        .await
        .unwrap();
    assert_eq!(cert2.domain, "platform.mosetta.link");
    assert_eq!(acme2.metrics().orders_started, 0);
    assert_eq!(mock_acme.orders_created.load(Ordering::Relaxed), 1);

    tls_running.shutdown().await;
    mock_acme.shutdown.cancel();
}

#[tokio::test]
async fn acme_cloudflare_dns01_wildcard_issuance_reuses_wildcard_and_cleans_up_txt() {
    let tmp = TempDir::new().unwrap();
    let (state, sql) = build_test_ingress_state(&tmp).await;

    let cf_dns = MockCloudflareDns::start("cf-secret-token-123", "mosetta.link").await;
    let mock_acme = MockAcmeServer::start(None, Some(cf_dns.clone()), Duration::ZERO).await;

    assert!(AcmeConfig::default().dns_propagation_delay >= Duration::from_secs(15));
    let acme_cfg = AcmeConfig {
        dns_propagation_delay: Duration::from_millis(120),
        mode: AcmeMode::CloudflareDns01 {
            api_token: "cf-secret-token-123".to_string(),
            api_base: cf_dns.base_url(),
            wildcard_base_domain: Some("sites.mosetta.link".to_string()),
        },
        directory_url: mock_acme.directory_url(),
        challenge_poll_interval: Duration::from_millis(10),
        ..AcmeConfig::default()
    };
    let acme = AcmeManager::new(acme_cfg, Some(sql)).unwrap();
    acme.init_storage().await.unwrap();

    let tls_running = bind_tls_listeners(
        "127.0.0.1:0".parse().unwrap(),
        None,
        state.clone(),
        acme.clone(),
    )
    .await
    .unwrap();

    let tls_client_cfg = build_tls_client_config(&mock_acme.ca_pem, vec![b"h2".to_vec()]);

    // 1. First project subdomain triggers wildcard `*.sites.mosetta.link` via Cloudflare DNS-01
    let (st1, body1, _) = tls_h2_get(
        tls_running.https_addr,
        "alpha.sites.mosetta.link",
        "/home",
        tls_client_cfg.clone(),
    )
    .await
    .expect("alpha wildcard TLS must succeed");
    assert_eq!(st1, StatusCode::OK);
    assert!(body1.contains("alpha.sites.mosetta.link/home"));
    assert_eq!(mock_acme.orders_created.load(Ordering::Relaxed), 1);
    assert_eq!(mock_acme.challenges_verified.load(Ordering::Relaxed), 1);
    assert_eq!(cf_dns.created_count.load(Ordering::Relaxed), 1);
    assert_eq!(
        cf_dns.deleted_count.load(Ordering::Relaxed),
        1,
        "DNS-01 TXT record must be cleaned up after validation"
    );

    // 2. Second active project subdomain reuses the cached wildcard cert with 0 new ACME orders!
    let (st2, body2, _) = tls_h2_get(
        tls_running.https_addr,
        "beta.sites.mosetta.link",
        "/about",
        tls_client_cfg.clone(),
    )
    .await
    .expect("beta wildcard TLS must succeed");
    assert_eq!(st2, StatusCode::OK);
    assert!(body2.contains("beta.sites.mosetta.link/about"));
    assert_eq!(
        mock_acme.orders_created.load(Ordering::Relaxed),
        1,
        "wildcard cert must serve sibling project subdomains without a new ACME order"
    );

    // 3. Suspended project under the SAME wildcard domain is STILL rejected fail-closed!
    let susp_res = tls_h2_get(
        tls_running.https_addr,
        "suspended.sites.mosetta.link",
        "/",
        tls_client_cfg,
    )
    .await;
    assert!(
        susp_res.is_err(),
        "suspended project must be rejected fail-closed even when wildcard cert is cached"
    );

    tls_running.shutdown().await;
    mock_acme.shutdown.cancel();
    cf_dns.shutdown.cancel();
}

#[tokio::test]
async fn acme_50_way_singleflight_and_fail_closed_unknown_domain_zero_acme_orders() {
    let tmp = TempDir::new().unwrap();
    let (state, sql) = build_test_ingress_state(&tmp).await;

    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http80_addr = probe.local_addr().unwrap();
    drop(probe);

    // 80ms simulated ACME latency so all 50 simultaneous handshakes overlap inside singleflight!
    let mock_acme =
        MockAcmeServer::start(Some(http80_addr.port()), None, Duration::from_millis(80)).await;

    let acme_cfg = AcmeConfig {
        mode: AcmeMode::Http01,
        directory_url: mock_acme.directory_url(),
        challenge_poll_interval: Duration::from_millis(10),
        ..AcmeConfig::default()
    };
    let acme = AcmeManager::new(acme_cfg, Some(sql)).unwrap();
    acme.init_storage().await.unwrap();

    let tls_running = bind_tls_listeners(
        "127.0.0.1:0".parse().unwrap(),
        Some(http80_addr),
        state.clone(),
        acme.clone(),
    )
    .await
    .unwrap();

    let tls_client_cfg = build_tls_client_config(&mock_acme.ca_pem, vec![b"h2".to_vec()]);

    // 1. Fail-closed BEFORE any ACME call: unknown + suspended domains must trigger 0 ACME orders!
    for bad_host in ["unknown.attacker.invalid", "suspended.sites.mosetta.link"] {
        let res = tls_h2_get(tls_running.https_addr, bad_host, "/", tls_client_cfg.clone()).await;
        assert!(res.is_err(), "denied domain {bad_host} must fail TLS handshake");
    }
    assert_eq!(
        mock_acme.orders_created.load(Ordering::Relaxed),
        0,
        "fail-closed rejection must NEVER issue an ACME order"
    );
    assert_eq!(acme.metrics().denied_unregistered, 2);

    // 2. 50 concurrent TLS handshakes for verified custom domain -> strictly 1 ACME order!
    let mut handles = Vec::with_capacity(50);
    for idx in 0..50 {
        let addr = tls_running.https_addr;
        let cfg = tls_client_cfg.clone();
        handles.push(tokio::spawn(async move {
            let (st, _, _) =
                tls_h2_get(addr, "custom.example.test", &format!("/req/{idx}"), cfg)
                    .await
                    .expect("singleflight handshake must succeed");
            assert_eq!(st, StatusCode::OK);
        }));
    }
    for h in handles {
        h.await.unwrap();
    }

    assert_eq!(
        mock_acme.orders_created.load(Ordering::Relaxed),
        1,
        "50 concurrent handshakes for one domain must coalesce into strictly 1 ACME order"
    );
    let m = acme.metrics();
    assert_eq!(m.orders_succeeded, 1);
    assert!(
        m.singleflight_coalesced + m.cache_hits >= 49,
        "expected >= 49 coalesced/cached handshakes, got {m:?}"
    );

    tls_running.shutdown().await;
    mock_acme.shutdown.cancel();
}

#[tokio::test]
async fn acme_local_ca_mode_and_auto_renewal_of_expiring_certificate() {
    let tmp = TempDir::new().unwrap();
    let (state, sql) = build_test_ingress_state(&tmp).await;

    // Local CA with 20s cert lifetime and 30s renew_before -> immediately eligible for renewal
    let acme_cfg = AcmeConfig {
        mode: AcmeMode::LocalCa,
        local_ca_cert_ttl: Duration::from_secs(20),
        renew_before: Duration::from_secs(30),
        renewal_check_interval: Duration::from_secs(3600),
        ..AcmeConfig::default()
    };
    let acme = AcmeManager::new(acme_cfg, Some(sql)).unwrap();
    acme.init_storage().await.unwrap();
    let ca_pem = acme.local_ca_cert_pem().expect("Local CA PEM").to_vec();

    let tls_running = bind_tls_listeners(
        "127.0.0.1:0".parse().unwrap(),
        None,
        state.clone(),
        acme.clone(),
    )
    .await
    .unwrap();

    // Also verify plain IngressServer health endpoint exposes ACME metrics when attached
    state.set_acme_manager(acme.clone());
    let plain_running = IngressServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        "127.0.0.1:0".parse().unwrap(),
        state.clone(),
    )
    .await
    .unwrap();

    let tls_client_cfg = build_tls_client_config(&ca_pem, vec![b"h2".to_vec()]);
    let (st, body, _) = tls_h2_get(
        tls_running.https_addr,
        "alpha.sites.mosetta.link",
        "/local-ca",
        tls_client_cfg.clone(),
    )
    .await
    .expect("Local CA TLS handshake must succeed");
    assert_eq!(st, StatusCode::OK);
    assert!(body.contains("alpha.sites.mosetta.link/local-ca"));
    assert_eq!(acme.metrics().orders_succeeded, 1);

    // Trigger proactive renewal sweep -> expiring cert is renewed cleanly!
    let renewed = acme.renew_expiring_now(Some(&state.registry)).await;
    assert_eq!(renewed, 1);
    let m = acme.metrics();
    assert_eq!(m.orders_succeeded, 2);
    assert_eq!(m.renewals_succeeded, 1);

    // Verify internal health reports ACME metrics deterministically before the next
    // handshake (which may spawn an async background renewal because local_ca_cert_ttl < renew_before)
    let health = reqwest::get(format!(
        "http://{}/__mosetta_vps_health__",
        plain_running.internal_addr
    ))
    .await
    .unwrap();
    assert_eq!(health.status(), reqwest::StatusCode::OK);
    let health_json: serde_json::Value =
        serde_json::from_slice(&health.bytes().await.unwrap()).unwrap();
    assert_eq!(health_json["acme"]["orders_succeeded"], 2);
    assert_eq!(health_json["acme"]["renewals_succeeded"], 1);

    // Subsequent TLS request succeeds seamlessly with renewed cert
    let (st2, _, _) = tls_h2_get(
        tls_running.https_addr,
        "alpha.sites.mosetta.link",
        "/after-renew",
        tls_client_cfg,
    )
    .await
    .unwrap();
    assert_eq!(st2, StatusCode::OK);

    plain_running.shutdown().await;
    tls_running.shutdown().await;
}

#[tokio::test]
async fn acme_cert_resolver_trait_backoff_and_rate_limit_protection() {
    use mosetta_ingress::{AcmeCertResolver, AcmeError, build_acme_server_config};

    let tmp = TempDir::new().unwrap();
    let (state, sql) = build_test_ingress_state(&tmp).await;

    // 1. Verify `AcmeCertResolver` implements `rustls::server::ResolvesServerCert` and builds ALPN h2 ServerConfig
    let local_acme = AcmeManager::new(
        AcmeConfig {
            mode: AcmeMode::LocalCa,
            ..AcmeConfig::default()
        },
        Some(sql.clone()),
    )
    .unwrap();
    local_acme.init_storage().await.unwrap();
    let resolver = Arc::new(AcmeCertResolver::new(local_acme.clone(), state.registry.clone()));
    let server_cfg = build_acme_server_config(resolver).unwrap();
    assert_eq!(
        server_cfg.alpn_protocols,
        vec![b"h2".to_vec(), b"http/1.1".to_vec()]
    );

    // 2. Verify exponential backoff on failing ACME directory + global order rate limit
    let failing_acme = AcmeManager::new(
        AcmeConfig {
            mode: AcmeMode::Http01,
            directory_url: "http://127.0.0.1:1/unreachable-directory".to_string(),
            initial_backoff: Duration::from_secs(30),
            max_backoff: Duration::from_secs(60),
            max_orders_per_window: 2,
            rate_limit_window: Duration::from_secs(60),
            ..AcmeConfig::default()
        },
        Some(sql),
    )
    .unwrap();
    failing_acme.init_storage().await.unwrap();

    // First attempt fails against unreachable ACME server -> triggers per-domain backoff
    let err1 = failing_acme
        .resolve_for_sni("platform.mosetta.link", &state.registry)
        .await
        .err()
        .expect("unreachable ACME directory must error");
    assert!(matches!(err1, AcmeError::Protocol(_)));

    // Second immediate attempt for same domain is rejected immediately by backoff (0 extra network calls!)
    let err2 = failing_acme
        .resolve_for_sni("platform.mosetta.link", &state.registry)
        .await
        .err()
        .expect("backoff must reject immediate retry");
    assert!(matches!(err2, AcmeError::InBackoff { .. }), "got {err2:?}");
    assert_eq!(failing_acme.metrics().backoff_rejected, 1);

    // Trigger 2nd allowed domain (hits rate limit ceiling of 2 orders/window), then 3rd domain is rate-limited
    let _ = failing_acme
        .resolve_for_sni("alpha.sites.mosetta.link", &state.registry)
        .await;
    let err3 = failing_acme
        .resolve_for_sni("beta.sites.mosetta.link", &state.registry)
        .await
        .err()
        .expect("3rd order in window must be rate-limited");
    assert!(matches!(err3, AcmeError::RateLimited), "got {err3:?}");
    assert_eq!(failing_acme.metrics().rate_limited, 1);
}
