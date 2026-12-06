use super::item_store::ItemStore;
use super::model::{ReadingEvent, ReadingStats};
use crate::domains::media::MediaCache;
use crate::domains::settings::SettingsStore;
use crate::error::{EngineError, EngineResult};
use crate::infra::db::schema::reading_events;
use crate::infra::db::Db;
use crate::infra::ids::{random_hex_16, valid_hex_16};
use crate::infra::time::now_iso;
use crate::ports::EventPublisher;
use chrono::{Datelike, Duration, Local, TimeZone, Utc};
use diesel::prelude::*;
use std::sync::Arc;

#[derive(Insertable)]
#[diesel(table_name = reading_events)]
struct NewReadingEvent<'a> {
    id: &'a str,
    kind: &'a str,
    ref_: &'a str,
    at: &'a str,
}

#[derive(Clone)]
pub struct EventStore {
    db: Arc<Db>,
}

impl EventStore {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }

    pub fn record(&self, kind: &str, reference: &str) -> EngineResult<ReadingEvent> {
        if !matches!(
            kind,
            "opened" | "finished" | "kept" | "queued" | "dismissed"
        ) {
            return Err(EngineError::code("IPC_INVALID_EVENT_KIND"));
        }
        let event = ReadingEvent {
            id: random_hex_16(),
            kind: kind.into(),
            r#ref: reference.into(),
            at: now_iso(),
        };
        self.db.with_conn(|conn| {
            let row = NewReadingEvent {
                id: &event.id,
                kind: &event.kind,
                ref_: &event.r#ref,
                at: &event.at,
            };
            diesel::insert_into(reading_events::table)
                .values(&row)
                .execute(conn)?;
            Ok(event)
        })
    }

    /// Records a reading event and applies domain side-effects for `"finished"` events
    /// (marking linked feed items finished and optionally evicting cached offline media).
    pub fn record_with_effects(
        &self,
        kind: &str,
        reference: &str,
        items: &ItemStore,
        settings: &SettingsStore,
        media_cache: &MediaCache,
        publisher: &dyn EventPublisher,
    ) -> EngineResult<ReadingEvent> {
        let ev = self.record(kind, reference)?;
        if kind == "finished" {
            if items.mark_finished(reference).unwrap_or(0) > 0 {
                publisher.sources_changed();
            }
            if settings.get().remove_cached_media_after_finish
                && valid_hex_16(reference)
                && media_cache.remove(reference).unwrap_or(0) > 0
            {
                publisher.library_changed();
            }
        }
        Ok(ev)
    }

    pub fn stats(&self) -> EngineResult<ReadingStats> {
        let local_now = Local::now();
        let today_midnight = Local
            .with_ymd_and_hms(
                local_now.year(),
                local_now.month(),
                local_now.day(),
                0,
                0,
                0,
            )
            .earliest()
            .unwrap_or(local_now);
        let offset_days = today_midnight.weekday().num_days_from_monday() as i64;
        let week_start = (today_midnight - Duration::days(offset_days)).with_timezone(&Utc);
        let last_week_start = week_start - Duration::days(7);
        let next_week_start = week_start + Duration::days(7);

        let ws_iso = week_start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let lws_iso = last_week_start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let nws_iso = next_week_start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        self.db.with_conn(|conn| {
            let mut between = |kind: &str, from: &str, to: &str| -> EngineResult<u32> {
                let refs: Vec<String> = reading_events::table
                    .filter(reading_events::kind.eq(kind))
                    .filter(reading_events::at.ge(from))
                    .filter(reading_events::at.lt(to))
                    .select(reading_events::ref_)
                    .distinct()
                    .load(conn)?;
                Ok(refs.len() as u32)
            };
            Ok(ReadingStats {
                week_start: ws_iso.clone(),
                finished_this_week: between("finished", &ws_iso, &nws_iso)?,
                finished_last_week: between("finished", &lws_iso, &ws_iso)?,
                opened_this_week: between("opened", &ws_iso, &nws_iso)?,
            })
        })
    }
}
