use rand::RngCore;
use sha2::{Digest, Sha256};

pub const IMAGE_SCHEME: &str = "quire-image";
pub const ARTIFACT_SCHEME: &str = "quire-artifact";
pub const MEDIA_SCHEME: &str = "quire-media";

pub fn valid_hex_16(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn valid_image_key(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn random_hex_16() -> String {
    let mut bytes = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn id_for(locator: &str) -> String {
    sha256_hex(locator.as_bytes())[..16].to_string()
}
