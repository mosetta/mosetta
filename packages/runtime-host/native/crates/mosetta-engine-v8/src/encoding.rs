use encoding_rs::{Decoder, Encoding};
use flate2::write::{DeflateDecoder, DeflateEncoder, GzDecoder, GzEncoder, ZlibDecoder, ZlibEncoder};
use flate2::Compression;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use url::Url;
use urlpattern::{UrlPattern, UrlPatternInit, UrlPatternMatchInput, UrlPatternOptions};

static NEXT_HANDLE_ID: AtomicU64 = AtomicU64::new(1);

fn alloc_handle_id() -> u64 {
    NEXT_HANDLE_ID.fetch_add(1, Ordering::Relaxed)
}

/// Stateful per-isolate registries for TextDecoder and CompressionStream/DecompressionStream.
#[derive(Default)]
pub struct NativeHandleRegistry {
    decoders: Mutex<HashMap<u64, DecoderEntry>>,
    compressors: Mutex<HashMap<u64, StreamCodec>>,
}

struct DecoderEntry {
    encoding: &'static Encoding,
    decoder: Decoder,
    fatal: bool,
    ignore_bom: bool,
}

enum StreamCodec {
    GzipEnc(GzEncoder<Vec<u8>>),
    DeflateEnc(ZlibEncoder<Vec<u8>>),
    DeflateRawEnc(DeflateEncoder<Vec<u8>>),
    GzipDec(GzDecoder<Vec<u8>>),
    DeflateDec(ZlibDecoder<Vec<u8>>),
    DeflateRawDec(DeflateDecoder<Vec<u8>>),
}

impl NativeHandleRegistry {
    pub fn release_decoder(&self, id: u64) {
        self.decoders.lock().remove(&id);
    }

    pub fn release_codec(&self, id: u64) {
        self.compressors.lock().remove(&id);
    }

    pub const fn decoder_bytes() -> usize {
        std::mem::size_of::<(u64, DecoderEntry)>()
    }

    // Budget the compressor state and deflate window in addition to the inline codec.
    pub const fn codec_bytes() -> usize {
        std::mem::size_of::<(u64, StreamCodec)>() + (384 << 10)
    }

    pub fn create_decoder(&self, label: &str, fatal: bool, ignore_bom: bool) -> Result<(u64, String), String> {
        let trimmed = label.trim();
        let encoding = Encoding::for_label(trimmed.as_bytes())
            .ok_or_else(|| format!("RangeError:The encoding label provided ('{label}') is invalid."))?;
        let decoder = if ignore_bom {
            encoding.new_decoder_without_bom_handling()
        } else {
            encoding.new_decoder_with_bom_removal()
        };
        let id = alloc_handle_id();
        self.decoders.lock().insert(
            id,
            DecoderEntry {
                encoding,
                decoder,
                fatal,
                ignore_bom,
            },
        );
        Ok((id, encoding.name().to_ascii_lowercase()))
    }

    pub fn decode_chunk(&self, id: u64, input: &[u8], stream: bool) -> Result<String, String> {
        let mut map = self.decoders.lock();
        let entry = map
            .get_mut(&id)
            .ok_or_else(|| "TypeError:Invalid TextDecoder handle".to_string())?;
        let max_len = entry
            .decoder
            .max_utf8_buffer_length_without_replacement(input.len())
            .unwrap_or(input.len() * 4 + 16)
            .max(16);
        let mut out = String::with_capacity(max_len);
        let last = !stream;
        if entry.fatal {
            let (res, _read) = entry
                .decoder
                .decode_to_string_without_replacement(input, &mut out, last);
            if matches!(res, encoding_rs::DecoderResult::Malformed(_, _)) {
                // Reset decoder after fatal failure per Encoding Standard
                entry.decoder = if entry.ignore_bom {
                    entry.encoding.new_decoder_without_bom_handling()
                } else {
                    entry.encoding.new_decoder_with_bom_removal()
                };
                return Err("TypeError:The encoded data was not valid for encoding".to_string());
            }
        } else {
            let (_res, _read, _had_errors) = entry.decoder.decode_to_string(input, &mut out, last);
        }
        if last {
            // Reset state for reuse on subsequent decode() calls
            entry.decoder = if entry.ignore_bom {
                entry.encoding.new_decoder_without_bom_handling()
            } else {
                entry.encoding.new_decoder_with_bom_removal()
            };
        }
        Ok(out)
    }

    pub fn create_compression(&self, kind: &str, format: &str) -> Result<u64, String> {
        let codec = match (kind, format) {
            ("compress", "gzip") => StreamCodec::GzipEnc(GzEncoder::new(Vec::new(), Compression::default())),
            ("compress", "deflate") => StreamCodec::DeflateEnc(ZlibEncoder::new(Vec::new(), Compression::default())),
            ("compress", "deflate-raw") => StreamCodec::DeflateRawEnc(DeflateEncoder::new(Vec::new(), Compression::default())),
            ("decompress", "gzip") => StreamCodec::GzipDec(GzDecoder::new(Vec::new())),
            ("decompress", "deflate") => StreamCodec::DeflateDec(ZlibDecoder::new(Vec::new())),
            ("decompress", "deflate-raw") => StreamCodec::DeflateRawDec(DeflateDecoder::new(Vec::new())),
            _ => return Err(format!("TypeError:Unsupported compression format '{format}'")),
        };
        let id = alloc_handle_id();
        self.compressors.lock().insert(id, codec);
        Ok(id)
    }

    pub fn compression_write(&self, id: u64, chunk: &[u8]) -> Result<Vec<u8>, String> {
        let mut map = self.compressors.lock();
        let codec = map
            .get_mut(&id)
            .ok_or_else(|| "TypeError:Invalid compression stream handle".to_string())?;
        let out = match codec {
            StreamCodec::GzipEnc(w) => {
                w.write_all(chunk).map_err(|e| format!("TypeError:{e}"))?;
                std::mem::take(w.get_mut())
            }
            StreamCodec::DeflateEnc(w) => {
                w.write_all(chunk).map_err(|e| format!("TypeError:{e}"))?;
                std::mem::take(w.get_mut())
            }
            StreamCodec::DeflateRawEnc(w) => {
                w.write_all(chunk).map_err(|e| format!("TypeError:{e}"))?;
                std::mem::take(w.get_mut())
            }
            StreamCodec::GzipDec(w) => {
                w.write_all(chunk).map_err(|e| format!("TypeError:{e}"))?;
                std::mem::take(w.get_mut())
            }
            StreamCodec::DeflateDec(w) => {
                w.write_all(chunk).map_err(|e| format!("TypeError:{e}"))?;
                std::mem::take(w.get_mut())
            }
            StreamCodec::DeflateRawDec(w) => {
                w.write_all(chunk).map_err(|e| format!("TypeError:{e}"))?;
                std::mem::take(w.get_mut())
            }
        };
        Ok(out)
    }

    pub fn compression_finish(&self, id: u64) -> Result<Vec<u8>, String> {
        let codec = self
            .compressors
            .lock()
            .remove(&id)
            .ok_or_else(|| "TypeError:Invalid compression stream handle".to_string())?;
        match codec {
            StreamCodec::GzipEnc(w) => w.finish().map_err(|e| format!("TypeError:{e}")),
            StreamCodec::DeflateEnc(w) => w.finish().map_err(|e| format!("TypeError:{e}")),
            StreamCodec::DeflateRawEnc(w) => w.finish().map_err(|e| format!("TypeError:{e}")),
            StreamCodec::GzipDec(w) => w.finish().map_err(|e| format!("TypeError:{e}")),
            StreamCodec::DeflateDec(w) => w.finish().map_err(|e| format!("TypeError:{e}")),
            StreamCodec::DeflateRawDec(w) => w.finish().map_err(|e| format!("TypeError:{e}")),
        }
    }
}

/// WHATWG URL parser + mutator backed by the Rust `url` crate (including IDNA & IPv6).
#[derive(Debug, Serialize)]
pub struct ParsedUrlParts {
    pub href: String,
    pub origin: String,
    pub protocol: String,
    pub username: String,
    pub password: String,
    pub host: String,
    pub hostname: String,
    pub port: String,
    pub pathname: String,
    pub search: String,
    pub hash: String,
}

fn url_to_parts(u: &Url) -> ParsedUrlParts {
    let origin = u.origin().ascii_serialization();
    let protocol = format!("{}:", u.scheme());
    let hostname = u.host_str().unwrap_or_default().to_string();
    let port = u.port().map(|p| p.to_string()).unwrap_or_default();
    let host = if port.is_empty() {
        hostname.clone()
    } else {
        format!("{hostname}:{port}")
    };
    let search = match u.query() {
        Some(q) if !q.is_empty() => format!("?{q}"),
        _ => String::new(),
    };
    let hash = match u.fragment() {
        Some(f) if !f.is_empty() => format!("#{f}"),
        _ => String::new(),
    };
    ParsedUrlParts {
        href: u.as_str().to_string(),
        origin,
        protocol,
        username: u.username().to_string(),
        password: u.password().unwrap_or_default().to_string(),
        host,
        hostname,
        port,
        pathname: u.path().to_string(),
        search,
        hash,
    }
}

pub fn parse_url(input: &str, base: Option<&str>) -> Result<ParsedUrlParts, String> {
    let parsed = if let Some(b) = base {
        let base_url = Url::parse(b).map_err(|e| format!("TypeError:Invalid base URL: {e}"))?;
        base_url
            .join(input)
            .map_err(|e| format!("TypeError:Invalid URL: {e}"))?
    } else {
        Url::parse(input).map_err(|e| format!("TypeError:Invalid URL: {e}"))?
    };
    Ok(url_to_parts(&parsed))
}

pub fn mutate_url(href: &str, field: &str, value: &str) -> Result<ParsedUrlParts, String> {
    let mut u = Url::parse(href).map_err(|e| format!("TypeError:Invalid URL: {e}"))?;
    match field {
        "href" => {
            u = Url::parse(value).map_err(|e| format!("TypeError:Invalid URL: {e}"))?;
        }
        "protocol" => {
            let scheme = value.trim_end_matches(':');
            let _ = u.set_scheme(scheme);
        }
        "username" => {
            let _ = u.set_username(value);
        }
        "password" => {
            let _ = u.set_password(if value.is_empty() { None } else { Some(value) });
        }
        "hostname" => {
            let _ = u.set_host(Some(value));
        }
        "host" => {
            if let Some((h, p)) = value.rsplit_once(':') {
                if !h.contains(':') || h.starts_with('[') {
                    let _ = u.set_host(Some(h));
                    let _ = u.set_port(p.parse::<u16>().ok());
                } else {
                    let _ = u.set_host(Some(value));
                }
            } else {
                let _ = u.set_host(Some(value));
                let _ = u.set_port(None);
            }
        }
        "port" => {
            if value.is_empty() {
                let _ = u.set_port(None);
            } else if let Ok(p) = value.parse::<u16>() {
                let _ = u.set_port(Some(p));
            }
        }
        "pathname" => {
            // Ensure leading slash for special schemes and percent-encode spaces/control chars.
            let encoded = percent_encode_pathname(value);
            u.set_path(&encoded);
        }
        "search" => {
            let q = value.strip_prefix('?').unwrap_or(value);
            if q.is_empty() {
                u.set_query(None);
            } else {
                u.set_query(Some(q));
            }
        }
        "hash" => {
            let f = value.strip_prefix('#').unwrap_or(value);
            if f.is_empty() {
                u.set_fragment(None);
            } else {
                u.set_fragment(Some(f));
            }
        }
        _ => {}
    }
    Ok(url_to_parts(&u))
}

fn percent_encode_pathname(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 1);
    if !value.starts_with('/') {
        out.push('/');
    }
    for byte in value.as_bytes() {
        match *byte {
            b' ' | b'"' | b'#' | b'<' | b'>' | b'?' | b'`' | b'{' | b'}' => {
                out.push_str(&format!("%{:02X}", byte));
            }
            0x00..=0x1f | 0x7f..=0xff => {
                out.push_str(&format!("%{:02X}", byte));
            }
            _ => out.push(*byte as char),
        }
    }
    out
}

/// Native WHATWG `URLPattern` backed by the `urlpattern` crate.
#[derive(Debug, Deserialize)]
pub struct UrlPatternInputPayload {
    pub init: JsonValue,
    pub base_url: Option<String>,
    pub ignore_case: Option<bool>,
}

fn build_url_pattern(payload: &UrlPatternInputPayload) -> Result<UrlPattern, String> {
    let options = UrlPatternOptions {
        ignore_case: payload.ignore_case.unwrap_or(false),
    };
    let init = match &payload.init {
        JsonValue::String(s) => {
            let base = match &payload.base_url {
                Some(b) => Some(Url::parse(b).map_err(|e| format!("TypeError:Invalid baseURL: {e}"))?),
                None => None,
            };
            UrlPatternInit::parse_constructor_string::<regex::Regex>(s, base)
                .map_err(|e| format!("TypeError:Invalid URLPattern: {e}"))?
        }
        JsonValue::Object(map) => {
            let get = |k: &str| map.get(k).and_then(|v| v.as_str()).map(String::from);
            let base_url = get("baseURL")
                .or_else(|| payload.base_url.clone())
                .map(|b| Url::parse(&b).map_err(|e| format!("TypeError:Invalid baseURL: {e}")))
                .transpose()?;
            UrlPatternInit {
                protocol: get("protocol"),
                username: get("username"),
                password: get("password"),
                hostname: get("hostname"),
                port: get("port"),
                pathname: get("pathname"),
                search: get("search"),
                hash: get("hash"),
                base_url,
            }
        }
        _ => return Err("TypeError:Invalid URLPattern input".to_string()),
    };
    UrlPattern::parse(init, options).map_err(|e| format!("TypeError:Invalid URLPattern: {e}"))
}

pub fn url_pattern_compile(payload_json: &str) -> Result<JsonValue, String> {
    let payload: UrlPatternInputPayload =
        serde_json::from_str(payload_json).map_err(|e| format!("TypeError:{e}"))?;
    let pattern = build_url_pattern(&payload)?;
    Ok(json!({
        "protocol": pattern.protocol(),
        "username": pattern.username(),
        "password": pattern.password(),
        "hostname": pattern.hostname(),
        "port": pattern.port(),
        "pathname": pattern.pathname(),
        "search": pattern.search(),
        "hash": pattern.hash(),
    }))
}

pub fn url_pattern_exec(
    payload_json: &str,
    input: &str,
    base_url: Option<&str>,
) -> Result<JsonValue, String> {
    let payload: UrlPatternInputPayload =
        serde_json::from_str(payload_json).map_err(|e| format!("TypeError:{e}"))?;
    let pattern = build_url_pattern(&payload)?;
    let match_input = if let Some(b) = base_url {
        let base = Url::parse(b).map_err(|e| format!("TypeError:Invalid baseURL: {e}"))?;
        UrlPatternMatchInput::Url(
            base.join(input)
                .map_err(|e| format!("TypeError:Invalid URL: {e}"))?,
        )
    } else if let Ok(u) = Url::parse(input) {
        UrlPatternMatchInput::Url(u)
    } else {
        return Ok(JsonValue::Null);
    };
    let result = pattern
        .exec(match_input)
        .map_err(|e| format!("TypeError:URLPattern exec failed: {e}"))?;
    match result {
        None => Ok(JsonValue::Null),
        Some(m) => {
            let component = |c: urlpattern::UrlPatternComponentResult| {
                let groups: serde_json::Map<String, JsonValue> = c
                    .groups
                    .into_iter()
                    .map(|(k, v)| (k, v.map(JsonValue::String).unwrap_or(JsonValue::Null)))
                    .collect();
                json!({ "input": c.input, "groups": groups })
            };
            Ok(json!({
                "inputs": [input],
                "protocol": component(m.protocol),
                "username": component(m.username),
                "password": component(m.password),
                "hostname": component(m.hostname),
                "port": component(m.port),
                "pathname": component(m.pathname),
                "search": component(m.search),
                "hash": component(m.hash),
            }))
        }
    }
}
