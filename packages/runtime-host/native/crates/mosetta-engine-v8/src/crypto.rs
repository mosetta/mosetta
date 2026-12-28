use aes::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit, StreamCipher, block_padding::Pkcs7};
use aes_gcm::{AeadInPlace, Aes128Gcm, Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use elliptic_curve::JwkEcKey;
use parking_lot::Mutex;
use pkcs8::{DecodePrivateKey, DecodePublicKey, EncodePrivateKey, EncodePublicKey};
use rand_core::OsRng;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::KeyPair as RingKeyPair;
use rsa::pkcs1v15;
use rsa::pss;
use rsa::traits::{PrivateKeyParts, PublicKeyParts};
use rsa::{BigUint, RsaPrivateKey, RsaPublicKey};
use serde_json::{Value as JsonValue, json};
use sha1::Sha1;
use sha2::{Sha256, Sha384, Sha512};
use signature::{RandomizedSigner, SignatureEncoding, Signer, Verifier};
use std::collections::HashMap;
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicU64, Ordering};
use uuid::Uuid;

// Type aliases for AES-192-GCM using aes_gcm::AesGcm with aes::Aes192
type Aes192Gcm = aes_gcm::AesGcm<aes::Aes192, aes_gcm::aead::consts::U12>;

type Aes128CbcEnc = cbc::Encryptor<aes::Aes128>;
type Aes128CbcDec = cbc::Decryptor<aes::Aes128>;
type Aes192CbcEnc = cbc::Encryptor<aes::Aes192>;
type Aes192CbcDec = cbc::Decryptor<aes::Aes192>;
type Aes256CbcEnc = cbc::Encryptor<aes::Aes256>;
type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

type Aes128Ctr = ctr::Ctr128BE<aes::Aes128>;
type Aes192Ctr = ctr::Ctr128BE<aes::Aes192>;
type Aes256Ctr = ctr::Ctr128BE<aes::Aes256>;

static NEXT_KEY_ID: AtomicU64 = AtomicU64::new(1);

fn alloc_key_id() -> u64 {
    NEXT_KEY_ID.fetch_add(1, Ordering::Relaxed)
}

#[derive(Clone)]
pub enum StoredKeyMaterial {
    Raw(Vec<u8>),
    Ed25519Private(Vec<u8>), // pkcs8 DER
    Ed25519Public(Vec<u8>),  // raw 32-byte pubkey
    EcP256Private(p256::SecretKey),
    EcP256Public(p256::PublicKey),
    EcP384Private(p384::SecretKey),
    EcP384Public(p384::PublicKey),
    EcP521Private(p521::SecretKey),
    EcP521Public(p521::PublicKey),
    RsaPrivate(RsaPrivateKey),
    RsaPublic(RsaPublicKey),
}

#[derive(Default)]
pub struct CryptoKeyStore {
    keys: Mutex<HashMap<u64, StoredKeyMaterial>>,
}

impl CryptoKeyStore {
    pub fn release(&self, id: u64) {
        self.keys.lock().remove(&id);
    }

    pub fn retained_bytes(&self, id: u64) -> Option<usize> {
        let keys = self.keys.lock();
        let external = match keys.get(&id)? {
            StoredKeyMaterial::Raw(data) | StoredKeyMaterial::Ed25519Private(data)
                | StoredKeyMaterial::Ed25519Public(data) => data.capacity(),
            StoredKeyMaterial::RsaPrivate(k) => k.size().saturating_mul(16),
            StoredKeyMaterial::RsaPublic(k) => k.size().saturating_mul(2),
            _ => 0,
        };
        Some(std::mem::size_of::<(u64, StoredKeyMaterial)>().saturating_add(external))
    }

    fn insert(&self, material: StoredKeyMaterial) -> u64 {
        let id = alloc_key_id();
        self.keys.lock().insert(id, material);
        id
    }

    fn get(&self, id: u64) -> Result<StoredKeyMaterial, String> {
        self.keys
            .lock()
            .get(&id)
            .cloned()
            .ok_or_else(|| "InvalidAccessError:Unknown CryptoKey handle".to_string())
    }
}

/// Dispatch all Web Crypto operations from JS (`crypto.getRandomValues`, `crypto.randomUUID`,
/// `crypto.subtle.*`).
pub fn handle_crypto_op(
    store: &CryptoKeyStore,
    op_json: &str,
    data1: &[u8],
    data2: &[u8],
    owns: impl FnOnce(u64) -> bool,
) -> Result<(JsonValue, Vec<u8>), String> {
    let req: JsonValue =
        serde_json::from_str(op_json).map_err(|e| format!("TypeError:invalid crypto op: {e}"))?;
    let op = req
        .get("op")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "TypeError:missing crypto op".to_string())?;

    if let Some(id) = req.get("keyId").and_then(JsonValue::as_u64)
        && !owns(id)
    {
        return Err("InvalidAccessError:Unknown CryptoKey handle".to_owned());
    }
    if op == "importKey" && data1.len() > crate::native_resources::CONTEXT_BYTES {
        return Err(crate::native_resources::QUOTA.to_owned());
    }
    match op {
        "randomBytes" => {
            let len = req.get("len").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if len > 65536 {
                return Err("QuotaExceededError:getRandomValues max length is 65536".to_string());
            }
            let mut out = vec![0u8; len];
            let rng = SystemRandom::new();
            rng.fill(&mut out)
                .map_err(|_| "OperationError:CSPRNG failed".to_string())?;
            Ok((json!({}), out))
        }
        "randomUUID" => Ok((json!({ "uuid": Uuid::new_v4().to_string() }), Vec::new())),
        "digest" => {
            let hash = req.get("hash").and_then(|v| v.as_str()).unwrap_or("");
            let alg = ring_digest_alg(hash)?;
            let d = ring::digest::digest(alg, data1);
            Ok((json!({}), d.as_ref().to_vec()))
        }
        "importKey" => handle_import_key(store, &req, data1),
        "exportKey" => handle_export_key(store, &req),
        "generateKey" => handle_generate_key(store, &req),
        "sign" => handle_sign(store, &req, data1),
        "verify" => handle_verify(store, &req, data1, data2),
        "encrypt" => handle_encrypt(store, &req, data1, data2),
        "decrypt" => handle_decrypt(store, &req, data1, data2),
        "deriveBits" => handle_derive_bits(store, &req, data1, data2),
        _ => Err(format!("NotSupportedError:Unsupported crypto op '{op}'")),
    }
}

fn normalize_hash(hash: &str) -> String {
    hash.trim().to_ascii_uppercase()
}

fn ring_digest_alg(hash: &str) -> Result<&'static ring::digest::Algorithm, String> {
    match normalize_hash(hash).as_str() {
        "SHA-1" => Ok(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY),
        "SHA-256" => Ok(&ring::digest::SHA256),
        "SHA-384" => Ok(&ring::digest::SHA384),
        "SHA-512" => Ok(&ring::digest::SHA512),
        other => Err(format!("NotSupportedError:Unsupported digest '{other}'")),
    }
}

fn ring_hmac_alg(hash: &str) -> Result<ring::hmac::Algorithm, String> {
    match normalize_hash(hash).as_str() {
        "SHA-1" => Ok(ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY),
        "SHA-256" => Ok(ring::hmac::HMAC_SHA256),
        "SHA-384" => Ok(ring::hmac::HMAC_SHA384),
        "SHA-512" => Ok(ring::hmac::HMAC_SHA512),
        other => Err(format!("NotSupportedError:Unsupported HMAC hash '{other}'")),
    }
}

fn ring_pbkdf2_alg(hash: &str) -> Result<ring::pbkdf2::Algorithm, String> {
    match normalize_hash(hash).as_str() {
        "SHA-1" => Ok(ring::pbkdf2::PBKDF2_HMAC_SHA1),
        "SHA-256" => Ok(ring::pbkdf2::PBKDF2_HMAC_SHA256),
        "SHA-384" => Ok(ring::pbkdf2::PBKDF2_HMAC_SHA384),
        "SHA-512" => Ok(ring::pbkdf2::PBKDF2_HMAC_SHA512),
        other => Err(format!("NotSupportedError:Unsupported PBKDF2 hash '{other}'")),
    }
}

fn ring_hkdf_alg(hash: &str) -> Result<ring::hkdf::Algorithm, String> {
    match normalize_hash(hash).as_str() {
        "SHA-1" => Ok(ring::hkdf::HKDF_SHA1_FOR_LEGACY_USE_ONLY),
        "SHA-256" => Ok(ring::hkdf::HKDF_SHA256),
        "SHA-384" => Ok(ring::hkdf::HKDF_SHA384),
        "SHA-512" => Ok(ring::hkdf::HKDF_SHA512),
        other => Err(format!("NotSupportedError:Unsupported HKDF hash '{other}'")),
    }
}

fn b64url_decode(s: &str) -> Result<Vec<u8>, String> {
    URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .map_err(|e| format!("DataError:Invalid base64url in JWK: {e}"))
}

fn handle_import_key(
    store: &CryptoKeyStore,
    req: &JsonValue,
    key_bytes: &[u8],
) -> Result<(JsonValue, Vec<u8>), String> {
    let format = req.get("format").and_then(|v| v.as_str()).unwrap_or("");
    let alg = req.get("alg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let named_curve = req.get("namedCurve").and_then(|v| v.as_str()).unwrap_or("");

    match alg.as_str() {
        "HMAC" | "AES-GCM" | "AES-CBC" | "AES-CTR" | "PBKDF2" | "HKDF" => {
            let raw = match format {
                "raw" => key_bytes.to_vec(),
                "jwk" => {
                    let jwk: JsonValue = serde_json::from_slice(key_bytes)
                        .map_err(|e| format!("DataError:Invalid JWK: {e}"))?;
                    let k = jwk
                        .get("k")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "DataError:Missing JWK 'k'".to_string())?;
                    b64url_decode(k)?
                }
                _ => return Err(format!("NotSupportedError:Unsupported format '{format}' for {alg}")),
            };
            if matches!(alg.as_str(), "AES-GCM" | "AES-CBC" | "AES-CTR")
                && !matches!(raw.len(), 16 | 24 | 32)
            {
                return Err(format!("DataError:Invalid AES key length {}", raw.len() * 8));
            }
            let bit_len = raw.len() * 8;
            let id = store.insert(StoredKeyMaterial::Raw(raw));
            Ok((json!({ "keyId": id, "keyType": "secret", "length": bit_len }), Vec::new()))
        }
        "ED25519" => match format {
            "raw" => {
                if key_bytes.len() != 32 {
                    return Err("DataError:Ed25519 raw public key must be 32 bytes".to_string());
                }
                let id = store.insert(StoredKeyMaterial::Ed25519Public(key_bytes.to_vec()));
                Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
            }
            "spki" => {
                // SubjectPublicKeyInfo for Ed25519 has 12-byte header + 32-byte key
                let raw = if key_bytes.len() == 44 {
                    key_bytes[12..].to_vec()
                } else {
                    return Err("DataError:Invalid Ed25519 SPKI key".to_string());
                };
                let id = store.insert(StoredKeyMaterial::Ed25519Public(raw));
                Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
            }
            "pkcs8" => {
                let _kp = ring::signature::Ed25519KeyPair::from_pkcs8(key_bytes)
                    .map_err(|_| "DataError:Invalid Ed25519 PKCS#8 key".to_string())?;
                let id = store.insert(StoredKeyMaterial::Ed25519Private(key_bytes.to_vec()));
                Ok((json!({ "keyId": id, "keyType": "private" }), Vec::new()))
            }
            "jwk" => {
                let jwk: JsonValue = serde_json::from_slice(key_bytes)
                    .map_err(|e| format!("DataError:Invalid JWK: {e}"))?;
                if let Some(d_str) = jwk.get("d").and_then(|v| v.as_str()) {
                    let seed = b64url_decode(d_str)?;
                    let kp = ring::signature::Ed25519KeyPair::from_seed_unchecked(&seed)
                        .map_err(|_| "DataError:Invalid Ed25519 JWK private key".to_string())?;
                    // Build minimal PKCS#8 v1 wrapper for Ed25519 seed (OID 1.3.101.112)
                    let mut der = vec![
                        0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
                        0x04, 0x22, 0x04, 0x20,
                    ];
                    der.extend_from_slice(&seed);
                    let _ = kp;
                    let id = store.insert(StoredKeyMaterial::Ed25519Private(der));
                    Ok((json!({ "keyId": id, "keyType": "private" }), Vec::new()))
                } else if let Some(x_str) = jwk.get("x").and_then(|v| v.as_str()) {
                    let pub_bytes = b64url_decode(x_str)?;
                    if pub_bytes.len() != 32 {
                        return Err("DataError:Invalid Ed25519 JWK public key".to_string());
                    }
                    let id = store.insert(StoredKeyMaterial::Ed25519Public(pub_bytes));
                    Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
                } else {
                    Err("DataError:Invalid Ed25519 JWK".to_string())
                }
            }
            _ => Err(format!("NotSupportedError:Unsupported Ed25519 format '{format}'")),
        },
        "ECDSA" => import_ecdsa_key(store, format, named_curve, key_bytes),
        "RSASSA-PKCS1-V1_5" | "RSA-PSS" => import_rsa_key(store, format, key_bytes),
        _ => Err(format!("NotSupportedError:Unsupported algorithm '{alg}'")),
    }
}

fn sanitize_ec_jwk(key_bytes: &[u8]) -> Result<(JwkEcKey, bool), String> {
    let val: JsonValue =
        serde_json::from_slice(key_bytes).map_err(|e| format!("DataError:Invalid JWK: {e}"))?;
    let obj = val
        .as_object()
        .ok_or_else(|| "DataError:JWK must be an object".to_string())?;
    let mut clean = serde_json::Map::new();
    for field in ["kty", "crv", "x", "y", "d"] {
        if let Some(v) = obj.get(field) {
            clean.insert(field.to_string(), v.clone());
        }
    }
    let has_d = clean.contains_key("d");
    let clean_str = JsonValue::Object(clean).to_string();
    let jwk: JwkEcKey = clean_str
        .parse()
        .map_err(|e| format!("DataError:Invalid EC JWK: {e}"))?;
    Ok((jwk, has_d))
}

fn import_ecdsa_key(
    store: &CryptoKeyStore,
    format: &str,
    curve: &str,
    key_bytes: &[u8],
) -> Result<(JsonValue, Vec<u8>), String> {
    match curve {
        "P-256" => match format {
            "raw" => {
                let pk = p256::PublicKey::from_sec1_bytes(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-256 raw key: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP256Public(pk));
                Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
            }
            "spki" => {
                let pk = p256::PublicKey::from_public_key_der(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-256 SPKI: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP256Public(pk));
                Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
            }
            "pkcs8" => {
                let sk = p256::SecretKey::from_pkcs8_der(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-256 PKCS#8: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP256Private(sk));
                Ok((json!({ "keyId": id, "keyType": "private" }), Vec::new()))
            }
            "jwk" => {
                let (jwk, has_d) = sanitize_ec_jwk(key_bytes)?;
                if has_d {
                    let sk = p256::SecretKey::from_jwk(&jwk)
                        .map_err(|e| format!("DataError:Invalid P-256 JWK private key: {e}"))?;
                    let id = store.insert(StoredKeyMaterial::EcP256Private(sk));
                    Ok((json!({ "keyId": id, "keyType": "private" }), Vec::new()))
                } else {
                    let pk = p256::PublicKey::from_jwk(&jwk)
                        .map_err(|e| format!("DataError:Invalid P-256 JWK public key: {e}"))?;
                    let id = store.insert(StoredKeyMaterial::EcP256Public(pk));
                    Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
                }
            }
            _ => Err(format!("NotSupportedError:Unsupported format '{format}'")),
        },
        "P-384" => match format {
            "raw" => {
                let pk = p384::PublicKey::from_sec1_bytes(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-384 raw key: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP384Public(pk));
                Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
            }
            "spki" => {
                let pk = p384::PublicKey::from_public_key_der(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-384 SPKI: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP384Public(pk));
                Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
            }
            "pkcs8" => {
                let sk = p384::SecretKey::from_pkcs8_der(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-384 PKCS#8: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP384Private(sk));
                Ok((json!({ "keyId": id, "keyType": "private" }), Vec::new()))
            }
            "jwk" => {
                let (jwk, has_d) = sanitize_ec_jwk(key_bytes)?;
                if has_d {
                    let sk = p384::SecretKey::from_jwk(&jwk)
                        .map_err(|e| format!("DataError:Invalid P-384 JWK private key: {e}"))?;
                    let id = store.insert(StoredKeyMaterial::EcP384Private(sk));
                    Ok((json!({ "keyId": id, "keyType": "private" }), Vec::new()))
                } else {
                    let pk = p384::PublicKey::from_jwk(&jwk)
                        .map_err(|e| format!("DataError:Invalid P-384 JWK public key: {e}"))?;
                    let id = store.insert(StoredKeyMaterial::EcP384Public(pk));
                    Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
                }
            }
            _ => Err(format!("NotSupportedError:Unsupported format '{format}'")),
        },
        "P-521" => match format {
            "raw" => {
                let pk = p521::PublicKey::from_sec1_bytes(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-521 raw key: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP521Public(pk));
                Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
            }
            "spki" => {
                let pk = p521::PublicKey::from_public_key_der(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-521 SPKI: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP521Public(pk));
                Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
            }
            "pkcs8" => {
                let sk = p521::SecretKey::from_pkcs8_der(key_bytes)
                    .map_err(|e| format!("DataError:Invalid P-521 PKCS#8: {e}"))?;
                let id = store.insert(StoredKeyMaterial::EcP521Private(sk));
                Ok((json!({ "keyId": id, "keyType": "private" }), Vec::new()))
            }
            "jwk" => {
                let (jwk, has_d) = sanitize_ec_jwk(key_bytes)?;
                if has_d {
                    let sk = p521::SecretKey::from_jwk(&jwk)
                        .map_err(|e| format!("DataError:Invalid P-521 JWK private key: {e}"))?;
                    let id = store.insert(StoredKeyMaterial::EcP521Private(sk));
                    Ok((json!({ "keyId": id, "keyType": "private" }), Vec::new()))
                } else {
                    let pk = p521::PublicKey::from_jwk(&jwk)
                        .map_err(|e| format!("DataError:Invalid P-521 JWK public key: {e}"))?;
                    let id = store.insert(StoredKeyMaterial::EcP521Public(pk));
                    Ok((json!({ "keyId": id, "keyType": "public" }), Vec::new()))
                }
            }
            _ => Err(format!("NotSupportedError:Unsupported format '{format}'")),
        },
        _ => Err(format!("NotSupportedError:Unsupported EC curve '{curve}'")),
    }
}

fn import_rsa_key(
    store: &CryptoKeyStore,
    format: &str,
    key_bytes: &[u8],
) -> Result<(JsonValue, Vec<u8>), String> {
    match format {
        "spki" => {
            let pk = RsaPublicKey::from_public_key_der(key_bytes)
                .map_err(|e| format!("DataError:Invalid RSA SPKI: {e}"))?;
            let bits = pk.size() * 8;
            let id = store.insert(StoredKeyMaterial::RsaPublic(pk));
            Ok((json!({ "keyId": id, "keyType": "public", "modulusLength": bits }), Vec::new()))
        }
        "pkcs8" => {
            let sk = RsaPrivateKey::from_pkcs8_der(key_bytes)
                .map_err(|e| format!("DataError:Invalid RSA PKCS#8: {e}"))?;
            let bits = sk.size() * 8;
            let id = store.insert(StoredKeyMaterial::RsaPrivate(sk));
            Ok((json!({ "keyId": id, "keyType": "private", "modulusLength": bits }), Vec::new()))
        }
        "jwk" => {
            let jwk: JsonValue = serde_json::from_slice(key_bytes)
                .map_err(|e| format!("DataError:Invalid RSA JWK: {e}"))?;
            let get_big = |field: &str| -> Result<BigUint, String> {
                let s = jwk
                    .get(field)
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| format!("DataError:Missing RSA JWK '{field}'"))?;
                Ok(BigUint::from_bytes_be(&b64url_decode(s)?))
            };
            let n = get_big("n")?;
            let e = get_big("e")?;
            if jwk.get("d").is_some() {
                let d = get_big("d")?;
                let p = get_big("p")?;
                let q = get_big("q")?;
                let sk = RsaPrivateKey::from_components(n, e, d, vec![p, q])
                    .map_err(|e| format!("DataError:Invalid RSA JWK private key: {e}"))?;
                let bits = sk.size() * 8;
                let id = store.insert(StoredKeyMaterial::RsaPrivate(sk));
                Ok((json!({ "keyId": id, "keyType": "private", "modulusLength": bits }), Vec::new()))
            } else {
                let pk = RsaPublicKey::new(n, e)
                    .map_err(|e| format!("DataError:Invalid RSA JWK public key: {e}"))?;
                let bits = pk.size() * 8;
                let id = store.insert(StoredKeyMaterial::RsaPublic(pk));
                Ok((json!({ "keyId": id, "keyType": "public", "modulusLength": bits }), Vec::new()))
            }
        }
        _ => Err(format!("NotSupportedError:Unsupported RSA format '{format}'")),
    }
}

fn handle_export_key(
    store: &CryptoKeyStore,
    req: &JsonValue,
) -> Result<(JsonValue, Vec<u8>), String> {
    let format = req.get("format").and_then(|v| v.as_str()).unwrap_or("");
    let key_id = req.get("keyId").and_then(|v| v.as_u64()).unwrap_or(0);
    let alg = req.get("alg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let material = store.get(key_id)?;

    match material {
        StoredKeyMaterial::Raw(bytes) => match format {
            "raw" => Ok((json!({ "kind": "bytes" }), bytes)),
            "jwk" => {
                let k = URL_SAFE_NO_PAD.encode(&bytes);
                let jwk_alg = match (alg.as_str(), bytes.len() * 8) {
                    ("AES-GCM", 128) => Some("A128GCM"),
                    ("AES-GCM", 192) => Some("A192GCM"),
                    ("AES-GCM", 256) => Some("A256GCM"),
                    ("AES-CBC", 128) => Some("A128CBC"),
                    ("AES-CBC", 192) => Some("A192CBC"),
                    ("AES-CBC", 256) => Some("A256CBC"),
                    ("AES-CTR", 128) => Some("A128CTR"),
                    ("AES-CTR", 192) => Some("A192CTR"),
                    ("AES-CTR", 256) => Some("A256CTR"),
                    _ => None,
                };
                let mut obj = json!({ "kty": "oct", "k": k, "ext": true });
                if let Some(a) = jwk_alg {
                    obj["alg"] = JsonValue::String(a.to_string());
                }
                Ok((json!({ "kind": "jwk", "jwk": obj }), Vec::new()))
            }
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::Ed25519Public(raw) => match format {
            "raw" => Ok((json!({ "kind": "bytes" }), raw)),
            "spki" => {
                let mut spki = vec![0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
                spki.extend_from_slice(&raw);
                Ok((json!({ "kind": "bytes" }), spki))
            }
            "jwk" => Ok((
                json!({
                    "kind": "jwk",
                    "jwk": { "kty": "OKP", "crv": "Ed25519", "x": URL_SAFE_NO_PAD.encode(&raw), "ext": true }
                }),
                Vec::new(),
            )),
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::Ed25519Private(der) => match format {
            "pkcs8" => Ok((json!({ "kind": "bytes" }), der)),
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::EcP256Public(pk) => match format {
            "raw" => Ok((json!({ "kind": "bytes" }), pk.to_sec1_bytes().to_vec())),
            "spki" => Ok((
                json!({ "kind": "bytes" }),
                pk.to_public_key_der()
                    .map_err(|e| format!("OperationError:{e}"))?
                    .as_bytes()
                    .to_vec(),
            )),
            "jwk" => {
                let jwk: JsonValue = serde_json::from_str(&pk.to_jwk_string())
                    .map_err(|e| format!("OperationError:{e}"))?;
                Ok((json!({ "kind": "jwk", "jwk": jwk }), Vec::new()))
            }
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::EcP384Public(pk) => match format {
            "raw" => Ok((json!({ "kind": "bytes" }), pk.to_sec1_bytes().to_vec())),
            "spki" => Ok((
                json!({ "kind": "bytes" }),
                pk.to_public_key_der()
                    .map_err(|e| format!("OperationError:{e}"))?
                    .as_bytes()
                    .to_vec(),
            )),
            "jwk" => {
                let jwk: JsonValue = serde_json::from_str(&pk.to_jwk_string())
                    .map_err(|e| format!("OperationError:{e}"))?;
                Ok((json!({ "kind": "jwk", "jwk": jwk }), Vec::new()))
            }
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::EcP521Public(pk) => match format {
            "raw" => Ok((json!({ "kind": "bytes" }), pk.to_sec1_bytes().to_vec())),
            "spki" => Ok((
                json!({ "kind": "bytes" }),
                pk.to_public_key_der()
                    .map_err(|e| format!("OperationError:{e}"))?
                    .as_bytes()
                    .to_vec(),
            )),
            "jwk" => {
                let jwk: JsonValue = serde_json::from_str(&pk.to_jwk_string())
                    .map_err(|e| format!("OperationError:{e}"))?;
                Ok((json!({ "kind": "jwk", "jwk": jwk }), Vec::new()))
            }
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::EcP256Private(sk) => match format {
            "pkcs8" => Ok((
                json!({ "kind": "bytes" }),
                sk.to_pkcs8_der()
                    .map_err(|e| format!("OperationError:{e}"))?
                    .as_bytes()
                    .to_vec(),
            )),
            "jwk" => {
                let jwk: JsonValue = serde_json::from_str(sk.to_jwk_string().as_str())
                    .map_err(|e| format!("OperationError:{e}"))?;
                Ok((json!({ "kind": "jwk", "jwk": jwk }), Vec::new()))
            }
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::EcP384Private(sk) => match format {
            "pkcs8" => Ok((
                json!({ "kind": "bytes" }),
                sk.to_pkcs8_der()
                    .map_err(|e| format!("OperationError:{e}"))?
                    .as_bytes()
                    .to_vec(),
            )),
            "jwk" => {
                let jwk: JsonValue = serde_json::from_str(sk.to_jwk_string().as_str())
                    .map_err(|e| format!("OperationError:{e}"))?;
                Ok((json!({ "kind": "jwk", "jwk": jwk }), Vec::new()))
            }
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::EcP521Private(sk) => match format {
            "pkcs8" => Ok((
                json!({ "kind": "bytes" }),
                sk.to_pkcs8_der()
                    .map_err(|e| format!("OperationError:{e}"))?
                    .as_bytes()
                    .to_vec(),
            )),
            "jwk" => {
                let jwk: JsonValue = serde_json::from_str(sk.to_jwk_string().as_str())
                    .map_err(|e| format!("OperationError:{e}"))?;
                Ok((json!({ "kind": "jwk", "jwk": jwk }), Vec::new()))
            }
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::RsaPublic(pk) => match format {
            "spki" => Ok((
                json!({ "kind": "bytes" }),
                pk.to_public_key_der()
                    .map_err(|e| format!("OperationError:{e}"))?
                    .as_bytes()
                    .to_vec(),
            )),
            "jwk" => Ok((
                json!({
                    "kind": "jwk",
                    "jwk": {
                        "kty": "RSA",
                        "n": URL_SAFE_NO_PAD.encode(pk.n().to_bytes_be()),
                        "e": URL_SAFE_NO_PAD.encode(pk.e().to_bytes_be()),
                        "ext": true
                    }
                }),
                Vec::new(),
            )),
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
        StoredKeyMaterial::RsaPrivate(sk) => match format {
            "pkcs8" => Ok((
                json!({ "kind": "bytes" }),
                sk.to_pkcs8_der()
                    .map_err(|e| format!("OperationError:{e}"))?
                    .as_bytes()
                    .to_vec(),
            )),
            "jwk" => {
                let primes = sk.primes();
                Ok((
                    json!({
                        "kind": "jwk",
                        "jwk": {
                            "kty": "RSA",
                            "n": URL_SAFE_NO_PAD.encode(sk.n().to_bytes_be()),
                            "e": URL_SAFE_NO_PAD.encode(sk.e().to_bytes_be()),
                            "d": URL_SAFE_NO_PAD.encode(sk.d().to_bytes_be()),
                            "p": URL_SAFE_NO_PAD.encode(primes[0].to_bytes_be()),
                            "q": URL_SAFE_NO_PAD.encode(primes[1].to_bytes_be()),
                            "ext": true
                        }
                    }),
                    Vec::new(),
                ))
            }
            _ => Err(format!("NotSupportedError:Unsupported export format '{format}'")),
        },
    }
}

fn handle_generate_key(
    store: &CryptoKeyStore,
    req: &JsonValue,
) -> Result<(JsonValue, Vec<u8>), String> {
    let alg = req.get("alg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let rng = SystemRandom::new();

    match alg.as_str() {
        "AES-GCM" | "AES-CBC" | "AES-CTR" => {
            let bits = req.get("length").and_then(|v| v.as_u64()).unwrap_or(256) as usize;
            if !matches!(bits, 128 | 192 | 256) {
                return Err(format!("OperationError:Invalid AES key length {bits}"));
            }
            let mut key = vec![0u8; bits / 8];
            rng.fill(&mut key)
                .map_err(|_| "OperationError:CSPRNG failed".to_string())?;
            let id = store.insert(StoredKeyMaterial::Raw(key));
            Ok((json!({ "pair": false, "keyId": id }), Vec::new()))
        }
        "HMAC" => {
            let hash = req.get("hash").and_then(|v| v.as_str()).unwrap_or("SHA-256");
            let default_bits = match normalize_hash(hash).as_str() {
                "SHA-1" | "SHA-256" => 512,
                _ => 1024,
            };
            let bits = req.get("length").and_then(|v| v.as_u64()).unwrap_or(default_bits) as usize;
            if bits.div_ceil(8) > crate::native_resources::CONTEXT_BYTES {
                return Err(crate::native_resources::QUOTA.to_owned());
            }
            let mut key = vec![0u8; bits.div_ceil(8)];
            rng.fill(&mut key)
                .map_err(|_| "OperationError:CSPRNG failed".to_string())?;
            let id = store.insert(StoredKeyMaterial::Raw(key));
            Ok((json!({ "pair": false, "keyId": id }), Vec::new()))
        }
        "ED25519" => {
            let doc = ring::signature::Ed25519KeyPair::generate_pkcs8(&rng)
                .map_err(|_| "OperationError:Ed25519 keygen failed".to_string())?;
            let kp = ring::signature::Ed25519KeyPair::from_pkcs8(doc.as_ref())
                .map_err(|_| "OperationError:Ed25519 parse failed".to_string())?;
            let pub_bytes = kp.public_key().as_ref().to_vec();
            let priv_id = store.insert(StoredKeyMaterial::Ed25519Private(doc.as_ref().to_vec()));
            let pub_id = store.insert(StoredKeyMaterial::Ed25519Public(pub_bytes));
            Ok((json!({ "pair": true, "privateKeyId": priv_id, "publicKeyId": pub_id }), Vec::new()))
        }
        "ECDSA" => {
            let curve = req.get("namedCurve").and_then(|v| v.as_str()).unwrap_or("");
            match curve {
                "P-256" => {
                    let sk = p256::SecretKey::random(&mut OsRng);
                    let pk = sk.public_key();
                    let priv_id = store.insert(StoredKeyMaterial::EcP256Private(sk));
                    let pub_id = store.insert(StoredKeyMaterial::EcP256Public(pk));
                    Ok((json!({ "pair": true, "privateKeyId": priv_id, "publicKeyId": pub_id }), Vec::new()))
                }
                "P-384" => {
                    let sk = p384::SecretKey::random(&mut OsRng);
                    let pk = sk.public_key();
                    let priv_id = store.insert(StoredKeyMaterial::EcP384Private(sk));
                    let pub_id = store.insert(StoredKeyMaterial::EcP384Public(pk));
                    Ok((json!({ "pair": true, "privateKeyId": priv_id, "publicKeyId": pub_id }), Vec::new()))
                }
                "P-521" => {
                    let sk = p521::SecretKey::random(&mut OsRng);
                    let pk = sk.public_key();
                    let priv_id = store.insert(StoredKeyMaterial::EcP521Private(sk));
                    let pub_id = store.insert(StoredKeyMaterial::EcP521Public(pk));
                    Ok((json!({ "pair": true, "privateKeyId": priv_id, "publicKeyId": pub_id }), Vec::new()))
                }
                _ => Err(format!("NotSupportedError:Unsupported ECDSA curve '{curve}'")),
            }
        }
        "RSASSA-PKCS1-V1_5" | "RSA-PSS" => {
            let bits = req.get("modulusLength").and_then(|v| v.as_u64()).unwrap_or(2048) as usize;
            let sk = RsaPrivateKey::new(&mut OsRng, bits)
                .map_err(|e| format!("OperationError:RSA keygen failed: {e}"))?;
            let pk = RsaPublicKey::from(&sk);
            let priv_id = store.insert(StoredKeyMaterial::RsaPrivate(sk));
            let pub_id = store.insert(StoredKeyMaterial::RsaPublic(pk));
            Ok((json!({ "pair": true, "privateKeyId": priv_id, "publicKeyId": pub_id }), Vec::new()))
        }
        _ => Err(format!("NotSupportedError:Unsupported generateKey algorithm '{alg}'")),
    }
}

fn handle_sign(
    store: &CryptoKeyStore,
    req: &JsonValue,
    data: &[u8],
) -> Result<(JsonValue, Vec<u8>), String> {
    let alg = req.get("alg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let key_id = req.get("keyId").and_then(|v| v.as_u64()).unwrap_or(0);
    let hash = req.get("hash").and_then(|v| v.as_str()).unwrap_or("SHA-256");
    let material = store.get(key_id)?;

    match (alg.as_str(), material) {
        ("HMAC", StoredKeyMaterial::Raw(raw)) => {
            let key = ring::hmac::Key::new(ring_hmac_alg(hash)?, &raw);
            let tag = ring::hmac::sign(&key, data);
            Ok((json!({}), tag.as_ref().to_vec()))
        }
        ("ED25519", StoredKeyMaterial::Ed25519Private(der)) => {
            let kp = ring::signature::Ed25519KeyPair::from_pkcs8(&der)
                .map_err(|_| "OperationError:Invalid Ed25519 key".to_string())?;
            Ok((json!({}), kp.sign(data).as_ref().to_vec()))
        }
        ("ECDSA", StoredKeyMaterial::EcP256Private(sk)) => {
            let signing = p256::ecdsa::SigningKey::from(&sk);
            let sig: p256::ecdsa::Signature = signing.sign(data);
            Ok((json!({}), sig.to_bytes().to_vec()))
        }
        ("ECDSA", StoredKeyMaterial::EcP384Private(sk)) => {
            let signing = p384::ecdsa::SigningKey::from(&sk);
            let sig: p384::ecdsa::Signature = signing.sign(data);
            Ok((json!({}), sig.to_bytes().to_vec()))
        }
        ("ECDSA", StoredKeyMaterial::EcP521Private(sk)) => {
            let signing = p521::ecdsa::SigningKey::from_slice(&sk.to_bytes())
                .map_err(|e| format!("OperationError:Invalid P-521 key: {e}"))?;
            let sig: p521::ecdsa::Signature = signing.sign(data);
            Ok((json!({}), sig.to_bytes().to_vec()))
        }
        ("RSASSA-PKCS1-V1_5", StoredKeyMaterial::RsaPrivate(sk)) => {
            let sig_bytes = match normalize_hash(hash).as_str() {
                "SHA-1" => pkcs1v15::SigningKey::<Sha1>::new(sk).sign(data).to_vec(),
                "SHA-256" => pkcs1v15::SigningKey::<Sha256>::new(sk).sign(data).to_vec(),
                "SHA-384" => pkcs1v15::SigningKey::<Sha384>::new(sk).sign(data).to_vec(),
                "SHA-512" => pkcs1v15::SigningKey::<Sha512>::new(sk).sign(data).to_vec(),
                other => return Err(format!("NotSupportedError:Unsupported RSA hash '{other}'")),
            };
            Ok((json!({}), sig_bytes))
        }
        ("RSA-PSS", StoredKeyMaterial::RsaPrivate(sk)) => {
            let salt_len = req.get("saltLength").and_then(|v| v.as_u64()).unwrap_or(32) as usize;
            let sig_bytes = match normalize_hash(hash).as_str() {
                "SHA-1" => pss::SigningKey::<Sha1>::new_with_salt_len(sk, salt_len)
                    .sign_with_rng(&mut OsRng, data)
                    .to_vec(),
                "SHA-256" => pss::SigningKey::<Sha256>::new_with_salt_len(sk, salt_len)
                    .sign_with_rng(&mut OsRng, data)
                    .to_vec(),
                "SHA-384" => pss::SigningKey::<Sha384>::new_with_salt_len(sk, salt_len)
                    .sign_with_rng(&mut OsRng, data)
                    .to_vec(),
                "SHA-512" => pss::SigningKey::<Sha512>::new_with_salt_len(sk, salt_len)
                    .sign_with_rng(&mut OsRng, data)
                    .to_vec(),
                other => return Err(format!("NotSupportedError:Unsupported RSA-PSS hash '{other}'")),
            };
            Ok((json!({}), sig_bytes))
        }
        _ => Err(format!("InvalidAccessError:Key does not match sign algorithm '{alg}'")),
    }
}

fn handle_verify(
    store: &CryptoKeyStore,
    req: &JsonValue,
    sig_bytes: &[u8],
    data: &[u8],
) -> Result<(JsonValue, Vec<u8>), String> {
    let alg = req.get("alg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let key_id = req.get("keyId").and_then(|v| v.as_u64()).unwrap_or(0);
    let hash = req.get("hash").and_then(|v| v.as_str()).unwrap_or("SHA-256");
    let material = store.get(key_id)?;

    let valid = match (alg.as_str(), material) {
        ("HMAC", StoredKeyMaterial::Raw(raw)) => {
            let key = ring::hmac::Key::new(ring_hmac_alg(hash)?, &raw);
            ring::hmac::verify(&key, data, sig_bytes).is_ok()
        }
        ("ED25519", StoredKeyMaterial::Ed25519Public(pub_bytes)) => {
            let verifier =
                ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &pub_bytes);
            verifier.verify(data, sig_bytes).is_ok()
        }
        ("ECDSA", StoredKeyMaterial::EcP256Public(pk)) => {
            let vk = p256::ecdsa::VerifyingKey::from(&pk);
            p256::ecdsa::Signature::from_slice(sig_bytes)
                .map(|sig| vk.verify(data, &sig).is_ok())
                .unwrap_or(false)
        }
        ("ECDSA", StoredKeyMaterial::EcP384Public(pk)) => {
            let vk = p384::ecdsa::VerifyingKey::from(&pk);
            p384::ecdsa::Signature::from_slice(sig_bytes)
                .map(|sig| vk.verify(data, &sig).is_ok())
                .unwrap_or(false)
        }
        ("ECDSA", StoredKeyMaterial::EcP521Public(pk)) => {
            let Ok(vk) = p521::ecdsa::VerifyingKey::from_sec1_bytes(&pk.to_sec1_bytes()) else {
                return Ok((json!({ "valid": false }), Vec::new()));
            };
            p521::ecdsa::Signature::from_slice(sig_bytes)
                .map(|sig| vk.verify(data, &sig).is_ok())
                .unwrap_or(false)
        }
        ("RSASSA-PKCS1-V1_5", StoredKeyMaterial::RsaPublic(pk)) => {
            let Ok(sig) = pkcs1v15::Signature::try_from(sig_bytes) else {
                return Ok((json!({ "valid": false }), Vec::new()));
            };
            match normalize_hash(hash).as_str() {
                "SHA-1" => pkcs1v15::VerifyingKey::<Sha1>::new(pk).verify(data, &sig).is_ok(),
                "SHA-256" => pkcs1v15::VerifyingKey::<Sha256>::new(pk).verify(data, &sig).is_ok(),
                "SHA-384" => pkcs1v15::VerifyingKey::<Sha384>::new(pk).verify(data, &sig).is_ok(),
                "SHA-512" => pkcs1v15::VerifyingKey::<Sha512>::new(pk).verify(data, &sig).is_ok(),
                other => return Err(format!("NotSupportedError:Unsupported RSA hash '{other}'")),
            }
        }
        ("RSA-PSS", StoredKeyMaterial::RsaPublic(pk)) => {
            let Ok(sig) = pss::Signature::try_from(sig_bytes) else {
                return Ok((json!({ "valid": false }), Vec::new()));
            };
            let salt_len = req.get("saltLength").and_then(|v| v.as_u64()).unwrap_or(32) as usize;
            match normalize_hash(hash).as_str() {
                "SHA-1" => pss::VerifyingKey::<Sha1>::new_with_salt_len(pk, salt_len)
                    .verify(data, &sig)
                    .is_ok(),
                "SHA-256" => pss::VerifyingKey::<Sha256>::new_with_salt_len(pk, salt_len)
                    .verify(data, &sig)
                    .is_ok(),
                "SHA-384" => pss::VerifyingKey::<Sha384>::new_with_salt_len(pk, salt_len)
                    .verify(data, &sig)
                    .is_ok(),
                "SHA-512" => pss::VerifyingKey::<Sha512>::new_with_salt_len(pk, salt_len)
                    .verify(data, &sig)
                    .is_ok(),
                other => return Err(format!("NotSupportedError:Unsupported RSA-PSS hash '{other}'")),
            }
        }
        _ => return Err(format!("InvalidAccessError:Key does not match verify algorithm '{alg}'")),
    };
    Ok((json!({ "valid": valid }), Vec::new()))
}

fn handle_encrypt(
    store: &CryptoKeyStore,
    req: &JsonValue,
    plaintext: &[u8],
    aad: &[u8],
) -> Result<(JsonValue, Vec<u8>), String> {
    let alg = req.get("alg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let key_id = req.get("keyId").and_then(|v| v.as_u64()).unwrap_or(0);
    let iv_b64 = req.get("iv").and_then(|v| v.as_str()).unwrap_or("");
    let iv = b64url_decode(iv_b64)?;
    let StoredKeyMaterial::Raw(raw_key) = store.get(key_id)? else {
        return Err("InvalidAccessError:Expected symmetric key".to_string());
    };

    match alg.as_str() {
        "AES-GCM" => {
            if iv.len() != 12 {
                return Err("OperationError:AES-GCM requires 12-byte IV".to_string());
            }
            let nonce = Nonce::from_slice(&iv);
            let mut buf = plaintext.to_vec();
            match raw_key.len() {
                16 => {
                    let cipher = Aes128Gcm::new_from_slice(&raw_key)
                        .map_err(|_| "OperationError:Invalid AES-128 key".to_string())?;
                    cipher
                        .encrypt_in_place(nonce, aad, &mut buf)
                        .map_err(|_| "OperationError:AES-128-GCM encrypt failed".to_string())?;
                }
                24 => {
                    let cipher = Aes192Gcm::new_from_slice(&raw_key)
                        .map_err(|_| "OperationError:Invalid AES-192 key".to_string())?;
                    cipher
                        .encrypt_in_place(nonce, aad, &mut buf)
                        .map_err(|_| "OperationError:AES-192-GCM encrypt failed".to_string())?;
                }
                32 => {
                    let cipher = Aes256Gcm::new_from_slice(&raw_key)
                        .map_err(|_| "OperationError:Invalid AES-256 key".to_string())?;
                    cipher
                        .encrypt_in_place(nonce, aad, &mut buf)
                        .map_err(|_| "OperationError:AES-256-GCM encrypt failed".to_string())?;
                }
                _ => return Err("OperationError:Invalid AES key size".to_string()),
            }
            Ok((json!({}), buf))
        }
        "AES-CBC" => {
            if iv.len() != 16 {
                return Err("OperationError:AES-CBC requires 16-byte IV".to_string());
            }
            let out = match raw_key.len() {
                16 => Aes128CbcEnc::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CBC init failed".to_string())?
                    .encrypt_padded_vec_mut::<Pkcs7>(plaintext),
                24 => Aes192CbcEnc::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CBC init failed".to_string())?
                    .encrypt_padded_vec_mut::<Pkcs7>(plaintext),
                32 => Aes256CbcEnc::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CBC init failed".to_string())?
                    .encrypt_padded_vec_mut::<Pkcs7>(plaintext),
                _ => return Err("OperationError:Invalid AES key size".to_string()),
            };
            Ok((json!({}), out))
        }
        "AES-CTR" => {
            if iv.len() != 16 {
                return Err("OperationError:AES-CTR requires 16-byte counter".to_string());
            }
            let mut out = plaintext.to_vec();
            match raw_key.len() {
                16 => Aes128Ctr::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CTR init failed".to_string())?
                    .apply_keystream(&mut out),
                24 => Aes192Ctr::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CTR init failed".to_string())?
                    .apply_keystream(&mut out),
                32 => Aes256Ctr::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CTR init failed".to_string())?
                    .apply_keystream(&mut out),
                _ => return Err("OperationError:Invalid AES key size".to_string()),
            }
            Ok((json!({}), out))
        }
        _ => Err(format!("NotSupportedError:Unsupported encrypt algorithm '{alg}'")),
    }
}

fn handle_decrypt(
    store: &CryptoKeyStore,
    req: &JsonValue,
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<(JsonValue, Vec<u8>), String> {
    let alg = req.get("alg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let key_id = req.get("keyId").and_then(|v| v.as_u64()).unwrap_or(0);
    let iv_b64 = req.get("iv").and_then(|v| v.as_str()).unwrap_or("");
    let iv = b64url_decode(iv_b64)?;
    let StoredKeyMaterial::Raw(raw_key) = store.get(key_id)? else {
        return Err("InvalidAccessError:Expected symmetric key".to_string());
    };

    match alg.as_str() {
        "AES-GCM" => {
            if iv.len() != 12 {
                return Err("OperationError:AES-GCM requires 12-byte IV".to_string());
            }
            let nonce = Nonce::from_slice(&iv);
            let mut buf = ciphertext.to_vec();
            match raw_key.len() {
                16 => {
                    let cipher = Aes128Gcm::new_from_slice(&raw_key)
                        .map_err(|_| "OperationError:Invalid AES-128 key".to_string())?;
                    cipher
                        .decrypt_in_place(nonce, aad, &mut buf)
                        .map_err(|_| "OperationError:AES-128-GCM decrypt failed".to_string())?;
                }
                24 => {
                    let cipher = Aes192Gcm::new_from_slice(&raw_key)
                        .map_err(|_| "OperationError:Invalid AES-192 key".to_string())?;
                    cipher
                        .decrypt_in_place(nonce, aad, &mut buf)
                        .map_err(|_| "OperationError:AES-192-GCM decrypt failed".to_string())?;
                }
                32 => {
                    let cipher = Aes256Gcm::new_from_slice(&raw_key)
                        .map_err(|_| "OperationError:Invalid AES-256 key".to_string())?;
                    cipher
                        .decrypt_in_place(nonce, aad, &mut buf)
                        .map_err(|_| "OperationError:AES-256-GCM decrypt failed".to_string())?;
                }
                _ => return Err("OperationError:Invalid AES key size".to_string()),
            }
            Ok((json!({}), buf))
        }
        "AES-CBC" => {
            if iv.len() != 16 {
                return Err("OperationError:AES-CBC requires 16-byte IV".to_string());
            }
            let out = match raw_key.len() {
                16 => Aes128CbcDec::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CBC init failed".to_string())?
                    .decrypt_padded_vec_mut::<Pkcs7>(ciphertext)
                    .map_err(|_| "OperationError:AES-CBC decrypt failed".to_string())?,
                24 => Aes192CbcDec::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CBC init failed".to_string())?
                    .decrypt_padded_vec_mut::<Pkcs7>(ciphertext)
                    .map_err(|_| "OperationError:AES-CBC decrypt failed".to_string())?,
                32 => Aes256CbcDec::new_from_slices(&raw_key, &iv)
                    .map_err(|_| "OperationError:AES-CBC init failed".to_string())?
                    .decrypt_padded_vec_mut::<Pkcs7>(ciphertext)
                    .map_err(|_| "OperationError:AES-CBC decrypt failed".to_string())?,
                _ => return Err("OperationError:Invalid AES key size".to_string()),
            };
            Ok((json!({}), out))
        }
        "AES-CTR" => handle_encrypt(store, req, ciphertext, aad),
        _ => Err(format!("NotSupportedError:Unsupported decrypt algorithm '{alg}'")),
    }
}

struct HkdfOutputLen(usize);

impl ring::hkdf::KeyType for HkdfOutputLen {
    fn len(&self) -> usize {
        self.0
    }
}

fn handle_derive_bits(
    store: &CryptoKeyStore,
    req: &JsonValue,
    salt: &[u8],
    info: &[u8],
) -> Result<(JsonValue, Vec<u8>), String> {
    let alg = req.get("alg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let key_id = req.get("keyId").and_then(|v| v.as_u64()).unwrap_or(0);
    let hash = req.get("hash").and_then(|v| v.as_str()).unwrap_or("SHA-256");
    let bits = req.get("length").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    if !bits.is_multiple_of(8) {
        return Err("OperationError:deriveBits length must be a multiple of 8".to_string());
    }
    let byte_len = bits / 8;
    let StoredKeyMaterial::Raw(secret) = store.get(key_id)? else {
        return Err("InvalidAccessError:Expected base key".to_string());
    };

    match alg.as_str() {
        "PBKDF2" => {
            let iterations = req.get("iterations").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            let iter_nz = NonZeroU32::new(iterations)
                .ok_or_else(|| "OperationError:PBKDF2 iterations must be > 0".to_string())?;
            let mut out = vec![0u8; byte_len];
            ring::pbkdf2::derive(ring_pbkdf2_alg(hash)?, iter_nz, salt, &secret, &mut out);
            Ok((json!({}), out))
        }
        "HKDF" => {
            let salt_obj = ring::hkdf::Salt::new(ring_hkdf_alg(hash)?, salt);
            let prk = salt_obj.extract(&secret);
            let info_slices = [info];
            let okm = prk
                .expand(&info_slices, HkdfOutputLen(byte_len))
                .map_err(|_| "OperationError:HKDF expand failed".to_string())?;
            let mut out = vec![0u8; byte_len];
            okm.fill(&mut out)
                .map_err(|_| "OperationError:HKDF fill failed".to_string())?;
            Ok((json!({}), out))
        }
        _ => Err(format!("NotSupportedError:Unsupported deriveBits algorithm '{alg}'")),
    }
}
