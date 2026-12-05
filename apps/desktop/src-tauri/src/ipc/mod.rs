pub mod account;
pub mod agent;
pub mod feeds;
pub mod mail;
pub mod materials;
pub mod media;
pub mod system;

use quire_engine::materials::image_urls_of_record;
use quire_engine::materials::model::OpenUrlResult;
use quire_engine::media::ImageCache;
use quire_engine::{EngineError, EngineResult};

pub(crate) fn bounded_str(val: &str, max: usize, code: &'static str) -> EngineResult<String> {
    if val.is_empty() || val.chars().count() > max {
        Err(EngineError::code(code))
    } else {
        Ok(val.to_string())
    }
}

pub(crate) fn spawn_prefetch(images: &ImageCache, result: &OpenUrlResult) {
    if let OpenUrlResult::Ok { material, .. } = result {
        let urls = image_urls_of_record(material);
        if !urls.is_empty() {
            let cache = images.clone();
            tauri::async_runtime::spawn(async move {
                let _ = cache.prefetch(urls, 3).await;
            });
        }
    }
}
