#![cfg(feature = "heap-diagnostics")]
use mosetta_engine_v8::{HeapSample, V8Engine, V8EngineConfig};
use mosetta_host_api::{
    CallScope, ContextPolicy, GrantSpec, HttpRequest, InvocationGrant, InvocationRequest, JsEngine,
    MockHostOps, ModuleGraph,
};
use std::sync::Arc;

fn engine() -> V8Engine {
    V8Engine::new(V8EngineConfig {
        worker_threads: 1,
        max_cached_contexts_per_thread: 4,
        max_concurrent_per_thread: 1,
    })
    .unwrap()
}

async fn call(e: &V8Engine, g: &Arc<ModuleGraph>, path: &str, policy: ContextPolicy) -> String {
    call_with_grant(e, g, path, policy, None).await
}

async fn call_with_grant(
    e: &V8Engine,
    g: &Arc<ModuleGraph>,
    path: &str,
    policy: ContextPolicy,
    grant: Option<Arc<InvocationGrant>>,
) -> String {
    let mut r = InvocationRequest::new(
        g.clone(),
        HttpRequest::get(format!("https://worker.invalid/{path}")),
    );
    if let Some(grant) = grant {
        r = r.with_grant(grant);
    }
    r.limits.context_policy = policy;
    let (h, b, _) = e
        .invoke(r, MockHostOps::new())
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(h.status, 200);
    String::from_utf8(b).unwrap()
}

fn scope(project: &str, system: bool) -> Arc<InvocationGrant> {
    InvocationGrant::scoped(
        GrantSpec {
            project_id: project.into(),
            ..Default::default()
        },
        CallScope {
            system,
            ..Default::default()
        },
    )
}
async fn collect(e: &V8Engine) -> HeapSample {
    e.sample_heap().await.unwrap();
    e.sample_heap().await.unwrap()
}

const TEMPORARIES: &str = r#"
export default {async fetch(req) {
 if(req.url.endsWith('/use')){
   const decoded=new TextDecoder().decode(new Uint8Array([97]));
   const key=await crypto.subtle.importKey('raw',new Uint8Array(32),{name:'HMAC',hash:'SHA-256'},false,['sign']);
   if(decoded!=='a'||key.type!=='secret')throw Error('invalid result');
 }
 return new Response('ok')
}}"#;

#[tokio::test]
async fn discarded_handles_leave_a_warm_realm_at_baseline() {
    let e = engine();
    for policy in [ContextPolicy::Reusable, ContextPolicy::Isolated] {
        let g = Arc::new(ModuleGraph::single_esm(
            "temporary",
            1,
            "worker.mjs",
            TEMPORARIES,
        ));
        assert_eq!(call(&e, &g, "noop", policy).await, "ok");
        let start = collect(&e).await;
        let hits = e.stats().context_cache_hits;
        for _ in 0..1000 {
            assert_eq!(call(&e, &g, "use", policy).await, "ok");
        }
        let after = collect(&e).await;
        assert_eq!(after.isolate_id, start.isolate_id);
        assert_eq!(after.native_contexts, start.native_contexts);
        assert_eq!(after.decoders, start.decoders);
        assert_eq!(after.crypto_keys, 0);
        assert_eq!(after.native_handle_bytes, start.native_handle_bytes);
        assert_eq!(
            e.stats().context_cache_hits - hits,
            if policy == ContextPolicy::Reusable {
                1000
            } else {
                0
            }
        );
        e.evict_module("temporary", None);
        assert_eq!(collect(&e).await.native_handle_bytes, 0);
    }
    e.shutdown().await;
}

#[tokio::test]
async fn live_owners_survive_gc_and_stream_endpoints_release_independently() {
    let e = engine();
    let g = Arc::new(ModuleGraph::single_esm(
        "retained",
        1,
        "x.js",
        r#"
 let decoder,key,signing,writer;
 export default {async fetch(req){
 if(req.url.endsWith('/start')){
  decoder=new TextDecoder();
  decoder.decode(Uint8Array.of(0xe2),{stream:true});
  key=await crypto.subtle.importKey('raw',new Uint8Array(32),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  signing=(await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify'])).privateKey;
  writer=new CompressionStream('gzip').writable.getWriter();
  new DecompressionStream('gzip');
  return new Response('ready');
 }
 const text=decoder.decode(Uint8Array.of(0x82,0xac));
 const mac=await crypto.subtle.sign('HMAC',key,new Uint8Array(2));
 const signed=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},signing,new Uint8Array(2));
 await writer.write(Uint8Array.of(1,2,3));
 await writer.close();
 key=signing=decoder=undefined;
 return new Response([text,mac.byteLength,signed.byteLength].join('/'));
 }}"#,
    ));
    let warm = ContextPolicy::Reusable;
    assert_eq!(call(&e, &g, "start", warm).await, "ready");
    let live = collect(&e).await;
    assert_eq!((live.crypto_keys, live.codecs), (2, 1), "{live:?}");
    assert_eq!(call(&e, &g, "finish", warm).await, "€/32/64");
    let end = collect(&e).await;
    assert_eq!(end.crypto_keys, 0);
    assert_eq!(end.codecs, 0);
    assert_eq!(end.decoders + 1, live.decoders);
    e.shutdown().await;
}

#[tokio::test]
async fn cancellation_close_and_error_free_codec_budget_before_gc() {
    let e = engine();
    let g = Arc::new(ModuleGraph::single_esm(
        "streams",
        1,
        "x.js",
        r#"
 const retained=[];
 export default {async fetch(){
 for(let i=0;i<40;i++){
   const stream=new CompressionStream('gzip');
   retained.push(stream);
   if(i%2)await stream.readable.cancel(); else await stream.writable.abort();
 }
 const invalid=new DecompressionStream('gzip');
 retained.push(invalid);
 const writer=invalid.writable.getWriter();
 try {await writer.write(new Uint8Array(20));await writer.close()}catch {}
 return new Response('ok');
 }}"#,
    ));
    assert_eq!(call(&e, &g, "test", ContextPolicy::Reusable).await, "ok");
    assert_eq!(collect(&e).await.codecs, 0);
    e.shutdown().await;
}

#[tokio::test]
async fn handle_quota_is_bounded_and_recoverable() {
    let e = engine();
    let g = Arc::new(ModuleGraph::single_esm(
        "quota",
        1,
        "x.js",
        r#"
 let owners=[];
 export default {async fetch(req){
 if(req.url.endsWith('/drop')){owners=[];return new Response('dropped')}
 if(req.url.endsWith('/again'))return new Response(new TextDecoder().decode(Uint8Array.of(97)));
 try{for(let i=0;i<9000;i++)owners.push(new TextDecoder())}
 catch(err){return new Response(err.name)}
 return new Response('missing limit');
 }}"#,
    ));
    let warm = ContextPolicy::Reusable;
    assert_eq!(call(&e, &g, "fill", warm).await, "QuotaExceededError");
    let live = collect(&e).await;
    assert_eq!(live.decoders, 8192);
    assert_eq!(call(&e, &g, "drop", warm).await, "dropped");
    assert!(collect(&e).await.decoders < 10);
    assert_eq!(call(&e, &g, "again", warm).await, "a");
    e.shutdown().await;
}

#[tokio::test]
async fn ed25519_pair_rolls_back_both_leases_at_single_free_slot_before_gc() {
    let e = engine();
    let g = Arc::new(ModuleGraph::single_esm(
        "ed25519-rollback",
        1,
        "x.js",
        r#"
 let owners = [];
 export default { async fetch(req) {
  if (req.url.endsWith('/noop')) return new Response('ok');
  if (req.url.endsWith('/fill-leave-one')) {
    try {
      for (let i = 0; i < 9000; i++) owners.push(new TextDecoder());
      return new Response('missing-limit');
    } catch (err) {
      if (err.name !== 'QuotaExceededError') return new Response('unexpected:' + err.name);
    }
    owners.pop();
    return new Response('one-slot-popped');
  }
  if (req.url.endsWith('/try-ed25519')) {
    for (let i = 0; i < 5; i++) {
      let rejected = null;
      try {
        await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
      } catch (err) {
        rejected = err.name;
      }
      if (rejected !== 'QuotaExceededError') {
        return new Response('attempt-' + i + ':' + String(rejected));
      }
    }
    const last = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(32),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', last, Uint8Array.of(1, 2));
    if (mac.byteLength !== 32) return new Response('bad-mac:' + mac.byteLength);
    owners.push(last);
    let decErr = null;
    try { new TextDecoder(); } catch (err) { decErr = err.name; }
    let keyErr = null;
    try {
      await crypto.subtle.importKey(
        'raw',
        new Uint8Array(32),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    } catch (err) { keyErr = err.name; }
    return new Response([decErr, keyErr].join('/'));
  }
  if (req.url.endsWith('/drop')) {
    owners = [];
    return new Response('dropped');
  }
  return new Response('unknown');
 }}"#,
    ));
    let warm = ContextPolicy::Reusable;
    assert_eq!(call(&e, &g, "noop", warm).await, "ok");
    let baseline = collect(&e).await;
    let hits = e.stats().context_cache_hits;

    assert_eq!(call(&e, &g, "fill-leave-one", warm).await, "one-slot-popped");
    let before_pair = collect(&e).await;
    assert_eq!(before_pair.isolate_id, baseline.isolate_id);
    assert_eq!(before_pair.decoders, 8191);
    assert_eq!(before_pair.crypto_keys, 0);
    assert_eq!(before_pair.codecs, 0);

    assert_eq!(
        call(&e, &g, "try-ed25519", warm).await,
        "QuotaExceededError/QuotaExceededError"
    );
    let after_claim = collect(&e).await;
    assert_eq!(after_claim.isolate_id, baseline.isolate_id);
    assert_eq!(after_claim.decoders, 8191);
    assert_eq!(after_claim.crypto_keys, 1);
    assert_eq!(after_claim.codecs, 0);

    assert_eq!(call(&e, &g, "drop", warm).await, "dropped");
    let after_drop = collect(&e).await;
    assert_eq!(after_drop.decoders, baseline.decoders);
    assert_eq!(after_drop.crypto_keys, 0);
    assert_eq!(after_drop.codecs, 0);
    assert_eq!(after_drop.native_handle_bytes, baseline.native_handle_bytes);
    assert_eq!(e.stats().context_cache_hits - hits, 3);
    e.shutdown().await;
}

#[tokio::test]
async fn oversized_hmac_is_rejected_without_allocation_while_normal_hmac_works() {
    let e = engine();
    let g = Arc::new(ModuleGraph::single_esm(
        "oversized-hmac",
        1,
        "x.js",
        r#"
 export default { async fetch(req) {
  if (req.url.endsWith('/noop')) return new Response('ok');
  const expectQuota = async (fn, label) => {
    try {
      await fn();
    } catch (err) {
      if (err.name === 'QuotaExceededError') return;
      throw new Error(label + ':wrong-error:' + err.name);
    }
    throw new Error(label + ':missing-error');
  };
  const maxBytes = 8 * 1024 * 1024;
  await expectQuota(
    () => crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 1_000_000_000_000 }, false, ['sign', 'verify']),
    'huge-gen',
  );
  await expectQuota(
    () => crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: maxBytes * 8 + 8 }, false, ['sign', 'verify']),
    'boundary-plus-one-gen',
  );
  await expectQuota(
    () => crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: maxBytes * 8 }, false, ['sign', 'verify']),
    'boundary-exact-gen',
  );
  await expectQuota(
    () => crypto.subtle.importKey('raw', new Uint8Array(maxBytes + 1), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
    'oversized-import',
  );
  let badAes = null;
  try {
    await crypto.subtle.importKey('raw', new Uint8Array(7), 'AES-GCM', false, ['encrypt']);
  } catch (err) { badAes = err.name; }
  if (badAes !== 'DataError') throw new Error('bad-aes:' + String(badAes));
  let badUsages = null;
  try {
    await crypto.subtle.generateKey('Ed25519', false, null);
  } catch (err) { badUsages = err.name; }
  if (badUsages !== 'TypeError') throw new Error('bad-usages:' + String(badUsages));

  const gen = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']);
  const msg = Uint8Array.of(1, 2, 3, 4);
  const sig1 = await crypto.subtle.sign('HMAC', gen, msg);
  const ok1 = await crypto.subtle.verify('HMAC', gen, sig1, msg);
  const imp = await crypto.subtle.importKey('raw', new Uint8Array(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const sig2 = await crypto.subtle.sign('HMAC', imp, msg);
  const ok2 = await crypto.subtle.verify('HMAC', imp, sig2, msg);
  if (sig1.byteLength !== 32 || !ok1 || sig2.byteLength !== 32 || !ok2) {
    throw new Error('normal-hmac-failed');
  }
  return new Response('ok');
 }}"#,
    ));
    let warm = ContextPolicy::Reusable;
    assert_eq!(call(&e, &g, "noop", warm).await, "ok");
    let baseline = collect(&e).await;
    assert_eq!(call(&e, &g, "test", warm).await, "ok");
    let after = collect(&e).await;
    assert_eq!(after.isolate_id, baseline.isolate_id);
    assert_eq!(after.crypto_keys, 0);
    assert_eq!(after.codecs, 0);
    assert_eq!(after.decoders, baseline.decoders);
    assert_eq!(after.native_handle_bytes, baseline.native_handle_bytes);
    e.shutdown().await;
}

#[tokio::test]
async fn codec_close_error_and_double_release_paths_keep_budget_exact_before_gc() {
    let e = engine();
    let g = Arc::new(ModuleGraph::single_esm(
        "codec-double-release",
        1,
        "x.js",
        r#"
 const retained = [];
 let heldReader;
 async function readAll(readable) {
  const reader = readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
 }
 export default { async fetch(req) {
  if (req.url.endsWith('/noop')) return new Response('ok');
  if (req.url.endsWith('/hold-readable')) {
    heldReader = new CompressionStream('gzip').readable.getReader();
    return new Response('held');
  }

  await heldReader.cancel();
  await heldReader.cancel();

  for (let i = 0; i < 30; i++) {
    const s = new CompressionStream('gzip');
    retained.push(s);
    const w = s.writable.getWriter();
    await w.write(Uint8Array.of(1, 2, 3, 4));
    await w.close();
    w.releaseLock();
    await s.readable.cancel();
    await s.writable.abort();
  }

  const s1 = new CompressionStream('gzip');
  retained.push(s1);
  await s1.readable.cancel();
  await s1.writable.abort();
  await s1.readable.cancel();

  const s2 = new CompressionStream('gzip');
  retained.push(s2);
  await s2.writable.abort('stop');
  let s2CancelErr = null;
  try { await s2.readable.cancel(); } catch (err) { s2CancelErr = String(err); }
  if (s2CancelErr !== 'stop') throw new Error('s2-cancel:' + String(s2CancelErr));

  const s3 = new CompressionStream('gzip');
  retained.push(s3);
  await s3.readable.cancel();
  const w3 = s3.writable.getWriter();
  let inactiveErr = null;
  try { await w3.write(Uint8Array.of(1)); } catch (err) { inactiveErr = err.name; }
  w3.releaseLock();
  if (inactiveErr !== 'TypeError') throw new Error('inactive-write:' + String(inactiveErr));

  for (let i = 0; i < 12; i++) {
    const badChunk = new CompressionStream('gzip');
    retained.push(badChunk);
    const bw = badChunk.writable.getWriter();
    let chunkErr = null;
    try { await bw.write(123); } catch (err) { chunkErr = err.name; }
    bw.releaseLock();
    if (chunkErr !== 'TypeError') throw new Error('bad-chunk:' + String(chunkErr));
    await badChunk.readable.cancel().catch(() => {});
    await badChunk.writable.abort().catch(() => {});

    const trunc = new DecompressionStream('gzip');
    retained.push(trunc);
    const tw = trunc.writable.getWriter();
    await tw.write(Uint8Array.of(0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0));
    let finishErr = null;
    try { await tw.close(); } catch (err) { finishErr = err.name; }
    tw.releaseLock();
    if (finishErr !== 'TypeError') throw new Error('trunc-finish:' + String(finishErr));
    await trunc.readable.cancel().catch(() => {});
    await trunc.writable.abort().catch(() => {});
  }

  for (const bad of [() => new CompressionStream('bogus'), () => new DecompressionStream('bogus')]) {
    let name = null;
    try { bad(); } catch (err) { name = err.name; }
    if (name !== 'TypeError') throw new Error('bad-codec:' + String(name));
  }
  let labelErr = null;
  try { new TextDecoder('no-such-encoding'); } catch (err) { labelErr = err.name; }
  if (labelErr !== 'RangeError') throw new Error('bad-label:' + String(labelErr));
  const fatal = new TextDecoder('utf-8', { fatal: true });
  let fatalErr = null;
  try { fatal.decode(Uint8Array.of(0xff)); } catch (err) { fatalErr = err.name; }
  if (fatalErr !== 'TypeError' || fatal.decode(Uint8Array.of(111, 107)) !== 'ok') {
    throw new Error('fatal-decoder:' + String(fatalErr));
  }

  const live = [];
  let quotaErr = null;
  try {
    for (let i = 0; i < 64; i++) live.push(new CompressionStream('gzip'));
  } catch (err) {
    quotaErr = err.name;
  }
  if (quotaErr !== 'QuotaExceededError' || live.length === 0 || live.length >= 40) {
    throw new Error('codec-quota:' + String(quotaErr) + ':' + live.length);
  }
  await live[0].readable.cancel();
  retained.push(live[0]);
  live[0] = new CompressionStream('gzip');
  let fullAgain = null;
  try { new CompressionStream('gzip'); } catch (err) { fullAgain = err.name; }
  if (fullAgain !== 'QuotaExceededError') throw new Error('full-again:' + String(fullAgain));
  for (const s of live) {
    retained.push(s);
    await s.readable.cancel();
    await s.writable.abort();
  }

  const input = new TextEncoder().encode('roundtrip-ok');
  const comp = new CompressionStream('gzip');
  const cw = comp.writable.getWriter();
  await cw.write(input);
  await cw.close();
  const compressed = await readAll(comp.readable);
  const decomp = new DecompressionStream('gzip');
  const dw = decomp.writable.getWriter();
  await dw.write(compressed);
  await dw.close();
  const decoded = new TextDecoder().decode(await readAll(decomp.readable));
  if (decoded !== 'roundtrip-ok') throw new Error('roundtrip:' + decoded);

  return new Response('ok');
 }}"#,
    ));
    let warm = ContextPolicy::Reusable;
    assert_eq!(call(&e, &g, "noop", warm).await, "ok");
    let baseline = collect(&e).await;
    assert_eq!(call(&e, &g, "hold-readable", warm).await, "held");
    let held = collect(&e).await;
    assert_eq!(held.codecs, 1);
    assert!(held.native_handle_bytes > baseline.native_handle_bytes);
    assert_eq!(call(&e, &g, "run", warm).await, "ok");
    let after = collect(&e).await;
    assert_eq!(after.isolate_id, baseline.isolate_id);
    assert_eq!(after.codecs, 0);
    assert_eq!(after.crypto_keys, 0);
    assert_eq!(after.decoders, baseline.decoders);
    assert_eq!(after.native_handle_bytes, baseline.native_handle_bytes);
    e.shutdown().await;
}

const INDEPENDENT_HANDLER: &str = r#"
let decoder, key;
const isolatedHeld = [];
export default { async fetch(req) {
 if (req.url.endsWith('/start')) {
   decoder = new TextDecoder();
   decoder.decode(Uint8Array.of(0xe2), { stream: true });
   key = await crypto.subtle.importKey('raw', new Uint8Array(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
   return new Response('ready');
 }
 if (req.url.endsWith('/work')) {
   const tmp = new TextDecoder().decode(Uint8Array.of(97));
   const tmpKey = await crypto.subtle.importKey('raw', new Uint8Array(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
   const sig = await crypto.subtle.sign('HMAC', tmpKey, Uint8Array.of(1));
   const closed = new CompressionStream('gzip');
   const cw = closed.writable.getWriter();
   await cw.write(Uint8Array.of(1, 2, 3));
   await cw.close();
   const cancelled = new CompressionStream('gzip');
   await cancelled.readable.cancel();
   if (tmp !== 'a' || sig.byteLength !== 32) throw new Error('bad-work');
   return new Response('ok');
 }
 if (req.url.endsWith('/hold-isolated')) {
   isolatedHeld.push(
     new TextDecoder(),
     await crypto.subtle.importKey('raw', new Uint8Array(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
     new CompressionStream('gzip'),
   );
   return new Response('isolated-ok');
 }
 if (req.url.endsWith('/finish')) {
   const text = decoder.decode(Uint8Array.of(0x82, 0xac));
   const mac = await crypto.subtle.sign('HMAC', key, Uint8Array.of(7, 8));
   return new Response(text + '/' + mac.byteLength);
 }
 return new Response('unknown');
}}"#;

#[tokio::test]
async fn eviction_cleans_held_resources_while_neighbor_and_system_handler_run_independently() {
    let e = engine();
    let proj_a = Arc::new(ModuleGraph::single_esm(
        "proj-a",
        1,
        "a.js",
        r#"
 const held = [];
 export default { async fetch(req) {
  if (req.url.endsWith('/saturate')) {
    held.push(
      await crypto.subtle.importKey('raw', new Uint8Array(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    );
    held.push(new CompressionStream('gzip'));
    const tds = new TextDecoderStream();
    const tw = tds.writable.getWriter();
    await tw.write(Uint8Array.of(0xe2));
    held.push(tds, tw);
    try {
      for (let i = 0; i < 9000; i++) held.push(new TextDecoder());
    } catch (err) {
      return new Response(err.name);
    }
    return new Response('missing-limit');
  }
  return new Response('ok');
 }}"#,
    ));
    let proj_b = Arc::new(ModuleGraph::single_esm(
        "proj-b",
        1,
        "b.js",
        INDEPENDENT_HANDLER,
    ));
    let sys = Arc::new(ModuleGraph::single_esm(
        "sys-handler",
        1,
        "sys.js",
        INDEPENDENT_HANDLER,
    ));

    let warm = ContextPolicy::Reusable;
    let isolated = ContextPolicy::Isolated;

    assert_eq!(
        call_with_grant(&e, &proj_b, "start", warm, Some(scope("proj-b", false))).await,
        "ready"
    );
    assert_eq!(
        call_with_grant(&e, &sys, "start", warm, Some(scope("sys-handler", true))).await,
        "ready"
    );
    let before_a = collect(&e).await;
    assert_eq!(before_a.native_contexts, 2);
    assert_eq!(before_a.crypto_keys, 2);
    assert_eq!(before_a.codecs, 0);

    assert_eq!(
        call_with_grant(&e, &proj_a, "saturate", warm, Some(scope("proj-a", false))).await,
        "QuotaExceededError"
    );
    let during_a = collect(&e).await;
    assert_eq!(during_a.isolate_id, before_a.isolate_id);
    assert_eq!(during_a.native_contexts, 3);
    assert_eq!(during_a.crypto_keys, before_a.crypto_keys + 1);
    assert_eq!(during_a.codecs, 1);
    assert_eq!(
        during_a.decoders + during_a.crypto_keys + during_a.codecs,
        before_a.decoders + before_a.crypto_keys + before_a.codecs + 8192
    );
    assert!(during_a.native_handle_bytes > before_a.native_handle_bytes);

    // Neighbor project and system handler keep running independently while proj-a is saturated.
    assert_eq!(
        call_with_grant(&e, &proj_b, "work", warm, Some(scope("proj-b", false))).await,
        "ok"
    );
    assert_eq!(
        call_with_grant(&e, &sys, "work", warm, Some(scope("sys-handler", true))).await,
        "ok"
    );
    assert_eq!(
        call_with_grant(
            &e,
            &sys,
            "hold-isolated",
            isolated,
            Some(scope("sys-handler", true))
        )
        .await,
        "isolated-ok"
    );

    // Evicting proj-a removes all of its held decoders, keys, codecs, and bytes.
    e.evict_module("proj-a", None);
    let after_evict_a = collect(&e).await;
    assert_eq!(after_evict_a.isolate_id, before_a.isolate_id);
    assert_eq!(after_evict_a.native_contexts, before_a.native_contexts);
    assert_eq!(after_evict_a.decoders, before_a.decoders);
    assert_eq!(after_evict_a.crypto_keys, before_a.crypto_keys);
    assert_eq!(after_evict_a.codecs, 0);
    assert_eq!(
        after_evict_a.native_handle_bytes,
        before_a.native_handle_bytes
    );

    // Neighbor project and system handler stay warm and their retained handles still work.
    let hits = e.stats().context_cache_hits;
    assert_eq!(
        call_with_grant(&e, &proj_b, "finish", warm, Some(scope("proj-b", false))).await,
        "€/32"
    );
    assert_eq!(
        call_with_grant(&e, &sys, "finish", warm, Some(scope("sys-handler", true))).await,
        "€/32"
    );
    assert_eq!(e.stats().context_cache_hits - hits, 2);

    e.evict_module("proj-b", None);
    e.evict_module("sys-handler", None);
    let empty = collect(&e).await;
    assert_eq!(empty.native_contexts, 0);
    assert_eq!(empty.decoders, 0);
    assert_eq!(empty.codecs, 0);
    assert_eq!(empty.crypto_keys, 0);
    assert_eq!(empty.native_handle_bytes, 0);
    e.shutdown().await;
}
