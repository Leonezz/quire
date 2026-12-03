mod auth;
mod identity;
mod ingest;
mod stage;
mod ytdlp;

pub use auth::{
    active_youtube_cookies_json, cookie_header_for_youtube, disconnect_youtube_session,
    fetch_youtube_page_with_cookies, format_netscape_cookies_txt, has_completed_youtube_login,
    has_youtube_auth_cookies, is_youtube_cookie_domain, is_youtube_or_google_cookie_domain,
    sign_in_youtube_window, StoredYoutubeCookie,
};
pub use identity::{
    canonical_youtube_watch_url, classify_youtube_url, format_clock, is_youtube_short_item,
    looks_like_youtube_url, parse_youtube_video_id, valid_youtube_video_id,
    youtube_channel_feed_url, youtube_playlist_feed_url, YoutubeTarget,
};
pub use ingest::{
    detect_youtube_target, detect_youtube_target_with_cookies, extract_channel_id_from_html,
    extract_chapters_from_description, extract_json_after, fetch_youtube_watch_metadata,
    fetch_youtube_watch_metadata_with_cookies, parse_storyboard_spec,
    parse_youtube_atom_entry_for_video, parse_youtube_watch_html, plan_storyboard_crops,
    StoryboardCropRegion, StoryboardLevel, StoryboardSheetBatch, YoutubeCaptionTrack,
    YoutubeWatchMetadata,
};
pub use stage::{
    build_stage_watch_url, is_allowed_stage_navigation, parse_stage_title_telemetry,
    YoutubeStageBounds, YoutubeStageManager, YoutubeStageSyncInput, YoutubeStageTelemetry,
    YOUTUBE_STAGE_LABEL, YOUTUBE_STAGE_TITLE_PREFIX,
};
pub use ytdlp::{download_ytdlp_media, fetch_ytdlp_subtitles};
