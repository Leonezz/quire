mod bootstrap;
pub mod schema;

pub use bootstrap::SCHEMA_VERSION;

use crate::error::{EngineError, EngineResult};
use diesel::prelude::*;
use std::fmt;
use std::fs;
use std::path::Path;
use std::sync::Mutex;

pub const DATABASE_FILE: &str = "quire.sqlite";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbOpenError {
    NewerSchema { found: i32, supported: i32 },
    Other(String),
}

impl fmt::Display for DbOpenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NewerSchema { found, supported } => write!(
                f,
                "The library database is schema version {found}, newer than this build understands ({supported}). Update Quire or restore an older database."
            ),
            Self::Other(msg) => f.write_str(msg),
        }
    }
}

pub struct Db {
    conn: Mutex<SqliteConnection>,
}

impl Db {
    pub fn open(path: &Path) -> EngineResult<Self> {
        Self::open_checked(path).map_err(|e| EngineError::unavailable(e.to_string()))
    }

    pub fn open_checked(path: &Path) -> Result<Self, DbOpenError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| DbOpenError::Other(e.to_string()))?;
        }
        let url = path.to_string_lossy();
        let mut conn =
            SqliteConnection::establish(&url).map_err(|e| DbOpenError::Other(e.to_string()))?;
        bootstrap::configure_file_connection(&mut conn)
            .map_err(|e| DbOpenError::Other(e.to_string()))?;
        Self::init_checked(conn)
    }

    pub fn open_in_memory() -> EngineResult<Self> {
        let mut conn = SqliteConnection::establish(":memory:")
            .map_err(|e| EngineError::unavailable(e.to_string()))?;
        bootstrap::configure_memory_connection(&mut conn)?;
        Self::init_checked(conn).map_err(|e| EngineError::unavailable(e.to_string()))
    }

    fn init_checked(mut conn: SqliteConnection) -> Result<Self, DbOpenError> {
        let version = bootstrap::read_schema_version(&mut conn)
            .map_err(|e| DbOpenError::Other(e.to_string()))?;
        if version > SCHEMA_VERSION {
            return Err(DbOpenError::NewerSchema {
                found: version,
                supported: SCHEMA_VERSION,
            });
        }
        bootstrap::ensure_schema(&mut conn).map_err(|e| DbOpenError::Other(e.to_string()))?;
        // SQLite's built-in LOWER only folds ASCII. Match the Unicode rules used by materials.
        schema::quire_contains_utils::register_impl(&mut conn, |value: String, needle: String| {
            value.to_lowercase().contains(&needle)
        })
        .map_err(|e| DbOpenError::Other(e.to_string()))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn with_conn<T>(
        &self,
        f: impl FnOnce(&mut SqliteConnection) -> EngineResult<T>,
    ) -> EngineResult<T> {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Database"))?;
        f(&mut guard)
    }

    pub fn transaction<T>(
        &self,
        f: impl FnOnce(&mut SqliteConnection) -> EngineResult<T>,
    ) -> EngineResult<T> {
        self.with_conn(|conn| conn.transaction(f))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use diesel::connection::SimpleConnection;

    #[test]
    fn initializes_current_schema_in_memory() {
        let db = Db::open_in_memory().unwrap();
        db.with_conn(|conn| {
            let v = bootstrap::read_schema_version(conn)?;
            assert_eq!(v, SCHEMA_VERSION);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn repairs_v4_and_mislabelled_v8_sources_without_losing_rows_or_resetting_config() {
        use crate::feeds::SourceStore;
        use std::sync::Arc;

        for version in [4, 8] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(DATABASE_FILE);
            {
                let mut conn = SqliteConnection::establish(path.to_str().unwrap()).unwrap();
                // Source schema shipped through 0.2.0-alpha.1.
                conn.batch_execute(
                    "CREATE TABLE sources (
                        id TEXT PRIMARY KEY, kind TEXT NOT NULL, locator TEXT NOT NULL UNIQUE,
                        title TEXT NOT NULL, site_url TEXT, added_at TEXT NOT NULL,
                        interval_minutes INTEGER NOT NULL, last_sync_at TEXT, last_success_at TEXT,
                        last_error TEXT, failure_count INTEGER NOT NULL DEFAULT 0, paused_at TEXT
                    );
                    INSERT INTO sources (id, kind, locator, title, added_at, interval_minutes)
                        VALUES ('s', 'youtube', 'example', 'Existing source', '2026-10-01', 60);",
                )
                .unwrap();
                conn.batch_execute(&format!("PRAGMA user_version = {version}"))
                    .unwrap();
            }
            let db = Arc::new(Db::open(&path).unwrap());
            let sources = SourceStore::new(db.clone()).list().unwrap();
            assert_eq!(sources.len(), 1);
            assert_eq!(sources[0].title, "Existing source");
            assert_eq!(
                sources[0].config.as_ref().unwrap().ignore_shorts,
                Some(true)
            );
            db.with_conn(|conn| {
                assert_eq!(bootstrap::read_schema_version(conn)?, SCHEMA_VERSION);
                conn.batch_execute(r#"UPDATE sources SET config = '{"ignoreShorts":false}'"#)?;
                Ok(())
            })
            .unwrap();
            drop(db);
            let reopened = SourceStore::new(Arc::new(Db::open(&path).unwrap()))
                .list()
                .unwrap();
            assert_eq!(
                reopened[0].config.as_ref().unwrap().ignore_shorts,
                Some(false)
            );
        }
    }

    #[test]
    fn migrates_legacy_fields_atomically_and_can_retry_after_bad_metadata() {
        use super::schema::{agent_turns, items, material_meta};
        let mut conn = SqliteConnection::establish(":memory:").unwrap();
        conn.batch_execute(
            "CREATE TABLE material_meta (
                material_id TEXT PRIMARY KEY, title TEXT, byline TEXT, published_at TEXT,
                tags TEXT NOT NULL DEFAULT '[]', note TEXT, updated_at TEXT NOT NULL
             );
             INSERT INTO material_meta VALUES ('a','Paper','A, B and C','2026','bad','keep','yesterday');
             CREATE TABLE items (id TEXT PRIMARY KEY, source_id TEXT, state TEXT, queue_position INTEGER);
             INSERT INTO items VALUES ('old', 's', 'undecided', NULL);
             CREATE TABLE agent_turns (id TEXT PRIMARY KEY, session_id TEXT, at TEXT);
             INSERT INTO agent_turns VALUES ('turn', 'chat', 'yesterday');
             PRAGMA user_version = 2;",
        ).unwrap();
        assert!(bootstrap::ensure_schema(&mut conn).is_err());
        assert_eq!(bootstrap::read_schema_version(&mut conn).unwrap(), 2);
        assert!(items::table
            .select(items::meta)
            .load::<Option<String>>(&mut conn)
            .is_err());
        conn.batch_execute(r#"UPDATE material_meta SET tags = '["rust"]'"#)
            .unwrap();
        bootstrap::ensure_schema(&mut conn).unwrap();
        bootstrap::ensure_schema(&mut conn).unwrap();
        let (json, updated_at): (String, String) = material_meta::table
            .select((material_meta::overrides, material_meta::updated_at))
            .first(&mut conn)
            .unwrap();
        assert_eq!(updated_at, "yesterday");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&json).unwrap(),
            serde_json::json!({
                "title": "Paper", "date": "2026", "tags": ["rust"], "note": "keep",
                "creators": [{"role":"author","name":"A"},{"role":"author","name":"B"},{"role":"author","name":"C"}]
            })
        );
        let old: (String, Option<String>, Option<String>) = items::table
            .select((items::id, items::meta, items::kept_at))
            .first(&mut conn)
            .unwrap();
        assert_eq!(old, ("old".into(), None, None));
        assert_eq!(
            agent_turns::table
                .select(agent_turns::sources)
                .first::<Option<String>>(&mut conn)
                .unwrap(),
            None
        );
    }

    #[test]
    fn refuses_newer_schema_with_structured_error_without_modifying_db() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(DATABASE_FILE);
        let future_version = SCHEMA_VERSION + 1;
        {
            let mut conn = SqliteConnection::establish(&db_path.to_string_lossy()).unwrap();
            conn.batch_execute(&format!("PRAGMA user_version = {future_version};"))
                .unwrap();
        }

        let err = match Db::open_checked(&db_path) {
            Ok(_) => panic!("expected newer schema to be refused"),
            Err(err) => err,
        };
        assert_eq!(
            err,
            DbOpenError::NewerSchema {
                found: future_version,
                supported: SCHEMA_VERSION,
            }
        );

        let mut conn = SqliteConnection::establish(&db_path.to_string_lossy()).unwrap();
        let preserved = bootstrap::read_schema_version(&mut conn).unwrap();
        assert_eq!(preserved, future_version);
    }
}
