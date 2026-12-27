use flate2::Compression as GzipCompression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use http::header::{HeaderName, HeaderValue};
use http::{Request, Response, StatusCode};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto;
use mosetta_host_api::{
    BodyStream, EngineStats, ExecutionLimits, HostOps, HttpResponseHead, InvocationRequest,
    InvocationResponse, JsEngine, MockEngine, MockHostOps, ModuleGraph, ResponseBody,
};
use mosetta_ingress::{
    CompressionConfig, EdgeCacheConfig, IngressBody, IngressConfig, IngressServer, IngressState,
    RateLimitConfig, StaticModuleResolver, SystemRole, parse_upstream_routes,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue};
use mosetta_storage::{
    ObjectStore, ObjectStoreConfig, PutOptions, SqlMutableObjects, WriteMutableObject,
};
use serde_json::json;
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::future::Future;
use std::io::{Cursor, Read, Write};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

async fn init_registry_schema(sql: &SqlEngine) {
    let stmts = [
        "CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            subdomain TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            mode TEXT NOT NULL,
            ready INTEGER NOT NULL DEFAULT 1
        )",
        "CREATE TABLE IF NOT EXISTS project_domains (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            domain TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL
        )",
    ];
    for s in stmts {
        sql.query_prepared("registry", PreparedSql::new(s, vec![]), QueryPriority::High)
            .await
            .unwrap();
    }
}

async fn insert_project(sql: &SqlEngine, id: &str, subdomain: &str) {
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "INSERT OR REPLACE INTO projects (id, subdomain, status, mode, ready) VALUES (?, ?, 'active', 'shared', 1)",
            vec![SqlValue::Text(id.into()), SqlValue::Text(subdomain.into())],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
}

fn base_config() -> IngressConfig {
    IngressConfig {
        platform_domain: "mosetta.link".into(),
        projects_domain: "sites.mosetta.link".into(),
        rate_limit: RateLimitConfig {
            enabled: false,
            ..RateLimitConfig::default()
        },
        edge_cache: EdgeCacheConfig {
            enabled: true,
            ..EdgeCacheConfig::default()
        },
        compression: CompressionConfig::default(),
        ..IngressConfig::default()
    }
}

fn decompress(encoding: &str, data: &[u8]) -> Vec<u8> {
    match encoding {
        "zstd" => zstd::stream::decode_all(Cursor::new(data)).expect("valid zstd payload"),
        "br" => {
            let mut out = Vec::new();
            brotli::BrotliDecompress(&mut Cursor::new(data), &mut out)
                .expect("valid brotli payload");
            out
        }
        "gzip" => {
            let mut dec = GzDecoder::new(data);
            let mut out = Vec::new();
            dec.read_to_end(&mut out).expect("valid gzip payload");
            out
        }
        other => panic!("unexpected Content-Encoding: {other}"),
    }
}

fn sample_js_bundle() -> Vec<u8> {
    let mut s = String::with_capacity(20_000);
    s.push_str("// Mosetta Workbench bundle\n");
    for i in 0..160 {
        s.push_str(&format!(
            "export function renderTileComponent_{i}(props, ctx) {{ const state = ctx.useStore('tile-{i}'); return {{ id: 'tile-{i}', title: props.title || 'Default Tile Title', visible: Boolean(state && state.enabled), items: [1, 2, 3, 4, 5] }}; }}\n"
        ));
    }
    s.into_bytes()
}

fn sample_css_bundle() -> Vec<u8> {
    let mut s = String::with_capacity(14_000);
    for i in 0..140 {
        s.push_str(&format!(
            ".mosetta-workbench-panel-{i} {{ display: flex; flex-direction: column; padding: 12px 16px; border: 1px solid rgba(15, 23, 42, 0.12); background-color: #ffffff; color: #0f172a; border-radius: 8px; }}\n"
        ));
    }
    s.into_bytes()
}

fn sample_svg() -> Vec<u8> {
    let mut s = String::from("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 800 600\">");
    for i in 0..40 {
        s.push_str(&format!(
            "<rect x=\"{}\" y=\"{}\" width=\"18\" height=\"18\" rx=\"4\" fill=\"#2563eb\" opacity=\"0.85\"/>",
            i * 20,
            (i % 10) * 20
        ));
    }
    s.push_str("</svg>");
    s.into_bytes()
}

/// Custom streaming `JsEngine` for testing live SSE (zero-buffer) alongside standard responses.
struct SseAwareEngine {
    render_count: Arc<AtomicUsize>,
    sse_release_rx: Arc<tokio::sync::Mutex<Option<oneshot::Receiver<()>>>>,
}

impl JsEngine for SseAwareEngine {
    fn name(&self) -> &'static str {
        "sse-aware-test"
    }

    fn invoke(
        &self,
        request: InvocationRequest,
        _host_ops: Arc<dyn HostOps>,
    ) -> Pin<Box<dyn Future<Output = Result<InvocationResponse, mosetta_host_api::EngineError>> + Send>>
    {
        let render_count = self.render_count.clone();
        let sse_release_rx = self.sse_release_rx.clone();
        Box::pin(async move {
            let parsed = url::Url::parse(&request.request.url).unwrap();
            let path = parsed.path().to_string();

            if path == "/events" {
                let (tx, rx) = mpsc::channel(8);
                let gate = sse_release_rx.lock().await.take();
                tokio::spawn(async move {
                    // Make SSE chunks large (> 1 KiB) to prove MIME exclusion, not size exclusion!
                    let chunk1 = format!("data: {}\n\n", "sse-live-event-1-".repeat(80));
                    let _ = tx.send(Ok(chunk1.into_bytes())).await;
                    if let Some(g) = gate {
                        let _ = tokio::time::timeout(Duration::from_secs(5), g).await;
                    }
                    let chunk2 = format!("data: {}\n\n", "sse-live-event-2-".repeat(80));
                    let _ = tx.send(Ok(chunk2.into_bytes())).await;
                });
                let (comp_tx, comp_rx) = oneshot::channel();
                let _ = comp_tx.send(Ok(mosetta_host_api::InvocationStats::default()));
                return Ok(InvocationResponse {
                    head: HttpResponseHead {
                        status: 200,
                        headers: vec![
                            ("content-type".into(), "text/event-stream; charset=utf-8".into()),
                            ("cache-control".into(), "no-cache".into()),
                        ],
                    },
                    body: ResponseBody::Stream(BodyStream::new(rx, CancellationToken::new())),
                    completion: comp_rx,
                });
            }

            let count = render_count.fetch_add(1, Ordering::SeqCst) + 1;
            let (status, headers, body) = match path.as_str() {
                "/204" => (204, vec![], Vec::new()),
                "/precompressed" => {
                    let raw = format!("precompressed-body-{}", "hello-world-".repeat(120));
                    let mut enc = GzEncoder::new(Vec::new(), GzipCompression::fast());
                    enc.write_all(raw.as_bytes()).unwrap();
                    let gz = enc.finish().unwrap();
                    (
                        200,
                        vec![
                            ("content-type".into(), "application/json".into()),
                            ("content-encoding".into(), "gzip".into()),
                        ],
                        gz,
                    )
                }
                "/no-transform" => (
                    200,
                    vec![
                        ("content-type".into(), "text/plain; charset=utf-8".into()),
                        ("cache-control".into(), "public, no-transform".into()),
                    ],
                    "do-not-transform-".repeat(100).into_bytes(),
                ),
                "/vary-existing" => (
                    200,
                    vec![
                        ("content-type".into(), "application/json".into()),
                        ("vary".into(), "Origin, Accept-Encoding".into()),
                    ],
                    serde_json::to_vec(&json!({
                        "items": (0..50).map(|i| json!({"id": i, "name": format!("page-{i}"), "slug": format!("/page-{i}")})).collect::<Vec<_>>()
                    }))
                    .unwrap(),
                ),
                "/vary-star" => (
                    200,
                    vec![
                        ("content-type".into(), "application/json".into()),
                        ("vary".into(), "*".into()),
                    ],
                    serde_json::to_vec(&json!({
                        "items": (0..50).map(|i| json!({"id": i, "label": "star-vary-item"})).collect::<Vec<_>>()
                    }))
                    .unwrap(),
                ),
                "/__mosetta__/listPages" => (
                    200,
                    vec![
                        ("content-type".into(), "application/json; charset=utf-8".into()),
                        ("etag".into(), "\"api-pages-v1\"".into()),
                        ("vary".into(), "Origin".into()),
                    ],
                    serde_json::to_vec(&json!({
                        "pages": (0..80).map(|i| json!({
                            "id": format!("page-{i}"),
                            "title": format!("Documentation Page {i}"),
                            "path": format!("/docs/section-{}/page-{i}", i % 5),
                            "published": true
                        })).collect::<Vec<_>>()
                    }))
                    .unwrap(),
                ),
                "/manifest.webmanifest" => (
                    200,
                    vec![("content-type".into(), "application/manifest+json".into())],
                    serde_json::to_vec(&json!({
                        "name": "Mosetta Workbench Progressive Web Application",
                        "short_name": "Mosetta",
                        "icons": (0..30).map(|i| json!({"src": format!("/icon-{i}.png"), "sizes": "512x512", "type": "image/png"})).collect::<Vec<_>>()
                    }))
                    .unwrap(),
                ),
                _ => {
                    // SSR HTML with existing Vary header and cacheable Cache-Control
                    let mut html = format!("<!doctype html><html><head><title>SSR Render {count}</title></head><body>");
                    for i in 0..80 {
                        html.push_str(&format!(
                            "<section class=\"mosetta-section\" data-idx=\"{i}\"><h2>Heading {i}</h2><p>Server-side rendered Mosetta content block with repeated markup for realistic HTML compression.</p></section>"
                        ));
                    }
                    html.push_str("</body></html>");
                    (
                        200,
                        vec![
                            ("content-type".into(), "text/html; charset=utf-8".into()),
                            ("cache-control".into(), "public, max-age=120".into()),
                            ("vary".into(), "Origin, Accept-Language".into()),
                        ],
                        html.into_bytes(),
                    )
                }
            };

            let (comp_tx, comp_rx) = oneshot::channel();
            let _ = comp_tx.send(Ok(mosetta_host_api::InvocationStats::default()));
            let body_enum = if body.is_empty() {
                ResponseBody::Empty
            } else {
                ResponseBody::Bytes(body)
            };
            Ok(InvocationResponse {
                head: HttpResponseHead { status, headers },
                body: body_enum,
                completion: comp_rx,
            })
        })
    }

    fn evict_module(&self, _module_id: &str, _version: Option<u64>) {}

    fn stats(&self) -> EngineStats {
        EngineStats {
            total_invocations: self.render_count.load(Ordering::SeqCst) as u64,
            ..EngineStats::default()
        }
    }

    fn shutdown(&self) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(async {})
    }
}

#[tokio::test]
async fn code_static_js_css_compress_zstd_br_gzip_etag_304_head_and_zero_cpu_cache() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    init_registry_schema(&sql).await;

    let js_bytes = sample_js_bundle();
    let css_bytes = sample_css_bundle();
    let svg_bytes = sample_svg();

    let js_meta = storage
        .put_bytes(
            "code",
            "projects/demo/assets/workbench.abc123.js",
            &js_bytes,
            PutOptions {
                content_type: Some("application/javascript; charset=utf-8".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    let css_meta = storage
        .put_bytes(
            "code",
            "projects/demo/assets/dockview.def456.css",
            &css_bytes,
            PutOptions {
                content_type: Some("text/css; charset=utf-8".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    storage
        .put_bytes(
            "cdn",
            "icons/logo.svg",
            &svg_bytes,
            PutOptions {
                content_type: Some("image/svg+xml".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();

    // Large SQL mutable pointer (`index.json` > 512 B, `no-cache`)
    let mutables = SqlMutableObjects::new(sql.clone(), "registry");
    let mutable_json = serde_json::to_vec(&json!({
        "revision": 42,
        "chunks": (0..60).map(|i| format!("projects/demo/assets/chunk-{i}.js")).collect::<Vec<_>>()
    }))
    .unwrap();
    assert!(mutable_json.len() > 1024);
    let mutable_written = mutables
        .write(
            "code",
            "projects/demo/index.json",
            WriteMutableObject {
                body: Some(mutable_json.clone()),
                content_type: Some("application/json; charset=utf-8".into()),
                cache_control: Some("no-cache".into()),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    let mutable_base_etag = mutable_written.etag.unwrap();

    let mock_engine = Arc::new(MockEngine::new());
    let orch = Orchestrator::new(
        mock_engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let state = IngressState::new(
        base_config(),
        sql.clone(),
        storage.clone(),
        orch.clone(),
        StaticModuleResolver::new(),
    );
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let internal = format!("http://{}", server.internal_addr);
    let client = reqwest::Client::new();

    // 1. Test zstd, br, gzip negotiation & compression ratio > 2.5x on JS & CSS
    let mut etags_by_enc: BTreeMap<&str, String> = BTreeMap::new();
    let mut compressed_len_by_enc: BTreeMap<&str, usize> = BTreeMap::new();

    for (accept, expected_enc) in [
        ("gzip, deflate, br, zstd", "zstd"),
        ("gzip, deflate, br", "br"),
        ("gzip, deflate", "gzip"),
    ] {
        // JS asset
        let resp = client
            .get(format!("{base}/projects/demo/assets/workbench.abc123.js"))
            .header("host", "code.mosetta.link")
            .header("accept-encoding", accept)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        assert_eq!(
            resp.headers().get("content-encoding").unwrap(),
            expected_enc,
            "Accept-Encoding '{accept}' should negotiate '{expected_enc}'"
        );
        assert_eq!(resp.headers().get("vary").unwrap(), "Accept-Encoding");
        assert_eq!(
            resp.headers().get("cache-control").unwrap(),
            "public, max-age=31536000, immutable"
        );
        let etag = resp.headers().get("etag").unwrap().to_str().unwrap().to_string();
        assert!(
            etag.ends_with(&format!("-{expected_enc}\"")),
            "ETag '{etag}' must include encoding suffix '-{expected_enc}'"
        );
        let declared_len: usize = resp
            .headers()
            .get("content-length")
            .unwrap()
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        let body = resp.bytes().await.unwrap();
        assert_eq!(body.len(), declared_len);

        let ratio = js_bytes.len() as f64 / body.len() as f64;
        assert!(
            ratio > 2.5,
            "JS {expected_enc} compression ratio {ratio:.2}x must exceed 2.5x ({} -> {})",
            js_bytes.len(),
            body.len()
        );
        let decoded = decompress(expected_enc, &body);
        assert_eq!(decoded, js_bytes, "JS {expected_enc} round-trip mismatch");

        etags_by_enc.insert(expected_enc, etag);
        compressed_len_by_enc.insert(expected_enc, body.len());

        // CSS asset
        let css_resp = client
            .get(format!("{base}/projects/demo/assets/dockview.def456.css"))
            .header("host", "code.mosetta.link")
            .header("accept-encoding", accept)
            .send()
            .await
            .unwrap();
        assert_eq!(css_resp.status(), 200);
        assert_eq!(css_resp.headers().get("content-encoding").unwrap(), expected_enc);
        assert_eq!(css_resp.headers().get("vary").unwrap(), "Accept-Encoding");
        let css_etag = css_resp.headers().get("etag").unwrap().to_str().unwrap().to_string();
        assert!(css_etag.ends_with(&format!("-{expected_enc}\"")));
        assert_ne!(css_etag, css_meta.etag);
        let css_body = css_resp.bytes().await.unwrap();
        let css_ratio = css_bytes.len() as f64 / css_body.len() as f64;
        assert!(
            css_ratio > 2.5,
            "CSS {expected_enc} compression ratio {css_ratio:.2}x must exceed 2.5x"
        );
        assert_eq!(decompress(expected_enc, &css_body), css_bytes);
    }

    // 2. Q-weights, x-gzip alias, wildcard with q=0 exclusion
    let q_resp = client
        .get(format!("{base}/projects/demo/assets/workbench.abc123.js"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "zstd;q=0.2, br;q=0.9, gzip;q=0.5")
        .send()
        .await
        .unwrap();
    assert_eq!(q_resp.headers().get("content-encoding").unwrap(), "br");

    let wc_resp = client
        .get(format!("{base}/projects/demo/assets/workbench.abc123.js"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "zstd;q=0, *")
        .send()
        .await
        .unwrap();
    assert_eq!(wc_resp.headers().get("content-encoding").unwrap(), "br");

    let xgzip_resp = client
        .get(format!("{base}/projects/demo/assets/workbench.abc123.js"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "x-gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(xgzip_resp.headers().get("content-encoding").unwrap(), "gzip");

    // 3. Repeated request for immutable JS MUST hit the Zero-CPU compression cache!
    let stats_before = state.compressor.stats();
    let hit_resp = client
        .get(format!("{base}/projects/demo/assets/workbench.abc123.js"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "zstd")
        .send()
        .await
        .unwrap();
    assert_eq!(hit_resp.status(), 200);
    assert_eq!(hit_resp.headers().get("content-encoding").unwrap(), "zstd");
    assert_eq!(decompress("zstd", &hit_resp.bytes().await.unwrap()), js_bytes);

    let stats_after = state.compressor.stats();
    assert!(
        stats_after.compression_cache_hits > stats_before.compression_cache_hits,
        "expected immutable cache hit to increment compression_cache_hits (before={}, after={})",
        stats_before.compression_cache_hits,
        stats_after.compression_cache_hits
    );
    assert_eq!(
        stats_after.compression_cache_misses, stats_before.compression_cache_misses,
        "cache hit must not trigger re-compression miss"
    );

    // Verify /__mosetta_vps_health__ exposes compression_cache_hits > 0
    let health_bytes = client
        .get(format!("{internal}/__mosetta_vps_health__"))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let health: serde_json::Value = serde_json::from_slice(&health_bytes).unwrap();
    assert!(
        health["compression"]["compression_cache_hits"].as_u64().unwrap() > 0,
        "health endpoint must expose compression_cache_hits > 0: {health}"
    );

    // 4. Conditional If-None-Match -> 304 Not Modified per encoding AND cross-encoding isolation
    for enc in ["zstd", "br", "gzip"] {
        let etag = &etags_by_enc[enc];
        let r304 = client
            .get(format!("{base}/projects/demo/assets/workbench.abc123.js"))
            .header("host", "code.mosetta.link")
            .header("accept-encoding", enc)
            .header("if-none-match", etag)
            .send()
            .await
            .unwrap();
        assert_eq!(r304.status(), 304, "expected 304 for {enc} with matching ETag {etag}");
        assert_eq!(r304.headers().get("etag").unwrap(), etag.as_str());
        assert_eq!(r304.headers().get("vary").unwrap(), "Accept-Encoding");
        assert!(r304.bytes().await.unwrap().is_empty());
    }

    // Cross-encoding ETag mismatch: sending `-br` ETag with `Accept-Encoding: gzip` MUST NOT 304!
    let cross = client
        .get(format!("{base}/projects/demo/assets/workbench.abc123.js"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "gzip")
        .header("if-none-match", &etags_by_enc["br"])
        .send()
        .await
        .unwrap();
    assert_eq!(cross.status(), 200);
    assert_eq!(cross.headers().get("content-encoding").unwrap(), "gzip");
    assert_eq!(cross.headers().get("etag").unwrap(), etags_by_enc["gzip"].as_str());

    // Identity ETag -> 304 when no Accept-Encoding
    let id_304 = client
        .get(format!("{base}/projects/demo/assets/workbench.abc123.js"))
        .header("host", "code.mosetta.link")
        .header("if-none-match", &js_meta.etag)
        .send()
        .await
        .unwrap();
    assert_eq!(id_304.status(), 304);
    assert_eq!(id_304.headers().get("etag").unwrap(), js_meta.etag.as_str());
    assert_eq!(id_304.headers().get("vary").unwrap(), "Accept-Encoding");

    // 5. HEAD requests return identical headers (Content-Encoding, Content-Length, ETag, Vary) and empty body
    for enc in ["zstd", "br", "gzip"] {
        let head = client
            .head(format!("{base}/projects/demo/assets/workbench.abc123.js"))
            .header("host", "code.mosetta.link")
            .header("accept-encoding", enc)
            .send()
            .await
            .unwrap();
        assert_eq!(head.status(), 200);
        assert_eq!(head.headers().get("content-encoding").unwrap(), enc);
        assert_eq!(head.headers().get("etag").unwrap(), etags_by_enc[enc].as_str());
        assert_eq!(head.headers().get("vary").unwrap(), "Accept-Encoding");
        let cl: usize = head
            .headers()
            .get("content-length")
            .unwrap()
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(cl, compressed_len_by_enc[enc]);
        assert!(head.bytes().await.unwrap().is_empty());
    }

    // 6. image/svg+xml on cdn.* compresses
    let svg_resp = client
        .get(format!("{base}/icons/logo.svg"))
        .header("host", "cdn.mosetta.link")
        .header("accept-encoding", "br")
        .send()
        .await
        .unwrap();
    assert_eq!(svg_resp.status(), 200);
    assert_eq!(svg_resp.headers().get("content-encoding").unwrap(), "br");
    assert_eq!(decompress("br", &svg_resp.bytes().await.unwrap()), svg_bytes);

    // 7. SQL mutable JSON pointer (`index.json`) compresses dynamically with variant ETag + 304
    let mut_resp = client
        .get(format!("{base}/projects/demo/index.json"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "br")
        .send()
        .await
        .unwrap();
    assert_eq!(mut_resp.status(), 200);
    assert_eq!(mut_resp.headers().get("content-encoding").unwrap(), "br");
    assert_eq!(mut_resp.headers().get("vary").unwrap(), "Accept-Encoding");
    let mut_br_etag = mut_resp.headers().get("etag").unwrap().to_str().unwrap().to_string();
    assert_ne!(mut_br_etag, mutable_base_etag);
    assert!(mut_br_etag.ends_with("-br\""));
    assert_eq!(decompress("br", &mut_resp.bytes().await.unwrap()), mutable_json);

    let mut_304 = client
        .get(format!("{base}/projects/demo/index.json"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "br")
        .header("if-none-match", &mut_br_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(mut_304.status(), 304);
    assert_eq!(mut_304.headers().get("etag").unwrap(), mut_br_etag.as_str());

    // Zero V8 invocations for all code.*/cdn.* static requests!
    assert_eq!(mock_engine.stats().total_invocations, 0);

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn dynamic_ssr_html_edge_cache_api_json_vary_merge_and_head() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    init_registry_schema(&sql).await;
    insert_project(&sql, "p-blog", "blog").await;

    let render_count = Arc::new(AtomicUsize::new(0));
    let (_sse_tx, sse_rx) = oneshot::channel();
    let engine = Arc::new(SseAwareEngine {
        render_count: render_count.clone(),
        sse_release_rx: Arc::new(tokio::sync::Mutex::new(Some(sse_rx))),
    });
    let orch = Orchestrator::new(
        engine,
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = StaticModuleResolver::new();
    resolver.register_project(
        "p-blog",
        "blog",
        Arc::new(ModuleGraph::single_esm("prj:p-blog:blog", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );
    resolver.register_system(
        SystemRole::Api,
        Arc::new(ModuleGraph::single_esm("sys:api", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );

    let state = IngressState::new(base_config(), sql.clone(), storage, orch.clone(), resolver);
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let client = reqwest::Client::new();

    // 1. SSR HTML MISS -> compressed with zstd, Vary merged without duplicates!
    let r1 = client
        .get(format!("{base}/article-1"))
        .header("host", "blog.sites.mosetta.link")
        .header("accept-encoding", "gzip, br, zstd")
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 200);
    assert_eq!(r1.headers().get("x-mosetta-edge-cache").unwrap(), "MISS");
    assert_eq!(r1.headers().get("content-encoding").unwrap(), "zstd");
    assert_eq!(
        r1.headers().get("vary").unwrap(),
        "Origin, Accept-Language, Accept-Encoding"
    );
    let etag_zstd = r1.headers().get("etag").unwrap().to_str().unwrap().to_string();
    assert!(etag_zstd.ends_with("-zstd\""));
    let body_zstd = r1.bytes().await.unwrap();
    let html_plain = decompress("zstd", &body_zstd);
    let html_str = String::from_utf8(html_plain.clone()).unwrap();
    assert!(html_str.contains("SSR Render 1"));
    assert!(html_plain.len() as f64 / body_zstd.len() as f64 > 2.5);
    assert_eq!(render_count.load(Ordering::SeqCst), 1);

    // 2. SSR HTML EdgeCache HIT served in br (zero second V8 render!)
    let r2 = client
        .get(format!("{base}/article-1"))
        .header("host", "blog.sites.mosetta.link")
        .header("accept-encoding", "br")
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 200);
    assert_eq!(r2.headers().get("x-mosetta-edge-cache").unwrap(), "HIT");
    assert_eq!(r2.headers().get("content-encoding").unwrap(), "br");
    assert_eq!(
        r2.headers().get("vary").unwrap(),
        "Origin, Accept-Language, Accept-Encoding"
    );
    let etag_br = r2.headers().get("etag").unwrap().to_str().unwrap().to_string();
    assert!(etag_br.ends_with("-br\""));
    assert_ne!(etag_br, etag_zstd);
    let body_br = r2.bytes().await.unwrap();
    assert_eq!(decompress("br", &body_br), html_plain);
    assert_eq!(render_count.load(Ordering::SeqCst), 1);

    // 3. EdgeCache HIT conditional 304 with matching br ETag, and 200 with mismatched zstd ETag
    let r304 = client
        .get(format!("{base}/article-1"))
        .header("host", "blog.sites.mosetta.link")
        .header("accept-encoding", "br")
        .header("if-none-match", &etag_br)
        .send()
        .await
        .unwrap();
    assert_eq!(r304.status(), 304);
    assert_eq!(r304.headers().get("x-mosetta-edge-cache").unwrap(), "HIT");
    assert_eq!(r304.headers().get("etag").unwrap(), etag_br.as_str());
    assert_eq!(
        r304.headers().get("vary").unwrap(),
        "Origin, Accept-Language, Accept-Encoding"
    );

    let r_mismatch = client
        .get(format!("{base}/article-1"))
        .header("host", "blog.sites.mosetta.link")
        .header("accept-encoding", "br")
        .header("if-none-match", &etag_zstd)
        .send()
        .await
        .unwrap();
    assert_eq!(r_mismatch.status(), 200);
    assert_eq!(r_mismatch.headers().get("content-encoding").unwrap(), "br");
    assert_eq!(render_count.load(Ordering::SeqCst), 1);

    // 4. HEAD on EdgeCache HIT returns compressed Content-Length + Content-Encoding + empty body
    let head_hit = client
        .head(format!("{base}/article-1"))
        .header("host", "blog.sites.mosetta.link")
        .header("accept-encoding", "br")
        .send()
        .await
        .unwrap();
    assert_eq!(head_hit.status(), 200);
    assert_eq!(head_hit.headers().get("content-encoding").unwrap(), "br");
    assert_eq!(
        head_hit.headers().get("content-length").unwrap(),
        &body_br.len().to_string()
    );
    assert!(head_hit.bytes().await.unwrap().is_empty());

    // 5. API JSON (`/__mosetta__/listPages`) compresses + merges Vary + ETag + 304 + HEAD
    let api_resp = client
        .get(format!("{base}/__mosetta__/listPages"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(api_resp.status(), 200);
    assert_eq!(api_resp.headers().get("content-encoding").unwrap(), "gzip");
    assert_eq!(api_resp.headers().get("vary").unwrap(), "Origin, Accept-Encoding");
    assert_eq!(api_resp.headers().get("etag").unwrap(), "\"api-pages-v1-gzip\"");
    let api_gz = api_resp.bytes().await.unwrap();
    let api_json: serde_json::Value = serde_json::from_slice(&decompress("gzip", &api_gz)).unwrap();
    assert_eq!(api_json["pages"].as_array().unwrap().len(), 80);

    let api_304 = client
        .get(format!("{base}/__mosetta__/listPages"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "gzip")
        .header("if-none-match", "\"api-pages-v1-gzip\"")
        .send()
        .await
        .unwrap();
    assert_eq!(api_304.status(), 304);
    assert_eq!(api_304.headers().get("etag").unwrap(), "\"api-pages-v1-gzip\"");

    let api_head = client
        .head(format!("{base}/__mosetta__/listPages"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(api_head.status(), 200);
    assert_eq!(api_head.headers().get("content-encoding").unwrap(), "gzip");
    assert_eq!(
        api_head.headers().get("content-length").unwrap(),
        &api_gz.len().to_string()
    );
    assert!(api_head.bytes().await.unwrap().is_empty());

    // 6. application/manifest+json compresses
    let manifest_resp = client
        .get(format!("{base}/manifest.webmanifest"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "zstd")
        .send()
        .await
        .unwrap();
    assert_eq!(manifest_resp.status(), 200);
    assert_eq!(manifest_resp.headers().get("content-encoding").unwrap(), "zstd");
    let m_json: serde_json::Value =
        serde_json::from_slice(&decompress("zstd", &manifest_resp.bytes().await.unwrap())).unwrap();
    assert_eq!(m_json["short_name"], "Mosetta");

    // 7. Existing Vary: Origin, Accept-Encoding is NOT duplicated; Vary: * is preserved
    let vary_dedup = client
        .get(format!("{base}/vary-existing"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "br")
        .send()
        .await
        .unwrap();
    assert_eq!(vary_dedup.headers().get("content-encoding").unwrap(), "br");
    assert_eq!(
        vary_dedup.headers().get("vary").unwrap(),
        "Origin, Accept-Encoding"
    );

    let vary_star = client
        .get(format!("{base}/vary-star"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "br")
        .send()
        .await
        .unwrap();
    assert_eq!(vary_star.headers().get("content-encoding").unwrap(), "br");
    assert_eq!(vary_star.headers().get("vary").unwrap(), "*");

    // 8. Pre-compressed worker response (already Content-Encoding: gzip) MUST NOT be re-compressed
    let pre = client
        .get(format!("{base}/precompressed"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(pre.status(), 200);
    assert_eq!(pre.headers().get("content-encoding").unwrap(), "gzip");
    let pre_decoded = decompress("gzip", &pre.bytes().await.unwrap());
    assert!(String::from_utf8(pre_decoded).unwrap().starts_with("precompressed-body-"));

    // 9. Cache-Control: no-transform MUST NOT be compressed
    let nt = client
        .get(format!("{base}/no-transform"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(nt.status(), 200);
    assert!(nt.headers().get("content-encoding").is_none());

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn non_compressible_mime_sse_range_small_204_and_identity_are_never_compressed() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    init_registry_schema(&sql).await;

    // Seed highly repetitive 8 KiB payloads under binary/pre-compressed MIME types to prove
    // exclusion is enforced by MIME type, not because data didn't shrink!
    let fake_binary = vec![b'A'; 8192];
    for (key, mime) in [
        ("media/photo.jpg", "image/jpeg"),
        ("media/pic.png", "image/png"),
        ("media/pic.webp", "image/webp"),
        ("media/pic.avif", "image/avif"),
        ("fonts/inter.woff2", "font/woff2"),
        ("video/clip.mp4", "video/mp4"),
        ("audio/song.mp3", "audio/mpeg"),
        ("bin/module.wasm", "application/wasm"),
        ("bin/archive.zip", "application/zip"),
        ("bin/data.gz", "application/gzip"),
        ("bin/raw.bin", "application/octet-stream"),
    ] {
        storage
            .put_bytes(
                "cdn",
                key,
                &fake_binary,
                PutOptions {
                    content_type: Some(mime.into()),
                    ..PutOptions::default()
                },
            )
            .await
            .unwrap();
    }

    // Seed < 512 B JS file (511 bytes) and large JS file for Range & identity tests
    let small_js = vec![b'x'; 511];
    storage
        .put_bytes(
            "code",
            "small.js",
            &small_js,
            PutOptions {
                content_type: Some("application/javascript".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    let big_js = sample_js_bundle();
    storage
        .put_bytes(
            "code",
            "big.js",
            &big_js,
            PutOptions {
                content_type: Some("application/javascript".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();

    let (sse_release_tx, sse_release_rx) = oneshot::channel::<()>();
    let engine = Arc::new(SseAwareEngine {
        render_count: Arc::new(AtomicUsize::new(0)),
        sse_release_rx: Arc::new(tokio::sync::Mutex::new(Some(sse_release_rx))),
    });
    let orch = Orchestrator::new(
        engine,
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = StaticModuleResolver::new();
    resolver.register_system(
        SystemRole::Api,
        Arc::new(ModuleGraph::single_esm("sys:api", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );

    let state = IngressState::new(base_config(), sql.clone(), storage, orch.clone(), resolver);
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let client = reqwest::Client::new();

    // 1. All binary / pre-compressed MIME types MUST remain uncompressed
    for key in [
        "media/photo.jpg",
        "media/pic.png",
        "media/pic.webp",
        "media/pic.avif",
        "fonts/inter.woff2",
        "video/clip.mp4",
        "audio/song.mp3",
        "bin/module.wasm",
        "bin/archive.zip",
        "bin/data.gz",
        "bin/raw.bin",
    ] {
        let resp = client
            .get(format!("{base}/{key}"))
            .header("host", "cdn.mosetta.link")
            .header("accept-encoding", "zstd, br, gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "failed for {key}");
        assert!(
            resp.headers().get("content-encoding").is_none(),
            "{key} must NEVER be compressed"
        );
        assert_eq!(resp.bytes().await.unwrap().as_ref(), fake_binary.as_slice());
    }

    // 2. Small payload (< 512 B) MUST NOT be compressed
    let small_resp = client
        .get(format!("{base}/small.js"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(small_resp.status(), 200);
    assert!(small_resp.headers().get("content-encoding").is_none());
    assert_eq!(small_resp.bytes().await.unwrap().as_ref(), small_js.as_slice());

    // 3. Range request MUST return 206 Partial Content without compression
    let range_resp = client
        .get(format!("{base}/big.js"))
        .header("host", "code.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .header("range", "bytes=0-127")
        .send()
        .await
        .unwrap();
    assert_eq!(range_resp.status(), 206);
    assert!(range_resp.headers().get("content-encoding").is_none());
    assert_eq!(range_resp.bytes().await.unwrap().as_ref(), &big_js[..128]);

    // 4. Accept-Encoding: identity / q=0 / garbage -> uncompressed
    for ae in [
        "identity",
        "gzip;q=0",
        "zstd;q=0, br;q=0, gzip;q=0",
        "identity;q=1.0, zstd;q=0.5",
        "gzip;q=NaN, br;q=999, ;;;===",
    ] {
        let resp = client
            .get(format!("{base}/big.js"))
            .header("host", "code.mosetta.link")
            .header("accept-encoding", ae)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        assert!(
            resp.headers().get("content-encoding").is_none(),
            "Accept-Encoding '{ae}' must not compress"
        );
        assert_eq!(resp.bytes().await.unwrap().as_ref(), big_js.as_slice());
    }

    // 5. 204 No Content -> never compressed
    let resp_204 = client
        .get(format!("{base}/204"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_204.status(), 204);
    assert!(resp_204.headers().get("content-encoding").is_none());

    // 6. SSE (`text/event-stream`) MUST NOT be compressed and MUST flush chunk 1 before chunk 2!
    let mut sse_resp = client
        .get(format!("{base}/events"))
        .header("host", "api.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), 200);
    assert!(sse_resp.headers().get("content-encoding").is_none());
    let first_chunk = tokio::time::timeout(Duration::from_secs(2), sse_resp.chunk())
        .await
        .expect("SSE first chunk must stream immediately without buffering")
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first_chunk).contains("sse-live-event-1-"));
    let _ = sse_release_tx.send(());
    let mut rest = Vec::new();
    while let Some(c) = sse_resp.chunk().await.unwrap() {
        rest.extend_from_slice(&c);
    }
    assert!(String::from_utf8_lossy(&rest).contains("sse-live-event-2-"));

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn upstream_proxy_compression_respects_existing_encoding_sse_and_range() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = listener.local_addr().unwrap();
    let upstream_shutdown = CancellationToken::new();
    let (sse_tx, sse_rx) = oneshot::channel::<()>();
    let sse_rx_slot = Arc::new(tokio::sync::Mutex::new(Some(sse_rx)));

    let big_json = serde_json::to_vec(&json!({
        "users": (0..80).map(|i| json!({"id": i, "email": format!("user-{i}@mosetta.link"), "role": "editor"})).collect::<Vec<_>>()
    }))
    .unwrap();
    let big_json_srv = big_json.clone();
    let pre_raw = format!("upstream-already-gzipped-{}", "payload-".repeat(120));
    let mut gz_enc = GzEncoder::new(Vec::new(), GzipCompression::fast());
    gz_enc.write_all(pre_raw.as_bytes()).unwrap();
    let pre_gz_srv = gz_enc.finish().unwrap();
    let pre_gz_expected = pre_gz_srv.clone();

    let stop = upstream_shutdown.clone();
    tokio::spawn(async move {
        loop {
            let accepted = tokio::select! {
                _ = stop.cancelled() => break,
                r = listener.accept() => r,
            };
            let Ok((stream, _)) = accepted else { continue };
            let rx_slot = sse_rx_slot.clone();
            let json_bytes = big_json_srv.clone();
            let gz_bytes = pre_gz_srv.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let service = service_fn(move |req: Request<Incoming>| {
                    let rx_slot = rx_slot.clone();
                    let json_bytes = json_bytes.clone();
                    let gz_bytes = gz_bytes.clone();
                    async move {
                        let path = req.uri().path().to_string();
                        if path == "/sse" {
                            let (tx, rx) = mpsc::channel(4);
                            let gate = rx_slot.lock().await.take();
                            tokio::spawn(async move {
                                let _ = tx.send(Ok(b"data: upstream-1\n\n".to_vec())).await;
                                if let Some(g) = gate {
                                    let _ = tokio::time::timeout(Duration::from_secs(5), g).await;
                                }
                                let _ = tx.send(Ok(b"data: upstream-2\n\n".to_vec())).await;
                            });
                            let mut resp = Response::builder()
                                .status(StatusCode::OK)
                                .body(IngressBody::from_engine_stream(BodyStream::new(
                                    rx,
                                    CancellationToken::new(),
                                )))
                                .unwrap();
                            resp.headers_mut().insert(
                                HeaderName::from_static("content-type"),
                                HeaderValue::from_static("text/event-stream"),
                            );
                            return Ok::<Response<IngressBody>, Infallible>(resp);
                        }
                        if path == "/already-gzip" {
                            let mut resp = Response::builder()
                                .status(StatusCode::OK)
                                .body(IngressBody::from_bytes(gz_bytes.clone()))
                                .unwrap();
                            resp.headers_mut().insert(
                                http::header::CONTENT_TYPE,
                                HeaderValue::from_static("application/json"),
                            );
                            resp.headers_mut().insert(
                                http::header::CONTENT_ENCODING,
                                HeaderValue::from_static("gzip"),
                            );
                            resp.headers_mut().insert(
                                http::header::CONTENT_LENGTH,
                                HeaderValue::from_str(&gz_bytes.len().to_string()).unwrap(),
                            );
                            return Ok(resp);
                        }
                        if path == "/range" {
                            let slice = json_bytes[..64].to_vec();
                            let mut resp = Response::builder()
                                .status(StatusCode::PARTIAL_CONTENT)
                                .body(IngressBody::from_bytes(slice.clone()))
                                .unwrap();
                            resp.headers_mut().insert(
                                http::header::CONTENT_TYPE,
                                HeaderValue::from_static("application/json"),
                            );
                            resp.headers_mut().insert(
                                http::header::CONTENT_LENGTH,
                                HeaderValue::from_str(&slice.len().to_string()).unwrap(),
                            );
                            resp.headers_mut().insert(
                                http::header::CONTENT_RANGE,
                                HeaderValue::from_str(&format!("bytes 0-63/{}", json_bytes.len()))
                                    .unwrap(),
                            );
                            return Ok(resp);
                        }
                        let mut resp = Response::builder()
                            .status(StatusCode::OK)
                            .body(IngressBody::from_bytes(json_bytes.clone()))
                            .unwrap();
                        resp.headers_mut().insert(
                            http::header::CONTENT_TYPE,
                            HeaderValue::from_static("application/json"),
                        );
                        resp.headers_mut().insert(
                            http::header::CONTENT_LENGTH,
                            HeaderValue::from_str(&json_bytes.len().to_string()).unwrap(),
                        );
                        resp.headers_mut().insert(
                            http::header::ETAG,
                            HeaderValue::from_static("\"up-v1\""),
                        );
                        Ok(resp)
                    }
                });
                let mut builder = auto::Builder::new(TokioExecutor::new());
                builder.http1().keep_alive(true);
                let _ = builder.serve_connection(io, service).await;
            });
        }
    });

    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let orch = Orchestrator::new(
        Arc::new(MockEngine::new()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let mut cfg = base_config();
    cfg.upstream_routes =
        parse_upstream_routes(&format!("idp.mosetta.link=http://{upstream_addr}")).unwrap();
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), StaticModuleResolver::new());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let client = reqwest::Client::new();

    // 1. Uncompressed JSON from upstream -> compressed by ingress with zstd + Vary + variant ETag
    let r_json = client
        .get(format!("{base}/raw-json"))
        .header("host", "idp.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(r_json.status(), 200);
    assert_eq!(r_json.headers().get("content-encoding").unwrap(), "zstd");
    assert_eq!(r_json.headers().get("vary").unwrap(), "Accept-Encoding");
    assert_eq!(r_json.headers().get("etag").unwrap(), "\"up-v1-zstd\"");
    assert_eq!(decompress("zstd", &r_json.bytes().await.unwrap()), big_json);

    // 2. Already-gzipped upstream response -> NOT re-compressed!
    let r_pre = client
        .get(format!("{base}/already-gzip"))
        .header("host", "idp.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(r_pre.status(), 200);
    assert_eq!(r_pre.headers().get("content-encoding").unwrap(), "gzip");
    assert_eq!(r_pre.bytes().await.unwrap().as_ref(), pre_gz_expected.as_slice());

    // 3. Upstream 206 Range -> NOT compressed!
    let r_range = client
        .get(format!("{base}/range"))
        .header("host", "idp.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .header("range", "bytes=0-63")
        .send()
        .await
        .unwrap();
    assert_eq!(r_range.status(), 206);
    assert!(r_range.headers().get("content-encoding").is_none());
    assert_eq!(r_range.bytes().await.unwrap().as_ref(), &big_json[..64]);

    // 4. Upstream SSE -> zero-buffer pass-through without compression!
    let mut r_sse = client
        .get(format!("{base}/sse"))
        .header("host", "idp.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(r_sse.status(), 200);
    assert!(r_sse.headers().get("content-encoding").is_none());
    let first = tokio::time::timeout(Duration::from_secs(2), r_sse.chunk())
        .await
        .expect("upstream SSE must flush immediately")
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first).contains("upstream-1"));
    let _ = sse_tx.send(());
    let mut rest = Vec::new();
    while let Some(c) = r_sse.chunk().await.unwrap() {
        rest.extend_from_slice(&c);
    }
    assert!(String::from_utf8_lossy(&rest).contains("upstream-2"));

    upstream_shutdown.cancel();
    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn immutable_compression_cache_enforces_lru_byte_bounds() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();

    for i in 0..5 {
        let mut content = String::new();
        for j in 0..80 {
            content.push_str(&format!(
                "export const asset_{i}_{j} = 'unique-seed-{i}-{j}-{}';\n",
                (i * 97 + j * 31) % 997
            ));
        }
        storage
            .put_bytes(
                "code",
                &format!("bundle-{i}.js"),
                content.as_bytes(),
                PutOptions {
                    content_type: Some("application/javascript".into()),
                    ..PutOptions::default()
                },
            )
            .await
            .unwrap();
    }

    let orch = Orchestrator::new(
        Arc::new(MockEngine::new()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let mut cfg = base_config();
    cfg.compression.cache_max_bytes = 2048;
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), StaticModuleResolver::new());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let client = reqwest::Client::new();

    for i in 0..5 {
        let resp = client
            .get(format!("{base}/bundle-{i}.js"))
            .header("host", "code.mosetta.link")
            .header("accept-encoding", "zstd")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.headers().get("content-encoding").unwrap(), "zstd");
    }

    let stats = state.compressor.stats();
    assert!(
        stats.cache_bytes <= 2048,
        "cache_bytes {} must stay <= 2048",
        stats.cache_bytes
    );
    assert!(
        stats.cache_evictions > 0,
        "expected LRU evictions under tight 2048 B budget"
    );

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}
