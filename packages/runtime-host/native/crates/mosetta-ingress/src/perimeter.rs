use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, StatusCode};

/// Perimeter check result for incoming requests on the public listener.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PerimeterDecision {
    Allow,
    Reject {
        status: StatusCode,
        body: &'static str,
    },
}

/// Enforce public-edge path blocks that previously lived in `Caddyfile` + Node VPS perimeter.
///
/// - `403 Forbidden`: `/__mosetta_vps_tls_ask__*`, `/__mosetta_vps_cap__*`,
///   `/__mosetta_vps_cluster__*`, `/internal/*`, `/bootstrap/owner*`.
/// - `410 Gone`: `/setup`, `/setup/*`.
pub fn check_public_perimeter(path: &str) -> PerimeterDecision {
    // Apply the same dot-segment normalization as the runtime URL parser.
    let normalized = (path.contains('.') || path.contains('%') || path.contains('\\'))
        .then(|| url::Url::parse(&format!("https://ingress.invalid{path}")).ok())
        .flatten();
    let p = normalized
        .as_ref()
        .map_or_else(|| path.trim(), |url| url.path());
    if matches_segment_prefix(p, "/__mosetta_vps_tls_ask__")
        || matches_segment_prefix(p, "/__mosetta_vps_cap__")
        || matches_segment_prefix(p, "/__mosetta_rt_cap__")
        || matches_segment_prefix(p, "/__mosetta_vps_cluster__")
        || matches_segment_prefix(p, "/__mosetta_rt_control__")
        || matches_segment_prefix(p, "/internal")
        || matches_segment_prefix(p, "/bootstrap/owner")
    {
        return PerimeterDecision::Reject {
            status: StatusCode::FORBIDDEN,
            body: "Forbidden",
        };
    }

    if matches_segment_prefix(p, "/setup") {
        return PerimeterDecision::Reject {
            status: StatusCode::GONE,
            body: "Gone",
        };
    }

    PerimeterDecision::Allow
}

fn matches_segment_prefix(path: &str, prefix: &str) -> bool {
    if path == prefix {
        return true;
    }
    if let Some(rest) = path.strip_prefix(prefix) {
        return rest.starts_with('/');
    }
    false
}

/// Apply baseline Mosetta security headers onto a public HTTP response:
/// - `X-Content-Type-Options: nosniff`
/// - `Referrer-Policy: strict-origin-when-cross-origin`
/// - `Permissions-Policy: camera=(), geolocation=()`
/// - Strips `Server`
/// - Explicitly does NOT set `X-Frame-Options: DENY` (which breaks the visual editor iframe).
pub fn apply_security_headers(headers: &mut HeaderMap) {
    headers.remove(http::header::SERVER);
    headers
        .entry(HeaderName::from_static("x-content-type-options"))
        .or_insert_with(|| HeaderValue::from_static("nosniff"));
    headers
        .entry(HeaderName::from_static("referrer-policy"))
        .or_insert_with(|| HeaderValue::from_static("strict-origin-when-cross-origin"));
    headers
        .entry(HeaderName::from_static("permissions-policy"))
        .or_insert_with(|| HeaderValue::from_static("camera=(), geolocation=()"));
}

/// CORS header profile for `code.*`, `cdn.*`, and `s3.*` static/storage hosts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CorsProfile {
    Code,
    Cdn,
    S3,
}

pub fn apply_cors_headers(headers: &mut HeaderMap, profile: CorsProfile, is_preflight: bool) {
    headers.insert(
        HeaderName::from_static("access-control-allow-origin"),
        HeaderValue::from_static("*"),
    );
    match profile {
        CorsProfile::Code => {
            headers.insert(
                HeaderName::from_static("access-control-allow-methods"),
                HeaderValue::from_static("GET, HEAD, OPTIONS"),
            );
            headers.insert(
                HeaderName::from_static("access-control-expose-headers"),
                HeaderValue::from_static("ETag"),
            );
            if is_preflight {
                headers.insert(
                    HeaderName::from_static("access-control-allow-headers"),
                    HeaderValue::from_static("Origin, Content-Type, Accept, Range, If-None-Match"),
                );
            }
        }
        CorsProfile::Cdn => {
            headers.insert(
                HeaderName::from_static("access-control-allow-methods"),
                HeaderValue::from_static("GET, HEAD, OPTIONS"),
            );
            headers.insert(
                HeaderName::from_static("access-control-expose-headers"),
                HeaderValue::from_static("ETag"),
            );
            if is_preflight {
                headers.insert(
                    HeaderName::from_static("access-control-allow-headers"),
                    HeaderValue::from_static("Origin, Content-Type, Accept, Range, If-None-Match"),
                );
            }
        }
        CorsProfile::S3 => {
            headers.insert(
                HeaderName::from_static("access-control-expose-headers"),
                HeaderValue::from_static("ETag"),
            );
            if is_preflight {
                headers.insert(
                    HeaderName::from_static("access-control-allow-methods"),
                    HeaderValue::from_static("GET, PUT, HEAD, DELETE, OPTIONS"),
                );
                headers.insert(
                    HeaderName::from_static("access-control-allow-headers"),
                    HeaderValue::from_static("*"),
                );
                headers.insert(
                    HeaderName::from_static("access-control-max-age"),
                    HeaderValue::from_static("86400"),
                );
            }
        }
    }
}
