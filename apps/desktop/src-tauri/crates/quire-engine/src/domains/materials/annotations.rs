use super::model::{is_material_view_id, Annotation};
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::valid_hex_16;
use crate::infra::time::now_iso;
use serde::{Deserialize, Serialize};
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
            let _ = fs::remove_file(self.path(material_id));
            return Ok(());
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
        fs::write(self.path(material_id), json)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn annotations_crud_roundtrips() {
        let tmp = tempfile::tempdir().unwrap();
        let store = AnnotationStore::new(tmp.path());
        let saved = store
            .save(Annotation {
                id: "0123456789abcdef".into(),
                material_id: "fedcba9876543210".into(),
                locator: "text-quote:v1:hello".into(),
                quote: "hello".into(),
                note: Some("note".into()),
                kind: "highlight".into(),
                view: Some("web".into()),
                time_range: None,
                color: "#ffd400".into(),
                created_at: String::new(),
                updated_at: String::new(),
            })
            .unwrap();
        assert!(!saved.created_at.is_empty());
        assert_eq!(store.list("fedcba9876543210").unwrap().len(), 1);
        store.delete("fedcba9876543210", "0123456789abcdef").unwrap();
        assert_eq!(store.list("fedcba9876543210").unwrap().len(), 0);
    }
}
