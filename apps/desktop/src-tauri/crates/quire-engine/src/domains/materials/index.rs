//! Disposable projection of the material files and their metadata overrides.
//! Search the cached text directly until the background trigram index is ready.
use super::model::{MaterialMeta, MaterialSummary};
use super::store::{record_id, MaterialStore};
use super::stored::{effective_of, search_fields_of, summary_of};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::schema::pragma_user_version;
use crate::infra::ids::sha256_hex;
use diesel::connection::SimpleConnection;
use diesel::prelude::*;
use diesel::sql_types::{Integer, Text};
use diesel::sqlite::Sqlite;
use std::collections::HashMap;
use std::fs;
use std::time::UNIX_EPOCH;

const CACHE: &str = "library-index-v1.sqlite";
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS entries (
    rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, stamp TEXT NOT NULL,
    summary TEXT NOT NULL, indexed INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS bodies USING fts5(
    body, content='entries', content_rowid='rowid', tokenize='trigram case_sensitive 1'
);
CREATE INDEX IF NOT EXISTS pending ON entries(indexed) WHERE indexed = 0;
CREATE TRIGGER IF NOT EXISTS index_body AFTER UPDATE OF indexed ON entries
WHEN old.indexed = 0 AND new.indexed = 1 BEGIN
    INSERT INTO bodies(rowid, body) VALUES (new.rowid, new.body);
END;
CREATE TRIGGER IF NOT EXISTS purge_body AFTER DELETE ON entries WHEN old.indexed = 1 BEGIN
    INSERT INTO bodies(bodies, rowid, body) VALUES ('delete', old.rowid, old.body);
END;";

#[derive(QueryableByName)]
struct Stamp {
    #[diesel(sql_type = Text)]
    id: String,
    #[diesel(sql_type = Text)]
    stamp: String,
    #[diesel(sql_type = Integer)]
    indexed: i32,
}

#[derive(QueryableByName)]
struct Row {
    #[diesel(sql_type = Text)]
    summary: String,
}

struct Source {
    id: String,
    stamp: String,
    meta: Option<MaterialMeta>,
}

impl MaterialStore {
    pub fn list(&self) -> EngineResult<Vec<MaterialSummary>> {
        self.query_index(&[])
    }

    pub fn search(&self, query: &str) -> EngineResult<Vec<MaterialSummary>> {
        let words: Vec<_> = query
            .to_lowercase()
            .split_whitespace()
            .take(8)
            .map(str::to_owned)
            .collect();
        if words.is_empty() {
            return Ok(Vec::new());
        }
        self.query_index(&words)
    }

    fn sources(&self) -> EngineResult<Vec<Source>> {
        fs::create_dir_all(self.dir())?;
        let mut metas = self.meta.all()?;
        let mut sources = Vec::new();
        for entry in fs::read_dir(self.dir())? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(record_id) else {
                continue;
            };
            let stat = match entry.metadata() {
                Ok(stat) if stat.is_file() => stat,
                Ok(_) => continue,
                Err(error) => {
                    tracing::warn!(%id, %error, "Skipping inaccessible material");
                    continue;
                }
            };
            let meta = metas.remove(id);
            let digest = match &meta {
                Some(m) => sha256_hex(&serde_json::to_vec(m)?),
                None => String::new(),
            };
            let modified = stat
                .modified()?
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            sources.push(Source {
                id: id.to_owned(),
                stamp: format!("{modified}:{}:{digest}", stat.len()),
                meta,
            });
        }
        Ok(sources)
    }

    fn project(&self, source: &Source, with_body: bool) -> Option<(MaterialSummary, String)> {
        let record = match self.read_stored(&source.id) {
            Ok(Some(record)) => effective_of(&record, source.meta.clone()),
            Ok(None) => return None,
            Err(error) => {
                tracing::warn!(id = %source.id, %error, "Skipping unreadable material");
                return None;
            }
        };
        let text = if with_body {
            let body = record
                .plain
                .as_deref()
                .or(record.markdown.as_deref())
                .unwrap_or("");
            let prefix: String = body.chars().take(200_000).collect();
            format!("{}\n{prefix}", search_fields_of(&record)).to_lowercase()
        } else {
            String::new()
        };
        Some((summary_of(&record), text))
    }

    fn query_index(&self, words: &[String]) -> EngineResult<Vec<MaterialSummary>> {
        let _guard = self
            .index_lock
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Library index"))?;
        let sources = self.sources()?;
        let cached = self.cached_query(&sources, words).or_else(|error| {
            // Recreate only our own disposable cache on recognized corruption.
            // Locks, disk errors and missing extensions should leave it untouched.
            let message = error.to_string();
            if matches!(error, EngineError::Json(_))
                || message.contains("file is not a database")
                || message.contains("database disk image is malformed")
            {
                tracing::warn!(%error, "Rebuilding damaged library index");
                fs::remove_file(self.root.join(CACHE))?;
                self.cached_query(&sources, words)
            } else {
                Err(error)
            }
        });
        let mut results = match cached {
            Ok(results) => results,
            Err(error) => {
                tracing::warn!(%error, "Library index unavailable, reading material files");
                sources
                    .iter()
                    .filter_map(|source| self.project(source, !words.is_empty()))
                    .filter(|(_, body)| words.iter().all(|word| body.contains(word)))
                    .map(|(summary, _)| summary)
                    .collect()
            }
        };
        results.sort_by(|a, b| {
            b.fetched_at
                .cmp(&a.fetched_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(results)
    }

    fn connection(&self) -> EngineResult<SqliteConnection> {
        let mut conn = SqliteConnection::establish(&self.root.join(CACHE).to_string_lossy())
            .map_err(|error| EngineError::msg(error.to_string()))?;
        conn.batch_execute("PRAGMA busy_timeout=3000; PRAGMA synchronous=NORMAL;")?;
        conn.batch_execute(SCHEMA)?;
        Ok(conn)
    }

    pub(super) fn forget_indexed(&self, id: &str) {
        if !self.root.join(CACHE).exists() {
            return;
        }
        let result = self.connection().and_then(|mut conn| remove(&mut conn, id));
        if let Err(error) = result {
            tracing::warn!(%id, %error, "Could not purge library index entry");
        }
    }

    /// Run on the host's blocking pool after returning the visible list. Release the
    /// lock between small transactions so searches and deletes can make progress.
    pub fn warm_search_index(&self) -> EngineResult<()> {
        let Ok(_worker) = self.index_worker.try_lock() else {
            return Ok(());
        };
        let mut conn = self.connection()?;
        loop {
            let changed = {
                let _guard = self
                    .index_lock
                    .lock()
                    .map_err(|_| EngineError::LockPoisoned("Library index"))?;
                diesel::sql_query(
                    "UPDATE entries SET indexed=1 WHERE rowid IN
                    (SELECT rowid FROM entries WHERE indexed=0 LIMIT 16)",
                )
                .execute(&mut conn)?
            };
            if changed == 0 {
                return Ok(());
            }
            std::thread::yield_now();
        }
    }

    fn cached_query(
        &self,
        sources: &[Source],
        words: &[String],
    ) -> EngineResult<Vec<MaterialSummary>> {
        let conn = &mut self.connection()?;
        let ready = conn.transaction::<_, EngineError, _>(|conn| {
            // Old local-file summaries could contain a form-encoded filename.
            // Reproject just these files once, including their searchable text.
            if pragma_user_version::table
                .select(pragma_user_version::user_version)
                .first::<i32>(conn)?
                == 0
            {
                conn.batch_execute(
                    "UPDATE entries SET stamp='' WHERE json_valid(summary)
                     AND json_extract(summary, '$.origin')='file';
                     PRAGMA user_version=1;",
                )?;
            }
            let mut ready = true;
            let mut cached: HashMap<_, _> =
                diesel::sql_query("SELECT id, stamp, indexed FROM entries")
                    .load::<Stamp>(conn)?
                    .into_iter()
                    .map(|s| (s.id, (s.stamp, s.indexed)))
                    .collect();
            for source in sources {
                if let Some((stamp, indexed)) = cached.remove(&source.id) {
                    if stamp == source.stamp {
                        ready &= indexed == 1;
                        continue;
                    }
                    remove(conn, &source.id)?;
                }
                let Some((summary, body)) = self.project(source, true) else {
                    continue;
                };
                diesel::sql_query("INSERT INTO entries (id,stamp,summary,body) VALUES (?,?,?,?)")
                    .bind::<Text, _>(&source.id)
                    .bind::<Text, _>(&source.stamp)
                    .bind::<Text, _>(serde_json::to_string(&summary)?)
                    .bind::<Text, _>(body)
                    .execute(conn)?;
                ready = false;
            }
            for id in cached.keys() {
                remove(conn, id)?;
            }
            Ok(ready)
        })?;
        let rows = if words.is_empty() {
            diesel::sql_query("SELECT summary FROM entries").load::<Row>(conn)?
        } else {
            let mut sql =
                diesel::sql_query("SELECT summary FROM entries WHERE 1").into_boxed::<Sqlite>();
            // Quoted phrases preserve literal substring matching. A trigram index cannot
            // answer one- or two-character queries, common for Chinese and Japanese.
            let mut phrases = Vec::new();
            for word in words {
                if !ready || word.chars().count() < 3 {
                    sql = sql.sql(" AND instr(body, ?) > 0").bind::<Text, _>(word);
                } else {
                    phrases.push(format!("\"{}\"", word.replace('"', "\"\"")));
                }
            }
            if !phrases.is_empty() {
                sql = sql
                    .sql(" AND rowid IN (SELECT rowid FROM bodies WHERE bodies MATCH ?)")
                    .bind::<Text, _>(phrases.join(" AND "));
            }
            sql.load::<Row>(conn)?
        };
        rows.into_iter()
            .map(|r| Ok(serde_json::from_str(&r.summary)?))
            .collect()
    }
}

fn remove(conn: &mut SqliteConnection, id: &str) -> EngineResult<()> {
    diesel::sql_query("DELETE FROM entries WHERE id=?")
        .bind::<Text, _>(id)
        .execute(conn)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::db::Db;
    use crate::materials::{MetaStore, StoredRecord};
    use crate::normalizer::RpcNormalizerBridge;
    use crate::settings::{SecretEncryptor, SettingsStore};
    use std::sync::Arc;

    struct NoSecrets;
    impl SecretEncryptor for NoSecrets {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> EngineResult<String> {
            unreachable!()
        }
        fn decrypt(&self, _: &str) -> EngineResult<String> {
            unreachable!()
        }
    }

    const ID: &str = "0123456789abcdef";
    fn fixture() -> (tempfile::TempDir, MaterialStore) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let settings = SettingsStore::open(
            root.join("settings.json"),
            root.display().to_string(),
            root.to_str().unwrap(),
            Arc::new(NoSecrets),
        )
        .unwrap();
        let meta = MetaStore::new(Arc::new(Db::open_in_memory().unwrap()));
        let store = MaterialStore::new(
            root,
            Default::default(),
            meta,
            Arc::new(RpcNormalizerBridge::new()),
            Arc::new(settings),
        );
        let record: StoredRecord = serde_json::from_value(serde_json::json!({
            "id": ID, "url":"https://example.org/", "finalUrl":"https://example.org/",
            "fetchedAt":"2026-12-10", "title":"A title", "origin":"web", "readingMinutes":1,
            "mediaType":"text/plain", "plain":"Foo_bar 100% 阅读资料 café a\"b",
            "reader": crate::materials::model::ReaderPayload::test_text("Foo_bar 100% 阅读资料 café a\"b")
        }))
        .unwrap();
        store.save_stored(record).unwrap();
        (dir, store)
    }

    #[test]
    fn a_bad_reader_does_not_hide_or_rewrite_the_record() {
        let (_dir, store) = fixture();
        let path = store.dir().join(format!("{ID}.json"));
        let mut wire: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let url = url::Url::parse("https://example.org/").unwrap();
        for invalid in [
            serde_json::json!({"schema":"other","payload":"{}"}),
            serde_json::json!({"schema":"content.document.v1","payload":"{"}),
            serde_json::json!({"schema":"content.document.v1"}),
            serde_json::json!(false),
        ] {
            wire["reader"] = invalid;
            let before = serde_json::to_vec(&wire).unwrap();
            fs::write(&path, &before).unwrap();
            let record = store.get(ID).unwrap().unwrap();
            assert!(record.reader.is_none());
            assert_eq!(record.title, "A title");
            assert_eq!(record.plain.as_deref(), wire["plain"].as_str());
            assert_eq!(store.list().unwrap().len(), 1);
            assert_eq!(store.search("foo_bar").unwrap().len(), 1);
            assert_eq!(store.find_by_url(&url).unwrap().unwrap().id, ID);
            assert_eq!(fs::read(&path).unwrap(), before);
        }
        wire.as_object_mut().unwrap().remove("title");
        fs::write(&path, serde_json::to_vec(&wire).unwrap()).unwrap();
        assert!(store.read_stored(ID).is_err());
    }

    #[tokio::test]
    async fn an_unusable_previous_snapshot_cannot_replace_the_current_record() {
        let (_dir, store) = fixture();
        let path = store.dir().join(format!("{ID}.json"));
        let before = fs::read(&path).unwrap();
        let previous_path = store.prev_snapshot_path(ID);
        let mut previous: serde_json::Value = serde_json::from_slice(&before).unwrap();
        previous["title"] = serde_json::json!("Previous title");
        previous["reader"]["schema"] = serde_json::json!("other");
        let wire = serde_json::to_vec(&previous).unwrap();
        fs::write(&previous_path, &wire).unwrap();
        let error = store.revert_material_extraction(ID).await.unwrap_err();
        assert_eq!(error.code_or(""), "CONTENT_DOCUMENT_MISSING");
        assert_eq!(fs::read(path).unwrap(), before);
        assert_eq!(fs::read(previous_path).unwrap(), wire);
    }

    #[test]
    fn replacing_a_failed_reader_retains_the_first_available_html_capture() {
        use crate::domains::feeds::model::ItemContent;
        use crate::materials::model::ReaderPayload;
        use crate::materials::FeedMaterialInput;

        let incoming = b"<p>New source</p>".as_slice();
        for previous in [None, Some(b"<p>Original</p>".as_slice())] {
            let (_dir, store) = fixture();
            let path = store.dir().join(format!("{ID}.json"));
            let mut wire: serde_json::Value =
                serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            wire["reader"]["schema"] = serde_json::json!("other");
            wire["lineage"] = serde_json::json!(["1111111111111111"]);
            fs::write(&path, serde_json::to_vec(&wire).unwrap()).unwrap();
            if let Some(html) = previous {
                fs::write(store.html_path(ID), html).unwrap();
            }

            let material = store
                .save_from_feed(FeedMaterialInput {
                    existing_id: Some(ID.into()),
                    is_email: true,
                    url: "https://example.org/".into(),
                    title: "New title".into(),
                    byline: None,
                    published_at: None,
                    lang: None,
                    meta: None,
                    content: ItemContent {
                        reader: Some(ReaderPayload::test_text("New source")),
                        markdown: Some("New source".into()),
                        plain: Some("New source".into()),
                    },
                    capture_html: Some(incoming.to_vec()),
                    extraction: None,
                })
                .unwrap();
            assert_eq!(material.id, ID);
            assert!(material.reader.is_some());
            let expected = previous.unwrap_or(incoming);
            assert_eq!(store.capture_bytes(ID).unwrap().unwrap(), expected);
            let saved = store.require_stored(ID).unwrap();
            assert_eq!(saved.capture.unwrap().byte_length, expected.len() as u64);
            assert_eq!(saved.lineage.unwrap(), ["1111111111111111"]);
            assert_eq!(store.list().unwrap().len(), 1);
        }
    }

    #[test]
    fn refreshes_cached_local_filenames_once_without_reindexing_web_pages() {
        let (_dir, store) = fixture();
        let mut file = store.require_stored(ID).unwrap();
        file.id = "1111111111111111".into();
        file.origin = "file".into();
        file.url = "file:///Reading+Notes.txt".into();
        file.final_url = "https://file.local/Reading+Notes.txt".into();
        file.title = "Reading+Notes.txt".into();
        store.save_stored(file).unwrap();
        store.list().unwrap();
        store.warm_search_index().unwrap();
        store
            .connection()
            .unwrap()
            .batch_execute(
                "UPDATE entries SET summary=json_set(summary,'$.title','Reading+Notes.txt')
             WHERE id='1111111111111111';
             PRAGMA user_version=0;",
            )
            .unwrap();
        let list = store.list().unwrap();
        assert!(list.iter().any(|m| m.title == "Reading Notes.txt"));
        assert_eq!(store.search("reading notes").unwrap().len(), 1);
        let indexed = || {
            diesel::sql_query("SELECT id, stamp, indexed FROM entries WHERE indexed=1")
                .load::<Stamp>(&mut store.connection().unwrap())
                .unwrap()
        };
        let web = indexed();
        assert_eq!(web.len(), 1);
        assert_eq!(web[0].id, ID);
        store.warm_search_index().unwrap();
        store.list().unwrap();
        assert_eq!(indexed().len(), 2);
    }

    #[test]
    fn indexes_literal_substrings_and_invalidates_body_and_metadata() {
        let (_dir, store) = fixture();
        assert_eq!(store.list().unwrap().len(), 1);
        assert_eq!(store.search("FOO_ 资料 CAFÉ").unwrap().len(), 1);
        store.warm_search_index().unwrap();
        // Exercise the SQLite path directly so fallback scanning cannot mask a broken query.
        for query in ["foo_bar", "阅读", "读", "阅读资", "100%", "afé", "a\"b"] {
            assert_eq!(
                store
                    .cached_query(&store.sources().unwrap(), &[query.into()])
                    .unwrap()
                    .len(),
                1,
                "{query}"
            );
        }
        assert!(store.search("foo%bar").unwrap().is_empty());
        assert_eq!(store.search("FOO_ 资料 CAFÉ").unwrap().len(), 1);
        let patch = serde_json::json!({"tags":["my-tag"]});
        store
            .meta
            .update(ID, patch.as_object().unwrap(), |_| true)
            .unwrap();
        assert_eq!(store.search("my-tag").unwrap()[0].tags, vec!["my-tag"]);
        store.warm_search_index().unwrap();
        assert_eq!(store.search("my-tag").unwrap().len(), 1);
        let mut record = store.require_stored(ID).unwrap();
        record.plain = Some("Changed".into());
        store.save_stored(record).unwrap();
        store.warm_search_index().unwrap();
        assert!(store.search("foo_bar").unwrap().is_empty());
        assert_eq!(store.search("changed").unwrap().len(), 1);
        store.delete(&[ID.into()]).unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(store.search("changed").unwrap().is_empty());
    }

    #[test]
    fn bad_files_cannot_hide_other_records_or_leave_stale_hits() {
        let (dir, store) = fixture();
        assert_eq!(store.search("foo_bar").unwrap().len(), 1);
        let path = store.dir().join(format!("{ID}.json"));
        let original = fs::read(&path).unwrap();
        fs::write(store.dir().join("0000000000000000.json"), "{").unwrap();
        fs::write(store.dir().join("1111111111111111.json"), &original).unwrap();
        fs::write(store.dir().join("000000000000000优.json"), "{").unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        fs::write(&path, "{").unwrap();
        assert!(store.search("foo_bar").unwrap().is_empty());
        fs::write(&path, original).unwrap();
        fs::remove_file(dir.path().join(CACHE)).unwrap();
        assert_eq!(store.search("foo_bar").unwrap().len(), 1);
        fs::write(dir.path().join(CACHE), "damaged").unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        assert!(store.connection().is_ok());
        assert_eq!(store.search("foo_bar").unwrap().len(), 1);
    }
}
