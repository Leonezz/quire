use crate::error::EngineResult;
use crate::infra::db::schema::learned_extraction_recipes;
use crate::infra::db::Db;
use crate::infra::ids::sha256_hex;
use crate::infra::time::now_iso;
use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Maximum consecutive structural misses before a learned recipe is retired so template redesigns self-heal.
const MAX_CONSECUTIVE_MISSES: i64 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnedRecipeRecord {
    pub id: String,
    pub scope_kind: String,
    pub scope_key: String,
    pub recipe: serde_json::Value,
    /// `"provisional"` (1 article) or `"verified"` (>= 2 cross-validated articles).
    pub status: String,
    pub sample_count: i64,
    pub hit_count: i64,
    pub fail_count: i64,
    pub updated_at: String,
}

impl LearnedRecipeRecord {
    pub fn is_provisional(&self) -> bool {
        self.status != "verified"
    }
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = learned_extraction_recipes)]
struct RecipeRow {
    id: String,
    scope_kind: String,
    scope_key: String,
    recipe_json: String,
    status: String,
    sample_count: i64,
    hit_count: i64,
    fail_count: i64,
    updated_at: String,
}

#[derive(Insertable)]
#[diesel(table_name = learned_extraction_recipes)]
struct NewRecipeRow<'a> {
    id: &'a str,
    scope_kind: &'a str,
    scope_key: &'a str,
    recipe_json: &'a str,
    status: &'a str,
    sample_count: i64,
    hit_count: i64,
    fail_count: i64,
    created_at: &'a str,
    updated_at: &'a str,
}

#[derive(Clone)]
pub struct RecipeStore {
    db: Arc<Db>,
}

impl RecipeStore {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }

    pub fn normalize_scope_key(raw: &str) -> String {
        let lower = raw.trim().to_ascii_lowercase();
        lower
            .strip_prefix("www.")
            .unwrap_or(&lower)
            .trim_matches('/')
            .to_string()
    }

    /// Returns active learned recipes for `(scope_kind, scope_key)`.
    /// Domain scopes (`"host"` and `"email_sender"`) share learned rules across Web and Email channels,
    /// ordered by exact channel match first, then `"verified"` before `"provisional"`, then `updated_at DESC`.
    pub fn list_for_scope(
        &self,
        scope_kind: &str,
        raw_scope_key: &str,
    ) -> EngineResult<Vec<LearnedRecipeRecord>> {
        Self::list_for_scope_on(&self.db, scope_kind, raw_scope_key)
    }

    pub fn list_for_scope_on(
        db: &Db,
        scope_kind: &str,
        raw_scope_key: &str,
    ) -> EngineResult<Vec<LearnedRecipeRecord>> {
        let scope_key = Self::normalize_scope_key(raw_scope_key);
        if scope_key.is_empty() {
            return Ok(Vec::new());
        }
        let cross_channel_domain = matches!(scope_kind, "host" | "email_sender");

        db.with_conn(|conn| {
            let mut rows: Vec<RecipeRow> = if cross_channel_domain {
                learned_extraction_recipes::table
                    .filter(
                        learned_extraction_recipes::scope_kind
                            .eq_any(["host", "email_sender"]),
                    )
                    .filter(learned_extraction_recipes::scope_key.eq(&scope_key))
                    .filter(learned_extraction_recipes::fail_count.lt(MAX_CONSECUTIVE_MISSES))
                    .order(learned_extraction_recipes::updated_at.desc())
                    .limit(8)
                    .select(RecipeRow::as_select())
                    .load(conn)?
            } else {
                learned_extraction_recipes::table
                    .filter(learned_extraction_recipes::scope_kind.eq(scope_kind))
                    .filter(learned_extraction_recipes::scope_key.eq(&scope_key))
                    .filter(learned_extraction_recipes::fail_count.lt(MAX_CONSECUTIVE_MISSES))
                    .order(learned_extraction_recipes::updated_at.desc())
                    .limit(5)
                    .select(RecipeRow::as_select())
                    .load(conn)?
            };

            rows.sort_by(|a, b| {
                let exact_a = a.scope_kind == scope_kind;
                let exact_b = b.scope_kind == scope_kind;
                let verified_a = a.status == "verified";
                let verified_b = b.status == "verified";
                exact_b
                    .cmp(&exact_a)
                    .then_with(|| verified_b.cmp(&verified_a))
                    .then_with(|| b.updated_at.cmp(&a.updated_at))
            });
            rows.truncate(5);

            let mut out = Vec::new();
            for row in rows {
                if let Ok(mut recipe) = serde_json::from_str::<serde_json::Value>(&row.recipe_json)
                {
                    if let Some(obj) = recipe.as_object_mut() {
                        obj.insert("key".into(), serde_json::Value::String(row.id.clone()));
                    }
                    out.push(LearnedRecipeRecord {
                        id: row.id,
                        scope_kind: row.scope_kind,
                        scope_key: row.scope_key,
                        recipe,
                        status: row.status,
                        sample_count: row.sample_count,
                        hit_count: row.hit_count,
                        fail_count: row.fail_count,
                        updated_at: row.updated_at,
                    });
                }
            }
            Ok(out)
        })
    }

    pub fn save_recipe(
        &self,
        scope_kind: &str,
        raw_scope_key: &str,
        recipe: serde_json::Value,
    ) -> EngineResult<String> {
        let (id, _) = self.save_recipe_with_samples(scope_kind, raw_scope_key, recipe, 1)?;
        Ok(id)
    }

    /// Saves or upgrades a declarative recipe for `(scope_kind, scope_key)`, retiring older superseded
    /// selector rules on the same `(scope_kind, scope_key)` and promoting `status` to `"verified"`
    /// whenever `sample_count >= 2`.
    pub fn save_recipe_with_samples(
        &self,
        scope_kind: &str,
        raw_scope_key: &str,
        mut recipe: serde_json::Value,
        sample_count: i64,
    ) -> EngineResult<(String, String)> {
        let scope_key = Self::normalize_scope_key(raw_scope_key);
        let root_sig = recipe
            .get("rootSelectors")
            .map(|v| v.to_string())
            .unwrap_or_default();
        let id =
            sha256_hex(format!("{scope_kind}:{scope_key}:{root_sig}").as_bytes())[..16].to_string();
        if let Some(obj) = recipe.as_object_mut() {
            obj.insert("key".into(), serde_json::Value::String(id.clone()));
        }
        let json_str = serde_json::to_string(&recipe)?;
        let now = now_iso();
        let normalized_samples = sample_count.max(1);

        self.db.transaction(|conn| {
            // Retire older recipes on the exact same (scope_kind, scope_key) when superseded by a newly committed rule.
            diesel::delete(
                learned_extraction_recipes::table
                    .filter(learned_extraction_recipes::scope_kind.eq(scope_kind))
                    .filter(learned_extraction_recipes::scope_key.eq(&scope_key))
                    .filter(learned_extraction_recipes::id.ne(&id)),
            )
            .execute(conn)?;

            let existing_samples = learned_extraction_recipes::table
                .find(&id)
                .select(learned_extraction_recipes::sample_count)
                .first::<i64>(conn)
                .optional()?
                .unwrap_or(0);
            let effective_samples = existing_samples.max(normalized_samples);
            let effective_status = if effective_samples >= 2 {
                "verified"
            } else {
                "provisional"
            };

            let new_row = NewRecipeRow {
                id: &id,
                scope_kind,
                scope_key: &scope_key,
                recipe_json: &json_str,
                status: effective_status,
                sample_count: effective_samples,
                hit_count: 1,
                fail_count: 0,
                created_at: &now,
                updated_at: &now,
            };
            diesel::insert_into(learned_extraction_recipes::table)
                .values(&new_row)
                .on_conflict(learned_extraction_recipes::id)
                .do_update()
                .set((
                    learned_extraction_recipes::recipe_json.eq(&json_str),
                    learned_extraction_recipes::status.eq(effective_status),
                    learned_extraction_recipes::sample_count.eq(effective_samples),
                    learned_extraction_recipes::hit_count
                        .eq(learned_extraction_recipes::hit_count + 1),
                    learned_extraction_recipes::fail_count.eq(0),
                    learned_extraction_recipes::updated_at.eq(&now),
                ))
                .execute(conn)?;
            Ok((id, effective_status.to_string()))
        })
    }

    pub fn record_hit(&self, id: &str) -> EngineResult<()> {
        Self::record_hit_on(&self.db, id)
    }

    pub fn record_hit_on(db: &Db, id: &str) -> EngineResult<()> {
        let now = now_iso();
        db.with_conn(|conn| {
            diesel::update(learned_extraction_recipes::table.find(id))
                .set((
                    learned_extraction_recipes::hit_count
                        .eq(learned_extraction_recipes::hit_count + 1),
                    learned_extraction_recipes::fail_count.eq(0),
                    learned_extraction_recipes::updated_at.eq(&now),
                ))
                .execute(conn)?;
            Ok(())
        })
    }

    pub fn record_miss_all(&self, scope_kind: &str, raw_scope_key: &str) -> EngineResult<()> {
        Self::record_miss_all_on(&self.db, scope_kind, raw_scope_key)
    }

    pub fn record_miss_all_on(db: &Db, scope_kind: &str, raw_scope_key: &str) -> EngineResult<()> {
        let scope_key = Self::normalize_scope_key(raw_scope_key);
        if scope_key.is_empty() {
            return Ok(());
        }
        db.with_conn(|conn| {
            diesel::update(
                learned_extraction_recipes::table
                    .filter(learned_extraction_recipes::scope_kind.eq(scope_kind))
                    .filter(learned_extraction_recipes::scope_key.eq(&scope_key)),
            )
            .set(
                learned_extraction_recipes::fail_count
                    .eq(learned_extraction_recipes::fail_count + 1),
            )
            .execute(conn)?;
            Ok(())
        })
    }

    /// Removes learned recipes for `raw_scope_key` across channels when superseded by a built-in Tier-1 adapter.
    pub fn delete_for_domain(&self, raw_scope_key: &str) -> EngineResult<()> {
        let scope_key = Self::normalize_scope_key(raw_scope_key);
        if scope_key.is_empty() {
            return Ok(());
        }
        self.db.with_conn(|conn| {
            diesel::delete(
                learned_extraction_recipes::table
                    .filter(learned_extraction_recipes::scope_key.eq(&scope_key)),
            )
            .execute(conn)?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use diesel::connection::SimpleConnection;

    #[test]
    fn saves_matches_cross_channel_promotes_to_verified_and_retires_superseded_recipes() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let store = RecipeStore::new(db);

        let (id, status) = store
            .save_recipe_with_samples(
                "host",
                "www.Example.dev",
                serde_json::json!({ "rootSelectors": [".post-prose"] }),
                1,
            )
            .unwrap();
        assert_eq!(status, "provisional");

        // Shared across both Web ("host") and Email ("email_sender") for the same domain!
        let active_web = store.list_for_scope("host", "example.dev").unwrap();
        assert_eq!(active_web.len(), 1);
        assert_eq!(active_web[0].id, id);
        assert!(active_web[0].is_provisional());

        let active_mail = store.list_for_scope("email_sender", "example.dev").unwrap();
        assert_eq!(active_mail.len(), 1);
        assert_eq!(active_mail[0].id, id);

        // Multi-sample commit (>= 2 articles) promotes the recipe to "verified".
        let (_, promoted_status) = store
            .save_recipe_with_samples(
                "host",
                "example.dev",
                serde_json::json!({ "rootSelectors": [".post-prose"], "removeSelectors": [".sponsor"] }),
                2,
            )
            .unwrap();
        assert_eq!(promoted_status, "verified");
        assert!(!store.list_for_scope("host", "example.dev").unwrap()[0].is_provisional());

        // Committing a new rootSelector on the same scope retires the superseded rule.
        let (new_id, _) = store
            .save_recipe_with_samples(
                "host",
                "example.dev",
                serde_json::json!({ "rootSelectors": ["article.v2-body"] }),
                2,
            )
            .unwrap();
        let after_replace = store.list_for_scope("host", "example.dev").unwrap();
        assert_eq!(after_replace.len(), 1);
        assert_eq!(after_replace[0].id, new_id);

        store.record_miss_all("host", "example.dev").unwrap();
        assert_eq!(store.list_for_scope("host", "example.dev").unwrap().len(), 1);
        store.record_miss_all("host", "example.dev").unwrap();
        assert!(store
            .list_for_scope("host", "example.dev")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn migrates_v7_learned_extraction_recipes_table_cleanly_to_v8() {
        let tmp = tempfile::tempdir().unwrap();
        let db_path = tmp.path().join("v7.sqlite");
        {
            let mut conn = SqliteConnection::establish(db_path.to_str().unwrap()).unwrap();
            conn.batch_execute(
                "CREATE TABLE learned_extraction_recipes (
                    id TEXT PRIMARY KEY NOT NULL,
                    scope_kind TEXT NOT NULL,
                    scope_key TEXT NOT NULL,
                    recipe_json TEXT NOT NULL,
                    hit_count INTEGER NOT NULL DEFAULT 1,
                    fail_count INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO learned_extraction_recipes VALUES (
                    'legacy0123456789', 'host', 'legacy.dev', '{\"rootSelectors\":[\".entry\"]}', 3, 0, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'
                );
                PRAGMA user_version = 7;",
            )
            .unwrap();
        }
        let db = Arc::new(Db::open(&db_path).unwrap());
        let store = RecipeStore::new(db);
        let migrated = store.list_for_scope("host", "legacy.dev").unwrap();
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0].status, "provisional");
        assert_eq!(migrated[0].sample_count, 1);
        assert_eq!(migrated[0].hit_count, 3);
    }
}
