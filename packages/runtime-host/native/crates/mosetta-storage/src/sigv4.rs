use crate::error::StorageError;
use crate::key::{bytes_to_hex, retained_metadata};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use ring::hmac;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

pub const SIGV4_ALGORITHM: &str = "AWS4-HMAC-SHA256";
pub const SIGV4_DEFAULT_REGION: &str = "auto";
pub const SIGV4_SERVICE: &str = "s3";
pub const SIGV4_UNSIGNED_PAYLOAD: &str = "UNSIGNED-PAYLOAD";
pub const EMPTY_SHA256_HEX: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
pub const MAX_SKEW_SECS: i64 = 15 * 60;
pub const MAX_PRESIGN_SECONDS: u64 = 60 * 60;

/// RFC 3986 unreserved characters: `A-Z a-z 0-9 - . _ ~` (everything else percent-encoded).
const RFC3986_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// S3 access key pair.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct S3Credentials {
    pub access_key_id: String,
    pub secret_access_key: String,
}

/// Verified caller identity from AWS SigV4.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedSigV4 {
    pub access_key_id: String,
    pub signed_headers: Vec<String>,
    pub is_presigned: bool,
    pub payload_hash: String,
}

/// Header-signed S3 request metadata produced by [`sign_request`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedRequestHeaders {
    pub x_amz_date: String,
    pub x_amz_content_sha256: String,
    pub authorization: String,
}

pub fn rfc3986_encode(value: &str) -> String {
    utf8_percent_encode(value, RFC3986_SET).to_string()
}

pub fn canonical_path(pathname: &str) -> Result<String, StorageError> {
    let mut segments = Vec::new();
    for seg in pathname.split('/') {
        let decoded = percent_decode_str(seg)
            .decode_utf8()
            .map_err(|_| StorageError::BadRequest("malformed percent-encoding in URI".into()))?;
        segments.push(rfc3986_encode(&decoded));
    }
    Ok(segments.join("/"))
}

pub fn canonical_query(url: &Url, exclude_signature: bool) -> String {
    let mut pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(k, _)| !(exclude_signature && k == "X-Amz-Signature"))
        .map(|(k, v)| (rfc3986_encode(&k), rfc3986_encode(&v)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

pub fn format_amz_date(unix_secs: i64) -> String {
    let secs = unix_secs.max(0) as u64;
    let iso = mosetta_sql::migrations::format_unix_ms_iso8601(secs, 0);
    // "YYYY-MM-DDTHH:MM:SS.000Z" -> "YYYYMMDDTHHMMSSZ"
    format!(
        "{}{}{}{}T{}{}{}Z",
        &iso[0..4],
        &iso[5..7],
        &iso[8..10],
        "",
        &iso[11..13],
        &iso[14..16],
        &iso[17..19]
    )
}

pub fn parse_amz_date_secs(date: &str) -> Option<i64> {
    let b = date.as_bytes();
    if b.len() != 16 || b[8] != b'T' || b[15] != b'Z' {
        return None;
    }
    let year: i64 = date[0..4].parse().ok()?;
    let month: i64 = date[4..6].parse().ok()?;
    let day: i64 = date[6..8].parse().ok()?;
    let hour: i64 = date[9..11].parse().ok()?;
    let minute: i64 = date[11..13].parse().ok()?;
    let second: i64 = date[13..15].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    // Howard Hinnant days-from-civil
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    Some(days * 86_400 + hour * 3600 + minute * 60 + second)
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    bytes_to_hex(&h.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let signing_key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(&signing_key, data);
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

fn derive_signature_hex(
    secret_access_key: &str,
    date_stamp: &str,
    region: &str,
    string_to_sign: &str,
) -> String {
    let mut k_secret = Vec::with_capacity(4 + secret_access_key.len());
    k_secret.extend_from_slice(b"AWS4");
    k_secret.extend_from_slice(secret_access_key.as_bytes());

    let k_date = hmac_sha256(&k_secret, date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, SIGV4_SERVICE.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let sig = hmac_sha256(&k_signing, string_to_sign.as_bytes());
    bytes_to_hex(&sig)
}

fn url_host_header(url: &Url) -> String {
    match (url.host_str(), url.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_string(),
        _ => String::new(),
    }
}

fn constant_time_hex_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

/// Sign an S3 HTTP request using `Authorization: AWS4-HMAC-SHA256 ...`.
pub fn sign_request(
    method: &str,
    raw_url: &str,
    credentials: &S3Credentials,
    region: &str,
    payload_hash: &str,
    extra_headers: &BTreeMap<String, String>,
    now: SystemTime,
) -> Result<SignedRequestHeaders, StorageError> {
    let url = Url::parse(raw_url).map_err(|_| StorageError::BadRequest("invalid URL".into()))?;
    let unix_secs = now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    let amz_date = format_amz_date(unix_secs);
    let date_stamp = &amz_date[0..8];

    let mut hdrs = BTreeMap::new();
    for (k, v) in extra_headers {
        let lower = k.to_ascii_lowercase();
        if lower != "host" && lower != "x-amz-date" && lower != "x-amz-content-sha256" {
            hdrs.insert(lower, v.trim().to_string());
        }
    }
    hdrs.insert("host".to_string(), url_host_header(&url));
    hdrs.insert("x-amz-content-sha256".to_string(), payload_hash.to_string());
    hdrs.insert("x-amz-date".to_string(), amz_date.clone());

    let signed_headers: Vec<String> = hdrs.keys().cloned().collect();
    let signed_headers_str = signed_headers.join(";");
    let canonical_headers: String = hdrs
        .iter()
        .map(|(k, v)| format!("{k}:{v}\n"))
        .collect();

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method.to_ascii_uppercase(),
        canonical_path(url.path())?,
        canonical_query(&url, false),
        canonical_headers,
        signed_headers_str,
        payload_hash
    );

    let scope = format!("{date_stamp}/{region}/{SIGV4_SERVICE}/aws4_request");
    let string_to_sign = format!(
        "{SIGV4_ALGORITHM}\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let sig = derive_signature_hex(&credentials.secret_access_key, date_stamp, region, &string_to_sign);

    Ok(SignedRequestHeaders {
        x_amz_date: amz_date,
        x_amz_content_sha256: payload_hash.to_string(),
        authorization: format!(
            "{SIGV4_ALGORITHM} Credential={}/{scope}, SignedHeaders={signed_headers_str}, Signature={sig}",
            credentials.access_key_id
        ),
    })
}

/// Generate an AWS SigV4 presigned URL (compatible with `@mosetta/stores` `presignUrl`).
pub fn presign_url(
    method: &str,
    raw_url: &str,
    credentials: &S3Credentials,
    region: &str,
    headers: &BTreeMap<String, String>,
    expires_seconds: u64,
    now: SystemTime,
) -> Result<String, StorageError> {
    if expires_seconds == 0 || expires_seconds > MAX_PRESIGN_SECONDS {
        return Err(StorageError::BadRequest(format!(
            "X-Amz-Expires must be in 1..={MAX_PRESIGN_SECONDS}"
        )));
    }
    let mut url =
        Url::parse(raw_url).map_err(|_| StorageError::BadRequest("invalid presign URL".into()))?;
    let unix_secs = now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    let amz_date = format_amz_date(unix_secs);
    let date_stamp = &amz_date[0..8];
    let scope = format!("{date_stamp}/{region}/{SIGV4_SERVICE}/aws4_request");

    let mut hdrs = BTreeMap::new();
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if lower != "host" {
            hdrs.insert(lower, v.trim().to_string());
        }
    }
    hdrs.insert("host".to_string(), url_host_header(&url));

    let signed_headers_str = hdrs.keys().cloned().collect::<Vec<_>>().join(";");
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("X-Amz-Algorithm", SIGV4_ALGORITHM);
        qp.append_pair(
            "X-Amz-Credential",
            &format!("{}/{scope}", credentials.access_key_id),
        );
        qp.append_pair("X-Amz-Date", &amz_date);
        qp.append_pair("X-Amz-Expires", &expires_seconds.to_string());
        qp.append_pair("X-Amz-SignedHeaders", &signed_headers_str);
    }

    let canonical_headers: String = hdrs.iter().map(|(k, v)| format!("{k}:{v}\n")).collect();
    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{SIGV4_UNSIGNED_PAYLOAD}",
        method.to_ascii_uppercase(),
        canonical_path(url.path())?,
        canonical_query(&url, true),
        canonical_headers,
        signed_headers_str
    );
    let string_to_sign = format!(
        "{SIGV4_ALGORITHM}\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let sig = derive_signature_hex(&credentials.secret_access_key, date_stamp, region, &string_to_sign);
    url.query_pairs_mut().append_pair("X-Amz-Signature", &sig);
    Ok(url.to_string())
}

/// Verify an incoming `Authorization: AWS4-HMAC-SHA256 ...` request with constant-time signature comparison.
pub fn verify_header_request<F>(
    method: &str,
    raw_url: &str,
    headers: &[(String, String)],
    expected_region: &str,
    lookup_secret: F,
    now: SystemTime,
) -> Result<VerifiedSigV4, StorageError>
where
    F: Fn(&str) -> Option<String>,
{
    let url = Url::parse(raw_url).map_err(|_| StorageError::Forbidden("invalid URL".into()))?;
    let header_map = build_header_map(headers);

    let auth = header_map
        .get("authorization")
        .ok_or_else(|| StorageError::Forbidden("missing Authorization header".into()))?;
    let amz_date = header_map
        .get("x-amz-date")
        .ok_or_else(|| StorageError::Forbidden("missing x-amz-date header".into()))?;
    let payload_hash = header_map
        .get("x-amz-content-sha256")
        .ok_or_else(|| StorageError::Forbidden("missing x-amz-content-sha256 header".into()))?;

    // Validate payload hash format
    if method.eq_ignore_ascii_case("GET")
        || method.eq_ignore_ascii_case("HEAD")
        || method.eq_ignore_ascii_case("DELETE")
    {
        if payload_hash != EMPTY_SHA256_HEX && payload_hash != SIGV4_UNSIGNED_PAYLOAD {
            return Err(StorageError::Forbidden(
                "invalid x-amz-content-sha256 for bodyless method".into(),
            ));
        }
    } else if payload_hash != SIGV4_UNSIGNED_PAYLOAD && !is_64_lower_hex(payload_hash) {
        return Err(StorageError::Forbidden(
            "invalid x-amz-content-sha256 digest".into(),
        ));
    }

    let parsed = parse_authorization_header(auth)?;
    if parsed.region != expected_region {
        return Err(StorageError::Forbidden("credential region mismatch".into()));
    }
    if !amz_date.starts_with(&parsed.date_stamp) {
        return Err(StorageError::Forbidden("x-amz-date / credential date mismatch".into()));
    }

    let signed_at = parse_amz_date_secs(amz_date)
        .ok_or_else(|| StorageError::Forbidden("malformed x-amz-date".into()))?;
    let now_secs = now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    if (now_secs - signed_at).abs() > MAX_SKEW_SECS {
        return Err(StorageError::Forbidden("request timestamp outside allowed skew window".into()));
    }

    let secret = lookup_secret(&parsed.access_key_id)
        .ok_or_else(|| StorageError::Forbidden("unknown access key".into()))?;

    // Required signed headers for header auth
    let signed_set: HashSet<&str> = parsed.signed_headers.iter().map(String::as_str).collect();
    for req_hdr in ["host", "x-amz-date", "x-amz-content-sha256"] {
        if !signed_set.contains(req_hdr) {
            return Err(StorageError::Forbidden(format!(
                "required header '{req_hdr}' not in SignedHeaders"
            )));
        }
    }

    let mut canonical_headers = String::new();
    for name in &parsed.signed_headers {
        let val = if name == "host" {
            header_map
                .get("host")
                .cloned()
                .unwrap_or_else(|| url_host_header(&url))
        } else {
            header_map
                .get(name)
                .cloned()
                .ok_or_else(|| StorageError::Forbidden(format!("signed header '{name}' missing")))?
        };
        canonical_headers.push_str(name);
        canonical_headers.push(':');
        canonical_headers.push_str(val.trim());
        canonical_headers.push('\n');
    }

    let signed_headers_str = parsed.signed_headers.join(";");
    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method.to_ascii_uppercase(),
        canonical_path(url.path())?,
        canonical_query(&url, false),
        canonical_headers,
        signed_headers_str,
        payload_hash
    );

    let scope = format!(
        "{}/{}/{SIGV4_SERVICE}/aws4_request",
        parsed.date_stamp, parsed.region
    );
    let string_to_sign = format!(
        "{SIGV4_ALGORITHM}\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let expected = derive_signature_hex(&secret, &parsed.date_stamp, &parsed.region, &string_to_sign);
    if !constant_time_hex_eq(&expected, &parsed.signature) {
        return Err(StorageError::Forbidden("SigV4 signature mismatch".into()));
    }

    Ok(VerifiedSigV4 {
        access_key_id: parsed.access_key_id,
        signed_headers: parsed.signed_headers,
        is_presigned: false,
        payload_hash: payload_hash.clone(),
    })
}

/// Verify an incoming presigned URL request (`X-Amz-Signature`, `X-Amz-Expires`, signed headers,
/// and strict enforcement that ALL `x-amz-meta-*` / retained metadata headers are signed!).
pub fn verify_presigned_request<F>(
    method: &str,
    raw_url: &str,
    headers: &[(String, String)],
    expected_region: &str,
    lookup_secret: F,
    now: SystemTime,
) -> Result<VerifiedSigV4, StorageError>
where
    F: Fn(&str) -> Option<String>,
{
    let url = Url::parse(raw_url).map_err(|_| StorageError::Forbidden("invalid URL".into()))?;
    let mut query_map: BTreeMap<String, String> = BTreeMap::new();
    let mut param_count = 0usize;
    for (k, v) in url.query_pairs() {
        param_count += 1;
        if query_map.insert(k.into_owned(), v.into_owned()).is_some() {
            return Err(StorageError::Forbidden("duplicate query parameter".into()));
        }
    }

    // Require exact presigned query parameter set (matches ObjectGateway `validQuery`)
    let required = [
        "X-Amz-Algorithm",
        "X-Amz-Credential",
        "X-Amz-Date",
        "X-Amz-Expires",
        "X-Amz-SignedHeaders",
        "X-Amz-Signature",
    ];
    if param_count != required.len() || !required.iter().all(|k| query_map.contains_key(*k)) {
        return Err(StorageError::Forbidden(
            "invalid presigned URL query parameters".into(),
        ));
    }

    if query_map.get("X-Amz-Algorithm").map(String::as_str) != Some(SIGV4_ALGORITHM) {
        return Err(StorageError::Forbidden("unsupported X-Amz-Algorithm".into()));
    }
    let cred = query_map.get("X-Amz-Credential").unwrap();
    let cred_parts: Vec<&str> = cred.split('/').collect();
    if cred_parts.len() != 5
        || cred_parts[0].is_empty()
        || cred_parts[1].len() != 8
        || cred_parts[2] != expected_region
        || cred_parts[3] != SIGV4_SERVICE
        || cred_parts[4] != "aws4_request"
    {
        return Err(StorageError::Forbidden("invalid X-Amz-Credential".into()));
    }
    let access_key_id = cred_parts[0];
    let date_stamp = cred_parts[1];
    let region = cred_parts[2];

    let amz_date = query_map.get("X-Amz-Date").unwrap();
    if !amz_date.starts_with(date_stamp) {
        return Err(StorageError::Forbidden("X-Amz-Date / Credential mismatch".into()));
    }
    let signed_at = parse_amz_date_secs(amz_date)
        .ok_or_else(|| StorageError::Forbidden("malformed X-Amz-Date".into()))?;

    let expires: u64 = query_map
        .get("X-Amz-Expires")
        .unwrap()
        .parse()
        .map_err(|_| StorageError::Forbidden("invalid X-Amz-Expires".into()))?;
    if expires == 0 || expires > MAX_PRESIGN_SECONDS {
        return Err(StorageError::Forbidden(
            "X-Amz-Expires outside allowed bounds".into(),
        ));
    }

    let now_secs = now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    if now_secs < signed_at - MAX_SKEW_SECS || now_secs > signed_at + (expires as i64) {
        return Err(StorageError::Forbidden("presigned URL expired or not yet valid".into()));
    }

    let given_sig = query_map.get("X-Amz-Signature").unwrap();
    if !is_64_lower_hex(given_sig) {
        return Err(StorageError::Forbidden("malformed X-Amz-Signature".into()));
    }

    let secret = lookup_secret(access_key_id)
        .ok_or_else(|| StorageError::Forbidden("unknown access key".into()))?;

    let signed_headers: Vec<String> = query_map
        .get("X-Amz-SignedHeaders")
        .unwrap()
        .split(';')
        .map(str::to_string)
        .collect();
    if !signed_headers.iter().any(|h| h == "host") {
        return Err(StorageError::Forbidden("host must be signed".into()));
    }
    // Enforce sorted unique lowercase signed header names
    let mut sorted_check = signed_headers.clone();
    sorted_check.sort();
    sorted_check.dedup();
    if sorted_check != signed_headers {
        return Err(StorageError::Forbidden("unsorted or duplicate X-Amz-SignedHeaders".into()));
    }

    let header_map = build_header_map(headers);

    // CRITICAL SECURITY CHECK: every retained metadata / `x-amz-meta-*` header carried by a
    // presigned upload MUST be covered by `X-Amz-SignedHeaders` so browsers cannot inject or
    // tamper with metadata headers!
    let signed_set: HashSet<&str> = signed_headers.iter().map(String::as_str).collect();
    let meta_present = retained_metadata(headers.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    for meta_key in meta_present.keys() {
        if !signed_set.contains(meta_key.as_str()) {
            return Err(StorageError::Forbidden(format!(
                "unsigned metadata header '{meta_key}' rejected on presigned request"
            )));
        }
    }

    let mut canonical_headers = String::new();
    for name in &signed_headers {
        let val = if name == "host" {
            header_map
                .get("host")
                .cloned()
                .unwrap_or_else(|| url_host_header(&url))
        } else {
            header_map
                .get(name)
                .cloned()
                .ok_or_else(|| StorageError::Forbidden(format!("signed header '{name}' missing")))?
        };
        canonical_headers.push_str(name);
        canonical_headers.push(':');
        canonical_headers.push_str(val.trim());
        canonical_headers.push('\n');
    }

    let signed_headers_str = signed_headers.join(";");
    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{SIGV4_UNSIGNED_PAYLOAD}",
        method.to_ascii_uppercase(),
        canonical_path(url.path())?,
        canonical_query(&url, true),
        canonical_headers,
        signed_headers_str
    );

    let scope = format!("{date_stamp}/{region}/{SIGV4_SERVICE}/aws4_request");
    let string_to_sign = format!(
        "{SIGV4_ALGORITHM}\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let expected = derive_signature_hex(&secret, date_stamp, region, &string_to_sign);
    if !constant_time_hex_eq(&expected, given_sig) {
        return Err(StorageError::Forbidden("presigned SigV4 signature mismatch".into()));
    }

    Ok(VerifiedSigV4 {
        access_key_id: access_key_id.to_string(),
        signed_headers,
        is_presigned: true,
        payload_hash: SIGV4_UNSIGNED_PAYLOAD.to_string(),
    })
}

struct ParsedAuth {
    access_key_id: String,
    date_stamp: String,
    region: String,
    signed_headers: Vec<String>,
    signature: String,
}

fn parse_authorization_header(auth: &str) -> Result<ParsedAuth, StorageError> {
    let rest = auth
        .strip_prefix(&format!("{SIGV4_ALGORITHM} "))
        .ok_or_else(|| StorageError::Forbidden("unsupported Authorization algorithm".into()))?;
    let mut credential = None;
    let mut signed_headers = None;
    let mut signature = None;

    for part in rest.split(',') {
        let trimmed = part.trim();
        if let Some(v) = trimmed.strip_prefix("Credential=") {
            credential = Some(v);
        } else if let Some(v) = trimmed.strip_prefix("SignedHeaders=") {
            signed_headers = Some(v);
        } else if let Some(v) = trimmed.strip_prefix("Signature=") {
            signature = Some(v);
        } else {
            return Err(StorageError::Forbidden("malformed Authorization parameter".into()));
        }
    }

    let cred = credential.ok_or_else(|| StorageError::Forbidden("missing Credential".into()))?;
    let sh = signed_headers.ok_or_else(|| StorageError::Forbidden("missing SignedHeaders".into()))?;
    let sig = signature.ok_or_else(|| StorageError::Forbidden("missing Signature".into()))?;

    let parts: Vec<&str> = cred.split('/').collect();
    if parts.len() != 5
        || parts[0].is_empty()
        || parts[1].len() != 8
        || parts[3] != SIGV4_SERVICE
        || parts[4] != "aws4_request"
    {
        return Err(StorageError::Forbidden("malformed Credential scope".into()));
    }
    if !is_64_lower_hex(sig) {
        return Err(StorageError::Forbidden("malformed Signature hex".into()));
    }
    let sh_vec: Vec<String> = sh.split(';').map(str::to_string).collect();
    let mut sorted = sh_vec.clone();
    sorted.sort();
    sorted.dedup();
    if sorted != sh_vec {
        return Err(StorageError::Forbidden("unsorted or duplicate SignedHeaders".into()));
    }

    Ok(ParsedAuth {
        access_key_id: parts[0].to_string(),
        date_stamp: parts[1].to_string(),
        region: parts[2].to_string(),
        signed_headers: sh_vec,
        signature: sig.to_string(),
    })
}

fn build_header_map(headers: &[(String, String)]) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        map.entry(lower)
            .and_modify(|existing: &mut String| {
                existing.push(',');
                existing.push_str(v.trim());
            })
            .or_insert_with(|| v.trim().to_string());
    }
    map
}

fn is_64_lower_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
