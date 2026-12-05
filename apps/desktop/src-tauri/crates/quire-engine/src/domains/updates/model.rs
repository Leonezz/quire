use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "phase", rename_all = "kebab-case")]
pub enum UpdateState {
    Idle {
        current: String,
        #[serde(rename = "checkedAt", skip_serializing_if = "Option::is_none")]
        checked_at: Option<String>,
    },
    Checking {
        current: String,
    },
    UpToDate {
        current: String,
        #[serde(rename = "checkedAt")]
        checked_at: String,
    },
    Available {
        current: String,
        latest: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        notes: Option<String>,
        url: String,
        #[serde(rename = "canInstall")]
        can_install: bool,
        #[serde(rename = "downloadUrl", skip_serializing_if = "Option::is_none")]
        download_url: Option<String>,
        #[serde(rename = "checkedAt")]
        checked_at: String,
    },
    Downloading {
        current: String,
        latest: String,
        percent: u32,
    },
    Ready {
        current: String,
        latest: String,
    },
    Saved {
        current: String,
        latest: String,
        path: String,
    },
    Error {
        current: String,
        message: String,
        #[serde(rename = "checkedAt")]
        checked_at: String,
    },
}
