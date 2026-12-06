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
    pub hit_count: i64,
    pub fail_count: i64,
    pub updated_at: String,
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = learned_extraction_recipes)]
struct RecipeRow {
    id: String,
    scope_kind: String,
    scope_key: String,
    recipe_json: String,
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

    /// Returns active learned recipes for `(scope_kind, scope_key)` ordered by most recently verified.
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
        db.with_conn(|conn| {
            let rows: Vec<RecipeRow> = learned_extraction_recipes::table
                .filter(learned_extraction_recipes::scope_kind.eq(scope_kind))
                .filter(learned_extraction_recipes::scope_key.eq(&scope_key))
                .filter(learned_extraction_recipes::fail_count.lt(MAX_CONSECUTIVE_MISSES))
                .order(learned_extraction_recipes::updated_at.desc())
                .limit(5)
                .select(RecipeRow::as_select())
                .load(conn)?;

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
                        hit_count: row.hit_count,
                        fail_count: row.fail_count,
                        updated_at: row.updated_at,
                    });
                }
            }
            Ok(out)
        })
    }

    /// Saves or refreshes a verified declarative recipe for `(scope_kind, scope_key)`.
    pub fn save_recipe(
        &self,
        scope_kind: &str,
        raw_scope_key: &str,
        mut recipe: serde_json::Value,
    ) -> EngineResult<String> {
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

        self.db.transaction(|conn| {
            let new_row = NewRecipeRow {
                id: &id,
                scope_kind,
                scope_key: &scope_key,
                recipe_json: &json_str,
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
                    learned_extraction_recipes::hit_count
                        .eq(learned_extraction_recipes::hit_count + 1),
                    learned_extraction_recipes::fail_count.eq(0),
                    learned_extraction_recipes::updated_at.eq(&now),
                ))
                .execute(conn)?;
            Ok(id)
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_matches_and_retires_learned_recipes_after_template_redesign() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let store = RecipeStore::new(db);

        let id = store
            .save_recipe(
                "host",
                "www.Example.dev",
                serde_json::json!({ "rootSelectors": [".post-prose"] }),
            )
            .unwrap();
        let active = store.list_for_scope("host", "example.dev").unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, id);

        store.record_hit(&id).unwrap();
        assert_eq!(
            store.list_for_scope("host", "example.dev").unwrap()[0].hit_count,
            2
        );

        store.record_miss_all("host", "example.dev").unwrap();
        assert_eq!(store.list_for_scope("host", "example.dev").unwrap().len(), 1);
        store.record_miss_all("host", "example.dev").unwrap();
        assert!(store
            .list_for_scope("host", "example.dev")
            .unwrap()
            .is_empty());
    }
}
