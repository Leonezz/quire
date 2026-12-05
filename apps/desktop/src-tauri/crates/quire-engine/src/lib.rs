pub mod domains;
pub mod error;
pub mod infra;
pub mod normalizer;
pub mod ports;

pub use domains::{
    account, agent, feedback, feeds, mail, materials, media, settings, transcribe, updates, youtube,
};
pub use error::{EngineError, EngineResult};
