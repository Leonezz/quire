use super::model::{Creator, MaterialMeta, TagCount};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::schema::material_meta;
use crate::infra::db::Db;
use crate::infra::time::now_iso;
use diesel::prelude::*;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};

pub const VALID_MATERIAL_KINDS: &[&str] = &[
    "webpage",
    "blogPost",
    "newsletter",
    "newsArticle",
    "journalArticle",
    "preprint",
    "conferencePaper",
    "book",
    "bookSection",
    "report",
    "thesis",
    "document",
    "note",
];

const VALID_CREATOR_ROLES: &[&str] = &["author", "editor", "translator", "contributor"];

static META_ISO_DATE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\d{4}(?:-\d{2}(?:-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?)?)?$",
    )
    .unwrap()
});
static META_HEX_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{16}$").unwrap());
static META_DOI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^10\.\d{4,9}/\S+$").unwrap());
static META_ARXIV_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:\d{4}\.\d{4,5}|[a-z-]+/\d{7})(?:v\d+)?$").unwrap());
static META_ISBN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\dXx][\dXx -]{8,15}[\dXx]$").unwrap());
static META_ISSN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{4}-?\d{3}[\dXx]$").unwrap());

pub fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut kept = Vec::new();
    for raw in tags {
        let trimmed: String = raw
            .trim()
            .chars()
            .take(40)
            .collect::<String>()
            .trim()
            .to_string();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_lowercase();
        if seen.insert(lower) {
            kept.push(trimmed);
            if kept.len() == 20 {
                break;
            }
        }
    }
    kept
}

pub fn validate_and_merge_meta(
    current: &MaterialMeta,
    patch: &serde_json::Map<String, serde_json::Value>,
    material_id: &str,
    exists: impl Fn(&str) -> bool,
) -> EngineResult<MaterialMeta> {
    let mut current_map: serde_json::Map<String, serde_json::Value> =
        match serde_json::to_value(current)? {
            serde_json::Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };

    let known = [
        "kind",
        "title",
        "shortTitle",
        "publication",
        "volume",
        "issue",
        "pages",
        "publisher",
        "place",
        "edition",
        "series",
        "language",
        "url",
        "abstract",
        "note",
        "extra",
        "creators",
        "date",
        "accessed",
        "doi",
        "arxivId",
        "isbn",
        "issn",
        "tags",
        "related",
    ];
    let unknown: Vec<&String> = patch.keys().filter(|k| !known.contains(&k.as_str())).collect();
    if !unknown.is_empty() {
        return Err(EngineError::validation(format!(
            "Invalid metadata: unknown field(s): {}.",
            unknown
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )));
    }

    for (key, raw) in patch {
        if raw.is_null() {
            continue;
        }
        let check_str = |name: &str, val: &serde_json::Value, max: usize| -> EngineResult<String> {
            let s = val
                .as_str()
                .ok_or_else(|| EngineError::validation(format!("Invalid metadata: {name} must be a string.")))?;
            if s.chars().count() > max {
                return Err(EngineError::validation(format!(
                    "Invalid metadata: {name} is longer than {max} characters."
                )));
            }
            Ok(s.trim().to_string())
        };

        match key.as_str() {
            "kind" => {
                let s = check_str("kind", raw, 64)?;
                if !s.is_empty() && !VALID_MATERIAL_KINDS.contains(&s.as_str()) {
                    return Err(EngineError::validation(format!(
                        "Invalid metadata: kind must be one of {}.",
                        VALID_MATERIAL_KINDS.join(", ")
                    )));
                }
                if s.is_empty() {
                    current_map.remove(key);
                } else {
                    current_map.insert(key.clone(), serde_json::Value::String(s));
                }
            }
            "tags" => {
                let arr = raw
                    .as_array()
                    .ok_or_else(|| EngineError::validation("Invalid metadata: tags must be an array."))?;
                if arr.len() > 40 {
                    return Err(EngineError::validation(
                        "Invalid metadata: tags has more than 40 entries.",
                    ));
                }
                let mut raw_tags = Vec::new();
                for (i, entry) in arr.iter().enumerate() {
                    raw_tags.push(check_str(&format!("tags[{i}]"), entry, 80)?);
                }
                let norm = normalize_tags(&raw_tags);
                if norm.is_empty() {
                    current_map.remove(key);
                } else {
                    current_map.insert(key.clone(), serde_json::to_value(norm)?);
                }
            }
            "creators" => {
                let arr = raw
                    .as_array()
                    .ok_or_else(|| EngineError::validation("Invalid metadata: creators must be an array."))?;
                if arr.len() > 50 {
                    return Err(EngineError::validation(
                        "Invalid metadata: creators has more than 50 entries.",
                    ));
                }
                let mut creators = Vec::new();
                for (i, item) in arr.iter().enumerate() {
                    let obj = item.as_object().ok_or_else(|| {
                        EngineError::validation(format!(
                            "Invalid metadata: creators[{i}] must be an object."
                        ))
                    })?;
                    for k in obj.keys() {
                        if !["role", "name", "given", "family"].contains(&k.as_str()) {
                            return Err(EngineError::validation(format!(
                                "Invalid metadata: creators[{i}] has unknown field(s): {k}."
                            )));
                        }
                    }
                    let role = obj.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    if !VALID_CREATOR_ROLES.contains(&role) {
                        return Err(EngineError::validation(format!(
                            "Invalid metadata: creators[{i}].role must be one of {}.",
                            VALID_CREATOR_ROLES.join(", ")
                        )));
                    }
                    let name = match obj.get("name") {
                        Some(v) => check_str(&format!("creators[{i}].name"), v, 2000)?,
                        None => String::new(),
                    };
                    if name.is_empty() {
                        return Err(EngineError::validation(format!(
                            "Invalid metadata: creators[{i}].name must not be empty."
                        )));
                    }
                    let given = match obj.get("given") {
                        Some(v) if !v.is_null() => {
                            let s = check_str(&format!("creators[{i}].given"), v, 2000)?;
                            if s.is_empty() { None } else { Some(s) }
                        }
                        _ => None,
                    };
                    let family = match obj.get("family") {
                        Some(v) if !v.is_null() => {
                            let s = check_str(&format!("creators[{i}].family"), v, 2000)?;
                            if s.is_empty() { None } else { Some(s) }
                        }
                        _ => None,
                    };
                    creators.push(Creator {
                        role: role.into(),
                        name,
                        given,
                        family,
                    });
                }
                if creators.is_empty() {
                    current_map.remove(key);
                } else {
                    current_map.insert(key.clone(), serde_json::to_value(creators)?);
                }
            }
            "related" => {
                let arr = raw
                    .as_array()
                    .ok_or_else(|| EngineError::validation("Invalid metadata: related must be an array."))?;
                if arr.len() > 50 {
                    return Err(EngineError::validation(
                        "Invalid metadata: related has more than 50 entries.",
                    ));
                }
                let mut seen = HashSet::new();
                let mut ids = Vec::new();
                for (i, item) in arr.iter().enumerate() {
                    let id = check_str(&format!("related[{i}]"), item, 16)?;
                    if !META_HEX_ID_RE.is_match(&id) {
                        return Err(EngineError::validation(format!(
                            "Invalid metadata: related contains \"{id}\", which is not a material id."
                        )));
                    }
                    if id == material_id {
                        return Err(EngineError::validation(
                            "Invalid metadata: a material cannot relate to itself.",
                        ));
                    }
                    if seen.insert(id.clone()) {
                        ids.push(id);
                    }
                }
                let missing: Vec<&String> = ids.iter().filter(|id| !exists(id)).collect();
                if !missing.is_empty() {
                    return Err(EngineError::validation(format!(
                        "Invalid metadata: related names material(s) not in the library: {}.",
                        missing
                            .iter()
                            .map(|s| s.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    )));
                }
                if ids.is_empty() {
                    current_map.remove(key);
                } else {
                    current_map.insert(key.clone(), serde_json::to_value(ids)?);
                }
            }
            "date" | "accessed" => {
                let s = check_str(key, raw, 40)?;
                if !s.is_empty() && !META_ISO_DATE_RE.is_match(&s) {
                    return Err(EngineError::validation(format!(
                        "Invalid metadata: {key} must be YYYY, YYYY-MM, YYYY-MM-DD or an ISO timestamp."
                    )));
                }
                if s.is_empty() {
                    current_map.remove(key);
                } else {
                    current_map.insert(key.clone(), serde_json::Value::String(s));
                }
            }
            "doi" | "arxivId" | "isbn" | "issn" => {
                let s = check_str(key, raw, 2000)?;
                if !s.is_empty() {
                    let ok = match key.as_str() {
                        "doi" => META_DOI_RE.is_match(&s),
                        "arxivId" => META_ARXIV_RE.is_match(&s),
                        "isbn" => META_ISBN_RE.is_match(&s),
                        "issn" => META_ISSN_RE.is_match(&s),
                        _ => true,
                    };
                    if !ok {
                        return Err(EngineError::validation(format!(
                            "Invalid metadata: {key} does not look like a {key}."
                        )));
                    }
                }
                if s.is_empty() {
                    current_map.remove(key);
                } else {
                    let val = if key == "doi" { s.to_lowercase() } else { s };
                    current_map.insert(key.clone(), serde_json::Value::String(val));
                }
            }
            _ => {
                let max = if ["abstract", "note", "extra"].contains(&key.as_str()) {
                    20_000
                } else {
                    2000
                };
                let s = check_str(key, raw, max)?;
                if s.is_empty() {
                    current_map.remove(key);
                } else {
                    current_map.insert(key.clone(), serde_json::Value::String(s));
                }
            }
        }
    }

    Ok(serde_json::from_value(serde_json::Value::Object(
        current_map,
    ))?)
}

#[derive(Queryable, Selectable, Insertable, AsChangeset)]
#[diesel(table_name = material_meta)]
struct MaterialMetaRow<'a> {
    material_id: &'a str,
    overrides: &'a str,
    updated_at: &'a str,
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = material_meta)]
struct OwnedMaterialMetaRow {
    material_id: String,
    overrides: String,
}

#[derive(Clone)]
pub struct MetaStore {
    db: Arc<Db>,
}

impl MetaStore {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }

    pub fn recipes(&self) -> super::recipe_store::RecipeStore {
        super::recipe_store::RecipeStore::new(self.db.clone())
    }

    pub fn get(&self, material_id: &str) -> EngineResult<Option<MaterialMeta>> {
        self.db.with_conn(|conn| {
            let raw: Option<String> = material_meta::table
                .find(material_id)
                .select(material_meta::overrides)
                .first(conn)
                .optional()?;
            match raw {
                Some(s) => Ok(Some(serde_json::from_str(&s)?)),
                None => Ok(None),
            }
        })
    }

    pub fn all(&self) -> EngineResult<HashMap<String, MaterialMeta>> {
        self.db.with_conn(|conn| {
            let rows: Vec<OwnedMaterialMetaRow> = material_meta::table
                .select(OwnedMaterialMetaRow::as_select())
                .load(conn)?;
            let mut out = HashMap::new();
            for row in rows {
                if let Ok(meta) = serde_json::from_str(&row.overrides) {
                    out.insert(row.material_id, meta);
                }
            }
            Ok(out)
        })
    }

    pub fn update(
        &self,
        material_id: &str,
        patch: &serde_json::Map<String, serde_json::Value>,
        exists: impl Fn(&str) -> bool,
    ) -> EngineResult<MaterialMeta> {
        let current = self.get(material_id)?.unwrap_or_default();
        let next = validate_and_merge_meta(&current, patch, material_id, exists)?;
        let json = serde_json::to_string(&next)?;
        if json == "{}" {
            self.remove(material_id)?;
            return Ok(next);
        }
        let updated_at = now_iso();
        self.db.with_conn(|conn| {
            let row = MaterialMetaRow {
                material_id,
                overrides: &json,
                updated_at: &updated_at,
            };
            diesel::insert_into(material_meta::table)
                .values(&row)
                .on_conflict(material_meta::material_id)
                .do_update()
                .set((
                    material_meta::overrides.eq(&json),
                    material_meta::updated_at.eq(&updated_at),
                ))
                .execute(conn)?;
            Ok(next)
        })
    }

    pub fn tags(&self) -> EngineResult<Vec<TagCount>> {
        let all = self.all()?;
        let mut counts: HashMap<String, u32> = HashMap::new();
        for meta in all.values() {
            if let Some(tags) = &meta.tags {
                for tag in tags {
                    *counts.entry(tag.clone()).or_insert(0) += 1;
                }
            }
        }
        let mut list: Vec<TagCount> = counts
            .into_iter()
            .map(|(tag, count)| TagCount { tag, count })
            .collect();
        list.sort_by(|a, b| {
            b.count
                .cmp(&a.count)
                .then_with(|| a.tag.to_lowercase().cmp(&b.tag.to_lowercase()))
        });
        Ok(list)
    }

    pub fn remove(&self, material_id: &str) -> EngineResult<()> {
        self.db.with_conn(|conn| {
            diesel::delete(material_meta::table.find(material_id)).execute(conn)?;
            Ok(())
        })
    }
}
