use super::model::MediaState;
use crate::error::EngineResult;
use crate::infra::db::Db;
use crate::infra::time::now_iso;
use rusqlite::{params, OptionalExtension};
use std::sync::Arc;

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
            Ok(conn
                .query_row(
                    "SELECT material_id, position_sec, duration_sec, playback_speed, updated_at FROM media_states WHERE material_id = ?1",
                    params![material_id],
                    |r| {
                        Ok(MediaState {
                            material_id: r.get(0)?,
                            position_sec: r.get(1)?,
                            duration_sec: r.get(2)?,
                            playback_speed: r.get(3)?,
                            updated_at: r.get(4)?,
                        })
                    },
                )
                .optional()?)
        })
    }

    pub fn save(&self, mut state: MediaState) -> EngineResult<MediaState> {
        state.position_sec = state.position_sec.max(0.0);
        state.playback_speed = state.playback_speed.clamp(0.5, 3.0);
        state.updated_at = now_iso();
        self.db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO media_states (material_id, position_sec, duration_sec, playback_speed, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (material_id) DO UPDATE SET
                   position_sec = excluded.position_sec,
                   duration_sec = COALESCE(excluded.duration_sec, media_states.duration_sec),
                   playback_speed = excluded.playback_speed,
                   updated_at = excluded.updated_at",
                params![
                    state.material_id,
                    state.position_sec,
                    state.duration_sec,
                    state.playback_speed,
                    state.updated_at,
                ],
            )?;
            Ok(state)
        })
    }

    pub fn remove(&self, material_id: &str) -> EngineResult<()> {
        self.db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM media_states WHERE material_id = ?1",
                params![material_id],
            )?;
            Ok(())
        })
    }
}
