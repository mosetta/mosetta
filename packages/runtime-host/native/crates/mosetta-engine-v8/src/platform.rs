use std::sync::OnceLock;

static V8_PLATFORM: OnceLock<v8::SharedRef<v8::Platform>> = OnceLock::new();

/// Initialize the V8 platform exactly once per process and return its shared handle.
pub fn ensure_v8_initialized() -> v8::SharedRef<v8::Platform> {
    V8_PLATFORM
        .get_or_init(|| {
            let platform = v8::new_default_platform(0, false).make_shared();
            v8::V8::initialize_platform(platform.clone());
            v8::V8::initialize();
            platform
        })
        .clone()
}
