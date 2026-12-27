use crate::config::IngressConfig;
use regex::Regex;
use std::sync::OnceLock;

/// Parity with `packages/vps/src/mutableObjectKeys.mjs` and `deploy/vps/Caddyfile`.
fn code_pointer_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^projects/[a-z0-9][a-z0-9-]*/(?:index\.json|deps/index\.json|drafts/pool\.json)$")
            .unwrap()
    })
}

fn private_code_pointer_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^projects/[a-z0-9][a-z0-9-]*/(?:drafts/(?:@[a-z0-9][a-z0-9-]*/)?[a-z0-9][a-z0-9._-]*/revisions\.json|sources/(?:(?:@[a-z0-9][a-z0-9-]*/)?[a-z0-9][a-z0-9._-]*/)?head\.json)$")
            .unwrap()
    })
}

fn release_binding_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^projects/[a-z0-9][a-z0-9-]*/releases/bindings/.+").unwrap())
}

fn content_pointer_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^projects/[^/]+/manifest\.json$").unwrap())
}

pub fn is_code_pointer(key: &str) -> bool {
    code_pointer_re().is_match(key)
}

pub fn is_release_binding(key: &str) -> bool {
    release_binding_re().is_match(key)
}

pub fn is_private_code_pointer(key: &str) -> bool {
    is_code_pointer(key) || private_code_pointer_re().is_match(key)
}

pub fn is_content_pointer(key: &str) -> bool {
    content_pointer_re().is_match(key)
}

/// Returns `true` if `(bucket, key)` is a mutable pointer/binding backed by `SqlMutableObjects`
/// (`vps_mutable_objects`) rather than immutable disk storage.
pub fn is_sql_mutable_object(bucket: &str, key: &str, config: &IngressConfig) -> bool {
    if !config.mutable_objects_sql {
        return false;
    }
    if bucket == config.code_bucket {
        return is_code_pointer(key) || is_release_binding(key);
    }
    if bucket == config.code_private_bucket {
        return is_private_code_pointer(key) || is_release_binding(key);
    }
    if bucket == config.projects_bucket || bucket == config.cdn_bucket {
        return is_content_pointer(key);
    }
    false
}
