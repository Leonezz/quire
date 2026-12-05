use crate::error::EngineResult;
use regex::Regex;
use std::fs;
use std::path::PathBuf;
use std::sync::LazyLock;

static FIGURE_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^quire-figure://([a-f0-9]{16})/([1-9]\d{0,3})\.png$").unwrap());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FigureRef {
    pub material_id: String,
    pub index: u32,
}

pub fn parse_figure_url(url: &str) -> Option<FigureRef> {
    let caps = FIGURE_URL_RE.captures(url)?;
    Some(FigureRef {
        material_id: caps.get(1)?.as_str().to_string(),
        index: caps.get(2)?.as_str().parse::<u32>().ok()?,
    })
}

#[derive(Clone)]
pub struct FigureStore {
    root: PathBuf,
}

impl FigureStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn dir_of(&self, material_id: &str) -> PathBuf {
        self.root.join("figures").join(material_id)
    }

    fn path_of(&self, r: &FigureRef) -> PathBuf {
        self.dir_of(&r.material_id).join(format!("{}.png", r.index))
    }

    pub fn write(&self, material_id: &str, index: u32, png: &[u8]) -> EngineResult<String> {
        let dir = self.dir_of(material_id);
        fs::create_dir_all(&dir)?;
        fs::write(dir.join(format!("{index}.png")), png)?;
        Ok(format!("quire-figure://{material_id}/{index}.png"))
    }

    pub fn has(&self, r: &FigureRef) -> bool {
        self.path_of(r).is_file()
    }

    pub fn bytes(&self, r: &FigureRef) -> EngineResult<Option<Vec<u8>>> {
        match fs::read(self.path_of(r)) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn remove(&self, material_id: &str) -> EngineResult<()> {
        match fs::remove_dir_all(self.dir_of(material_id)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
}
