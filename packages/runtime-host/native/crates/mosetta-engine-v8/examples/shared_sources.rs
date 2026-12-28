//! Local release probe for a prebuilt renderapp SSR fixture. Run against trusted inputs only.
//! Usage: shared_sources identical|half|unique graphs main.ssr.mjs worker_threads
//! Compare MOSETTA_RT_SHARE_JS_SOURCES=0 and 1 in separate processes.
//! CSV: case,graphs,threads,enabled,hits,logical_bytes,physical_bytes,prepare_us,
//!      initial_kib,loaded_kib,served_kib,released_kib,p50_us,p95_us,p99_us,cpu_us_per_call.
#[cfg(not(all(unix, feature = "v8")))]
fn main() {
    eprintln!("This probe requires V8 and a Unix host.");
}
#[cfg(all(unix, feature = "v8"))]
fn main() {
    probe::run()
}
#[cfg(all(unix, feature = "v8"))]
mod probe {
    use mosetta_engine_v8::{V8Engine, V8EngineConfig, V8EngineOptions};
    use mosetta_host_api::{
        ContextPolicy, GrantSpec, HttpRequest, InvocationGrant, InvocationRequest, JsEngine,
        MockHostOps, ModuleEntry, ModuleGraph,
    };

    use std::{sync::Arc, time::Instant};
    fn rss() -> u64 {
        let pid = std::process::id().to_string();
        let out = std::process::Command::new("ps")
            .args(["-p", &pid, "-o", "rss="])
            .output()
            .unwrap();
        std::str::from_utf8(&out.stdout)
            .unwrap()
            .trim()
            .parse()
            .unwrap()
    }
    fn cpu() -> u64 {
        // SAFETY: getrusage fills the supplied rusage buffer on success.
        let mut v: libc::rusage = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut v) }, 0);
        (v.ru_utime.tv_sec + v.ru_stime.tv_sec) as u64 * 1_000_000
            + v.ru_utime.tv_usec as u64
            + v.ru_stime.tv_usec as u64
    }
    #[tokio::main(flavor = "current_thread")]
    pub async fn run() {
        let args: Vec<_> = std::env::args().collect();
        let mode = &args[1];
        let n: usize = args[2].parse().unwrap();
        assert!(matches!(mode.as_str(), "identical" | "half" | "unique"));
        let original = std::fs::read_to_string(&args[3]).unwrap();
        let body = &original;
        let lanes: usize = args[4].parse().unwrap();
        let engine = V8Engine::with_options(
            V8EngineConfig {
                worker_threads: lanes,
                max_cached_contexts_per_thread: 8,
                max_concurrent_per_thread: 1,
            },
            V8EngineOptions::default(),
        )
        .unwrap();
        let dummy = Arc::new(ModuleGraph::single_esm(
            "probe",
            1,
            "index.js",
            "export default {fetch(){return new Response('ok')}}",
        ));
        for _ in 0..3 {
            let mut request =
                InvocationRequest::new(dummy.clone(), HttpRequest::get("https://test.invalid/"));
            request.limits.context_policy = ContextPolicy::Isolated;
            assert_eq!(
                engine
                    .invoke(request, MockHostOps::new())
                    .await
                    .unwrap()
                    .into_buffered()
                    .await
                    .unwrap()
                    .0
                    .status,
                200
            );
        }
        let mut graphs = vec![];
        let mut retained = 0;
        let mut distinct = std::collections::HashSet::new();
        let start_rss = rss();
        let start = Instant::now();
        for i in 0..n {
            let id = format!("p{i:04}");
            let mut js = String::with_capacity(body.len() + 48);
            js.push_str(body);
            let variant = match mode.as_str() {
                "identical" => 0,
                "half" if i < n / 2 => 0,
                _ => i + 1,
            };
            js.push_str(&format!("\n/*benchmark version {variant:05}*/\n"));
            let m = ModuleEntry::esm(js);
            retained += m.source.len();

            let mut g = ModuleGraph::single_esm(
                id.clone(),
                1,
                "index.js",
                r#"import ssr from './module.js';
            export default {async fetch(request){
                globalThis.calls=(globalThis.calls||0)+1;const host=new URL(request.url).host;
                const resp=await ssr.fetch(request,{
                    PROVIDERS:[{publicBase:'https://'+host+'/'}],
                    PAGE:{id:'home',reference:'app@0.0.1/main/component',pattern:'/',children:[{id:'n1',reference:'x@1.0.0/hero/component',children:[]}]}
                });
                const html=await resp.text();
                if(resp.status!==200 || !html.includes(host+'/') || !html.includes('x@1.0.0/hero/component') ||
                    !html.includes('<div id="root"></div>')) throw new Error('bad shell');
                return new Response(String(globalThis.calls)+':'+host);
            }}"#,
            );
            g.modules.insert("module.js".to_owned(), m);
            g.share_js_sources();
            distinct.insert(g.modules["module.js"].source.as_ptr() as usize);
            graphs.push(Arc::new(g));
        }
        let prep = start.elapsed().as_micros();
        let before = rss();
        let mut times = vec![];
        let mut cpu_start = 0;
        let reps = 100;
        for i in 0..(reps + 10) {
            if i == 10 {
                cpu_start = cpu();
            }
            let g = &graphs[i % n];
            let mut req = InvocationRequest::new(
                g.clone(),
                HttpRequest::get(format!("https://{}.invalid/", g.id)),
            )
            .with_grant(InvocationGrant::new(GrantSpec {
                project_id: g.id.clone(),
                ..Default::default()
            }));
            req.limits.context_policy = ContextPolicy::Isolated;
            let t = Instant::now();
            let (head, data, stats) = engine
                .invoke(req, MockHostOps::new())
                .await
                .unwrap()
                .into_buffered()
                .await
                .unwrap();
            let elapsed = t.elapsed().as_micros();
            assert_eq!(head.status, 200);
            assert_eq!(&data[..], format!("1:{}.invalid", g.id).as_bytes());
            assert!(!stats.context_cache_hit);
            if i >= 10 {
                times.push(elapsed);
            }
        }
        let cpu_elapsed = cpu() - cpu_start;
        let after = rss();
        times.sort();
        let pool = mosetta_host_api::module::shared_js_source_stats();
        let expected = match (pool.enabled, mode.as_str()) {
            (true, "identical") => 1,
            (true, "half") => n - (n / 2).saturating_sub(1),
            _ => n,
        };
        assert_eq!(distinct.len(), expected);
        let bytes = retained / n * distinct.len();
        if pool.enabled {
            assert_eq!(pool.live_bytes, bytes);
        }
        let hits = pool.hits;
        let enabled = u8::from(pool.enabled);
        let p99 = times[reps * 99 / 100 - 1];
        drop(graphs);
        engine.shutdown().await;
        assert_eq!(
            mosetta_host_api::module::shared_js_source_stats().live_bytes,
            0
        );
        let released = rss();
        println!(
            "{mode},{n},{lanes},{enabled},{hits},{retained},{bytes},{prep},{start_rss},{before},{after},{released},{},{},{p99},{}",
            times[reps / 2 - 1],
            times[reps * 95 / 100 - 1],
            cpu_elapsed / reps as u64
        );
    }
}
