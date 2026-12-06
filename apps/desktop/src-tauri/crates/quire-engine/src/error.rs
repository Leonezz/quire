use serde::Serialize;

/// Unified structured error type across `quire-engine`.
///
/// Preserves machine-readable error codes (`code()`) for protocol/IPC contracts while
/// carrying idiomatic Rust error sources (`diesel`, `std::io`, `serde_json`).
#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    /// Machine-readable error code where the code itself is the wire message (e.g. `"ITEM_NOT_FOUND"`).
    #[error("{code}")]
    Code { code: &'static str },

    /// Error carrying both a machine-readable code (e.g. `"HTTP_404"`, `"PDF_INVALID"`) and a human message.
    #[error("{message}")]
    Coded { code: String, message: String },

    /// Domain or input validation failure with a user-facing explanation.
    #[error("{0}")]
    Validation(String),

    /// Requested entity does not exist.
    #[error("{0}")]
    NotFound(String),

    /// Operation conflicts with current state (e.g. duplicate subscription, concurrent job).
    #[error("{0}")]
    Conflict(String),

    /// External dependency, keychain, binary, or network resource is unavailable.
    #[error("{0}")]
    Unavailable(String),

    /// SQLite persistence failure via Diesel ORM.
    #[error("{0}")]
    Database(#[from] diesel::result::Error),

    /// Local filesystem I/O failure.
    #[error("{0}")]
    Io(#[from] std::io::Error),

    /// JSON serialization/deserialization failure.
    #[error("{0}")]
    Json(#[from] serde_json::Error),

    /// Poisoned synchronization primitive.
    #[error("{0} lock poisoned")]
    LockPoisoned(&'static str),

    /// General operational failure.
    #[error("{0}")]
    Message(String),
}

pub type EngineResult<T> = Result<T, EngineError>;

impl EngineError {
    pub fn code(code: &'static str) -> Self {
        Self::Code { code }
    }

    pub fn coded(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Coded {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::Validation(message.into())
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound(message.into())
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::Conflict(message.into())
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::Unavailable(message.into())
    }

    pub fn msg(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }

    /// Returns the explicit error code if present, or `default_code` otherwise.
    pub fn code_or<'a>(&'a self, default_code: &'a str) -> &'a str {
        match self {
            Self::Code { code } => code,
            Self::Coded { code, .. } => code.as_str(),
            _ => default_code,
        }
    }

    /// Decomposes into `(code, message)` for untagged IPC result envelopes (`OpenUrlResult`, etc.).
    pub fn into_coded_pair(self, default_code: &str) -> (String, String) {
        match self {
            Self::Code { code } => (code.to_string(), code.to_string()),
            Self::Coded { code, message } => (code, message),
            other => (default_code.to_string(), other.to_string()),
        }
    }
}

impl From<String> for EngineError {
    fn from(value: String) -> Self {
        Self::Message(value)
    }
}

impl From<&str> for EngineError {
    fn from(value: &str) -> Self {
        Self::Message(value.to_string())
    }
}

impl From<EngineError> for String {
    fn from(err: EngineError) -> Self {
        err.to_string()
    }
}

/// Serializes `EngineError` directly as its display string so `Result<T, EngineError>` works
/// natively as a Tauri `#[tauri::command]` return type without manual `.map_err(|e| e.to_string())`.
impl Serialize for EngineError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}
