use crate::EngineError;
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use url::{Host, Url};

const BLOCKED_SUFFIXES: &[&str] = &[".localhost", ".local", ".internal", ".docker.internal"];

/// Outbound URL validated against the SSRF policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValidatedUrl {
    pub url: String,
    pub host: String,
    pub port: u16,
    pub is_https: bool,
}

/// Validate an outbound `fetch()` URL against the full SSRF policy:
/// - Only `http` / `https` schemes allowed
/// - Embedded userinfo credentials rejected
/// - FQDN trailing dots stripped before host validation
/// - Single-label hostnames and `.localhost`/`.local`/`.internal`/`.docker.internal` blocked
/// - IPv4 loopback, RFC 1918 private, link-local, CGNAT (`100.64.0.0/10`), unspecified,
///   multicast, broadcast, and reserved ranges blocked
/// - IPv6 loopback, unspecified, link-local (`fe80::/10`), unique-local (`fc00::/7`),
///   NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), IPv4-mapped (`::ffff:0:0/96`),
///   6to4 (`2002::/16`), discard (`100::/64`), and multicast blocked
pub fn validate_outbound_url(raw_url: &str) -> Result<ValidatedUrl, EngineError> {
    let parsed = Url::parse(raw_url).map_err(|e| EngineError::SsrfBlocked {
        host: raw_url.to_string(),
        reason: format!("invalid URL: {e}"),
    })?;

    let is_https = match parsed.scheme() {
        "https" => true,
        "http" => false,
        other => {
            return Err(EngineError::SsrfBlocked {
                host: raw_url.to_string(),
                reason: format!("disallowed scheme '{other}'"),
            });
        }
    };

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(EngineError::SsrfBlocked {
            host: parsed.host_str().unwrap_or_default().to_string(),
            reason: "embedded URL credentials are not allowed".to_string(),
        });
    }

    let host = parsed.host().ok_or_else(|| EngineError::SsrfBlocked {
        host: raw_url.to_string(),
        reason: "URL is missing a host".to_string(),
    })?;

    let raw_host_str = parsed.host_str().unwrap_or_default().to_string();

    match host {
        Host::Ipv4(v4) => {
            if is_blocked_ipv4(v4) {
                return Err(EngineError::SsrfBlocked {
                    host: raw_host_str,
                    reason: format!("blocked IPv4 address {v4}"),
                });
            }
        }
        Host::Ipv6(v6) => {
            if is_blocked_ipv6(v6) {
                return Err(EngineError::SsrfBlocked {
                    host: raw_host_str,
                    reason: format!("blocked IPv6 address {v6}"),
                });
            }
        }
        Host::Domain(domain) => {
            if let Some(reason) = blocked_domain_reason(domain) {
                return Err(EngineError::SsrfBlocked {
                    host: raw_host_str,
                    reason,
                });
            }
        }
    }

    let port = parsed
        .port_or_known_default()
        .unwrap_or(if is_https { 443 } else { 80 });

    Ok(ValidatedUrl {
        url: parsed.to_string(),
        host: raw_host_str,
        port,
        is_https,
    })
}

/// Returns `true` if a raw hostname or IP literal is blocked by the SSRF policy.
pub fn is_blocked_host(host: &str) -> bool {
    let trimmed = host.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    let normalized = unbracketed.trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return true;
    }
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        return is_blocked_ip(ip);
    }
    blocked_domain_reason(&normalized).is_some()
}

fn blocked_domain_reason(domain: &str) -> Option<String> {
    let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return Some("empty host".to_string());
    }
    if normalized == "localhost" {
        return Some("localhost is blocked".to_string());
    }
    for suffix in BLOCKED_SUFFIXES {
        if normalized.ends_with(suffix) {
            return Some(format!("host ends with blocked suffix '{suffix}'"));
        }
    }
    // Check if trailing-dot stripped domain parses as an IP literal (e.g. `127.0.0.1.`).
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Some(format!("blocked IP address {ip}"));
        }
        return None;
    }
    if !normalized.contains('.') {
        return Some("single-label hostname is blocked".to_string());
    }
    None
}

/// Returns `true` if an IP address belongs to a blocked loopback/private/link-local/CGNAT/reserved range.
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
}

pub fn is_blocked_ipv4(v4: Ipv4Addr) -> bool {
    let [a, b, _, _] = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        // 0.0.0.0/8 ("this network")
        || a == 0
        // 100.64.0.0/10 (RFC 6598 Shared Address Space / CGNAT)
        || (a == 100 && (64..=127).contains(&b))
        // 192.0.0.0/24 (IETF protocol assignments)
        || (a == 192 && b == 0 && v4.octets()[2] == 0)
        // 240.0.0.0/4 (reserved for future use)
        || a >= 240
}

pub fn is_blocked_ipv6(v6: Ipv6Addr) -> bool {
    let segs = v6.segments();
    if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
        return true;
    }
    // Unique local fc00::/7
    if (segs[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // Link-local fe80::/10
    if (segs[0] & 0xffc0) == 0xfe80 {
        return true;
    }
    // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if segs[0] == 0x0064 && segs[1] == 0xff9b {
        if segs[2] == 0x0001 {
            return true;
        }
        if segs[2] == 0 && segs[3] == 0 && segs[4] == 0 && segs[5] == 0 {
            return true;
        }
    }
    // Discard-Only 100::/64
    if segs[0] == 0x0100 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0 {
        return true;
    }
    // IPv4-mapped ::ffff:0:0/96 -> validate embedded IPv4 (and block private/all mapped if internal)
    if let Some(mapped_v4) = v6.to_ipv4_mapped() {
        // Block ALL ::ffff:0:0/96 or at minimum any blocked IPv4; blocking all IPv4-mapped
        // prevents dual-stack bypasses (matches ExternalTileHostPolicy `::ffff:` rule).
        let _ = mapped_v4;
        return true;
    }
    // IPv4-compatible ::/96 (deprecated, non-zero tail)
    if segs[0..6] == [0, 0, 0, 0, 0, 0] {
        return true;
    }
    // 6to4 2002::/16 -> inspect embedded IPv4
    if segs[0] == 0x2002 {
        let embedded = Ipv4Addr::new(
            (segs[1] >> 8) as u8,
            (segs[1] & 0xff) as u8,
            (segs[2] >> 8) as u8,
            (segs[2] & 0xff) as u8,
        );
        if is_blocked_ipv4(embedded) {
            return true;
        }
    }
    false
}

/// Validate a set of DNS-resolved IP addresses against the SSRF policy.
pub fn validate_resolved_ips(host: &str, ips: &[IpAddr]) -> Result<(), EngineError> {
    if ips.is_empty() {
        return Err(EngineError::SsrfBlocked {
            host: host.to_string(),
            reason: "DNS resolved to zero addresses".to_string(),
        });
    }
    for &ip in ips {
        if is_blocked_ip(ip) {
            return Err(EngineError::SsrfBlocked {
                host: host.to_string(),
                reason: format!("resolved to blocked IP address {ip}"),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_ssrf_matrix() {
        let blocked = [
            "http://localhost/admin",
            "http://localhost./admin",
            "https://sub.localhost./secret",
            "https://service.internal./meta",
            "https://host.docker.internal/api",
            "https://printer.local./status",
            "http://intranet/secret",
            "http://127.0.0.1/secret",
            "http://127.0.0.1./secret",
            "http://127.255.255.254/secret",
            "http://0.0.0.0/secret",
            "http://10.0.0.1/secret",
            "http://172.16.0.1/secret",
            "http://172.31.255.255/secret",
            "http://192.168.1.1/secret",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/cgnat",
            "http://100.127.255.254/cgnat",
            "http://2130706433/decimal-loopback",
            "http://0x7f000001/hex-loopback",
            "http://[::1]/secret",
            "http://[::]/secret",
            "http://[fe80::1]/link-local",
            "http://[febf::1]/link-local",
            "http://[fc00::1]/ula",
            "http://[fd12:3456::1]/ula",
            "http://[64:ff9b::127.0.0.1]/nat64",
            "http://[64:ff9b::169.254.169.254]/nat64",
            "http://[64:ff9b:1::1]/nat64-local",
            "http://[::ffff:127.0.0.1]/mapped",
            "http://[::ffff:1.1.1.1]/mapped",
            "http://[2002:7f00:0001::1]/6to4-loopback",
            "file:///etc/passwd",
            "ftp://example.com/file",
            "https://user:pass@example.com/",
        ];
        for url in blocked {
            assert!(
                validate_outbound_url(url).is_err(),
                "expected SSRF block for {url}"
            );
        }
    }

    #[test]
    fn allows_public_urls() {
        let allowed = [
            "https://example.com/path",
            "http://1.1.1.1/dns",
            "https://8.8.8.8/",
            "https://100.63.255.255/before-cgnat",
            "https://100.128.0.1/after-cgnat",
            "https://[2606:4700:4700::1111]/",
            "https://api.github.com/repos",
        ];
        for url in allowed {
            assert!(
                validate_outbound_url(url).is_ok(),
                "expected public URL to be allowed: {url}"
            );
        }
    }

    #[test]
    fn validates_resolved_ips() {
        assert!(validate_resolved_ips("evil.example", &["127.0.0.1".parse().unwrap()]).is_err());
        assert!(validate_resolved_ips("evil.example", &["100.64.1.2".parse().unwrap()]).is_err());
        assert!(validate_resolved_ips("evil.example", &["fe80::1".parse().unwrap()]).is_err());
        assert!(validate_resolved_ips("ok.example", &["93.184.216.34".parse().unwrap()]).is_ok());
    }
}
