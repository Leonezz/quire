use super::model::{
    ContentNormalizationQuality, ExtractionInfo, MaterialRecord, NormalizationProblem,
    ReaderPayload,
};
use super::recipe_store::RecipeStore;
use super::store::MaterialStore;
use super::stored::StoredRecord;
use crate::error::{EngineError, EngineResult};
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
            let Some(id) = super::store::record_id(&name) else {
                continue;
            };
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
            obj.insert(
                "siblingSampleCount".into(),
                serde_json::json!(siblings.len()),
            );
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
                id,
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
                id,
                &bytes,
                &stored.final_url,
                fallback_title,
                &media_type,
                spec,
                &siblings,
            )
            .await?;
        if !applied.ok {
            return Err(EngineError::validation(applied.error.unwrap_or_else(
                || "Agent extraction spec failed validation.".into(),
            )));
        }

        ReaderPayload::require_body(applied.reader.as_ref())?;
        // Preserve the original pre-agent snapshot once so repeated agent refinements still revert to the baseline.
        let prev_path = self.prev_snapshot_path(id);
        if !prev_path.is_file() {
            fs::create_dir_all(self.dir())?;
            super::store::atomic_write(&prev_path, &serde_json::to_vec(&stored)?)?;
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

    /// Re-runs the deterministic pipeline (built-in platform contracts and, when `with_learned`, the
    /// domain's learned recipes) over the stored raw capture. Only an absent source returns
    /// `None`. A failed extraction must not silently restore an unrelated snapshot.
    async fn renormalize_capture(
        &self,
        stored: &StoredRecord,
        with_learned: bool,
    ) -> EngineResult<Option<Renormalized>> {
        let scope_kind = scope_kind_for(stored);
        let learned_rows = if with_learned {
            normalized_domain_of(&stored.final_url)
                .and_then(|domain| self.meta.recipes().list_for_scope(scope_kind, &domain).ok())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let learned_values: Vec<serde_json::Value> =
            learned_rows.iter().map(|r| r.recipe.clone()).collect();
        let provisional_of = |ext: &mut ExtractionInfo| {
            ext.has_previous = false;
            ext.provisional = ext.origin == "learned_recipe"
                && ext
                    .key
                    .as_ref()
                    .and_then(|key| learned_rows.iter().find(|r| &r.id == key))
                    .is_some_and(|row| row.is_provisional());
        };

        if scope_kind == "email_sender" {
            let title = if is_degraded_title(&stored.title, &stored.final_url) {
                stored
                    .item_meta
                    .as_ref()
                    .and_then(|m| m.title.clone())
                    .filter(|t| !t.trim().is_empty())
                    .unwrap_or_else(|| stored.title.clone())
            } else {
                stored.title.clone()
            };
            let archived = crate::domains::mail::read_archived_email_for_material(
                self.meta.db(),
                &stored.id,
            )?;
            let mut input = NormalizeEmailInput {
                title: title.clone(),
                base_url: Some(stored.final_url.clone()),
                learned_recipes: (!learned_values.is_empty()).then_some(learned_values),
                ..Default::default()
            };
            if let Some((item_id, mail)) = archived {
                // The MIME body, alternative and CID bindings belong to one message.
                input.source_id = Some(item_id);
                input.html = mail.html;
                input.text = mail.text;
                input.inline_parts = mail.inline_parts;
                input.inline_part_issues = mail.inline_part_issues;
            } else if let Some(bytes) = self.capture_bytes(&stored.id)? {
                input.source_id = Some(stored.id.clone());
                input.html = Some(String::from_utf8_lossy(&bytes).into_owned());
            } else {
                return Ok(None);
            }
            let normalized = self.normalizer.normalize_email(input).await?;
            ReaderPayload::require_body(normalized.reader.as_ref())?;
            let normalized_title = normalized.title.filter(|t| !t.trim().is_empty()).unwrap_or(title);
            return Ok(Some(Renormalized {
                title: Some(normalized_title),
                force_title: true,
                web_url: normalized.web_url,
                byline: None,
                published_at: None,
                dir: None,
                replace_attribution: false,
                lang: normalized.lang,
                reader: normalized.reader,
                markdown: normalized.markdown,
                plain: normalized.plain,
                reading_minutes: normalized.reading_minutes,
                quality: normalized.quality,
                problems: normalized.problems,
                extraction: normalized.extraction.map(|mut ext| {
                    provisional_of(&mut ext);
                    ext
                }),
            }));
        }

        let Some(bytes) = self.capture_bytes(&stored.id)? else {
            return Ok(None);
        };
        let media_type = stored
            .capture
            .as_ref()
            .map(|c| c.media_type.clone())
            .unwrap_or_else(|| "text/html".into());
        let normalized = self
            .normalizer
            .normalize_html_with_recipes(
                &stored.id,
                &bytes,
                &media_type,
                &stored.final_url,
                &stored.origin,
                &stored.fetched_at,
                stored.item_meta.as_ref(),
                &learned_values,
            )
            .await?;
        ReaderPayload::require_body(normalized.reader.as_ref())?;
        Ok(Some(Renormalized {
            title: Some(normalized.title).filter(|t| !t.trim().is_empty()),
            force_title: false,
            web_url: None,
            byline: normalized.byline,
            published_at: normalized.published_at,
            dir: normalized.dir,
            replace_attribution: true,
            lang: normalized.lang,
            reader: normalized.reader,
            markdown: normalized.markdown,
            plain: normalized.plain,
            reading_minutes: normalized.reading_minutes,
            quality: normalized.quality,
            problems: normalized.problems,
            extraction: normalized.extraction.map(|mut ext| {
                provisional_of(&mut ext);
                ext
            }),
        }))
    }

    /// Brings a stale material up to the current deterministic pipeline before anyone reaches for the
    /// agent: a record extracted by an older build (degraded, generic, or a provisional rule) is
    /// re-normalized from its stored capture and saved only when the result is strictly better.
    /// Agent-made extractions and rebuilt materials are never touched.
    pub async fn refresh_material_extraction(&self, id: &str) -> EngineResult<MaterialRecord> {
        let mut stored = self.require_stored(id)?;
        let agent_made = stored.origin == "agent"
            || stored.rebuilt_as.is_some()
            || stored
                .extraction
                .as_ref()
                .is_some_and(|e| e.origin.starts_with("agent_"));
        if agent_made || super::stored::has_empty_body(&stored) {
            return self.decorate(&stored);
        }
        let Some(candidate) = self.renormalize_capture(&stored, true).await? else {
            return self.decorate(&stored);
        };
        let before = extraction_rank(stored.extraction.as_ref(), &stored.quality);
        let after = extraction_rank(candidate.extraction.as_ref(), &candidate.quality);
        if after <= before {
            return self.decorate(&stored);
        }
        apply_renormalized(&mut stored, candidate);
        let saved = self.save_stored(stored)?;
        self.decorate(&saved)
    }

    /// Re-extract from the original MIME message or HTML capture. A previous
    /// document is eligible only if neither kind of source is available.
    pub async fn revert_material_extraction(&self, id: &str) -> EngineResult<MaterialRecord> {
        let mut stored = self.require_stored(id)?;
        let prev_path = self.prev_snapshot_path(id);

        if let Some(candidate) = self.renormalize_capture(&stored, false).await? {
            if candidate
                .extraction
                .as_ref()
                .is_some_and(|e| e.origin == "platform_adapter")
            {
                if let Some(domain) = normalized_domain_of(&stored.final_url) {
                    let _ = self.meta.recipes().delete_for_domain(&domain);
                }
            }
            apply_renormalized(&mut stored, candidate);
            let saved = self.save_stored(stored)?;
            let _ = fs::remove_file(&prev_path);
            return self.decorate(&saved);
        }

        let Some(bytes) = self.read_optional(&prev_path)? else {
            return Err(EngineError::coded(
                "CONTENT_DOCUMENT_MISSING",
                "No archived source or previous extraction is available. Re-import the original.",
            ));
        };
        let mut previous: StoredRecord = serde_json::from_slice(&bytes)?;
        if previous.id != id {
            return Err(EngineError::validation("Mismatched previous extraction."));
        }
        ReaderPayload::require_body(previous.reader.as_ref())?;
        if let Some(ref mut ext) = previous.extraction {
            ext.has_previous = false;
        }
        let saved = self.save_stored(previous)?;
        let _ = fs::remove_file(&prev_path);
        self.decorate(&saved)
    }
}

/// A deterministic re-normalization of a stored capture, ready to apply onto its record.
struct Renormalized {
    title: Option<String>,
    /// Email: the producer-normalized or subject-derived title always wins. Web: only replace a degraded title.
    force_title: bool,
    /// Email: clean canonical web URL extracted from the body (replaces `quire-mail://` or tracking links).
    web_url: Option<String>,
    byline: Option<String>,
    published_at: Option<String>,
    dir: Option<String>,
    /// Web pages re-derive byline/date/direction from the page; emails keep the MIME headers' values.
    replace_attribution: bool,
    lang: Option<String>,
    reader: Option<ReaderPayload>,
    markdown: Option<String>,
    plain: Option<String>,
    reading_minutes: u32,
    quality: ContentNormalizationQuality,
    problems: Vec<NormalizationProblem>,
    extraction: Option<ExtractionInfo>,
}

fn apply_renormalized(stored: &mut StoredRecord, r: Renormalized) {
    if let Some(title) = r.title {
        let replace = r.force_title
            || !is_degraded_title(&title, &stored.final_url)
            || is_degraded_title(&stored.title, &stored.final_url);
        if replace {
            stored.title = title;
            if let Some(ref mut ext_meta) = stored.extracted {
                ext_meta.title = Some(stored.title.clone());
            }
            if r.force_title {
                if let Some(ref mut item_meta) = stored.item_meta {
                    item_meta.title = Some(stored.title.clone());
                }
            }
        }
    }
    if let Some(clean_url) = r.web_url {
        let lower_current = stored.final_url.to_ascii_lowercase();
        let is_tracking_or_mail = lower_current.starts_with("quire-mail://")
            || lower_current.contains("convertkit-mail")
            || lower_current.contains("link.mail.beehiiv.com");
        if is_tracking_or_mail && clean_url != stored.final_url {
            let old_url = stored.final_url.clone();
            let aliases = stored.aliases.get_or_insert_with(Vec::new);
            if !aliases.iter().any(|a| a == &old_url) {
                aliases.push(old_url);
            }
            stored.final_url = clean_url.clone();
            if let Some(ref mut ext_meta) = stored.extracted {
                ext_meta.url = Some(clean_url.clone());
            }
            if let Some(ref mut item_meta) = stored.item_meta {
                item_meta.url = Some(clean_url);
            }
        }
    }
    if r.replace_attribution {
        stored.byline = r.byline;
        stored.published_at = r.published_at;
        stored.dir = r.dir;
        stored.lang = r.lang;
    } else if let Some(lang) = r.lang {
        stored.lang = Some(lang);
    }
    stored.reader = r.reader;
    stored.markdown = r.markdown;
    stored.plain = r.plain;
    stored.reading_minutes = r.reading_minutes.max(1);
    stored.quality = r.quality;
    stored.problems = r.problems;
    stored.extraction = r.extraction;
}

/// How much of the reading is guaranteed by a deterministic contract: degraded < generic <
/// provisional learned rule < verified learned rule < built-in platform contract.
fn extraction_rank(ext: Option<&ExtractionInfo>, quality: &ContentNormalizationQuality) -> u8 {
    if quality.safety == "degraded_plaintext" {
        return 0;
    }
    match ext {
        Some(e) if e.origin == "platform_adapter" => 4,
        Some(e) if e.origin == "learned_recipe" && !e.provisional => 3,
        Some(e) if e.origin == "learned_recipe" => 2,
        _ => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ext(origin: &str, provisional: bool) -> ExtractionInfo {
        ExtractionInfo {
            origin: origin.into(),
            key: None,
            updated_at: None,
            has_previous: false,
            provisional,
        }
    }

    #[test]
    fn ranks_deterministic_contracts_above_generic_and_degraded_extractions() {
        let safe = ContentNormalizationQuality::default();
        let degraded = ContentNormalizationQuality {
            safety: "degraded_plaintext".into(),
            ..ContentNormalizationQuality::default()
        };
        let platform = extraction_rank(Some(&ext("platform_adapter", false)), &safe);
        let verified = extraction_rank(Some(&ext("learned_recipe", false)), &safe);
        let provisional = extraction_rank(Some(&ext("learned_recipe", true)), &safe);
        let generic = extraction_rank(Some(&ext("generic_fallback", false)), &safe);
        let legacy = extraction_rank(None, &safe);
        let broken = extraction_rank(None, &degraded);
        assert!(platform > verified && verified > provisional && provisional > generic);
        assert_eq!(generic, legacy);
        assert!(generic > broken);
        // A degraded result never outranks anything, whatever it claims.
        assert_eq!(extraction_rank(Some(&ext("platform_adapter", false)), &degraded), broken);
    }

    #[test]
    fn upgrades_beehiiv_tracking_url_when_applying_renormalized_email() {
        let tracking = "https://link.mail.beehiiv.com/ss/c/u001.abc/h0/def";
        let canonical = "https://www.theembeddedrustacean.com/p/the-embedded-rustacean-issue-87";
        let mut stored = StoredRecord {
            id: "0123456789abcdef".into(),
            url: tracking.into(),
            final_url: tracking.into(),
            title: "The Embedded Rustacean Issue #87".into(),
            byline: None,
            published_at: Some("2026-12-18T11:31:56Z".into()),
            fetched_at: "2026-12-18T12:00:00Z".into(),
            reading_minutes: 5,
            origin: "email".into(),
            media_type: "text/html".into(),
            quality: ContentNormalizationQuality::default(),
            lineage: None,
            rebuilt_as: None,
            artifact: None,
            extraction: None,
            aliases: None,
            canonical_url: None,
            pdf: None,
            media: None,
            capture: None,
            arxiv_version: None,
            extracted: Some(crate::domains::materials::model::MaterialMeta {
                url: Some(tracking.into()),
                ..Default::default()
            }),
            item_meta: Some(crate::domains::materials::model::MaterialMeta {
                url: Some(tracking.into()),
                ..Default::default()
            }),
            views: None,
            primary_view: None,
            lang: None,
            dir: None,
            reader: None,
            markdown: None,
            plain: None,
            time_anchors: None,
            problems: Vec::new(),
            artifact_source: None,
        };
        apply_renormalized(
            &mut stored,
            Renormalized {
                title: Some("The Embedded Rustacean Issue #87".into()),
                force_title: true,
                web_url: Some(canonical.into()),
                byline: None,
                published_at: None,
                dir: None,
                replace_attribution: false,
                lang: Some("en".into()),
                reader: Some(ReaderPayload::test_text("body")),
                markdown: Some("body".into()),
                plain: Some("body".into()),
                reading_minutes: 4,
                quality: ContentNormalizationQuality::default(),
                problems: Vec::new(),
                extraction: Some(ext("platform_adapter", false)),
            },
        );
        assert_eq!(stored.final_url, canonical);
        assert_eq!(stored.extracted.as_ref().and_then(|m| m.url.as_deref()), Some(canonical));
        assert_eq!(stored.item_meta.as_ref().and_then(|m| m.url.as_deref()), Some(canonical));
        assert_eq!(stored.aliases, Some(vec![tracking.to_string()]));
    }
}
