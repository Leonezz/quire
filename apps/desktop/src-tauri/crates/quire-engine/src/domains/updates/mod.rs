pub mod model;
pub mod release_feed;
mod service;

pub use model::UpdateState;
pub use release_feed::{
    compare_semver, format_semver, html_to_plain_text, installer_asset, parse_release_feed,
    parse_semver, pick_latest_release, GithubRelease, PreId, SemVer,
};
pub use service::{
    UpdateService, UpdateServiceConfig, UPDATE_INSTALL_UNAVAILABLE, UPDATE_NOT_AVAILABLE,
};
