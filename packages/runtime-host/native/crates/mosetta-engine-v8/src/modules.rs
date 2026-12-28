use crate::code_cache::CodeCache;
use base64::Engine as _;
use mosetta_host_api::{EngineError, ModuleEntry, ModuleFormat, ModuleGraph};
use std::cell::RefCell;
use std::collections::HashMap;
use std::num::NonZeroI32;
use std::rc::{Rc, Weak};
use std::sync::Arc;

/// The LRU and live calls own this registry. A context slot MUST only hold a weak reference:
/// owning the Global<Module> handles from their own JS realm prevents that realm from being
/// collected, including when evaluation fails before the context can reach the LRU.
pub struct ModuleRegistry {
    pub graph: Arc<ModuleGraph>,
    pub compiled: RefCell<HashMap<String, v8::Global<v8::Module>>>,
    pub id_to_specifier: RefCell<HashMap<NonZeroI32, String>>,
    /// Synthetic exports for JSON/Text/Bytes/Wasm modules, indexed by module identity hash.
    pub synthetic_exports: RefCell<HashMap<NonZeroI32, v8::Global<v8::Value>>>,
}

impl ModuleRegistry {
    pub fn new(graph: Arc<ModuleGraph>) -> Rc<Self> {
        Rc::new(Self {
            graph,
            compiled: RefCell::new(HashMap::new()),
            id_to_specifier: RefCell::new(HashMap::new()),
            synthetic_exports: RefCell::new(HashMap::new()),
        })
    }
}

pub fn make_script_origin<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    name: &str,
    is_module: bool,
) -> v8::ScriptOrigin<'s> {
    let resource_name = v8::String::new(scope, name).unwrap();
    let source_map_url = v8::String::new(scope, "").unwrap();
    v8::ScriptOrigin::new(
        scope,
        resource_name.into(),
        0,
        0,
        false,
        0,
        Some(source_map_url.into()),
        false,
        false,
        is_module,
        None,
    )
}

/// Compile (or return cached) ESM / synthetic module from the current context's `ModuleRegistry`.
pub fn compile_graph_module<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    registry: &Rc<ModuleRegistry>,
    specifier: &str,
) -> Result<v8::Local<'s, v8::Module>, String> {
    if let Some(existing) = registry.compiled.borrow().get(specifier) {
        return Ok(v8::Local::new(scope, existing));
    }

    let entry = registry
        .graph
        .modules
        .get(specifier)
        .ok_or_else(|| format!("Module not found in graph: {specifier}"))?;

    let module = compile_entry_module(scope, registry, specifier, entry)?;
    let hash = module.get_identity_hash();
    registry
        .id_to_specifier
        .borrow_mut()
        .insert(hash, specifier.to_string());
    registry
        .compiled
        .borrow_mut()
        .insert(specifier.to_string(), v8::Global::new(scope, module));

    // Recursively pre-compile all static module requests so instantiate_module resolution is pure lookup.
    let requests = module.get_module_requests();
    for i in 0..requests.length() {
        let Some(req_val) = requests.get(scope, i) else {
            continue;
        };
        let req_mod: v8::Local<v8::ModuleRequest> = req_val.cast();
        let dep_raw = req_mod.get_specifier().to_rust_string_lossy(scope);
        if let Some(dep_spec) = registry.graph.resolve(Some(specifier), &dep_raw) {
            compile_graph_module(scope, registry, &dep_spec)?;
        } else if dep_raw.starts_with("data:") {
            let data_mod = compile_data_url_module(scope, &dep_raw)?;
            let dep_hash = data_mod.get_identity_hash();
            registry
                .id_to_specifier
                .borrow_mut()
                .insert(dep_hash, dep_raw.clone());
            registry
                .compiled
                .borrow_mut()
                .insert(dep_raw, v8::Global::new(scope, data_mod));
        } else {
            return Err(format!(
                "Cannot resolve module '{dep_raw}' imported from '{specifier}'"
            ));
        }
    }

    Ok(module)
}

fn compile_entry_module<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    registry: &Rc<ModuleRegistry>,
    specifier: &str,
    entry: &ModuleEntry,
) -> Result<v8::Local<'s, v8::Module>, String> {
    match entry.format {
        ModuleFormat::Esm => {
            let src_str = entry
                .source_utf8()
                .map_err(|e| format!("Invalid UTF-8 in module '{specifier}': {e}"))?;
            compile_esm_source(scope, specifier, src_str)
        }
        ModuleFormat::Json => {
            let src_str = entry
                .source_utf8()
                .map_err(|e| format!("Invalid UTF-8 in JSON module '{specifier}': {e}"))?;
            let json_v8 = v8::String::new(scope, src_str)
                .ok_or_else(|| "Failed to allocate JSON string".to_string())?;
            let parsed = v8::json::parse(scope, json_v8)
                .ok_or_else(|| format!("Invalid JSON in module '{specifier}'"))?;
            create_default_synthetic_module(scope, registry, specifier, parsed)
        }
        ModuleFormat::Text => {
            let src_str = entry
                .source_utf8()
                .map_err(|e| format!("Invalid UTF-8 in text module '{specifier}': {e}"))?;
            let val = v8::String::new(scope, src_str)
                .ok_or_else(|| "Failed to allocate text string".to_string())?;
            create_default_synthetic_module(scope, registry, specifier, val.into())
        }
        ModuleFormat::Bytes => {
            let store = v8::ArrayBuffer::new_backing_store_from_vec(entry.source.clone()).make_shared();
            let ab = v8::ArrayBuffer::with_backing_store(scope, &store);
            let u8a = v8::Uint8Array::new(scope, ab, 0, entry.source.len())
                .ok_or_else(|| "Failed to create Uint8Array".to_string())?;
            create_default_synthetic_module(scope, registry, specifier, u8a.into())
        }
        ModuleFormat::Wasm => {
            let store = v8::ArrayBuffer::new_backing_store_from_vec(entry.source.clone()).make_shared();
            let ab = v8::ArrayBuffer::with_backing_store(scope, &store);
            let u8a = v8::Uint8Array::new(scope, ab, 0, entry.source.len())
                .ok_or_else(|| "Failed to create Wasm Uint8Array".to_string())?;
            let global = scope.get_current_context().global(scope);
            let wasm_key = v8::String::new(scope, "WebAssembly").unwrap();
            let wasm_obj: v8::Local<v8::Object> = global
                .get(scope, wasm_key.into())
                .ok_or_else(|| "WebAssembly global missing".to_string())?
                .cast();
            let mod_key = v8::String::new(scope, "Module").unwrap();
            let mod_ctor: v8::Local<v8::Function> = wasm_obj
                .get(scope, mod_key.into())
                .ok_or_else(|| "WebAssembly.Module missing".to_string())?
                .cast();
            let wasm_mod = mod_ctor
                .new_instance(scope, &[u8a.into()])
                .ok_or_else(|| format!("Failed to compile WebAssembly module '{specifier}'"))?;
            create_default_synthetic_module(scope, registry, specifier, wasm_mod.into())
        }
        ModuleFormat::Classic => {
            Err(format!("Module '{specifier}' is Classic format, not ESM"))
        }
    }
}

fn create_default_synthetic_module<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    registry: &Rc<ModuleRegistry>,
    specifier: &str,
    default_val: v8::Local<'s, v8::Value>,
) -> Result<v8::Local<'s, v8::Module>, String> {
    let mod_name = v8::String::new(scope, specifier).unwrap();
    let export_name = v8::String::new(scope, "default").unwrap();
    let module = v8::Module::create_synthetic_module(
        scope,
        mod_name,
        &[export_name],
        synthetic_eval_callback,
    );
    let hash = module.get_identity_hash();
    registry
        .synthetic_exports
        .borrow_mut()
        .insert(hash, v8::Global::new(scope, default_val));
    Ok(module)
}

fn synthetic_eval_callback<'s>(
    context: v8::Local<'s, v8::Context>,
    module: v8::Local<'s, v8::Module>,
) -> Option<v8::Local<'s, v8::Value>> {
    // SAFETY: V8 invokes synthetic module evaluation callback with an active isolate/context.
    v8::callback_scope!(unsafe let scope, context);
    let registry = context.get_slot::<Weak<ModuleRegistry>>()?.upgrade()?;
    let hash = module.get_identity_hash();
    let val_global = registry.synthetic_exports.borrow().get(&hash)?.clone();
    let val = v8::Local::new(scope, val_global);
    let export_name = v8::String::new(scope, "default").unwrap();
    let _ = module.set_synthetic_module_export(scope, export_name, val);
    let resolver = v8::PromiseResolver::new(scope)?;
    let undef = v8::undefined(scope);
    resolver.resolve(scope, undef.into());
    Some(resolver.get_promise(scope).into())
}

pub fn compile_esm_source<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    specifier: &str,
    code: &str,
) -> Result<v8::Local<'s, v8::Module>, String> {
    v8::tc_scope!(let tc, scope);
    let origin = make_script_origin(tc, specifier, true);
    let source_str = v8::String::new(tc, code)
        .ok_or_else(|| format!("Failed to allocate source string for '{specifier}'"))?;
    let compiled = if let Some(cache) = tc.get_slot::<Rc<CodeCache>>().cloned() {
        cache.compile(tc, &origin, source_str, specifier, code)
    } else {
        let mut source = v8::script_compiler::Source::new(source_str, Some(&origin));
        v8::script_compiler::compile_module(tc, &mut source)
    };
    match compiled {
        Some(m) => Ok(m),
        None => {
            let msg = format_tc_error(tc, &format!("Failed to compile ESM '{specifier}'"));
            Err(msg)
        }
    }
}

pub fn compile_data_url_module<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    url: &str,
) -> Result<v8::Local<'s, v8::Module>, String> {
    let rest = url
        .strip_prefix("data:")
        .ok_or_else(|| format!("Invalid data URL: {url}"))?;
    let (meta, payload) = rest
        .split_once(',')
        .ok_or_else(|| format!("Malformed data URL: {url}"))?;
    let is_base64 = meta.split(';').any(|p| p.eq_ignore_ascii_case("base64"));
    let mime = meta.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if !matches!(
        mime.as_str(),
        "" | "text/javascript" | "application/javascript" | "text/ecmascript" | "application/ecmascript"
    ) {
        return Err(format!("Unsupported data URL MIME type for ESM import: '{mime}'"));
    }
    let source = if is_base64 {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(payload.trim())
            .map_err(|e| format!("Invalid base64 in data URL: {e}"))?;
        String::from_utf8(decoded).map_err(|e| format!("Invalid UTF-8 in data URL: {e}"))?
    } else {
        percent_encoding::percent_decode_str(payload)
            .decode_utf8()
            .map_err(|e| format!("Invalid UTF-8 in data URL: {e}"))?
            .into_owned()
    };
    compile_esm_source(scope, url, &source)
}

/// Static `import` resolution callback used by `v8::Module::instantiate_module`.
pub fn resolve_module_callback<'s>(
    context: v8::Local<'s, v8::Context>,
    specifier: v8::Local<'s, v8::String>,
    _import_attributes: v8::Local<'s, v8::FixedArray>,
    referrer: v8::Local<'s, v8::Module>,
) -> Option<v8::Local<'s, v8::Module>> {
    v8::callback_scope!(unsafe let scope, context);
    let registry = context.get_slot::<Weak<ModuleRegistry>>()?.upgrade()?;
    let spec_str = specifier.to_rust_string_lossy(scope);
    let ref_hash = referrer.get_identity_hash();
    let referrer_spec = registry.id_to_specifier.borrow().get(&ref_hash).cloned();

    let resolved_key = if spec_str.starts_with("data:") {
        Some(spec_str.clone())
    } else {
        registry.graph.resolve(referrer_spec.as_deref(), &spec_str)
    };

    if let Some(key) = resolved_key
        && let Some(global_mod) = registry.compiled.borrow().get(&key) {
            return Some(v8::Local::new(scope, global_mod));
        }

    let err_msg = v8::String::new(scope, &format!("Cannot resolve module '{spec_str}'")).unwrap();
    let err = v8::Exception::type_error(scope, err_msg);
    scope.throw_exception(err);
    None
}

/// Dynamic `import(specifier)` callback supporting both in-graph modules and `data:` ESM URLs.
pub fn dynamic_import_callback<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    _host_defined_options: v8::Local<'s, v8::Data>,
    resource_name: v8::Local<'s, v8::Value>,
    specifier: v8::Local<'s, v8::String>,
    _import_attributes: v8::Local<'s, v8::FixedArray>,
) -> Option<v8::Local<'s, v8::Promise>> {
    let resolver = v8::PromiseResolver::new(scope)?;
    let promise = resolver.get_promise(scope);

    let spec_str = specifier.to_rust_string_lossy(scope);
    let referrer_str = resource_name.to_rust_string_lossy(scope);
    let context = scope.get_current_context();

    let result: Result<v8::Local<v8::Value>, String> = (|| {
        let module = if spec_str.starts_with("data:") {
            compile_data_url_module(scope, &spec_str)?
        } else {
            let registry = context
                .get_slot::<Weak<ModuleRegistry>>()
                .and_then(|weak| weak.upgrade())
                .ok_or_else(|| format!("Module registry unavailable for dynamic import '{spec_str}'"))?;
            let resolved = registry
                .graph
                .resolve(Some(&referrer_str), &spec_str)
                .ok_or_else(|| format!("Cannot resolve dynamic import '{spec_str}'"))?;
            compile_graph_module(scope, &registry, &resolved)?
        };

        v8::tc_scope!(let tc, scope);
        if module.get_status() == v8::ModuleStatus::Uninstantiated
            && module
                .instantiate_module(tc, resolve_module_callback)
                .is_none()
        {
            return Err(format_tc_error(tc, &format!("Failed to instantiate '{spec_str}'")));
        }
        if module.get_status() == v8::ModuleStatus::Instantiated {
            let eval_val = module
                .evaluate(tc)
                .ok_or_else(|| format_tc_error(tc, &format!("Failed to evaluate '{spec_str}'")))?;
            if let Ok(eval_promise) = v8::Local::<v8::Promise>::try_from(eval_val) {
                tc.perform_microtask_checkpoint();
                if eval_promise.state() == v8::PromiseState::Rejected {
                    let reason = eval_promise.result(tc).to_rust_string_lossy(tc);
                    return Err(reason);
                }
            }
        }
        Ok(module.get_module_namespace())
    })();

    match result {
        Ok(ns) => {
            resolver.resolve(scope, ns);
        }
        Err(msg) => {
            let err_str = v8::String::new(scope, &msg).unwrap();
            let err = v8::Exception::type_error(scope, err_str);
            resolver.reject(scope, err);
        }
    }
    Some(promise)
}

/// Evaluate the entrypoint of a `ModuleGraph` (either native ESM or Classic script) and store the
/// resolved handler on `globalThis.__mosetta_entry__`.
pub fn load_entrypoint(
    scope: &mut v8::PinScope<'_, '_>,
    graph: Arc<ModuleGraph>,
) -> Result<Rc<ModuleRegistry>, EngineError> {
    let context = scope.get_current_context();
    let registry = ModuleRegistry::new(graph.clone());
    context.set_slot(Rc::new(Rc::downgrade(&registry)));

    let entry_spec = graph.entry.clone();
    let entry = graph
        .modules
        .get(&entry_spec)
        .ok_or_else(|| EngineError::ModuleLoadError(format!("Missing entrypoint '{entry_spec}'")))?;

    match entry.format {
        ModuleFormat::Classic => {
            let code = entry
                .source_utf8()
                .map_err(|e| EngineError::ModuleLoadError(format!("Invalid UTF-8: {e}")))?;
            v8::tc_scope!(let tc, scope);
            let origin = make_script_origin(tc, &entry_spec, false);
            let code_v8 = v8::String::new(tc, code)
                .ok_or_else(|| EngineError::ModuleLoadError("Failed to allocate script".into()))?;
            let script = v8::Script::compile(tc, code_v8, Some(&origin))
                .ok_or_else(|| EngineError::ModuleLoadError(format_tc_error(tc, "Classic compile failed")))?;
            script
                .run(tc)
                .ok_or_else(|| EngineError::ModuleLoadError(format_tc_error(tc, "Classic eval failed")))?;
            tc.perform_microtask_checkpoint();
            Ok(registry)
        }
        ModuleFormat::Esm => {
            let module = compile_graph_module(scope, &registry, &entry_spec)
                .map_err(EngineError::ModuleLoadError)?;
            v8::tc_scope!(let tc, scope);
            if module
                .instantiate_module(tc, resolve_module_callback)
                .is_none()
            {
                return Err(EngineError::ModuleLoadError(format_tc_error(
                    tc,
                    "ESM instantiation failed",
                )));
            }
            let eval_val = module
                .evaluate(tc)
                .ok_or_else(|| EngineError::ModuleLoadError(format_tc_error(tc, "ESM evaluation failed")))?;
            tc.perform_microtask_checkpoint();
            if let Ok(p) = v8::Local::<v8::Promise>::try_from(eval_val)
                && p.state() == v8::PromiseState::Rejected {
                    let msg = p.result(tc).to_rust_string_lossy(tc);
                    return Err(EngineError::ModuleLoadError(msg));
                }
            let ns = module.get_module_namespace();
            if let Ok(ns_obj) = v8::Local::<v8::Object>::try_from(ns) {
                let def_key = v8::String::new(tc, "default").unwrap();
                if let Some(def_val) = ns_obj.get(tc, def_key.into())
                    && !def_val.is_undefined() {
                        let global = tc.get_current_context().global(tc);
                        let target_key = v8::String::new(tc, "__mosetta_entry__").unwrap();
                        global.set(tc, target_key.into(), def_val);
                    }
            }
            Ok(registry)
        }
        other => Err(EngineError::ModuleLoadError(format!(
            "Unsupported entrypoint module format: {other:?}"
        ))),
    }
}

pub fn format_tc_error<'s, 'o, 'i>(
    tc: &mut v8::PinnedRef<'_, v8::TryCatch<'s, 'o, v8::HandleScope<'i>>>,
    fallback: &str,
) -> String {
    if let Some(exc) = tc.exception() {
        let s = exc.to_rust_string_lossy(tc);
        if !s.is_empty() {
            return s;
        }
    }
    fallback.to_string()
}
