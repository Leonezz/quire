use super::model::{ExtractionInfo, MaterialRecord};
use super::store::MaterialStore;
use super::stored::{is_bare_url_host, StoredRecord};
use crate::error::{EngineError, EngineResult};
use crate::infra::time::now_iso;
use std::fs;
use url::Url;

impl MaterialStore {
    /// Inspects a material's stored raw HTML capture, returning its compact DOM skeleton,
    /// `[B0..Bn]` candidate block index, `<head>` metadata, and hydration script summary.
    pub async fn inspect_material_capture(&self, id: &str) -> EngineResult<serde_json::Value> {
        let stored = self.require_stored(id)?;
        let bytes = self.capture_bytes(id)?.ok_or_else(|| {
            EngineError::validation(format!(
                "Material {id} ({}) has no stored HTML capture to inspect.",
                stored.title
            ))
        })?;
        let mut inspected = self
            .normalizer
            .inspect_capture(&bytes, &stored.final_url)
            .await?;
        if let Some(obj) = inspected.as_object_mut() {
            obj.insert("id".into(), serde_json::json!(stored.id));
            obj.insert("currentTitle".into(), serde_json::json!(stored.title));
            if let Some(ref ext) = stored.extraction {
                obj.insert("currentExtraction".into(), serde_json::to_value(ext)?);
            }
            if !stored.problems.is_empty() {
                obj.insert(
                    "currentProblems".into(),
                    serde_json::to_value(&stored.problems)?,
                );
            }
        }
        Ok(inspected)
    }

    /// Dry-runs an agent extraction spec against the stored raw HTML capture without mutating the library.
    pub async fn test_material_extraction(
        &self,
        id: &str,
        spec: &serde_json::Value,
    ) -> EngineResult<serde_json::Value> {
        let stored = self.require_stored(id)?;
        let bytes = self.capture_bytes(id)?.ok_or_else(|| {
            EngineError::validation(format!(
                "Material {id} ({}) has no stored HTML capture to test against.",
                stored.title
            ))
        })?;
        let media_type = stored
            .capture
            .as_ref()
            .map(|c| c.media_type.as_str())
            .unwrap_or("text/html");
        self.normalizer
            .test_extraction_spec(&bytes, &stored.final_url, media_type, spec)
            .await
    }

    /// Commits a verified agent extraction spec in place on `id`, saving `<id>.prev.json` for one-click
    /// revert and optionally persisting reusable `mode="recipe"` rules to `RecipeStore` for the host/sender.
    pub async fn commit_material_extraction(
        &self,
        id: &str,
        spec: &serde_json::Value,
        save_domain_rule: bool,
    ) -> EngineResult<(MaterialRecord, Option<String>, serde_json::Value)> {
        let mut stored = self.require_stored(id)?;
        let bytes = self.capture_bytes(id)?.ok_or_else(|| {
            EngineError::validation(format!(
                "Material {id} ({}) has no stored HTML capture to extract from.",
                stored.title
            ))
        })?;
        let media_type = stored
            .capture
            .as_ref()
            .map(|c| c.media_type.as_str())
            .unwrap_or("text/html")
            .to_string();

        let applied = self
            .normalizer
            .apply_extraction_spec(&bytes, &stored.final_url, &media_type, spec)
            .await?;
        if !applied.ok {
            return Err(EngineError::validation(
                applied
                    .error
                    .unwrap_or_else(|| "Agent extraction spec failed validation.".into()),
            ));
        }

        // Preserve the original pre-agent snapshot once so repeated agent refinements still revert to the baseline.
        let prev_path = self.prev_snapshot_path(id);
        if !prev_path.is_file() {
            fs::create_dir_all(self.dir())?;
            fs::write(&prev_path, serde_json::to_string(&stored)?)?;
        }

        let mut saved_rule_scope: Option<String> = None;
        let mut rule_id: Option<String> = None;
        if save_domain_rule && applied.reusable_for_domain {
            if let Some(recipe_val) = applied.recipe_to_save {
                let parsed = Url::parse(&stored.final_url).ok();
                let is_mail = stored.origin == "email"
                    || stored.final_url.starts_with("quire-mail://")
                    || (stored.origin == "feed"
                        && stored.extracted.as_ref().and_then(|e| e.kind.as_deref())
                            == Some("newsletter"));
                if let Some(host) = parsed.as_ref().and_then(|u| u.host_str()) {
                    let scope_kind = if is_mail { "email_sender" } else { "host" };
                    if let Ok(rid) = self.meta.recipes().save_recipe(scope_kind, host, recipe_val) {
                        saved_rule_scope = Some(format!("{scope_kind}:{host}"));
                        rule_id = Some(rid);
                    }
                }
            }
        }

        if let Some(title) = applied.title.filter(|t| !t.trim().is_empty()) {
            let clobbers_real_title = is_bare_url_host(&title, &[&stored.final_url, &stored.url])
                && !stored.title.trim().is_empty()
                && !is_bare_url_host(&stored.title, &[&stored.final_url, &stored.url]);
            if !clobbers_real_title {
                stored.title = title;
                if let Some(ref mut ext_meta) = stored.extracted {
                    ext_meta.title = Some(stored.title.clone());
                }
            }
        }
        if let Some(byline) = applied.byline.filter(|b| !b.trim().is_empty()) {
            stored.byline = Some(byline);
        }
        if let Some(pub_at) = applied.published_at.filter(|p| !p.trim().is_empty()) {
            stored.published_at = Some(pub_at);
        }
        if let Some(lang) = applied.lang {
            stored.lang = Some(lang);
        }
        if let Some(dir) = applied.dir {
            stored.dir = Some(dir);
        }

        stored.reader = applied.reader;
        stored.markdown = applied.markdown;
        stored.plain = applied.plain;
        stored.reading_minutes = applied.reading_minutes.max(1);
        stored.quality = applied.quality;
        stored.problems = applied.problems;
        stored.rebuilt_as = None;
        stored.views = None;
        stored.extraction = Some(ExtractionInfo {
            origin: applied.origin.unwrap_or_else(|| "agent_recipe".into()),
            key: rule_id.or(saved_rule_scope.clone()),
            updated_at: Some(now_iso()),
            has_previous: true,
        });

        let saved = self.save_stored(stored)?;
        let decorated = self.decorate(&saved)?;
        Ok((decorated, saved_rule_scope, applied.report))
    }

    /// Restores a material's pre-agent extraction from `<id>.prev.json`.
    pub fn revert_material_extraction(&self, id: &str) -> EngineResult<MaterialRecord> {
        let _ = self.require_stored(id)?;
        let prev_path = self.prev_snapshot_path(id);
        let Some(bytes) = self.read_optional(&prev_path)? else {
            return Err(EngineError::validation(format!(
                "Material {id} has no previous extraction snapshot to revert to."
            )));
        };
        let mut previous: StoredRecord = serde_json::from_slice(&bytes)?;
        if let Some(ref mut ext) = previous.extraction {
            ext.has_previous = false;
        }
        let saved = self.save_stored(previous)?;
        let _ = fs::remove_file(&prev_path);
        self.decorate(&saved)
    }
}
