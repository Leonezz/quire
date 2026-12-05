pub mod audio;
pub mod local_whisper;
pub mod model;
pub mod remote_api;
pub mod service;

pub use audio::{
    chunk_pcm16_by_silence, cues_from_plain_chunk_text, decode_file_to_pcm16_16k,
    encode_wav_pcm16_16k, parse_wav_pcm16_to_16k_mono, split_pcm16_into_subwindows, AudioChunk,
    SAMPLE_RATE_HZ,
};
pub use local_whisper::{
    check_asr_model_status, choose_whisper_lang_from_probs, download_asr_model,
    infer_material_lang_hint, local_whisper_binary, local_whisper_runtime_ready,
    whisper_model_candidates,
};
pub use model::{
    AsrConnectionTestResult, AsrModelDownloadProgress, AsrModelStatus, TranscribeEvent,
    TranscribeJobSnapshot,
};
pub use remote_api::{test_asr_connection, transcribe_chunk_openai_compatible};
pub use service::TranscriptionService;
