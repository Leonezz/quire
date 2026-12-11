use super::arxiv::arxiv_query_url;
use super::ruanyf_weekly::{weekly_items, WEEKLY_LOCATOR, WEEKLY_README_URL};
use super::detect::{detect_source, subscription_of};
use super::item_store::ItemStore;
use super::model::{AddSourceResult, SourceRecord, SyncSourceResult};
use super::source_store::{SourceHealthUpdate, SourceStore};
use crate::domains::mail::EMAIL_KIND;
use crate::domains::settings::SettingsStore;
use crate::domains::youtube::is_youtube_short_item;
use crate::infra::net::{assert_public_http_url, fetch_page, FEED_ACCEPT};
use crate::infra::time::now_iso;
use crate::normalizer::Normalizer;
use crate::ports::{BoxFuture, EventPublisher};
use chrono::{DateTime, Utc};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, Notify};

pub async fn sync_source(
    source: &SourceRecord,
    http: &reqwest::Client,
    normalizer: &dyn Normalizer,
    sources: &SourceStore,
    items: &ItemStore,
) -> SyncSourceResult {
    if source.kind == EMAIL_KIND {
        // Newsletter sources are fed by mail pulls, never fetched.
        return SyncSourceResult::Ok {
            ok: true,
            source: source.clone(),
            added: 0,
        };
    }
    let outcome: Result<(String, Option<String>, Vec<_>), (String, String)> = async {
        if source.kind == "arxiv" {
            let query_url = arxiv_query_url(&source.locator);
            let url = assert_public_http_url(&query_url).map_err(|e| (e.code, e.message))?;
            let page = fetch_page(http, &url, FEED_ACCEPT)
                .await
                .map_err(|e| (e.code, e.message))?;
            let parsed = normalizer
                .parse_feed(&page.bytes, &page.media_type, &query_url, true)
                .await
                .map_err(|e| ("SYNC_FAILED".into(), e.to_string()))?;
            Ok((source.title.clone(), None, parsed.items))
        } else if source.locator.trim_end_matches('/') == WEEKLY_LOCATOR {
            let url = assert_public_http_url(WEEKLY_README_URL).map_err(|e| (e.code, e.message))?;
            let page = fetch_page(http, &url, FEED_ACCEPT)
                .await
                .map_err(|e| (e.code, e.message))?;
            let readme = String::from_utf8_lossy(&page.bytes);
            let items = weekly_items(&readme, 30);
            Ok((
                source.title.clone(),
                Some(WEEKLY_LOCATOR.into()),
                items,
            ))
        } else {
            let url = assert_public_http_url(&source.locator).map_err(|e| (e.code, e.message))?;
            let page = fetch_page(http, &url, FEED_ACCEPT)
                .await
                .map_err(|e| (e.code, e.message))?;
            let mut parsed = normalizer
                .parse_feed(&page.bytes, &page.media_type, &source.locator, false)
                .await
                .map_err(|e| ("SYNC_FAILED".into(), e.to_string()))?;
            if source.kind == "youtube"
                && source.config.as_ref().and_then(|c| c.ignore_shorts) != Some(false)
            {
                parsed.items.retain(|it| {
                    !is_youtube_short_item(&it.link, &it.title, it.signals.duration_sec)
                });
            }
            Ok((parsed.title, parsed.site_url, parsed.items))
        }
    }
    .await;

    let at = now_iso();
    match outcome {
        Ok((title, site_url, parsed_items)) => {
            match items
                .upsert(&source.id, &title, &source.kind, &parsed_items)
                .and_then(|added| {
                    let updated = sources.update_health(
                        &source.id,
                        SourceHealthUpdate {
                            last_sync_at: &at,
                            last_success_at: Some(&at),
                            last_error: None,
                            failure_count: 0,
                            title: Some(&title),
                            site_url: site_url.as_deref(),
                        },
                    )?;
                    Ok((updated, added))
                }) {
                Ok((updated, added)) => SyncSourceResult::Ok {
                    ok: true,
                    source: updated,
                    added,
                },
                Err(err) => {
                    let msg = err.to_string();
                    let updated = sources
                        .update_health(
                            &source.id,
                            SourceHealthUpdate {
                                last_sync_at: &at,
                                last_success_at: None,
                                last_error: Some(&msg),
                                failure_count: source.failure_count + 1,
                                title: None,
                                site_url: None,
                            },
                        )
                        .unwrap_or_else(|_| source.clone());
                    SyncSourceResult::Err {
                        ok: false,
                        code: "SYNC_FAILED".into(),
                        message: msg,
                        source: updated,
                    }
                }
            }
        }
        Err((code, message)) => {
            let updated = sources
                .update_health(
                    &source.id,
                    SourceHealthUpdate {
                        last_sync_at: &at,
                        last_success_at: None,
                        last_error: Some(&message),
                        failure_count: source.failure_count + 1,
                        title: None,
                        site_url: None,
                    },
                )
                .unwrap_or_else(|_| source.clone());
            SyncSourceResult::Err {
                ok: false,
                code,
                message,
                source: updated,
            }
        }
    }
}

pub fn is_due(source: &SourceRecord, now: DateTime<Utc>, interval_minutes: u32) -> bool {
    if source.paused_at.is_some() || source.kind == EMAIL_KIND {
        return false;
    }
    let Some(last) = &source.last_sync_at else {
        return true;
    };
    let Ok(parsed) = DateTime::parse_from_rfc3339(last) else {
        return true;
    };
    let elapsed_ms = (now - parsed.with_timezone(&Utc)).num_milliseconds();
    elapsed_ms >= (interval_minutes as i64) * 60_000
}

pub async fn sync_due(
    http: &reqwest::Client,
    normalizer: Arc<dyn Normalizer>,
    sources: &SourceStore,
    items: &ItemStore,
    interval_minutes: u32,
    events: &dyn EventPublisher,
) -> (usize, u32, Vec<(String, String)>) {
    let now = Utc::now();
    let due: Vec<SourceRecord> = sources
        .list()
        .unwrap_or_default()
        .into_iter()
        .filter(|s| is_due(s, now, interval_minutes))
        .collect();
    if due.is_empty() {
        return (0, 0, Vec::new());
    }
    let queue = Arc::new(std::sync::Mutex::new(due.into_iter()));
    let workers = 2;
    let mut handles = Vec::with_capacity(workers);
    for _ in 0..workers {
        let http_c = http.clone();
        let norm_c = normalizer.clone();
        let sources_c = sources.clone();
        let items_c = items.clone();
        let q = queue.clone();
        handles.push(tokio::spawn(async move {
            let mut synced = 0usize;
            let mut added = 0u32;
            let mut failures = Vec::new();
            loop {
                let next = q.lock().ok().and_then(|mut it| it.next());
                let Some(src) = next else { break };
                let res = sync_source(&src, &http_c, norm_c.as_ref(), &sources_c, &items_c).await;
                synced += 1;
                match res {
                    SyncSourceResult::Ok { added: a, .. } => added += a,
                    SyncSourceResult::Err {
                        source: s, message, ..
                    } => {
                        failures.push((s.locator, message));
                    }
                }
            }
            (synced, added, failures)
        }));
    }

    let mut total_synced = 0;
    let mut total_added = 0;
    let mut all_failures = Vec::new();
    for h in handles {
        if let Ok((s, a, f)) = h.await {
            total_synced += s;
            total_added += a;
            all_failures.extend(f);
        }
    }
    if total_synced > 0 {
        events.sources_changed();
    }
    (total_synced, total_added, all_failures)
}

pub async fn add_source(
    input: &str,
    http: &reqwest::Client,
    normalizer: &dyn Normalizer,
    sources: &SourceStore,
    items: &ItemStore,
    events: &dyn EventPublisher,
) -> AddSourceResult {
    let detection = match detect_source(http, input).await {
        Ok(d) => d,
        Err(e) => {
            return AddSourceResult::Err {
                ok: false,
                code: "DETECT_FAILED".into(),
                message: e.message,
            }
        }
    };
    let Some((kind, locator, title)) = subscription_of(&detection) else {
        return AddSourceResult::Err {
            ok: false,
            code: "NOT_A_FEED".into(),
            message: format!(
                "{} is a page without a feed. Paste its feed URL, or open the page itself in the library.",
                input.trim()
            ),
        };
    };
    let created = match sources.add(&kind, &locator, &title, None) {
        Ok(s) => s,
        Err(err) => {
            return AddSourceResult::Err {
                ok: false,
                code: "SOURCE_EXISTS".into(),
                message: err.to_string(),
            }
        }
    };
    let synced = sync_source(&created, http, normalizer, sources, items).await;
    events.sources_changed();
    match synced {
        SyncSourceResult::Ok { source, added, .. } => AddSourceResult::Ok {
            ok: true,
            source: Box::new(source),
            added,
        },
        SyncSourceResult::Err { code, message, .. } => AddSourceResult::Err {
            ok: false,
            code,
            message,
        },
    }
}

pub struct SyncCoordinator {
    lock: Mutex<()>,
    stopped: AtomicBool,
    wake: Notify,
    in_flight: Mutex<Option<Arc<Notify>>>,
}

impl Default for SyncCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl SyncCoordinator {
    pub fn new() -> Self {
        Self {
            lock: Mutex::new(()),
            stopped: AtomicBool::new(false),
            wake: Notify::new(),
            in_flight: Mutex::new(None),
        }
    }

    pub async fn exclusive<F, T>(&self, run: F) -> T
    where
        F: std::future::Future<Output = T>,
    {
        let _guard = self.lock.lock().await;
        run.await
    }

    pub async fn tick<F, Fut>(&self, sync_all_fn: F)
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        let existing = { self.in_flight.lock().await.clone() };
        if let Some(waiter) = existing {
            waiter.notified().await;
            return;
        }
        let notify = Arc::new(Notify::new());
        {
            *self.in_flight.lock().await = Some(notify.clone());
        }
        self.exclusive(sync_all_fn()).await;
        {
            *self.in_flight.lock().await = None;
        }
        notify.notify_waiters();
    }

    pub fn start(
        self: &Arc<Self>,
        runtime: &tokio::runtime::Handle,
        settings: Arc<SettingsStore>,
        sync_fn: Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>,
    ) {
        let coord = self.clone();
        runtime.spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(3)) => {}
                _ = coord.wake.notified() => {}
            }
            while !coord.stopped.load(Ordering::Relaxed) {
                let f = sync_fn.clone();
                coord.tick(|| (f)()).await;
                let mins = settings.get().sync_interval_minutes.clamp(1, 15);
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs((mins as u64) * 60)) => {}
                    _ = coord.wake.notified() => {}
                }
            }
        });
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.wake.notify_waiters();
    }
}
