use super::model::{ExtractionInfo, MaterialRecord};
use super::recipe_store::RecipeStore;
use super::store::MaterialStore;
use super::stored::StoredRecord;
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::valid_hex_16;
use crate::infra::time::now_iso;
use crate::normalizer::{NormalizeEmailInput, SiblingCaptureInput};
use base64::Engine;
use std::fs;
use url::Url;

const MAX_SIBLING_CAPTURE_BYTES: usize = 2 * 1024 * 1024;
const DEFAULT_SIBLING_LIMIT: usize = 2;

fn normalized_domain_of(raw_url: &str) -> Option<String> {
    let parsed = Url::parse(raw_url).ok()?;
    let host = RecipeStore::normalize_scope_key(parsed.host_str()?);
    if host.is_empty() || host == "capture.local" || host == "mail.local" {
        None
    } else {
        Some(host)
    }
}

fn is_degraded_title(title: &str, source_url: &str) -> bool {
    let cleaned = title.trim().to_ascii_lowercase();
    let stripped = cleaned.strip_prefix("www.").unwrap_or(&cleaned);
    if stripped.is_empty()
        || stripped == "untitled"
        || stripped == "(no subject)"
        || stripped == "capture.local"
    {
        return true;
    }
    normalized_domain_of(source_url).is_some_and(|host| stripped == host)
}

fn scope_kind_for(stored: &StoredRecord) -> &'static str {
    let is_mail = stored.origin == "email"
        || stored.final_url.starts_with("quire-mail://")
        || (stored.origin == "feed"
            && stored.extracted.as_ref().and_then(|e| e.kind.as_deref()) == Some("newsletter"));
    if is_mail {
        "email_sender"
    } else {
        "host"
    }
}

impl MaterialStore {
    /// Discovers up to `limit` sibling captures from the same normalized domain in the local library
    /// so `mode="recipe"` rules are automatically cross-validated across multiple articles.
    pub(super) fn find_sibling_captures(
        &self,
        exclude_id: &str,
        final_url: &str,
        limit: usize,
    ) -> Vec<SiblingCaptureInput> {
        let Some(target_domain) = normalized_domain_of(final_url) else {
            return Vec::new();
        };
        let Ok(entries) = fs::read_dir(self.dir()) else {
            return Vec::new();
        };

        let mut candidates: Vec<(String, StoredRecord)> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.len() != 21 || !name.ends_with(".json") || !valid_hex_16(&name[..16]) {
                continue;
            }
            let id = &name[..16];
            if id == exclude_id || !self.html_path(id).is_file() {
                continue;
            }
            let Ok(json_bytes) = fs::read(entry.path()) else {
                continue;
            };
            let Ok(record) = serde_json::from_slice::<StoredRecord>(&json_bytes) else {
                continue;
            };
            let same_domain = normalized_domain_of(&record.final_url).as_deref()
                == Some(target_domain.as_str())
                || normalized_domain_of(&record.url).as_deref() == Some(target_domain.as_str());
            if same_domain {
                candidates.push((record.fetched_at.clone(), record));
            }
        }

        candidates.sort_by(|a, b| b.0.cmp(&a.0));

        let mut out = Vec::new();
        for (_, rec) in candidates {
            if out.len() >= limit {
                break;
            }
            let Ok(Some(bytes)) = self.capture_bytes(&rec.id) else {
                continue;
            };
            if bytes.is_empty() || bytes.len() > MAX_SIBLING_CAPTURE_BYTES {
                continue;
            }
            let media_type = rec
                .capture
                .as_ref()
                .map(|c| c.media_type.clone())
                .unwrap_or_else(|| "text/html".into());
            out.push(SiblingCaptureInput {
                id: rec.id,
                url: rec.final_url,
                title: (!rec.title.trim().is_empty()).then_some(rec.title),
                media_type: Some(media_type),
                bytes_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            });
        }
        out
    }

    /// Inspects a material's stored raw HTML capture, returning its compact DOM skeleton,
    /// `[B0..Bn]` candidate block index, `<head>` metadata, hydration script summary,
    /// active learned recipe (if any), and available sibling sample count on the same domain.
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
        let siblings = self.find_sibling_captures(id, &stored.final_url, DEFAULT_SIBLING_LIMIT);

        if let Some(obj) = inspected.as_object_mut() {
            obj.insert("id".into(), serde_json::json!(stored.id));
            obj.insert("currentTitle".into(), serde_json::json!(stored.title));
            obj.insert("siblingSampleCount".into(), serde_json::json!(siblings.len()));
            if !siblings.is_empty() {
                let sib_meta: Vec<serde_json::Value> = siblings
                    .iter()
                    .map(|s| serde_json::json!({ "id": s.id, "url": s.url, "title": s.title }))
                    .collect();
                obj.insert("siblingSamples".into(), serde_json::Value::Array(sib_meta));
            }
            if let Some(ref ext) = stored.extraction {
                obj.insert("currentExtraction".into(), serde_json::to_value(ext)?);
            }
            if let Some(domain) = normalized_domain_of(&stored.final_url) {
                let scope_kind = scope_kind_for(&stored);
                if let Ok(active_recipes) = self.meta.recipes().list_for_scope(scope_kind, &domain)
                {
                    if let Some(first) = active_recipes.first() {
                        obj.insert(
                            "activeLearnedRecipe".into(),
                            serde_json::json!({
                                "id": first.id,
                                "status": first.status,
                                "sampleCount": first.sample_count,
                                "recipe": first.recipe,
                            }),
                        );
                    }
                }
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

    /// Dry-runs an agent extraction spec against the stored raw HTML capture (and up to 2 sibling captures
    /// from the same domain when `mode="recipe"`) without mutating the library.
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
        let is_recipe = spec.get("mode").and_then(|m| m.as_str()) == Some("recipe");
        let siblings = if is_recipe {
            self.find_sibling_captures(id, &stored.final_url, DEFAULT_SIBLING_LIMIT)
        } else {
            Vec::new()
        };
        let fallback_title = (!stored.title.trim().is_empty()).then_some(stored.title.as_str());

        self.normalizer
            .test_extraction_spec(
                &bytes,
                &stored.final_url,
                fallback_title,
                media_type,
                spec,
                &siblings,
            )
            .await
    }

    /// Commits a verified agent extraction spec in place on `id`, saving `<id>.prev.json` for one-click
    /// revert and optionally persisting reusable `mode="recipe"` rules to `RecipeStore` (automatically
    /// promoting `status` to `"verified"` when cross-validated against `>= 1` sibling capture).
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
        let is_recipe = spec.get("mode").and_then(|m| m.as_str()) == Some("recipe");
        let siblings = if is_recipe {
            self.find_sibling_captures(id, &stored.final_url, DEFAULT_SIBLING_LIMIT)
        } else {
            Vec::new()
        };
        let fallback_title = (!stored.title.trim().is_empty()).then_some(stored.title.as_str());

        let applied = self
            .normalizer
            .apply_extraction_spec(
                &bytes,
                &stored.final_url,
                fallback_title,
                &media_type,
                spec,
                &siblings,
            )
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

        let (passed_siblings, failed_siblings) = applied
            .report
            .get("siblingReports")
            .and_then(|v| v.as_array())
            .map(|arr| {
                let passed = arr
                    .iter()
                    .filter(|item| item.get("ok").and_then(|o| o.as_bool()) == Some(true))
                    .count();
                (passed, arr.len().saturating_sub(passed))
            })
            .unwrap_or((0, 0));

        let sample_count = if failed_siblings == 0 {
            1 + passed_siblings as i64
        } else {
            1
        };

        let mut report = applied.report;
        let mut saved_rule_scope: Option<String> = None;
        let mut rule_id: Option<String> = None;
        if save_domain_rule && applied.reusable_for_domain {
            if let Some(recipe_val) = applied.recipe_to_save {
                if let Some(host) = normalized_domain_of(&stored.final_url) {
                    let scope_kind = scope_kind_for(&stored);
                    if let Ok((rid, status)) = self.meta.recipes().save_recipe_with_samples(
                        scope_kind,
                        &host,
                        recipe_val,
                        sample_count,
                    ) {
                        saved_rule_scope = Some(format!("{scope_kind}:{host}"));
                        rule_id = Some(rid);
                        if let Some(rep_obj) = report.as_object_mut() {
                            rep_obj.insert("savedRuleStatus".into(), serde_json::json!(status));
                            rep_obj.insert(
                                "savedRuleSampleCount".into(),
                                serde_json::json!(sample_count),
                            );
                        }
                    }
                }
            }
        }

        if let Some(title) = applied.title.filter(|t| !t.trim().is_empty()) {
            // Never clobber a meaningful existing title (e.g. from MIME Subject or feed metadata)
            // with a degraded bare-hostname fallback.
            if !is_degraded_title(&title, &stored.final_url)
                || is_degraded_title(&stored.title, &stored.final_url)
            {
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
            provisional: false,
        });

        let saved = self.save_stored(stored)?;
        let decorated = self.decorate(&saved)?;
        Ok((decorated, saved_rule_scope, report))
    }

    /// Resets a material to the current built-in deterministic extractor by re-normalizing its stored
    /// raw HTML capture (falling back to `<id>.prev.json` only when no raw capture is stored on disk).
    pub async fn revert_material_extraction(&self, id: &str) -> EngineResult<MaterialRecord> {
        let mut stored = self.require_stored(id)?;
        let prev_path = self.prev_snapshot_path(id);

        if let Some(bytes) = self.capture_bytes(id)? {
            let is_mail = scope_kind_for(&stored) == "email_sender";
            if is_mail {
                let clean_title = if is_degraded_title(&stored.title, &stored.final_url) {
                    stored
                        .item_meta
                        .as_ref()
                        .and_then(|m| m.title.clone())
                        .filter(|t| !t.trim().is_empty())
                        .unwrap_or_else(|| stored.title.clone())
                } else {
                    stored.title.clone()
                };
                if let Ok(normalized) = self
                    .normalizer
                    .normalize_email(NormalizeEmailInput {
                        html: Some(String::from_utf8_lossy(&bytes).into_owned()),
                        text: None,
                        title: clean_title.clone(),
                        base_url: Some(stored.final_url.clone()),
                        learned_recipes: None,
                    })
                    .await
                {
                    if normalized.reader.is_some()
                        || normalized
                            .markdown
                            .as_deref()
                            .is_some_and(|m| !m.trim().is_empty())
                    {
                        if normalized
                            .extraction
                            .as_ref()
                            .is_some_and(|e| e.origin == "platform_adapter")
                        {
                            if let Some(domain) = normalized_domain_of(&stored.final_url) {
                                let _ = self.meta.recipes().delete_for_domain(&domain);
                            }
                        }
                        stored.title = clean_title;
                        if let Some(ref mut ext_meta) = stored.extracted {
                            ext_meta.title = Some(stored.title.clone());
                        }
                        stored.reader = normalized.reader;
                        stored.markdown = normalized.markdown;
                        stored.plain = normalized.plain;
                        stored.reading_minutes = normalized.reading_minutes.max(1);
                        if let Some(lang) = normalized.lang {
                            stored.lang = Some(lang);
                        }
                        stored.quality = normalized.quality;
                        stored.problems = normalized.problems;
                        stored.extraction = normalized.extraction.map(|mut ext| {
                            ext.has_previous = false;
                            ext.provisional = false;
                            ext
                        });
                        let saved = self.save_stored(stored)?;
                        let _ = fs::remove_file(&prev_path);
                        return self.decorate(&saved);
                    }
                }
            } else {
                let media_type = stored
                    .capture
                    .as_ref()
                    .map(|c| c.media_type.clone())
                    .unwrap_or_else(|| "text/html".into());
                if let Ok(normalized) = self
                    .normalizer
                    .normalize_html(
                        &bytes,
                        &media_type,
                        &stored.final_url,
                        &stored.origin,
                        &stored.fetched_at,
                        stored.item_meta.as_ref(),
                    )
                    .await
                {
                    if normalized
                        .extraction
                        .as_ref()
                        .is_some_and(|e| e.origin == "platform_adapter")
                    {
                        if let Some(domain) = normalized_domain_of(&stored.final_url) {
                            let _ = self.meta.recipes().delete_for_domain(&domain);
                        }
                    }
                    if !normalized.title.trim().is_empty()
                        && (!is_degraded_title(&normalized.title, &stored.final_url)
                            || is_degraded_title(&stored.title, &stored.final_url))
                    {
                        stored.title = normalized.title;
                        if let Some(ref mut ext_meta) = stored.extracted {
                            ext_meta.title = Some(stored.title.clone());
                        }
                    }
                    stored.byline = normalized.byline;
                    stored.published_at = normalized.published_at;
                    stored.lang = normalized.lang;
                    stored.dir = normalized.dir;
                    stored.reader = normalized.reader;
                    stored.markdown = normalized.markdown;
                    stored.plain = normalized.plain;
                    stored.reading_minutes = normalized.reading_minutes.max(1);
                    stored.quality = normalized.quality;
                    stored.problems = normalized.problems;
                    stored.extraction = normalized.extraction.map(|mut ext| {
                        ext.has_previous = false;
                        ext.provisional = false;
                        ext
                    });
                    let saved = self.save_stored(stored)?;
                    let _ = fs::remove_file(&prev_path);
                    return self.decorate(&saved);
                }
            }
        }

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
