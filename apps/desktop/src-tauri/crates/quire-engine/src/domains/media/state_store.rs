use super::model::MediaState;
use crate::error::EngineResult;
use crate::infra::db::schema::media_states;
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
