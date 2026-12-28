use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

mod shared;
pub use shared::{ModuleSource, SharedJsSourceStats, shared_js_source_stats};

/// Source format of a single module inside a [`ModuleGraph`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModuleFormat {
    /// Native ECMAScript Module (`export default { fetch(...) }`).
    Esm,
    /// Classic script evaluated in global scope (`globalThis.default` or `addEventListener('fetch', ...)`).
    Classic,
    /// Raw WebAssembly binary module.
    Wasm,
    /// JSON module (`import data from './data.json' with { type: 'json' }`).
    Json,
    /// Plain UTF-8 text asset module.
    Text,
    /// Arbitrary binary asset module (`Uint8Array`).
    Bytes,
}

/// Single entry inside a [`ModuleGraph`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModuleEntry {
    pub format: ModuleFormat,
    pub source: ModuleSource,
}

impl ModuleEntry {
    pub fn esm(source: impl Into<String>) -> Self {
        Self {
            format: ModuleFormat::Esm,
            source: source.into().into_bytes().into(),
        }
    }

    pub fn classic(source: impl Into<String>) -> Self {
        Self {
            format: ModuleFormat::Classic,
            source: source.into().into_bytes().into(),
        }
    }

    pub fn json(source: impl Into<String>) -> Self {
        Self {
            format: ModuleFormat::Json,
            source: source.into().into_bytes().into(),
        }
    }

    pub fn text(source: impl Into<String>) -> Self {
        Self {
            format: ModuleFormat::Text,
            source: source.into().into_bytes().into(),
        }
    }

    pub fn wasm(bytes: impl Into<Vec<u8>>) -> Self {
        Self {
            format: ModuleFormat::Wasm,
            source: ModuleSource::from(bytes.into()),
        }
    }

    pub fn bytes(bytes: impl Into<Vec<u8>>) -> Self {
        Self {
            format: ModuleFormat::Bytes,
            source: ModuleSource::from(bytes.into()),
        }
    }

    pub fn source_utf8(&self) -> Result<&str, std::str::Utf8Error> {
        std::str::from_utf8(&self.source)
    }
}

/// Complete, serializable in-memory module graph executed by a [`crate::JsEngine`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModuleGraph {
    /// Stable cache identifier (e.g. `prj:site-1:ssr` or `sys:platform`).
    pub id: String,
    /// Monotonic bundle version; changing `version` invalidates warm cached contexts.
    pub version: u64,
    /// Entrypoint specifier present in `modules` (e.g. `index.mjs` or `worker.js`).
    pub entry: String,
    /// Map of normalized module specifier -> entry.
    pub modules: BTreeMap<String, ModuleEntry>,
    /// Named host bindings exposed on `env` and `ctx.props.bindings`.
    pub bindings: Vec<String>,
}

impl ModuleGraph {
    pub fn single_esm(
        id: impl Into<String>,
        version: u64,
        entry: impl Into<String>,
        code: impl Into<String>,
    ) -> Self {
        let entry = normalize_specifier(&entry.into());
        let mut modules = BTreeMap::new();
        modules.insert(entry.clone(), ModuleEntry::esm(code));
        Self {
            id: id.into(),
            version,
            entry,
            modules,
            bindings: default_bindings(),
        }
    }

    pub fn single_classic(id: impl Into<String>, version: u64, code: impl Into<String>) -> Self {
        let entry = "worker.js".to_string();
        let mut modules = BTreeMap::new();
        modules.insert(entry.clone(), ModuleEntry::classic(code));
        Self {
            id: id.into(),
            version,
            entry,
            modules,
            bindings: default_bindings(),
        }
    }

    pub fn multi_esm(
        id: impl Into<String>,
        version: u64,
        entry: impl Into<String>,
        raw_modules: BTreeMap<String, ModuleEntry>,
    ) -> Self {
        let entry = normalize_specifier(&entry.into());
        let modules = raw_modules
            .into_iter()
            .map(|(k, v)| (normalize_specifier(&k), v))
            .collect();
        Self {
            id: id.into(),
            version,
            entry,
            modules,
            bindings: default_bindings(),
        }
    }

    /// Resolve a module specifier relative to an optional referrer within this graph.
    pub fn resolve(&self, referrer: Option<&str>, specifier: &str) -> Option<String> {
        let cleaned = specifier.trim();
        if cleaned.is_empty() {
            return None;
        }
        // Direct exact match (bare specifiers or already normalized keys).
        let direct = normalize_specifier(cleaned);
        if self.modules.contains_key(&direct) {
            return Some(direct);
        }
        // Relative resolution against referrer directory.
        if cleaned.starts_with("./") || cleaned.starts_with("../") || cleaned.starts_with('/') {
            let resolved = resolve_relative_path(referrer.unwrap_or(""), cleaned);
            if self.modules.contains_key(&resolved) {
                return Some(resolved);
            }
            for ext in [".mjs", ".js", ".json", ".wasm"] {
                let with_ext = format!("{resolved}{ext}");
                if self.modules.contains_key(&with_ext) {
                    return Some(with_ext);
                }
            }
            let index = format!("{resolved}/index.mjs");
            if self.modules.contains_key(&index) {
                return Some(index);
            }
        }
        None
    }
}

fn default_bindings() -> Vec<String> {
    vec![
        "DATABASE".to_string(),
        "STORE".to_string(),
        "SECRETS".to_string(),
        "INVOKE".to_string(),
    ]
}

/// Normalize a virtual module specifier by stripping leading `./` and `/` and collapsing `..`.
pub fn normalize_specifier(spec: &str) -> String {
    let spec = spec.strip_prefix("mosetta:///").unwrap_or(spec);
    let mut parts: Vec<&str> = Vec::new();
    for segment in spec.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn resolve_relative_path(referrer: &str, specifier: &str) -> String {
    if specifier.starts_with('/') {
        return normalize_specifier(specifier);
    }
    let base = normalize_specifier(referrer);
    let dir = match base.rsplit_once('/') {
        Some((parent, _)) => parent,
        None => "",
    };
    let joined = if dir.is_empty() {
        specifier.to_string()
    } else {
        format!("{dir}/{specifier}")
    };
    normalize_specifier(&joined)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_and_parent_specifiers() {
        let mut mods = BTreeMap::new();
        mods.insert("src/entry.mjs".into(), ModuleEntry::esm("export default {}"));
        mods.insert("src/lib/util.mjs".into(), ModuleEntry::esm("export const x = 1;"));
        mods.insert("shared/common.mjs".into(), ModuleEntry::esm("export const y = 2;"));
        let graph = ModuleGraph::multi_esm("test", 1, "./src/entry.mjs", mods);
        assert_eq!(graph.entry, "src/entry.mjs");
        assert_eq!(
            graph.resolve(Some("src/entry.mjs"), "./lib/util.mjs").as_deref(),
            Some("src/lib/util.mjs")
        );
        assert_eq!(
            graph.resolve(Some("src/lib/util.mjs"), "../../shared/common.mjs").as_deref(),
            Some("shared/common.mjs")
        );
        assert_eq!(
            graph.resolve(Some("src/entry.mjs"), "./lib/util").as_deref(),
            Some("src/lib/util.mjs")
        );
    }
}
