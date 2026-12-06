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
        let mut conn = SqliteConnection::establish(&url)
            .map_err(|e| DbOpenError::Other(e.to_string()))?;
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
    fn initializes_v7_schema_cleanly_in_memory() {
        let db = Db::open_in_memory().unwrap();
        db.with_conn(|conn| {
            let v = bootstrap::read_schema_version(conn)?;
            assert_eq!(v, SCHEMA_VERSION);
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
