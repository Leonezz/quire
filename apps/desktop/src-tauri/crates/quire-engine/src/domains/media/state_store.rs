use super::model::MediaState;
use crate::error::EngineResult;
use crate::infra::db::schema::{items, media_states};
use crate::infra::db::Db;
use crate::infra::time::now_iso;
use diesel::prelude::*;
use std::sync::Arc;

#[derive(Queryable, Selectable, Insertable, AsChangeset)]
#[diesel(table_name = media_states)]
#[diesel(treat_none_as_null = true)]
struct MediaStateRow {
    material_id: String,
    position_sec: f64,
    duration_sec: Option<f64>,
    playback_speed: f64,
    updated_at: String,
}

impl From<MediaStateRow> for MediaState {
    fn from(row: MediaStateRow) -> Self {
        Self {
            material_id: row.material_id,
            position_sec: row.position_sec,
            duration_sec: row.duration_sec,
            playback_speed: row.playback_speed,
            updated_at: row.updated_at,
        }
    }
}

#[derive(Clone)]
pub struct MediaStateStore {
    db: Arc<Db>,
}

impl MediaStateStore {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }

    pub fn get(&self, material_id: &str) -> EngineResult<Option<MediaState>> {
        self.db.with_conn(|conn| {
            let row = media_states::table
                .find(material_id)
                .select(MediaStateRow::as_select())
                .first(conn)
                .optional()?;
            Ok(row.map(MediaState::from))
        })
    }

    /// Saved positions from before the Library tracked progress. An explicitly
    /// finished item must stay finished even if its player was later rewound.
    pub fn list_positions(&self) -> EngineResult<Vec<MediaState>> {
        self.db.with_conn(|conn| {
            let finished = items::table
                .filter(items::material_id.is_not_null())
                .filter(items::finished_at.is_not_null())
                .select(items::material_id);
            let rows = media_states::table
                .filter(media_states::position_sec.gt(0.0))
                .filter(media_states::duration_sec.gt(0.0))
                .filter(media_states::material_id.nullable().ne_all(finished))
                .select(MediaStateRow::as_select())
                .load(conn)?;
            Ok(rows.into_iter().map(MediaState::from).collect())
        })
    }

    pub fn save(&self, mut state: MediaState) -> EngineResult<MediaState> {
        state.position_sec = state.position_sec.max(0.0);
        state.playback_speed = state.playback_speed.clamp(0.5, 3.0);
        state.updated_at = now_iso();

        self.db.transaction(|conn| {
            if state.duration_sec.is_none() {
                let existing_dur = media_states::table
                    .find(&state.material_id)
                    .select(media_states::duration_sec)
                    .first::<Option<f64>>(conn)
                    .optional()?
                    .flatten();
                state.duration_sec = existing_dur;
            }
            let row = MediaStateRow {
                material_id: state.material_id.clone(),
                position_sec: state.position_sec,
                duration_sec: state.duration_sec,
                playback_speed: state.playback_speed,
                updated_at: state.updated_at.clone(),
            };
            diesel::insert_into(media_states::table)
                .values(&row)
                .on_conflict(media_states::material_id)
                .do_update()
                .set(&row)
                .execute(conn)?;
            Ok(state)
        })
    }

    pub fn remove(&self, material_id: &str) -> EngineResult<()> {
        self.db.with_conn(|conn| {
            diesel::delete(media_states::table.find(material_id)).execute(conn)?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_only_include_started_media_with_a_duration() -> EngineResult<()> {
        let store = MediaStateStore::new(Arc::new(Db::open_in_memory()?));
        let state = |id: &str, position_sec, duration_sec| MediaState {
            material_id: id.into(),
            position_sec,
            duration_sec,
            playback_speed: 1.25,
            updated_at: String::new(),
        };
        store.save(state("unplayed", 0.0, Some(100.0)))?;
        store.save(state("unknown", 6.0, None))?;
        store.save(state("invalid", 8.0, Some(0.0)))?;
        let playing = store.save(state("playing", 42.0, Some(120.0)))?;
        assert_eq!(store.list_positions()?, vec![playing.clone()]);
        assert_eq!(store.get("playing")?, Some(playing));
        Ok(())
    }
}
