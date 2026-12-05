pub mod model;
pub mod release_feed;
mod service;

pub use model::UpdateState;
pub use release_feed::{
    compare_semver, format_semver, html_to_plain_text, installer_asset, parse_mac_manifest_entry,
    parse_release_feed, parse_semver, pick_latest_release, zip_asset, GithubRelease,
    MacManifestEntry, PreId, SemVer,
};
pub use service::{
    app_bundle_from_exe, detect_install_target, is_replaceable_app_bundle, spawn_install_helper,
    UpdateService, UpdateServiceConfig, UPDATE_INSTALL_UNAVAILABLE, UPDATE_NOT_AVAILABLE,
};
