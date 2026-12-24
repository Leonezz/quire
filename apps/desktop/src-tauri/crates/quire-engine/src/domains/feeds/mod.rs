pub mod apple_podcasts;
pub mod arxiv;
pub mod detect;
pub mod event_store;
pub mod inbox;
pub mod item_store;
pub mod model;
pub mod rfc;
pub mod ruanyf_weekly;
pub mod scholarly;
pub mod source_store;
pub mod sync;

pub use apple_podcasts::{
    is_audio_stream_url, parse_apple_podcast_url, resolve_apple_podcast_episode,
    ApplePodcastEpisode, ApplePodcastRef,
};
pub use arxiv::{
    arxiv_category_from_input, arxiv_entry_meta_of, arxiv_id_of, arxiv_id_of_url,
    arxiv_paper_id_from_input, arxiv_query_url, arxiv_rendering_version, arxiv_version_of,
    is_arxiv_category, normalize_arxiv_category, parse_arxiv_paper_url, ArxivPaperTarget,
    ArxivUrlKind,
};
pub use detect::{alternate_feed_of, detect_source, detect_source_with_cookies, subscription_of};
pub use event_store::EventStore;
pub use inbox::{keep_item, read_item};
pub use item_store::{item_id_for, ItemStore};
pub use rfc::{parse_rfc_url, RfcTarget, RfcUrlKind, FIRST_MODERN_RFC_PDF};
pub use scholarly::{parse_scholarly_url, ScholarlyTarget};
pub use source_store::{SourceHealthUpdate, SourceStore};
pub use sync::{add_source, is_due, sync_due, sync_source, SyncCoordinator};
