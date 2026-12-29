//! Benchmark inputs are checkout files. Never bake the builder's absolute
//! checkout path into a release executable that may move to another machine.
use anyhow::{Result, ensure};
use std::path::{Path, PathBuf};

const CLI: &str = "packages/cli/package.json";
const CATALOG: &str = "tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts";

fn is_checkout(dir: &Path) -> bool {
    dir.join(CLI).is_file() && dir.join(CATALOG).is_file()
}

pub(super) fn resolve(args: &[String]) -> Result<PathBuf> {
    let exe = std::env::current_exe().ok();
    let cwd = std::env::current_dir().ok();
    find(args, exe.as_deref().and_then(Path::parent), cwd.as_deref())
}

fn find(args: &[String], bin: Option<&Path>, cwd: Option<&Path>) -> Result<PathBuf> {
    if let Some(index) = args.iter().position(|arg| arg == "--repo-root") {
        let value = args.get(index + 1).map(String::as_str).unwrap_or_default();
        ensure!(!value.trim().is_empty(), "Expected --repo-root <path>");
        let root = std::path::absolute(value)?;
        ensure!(
            is_checkout(&root),
            "Missing benchmark inputs under --repo-root"
        );
        return Ok(root);
    }
    // Prefer a local build's own checkout when invoked from another project.
    for base in [bin, cwd].into_iter().flatten() {
        if let Some(root) = base.ancestors().find(|dir| is_checkout(dir)) {
            return Ok(root.to_path_buf());
        }
    }
    anyhow::bail!("Run in a Mosetta checkout or specify --repo-root <path>")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moved_binary_uses_checkout_ancestors_and_rejects_bad_overrides() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        for root in [&first, &second] {
            for input in [CLI, CATALOG] {
                let file = root.join(input);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, "").unwrap();
            }
        }
        let bin = first.join("target/release");
        let cwd = second.join("packages/cli");
        let locate = |args: &[String]| find(args, Some(&bin), Some(&cwd));
        assert_eq!(locate(&[]).unwrap(), first);
        assert_eq!(find(&[], None, Some(&cwd)).unwrap(), second);
        assert_eq!(
            locate(&["--repo-root".into(), second.display().to_string()]).unwrap(),
            second
        );
        assert!(locate(&["--repo-root".into()]).is_err());
        assert!(locate(&["--repo-root".into(), "".into()]).is_err());
        assert!(locate(&["--repo-root".into(), tmp.path().display().to_string()]).is_err());
        std::fs::remove_file(first.join(CATALOG)).unwrap();
        assert_eq!(locate(&[]).unwrap(), second);
        assert!(find(&[], Some(&bin), None).is_err());
    }
}
