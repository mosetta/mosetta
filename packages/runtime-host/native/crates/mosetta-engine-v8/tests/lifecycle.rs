#![cfg(feature = "v8")]

use mosetta_engine_v8::{V8Engine, V8EngineConfig, V8EngineOptions};
use mosetta_host_api::{
    BoxFuture, CallScope, ContextPolicy, EngineError, GrantSpec, HostOpRequest, HostOpResponse,
    HostOps, HttpRequest, HttpResponseData, InvocationGrant, InvocationRequest, InvocationStats,
    JsEngine, MockHostOps, ModuleEntry, ModuleGraph,
};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

fn engine(
    threads: usize,
    slots: usize,
    concurrency: usize,
    options: V8EngineOptions,
) -> Arc<V8Engine> {
    Arc::new(
        V8Engine::with_options(
            V8EngineConfig {
                worker_threads: threads,
                max_cached_contexts_per_thread: slots,
                max_concurrent_per_thread: concurrency,
            },
            options,
        )
        .unwrap(),
    )
}

fn esm(name: &str, code: &str) -> Arc<ModuleGraph> {
    Arc::new(ModuleGraph::single_esm(name, 1, "index.mjs", code))
}

fn request(graph: &Arc<ModuleGraph>, path: &str) -> InvocationRequest {
    InvocationRequest::new(
        graph.clone(),
        HttpRequest::get(format!("https://worker.invalid/{path}")),
    )
}

async fn run(
    engine: &V8Engine,
    req: InvocationRequest,
) -> Result<(String, InvocationStats), EngineError> {
    let (head, data, stats) = engine
        .invoke(req, MockHostOps::new())
        .await?
        .into_buffered()
        .await?;
    assert_eq!(head.status, 200);
    Ok((String::from_utf8(data).unwrap(), stats))
}

fn scope(project: &str, system: bool, depth: u8) -> Arc<InvocationGrant> {
    InvocationGrant::scoped(
        GrantSpec {
            project_id: project.into(),
            ..Default::default()
        },
        CallScope {
            system,
            depth,
            has_project_ancestor: depth > 0,
            ..Default::default()
        },
    )
}

const COUNT: &str = r#"
let count = 0;
export default {async fetch(){
    const counter = ++count;
    const id = globalThis.serial = (globalThis.serial ?? 0) + 1;
    const proto = Object.prototype.serial = (Object.prototype.serial ?? 0) + 1;
    await new Promise(r=>setTimeout(r, 2));
    return new Response('a' + counter + id + proto);
}};
"#;

#[tokio::test]
async fn fresh_realms_rebind_state_on_overlap_code_change_and_rollback() {
    for code_cache in [false, true] {
        let engine = engine(
            1,
            4,
            4,
            V8EngineOptions {
                fresh_context: true,
                code_cache,
                ..Default::default()
            },
        );
        let a = esm("module", COUNT);
        // Same length, specifier and graph identity. V8 alone cannot validate the source.
        let b = esm("module", &COUNT.replace("'a'", "'b'"));
        let (one, two) = tokio::join!(
            run(&engine, request(&a, "one")),
            run(&engine, request(&a, "two"))
        );
        for result in [one, two] {
            let (body, stats) = result.unwrap();
            assert_eq!(body, "a111");
            assert!(!stats.context_cache_hit);
        }
        assert_eq!(run(&engine, request(&b, "")).await.unwrap().0, "b111");
        assert_eq!(run(&engine, request(&a, "")).await.unwrap().0, "a111");
        let stats = engine.stats();
        assert_eq!(stats.cached_contexts, 0);
        assert_eq!(stats.code_cache_hits, if code_cache { 2 } else { 0 });
        assert_eq!(stats.code_cache_misses, if code_cache { 2 } else { 0 });
        assert_eq!(stats.code_cache_bytes > 0, code_cache);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn isolated_calls_bypass_both_sides_of_the_warm_lru() {
    let engine = engine(1, 1, 4, Default::default());
    let graph = esm("same", COUNT);
    for system in [false, true] {
        let invoke = |policy| {
            let mut req = request(&graph, "").with_grant(scope("project", system, 0));
            req.limits.context_policy = policy;
            run(&engine, req)
        };
        let (first, initial) = invoke(ContextPolicy::Reusable).await.unwrap();
        assert_eq!(first, "a111");
        assert!(!initial.context_cache_hit);

        let (a, b, warm) = tokio::join!(
            invoke(ContextPolicy::Isolated),
            invoke(ContextPolicy::Isolated),
            invoke(ContextPolicy::Reusable)
        );
        for result in [a, b] {
            let (body, stats) = result.unwrap();
            assert_eq!(body, "a111");
            assert!(!stats.context_cache_hit);
        }
        let (body, stats) = warm.unwrap();
        assert_eq!(body, "a222");
        assert!(stats.context_cache_hit);
        assert_eq!(invoke(ContextPolicy::Reusable).await.unwrap().0, "a333");
        assert_eq!(engine.stats().cached_contexts, 1);
    }
    let stats = engine.stats();
    assert_eq!(stats.context_cache_hits, 4);
    assert_eq!(stats.context_cache_misses, 6);
    engine.shutdown().await;
}

struct LoaderEcho;

impl HostOps for LoaderEcho {
    fn invoke<'a>(
        &'a self,
        _grant: &'a InvocationGrant,
        op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            let HostOpRequest::EvalDynamic { context_policy, .. } = op else {
                panic!("expected a loader call");
            };
            Ok(HostOpResponse::Http(HttpResponseData {
                status: 200,
                headers: vec![],
                body: serde_json::to_vec(&context_policy).unwrap(),
            }))
        })
    }
}

#[tokio::test]
async fn loader_takes_policy_from_options_and_rejects_unknown_values() {
    let engine = engine(1, 1, 1, Default::default());
    let graph = esm(
        "loader",
        r#"
        export default {async fetch(req,env){
            const load = (contextPolicy) => env.LOADER.eval({
                workerName: 'same', entry: 'index.js', modules: null, contextPolicy
            }, req);
            const modes = [];
            for (const value of [undefined, 'isolated', 'reusable', 'other', null]) {
                try { modes.push(await (await load(value)).json()); }
                catch (err) { modes.push(err.name); }
            }
            return Response.json(modes);
        }};
    "#,
    );
    let grant = InvocationGrant::new_system(GrantSpec {
        allowed_bindings: vec!["LOADER".into()],
        ..Default::default()
    });
    let req = InvocationRequest::new(
        graph,
        HttpRequest::get("https://site.invalid/?contextPolicy=isolated")
            .with_header("x-mosetta-context-policy", "isolated"),
    )
    .with_grant(grant);
    let (_, body, _) = engine
        .invoke(req, Arc::new(LoaderEcho))
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(
        body,
        br#"["reusable","isolated","reusable","TypeError","TypeError"]"#
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn warm_reuse_requires_both_project_and_class_even_for_identical_graph() {
    let engine = engine(1, 8, 3, Default::default());
    let graph = esm("shared", COUNT);
    for (project, system, expected) in [
        ("one", false, "a111"),
        ("two", false, "a111"),
        ("one", true, "a111"),
        ("one", false, "a222"),
    ] {
        let (body, stats) = run(
            &engine,
            request(&graph, "").with_grant(scope(project, system, 0)),
        )
        .await
        .unwrap();
        assert_eq!(body, expected);
        assert_eq!(stats.context_cache_hit, expected == "a222");
    }
    engine.shutdown().await;
}

const STUCK: &str = r#"
let pending;
export default {async fetch(req,env){
    if(req.url.endsWith('/cpu')) {
        pending = new Promise(()=>{});
        // A host reply crosses a real engine turn without waiting on the OS
        // timer tick. Sub-millisecond spins followed by setTimeout(1) can
        // exhaust the wall budget first on a coarse Windows clock.
        for(let n=0;n<64;n++) {
            const until = performance.now() + 3;
            while(performance.now() < until) {}
            await env.SECRETS.get('unused');
        }
    }
    if(req.url.endsWith('/wall')) pending = new Promise(()=>{});
    if(req.url.endsWith('/host')) pending = env.SECRETS.get('KEY');
    if(pending) await pending;
    return new Response('ok');
}};
"#;

#[tokio::test]
async fn cumulative_cpu_or_wall_expiry_never_reuses_pending_module_promise() {
    let engine = engine(1, 8, 4, Default::default());
    let graph = esm("same", STUCK);
    for cause in ["cpu", "wall"] {
        run(&engine, request(&graph, "ok")).await.unwrap();
        let mut req = request(&graph, cause);
        req.limits.request_cpu_ms = 12;
        req.limits.wall_timeout_ms = if cause == "cpu" { 1500 } else { 40 };
        let err = run(&engine, req).await.unwrap_err();
        match cause {
            "cpu" => assert!(
                matches!(err, EngineError::CpuLimitExceeded { .. }),
                "{err:?}"
            ),
            _ => assert!(
                matches!(err, EngineError::WallTimeoutExceeded { .. }),
                "{err:?}"
            ),
        }
        for expected_hit in [false, true] {
            let (body, stats) =
                timeout(Duration::from_secs(1), run(&engine, request(&graph, "ok")))
                    .await
                    .unwrap()
                    .unwrap();
            assert_eq!(body, "ok");
            assert_eq!(stats.context_cache_hit, expected_hit);
        }
    }
    engine.shutdown().await;
}

#[derive(Default)]
struct WaitingHost {
    started: CancellationToken,
    dropped: CancellationToken,
}

impl HostOps for WaitingHost {
    fn invoke<'a>(
        &'a self,
        _: &'a InvocationGrant,
        _: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            let _on_drop = self.dropped.clone().drop_guard();
            self.started.cancel();
            std::future::pending().await
        })
    }
}

async fn block(
    engine: &Arc<V8Engine>,
    graph: &Arc<ModuleGraph>,
    grant: Arc<InvocationGrant>,
) -> (
    Arc<WaitingHost>,
    tokio::task::JoinHandle<Result<(), EngineError>>,
) {
    let host = Arc::new(WaitingHost::default());
    let waiting = host.clone();
    let engine = engine.clone();
    let req = request(graph, "host").with_grant(grant);
    let task = tokio::spawn(async move {
        engine
            .invoke(req, waiting)
            .await?
            .into_buffered()
            .await
            .map(|_| ())
    });
    timeout(Duration::from_secs(1), host.started.cancelled())
        .await
        .unwrap();
    (host, task)
}

#[tokio::test]
async fn cancellation_aborts_pending_host_future_and_discards_the_realm() {
    let engine = engine(1, 2, 4, Default::default());
    let graph = esm("holding", STUCK);
    for dropped_caller in [true, false] {
        let grant = scope("default", false, 0);
        let (host, task) = block(&engine, &graph, grant.clone()).await;
        if dropped_caller {
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
        } else {
            grant.revoke("request stopped");
            assert_eq!(task.await.unwrap().unwrap_err(), EngineError::Cancelled);
        }
        timeout(Duration::from_secs(1), host.dropped.cancelled())
            .await
            .unwrap();
        assert!(!grant.is_active());
        let (body, stats) = run(&engine, request(&graph, "ok")).await.unwrap();
        assert_eq!(body, "ok");
        assert!(!stats.context_cache_hit);
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn nested_progress_under_saturation_and_incompatible_admission() {
    for split in [None, Some(0), Some(1)] {
        let engine = engine(
            2,
            4,
            1,
            V8EngineOptions {
                system_threads: split,
                ..Default::default()
            },
        );
        let wait = esm("parent", STUCK);
        let graph = esm("continuation", COUNT);
        let user = scope("one", false, 0);
        let sys = scope("platform", true, 0);
        let (_, a) = block(&engine, &wait, user.clone()).await;
        let (_, b) = block(&engine, &wait, sys.clone()).await;
        for (name, system, depth) in [("one", false, 1), ("auth", true, 2), ("one", false, 3)] {
            let req = request(&graph, "").with_grant(scope(name, system, depth));
            let (body, _) = timeout(Duration::from_secs(1), run(&engine, req))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(body, if depth == 3 { "a222" } else { "a111" });
        }
        let incompatible = request(&graph, "").with_grant(scope("other", false, 1));
        let err = timeout(Duration::from_secs(1), run(&engine, incompatible))
            .await
            .unwrap()
            .unwrap_err();
        assert!(matches!(err, EngineError::EngineUnavailable(_)));
        let queued = request(&graph, "").with_grant(InvocationGrant::scoped(
            GrantSpec::default(),
            CallScope {
                deadline: Some(Instant::now() + Duration::from_millis(35)),
                ..Default::default()
            },
        ));
        let err = timeout(Duration::from_secs(1), run(&engine, queued))
            .await
            .unwrap()
            .unwrap_err();
        assert!(matches!(err, EngineError::WallTimeoutExceeded { .. }));
        assert!(user.is_active() && sys.is_active());
        user.revoke("done");
        sys.revoke("done");
        assert_eq!(a.await.unwrap().unwrap_err(), EngineError::Cancelled);
        assert_eq!(b.await.unwrap().unwrap_err(), EngineError::Cancelled);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn evicted_stream_and_wait_until_can_still_import_from_original_graph() {
    for policy in [ContextPolicy::Reusable, ContextPolicy::Isolated] {
        check_evicted_stream(policy).await;
    }
}

async fn check_evicted_stream(policy: ContextPolicy) {
    let engine = engine(1, 1, 4, Default::default());
    let mut modules = BTreeMap::new();
    modules.insert(
        "index.mjs".into(),
        ModuleEntry::esm(
            r#"
    export default {fetch(request,env,ctx){
        const later = async (delay, path) => {
            await new Promise(r=>setTimeout(r,delay));
            return (await import(path)).default;
        };
        ctx.waitUntil(later(40,"./background.mjs").then(result=>env.DATABASE.query(result, [])));
        return new Response(new ReadableStream({
            async start(controller) {
                controller.enqueue(new TextEncoder().encode(await later(20,"./stream.mjs")));
                controller.close();
            }
        }));
    }};
    "#,
        ),
    );
    modules.insert(
        "background.mjs".into(),
        ModuleEntry::esm("export default 'SELECT 1'"),
    );
    modules.insert(
        "stream.mjs".into(),
        ModuleEntry::esm("export default 'old stream'"),
    );
    let old = Arc::new(ModuleGraph::multi_esm("stream", 1, "index.mjs", modules));
    let host = MockHostOps::new();
    let mut req = request(&old, "");
    req.limits.context_policy = policy;
    let response = engine.invoke(req, host.clone()).await.unwrap();
    engine.evict_module("stream", Some(1));
    let new = Arc::new(ModuleGraph::single_esm("stream", 2, "index.mjs", COUNT));
    assert_eq!(run(&engine, request(&new, "")).await.unwrap().0, "a111");
    let (_, data, stats) = response.into_buffered().await.unwrap();
    assert_eq!(data, b"old stream");
    assert_eq!(stats.wait_until_count, 1);
    assert_eq!(host.recorded_sql_queries().len(), 1);
    assert!(
        run(&engine, request(&new, ""))
            .await
            .unwrap()
            .1
            .context_cache_hit
    );
    engine.shutdown().await;
}

#[cfg(feature = "heap-diagnostics")]
#[tokio::test]
async fn failed_initialization_versions_and_eviction_release_contexts_within_one_isolate() {
    let engine = engine(1, 2, 3, Default::default());
    let mut original = None;
    for version in 1..=64 {
        for code in ["throw new Error('init'); export default {};", COUNT] {
            let graph = Arc::new(ModuleGraph::single_esm("entry", version, "index.mjs", code));
            let result = run(&engine, request(&graph, "")).await;
            if code == COUNT {
                let (body, stats) = result.unwrap();
                assert_eq!(body, "a111");
                assert!(!stats.context_cache_hit);
            } else {
                assert!(result.is_err());
            }
        }
        if version % 3 == 0 {
            engine.evict_module("entry", None);
        }
        if version == 1 || version % 8 == 0 {
            let heap = engine.sample_heap().await.unwrap();
            assert_eq!(heap.isolate_id, *original.get_or_insert(heap.isolate_id));
            assert!(heap.native_contexts <= 2, "{heap:?}");
        }
    }
    engine.shutdown().await;
}

/// A real await chain over the V8 → host → V8 interface. Substitute a deterministic
/// host binding for network/auth/SQL so the scheduler can be tested independently.
#[derive(Clone)]
struct DependencyChain {
    engine: Arc<V8Engine>,
    project: String,
    guest: Arc<ModuleGraph>,
    capability: Arc<ModuleGraph>,
}

impl HostOps for DependencyChain {
    fn invoke<'a>(
        &'a self,
        grant: &'a InvocationGrant,
        _: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            let parent = grant.scope();
            let (id, module, system) = match parent.depth {
                0 => (self.project.as_str(), &self.guest, false),
                1 => ("capability", &self.capability, true),
                _ => unreachable!(),
            };
            let child = InvocationGrant::scoped(
                GrantSpec {
                    project_id: id.into(),
                    ..Default::default()
                },
                CallScope {
                    depth: parent.depth + 1,
                    has_project_ancestor: parent.has_project_ancestor || !parent.system,
                    cancel: grant.cancel_token(),
                    children: parent.children.clone(),
                    system,
                    ..Default::default()
                },
            );
            let req = request(module, &self.project).with_grant(child);
            let (_, bytes, _) = self
                .engine
                .invoke(req, Arc::new(self.clone()))
                .await?
                .into_buffered()
                .await?;
            Ok(HostOpResponse::Json(
                serde_json::json!({"value": String::from_utf8(bytes).unwrap()}),
            ))
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn platform_guest_capability_progress_with_24_projects_across_splits() {
    let dispatcher = r#"
    export default { async fetch(req,env,ctx) {
        const child = await env.DATABASE.query('SELECT 1', []);
        ctx.waitUntil(new Promise(resolve=>setTimeout(resolve,1)));
        return new Response(child.value);
    }};
    "#;
    let platform = esm("platform", dispatcher);
    let guest = esm("guest", dispatcher);
    let capability = esm(
        "capability",
        r#"
    export default { async fetch(req) {
        await new Promise(resolve=>setTimeout(resolve,4));
        return new Response(req.url.split('/').pop());
    }};
    "#,
    );
    for (threads, split) in [(6, 3), (6, 2), (6, 1), (6, 0), (2, 0)] {
        let engine = engine(
            threads,
            8,
            8,
            V8EngineOptions {
                system_threads: Some(split),
                ..Default::default()
            },
        );
        let jobs = (0..24).map(|index| {
            let project = format!("project-{index}");
            let chain = Arc::new(DependencyChain {
                engine: engine.clone(),
                project: project.clone(),
                guest: guest.clone(),
                capability: capability.clone(),
            });
            let req = request(&platform, &project).with_grant(scope("platform", true, 0));
            let engine = engine.clone();
            async move {
                let (_, bytes, stats) = engine
                    .invoke(req, chain)
                    .await
                    .unwrap_or_else(|err| {
                        panic!("threads={threads} split={split} {project}: {err:?}")
                    })
                    .into_buffered()
                    .await
                    .unwrap();
                assert_eq!(bytes, project.as_bytes());
                assert_eq!(stats.wait_until_count, 1);
            }
        });
        timeout(Duration::from_secs(2), futures::future::join_all(jobs))
            .await
            .unwrap();
        let stats = engine.stats();
        assert_eq!(stats.total_invocations, 72);
        assert_eq!(stats.total_errors, 0);
        assert_eq!(stats.queued_invocations, 0);
        assert!(stats.peak_queued_invocations > 0);
        assert!(stats.queue_wait_us > 0);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn stale_bindings_cannot_reuse_grants_and_host_adapters_use_current_grant() {
    let engine = engine(1, 8, 4, Default::default());
    let graph = esm(
        "bindings",
        r#"
        let saved;
        export default { async fetch(req, env) {
            if (req.url.endsWith('/save')) {
                saved = env.DATABASE;
                return new Response('saved');
            }
            if (!saved) return new Response('none');
            try {
                await saved.query('SELECT 1', []);
                return new Response('allowed');
            } catch {
                return new Response('denied');
            }
        }};
    "#,
    );
    for system in [false, true] {
        let host = MockHostOps::new();
        let save = request(&graph, "save").with_grant(scope("shared", system, 0));
        let (_, body, _) = engine
            .invoke(save, host.clone())
            .await
            .unwrap()
            .into_buffered()
            .await
            .unwrap();
        assert_eq!(body, b"saved");
        let current_host = MockHostOps::new();
        let reuse = request(&graph, "reuse").with_grant(scope("shared", system, 0));
        let (_, body, stats) = engine
            .invoke(reuse, current_host.clone())
            .await
            .unwrap()
            .into_buffered()
            .await
            .unwrap();
        assert!(stats.context_cache_hit);
        assert_eq!(
            String::from_utf8(body).unwrap(),
            if system { "allowed" } else { "denied" }
        );
        assert!(host.recorded_sql_queries().is_empty());
        assert_eq!(
            current_host.recorded_sql_queries().len(),
            usize::from(system)
        );
        let reduced = InvocationGrant::scoped(
            GrantSpec {
                project_id: "shared".into(),
                allowed_bindings: vec![],
                ..Default::default()
            },
            CallScope {
                system,
                ..Default::default()
            },
        );
        let (body, stats) = run(&engine, request(&graph, "reuse").with_grant(reduced))
            .await
            .unwrap();
        assert_eq!(body, "none");
        assert!(!stats.context_cache_hit);
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn overlapping_bindings_never_charge_the_request_that_created_them() {
    let engine = engine(1, 4, 3, Default::default());
    let graph = esm(
        "binding-overlap",
        r#"
        let saved;
        export default { async fetch(req, env, ctx) {
            if (req.url.endsWith('/save')) {
                saved = env.DATABASE;
                ctx.waitUntil(env.SECRETS.get('hold'));
                return new Response('saved');
            }
            try {
                await saved.query('SELECT 1', []);
                return new Response('allowed');
            } catch {
                return new Response('denied');
            }
        }};
    "#,
    );
    for system in [false, true] {
        let host = Arc::new(WaitingHost::default());
        let grant = scope("shared", system, 0);
        let first = engine
            .invoke(
                request(&graph, "save").with_grant(grant.clone()),
                host.clone(),
            )
            .await
            .unwrap();
        timeout(Duration::from_secs(1), host.started.cancelled())
            .await
            .unwrap();
        let current = MockHostOps::new();
        let reuse = request(&graph, "reuse").with_grant(scope("shared", system, 0));
        let (_, body, stats) = timeout(
            Duration::from_secs(1),
            engine.invoke(reuse, current.clone()),
        )
        .await
        .unwrap()
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
        assert!(stats.context_cache_hit);
        assert_eq!(
            String::from_utf8(body).unwrap(),
            if system { "allowed" } else { "denied" }
        );
        assert_eq!(current.recorded_sql_queries().len(), usize::from(system));
        grant.revoke("done");
        assert_eq!(
            first.completion.await.unwrap().unwrap_err(),
            EngineError::Cancelled
        );
        timeout(Duration::from_secs(1), host.dropped.cancelled())
            .await
            .unwrap();
    }
    engine.shutdown().await;
}

struct SizedResponse(Result<HostOpResponse, EngineError>);
impl HostOps for SizedResponse {
    fn invoke<'a>(
        &'a self,
        _: &'a InvocationGrant,
        _: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move { self.0.clone() })
    }
}

fn with_cache(graph: &Arc<ModuleGraph>) -> InvocationRequest {
    let mut spec = GrantSpec::default();
    spec.allowed_bindings.push("CACHE".into());
    request(graph, "").with_grant(InvocationGrant::new(spec))
}

#[tokio::test]
async fn host_response_bounds_apply_to_cache_bytes_json_and_nested_failures() {
    let engine = engine(1, 4, 3, Default::default());
    let graph = esm(
        "size",
        r#"
        export default { async fetch(req,env) {
            try {
                await caches.default.match('https://test.invalid/');
            } catch {
                return new Response('hidden');
            }
            return new Response('ok');
        }};
    "#,
    );
    for n in [31usize, 32, 33] {
        for reply in [
            HostOpResponse::Http(mosetta_host_api::HttpResponseData {
                status: 200,
                headers: vec![],
                body: vec![97; n],
            }),
            HostOpResponse::Bytes(Some(vec![97; n])),
            HostOpResponse::Json(serde_json::json!("a".repeat(n - 2))),
        ] {
            let mut req = with_cache(&graph);
            req.limits.max_response_bytes = 32;
            let result = engine.invoke(req, Arc::new(SizedResponse(Ok(reply)))).await;
            if n <= 32 {
                assert_eq!(result.unwrap().into_buffered().await.unwrap().1, b"ok");
            } else {
                let err = result.err().unwrap();
                assert_eq!(
                    err,
                    EngineError::ResponseSizeLimitExceeded {
                        limit_bytes: 32,
                        actual_bytes: 33
                    }
                );
                assert_eq!(err.http_status(), 502);
            }
        }
    }
    let expected = EngineError::ResponseSizeLimitExceeded {
        limit_bytes: 17,
        actual_bytes: 18,
    };
    let result = engine
        .invoke(
            with_cache(&graph),
            Arc::new(SizedResponse(Err(expected.clone()))),
        )
        .await;
    assert_eq!(result.err().unwrap(), expected);
    engine.shutdown().await;
}

#[tokio::test]
async fn excessive_cache_writes_and_pending_bursts_are_bounded() {
    let engine = engine(1, 2, 3, Default::default());
    let graph = esm(
        "burst",
        r#"
        export default { async fetch(req,env) {
            const results = await Promise.allSettled(Array.from({length:129},()=>env.SECRETS.get('KEY')));
            const rejected = results.filter(r=>r.status==='rejected').length;
            const ok = await env.SECRETS.get('KEY');
            const stored = await env.CACHE.set('big','a'.repeat(2<<20),10);
            return new Response(rejected+':'+ok+':'+stored);
        }};
    "#,
    );
    let host = MockHostOps::new();
    host.set_secret("default", "KEY", "value");
    let (_, body, _) = engine
        .invoke(with_cache(&graph), host)
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(body, b"1:value:false");
    engine.shutdown().await;
}

#[tokio::test]
async fn delegation_changes_and_cache_boundaries_partition_contexts() {
    let engine = engine(1, 32, 3, Default::default());
    let guest = esm("guest-code", COUNT);
    let system = esm("system-code", COUNT);
    for i in 0..16 {
        let quota = Some(format!("q-{i}"));
        for (graph, is_system, cache) in [
            (&guest, false, false),
            (&system, true, false),
            (&system, true, true),
        ] {
            let mut spec = GrantSpec::default();
            if cache {
                spec.allowed_bindings.push("CACHE".into());
            }
            let grant = InvocationGrant::scoped(
                spec,
                CallScope {
                    system: is_system,
                    quota: if is_system { quota.clone() } else { None },
                    delegations: if is_system {
                        Arc::default()
                    } else {
                        Arc::from([serde_json::json!({"store":i})])
                    },
                    ..Default::default()
                },
            );
            let (_, stats) = run(&engine, request(graph, "").with_grant(grant))
                .await
                .unwrap();
            assert_eq!(stats.context_cache_hit, is_system && !cache && i > 0);
        }
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn private_callbacks_are_removed_before_module_evaluation_and_cannot_be_replaced() {
    let engine = engine(1, 2, 3, Default::default());
    let graph = esm(
        "private",
        r#"
        const names = [
            '__nativeGetAsyncCtx','__nativeSetAsyncCtx','__nativeHostOpStart','__nativeInvocationDone',
            '__nativeStreamHead','__nativeStreamChunk','__nativeStreamEnd','__nativeStreamError',
            '__nativeSetTimer','__nativeClearTimer','__mosettaDispatch','__mosettaCancelActive',
            '__mosettaResolveHostOp','__mosettaResolveStreamWrite','__mosettaFireTimer'
        ];
        if (names.some(name=>name in globalThis) || Object.getOwnPropertyNames(globalThis).some(k=>k.startsWith('__native'))) {
            throw new Error('internal callback on global object');
        }
        for(const name of names) globalThis[name]=()=>{ throw new Error('intercepted'); };
        export default {async fetch(req,env) {
            await new Promise(r=>setTimeout(r,1));
            const value=await env.SECRETS.get('key');
            return new Response(value);
        }};
    "#,
    );
    let host = MockHostOps::new();
    host.set_secret("default", "key", "ok");
    for warm in [false, true] {
        let (_, body, stats) = engine
            .invoke(request(&graph, ""), host.clone())
            .await
            .unwrap()
            .into_buffered()
            .await
            .unwrap();
        assert_eq!(body, b"ok");
        assert_eq!(stats.context_cache_hit, warm);
    }
    engine.shutdown().await;
}

fn wasm_request(
    id: &str,
    version: u64,
    owner: &str,
    value: u8,
    padding: usize,
) -> InvocationRequest {
    // A one-page memory and a mutable i32 global. Signed LEB constants fit one byte here.
    let mut bytes = vec![
        0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 0, 1, 6, 6, 1, 127, 1, 65, value, 11, 7, 11, 2, 3,
        b'm', b'e', b'm', 2, 0, 1, b'g', 3, 0,
    ];
    if padding != 0 {
        // An empty-name custom section with inert payload.
        let mut len = padding + 1;
        bytes.push(0);
        while len >= 128 {
            bytes.push((len as u8 & 127) | 128);
            len >>= 7;
        }
        bytes.push(len as u8);
        bytes.resize(bytes.len() + 1 + padding, 0);
    }
    let mut graph = ModuleGraph::single_esm(
        id,
        version,
        "index.mjs",
        r#"
        import module from './state.wasm';
        const {mem, g} = new WebAssembly.Instance(module).exports;
        const view = new Uint8Array(mem.buffer);
        export default { fetch(){
            const state = [view[0], g.value, module.previous ?? 0];
            view[0] = 17;
            g.value = 99;
            module.previous = 1;
            return Response.json(state);
        } };
    "#,
    );
    graph
        .modules
        .insert("state.wasm".into(), ModuleEntry::wasm(bytes));
    let mut req = request(&Arc::new(graph), "").with_grant(InvocationGrant::scoped(
        GrantSpec {
            project_id: "shared-palette".into(),
            ..Default::default()
        },
        CallScope {
            quota: Some(owner.into()),
            ..Default::default()
        },
    ));
    req.limits.context_policy = ContextPolicy::Isolated;
    req
}

#[tokio::test]
async fn wasm_loop_exhausts_cpu_and_the_next_invocation_gets_a_clean_instance() {
    let engine = engine(1, 4, 4, Default::default());
    let mut graph = ModuleGraph::single_esm(
        "wasm-loop",
        1,
        "index.mjs",
        r#"
        import mod from './loop.wasm';
        const { spin } = new WebAssembly.Instance(mod).exports;
        export default { fetch(req) {
            if (req.url.endsWith('/spin')) {
                mod.marker = 42;
                spin();
            }
            return Response.json(mod.marker ?? 0);
        }};
        "#,
    );
    // (module (func (export "spin") (loop (br 0)))) never calls back into JS.
    let bytes = vec![
        0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, 8, 1, 4, b's', b'p', b'i',
        b'n', 0, 0, 10, 9, 1, 7, 0, 3, 64, 12, 0, 11, 11,
    ];
    graph
        .modules
        .insert("loop.wasm".into(), ModuleEntry::wasm(bytes));
    let graph = Arc::new(graph);
    let invoke = |path| {
        let mut req = request(&graph, path).with_grant(scope("owner", false, 0));
        req.limits.context_policy = ContextPolicy::Isolated;
        req.limits.request_cpu_ms = 50;
        req.limits.wall_timeout_ms = 3_000;
        run(&engine, req)
    };
    let err = timeout(Duration::from_secs(5), invoke("spin"))
        .await
        .expect("the lane must interrupt WebAssembly")
        .unwrap_err();
    assert!(
        matches!(err, EngineError::CpuLimitExceeded { .. }),
        "{err:?}"
    );
    assert_eq!(engine.stats().wasm_cache_misses, 1);
    assert_eq!(invoke("after").await.unwrap().0, "0");
    assert_eq!(engine.stats().wasm_cache_hits, 1);
    for _ in 0..2 {
        let req = wasm_request("state", 1, "neighbor", 7, 0);
        assert_eq!(run(&engine, req).await.unwrap().0, "[0,7,0]");
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn wasm_cache_resets_js_and_memory_checks_bytes_owner_version_and_revocation() {
    let engine = engine(1, 4, 4, Default::default());
    let get = |version, owner, value| run(&engine, wasm_request("entry", version, owner, value, 0));
    for _ in 0..3 {
        assert_eq!(get(1, "a", 7).await.unwrap().0, "[0,7,0]");
    }
    assert_eq!(engine.stats().wasm_cache_hits, 2);
    assert_eq!(engine.stats().wasm_cache_misses, 1);
    assert_eq!(get(1, "b", 7).await.unwrap().0, "[0,7,0]");
    assert_eq!(engine.stats().wasm_cache_entries, 2);
    assert_eq!(get(1, "a", 8).await.unwrap().0, "[0,8,0]");
    assert_eq!(get(2, "a", 8).await.unwrap().0, "[0,8,0]");
    assert_eq!(get(1, "a", 7).await.unwrap().0, "[0,7,0]");
    let stats = engine.stats();
    assert_eq!(stats.wasm_cache_hits, 2);
    assert_eq!(stats.wasm_cache_misses, 5);
    assert_eq!(stats.wasm_cache_entries, 2);
    assert_eq!(stats.wasm_cache_evictions, 3);
    assert_eq!(stats.cached_contexts, 0);
    engine.evict_module("entry", Some(2));
    assert_eq!(engine.stats().wasm_cache_entries, 2);
    engine.evict_module("entry", Some(1));
    assert_eq!(engine.stats().wasm_cache_wire_bytes, 0);
    assert_eq!(engine.stats().wasm_cache_entries, 0);
    assert_eq!(get(1, "a", 7).await.unwrap().0, "[0,7,0]");
    assert_eq!(engine.stats().wasm_cache_misses, 6);
    engine.shutdown().await;
}

#[tokio::test]
async fn wasm_cache_limits_lru_per_owner_and_per_engine_and_skips_oversize() {
    let engine = engine(1, 4, 4, Default::default());
    let get = |id: &str, owner: &str, padding| run(&engine, wasm_request(id, 1, owner, 7, padding));
    for i in 0..8 {
        get(&i.to_string(), "a", 0).await.unwrap();
    }
    get("0", "a", 0).await.unwrap();
    get("8", "a", 0).await.unwrap();
    get("0", "a", 0).await.unwrap();
    get("1", "a", 0).await.unwrap();
    assert_eq!(engine.stats().wasm_cache_entries, 8);
    assert_eq!(engine.stats().wasm_cache_evictions, 2);
    assert_eq!(engine.stats().wasm_cache_hits, 2);
    for i in 0..57 {
        get("x", &i.to_string(), 0).await.unwrap();
    }
    assert_eq!(engine.stats().wasm_cache_entries, 64);
    assert_eq!(engine.stats().wasm_cache_evictions, 3);
    let before = engine.stats().wasm_cache_wire_bytes;
    assert_eq!(get("big", "a", 4 << 20).await.unwrap().0, "[0,7,0]");
    assert_eq!(engine.stats().wasm_cache_wire_bytes, before);
    get("first", "b", 2 << 20).await.unwrap();
    get("second", "b", 2 << 20).await.unwrap();
    assert_eq!(engine.stats().wasm_cache_entries, 64);
    assert!(engine.stats().wasm_cache_wire_bytes < 4 << 20);
    for i in 0..8 {
        get("heavy", &i.to_string(), 2 << 20).await.unwrap();
    }
    assert_eq!(engine.stats().wasm_cache_entries, 7);
    assert!(engine.stats().wasm_cache_wire_bytes <= 16 << 20);
    engine.shutdown().await;
    assert_eq!(engine.stats().wasm_cache_entries, 0);
    assert_eq!(engine.stats().wasm_cache_wire_bytes, 0);
}

#[tokio::test]
async fn wasm_cache_does_not_publish_failed_modules_or_reuse_the_stale_version() {
    let engine = engine(1, 4, 4, Default::default());
    run(&engine, wasm_request("m", 1, "owner", 7, 0))
        .await
        .unwrap();
    let mut req = wasm_request("m", 1, "owner", 7, 0);
    let entry = Arc::make_mut(&mut req.module).modules.get_mut("state.wasm").unwrap();
    let mut bytes = entry.source.to_vec();
    bytes[0] = 1;
    *entry = ModuleEntry::wasm(bytes);
    assert!(matches!(
        run(&engine, req).await,
        Err(EngineError::ModuleLoadError(_))
    ));
    assert_eq!(engine.stats().wasm_cache_entries, 1);
    assert_eq!(engine.stats().wasm_cache_hits, 0);
    assert_eq!(
        run(&engine, wasm_request("m", 1, "owner", 7, 0))
            .await
            .unwrap()
            .0,
        "[0,7,0]"
    );
    assert_eq!(engine.stats().wasm_cache_hits, 1);
    engine.shutdown().await;
}

#[tokio::test]
async fn wasm_cache_outlives_producing_isolate_but_never_carries_live_objects() {
    let engine = engine(1, 4, 4, Default::default());
    for heap_mb in [128, 96, 128] {
        // Changing the heap limit replaces the isolate on the same lane.
        let mut req = wasm_request("m", 1, "owner", 7, 0);
        req.limits.heap_max_mb = heap_mb;
        assert_eq!(run(&engine, req).await.unwrap().0, "[0,7,0]");
    }
    assert_eq!(engine.stats().wasm_cache_hits, 2);
    assert_eq!(engine.stats().wasm_cache_misses, 1);
    engine.shutdown().await;
}

#[tokio::test]
async fn shared_js_sources_do_not_transfer_a_revoked_grant_to_a_neighbor() {
    let engine = engine(4, 4, 4, Default::default());
    let graph = |id: &str| {
        let code = format!("{STUCK}\n/*{}*/", "x".repeat(5000));
        let mut graph = ModuleGraph::single_esm(id, 1, "index.mjs", code);
        graph.share_js_sources();
        Arc::new(graph)
    };
    let a = graph("project-a");
    let b = graph("project-b");
    assert_eq!(
        a.modules["index.mjs"].source.as_ptr() == b.modules["index.mjs"].source.as_ptr(),
        mosetta_host_api::module::shared_js_source_stats().enabled
    );
    let grant = scope("a", false, 0);
    let (host, job) = block(&engine, &a, grant.clone()).await;
    let neighbor = || run(&engine, request(&b, "ok").with_grant(scope("b", false, 0)));
    assert_eq!(neighbor().await.unwrap().0, "ok");
    engine.evict_module("project-a", None);
    drop(a);
    grant.revoke("project-a revoked");
    assert_eq!(job.await.unwrap().unwrap_err(), EngineError::Cancelled);
    timeout(Duration::from_secs(1), host.dropped.cancelled())
        .await
        .unwrap();
    assert_eq!(neighbor().await.unwrap().0, "ok");
    engine.shutdown().await;
}

#[tokio::test]
async fn owner_scoped_eviction_on_shared_graph_isolates_neighbors_preserves_authority_full_flush_and_overflow()
{
    let engine = engine(1, 16, 4, Default::default());
    let mut shared = ModuleGraph::single_esm(
        "prj:*:main",
        1,
        "site.mjs",
        r#"
        import mod from './mini.wasm';
        const { g } = new WebAssembly.Instance(mod).exports;
        let count = 0;
        export default { fetch() { return new Response(`${++count}:${g.value}`); } };
        "#,
    );
    // Minimal Wasm exporting global `g = 7` (exercises WasmCache alongside V8 context cache).
    shared.modules.insert(
        "mini.wasm".into(),
        ModuleEntry::wasm(vec![
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x06, 0x06, 0x01, 0x7f, 0x00, 0x41,
            0x07, 0x0b, 0x07, 0x05, 0x01, 0x01, b'g', 0x03, 0x00,
        ]),
    );
    let shared = Arc::new(shared);

    let grant_for = |owner: &str, system: bool, db_ns: &str| {
        InvocationGrant::scoped(
            GrantSpec {
                project_id: owner.into(),
                db_namespace: db_ns.into(),
                ..Default::default()
            },
            CallScope {
                system,
                quota: (!system).then(|| owner.into()),
                ..Default::default()
            },
        )
    };
    let invoke_as = |owner: &str, system: bool, db_ns: &str, policy: ContextPolicy| {
        let mut req = request(&shared, "").with_grant(grant_for(owner, system, db_ns));
        req.limits.context_policy = policy;
        run(&engine, req)
    };

    // Warm 2 hot projects, an alternate authority for hot-a, a system realm, and a cold project.
    for (owner, sys, ns) in [
        ("hot-a", false, "app_hot_a"),
        ("hot-a", false, "app_hot_a_alt"),
        ("hot-b", false, "app_hot_b"),
        ("sys:platform", true, "registry"),
        ("cold-0", false, "app_cold_0"),
    ] {
        let (body, stats) = invoke_as(owner, sys, ns, ContextPolicy::Reusable).await.unwrap();
        assert_eq!(body, "1:7");
        assert!(!stats.context_cache_hit);
    }

    // Verify all 4 non-cold realms hit cache independently (authority isolation preserved).
    for (owner, sys, ns) in [
        ("hot-a", false, "app_hot_a"),
        ("hot-a", false, "app_hot_a_alt"),
        ("hot-b", false, "app_hot_b"),
        ("sys:platform", true, "registry"),
    ] {
        let (body, stats) = invoke_as(owner, sys, ns, ContextPolicy::Reusable).await.unwrap();
        assert_eq!(body, "2:7");
        assert!(stats.context_cache_hit);
    }

    // Evict cold-0..cold-343 (344 cold evictions) + adversarial project eviction named "sys:platform".
    for i in 0..344usize {
        engine.evict_module_for_owner("prj:*:main", Some(1), false, &format!("cold-{i}"));
    }
    engine.evict_module_for_owner("prj:*:main", Some(1), false, "sys:platform");

    // cold-0 must miss both context cache and Wasm cache.
    let wasm_misses_before = engine.stats().wasm_cache_misses;
    let (cold_body, cold_stats) = invoke_as("cold-0", false, "app_cold_0", ContextPolicy::Reusable)
        .await
        .unwrap();
    assert_eq!(cold_body, "1:7");
    assert!(!cold_stats.context_cache_hit);
    assert_eq!(engine.stats().wasm_cache_misses, wasm_misses_before + 1);

    // Hot neighbors, alternate authority, and system realm must stay warm (zero collateral loss).
    for (owner, sys, ns) in [
        ("hot-a", false, "app_hot_a"),
        ("hot-a", false, "app_hot_a_alt"),
        ("hot-b", false, "app_hot_b"),
        ("sys:platform", true, "registry"),
    ] {
        let (body, stats) = invoke_as(owner, sys, ns, ContextPolicy::Reusable).await.unwrap();
        assert_eq!(body, "3:7", "collateral eviction hit ({owner}, sys={sys}, ns={ns})");
        assert!(stats.context_cache_hit);
    }
    // Wasm cache for hot-a also survived cold evictions.
    let wasm_hits_before = engine.stats().wasm_cache_hits;
    let (iso_body, _) = invoke_as("hot-a", false, "app_hot_a", ContextPolicy::Isolated)
        .await
        .unwrap();
    assert_eq!(iso_body, "1:7");
    assert_eq!(engine.stats().wasm_cache_hits, wasm_hits_before + 1);

    // Evicting owner "hot-a" drops all authority variants of hot-a without touching hot-b/system.
    engine.evict_module_for_owner("prj:*:main", Some(1), false, "hot-a");
    for ns in ["app_hot_a", "app_hot_a_alt"] {
        let (body, stats) = invoke_as("hot-a", false, ns, ContextPolicy::Reusable).await.unwrap();
        assert_eq!(body, "1:7");
        assert!(!stats.context_cache_hit);
    }
    let (b_body, b_stats) = invoke_as("hot-b", false, "app_hot_b", ContextPolicy::Reusable)
        .await
        .unwrap();
    assert_eq!(b_body, "4:7");
    assert!(b_stats.context_cache_hit);

    // Explicit full flush (`evict_module`) evicts all remaining owners (hot-a, hot-b, sys:platform).
    engine.evict_module("prj:*:main", None);
    for (owner, sys, ns) in [
        ("hot-a", false, "app_hot_a"),
        ("hot-b", false, "app_hot_b"),
        ("sys:platform", true, "registry"),
    ] {
        let (body, stats) = invoke_as(owner, sys, ns, ContextPolicy::Reusable).await.unwrap();
        assert_eq!(body, "1:7");
        assert!(!stats.context_cache_hit);
    }

    // EvalDynamic (quota owner != grant_spec.project_id), guest sys:platform (system=true + guest quota),
    // and nested call (initiator_project_id != child owner) all match their real V8 owner fingerprint.
    let eval_dyn_req = || {
        request(&shared, "").with_grant(InvocationGrant::scoped(
            GrantSpec {
                project_id: "palette-db".into(),
                db_namespace: "app_palette_db".into(),
                ..Default::default()
            },
            CallScope {
                quota: Some("site-owner".into()),
                ..Default::default()
            },
        ))
    };
    let guest_sys_req = || {
        request(&shared, "").with_grant(InvocationGrant::scoped(
            GrantSpec {
                project_id: "sys:platform".into(),
                db_namespace: "registry".into(),
                ..Default::default()
            },
            CallScope {
                system: true,
                quota: Some("guest-1".into()),
                ..Default::default()
            },
        ))
    };
    let nested_req = || {
        request(&shared, "").with_grant(InvocationGrant::scoped(
            GrantSpec {
                project_id: "nested-child".into(),
                db_namespace: "app_nested_child".into(),
                ..Default::default()
            },
            CallScope {
                depth: 1,
                has_project_ancestor: true,
                initiator_project_id: Some(Arc::from("root-initiator")),
                quota: Some("nested-child".into()),
                ..Default::default()
            },
        ))
    };
    assert_eq!(run(&engine, eval_dyn_req()).await.unwrap().0, "1:7");
    assert_eq!(run(&engine, guest_sys_req()).await.unwrap().0, "2:7"); // reuses sys:platform realm!
    assert_eq!(run(&engine, nested_req()).await.unwrap().0, "1:7");

    // Wrong owners ("palette-db", "guest-1", "root-initiator") must NOT evict these contexts.
    engine.evict_module_for_owner("prj:*:main", Some(1), false, "palette-db");
    engine.evict_module_for_owner("prj:*:main", Some(1), false, "guest-1");
    engine.evict_module_for_owner("prj:*:main", Some(1), false, "root-initiator");
    assert!(run(&engine, eval_dyn_req()).await.unwrap().1.context_cache_hit);
    assert!(run(&engine, guest_sys_req()).await.unwrap().1.context_cache_hit);
    assert!(run(&engine, nested_req()).await.unwrap().1.context_cache_hit);

    // Real owners ("site-owner", (true, "sys:platform"), "nested-child") evict their exact contexts.
    engine.evict_module_for_owner("prj:*:main", Some(1), false, "site-owner");
    assert!(!run(&engine, eval_dyn_req()).await.unwrap().1.context_cache_hit);
    assert!(run(&engine, guest_sys_req()).await.unwrap().1.context_cache_hit);
    assert!(run(&engine, nested_req()).await.unwrap().1.context_cache_hit);

    engine.evict_module_for_owner("prj:*:main", Some(1), false, "nested-child");
    assert!(!run(&engine, nested_req()).await.unwrap().1.context_cache_hit);
    assert!(run(&engine, guest_sys_req()).await.unwrap().1.context_cache_hit);

    engine.evict_module_for_owner("prj:*:main", Some(1), true, "sys:platform");
    assert!(!run(&engine, guest_sys_req()).await.unwrap().1.context_cache_hit);

    // Overflow protection: when the lane's bounded channel overflows, `eviction_epoch` resets LRU.
    let (warm_b, warm_b_stats) = invoke_as("hot-b", false, "app_hot_b", ContextPolicy::Reusable)
        .await
        .unwrap();
    assert_eq!(warm_b, "2:7");
    assert!(warm_b_stats.context_cache_hit);

    struct LaneBarrierHost {
        entered: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        released_ok: std::sync::atomic::AtomicBool,
    }
    struct SyncBarrierFuture<'a>(&'a LaneBarrierHost);
    impl std::future::Future for SyncBarrierFuture<'_> {
        type Output = Result<HostOpResponse, EngineError>;
        fn poll(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Self::Output> {
            // Runs inside the lane's current-thread LocalSet: confirm the worker OS thread
            // is parked here, then block synchronously (bounded) so `rx` cannot drain until
            // the 600 evictions have saturated the 512-slot channel.
            if let Some(tx) = self.0.entered.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.0.release.lock().unwrap().take() {
                let ok = rx.recv_timeout(Duration::from_secs(5)).is_ok();
                self.0
                    .released_ok
                    .store(ok, std::sync::atomic::Ordering::Release);
            }
            std::task::Poll::Ready(Ok(HostOpResponse::Json(serde_json::json!("ok"))))
        }
    }
    impl HostOps for LaneBarrierHost {
        fn invoke<'a>(
            &'a self,
            _grant: &'a InvocationGrant,
            _op: HostOpRequest,
        ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
            Box::pin(SyncBarrierFuture(self))
        }
    }

    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let barrier_host = Arc::new(LaneBarrierHost {
        entered: std::sync::Mutex::new(Some(entered_tx)),
        release: std::sync::Mutex::new(Some(release_rx)),
        released_ok: std::sync::atomic::AtomicBool::new(false),
    });
    let barrier_mod = esm(
        "barrier-overflow",
        "export default { async fetch(_req, env) { await env.SECRETS.get('BARRIER'); return new Response('unblocked'); } };",
    );
    let barrier_engine = engine.clone();
    let barrier_host_bg = barrier_host.clone();
    let barrier_req = request(&barrier_mod, "").with_grant(InvocationGrant::scoped(
        GrantSpec {
            project_id: "barrier".into(),
            allowed_bindings: vec!["SECRETS".into()],
            ..Default::default()
        },
        CallScope::default(),
    ));
    let barrier_job = tokio::spawn(async move {
        let (head, data, _) = barrier_engine
            .invoke(barrier_req, barrier_host_bg)
            .await?
            .into_buffered()
            .await?;
        assert_eq!(head.status, 200);
        Ok::<String, EngineError>(String::from_utf8(data).unwrap())
    });
    // Wait until the real V8 worker OS thread is parked inside `SyncBarrierFuture::poll`.
    timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("worker lane did not reach barrier")
        .expect("barrier sender dropped before worker parked");
    for i in 0..600usize {
        engine.evict_module_for_owner("prj:*:main", Some(1), false, &format!("overflow-{i}"));
    }
    release_tx.send(()).unwrap();
    assert_eq!(
        timeout(Duration::from_secs(2), barrier_job)
            .await
            .expect("barrier invocation timed out after release")
            .unwrap()
            .unwrap(),
        "unblocked"
    );
    assert!(
        barrier_host
            .released_ok
            .load(std::sync::atomic::Ordering::Acquire),
        "lane barrier exited via timeout instead of explicit release"
    );

    // After channel overflow, coarse `eviction_epoch` reset must have cleared hot-b fail-closed.
    let (after_ov, after_ov_stats) =
        invoke_as("hot-b", false, "app_hot_b", ContextPolicy::Reusable)
            .await
            .unwrap();
    assert_eq!(after_ov, "1:7");
    assert!(!after_ov_stats.context_cache_hit);

    engine.shutdown().await;
}

#[tokio::test]
async fn select_rx_reaps_stopped_active_invocation_before_realm_reuse_without_breaking_concurrent_warm_reuse()
 {
    const RACE_REALM_JS: &str = r#"
    let pending;
    export default {
      async fetch(req, env, ctx) {
        const p = new URL(req.url).pathname;
        if (p === '/warm') return new Response('warm-ok');
        if (p === '/host') {
          pending = env.SECRETS.get('KEY');
          await pending;
          return new Response('host-ok');
        }
        if (p === '/wait-until-host') {
          pending = env.SECRETS.get('KEY');
          ctx.waitUntil(pending);
          return new Response('started');
        }
        if (pending) await pending;
        return new Response('ok');
      },
    };
    "#;

    struct ParkOnceHost {
        entered: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        dropped: CancellationToken,
    }
    struct ParkPendingFuture<'a>(&'a ParkOnceHost);
    impl Drop for ParkPendingFuture<'_> {
        fn drop(&mut self) {
            self.0.dropped.cancel();
        }
    }
    impl std::future::Future for ParkPendingFuture<'_> {
        type Output = Result<HostOpResponse, EngineError>;
        fn poll(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Self::Output> {
            if let Some(tx) = self.0.entered.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.0.release.lock().unwrap().take() {
                let _ = rx.recv_timeout(Duration::from_secs(5));
            }
            std::task::Poll::Pending
        }
    }
    impl HostOps for ParkOnceHost {
        fn invoke<'a>(
            &'a self,
            _grant: &'a InvocationGrant,
            _op: HostOpRequest,
        ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
            Box::pin(ParkPendingFuture(self))
        }
    }

    let engine = engine(1, 8, 4, Default::default());
    let graph = esm("pm0179-race", RACE_REALM_JS);
    let make_grant = || {
        InvocationGrant::scoped(
            GrantSpec {
                project_id: "default".into(),
                allowed_bindings: vec!["SECRETS".into()],
                ..Default::default()
            },
            CallScope::default(),
        )
    };

    // 1. Prime cached realm, then prove LIVE concurrent invocation still gets warm cache reuse.
    let (prime_body, prime_stats) = run(&engine, request(&graph, "warm").with_grant(make_grant()))
        .await
        .unwrap();
    assert_eq!(prime_body, "warm-ok");
    assert!(!prime_stats.context_cache_hit);

    let live_grant = make_grant();
    let (live_host, live_task) = block(&engine, &graph, live_grant.clone()).await;
    let (conc_body, conc_stats) = timeout(
        Duration::from_secs(1),
        run(&engine, request(&graph, "warm").with_grant(make_grant())),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(conc_body, "warm-ok");
    assert!(
        conc_stats.context_cache_hit,
        "concurrent warm reuse while an active invocation is live must be preserved"
    );
    live_grant.revoke("cleanup live");
    assert_eq!(
        timeout(Duration::from_secs(1), live_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err(),
        EngineError::Cancelled
    );
    timeout(Duration::from_secs(1), live_host.dropped.cancelled())
        .await
        .unwrap();

    // 2. Deterministic select! rx race: `waitUntil` returns headers immediately so
    //    `V8EngineInner::invoke` disarms its cancel guard and never wakes the local cancel
    //    watcher (`evt_rx` stays empty). Once the worker parks in `ParkPendingFuture::poll`,
    //    we enqueue `ok` onto `rx`, let the exact `CallScope.deadline` elapse, and release
    //    the worker so `biased; select!` picks `rx.recv()` ahead of `sleep_until`.
    let (b0, _) = run(&engine, request(&graph, "ok").with_grant(make_grant()))
        .await
        .unwrap();
    assert_eq!(b0, "ok");

    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let park_host = Arc::new(ParkOnceHost {
        entered: std::sync::Mutex::new(Some(entered_tx)),
        release: std::sync::Mutex::new(Some(release_rx)),
        dropped: CancellationToken::new(),
    });
    // 250ms on an already-warmed realm leaves ample headroom to reach the barrier
    // while keeping `stuck.wall_deadline` identical to `deadline`.
    let deadline = Instant::now() + Duration::from_millis(250);
    let stuck_grant = InvocationGrant::scoped(
        GrantSpec {
            project_id: "default".into(),
            allowed_bindings: vec!["SECRETS".into()],
            ..Default::default()
        },
        CallScope {
            deadline: Some(deadline),
            ..Default::default()
        },
    );
    let mut stuck_req = request(&graph, "wait-until-host").with_grant(stuck_grant);
    stuck_req.limits.wall_timeout_ms = 5_000;

    let stuck_resp = timeout(
        Duration::from_secs(2),
        engine.invoke(stuck_req, park_host.clone()),
    )
    .await
    .expect("stuck waitUntil response did not return headers")
    .unwrap();
    assert_eq!(stuck_resp.head.status, 200);

    timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("worker did not park inside ParkPendingFuture::poll")
        .unwrap();

    // Deterministically drive the follow-up `ok` future through its first poll so
    // `lane.tx.reserve()` + `permit.send(Invoke)` have already placed `ok` on `rx`
    // and `ok_fut` is parked on `reply_rx` BEFORE `deadline` elapses and barrier release.
    let ok_fut = run(&engine, request(&graph, "ok").with_grant(make_grant()));
    tokio::pin!(ok_fut);
    let mut ok_early = None;
    std::future::poll_fn(|cx| {
        if let std::task::Poll::Ready(res) = std::future::Future::poll(ok_fut.as_mut(), cx) {
            ok_early = Some(res);
        }
        std::task::Poll::Ready(())
    })
    .await;
    assert!(
        ok_early.is_none(),
        "follow-up ok completed while worker was still parked at barrier"
    );

    // Wait for the exact wall deadline on the monotonic clock without revoking `stuck_grant`,
    // so `evt_rx` stays empty when `LocalSet::tick()` finishes and `select!` polls `rx.recv()`.
    assert!(
        tokio::time::timeout_at(
            tokio::time::Instant::from_std(deadline),
            std::future::pending::<()>(),
        )
        .await
        .is_err()
    );
    while Instant::now() < deadline {
        tokio::task::yield_now().await;
    }

    release_tx.send(()).unwrap();

    let (ok_body, ok_stats) = timeout(Duration::from_secs(1), ok_fut)
        .await
        .expect("follow-up ok hung on stale realm after waitUntil wall deadline")
        .unwrap();
    assert_eq!(ok_body, "ok");
    assert!(
        !ok_stats.context_cache_hit,
        "follow-up must not reuse stale realm after waitUntil wall deadline"
    );
    let stuck_err = timeout(Duration::from_secs(1), stuck_resp.completion)
        .await
        .expect("stuck waitUntil completion did not finish")
        .expect("stuck completion sender dropped")
        .unwrap_err();
    assert!(
        matches!(stuck_err, EngineError::WallTimeoutExceeded { .. }),
        "expected WallTimeoutExceeded for stuck waitUntil, got {stuck_err:?}"
    );
    timeout(Duration::from_secs(1), park_host.dropped.cancelled())
        .await
        .unwrap();

    engine.shutdown().await;
}

#[tokio::test]
async fn cold_graphs_reclaim_idle_cache_before_heap_or_buffer_exhaustion() {
    for allocation in [
        "new ArrayBuffer(1536 * 1024)",
        "new Array(150_000).fill(42)",
    ] {
        let engine = engine(1, 64, 1, V8EngineOptions::default());
        for index in 0..48 {
            let code = format!(
                "let count = 0; const bytes = {allocation};
                 export default {{ fetch() {{
                   return new Response([++count, bytes.byteLength || bytes.length].join(':'));
                 }} }};"
            );
            let graph = esm(&format!("prj:site-{index}:main"), &code);
            for expected in [1, 2] {
                let mut req = request(&graph, "");
                req.limits.heap_initial_mb = 4;
                req.limits.heap_max_mb = 32;
                req.limits.max_array_buffer_mb = 10;
                let (body, _) = run(&engine, req).await.unwrap();
                assert_eq!(body.split_once(':').unwrap().0, expected.to_string());
            }
        }
        let stats = engine.stats();
        assert_eq!(stats.context_cache_hits, 48);
        assert_eq!(stats.context_cache_misses, 48);
        assert!((1..48).contains(&stats.cached_contexts));
        assert_eq!(stats.total_errors, 0);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn zero_delay_timers_yield_to_microtasks_preserve_fifo_and_honor_cancellation() {
    let engine = engine(1, 4, 1, V8EngineOptions::default());
    let graph = esm(
        "prj:timers",
        r#"
      let count = 0;
      export default { async fetch() {
        const events = [++count];
        const done = new Promise(resolve => {
          setTimeout(() => {
            events.push('first');
            clearTimeout(unwanted);
            queueMicrotask(() => events.push('checkpoint'));
            setTimeout(resolve, 0);
          });
          const unwanted = setTimeout(() => events.push('unwanted'), 0);
          setTimeout(() => events.push('second'), 0);
          const cancelled = setTimeout(() => events.push('cancelled'), 0);
          clearTimeout(cancelled);
        });
        events.push('sync');
        await Promise.resolve();
        events.push('promise');
        await done;
        return new Response(events.join(','));
      }};
    "#,
    );
    for i in 1..=8 {
        let (body, _) = run(&engine, request(&graph, "")).await.unwrap();
        assert_eq!(body, format!("{i},sync,promise,first,checkpoint,second"));
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn recursive_zero_delay_timeouts_allow_a_sleeping_timer_to_finish() {
    let engine = engine(1, 4, 1, V8EngineOptions::default());
    let graph = esm(
        "prj:timer-progress",
        r#"
        export default {async fetch(){
          let timer;
          const schedule = () => { timer = setTimeout(schedule, 0); };
          schedule();
          await new Promise(resolve => setTimeout(resolve, 8));
          clearTimeout(timer);
          return new Response('completed');
        }};
        "#,
    );
    let (body, _) = run(&engine, request(&graph, "")).await.unwrap();
    assert_eq!(body, "completed");
    engine.shutdown().await;
}
