mod fetch;
mod github;
mod proxy;
mod ssrf;
mod url_identity;

pub use fetch::{
    build_http_client, fetch_page, FetchError, FetchedPage, FEED_ACCEPT, MAX_BYTES, PAGE_ACCEPT,
};
pub use github::github_raw_markdown_url;
pub use proxy::{apply_system_proxy, parse_scutil_proxy_output};
pub use ssrf::{
    assert_public_http_url, is_loopback_host, is_private_host, is_private_ip, validate_asr_base_url,
};
pub use url_identity::{
    canonical_link_of, canonical_url_of, material_id_of, on_site, stored_ids_of,
};
