use crate::error::{EngineError, EngineResult};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use rand::RngCore;
use std::sync::Mutex;

pub trait SecretEncryptor: Send + Sync {
    fn available(&self) -> bool;
    fn encrypt(&self, plain: &str) -> EngineResult<String>;
    fn decrypt(&self, sealed: &str) -> EngineResult<String>;
}

pub const KEYCHAIN_SERVICE_LABEL: &str = "Quire — Local Encryption Key (API Keys & YouTube)";
const KEYCHAIN_ACCOUNT_NAME: &str = "quire-local-secrets";
#[cfg(target_os = "macos")]
const LEGACY_KEYCHAIN_SERVICE: &str = "app.quire.desktop";
#[cfg(target_os = "macos")]
const LEGACY_KEYCHAIN_ACCOUNT: &str = "settings-master-key";

pub struct KeychainAesEncryptor {
    service: String,
    account: String,
    cached_key: Mutex<Option<[u8; 32]>>,
    cached_legacy_key: Mutex<Option<[u8; 32]>>,
}

impl Default for KeychainAesEncryptor {
    fn default() -> Self {
        Self::new(KEYCHAIN_SERVICE_LABEL, KEYCHAIN_ACCOUNT_NAME)
    }
}

#[cfg(target_os = "macos")]
fn explain_keychain_error(err: &impl std::fmt::Display) -> EngineError {
    let raw = err.to_string();
    let lower = raw.to_ascii_lowercase();
    if lower.contains("cancel")
        || lower.contains("-128")
        || lower.contains("auth")
        || lower.contains("-25293")
        || lower.contains("interaction")
    {
        return EngineError::unavailable(format!(
            "macOS Keychain access was denied. Quire uses \"{KEYCHAIN_SERVICE_LABEL}\" in your Keychain solely to encrypt API keys and YouTube cookies on this Mac — try again and click Allow or Always Allow."
        ));
    }
    EngineError::unavailable(format!("macOS Keychain unavailable ({raw})."))
}

impl KeychainAesEncryptor {
    pub fn new(service: impl Into<String>, account: impl Into<String>) -> Self {
        Self {
            service: service.into(),
            account: account.into(),
            cached_key: Mutex::new(None),
            cached_legacy_key: Mutex::new(None),
        }
    }

    #[cfg(target_os = "macos")]
    fn get_or_create_key(&self) -> EngineResult<[u8; 32]> {
        if let Ok(guard) = self.cached_key.lock() {
            if let Some(k) = *guard {
                return Ok(k);
            }
        }
        use security_framework::passwords::{
            get_generic_password, set_generic_password_options, PasswordOptions,
        };
        match get_generic_password(&self.service, &self.account) {
            Ok(existing) => {
                if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(&existing) {
                    if decoded.len() == 32 {
                        let mut key = [0u8; 32];
                        key.copy_from_slice(&decoded);
                        if let Ok(mut guard) = self.cached_key.lock() {
                            *guard = Some(key);
                        }
                        return Ok(key);
                    }
                }
            }
            Err(e) => {
                let msg = e.to_string();
                if msg.contains("-128")
                    || msg.to_ascii_lowercase().contains("cancel")
                    || msg.contains("-25293")
                {
                    return Err(explain_keychain_error(&e));
                }
            }
        }
        let mut key = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key);
        let encoded = base64::engine::general_purpose::STANDARD.encode(key);
        let mut opts = PasswordOptions::new_generic_password(&self.service, &self.account);
        opts.set_description("Quire Local Encryption Key");
        opts.set_comment(
            "Encrypts your API keys and YouTube session cookies locally inside Quire on this Mac.",
        );
        set_generic_password_options(encoded.as_bytes(), opts)
            .map_err(|e| explain_keychain_error(&e))?;
        if let Ok(mut guard) = self.cached_key.lock() {
            *guard = Some(key);
        }
        Ok(key)
    }

    #[cfg(target_os = "macos")]
    fn get_legacy_v1_key(&self) -> EngineResult<[u8; 32]> {
        if let Ok(guard) = self.cached_legacy_key.lock() {
            if let Some(k) = *guard {
                return Ok(k);
            }
        }
        use security_framework::passwords::get_generic_password;
        let existing = get_generic_password(LEGACY_KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_ACCOUNT)
            .map_err(|e| explain_keychain_error(&e))?;
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&existing)
            .map_err(|_| EngineError::msg("Corrupted legacy Keychain master key"))?;
        if decoded.len() != 32 {
            return Err(EngineError::msg(
                "Invalid legacy Keychain master key length",
            ));
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&decoded);
        if let Ok(mut guard) = self.cached_legacy_key.lock() {
            *guard = Some(key);
        }
        Ok(key)
    }

    #[cfg(not(target_os = "macos"))]
    fn get_or_create_key(&self) -> EngineResult<[u8; 32]> {
        Err(EngineError::unavailable(
            "Keychain encryption is only configured on macOS.",
        ))
    }

    #[cfg(not(target_os = "macos"))]
    fn get_legacy_v1_key(&self) -> EngineResult<[u8; 32]> {
        Err(EngineError::unavailable(
            "Keychain encryption is only configured on macOS.",
        ))
    }
}

impl SecretEncryptor for KeychainAesEncryptor {
    fn available(&self) -> bool {
        cfg!(target_os = "macos")
    }

    fn encrypt(&self, plain: &str) -> EngineResult<String> {
        let key = self.get_or_create_key()?;
        let cipher =
            Aes256Gcm::new_from_slice(&key).map_err(|e| EngineError::msg(e.to_string()))?;
        let mut nonce_bytes = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut nonce_bytes);
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce_bytes), plain.as_bytes())
            .map_err(|e| EngineError::msg(format!("AES-GCM encrypt failed: {e}")))?;
        let mut combined = Vec::with_capacity(12 + ciphertext.len());
        combined.extend_from_slice(&nonce_bytes);
        combined.extend_from_slice(&ciphertext);
        Ok(format!(
            "v2:{}",
            base64::engine::general_purpose::STANDARD.encode(combined)
        ))
    }

    fn decrypt(&self, sealed: &str) -> EngineResult<String> {
        let (is_v2, b64) = if let Some(rest) = sealed.strip_prefix("v2:") {
            (true, rest)
        } else if let Some(rest) = sealed.strip_prefix("v1:") {
            (false, rest)
        } else {
            return Err(EngineError::msg(
                "Unsupported legacy secret format. Sign in again.",
            ));
        };
        let combined = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|_| EngineError::msg("Corrupted base64 ciphertext"))?;
        if combined.len() <= 12 {
            return Err(EngineError::msg("Ciphertext too short"));
        }
        let key = if is_v2 {
            self.get_or_create_key()?
        } else {
            self.get_legacy_v1_key()?
        };
        let cipher =
            Aes256Gcm::new_from_slice(&key).map_err(|e| EngineError::msg(e.to_string()))?;
        let plain_bytes = cipher
            .decrypt(Nonce::from_slice(&combined[..12]), &combined[12..])
            .map_err(|_| EngineError::msg("Authentication tag mismatch"))?;
        String::from_utf8(plain_bytes).map_err(|e| EngineError::msg(e.to_string()))
    }
}
