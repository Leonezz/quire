use super::model::{is_material_view_id, Annotation};
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::valid_hex_16;
use crate::infra::time::now_iso;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::PathBuf;

#[derive(Clone)]
pub struct AnnotationStore {
    root: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct AnnotationFile {
    annotations: Vec<Annotation>,
}

/// Stable newest-first ordering, including highlights saved in the same millisecond.
type Cursor = (String, String, String);

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AnnotationQuery {
    pub query: String,
    /// Matching titles are already available in the renderer's library summaries.
    pub title_matches: HashSet<String>,
    pub before: Option<Cursor>,
    pub limit: Option<usize>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationPage {
    pub annotations: Vec<Annotation>,
    pub total: usize,
    pub has_more: bool,
    pub skipped_files: usize,
}

// The host validates the entire locator against its projection. At the storage
// boundary also prevent attaching a valid selection to a different record.
fn validate_anchor(input: &Annotation) -> EngineResult<()> {
    let invalid = || EngineError::code("ANNOTATION_INVALID_LOCATOR");
    let view = input.view.as_deref().ok_or_else(invalid)?;
    if view == "pdf" {
        if !input.locator.starts_with("pdf-regions:v1:")
            && !input.locator.starts_with("pdf-region:v1:")
        {
            return Err(invalid());
        }
    } else {
        let loc: serde_json::Value = serde_json::from_str(&input.locator).map_err(|_| invalid())?;
        let owner = &loc["context"]["owner"];
        if loc["schema"] != "content.locator.v1"
            || owner["kind"] != "material"
            || owner["materialId"].as_str() != Some(&input.material_id)
            || owner["view"] != view
            || loc["quote"]["exact"].as_str() != Some(&input.quote)
            || input.quote.trim().is_empty()
            || !loc["context"]["documentId"].as_str().is_some_and(|s| !s.is_empty())
            || !loc["context"]["revision"].as_str().is_some_and(|s| !s.is_empty())
            || !loc["targets"].as_array().is_some_and(|targets| !targets.is_empty() && targets.iter().all(|target| {
                let range = &target["range"];
                target["node"].as_str().is_some_and(|s| !s.is_empty())
                    && range["unit"] == "scalar"
                    && matches!((range["start"].as_u64(), range["end"].as_u64()), (Some(start), Some(end)) if start < end)
            }))
        {
            return Err(invalid());
        }
    }
    match (input.time_range, input.media_clock.as_deref()) {
        (None, None) => Ok(()),
        (Some([start, end]), Some(clock))
            if view != "pdf"
                && start.is_finite()
                && end.is_finite()
                && start >= 0.0
                && start < end
                && clock.strip_prefix("m.").is_some_and(|key| {
                    key.len() == 64 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                }) =>
        {
            Ok(())
        }
        _ => Err(EngineError::code("ANNOTATION_INVALID_TIME")),
    }
}

impl AnnotationStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn dir(&self) -> PathBuf {
        self.root.join("annotations")
    }

    fn path(&self, material_id: &str) -> PathBuf {
        self.dir().join(format!("{material_id}.json"))
    }

    pub fn list(&self, material_id: &str) -> EngineResult<Vec<Annotation>> {
        if !valid_hex_16(material_id) {
            return Err(EngineError::code("ANNOTATION_INVALID_MATERIAL"));
        }
        match fs::read_to_string(self.path(material_id)) {
            Ok(raw) => {
                let parsed: AnnotationFile = serde_json::from_str(&raw)?;
                Ok(parsed.annotations)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(EngineError::Io(e)),
        }
    }

    /// Scan only materials that have notes. Keep at most one page of matches in
    /// memory alongside the file being read, even when the library is large.
    pub fn query(&self, filter: AnnotationQuery) -> EngineResult<AnnotationPage> {
        let files = match fs::read_dir(self.dir()) {
            Ok(files) => files,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(AnnotationPage::default())
            }
            Err(e) => return Err(e.into()),
        };
        let limit = filter.limit.unwrap_or(100).min(200);
        let needle = filter.query.trim().to_lowercase();
        let mut page = AnnotationPage::default();
        let mut newest = BTreeMap::new();
        for entry in files {
            let Ok(entry) = entry else {
                page.skipped_files += 1;
                continue;
            };
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(super::store::record_id) else {
                continue;
            };
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                page.skipped_files += 1;
                continue;
            }
            let Ok(notes) = self.list(id) else {
                page.skipped_files += 1;
                continue;
            };
            if notes
                .iter()
                .any(|a| a.material_id != id || !valid_hex_16(&a.id))
            {
                page.skipped_files += 1;
                continue;
            }
            let all = needle.is_empty() || filter.title_matches.contains(id);
            for annotation in notes {
                if !all
                    && !annotation.quote.to_lowercase().contains(&needle)
                    && !annotation
                        .note
                        .as_deref()
                        .is_some_and(|note| note.to_lowercase().contains(&needle))
                {
                    continue;
                }
                page.total += 1;
                if limit == 0 {
                    page.has_more = true;
                    continue;
                }
                let key = (
                    annotation.updated_at.clone(),
                    annotation.material_id.clone(),
                    annotation.id.clone(),
                );
                if filter.before.as_ref().is_some_and(|before| key >= *before) {
                    continue;
                }
                newest.insert(key, annotation);
                if newest.len() > limit {
                    newest.pop_first();
                    page.has_more = true;
                }
            }
        }
        page.annotations = newest.into_values().rev().collect();
        Ok(page)
    }

    pub fn save(&self, mut input: Annotation) -> EngineResult<Annotation> {
        if !valid_hex_16(&input.material_id) || !valid_hex_16(&input.id) {
            return Err(EngineError::code("ANNOTATION_INVALID_ID"));
        }
        if let Some(v) = &input.view {
            if !is_material_view_id(v) {
                return Err(EngineError::code("ANNOTATION_INVALID_VIEW"));
            }
        }
        if input.locator.is_empty() || input.locator.chars().count() > 20_000 {
            return Err(EngineError::code("ANNOTATION_INVALID_LOCATOR"));
        }
        if input.quote.chars().count() > 20_000
            || input.note.as_deref().unwrap_or("").chars().count() > 20_000
        {
            return Err(EngineError::code("ANNOTATION_INVALID_TEXT"));
        }
        let mut existing = self.list(&input.material_id)?;
        let now = now_iso();
        let prev_idx = existing.iter().position(|a| a.id == input.id);
        // A note can still be edited when its original passage is unavailable.
        // Never reinterpret or rewrite the stored anchor on a note-only edit.
        let unchanged = prev_idx.is_some_and(|i| {
            let prev = &existing[i];
            prev.material_id == input.material_id
                && prev.view == input.view
                && prev.locator == input.locator
                && prev.quote == input.quote
                && prev.time_range == input.time_range
                && prev.media_clock == input.media_clock
        });
        if !unchanged {
            validate_anchor(&input)?;
        }
        if prev_idx.is_none() && existing.len() >= 2_000 {
            return Err(EngineError::code("ANNOTATION_LIMIT"));
        }
        input.created_at = prev_idx
            .map(|i| existing[i].created_at.clone())
            .unwrap_or_else(|| now.clone());
        input.updated_at = now;
        if let Some(i) = prev_idx {
            existing[i] = input.clone();
        } else {
            existing.push(input.clone());
        }
        self.write(&input.material_id, &existing)?;
        Ok(input)
    }

    pub fn delete(&self, material_id: &str, id: &str) -> EngineResult<()> {
        let existing = self.list(material_id)?;
        let next: Vec<Annotation> = existing.into_iter().filter(|a| a.id != id).collect();
        if next.is_empty() {
            return self.delete_all(material_id);
        }
        self.write(material_id, &next)
    }

    pub fn delete_all(&self, material_id: &str) -> EngineResult<()> {
        if !valid_hex_16(material_id) {
            return Err(EngineError::code("ANNOTATION_INVALID_MATERIAL"));
        }
        match fs::remove_file(self.path(material_id)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(EngineError::Io(e)),
        }
    }

    fn write(&self, material_id: &str, annotations: &[Annotation]) -> EngineResult<()> {
        fs::create_dir_all(self.dir())?;
        let json = serde_json::to_string_pretty(&AnnotationFile {
            annotations: annotations.to_vec(),
        })?;
        super::store::atomic_write(&self.path(material_id), json.as_bytes())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(material_id: &str) -> Annotation {
        Annotation {
            id: "0123456789abcdef".into(),
            material_id: material_id.into(),
            locator: serde_json::json!({
                "schema": "content.locator.v1",
                "context": {"owner": {"kind":"material","materialId":material_id,"view":"web"}, "documentId":"doc","revision":"rev"},
                "targets": [{"node":"node","range":{"unit":"scalar","start":0,"end":5}}],
                "quote":{"exact":"hello","prefix":"","suffix":""}
            }).to_string(),
            quote: "hello".into(),
            note: Some("note".into()),
            kind: "highlight".into(),
            view: Some("web".into()),
            time_range: None,
            media_clock: None,
            color: "#ffd400".into(),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn selections_bind_the_material_view_and_quote_without_blocking_unplaced_note_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let store = AnnotationStore::new(tmp.path());
        let original = sample("fedcba9876543210");
        for mut changed in [
            Annotation {
                material_id: "1111111111111111".into(),
                ..original.clone()
            },
            Annotation {
                view: Some("transcript".into()),
                ..original.clone()
            },
            Annotation {
                quote: "someone else".into(),
                ..original.clone()
            },
            Annotation {
                locator: original.locator.replace("scalar", "utf16"),
                ..original.clone()
            },
            Annotation {
                locator: "unavailable".into(),
                ..original.clone()
            },
        ] {
            let err = store.save(changed.clone()).unwrap_err();
            assert_eq!(err.code_or(""), "ANNOTATION_INVALID_LOCATOR");
            store
                .write(&changed.material_id, &[changed.clone()])
                .unwrap();
            changed.note = Some("edited without changing the location".into());
            assert_eq!(
                store.save(changed.clone()).unwrap().locator,
                changed.locator
            );
            store.delete_all(&changed.material_id).unwrap();
        }
        let mut pdf = original;
        pdf.view = Some("pdf".into());
        pdf.locator = "pdf-regions:v1:1:0,0,0.4,0.2".into();
        store.save(pdf).unwrap();
    }

    #[test]
    fn recording_time_and_clock_are_stored_together_or_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let store = AnnotationStore::new(tmp.path());
        let mut annotation = sample("fedcba9876543210");
        let clock = Some(format!("m.{}", "a".repeat(64)));
        for (range, key) in [
            (None, clock.clone()),
            (Some([0.0, 1.0]), None),
            (Some([0.0, 1.0]), Some("m.short".into())),
            (Some([f64::NAN, 1.0]), clock.clone()),
            (Some([0.0, f64::INFINITY]), clock.clone()),
            (Some([-1.0, 1.0]), clock.clone()),
            (Some([1.0, 1.0]), clock.clone()),
            (Some([4.0, 1.0]), clock.clone()),
        ] {
            annotation.time_range = range;
            annotation.media_clock = key;
            let err = store.save(annotation.clone()).unwrap_err();
            assert_eq!(err.code_or(""), "ANNOTATION_INVALID_TIME");
        }
        assert!(store.list(&annotation.material_id).unwrap().is_empty());
        annotation.media_clock = clock.clone();
        annotation.time_range = Some([0.0, 1.25]);
        let saved = store.save(annotation).unwrap();
        assert_eq!(
            serde_json::to_value(&saved).unwrap()["mediaClock"].as_str(),
            clock.as_deref()
        );
        assert_eq!(store.list(&saved.material_id).unwrap(), vec![saved]);
    }

    #[test]
    fn annotations_crud_roundtrips() {
        let tmp = tempfile::tempdir().unwrap();
        let store = AnnotationStore::new(tmp.path());
        let saved = store.save(sample("fedcba9876543210")).unwrap();
        assert!(!saved.created_at.is_empty());
        assert_eq!(store.list("fedcba9876543210").unwrap().len(), 1);
        store
            .delete("fedcba9876543210", "0123456789abcdef")
            .unwrap();
        assert_eq!(store.list("fedcba9876543210").unwrap().len(), 0);
    }

    #[test]
    fn query_skips_unreadable_and_misfiled_notes_and_searches_older_passages() {
        let tmp = tempfile::tempdir().unwrap();
        let store = AnnotationStore::new(tmp.path());
        assert_eq!(store.query(Default::default()).unwrap().total, 0);
        let mut older = sample("1111111111111111");
        older.quote = "A hidden passage".into();
        older.note = Some("Remember this".into());
        let newer = sample("2222222222222222");
        store.write(&older.material_id, &[older.clone()]).unwrap();
        store.write(&newer.material_id, &[newer.clone()]).unwrap();
        fs::write(store.path("3333333333333333"), "{broken").unwrap();
        store.write("4444444444444444", &[newer.clone()]).unwrap();
        fs::write(store.dir().join("temporary.json"), "{broken").unwrap();

        let page = store
            .query(AnnotationQuery {
                limit: Some(1),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            (page.total, page.skipped_files, page.has_more),
            (2, 2, true)
        );
        assert_eq!(page.annotations, [newer.clone()]);
        let next = store
            .query(AnnotationQuery {
                before: Some((newer.updated_at, newer.material_id, newer.id)),
                limit: Some(1),
                ..Default::default()
            })
            .unwrap();
        assert_eq!((next.total, next.has_more), (2, false));
        assert_eq!(next.annotations, [older.clone()]);
        for term in ["PASSAGE", " remember ", "title"] {
            let hit = store
                .query(AnnotationQuery {
                    query: term.into(),
                    title_matches: if term == "title" {
                        HashSet::from([older.material_id.clone()])
                    } else {
                        HashSet::new()
                    },
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(hit.annotations, [older.clone()]);
        }
    }

    #[test]
    fn query_caps_payloads_and_counts_all_matches() {
        let tmp = tempfile::tempdir().unwrap();
        let store = AnnotationStore::new(tmp.path());
        let id = "1111111111111111";
        let notes = (0..205)
            .map(|i| Annotation {
                id: format!("{i:016x}"),
                updated_at: format!("2026-01-01T00:00:00.{i:03}Z"),
                ..sample(id)
            })
            .collect::<Vec<_>>();
        store.write(id, &notes).unwrap();
        for (limit, expected) in [(None, 100), (Some(0), 0), (Some(999), 200)] {
            let page = store
                .query(AnnotationQuery {
                    limit,
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(
                (page.total, page.annotations.len(), page.has_more),
                (205, expected, true)
            );
            if expected > 0 {
                assert_eq!(page.annotations[0], notes[204]);
            }
        }
    }
}
