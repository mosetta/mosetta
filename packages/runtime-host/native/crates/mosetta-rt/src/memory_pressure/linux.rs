//! Linux process, host, and cgroup v2/v1 memory sampler with bounded I/O.
//!
//! Reads raw limits and usages at each hierarchy level without pre-selecting a
//! single cgroup level or substituting child usage for a missing ancestor metric.
//! No cgroup or filesystem paths are retained in the returned sample.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use super::{CgroupConstraint, CgroupSample, CgroupVersion, MemorySample};

pub(crate) const MAX_SINGLE_VALUE_BYTES: u64 = 4 * 1024;
pub(crate) const MAX_STRUCTURED_FILE_BYTES: u64 = 64 * 1024;
pub(crate) const MAX_MOUNTINFO_BYTES: u64 = 256 * 1024;
pub(crate) const MAX_CGROUP_DEPTH: usize = 64;
/// Cgroup v1 sentinel (`1 EiB`): limits at or above this represent "unlimited".
pub(crate) const CGROUP_V1_UNLIMITED_THRESHOLD: u64 = 1u64 << 60;

#[derive(Debug, Clone)]
pub(crate) struct LinuxMemoryRoots {
    pub proc_root: PathBuf,
    pub cgroup_root: PathBuf,
    pub page_size: u64,
}

impl LinuxMemoryRoots {
    #[cfg(target_os = "linux")]
    pub(crate) fn system() -> Self {
        Self {
            proc_root: PathBuf::from("/proc"),
            cgroup_root: PathBuf::from("/sys/fs/cgroup"),
            page_size: system_page_size(),
        }
    }

    #[cfg(test)]
    pub(crate) fn synthetic(proc_root: impl Into<PathBuf>, cgroup_root: impl Into<PathBuf>) -> Self {
        Self {
            proc_root: proc_root.into(),
            cgroup_root: cgroup_root.into(),
            page_size: 4096,
        }
    }
}

#[cfg(target_os = "linux")]
fn system_page_size() -> u64 {
    // SAFETY: `sysconf(_SC_PAGESIZE)` is a read-only POSIX query with no pointer arguments.
    let raw = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if raw > 0 { raw as u64 } else { 4096 }
}

pub(crate) fn sample_linux_from_roots(roots: &LinuxMemoryRoots) -> MemorySample {
    let (host_total_bytes, host_available_bytes) = read_meminfo(&roots.proc_root.join("meminfo"));
    let process_rss_bytes = read_process_rss(&roots.proc_root, roots.page_size);
    let cgroup = read_cgroup_memory(roots);

    MemorySample {
        process_rss_bytes,
        host_total_bytes,
        host_available_bytes,
        cgroup,
        source: "linux",
    }
}

pub(crate) fn read_bounded_exact(path: &Path, max_bytes: u64) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity((max_bytes as usize).min(4096));
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .ok()?;
    if (buf.len() as u64) > max_bytes {
        return None;
    }
    String::from_utf8(buf).ok()
}

pub(crate) fn read_bounded_lines(path: &Path, max_bytes: u64) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity((max_bytes as usize).min(8192));
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .ok()?;
    if (buf.len() as u64) > max_bytes {
        buf.truncate(max_bytes as usize);
        let pos = buf.iter().rposition(|&b| b == b'\n')?;
        buf.truncate(pos + 1);
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn read_meminfo(path: &Path) -> (Option<u64>, Option<u64>) {
    let Some(text) = read_bounded_lines(path, MAX_STRUCTURED_FILE_BYTES) else {
        return (None, None);
    };
    parse_meminfo(&text)
}

pub(crate) fn parse_meminfo(text: &str) -> (Option<u64>, Option<u64>) {
    let mut total = None;
    let mut available = None;

    for line in text.lines() {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        match key.trim() {
            "MemTotal" => total = parse_proc_size_bytes(rest).filter(|&v| v > 0),
            "MemAvailable" => available = parse_proc_size_bytes(rest),
            _ => {}
        }
        if total.is_some() && available.is_some() {
            break;
        }
    }

    if let (Some(t), Some(a)) = (total, available) {
        available = Some(a.min(t));
    }
    (total, available)
}

fn read_process_rss(proc_root: &Path, page_size: u64) -> Option<u64> {
    if let Some(status) = read_bounded_lines(&proc_root.join("self/status"), MAX_STRUCTURED_FILE_BYTES)
        && let Some(rss) = parse_proc_status_vm_rss(&status)
    {
        return Some(rss);
    }
    let statm = read_bounded_exact(&proc_root.join("self/statm"), MAX_SINGLE_VALUE_BYTES)?;
    parse_proc_statm_rss(&statm, page_size)
}

pub(crate) fn parse_proc_status_vm_rss(text: &str) -> Option<u64> {
    for line in text.lines() {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        if key.trim() == "VmRSS" {
            return parse_proc_size_bytes(rest);
        }
    }
    None
}

pub(crate) fn parse_proc_statm_rss(text: &str, page_size: u64) -> Option<u64> {
    if page_size == 0 {
        return None;
    }
    let resident_pages: u64 = text.split_whitespace().nth(1)?.parse().ok()?;
    resident_pages.checked_mul(page_size)
}

fn parse_proc_size_bytes(raw: &str) -> Option<u64> {
    let mut parts = raw.split_whitespace();
    let value: u64 = parts.next()?.parse().ok()?;
    let multiplier: u64 = match parts.next() {
        None | Some("B") | Some("b") => 1,
        Some("kB") | Some("KB") | Some("KiB") => 1024,
        Some("mB") | Some("MB") | Some("MiB") => 1024 * 1024,
        Some("gB") | Some("GB") | Some("GiB") => 1024 * 1024 * 1024,
        Some(_) => return None,
    };
    value.checked_mul(multiplier)
}

#[derive(Default)]
struct ProcCgroupMembership {
    v2_path: Option<String>,
    v1_memory_path: Option<String>,
}

fn parse_proc_cgroup(text: &str) -> ProcCgroupMembership {
    let mut out = ProcCgroupMembership::default();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut fields = trimmed.splitn(3, ':');
        let (Some(hier_id), Some(controllers), Some(path)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if hier_id == "0" && controllers.is_empty() {
            out.v2_path = Some(path.to_string());
        } else if controllers.split(',').any(|c| c == "memory") {
            out.v1_memory_path = Some(path.to_string());
        }
    }
    out
}

struct CgroupMount {
    mount_root: String,
    mount_point: PathBuf,
}

#[derive(Default)]
struct CgroupMounts {
    v2: Option<CgroupMount>,
    v1_memory: Option<CgroupMount>,
}

fn parse_mountinfo(text: &str) -> CgroupMounts {
    let mut mounts = CgroupMounts::default();
    for line in text.lines() {
        let Some((left, right)) = line.split_once(" - ") else {
            continue;
        };
        let mut left_parts = left.split_whitespace();
        let Some(root_raw) = left_parts.nth(3) else {
            continue;
        };
        let Some(mount_point_raw) = left_parts.next() else {
            continue;
        };
        let mut right_parts = right.split_whitespace();
        let Some(fs_type) = right_parts.next() else {
            continue;
        };
        let super_options = right_parts.nth(1).unwrap_or("");

        if fs_type == "cgroup2" && mounts.v2.is_none() {
            mounts.v2 = Some(CgroupMount {
                mount_root: unescape_mountinfo_field(root_raw),
                mount_point: PathBuf::from(unescape_mountinfo_field(mount_point_raw)),
            });
        } else if fs_type == "cgroup"
            && mounts.v1_memory.is_none()
            && super_options.split(',').any(|opt| opt == "memory")
        {
            mounts.v1_memory = Some(CgroupMount {
                mount_root: unescape_mountinfo_field(root_raw),
                mount_point: PathBuf::from(unescape_mountinfo_field(mount_point_raw)),
            });
        }
        if mounts.v2.is_some() && mounts.v1_memory.is_some() {
            break;
        }
    }
    mounts
}

fn unescape_mountinfo_field(raw: &str) -> String {
    if !raw.contains('\\') {
        return raw.to_string();
    }
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\'
            && i + 3 < bytes.len()
            && let Ok(code) = u8::from_str_radix(&raw[i + 1..i + 4], 8)
        {
            out.push(code as char);
            i += 4;
            continue;
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}

fn read_cgroup_memory(roots: &LinuxMemoryRoots) -> Option<CgroupSample> {
    let cgroup_text = read_bounded_lines(&roots.proc_root.join("self/cgroup"), MAX_STRUCTURED_FILE_BYTES)?;
    let membership = parse_proc_cgroup(&cgroup_text);

    let mounts = read_bounded_lines(&roots.proc_root.join("self/mountinfo"), MAX_MOUNTINFO_BYTES)
        .map(|text| parse_mountinfo(&text))
        .unwrap_or_default();

    if let Some(ref v2_path) = membership.v2_path {
        let mount = mounts.v2.unwrap_or_else(|| CgroupMount {
            mount_root: "/".to_string(),
            mount_point: roots.cgroup_root.clone(),
        });
        if let Some(sample) = read_cgroup_v2(&mount, v2_path) {
            return Some(sample);
        }
    }

    if let Some(ref v1_path) = membership.v1_memory_path {
        let mount = mounts.v1_memory.unwrap_or_else(|| CgroupMount {
            mount_root: "/".to_string(),
            mount_point: roots.cgroup_root.join("memory"),
        });
        if let Some(sample) = read_cgroup_v1(&mount, v1_path) {
            return Some(sample);
        }
    }

    None
}

/// Builds `[leaf, parent, ..., mount_point]` while rejecting traversal (`..`, `.`, NUL) and deep chains.
fn resolve_cgroup_dirs(mount: &CgroupMount, cgroup_path: &str) -> Option<Vec<PathBuf>> {
    let rel = strip_mount_root(&mount.mount_root, cgroup_path)?;
    let mut segments = Vec::new();
    for seg in rel.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." || seg.contains('\0') {
            return None;
        }
        segments.push(seg);
        if segments.len() > MAX_CGROUP_DEPTH {
            return None;
        }
    }

    let mut dirs = Vec::with_capacity(segments.len() + 1);
    let mut cur = mount.mount_point.clone();
    dirs.push(cur.clone());
    for seg in segments {
        cur.push(seg);
        dirs.push(cur.clone());
    }
    dirs.reverse();
    Some(dirs)
}

fn strip_mount_root<'a>(mount_root: &str, cgroup_path: &'a str) -> Option<&'a str> {
    if cgroup_path.contains('\0') {
        return None;
    }
    let normalized_root = mount_root.trim_end_matches('/');
    if normalized_root.is_empty() {
        return Some(cgroup_path.trim_start_matches('/'));
    }
    if cgroup_path == normalized_root {
        return Some("");
    }
    if let Some(rest) = cgroup_path.strip_prefix(normalized_root)
        && let Some(after_slash) = rest.strip_prefix('/')
    {
        return Some(after_slash);
    }
    Some(cgroup_path.trim_start_matches('/'))
}

enum LimitRead {
    Missing,
    Unlimited,
    Finite(u64),
    Malformed,
}

fn read_cgroup_v2(mount: &CgroupMount, cgroup_path: &str) -> Option<CgroupSample> {
    let dirs = resolve_cgroup_dirs(mount, cgroup_path)?;
    let mut limits = Vec::new();
    let mut any_memory_file = false;
    let mut malformed_limit = false;
    let mut leaf_current_bytes = None;
    let mut leaf_working_set_bytes = None;

    for (idx, dir) in dirs.iter().enumerate() {
        let limit = read_v2_memory_max(&dir.join("memory.max"));
        let current_bytes = read_single_u64(&dir.join("memory.current"));
        let inactive_file_bytes =
            read_bounded_lines(&dir.join("memory.stat"), MAX_STRUCTURED_FILE_BYTES)
                .and_then(|text| parse_key_u64(&text, "inactive_file"));
        let working_set_bytes =
            current_bytes.map(|c| c.saturating_sub(inactive_file_bytes.unwrap_or(0)));

        if idx == 0 {
            leaf_current_bytes = current_bytes;
            leaf_working_set_bytes = working_set_bytes;
        }

        match limit {
            LimitRead::Missing => {}
            LimitRead::Unlimited => any_memory_file = true,
            LimitRead::Malformed => {
                any_memory_file = true;
                malformed_limit = true;
            }
            LimitRead::Finite(limit_bytes) => {
                any_memory_file = true;
                // Keep only this level's own usage; never substitute child usage on missing ancestor files.
                limits.push(CgroupConstraint {
                    limit_bytes,
                    current_bytes,
                    working_set_bytes,
                    inactive_file_bytes,
                    from_ancestor: idx > 0,
                });
            }
        }
        if current_bytes.is_some() {
            any_memory_file = true;
        }
    }

    if !any_memory_file {
        return None;
    }

    Some(CgroupSample {
        version: CgroupVersion::V2,
        limits,
        leaf_current_bytes,
        leaf_working_set_bytes,
        malformed_limit,
    })
}

fn read_v2_memory_max(path: &Path) -> LimitRead {
    let Ok(file) = File::open(path) else {
        return LimitRead::Missing;
    };
    let mut buf = Vec::with_capacity(64);
    if file
        .take(MAX_SINGLE_VALUE_BYTES.saturating_add(1))
        .read_to_end(&mut buf)
        .is_err()
        || (buf.len() as u64) > MAX_SINGLE_VALUE_BYTES
    {
        return LimitRead::Malformed;
    }
    let Ok(raw) = String::from_utf8(buf) else {
        return LimitRead::Malformed;
    };
    let trimmed = raw.trim();
    if trimmed == "max" {
        LimitRead::Unlimited
    } else if let Ok(v) = trimmed.parse::<u64>() {
        LimitRead::Finite(v)
    } else {
        LimitRead::Malformed
    }
}

fn read_cgroup_v1(mount: &CgroupMount, cgroup_path: &str) -> Option<CgroupSample> {
    let dirs = resolve_cgroup_dirs(mount, cgroup_path)?;
    let mut limits = Vec::new();
    let mut any_memory_file = false;
    let mut malformed_limit = false;
    let mut leaf_current_bytes = None;
    let mut leaf_working_set_bytes = None;
    let mut leaf_inactive_file_bytes = None;
    let mut leaf_finite_limit = None;
    let mut leaf_hierarchical_limit = None;

    for (idx, dir) in dirs.iter().enumerate() {
        let limit = read_v1_memory_limit(&dir.join("memory.limit_in_bytes"));
        let current_bytes = read_single_u64(&dir.join("memory.usage_in_bytes"));
        let stat_text = read_bounded_lines(&dir.join("memory.stat"), MAX_STRUCTURED_FILE_BYTES);
        let inactive_file_bytes = stat_text.as_deref().and_then(|text| {
            parse_key_u64(text, "total_inactive_file")
                .or_else(|| parse_key_u64(text, "inactive_file"))
        });
        let working_set_bytes =
            current_bytes.map(|c| c.saturating_sub(inactive_file_bytes.unwrap_or(0)));

        if idx == 0 {
            leaf_current_bytes = current_bytes;
            leaf_working_set_bytes = working_set_bytes;
            leaf_inactive_file_bytes = inactive_file_bytes;
            leaf_hierarchical_limit = stat_text
                .as_deref()
                .and_then(|text| parse_key_u64(text, "hierarchical_memory_limit"))
                .filter(|&v| v < CGROUP_V1_UNLIMITED_THRESHOLD);
            if leaf_hierarchical_limit.is_some() {
                any_memory_file = true;
            }
        }

        match limit {
            LimitRead::Missing => {}
            LimitRead::Unlimited => any_memory_file = true,
            LimitRead::Malformed => {
                any_memory_file = true;
                malformed_limit = true;
            }
            LimitRead::Finite(limit_bytes) => {
                any_memory_file = true;
                if idx == 0 {
                    leaf_finite_limit = Some(limit_bytes);
                }
                limits.push(CgroupConstraint {
                    limit_bytes,
                    current_bytes,
                    working_set_bytes,
                    inactive_file_bytes,
                    from_ancestor: idx > 0,
                });
            }
        }
        if current_bytes.is_some() {
            any_memory_file = true;
        }
    }

    if !any_memory_file {
        return None;
    }

    // In a namespaced cgroup v1 mount, ancestor directories may be invisible while
    // `memory.stat` still exposes `hierarchical_memory_limit`. Add it only when no
    // visible ancestor already provides an equal or tighter limit, so missing usage
    // on a visible ancestor is never bypassed with leaf usage.
    if let Some(hier_limit) = leaf_hierarchical_limit {
        let covered_by_visible_ancestor = limits
            .iter()
            .any(|c| c.from_ancestor && c.limit_bytes <= hier_limit);
        let tighter_than_leaf = leaf_finite_limit.is_none_or(|l| hier_limit < l);
        if !covered_by_visible_ancestor && tighter_than_leaf {
            limits.push(CgroupConstraint {
                limit_bytes: hier_limit,
                current_bytes: leaf_current_bytes,
                working_set_bytes: leaf_working_set_bytes,
                inactive_file_bytes: leaf_inactive_file_bytes,
                from_ancestor: true,
            });
        }
    }

    Some(CgroupSample {
        version: CgroupVersion::V1,
        limits,
        leaf_current_bytes,
        leaf_working_set_bytes,
        malformed_limit,
    })
}

fn read_v1_memory_limit(path: &Path) -> LimitRead {
    let Ok(file) = File::open(path) else {
        return LimitRead::Missing;
    };
    let mut buf = Vec::with_capacity(64);
    if file
        .take(MAX_SINGLE_VALUE_BYTES.saturating_add(1))
        .read_to_end(&mut buf)
        .is_err()
        || (buf.len() as u64) > MAX_SINGLE_VALUE_BYTES
    {
        return LimitRead::Malformed;
    }
    let Ok(raw) = String::from_utf8(buf) else {
        return LimitRead::Malformed;
    };
    let Ok(limit) = raw.trim().parse::<u64>() else {
        return LimitRead::Malformed;
    };
    if limit >= CGROUP_V1_UNLIMITED_THRESHOLD {
        LimitRead::Unlimited
    } else {
        LimitRead::Finite(limit)
    }
}

fn read_single_u64(path: &Path) -> Option<u64> {
    read_bounded_exact(path, MAX_SINGLE_VALUE_BYTES)?
        .trim()
        .parse::<u64>()
        .ok()
}

fn parse_key_u64(text: &str, expected_key: &str) -> Option<u64> {
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        if parts.next() == Some(expected_key) {
            return parts.next()?.parse::<u64>().ok();
        }
    }
    None
}
