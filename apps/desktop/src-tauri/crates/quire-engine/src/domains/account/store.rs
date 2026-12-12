//! Local persistence for the Quire account: profile metadata, forward-only mail cursor,
//! and the refresh token sealed with the Keychain-held key in `<data>/account.json`.

use super::model::{AccountError, UserProfile};
use crate::domains::settings::SecretEncryptor;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// Only sequence numbers are kept here. Pending messages are re-fetched from the mailbox.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct MailProgress {
    pub scanned: u64,
    pub pending: VecDeque<u64>,
}

impl MailProgress {
    pub fn confirmed(&self) -> u64 {
        self.pending
            .iter()
            .min()
            .map_or(self.scanned, |seq| seq.saturating_sub(1))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountFile {
    #[serde(default)]
    pub user: Option<UserProfile>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub refresh_sealed: Option<String>,
    #[serde(default)]
    pub mail_cursor: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mail_retries: Option<MailProgress>,
}

pub struct AccountStore {
    path: PathBuf,
    encryptor: Arc<dyn SecretEncryptor>,
    file: Mutex<AccountFile>,
}

impl AccountStore {
    pub fn open(path: PathBuf, encryptor: Arc<dyn SecretEncryptor>) -> Self {
        let file = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<AccountFile>(&s).ok())
            .unwrap_or_default();
        Self {
            path,
            encryptor,
            file: Mutex::new(file),
        }
    }

    pub(crate) fn snapshot(&self) -> AccountFile {
        self.file.lock().map(|f| f.clone()).unwrap_or_default()
    }

    pub fn is_signed_in(&self) -> bool {
        self.file
            .lock()
            .map(|f| f.user.is_some() && f.refresh_sealed.is_some())
            .unwrap_or(false)
    }

    pub fn mail_cursor(&self) -> u64 {
        self.file.lock().map(|f| f.mail_cursor).unwrap_or(0)
    }

    pub(crate) fn save_mail_progress(
        &self,
        owner: &str,
        progress: &MailProgress,
    ) -> Result<(), String> {
        self.try_update(|f| {
            if f.user.as_ref().map(|u| u.id.as_str()) != Some(owner) || f.refresh_sealed.is_none() {
                return Err("Account changed during sync. Check mail again.".into());
            }
            let confirmed = progress.confirmed();
            if confirmed < f.mail_cursor
                || f.mail_retries
                    .as_ref()
                    .is_some_and(|p| p.scanned > progress.scanned)
            {
                return Err("Mail sync is out of date. Check mail again.".into());
            }
            f.mail_cursor = confirmed;
            f.mail_retries = (!progress.pending.is_empty()).then(|| progress.clone());
            Ok(())
        })
    }

    pub fn save_session(
        &self,
        user: UserProfile,
        device_id: Option<String>,
        refresh_token: &str,
    ) -> Result<(), AccountError> {
        let sealed = self.encryptor.encrypt(refresh_token).map_err(|e| {
            AccountError::new(
                "KEYCHAIN_UNAVAILABLE",
                format!("Could not store the sign-in securely: {e}"),
            )
        })?;
        self.update(|f| {
            if f.user.as_ref().map(|u| &u.id) != Some(&user.id) {
                f.mail_cursor = 0;
                f.mail_retries = None;
            }
            f.user = Some(user);
            f.device_id = device_id;
            f.refresh_sealed = Some(sealed);
        })
        .map_err(|e| AccountError::new("SIGN_IN_FAILED", e))
    }

    pub fn update_profile(&self, user: UserProfile) {
        let _ = self.update(|f| f.user = Some(user));
    }

    pub fn decrypt_refresh_token(&self) -> Result<String, AccountError> {
        let sealed = self
            .file
            .lock()
            .ok()
            .and_then(|f| f.refresh_sealed.clone())
            .ok_or_else(|| AccountError::new("NOT_SIGNED_IN", "Sign in to Quire first."))?;
        self.encryptor
            .decrypt(&sealed)
            .map_err(|e| AccountError::new("KEYCHAIN_UNAVAILABLE", e.to_string()))
    }

    pub fn save_refresh_token(&self, refresh_token: &str) -> Result<(), AccountError> {
        let sealed = self
            .encryptor
            .encrypt(refresh_token)
            .map_err(|e| AccountError::new("KEYCHAIN_UNAVAILABLE", e.to_string()))?;
        self.update(|f| f.refresh_sealed = Some(sealed))
            .map_err(|e| AccountError::new("SERVER_ERROR", e))
    }

    pub fn clear(&self) {
        let _ = self.update(|f| *f = AccountFile::default());
    }

    fn update(&self, change: impl FnOnce(&mut AccountFile)) -> Result<(), String> {
        self.try_update(|f| {
            change(f);
            Ok(())
        })
    }

    fn try_update(
        &self,
        change: impl FnOnce(&mut AccountFile) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut guard = self
            .file
            .lock()
            .map_err(|_| "Account lock poisoned".to_string())?;
        let mut next = guard.clone();
        change(&mut next)?;
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let temp = self.path.with_extension("json.tmp");
        fs::write(
            &temp,
            serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&temp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&temp, &self.path).map_err(|e| e.to_string())?;
        *guard = next;
        Ok(())
    }
}
