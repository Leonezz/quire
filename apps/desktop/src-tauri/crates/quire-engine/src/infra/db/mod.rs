mod migrations;

pub use migrations::SCHEMA_VERSION;

use crate::error::{EngineError, EngineResult};
use rusqlite::Connection;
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
    conn: Mutex<Connection>,
}

impl Db {
    pub fn open(path: &Path) -> EngineResult<Self> {
        Self::open_checked(path).map_err(|e| EngineError::unavailable(e.to_string()))
    }

    pub fn open_checked(path: &Path) -> Result<Self, DbOpenError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| DbOpenError::Other(e.to_string()))?;
        }
        let conn = Connection::open(path).map_err(|e| DbOpenError::Other(e.to_string()))?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")
            .map_err(|e| DbOpenError::Other(e.to_string()))?;
        Self::init_checked(conn)
    }

    pub fn open_in_memory() -> EngineResult<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        Self::init_checked(conn).map_err(|e| EngineError::unavailable(e.to_string()))
    }

    fn init_checked(conn: Connection) -> Result<Self, DbOpenError> {
        let version: i32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| DbOpenError::Other(e.to_string()))?;
        if version > SCHEMA_VERSION {
            return Err(DbOpenError::NewerSchema {
                found: version,
                supported: SCHEMA_VERSION,
            });
        }
        migrations::run_migrations(&conn).map_err(|e| DbOpenError::Other(e.to_string()))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> EngineResult<T>) -> EngineResult<T> {
        let guard = self
            .conn
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Database"))?;
        f(&guard)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    #[test]
    fn creates_v4_schema_and_migrates_v3_legacy_overrides() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(migrations::SCHEMA_V1).unwrap();
        migrations::migrate_to_v2(&conn).unwrap();
        migrations::migrate_to_v3(&conn).unwrap();
        conn.execute_batch("PRAGMA user_version = 3;").unwrap();
        conn.execute(
            "INSERT INTO material_meta (material_id, title, byline, published_at, tags, note, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                "0123456789abcdef",
                "Custom Title",
                "Ada Lovelace and Alan Turing",
                "2026-09-19",
                "[\"ml\",\"systems\"]",
                "Great paper",
                "2026-09-19T00:00:00Z"
            ],
        )
        .unwrap();

        let db = Db::init_checked(conn).unwrap();
        db.with_conn(|c| {
            let v: i32 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
            assert_eq!(v, SCHEMA_VERSION);
            let raw: String = c.query_row(
                "SELECT overrides FROM material_meta WHERE material_id = '0123456789abcdef'",
                [],
                |r| r.get(0),
            )?;
            let parsed: serde_json::Value = serde_json::from_str(&raw)?;
            assert_eq!(parsed["title"].as_str(), Some("Custom Title"));
            assert_eq!(parsed["creators"].as_array().unwrap().len(), 2);
            assert_eq!(parsed["tags"], serde_json::json!(["ml", "systems"]));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn refuses_newer_schema_with_structured_error_without_modifying_db() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(DATABASE_FILE);
        let future_version = SCHEMA_VERSION + 1;
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(&format!("PRAGMA user_version = {future_version};"))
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

        let conn = Connection::open(&db_path).unwrap();
        let preserved: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(preserved, future_version);
    }
}
