use crate::crypto::{CryptoKeyStore, handle_crypto_op};
use crate::encoding::{
    NativeHandleRegistry, mutate_url, parse_url, url_pattern_compile, url_pattern_exec,
};
use crate::host_budget::{HostBudget, Reservation};
use crate::native_resources::{Resource, Resources};
use crate::structured_clone::native_structured_clone;
use mosetta_host_api::{
    EngineError, HostOpRequest, HostOps, HttpResponseHead, InvocationGrant, LogLevel,
};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::mpsc;

const JS_CORE: &str = include_str!("js/01_core.js");
const JS_STREAMS_FETCH: &str = include_str!("js/02_streams_fetch.js");
const JS_CRYPTO_RUNTIME: &str = include_str!("js/03_crypto_runtime.js");

/// Commands emitted synchronously by JS native callbacks into the worker's Tokio LocalSet loop.
pub enum LoopCommand {
    ScheduleTimer { inv_id: u64, id: u64, delay_ms: u64, repeat: bool },
    CancelTimer { inv_id: u64, id: u64 },
    StartHostOp {
        inv_id: u64,
        id: u64,
        op: Box<HostOpRequest>,
        reservation: Reservation,
    },
    StreamHead { inv_id: u64, head: HttpResponseHead, is_stream: bool },
    StreamChunk { inv_id: u64, write_id: u64, bytes: Vec<u8> },
    StreamEnd { inv_id: u64 },
    StreamError { inv_id: u64, msg: String },
    InvocationDone { inv_id: u64, ok: bool, detail: String },
}

/// Active per-invocation handle registered in a warm context for the duration of one invocation.
pub struct ActiveInvocation {
    pub cmd_tx: mpsc::UnboundedSender<LoopCommand>,
    pub grant: Arc<InvocationGrant>,
    pub budget: Rc<HostBudget>,
    pub host_ops: Arc<dyn HostOps>,
}

/// Per-context native state stored inside a V8 `Context` slot.
pub struct ContextState {
    pub started_at: Instant,
    pub handles: Arc<NativeHandleRegistry>,
    pub crypto: Arc<CryptoKeyStore>,
    pub(crate) resources: Resources,
    pub active: RefCell<HashMap<u64, ActiveInvocation>>,
    pub current_inv: Cell<Option<u64>>,
}

impl ContextState {
    pub fn new() -> Rc<Self> {
        Rc::new(Self {
            started_at: Instant::now(),
            handles: Arc::new(NativeHandleRegistry::default()),
            crypto: Arc::new(CryptoKeyStore::default()),
            resources: Resources::default(),
            active: RefCell::new(HashMap::new()),
            current_inv: Cell::new(None),
        })
    }

    pub fn resolve_inv_id(&self, explicit_inv_id: u64) -> Option<u64> {
        if explicit_inv_id != 0 {
            Some(explicit_inv_id)
        } else {
            self.current_inv.get()
        }
    }
}

/// Keep these handles with the realm lease, never in its context slot. A slot
/// owning strong handles to its own functions would prevent collection.
pub struct RuntimeCallbacks {
    pub dispatch: v8::Global<v8::Function>,
    pub cancel: v8::Global<v8::Function>,
    pub timer: v8::Global<v8::Function>,
    pub host_result: v8::Global<v8::Function>,
    pub stream_result: v8::Global<v8::Function>,
}

/// Install all native Rust bindings and evaluate the 3-part Web API bootstrap into `context`.
pub fn install_web_api(
    scope: &mut v8::PinScope<'_, '_>,
) -> Result<(Rc<ContextState>, RuntimeCallbacks), EngineError> {
    let state = ContextState::new();
    let context = scope.get_current_context();
    context.set_slot(state.clone());

    let global = context.global(scope);
    register_fn(scope, global, "__nativeNowMs", cb_now_ms);
    register_fn(scope, global, "__nativeLog", cb_log);
    register_fn(scope, global, "__nativeGetAsyncCtx", cb_get_async_ctx);
    register_fn(scope, global, "__nativeSetAsyncCtx", cb_set_async_ctx);
    register_fn(scope, global, "__nativeSetTimer", cb_set_timer);
    register_fn(scope, global, "__nativeClearTimer", cb_clear_timer);
    register_fn(scope, global, "__nativeDecoderCreate", cb_decoder_create);
    register_fn(scope, global, "__nativeDecoderDecode", cb_decoder_decode);
    register_fn(scope, global, "__nativeCompressCreate", cb_compress_create);
    register_fn(scope, global, "__nativeCompressWrite", cb_compress_write);
    register_fn(scope, global, "__nativeCompressFinish", cb_compress_finish);
    register_fn(scope, global, "__nativeCompressDrop", cb_compress_drop);
    register_fn(scope, global, "__nativeUrlParse", cb_url_parse);
    register_fn(scope, global, "__nativeUrlMutate", cb_url_mutate);
    register_fn(scope, global, "__nativeUrlPatternCompile", cb_url_pattern_compile);
    register_fn(scope, global, "__nativeUrlPatternExec", cb_url_pattern_exec);
    register_fn(scope, global, "__nativeStructuredClone", native_structured_clone);
    register_fn(scope, global, "__nativeCrypto", cb_crypto);
    register_fn(scope, global, "__nativeHostOpStart", cb_host_op_start);
    register_fn(scope, global, "__nativeStreamHead", cb_stream_head);
    register_fn(scope, global, "__nativeStreamChunk", cb_stream_chunk);
    register_fn(scope, global, "__nativeStreamEnd", cb_stream_end);
    register_fn(scope, global, "__nativeStreamError", cb_stream_error);
    register_fn(scope, global, "__nativeInvocationDone", cb_invocation_done);

    for (name, src) in [
        ("mosetta:web_api/01_core.js", JS_CORE),
        ("mosetta:web_api/02_streams_fetch.js", JS_STREAMS_FETCH),
        ("mosetta:web_api/03_crypto_runtime.js", JS_CRYPTO_RUNTIME),
    ] {
        eval_bootstrap(scope, name, src)?;
    }

    // Take the callbacks out of the global object before loading any module.
    let take = |name: &str| {
        let missing = || EngineError::Internal(format!("missing V8 bootstrap callback {name}"));
        let key = v8::String::new(scope, name).ok_or_else(missing)?;
        let callback = global.get(scope, key.into())
            .and_then(|value| v8::Local::<v8::Function>::try_from(value).ok())
            .ok_or_else(missing)?;
        if global.delete(scope, key.into()) != Some(true) {
            return Err(missing());
        }
        Ok(v8::Global::new(scope, callback))
    };
    let callbacks = RuntimeCallbacks {
        dispatch: take("__mosettaDispatch")?,
        cancel: take("__mosettaCancelActive")?,
        timer: take("__mosettaFireTimer")?,
        host_result: take("__mosettaResolveHostOp")?,
        stream_result: take("__mosettaResolveStreamWrite")?,
    };
    Ok((state, callbacks))
}

fn eval_bootstrap(
    scope: &mut v8::PinScope<'_, '_>,
    name: &str,
    src: &str,
) -> Result<(), EngineError> {
    v8::tc_scope!(let tc, scope);
    let origin = crate::modules::make_script_origin(tc, name, false);
    let code = v8::String::new(tc, src)
        .ok_or_else(|| EngineError::Internal(format!("Failed to allocate bootstrap {name}")))?;
    let script = v8::Script::compile(tc, code, Some(&origin)).ok_or_else(|| {
        EngineError::Internal(crate::modules::format_tc_error(
            tc,
            &format!("Bootstrap compile failed: {name}"),
        ))
    })?;
    script.run(tc).ok_or_else(|| {
        EngineError::Internal(crate::modules::format_tc_error(
            tc,
            &format!("Bootstrap eval failed: {name}"),
        ))
    })?;
    Ok(())
}

fn register_fn(
    scope: &mut v8::PinScope<'_, '_>,
    global: v8::Local<v8::Object>,
    name: &str,
    cb: impl v8::MapFnTo<v8::FunctionCallback>,
) {
    let key = v8::String::new(scope, name).unwrap();
    let func = v8::Function::builder(cb).build(scope).unwrap();
    global.set(scope, key.into(), func.into());
}

fn throw_str(scope: &mut v8::PinScope<'_, '_>, msg: &str) {
    let s = v8::String::new(scope, msg).unwrap();
    let e = v8::Exception::error(scope, s);
    scope.throw_exception(e);
}

fn extract_bytes(_scope: &mut v8::PinScope<'_, '_>, val: v8::Local<v8::Value>) -> Vec<u8> {
    if let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(val) {
        let len = view.byte_length();
        let mut out = vec![0u8; len];
        if len > 0 {
            view.copy_contents(&mut out);
        }
        return out;
    }
    if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(val) {
        let len = ab.byte_length();
        if len == 0 {
            return Vec::new();
        }
        let store = ab.get_backing_store();
        let mut out = vec![0u8; len];
        for (i, cell) in store.iter().take(len).enumerate() {
            out[i] = cell.get();
        }
        return out;
    }
    Vec::new()
}

pub fn make_uint8_array<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    bytes: Vec<u8>,
) -> v8::Local<'s, v8::Uint8Array> {
    let len = bytes.len();
    let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
    let ab = v8::ArrayBuffer::with_backing_store(scope, &store);
    v8::Uint8Array::new(scope, ab, 0, len).unwrap()
}

fn get_state(scope: &v8::PinScope<'_, '_>) -> Option<Rc<ContextState>> {
    scope.get_current_context().get_slot::<ContextState>()
}

fn cb_now_ms(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let ms = get_state(scope)
        .map(|s| s.started_at.elapsed().as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    rv.set(v8::Number::new(scope, ms).into());
}

fn cb_log(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let level_str = args.get(0).to_rust_string_lossy(scope);
    let msg = args.get(1).to_rust_string_lossy(scope);
    let level = match level_str.as_str() {
        "debug" => LogLevel::Debug,
        "info" => LogLevel::Info,
        "warn" => LogLevel::Warn,
        "error" => LogLevel::Error,
        _ => LogLevel::Log,
    };
    if let Some(state) = get_state(scope)
        && let Some(inv_id) = state.current_inv.get()
        && let Some(active) = state.active.borrow().get(&inv_id)
    {
        active.host_ops.log(&active.grant, level, msg);
    }
}

fn cb_get_async_ctx(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let val = scope.get_continuation_preserved_embedder_data();
    rv.set(val);
}

fn cb_set_async_ctx(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    scope.set_continuation_preserved_embedder_data(args.get(0));
}

fn cb_set_timer(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let delay_ms = args.get(1).number_value(scope).unwrap_or(0.0).max(0.0) as u64;
    let repeat = args.get(2).boolean_value(scope);
    if let Some(state) = get_state(scope)
        && let Some(inv_id) = state.current_inv.get()
        && let Some(active) = state.active.borrow().get(&inv_id)
    {
        let _ = active.cmd_tx.send(LoopCommand::ScheduleTimer {
            inv_id,
            id,
            delay_ms,
            repeat,
        });
    }
}

fn cb_clear_timer(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    if let Some(state) = get_state(scope)
        && let Some(inv_id) = state.current_inv.get()
        && let Some(active) = state.active.borrow().get(&inv_id)
    {
        let _ = active
            .cmd_tx
            .send(LoopCommand::CancelTimer { inv_id, id });
    }
}

fn cb_decoder_create(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let label = args.get(0).to_rust_string_lossy(scope);
    let fatal = args.get(1).boolean_value(scope);
    let ignore_bom = args.get(2).boolean_value(scope);
    let Some(state) = get_state(scope) else {
        throw_str(scope, "Internal:missing context state");
        return;
    };
    match state.handles.create_decoder(&label, fatal, ignore_bom) {
        Ok((id, encoding)) => {
            if let Err(msg) = state.track(scope, Resource::Decoder(id), args.get(3), NativeHandleRegistry::decoder_bytes()) {
                throw_str(scope, msg);
                return;
            }
            let json = serde_json::json!({ "id": id, "encoding": encoding }).to_string();
            rv.set(v8::String::new(scope, &json).unwrap().into());
        }
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_decoder_decode(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let bytes = extract_bytes(scope, args.get(1));
    let stream = args.get(2).boolean_value(scope);
    let Some(state) = get_state(scope) else {
        throw_str(scope, "Internal:missing context state");
        return;
    };
    if !state.owns(scope, Resource::Decoder(id), args.get(3)) {
        throw_str(scope, "TypeError:Invalid TextDecoder owner");
        return;
    }
    match state.handles.decode_chunk(id, &bytes, stream) {
        Ok(text) => rv.set(v8::String::new(scope, &text).unwrap().into()),
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_compress_create(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let kind = args.get(0).to_rust_string_lossy(scope);
    let format = args.get(1).to_rust_string_lossy(scope);
    let Some(state) = get_state(scope) else {
        throw_str(scope, "Internal:missing context state");
        return;
    };
    match state.handles.create_compression(&kind, &format) {
        Ok(id) => match state.track(scope, Resource::Codec(id), args.get(2), NativeHandleRegistry::codec_bytes()) {
            Ok(()) => rv.set(v8::Number::new(scope, id as f64).into()),
            Err(msg) => throw_str(scope, msg),
        },
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_compress_write(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let bytes = extract_bytes(scope, args.get(1));
    let Some(state) = get_state(scope) else {
        throw_str(scope, "Internal:missing context state");
        return;
    };
    if !state.owns(scope, Resource::Codec(id), args.get(2)) {
        throw_str(scope, "TypeError:Inactive compression stream");
        return;
    }
    match state.handles.compression_write(id, &bytes) {
        Ok(out) => rv.set(make_uint8_array(scope, out).into()),
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_compress_finish(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let Some(state) = get_state(scope) else {
        throw_str(scope, "Internal:missing context state");
        return;
    };
    if !state.owns(scope, Resource::Codec(id), args.get(1)) {
        throw_str(scope, "TypeError:Inactive compression stream");
        return;
    }
    let output = state.handles.compression_finish(id);
    state.discard(Resource::Codec(id));
    match output {
        Ok(out) => rv.set(make_uint8_array(scope, out).into()),
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_compress_drop(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    if let Some(state) = get_state(scope)
        && state.owns(scope, Resource::Codec(id), args.get(1))
    {
        state.discard(Resource::Codec(id));
    }
}

fn cb_url_parse(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let input = args.get(0).to_rust_string_lossy(scope);
    let base_arg = args.get(1);
    let base = if base_arg.is_null_or_undefined() {
        None
    } else {
        Some(base_arg.to_rust_string_lossy(scope))
    };
    match parse_url(&input, base.as_deref()) {
        Ok(parts) => {
            let json = serde_json::to_string(&parts).unwrap();
            rv.set(v8::String::new(scope, &json).unwrap().into());
        }
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_url_mutate(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let href = args.get(0).to_rust_string_lossy(scope);
    let field = args.get(1).to_rust_string_lossy(scope);
    let value = args.get(2).to_rust_string_lossy(scope);
    match mutate_url(&href, &field, &value) {
        Ok(parts) => {
            let json = serde_json::to_string(&parts).unwrap();
            rv.set(v8::String::new(scope, &json).unwrap().into());
        }
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_url_pattern_compile(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let payload = args.get(0).to_rust_string_lossy(scope);
    match url_pattern_compile(&payload) {
        Ok(val) => rv.set(v8::String::new(scope, &val.to_string()).unwrap().into()),
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_url_pattern_exec(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let payload = args.get(0).to_rust_string_lossy(scope);
    let input = args.get(1).to_rust_string_lossy(scope);
    let base_arg = args.get(2);
    let base = if base_arg.is_null_or_undefined() {
        None
    } else {
        Some(base_arg.to_rust_string_lossy(scope))
    };
    match url_pattern_exec(&payload, &input, base.as_deref()) {
        Ok(val) => rv.set(v8::String::new(scope, &val.to_string()).unwrap().into()),
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_crypto(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let op_json = args.get(0).to_rust_string_lossy(scope);
    let d1 = extract_bytes(scope, args.get(1));
    let d2 = extract_bytes(scope, args.get(2));
    let Some(state) = get_state(scope) else {
        throw_str(scope, "Internal:missing context state");
        return;
    };
    match handle_crypto_op(&state.crypto, &op_json, &d1, &d2, |id| {
        state.owns(scope, Resource::Key(id), args.get(3))
    }) {
        Ok((meta, bytes)) => {
            // Allocate both leases atomically; a rejected pair must leave neither key behind.
            let keys = [
                meta.get("keyId").or_else(|| meta.get("privateKeyId")).and_then(serde_json::Value::as_u64),
                meta.get("publicKeyId").and_then(serde_json::Value::as_u64),
            ];
            for (index, id) in keys.into_iter().enumerate() {
                let Some(id) = id else { continue };
                let cost = state.crypto.retained_bytes(id).unwrap_or(usize::MAX);
                if let Err(msg) = state.track(scope, Resource::Key(id), args.get(4 + index as i32), cost) {
                    for key in keys.into_iter().flatten() {
                        state.discard(Resource::Key(key));
                    }
                    throw_str(scope, msg);
                    return;
                }
            }
            let arr = v8::Array::new(scope, 2);
            let meta_str = v8::String::new(scope, &meta.to_string()).unwrap();
            let u8a = make_uint8_array(scope, bytes);
            arr.set_index(scope, 0, meta_str.into());
            arr.set_index(scope, 1, u8a.into());
            rv.set(arr.into());
        }
        Err(e) => throw_str(scope, &e),
    }
}

fn cb_host_op_start(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let explicit_inv_id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let id = args.get(1).number_value(scope).unwrap_or(0.0) as u64;
    let Some(state) = get_state(scope) else {
        throw_str(scope, "TypeError:Inactive invocation binding");
        return;
    };
    let active = state.active.borrow();
    let Some((inv_id, inv)) = state.resolve_inv_id(explicit_inv_id)
        .and_then(|key| active.get(&key).map(|inv| (key, inv)))
        .filter(|(_, inv)| inv.grant.is_active())
    else {
        throw_str(scope, "TypeError:Inactive invocation binding");
        return;
    };
    let Ok(json) = v8::Local::<v8::String>::try_from(args.get(2)) else {
        throw_str(scope, "TypeError:Invalid HostOpRequest payload");
        return;
    };
    let buffer = args.get(3);
    let len = v8::Local::<v8::ArrayBufferView>::try_from(buffer).map(|v| v.byte_length())
        .or_else(|_| v8::Local::<v8::ArrayBuffer>::try_from(buffer).map(|b| b.byte_length()))
        .unwrap_or(0);
    let Some(reservation) = inv.budget.reserve(json.utf8_length(scope).saturating_add(len)) else {
        throw_str(scope, "RangeError:HostOp queue limit exceeded");
        return;
    };
    let op_json = json.to_rust_string_lossy(scope);
    let Ok(mut op) = serde_json::from_str::<HostOpRequest>(&op_json) else {
        throw_str(scope, "TypeError:Invalid HostOpRequest payload");
        return;
    };
    // The response store cannot accept entries larger than 2 MiB even without
    // metadata. Preserve the best-effort cache miss without copying this body.
    if matches!(&op, HostOpRequest::Cache { response: Some(_), .. }) && len > (2 << 20) {
        rv.set_bool(false);
        return;
    }
    let body_bytes = extract_bytes(scope, buffer);
    // Attach binary payload without base64 JSON overhead
    match &mut op {
        HostOpRequest::Fetch { request, .. } => {
            request.body = body_bytes;
        }
        HostOpRequest::InvokeWorker { request, .. } => {
            request.body = body_bytes;
        }
        HostOpRequest::EvalDynamic { request, .. } => {
            request.body = body_bytes;
        }
        HostOpRequest::Cache { response: Some(response), .. } => {
            response.body = body_bytes;
        }
        HostOpRequest::StorePut { body, .. } => {
            *body = body_bytes;
        }
        _ => {}
    }

    if inv.cmd_tx.send(LoopCommand::StartHostOp {
        inv_id, id, op: Box::new(op), reservation,
    }).is_err() {
        throw_str(scope, "TypeError:Inactive invocation binding");
    }
}

fn cb_stream_head(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let explicit_inv_id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let head_json = args.get(1).to_rust_string_lossy(scope);
    let is_stream = args.get(2).boolean_value(scope);
    // Never coerce guest objects to strings while the active invocation is borrowed.
    let events = v8::Local::<v8::String>::try_from(args.get(3))
        .ok()
        .filter(|s| s.length() <= 64 * 1024)
        .map(|s| s.to_rust_string_lossy(scope));
    if let Ok(head) = serde_json::from_str::<HttpResponseHead>(&head_json)
        && let Some(state) = get_state(scope)
        && let Some(inv_id) = state.resolve_inv_id(explicit_inv_id)
        && let Some(active) = state.active.borrow().get(&inv_id)
    {
        if let Some(events) = events {
            active.grant.report_events(events);
        }
        let _ = active.cmd_tx.send(LoopCommand::StreamHead {
            inv_id,
            head,
            is_stream,
        });
    }
}

fn cb_stream_chunk(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let explicit_inv_id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let bytes = extract_bytes(scope, args.get(1));
    let write_id = args.get(2).number_value(scope).unwrap_or(0.0) as u64;
    if let Some(state) = get_state(scope)
        && let Some(inv_id) = state.resolve_inv_id(explicit_inv_id)
        && let Some(active) = state.active.borrow().get(&inv_id)
    {
        let _ = active.cmd_tx.send(LoopCommand::StreamChunk {
            inv_id,
            write_id,
            bytes,
        });
    }
}

fn cb_stream_end(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let explicit_inv_id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    if let Some(state) = get_state(scope)
        && let Some(inv_id) = state.resolve_inv_id(explicit_inv_id)
        && let Some(active) = state.active.borrow().get(&inv_id)
    {
        let _ = active.cmd_tx.send(LoopCommand::StreamEnd { inv_id });
    }
}

fn cb_stream_error(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let explicit_inv_id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let msg = args.get(1).to_rust_string_lossy(scope);
    if let Some(state) = get_state(scope)
        && let Some(inv_id) = state.resolve_inv_id(explicit_inv_id)
        && let Some(active) = state.active.borrow().get(&inv_id)
    {
        let _ = active
            .cmd_tx
            .send(LoopCommand::StreamError { inv_id, msg });
    }
}

fn cb_invocation_done(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let explicit_inv_id = args.get(0).number_value(scope).unwrap_or(0.0) as u64;
    let ok = args.get(1).boolean_value(scope);
    let detail = args.get(2).to_rust_string_lossy(scope);
    if let Some(state) = get_state(scope)
        && let Some(inv_id) = state.resolve_inv_id(explicit_inv_id)
        && let Some(active) = state.active.borrow().get(&inv_id)
    {
        let _ = active
            .cmd_tx
            .send(LoopCommand::InvocationDone { inv_id, ok, detail });
    }
}
