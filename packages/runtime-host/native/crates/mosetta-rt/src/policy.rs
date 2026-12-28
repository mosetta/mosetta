//! Serve policy belongs at the composition root, never in the engine or the SQL driver.
use anyhow::{Result, anyhow};
use mosetta_engine_v8::V8EngineOptions;
use mosetta_host_api::{ContextPolicy, ExecutionLimits};
use std::collections::HashSet;

pub struct RuntimePolicy {
    pub system: ExecutionLimits,
    pub project: ExecutionLimits,
    pub engine: V8EngineOptions,
    pub isolated_projects: HashSet<String>,
}

impl RuntimePolicy {
    pub fn read(workers: usize, get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let ms = |name: &str, default: u64| -> Result<u64> {
            match get(name) {
                None => Ok(default),
                Some(s) => s
                    .parse()
                    .ok()
                    .filter(|v| (1..=3_600_000).contains(v))
                    .ok_or_else(|| anyhow!("{name} must be 1..3600000 milliseconds")),
            }
        };
        let mut system = ExecutionLimits {
            startup_cpu_ms: ms("MOSETTA_RT_SYS_STARTUP_CPU_MS", 3000)?,
            request_cpu_ms: ms("MOSETTA_RT_SYS_CPU_MS", 5000)?,
            wall_timeout_ms: ms("MOSETTA_RT_SYS_WALL_TIMEOUT_MS", 30000)?,
            ..ExecutionLimits::default()
        };
        let isolated_projects = match get("MOSETTA_RT_ISOLATED_PROJECTS") {
            None => HashSet::new(),
            Some(input) => {
                let ids = serde_json::from_str::<HashSet<String>>(&input).map_err(|_| {
                    anyhow!("MOSETTA_RT_ISOLATED_PROJECTS must be a JSON array of project IDs")
                })?;
                if ids
                    .iter()
                    .any(|s| s.is_empty() || s.trim() != s || s == "*")
                {
                    return Err(anyhow!("Expected exact, nonempty project IDs"));
                }
                ids
            }
        };
        let mut project = ExecutionLimits {
            context_policy: match get("MOSETTA_RT_PROJECT_CONTEXT_POLICY").as_deref() {
                Some("isolated") => ContextPolicy::Isolated,
                Some("reusable") | None => ContextPolicy::Reusable,
                _ => {
                    return Err(anyhow!(
                        "MOSETTA_RT_PROJECT_CONTEXT_POLICY must be reusable or isolated"
                    ));
                }
            },
            startup_cpu_ms: ms("MOSETTA_RT_PRJ_STARTUP_CPU_MS", 500)?,
            request_cpu_ms: ms("MOSETTA_RT_PRJ_CPU_MS", 500)?,
            wall_timeout_ms: ms("MOSETTA_RT_PRJ_WALL_TIMEOUT_MS", 5000)?,
            ..ExecutionLimits::default()
        };
        let system_threads = match get("MOSETTA_RT_SYSTEM_THREADS").as_deref() {
            Some("auto") | None => None,
            Some("dynamic") => Some(0),
            Some(s) => Some(s.parse::<usize>().ok().filter(|v| (1..workers).contains(v))
                .ok_or_else(|| anyhow!("MOSETTA_RT_SYSTEM_THREADS must be auto, dynamic or 1..{workers} (exclusive)"))?),
        };
        let (fresh_context, code_cache) = match get("MOSETTA_RT_CONTEXT_MODE").as_deref() {
            None | Some("warm") => (false, false),
            Some("fresh") => (true, false),
            Some("code-cache") => (true, true),
            _ => {
                return Err(anyhow!(
                    "MOSETTA_RT_CONTEXT_MODE must be warm, fresh or code-cache"
                ));
            }
        };
        if fresh_context {
            system.context_policy = ContextPolicy::Isolated;
            project.context_policy = ContextPolicy::Isolated;
        }
        Ok(Self {
            isolated_projects,
            system,
            project,
            engine: V8EngineOptions {
                system_threads,
                fresh_context,
                code_cache,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separate_cpu_and_wall_limits_and_reject_invalid_partitions() {
        let p = RuntimePolicy::read(6, |_| None).unwrap();
        assert_eq!(p.project, ExecutionLimits::default());
        assert_eq!(
            (
                p.system.startup_cpu_ms,
                p.system.request_cpu_ms,
                p.system.wall_timeout_ms
            ),
            (3000, 5000, 30000)
        );
        for (key, value) in [
            ("MOSETTA_RT_SYS_CPU_MS", "0"),
            ("MOSETTA_RT_PROJECT_CONTEXT_POLICY", "unknown"),
            ("MOSETTA_RT_ISOLATED_PROJECTS", "project"),
            ("MOSETTA_RT_ISOLATED_PROJECTS", r#"["*"]"#),
            ("MOSETTA_RT_SYSTEM_THREADS", "6"),
            ("MOSETTA_RT_CONTEXT_MODE", "unknown"),
            ("MOSETTA_RT_PRJ_WALL_TIMEOUT_MS", "x"),
        ] {
            assert!(RuntimePolicy::read(6, |k| (k == key).then(|| value.into())).is_err());
        }
        let p = RuntimePolicy::read(6, |k| match k {
            "MOSETTA_RT_PRJ_CPU_MS" => Some("240".into()),
            "MOSETTA_RT_SYSTEM_THREADS" => Some("dynamic".into()),
            _ => None,
        })
        .unwrap();
        assert_eq!(p.project.request_cpu_ms, 240);
        assert_eq!(p.engine.system_threads, Some(0));
    }
}
