use super::model::{
    ArtifactInfo, ContentNormalizationQuality, MaterialRecord, MaterialViewContent, ReaderPayload,
    MAX_ARTIFACT_SOURCE,
};
use super::store::MaterialStore;
use super::stored::{
    artifact_info_of, artifact_media_type, artifact_source_of, fallback_extracted_for,
    primary_content_of, ArtifactRevision, StoredRecord,
};
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::{sha256_hex, valid_hex_16};
use crate::infra::text::reading_minutes;
use crate::infra::time::now_iso;
use crate::normalizer::MarkdownSource;
use regex::Regex;
use std::collections::HashSet;
use std::fs;
use std::sync::LazyLock;

static LEADING_H1_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*#\s+(.+?)\s*\n").unwrap());
static LEADING_BLANK_LINE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*\n").unwrap());
static HTML_COMMENTS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<!--.*?-->").unwrap());
static HTML_SCRIPTS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<(?:script|style|template)\b.*?</(?:script|style|template)\s*>").unwrap()
});
static HTML_TAGS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
static JSX_TEXT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r">([^<>{}]+)<").unwrap());
static CLASS_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9:./@#%\[\]-]*$").unwrap());
static DOUBLE_QUOTE_STR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""((?:[^\\"\n]|\\.){3,})""#).unwrap());
static SINGLE_QUOTE_STR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"'((?:[^\\'\n]|\\.){3,})'"#).unwrap());
static BACKTICK_STR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"`((?:[^\\`\n]|\\.){3,})`"#).unwrap());
static SVG_TAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<svg[\s>]").unwrap());
static ANY_HTML_TAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<[a-z].*>").unwrap());
static BACKTICK_RUN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`+").unwrap());

pub struct SaveArtifactInput {
    pub title: String,
    pub artifact_type: Option<String>,
    pub source: Option<String>,
    pub markdown: Option<String>,
    pub language: Option<String>,
    pub lineage: Vec<String>,
}

pub struct UpdateArtifactChange {
    pub source: Option<String>,
    pub edit: Option<(String, String)>,
    pub title: Option<String>,
    pub lineage: Option<Vec<String>>,
}

pub fn without_title_heading(markdown: &str, title: &str) -> String {
    let Some(caps) = LEADING_H1_RE.captures(markdown) else {
        return markdown.to_string();
    };
    let same = |s: &str| {
        s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    };
    if same(caps.get(1).map(|m| m.as_str()).unwrap_or("")) == same(title) {
        let rest = &markdown[caps.get(0).unwrap().end()..];
        LEADING_BLANK_LINE_RE.replace(rest, "").to_string()
    } else {
        markdown.to_string()
    }
}

fn text_of_markup(source: &str) -> String {
    let comments = HTML_COMMENTS_RE.replace_all(source, " ");
    let scripts = HTML_SCRIPTS_RE.replace_all(&comments, " ");
    let tags = HTML_TAGS_RE.replace_all(&scripts, " ");
    tags.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn text_of_component(source: &str) -> String {
    let mut words: Vec<String> = JSX_TEXT_RE
        .captures_iter(source)
        .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
        .collect();
    for str_re in [
        &*DOUBLE_QUOTE_STR_RE,
        &*SINGLE_QUOTE_STR_RE,
        &*BACKTICK_STR_RE,
    ] {
        for cap in str_re.captures_iter(source) {
            if let Some(m) = cap.get(1) {
                let txt = m.as_str();
                let has_letters = txt.chars().filter(|c| c.is_alphabetic()).count() >= 2;
                let all_tokens_code = txt
                    .split_whitespace()
                    .all(|tok| CLASS_TOKEN_RE.is_match(tok));
                if has_letters && !all_tokens_code {
                    words.push(txt.to_string());
                }
            }
        }
    }
    words
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn apply_artifact_edit(source: &str, old_text: &str, new_text: &str) -> EngineResult<String> {
    if old_text.is_empty() {
        return Err(EngineError::validation("old_str must not be empty."));
    }
    let Some(first) = source.find(old_text) else {
        return Err(EngineError::validation(
            "old_str does not occur in the artifact. Read it again with material_read and copy the passage exactly, whitespace included.",
        ));
    };
    if source[first + old_text.len()..].contains(old_text) {
        return Err(EngineError::validation(
            "old_str occurs more than once in the artifact. Include more of the surrounding text so it is unique.",
        ));
    }
    let mut out = String::with_capacity(source.len() - old_text.len() + new_text.len());
    out.push_str(&source[..first]);
    out.push_str(new_text);
    out.push_str(&source[first + old_text.len()..]);
    Ok(out)
}

impl MaterialStore {
    pub async fn validate_artifact_source(
        &self,
        artifact_type: &str,
        source: &str,
    ) -> EngineResult<()> {
        if source.trim().is_empty() {
            return Err(EngineError::validation("The artifact is empty."));
        }
        if source.chars().count() > MAX_ARTIFACT_SOURCE {
            return Err(EngineError::validation(format!(
                "The artifact is longer than {MAX_ARTIFACT_SOURCE} characters."
            )));
        }
        if artifact_type == "svg" && !SVG_TAG_RE.is_match(source) {
            return Err(EngineError::validation(
                "An SVG artifact must contain an <svg> element.",
            ));
        }
        if artifact_type == "html" && !ANY_HTML_TAG_RE.is_match(source) {
            return Err(EngineError::validation(
                "An HTML artifact must contain HTML markup.",
            ));
        }
        if artifact_type == "react" {
            self.normalizer.compile_react(source).await?;
        }
        Ok(())
    }

    async fn build_artifact_fields(
        &self,
        id: &str,
        artifact_type: &str,
        source: &str,
        title: &str,
        language: Option<&str>,
        url: &str,
    ) -> EngineResult<(
        String,
        Option<ReaderPayload>,
        Option<String>,
        Option<String>,
        u32,
    )> {
        if artifact_type == "markdown" {
            let body = without_title_heading(source, title);
            let parts = self
                .normalizer
                .normalize_markdown(id, &body, url, MarkdownSource::Artifact)
                .await?;
            ReaderPayload::require_body(parts.reader.as_ref())?;
            return Ok((
                "text/markdown".into(),
                parts.reader,
                Some(body),
                None,
                parts.reading_minutes,
            ));
        }
        if artifact_type == "code" {
            let longest_ticks = BACKTICK_RUN_RE
                .find_iter(source)
                .map(|m| m.as_str().len())
                .max()
                .unwrap_or(2)
                .max(2);
            let fence = "`".repeat(longest_ticks + 1);
            let md = format!("{fence}{}\n{source}\n{fence}", language.unwrap_or(""));
            let parts = self
                .normalizer
                .normalize_markdown(id, &md, url, MarkdownSource::Artifact)
                .await?;
            ReaderPayload::require_body(parts.reader.as_ref())?;
            return Ok((
                "text/markdown".into(),
                parts.reader,
                Some(md),
                None,
                parts.reading_minutes,
            ));
        }
        let plain = match artifact_type {
            "react" => text_of_component(source),
            "mermaid" => source.split_whitespace().collect::<Vec<_>>().join(" "),
            _ => text_of_markup(source),
        };
        let mins = reading_minutes(&plain);
        let media =
            artifact_media_type(artifact_type).unwrap_or("application/vnd.quire.artifact+html");
        Ok((
            media.into(),
            None,
            None,
            if plain.is_empty() { None } else { Some(plain) },
            mins,
        ))
    }

    fn present_lineage(&self, ids: &[String]) -> EngineResult<Vec<String>> {
        let mut seen = HashSet::new();
        let mut unique = Vec::new();
        for id in ids {
            if seen.insert(id.clone()) {
                unique.push(id.clone());
            }
        }
        let unknown: Vec<&str> = unique
            .iter()
            .filter(|id| !self.has(id))
            .map(String::as_str)
            .collect();
        if !unknown.is_empty() {
            return Err(EngineError::validation(format!(
                "Unknown material ids in lineage: {}. Cite only materials that are in the library.",
                unknown.join(", ")
            )));
        }
        Ok(unique)
    }

    pub async fn save_artifact(&self, input: SaveArtifactInput) -> EngineResult<MaterialRecord> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err(EngineError::validation("An artifact needs a title."));
        }
        let artifact_type = input.artifact_type.unwrap_or_else(|| "markdown".into());
        let source = input.source.or(input.markdown).unwrap_or_default();
        if let Err(problem) = self.validate_artifact_source(&artifact_type, &source).await {
            let msg = problem.to_string();
            return Err(if msg == "The artifact is empty." {
                EngineError::validation("An artifact needs content.")
            } else {
                problem
            });
        }
        let lineage = self.present_lineage(&input.lineage)?;
        let fetched_at = now_iso();
        let id = sha256_hex(format!("{title}\n{fetched_at}").as_bytes())[..16].to_string();
        let url = format!("quire://artifact/{id}");
        let language = if artifact_type == "code" {
            input.language
        } else {
            None
        };
        let artifact = ArtifactInfo {
            artifact_type: artifact_type.clone(),
            language: language.clone(),
            version: 1,
            updated_at: fetched_at.clone(),
        };
        let (media_type, reader, markdown, plain, reading_mins) = self
            .build_artifact_fields(
                &id,
                &artifact_type,
                &source,
                &title,
                language.as_deref(),
                &url,
            )
            .await?;
        let mut rec = StoredRecord {
            id,
            url: url.clone(),
            final_url: url,
            title,
            byline: None,
            published_at: None,
            fetched_at,
            reading_minutes: reading_mins,
            origin: "agent".into(),
            media_type,
            quality: ContentNormalizationQuality::default(),
            lineage: Some(lineage),
            rebuilt_as: None,
            artifact: Some(artifact),
            extraction: None,
            aliases: None,
            canonical_url: None,
            pdf: None,
            media: None,
            capture: None,
            arxiv_version: None,
            extracted: None,
            item_meta: None,
            views: None,
            primary_view: None,
            lang: None,
            dir: None,
            reader,
            markdown,
            plain,
            time_anchors: None,
            problems: Vec::new(),
            artifact_source: Some(source),
        };
        rec.extracted = Some(fallback_extracted_for(&rec));
        let saved = self.save_stored(rec)?;
        self.decorate(&saved)
    }

    pub async fn update_artifact(
        &self,
        id: &str,
        change: UpdateArtifactChange,
    ) -> EngineResult<MaterialRecord> {
        let mut record = self.require_stored(id)?;
        let info = artifact_info_of(&record).ok_or_else(|| {
            EngineError::validation(format!(
                "Material {id} ({}) is not an artifact the agent wrote; only artifacts can be edited.",
                record.title
            ))
        })?;
        let current = artifact_source_of(&record).ok_or_else(|| {
            EngineError::validation(format!("Artifact {id} has no source to edit."))
        })?;
        let source = if let Some((old_text, new_text)) = change.edit {
            apply_artifact_edit(&current, &old_text, &new_text)?
        } else {
            change.source.unwrap_or_else(|| current.clone())
        };
        self.validate_artifact_source(&info.artifact_type, &source)
            .await?;
        let title = change
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| record.title.clone());
        let lineage = if let Some(added) = change.lineage {
            let verified = self.present_lineage(&added)?;
            let mut merged = record.lineage.clone().unwrap_or_default();
            for item in verified {
                if !merged.contains(&item) {
                    merged.push(item);
                }
            }
            Some(merged)
        } else {
            record.lineage.clone()
        };

        let (media_type, reader, markdown, plain, reading_mins) = self
            .build_artifact_fields(
                &record.id,
                &info.artifact_type,
                &source,
                &title,
                info.language.as_deref(),
                &record.url,
            )
            .await?;

        // A failed normalization must leave both the current source and the
        // version history untouched.
        let revision = ArtifactRevision {
            version: info.version,
            updated_at: info.updated_at.clone(),
            title: record.title.clone(),
            source: current,
            content: (!super::stored::has_empty_body(&record)).then(|| primary_content_of(&record)),
        };
        fs::create_dir_all(self.dir())?;
        super::store::atomic_write(
            &self.revision_path(id, info.version),
            &serde_json::to_vec(&revision)?,
        )?;

        record.title = title;
        record.lineage = lineage;
        record.artifact = Some(ArtifactInfo {
            version: info.version + 1,
            updated_at: now_iso(),
            ..info
        });
        record.media_type = media_type;
        record.reader = reader;
        record.markdown = markdown;
        record.plain = plain;
        record.reading_minutes = reading_mins;
        record.artifact_source = Some(source);
        record.views = None;
        record.primary_view = None;
        record.extracted = Some(fallback_extracted_for(&record));

        let saved = self.save_stored(record)?;
        self.decorate(&saved)
    }

    pub fn artifact_revision(
        &self,
        id: &str,
        version: u32,
    ) -> EngineResult<Option<ArtifactRevision>> {
        if !valid_hex_16(id) || version < 1 {
            return Ok(None);
        }
        let Some(bytes) = self.read_optional(&self.revision_path(id, version))? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(&bytes)?))
    }

    pub fn artifact_at(
        &self,
        id: &str,
        version: Option<u32>,
    ) -> EngineResult<Option<(StoredRecord, ArtifactInfo, String, String)>> {
        let Some(record) = self.read_stored(id)? else {
            return Ok(None);
        };
        let Some(info) = artifact_info_of(&record) else {
            return Ok(None);
        };
        let Some(current) = artifact_source_of(&record) else {
            return Ok(None);
        };
        if version.is_none() || version == Some(info.version) {
            let title = record.title.clone();
            return Ok(Some((record, info, current, title)));
        }
        let v = version.unwrap();
        if v >= info.version {
            return Ok(None);
        }
        let Some(rev) = self.artifact_revision(id, v)? else {
            return Ok(None);
        };
        let rev_info = ArtifactInfo {
            version: rev.version,
            updated_at: rev.updated_at,
            ..info
        };
        Ok(Some((record, rev_info, rev.source, rev.title)))
    }

    pub async fn artifact_version_content(
        &self,
        id: &str,
        version: u32,
    ) -> EngineResult<Option<MaterialViewContent>> {
        let Some(record) = self.read_stored(id)? else {
            return Ok(None);
        };
        let Some(info) = artifact_info_of(&record) else {
            return Ok(None);
        };
        if version == info.version {
            return Ok(
                (!super::stored::has_empty_body(&record)).then(|| primary_content_of(&record))
            );
        }
        if version > info.version {
            return Ok(None);
        }
        Ok(self
            .artifact_revision(id, version)?
            .and_then(|rev| rev.content))
    }

    pub async fn restore_artifact(&self, id: &str, version: u32) -> EngineResult<MaterialRecord> {
        let rev = self.artifact_revision(id, version)?.ok_or_else(|| {
            EngineError::not_found(format!("Version {version} of artifact {id} is not kept."))
        })?;
        self.update_artifact(
            id,
            UpdateArtifactChange {
                source: Some(rev.source),
                edit: None,
                title: Some(rev.title),
                lineage: None,
            },
        )
        .await
    }
}
