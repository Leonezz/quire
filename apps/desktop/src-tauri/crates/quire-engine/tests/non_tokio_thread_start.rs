use quire_engine::feeds::SyncCoordinator;
use quire_engine::infra::db::Db;
use quire_engine::materials::{MaterialStore, MetaStore};
use quire_engine::media::MediaCache;
use quire_engine::normalizer::RpcNormalizerBridge;
use quire_engine::ports::{NoopEvents, NoopShell};
use quire_engine::settings::{SecretEncryptor, SettingsStore};
use quire_engine::transcribe::TranscriptionService;
use quire_engine::updates::{UpdateService, UpdateServiceConfig};
use quire_engine::{EngineError, EngineResult};
use std::fs;
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

struct TestEncryptor;

impl SecretEncryptor for TestEncryptor {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, plaintext: &str) -> EngineResult<String> {
        Ok(format!("enc:{plaintext}"))
    }
    fn decrypt(&self, ciphertext: &str) -> EngineResult<String> {
        ciphertext
            .strip_prefix("enc:")
            .map(String::from)
            .ok_or_else(|| EngineError::msg("invalid test secret"))
    }
}

/// Regression test for Tauri `.setup()` and synchronous host callbacks executing on the macOS
/// AppKit main thread where `tokio::runtime::Handle::try_current()` is `Err(...)`.
#[test]
fn sync_entrypoints_spawn_safely_from_bare_non_tokio_thread() {
    // Dedicated background Tokio runtime — intentionally NOT entered on the test thread.
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("build background tokio runtime");
    let handle = rt.handle().clone();

    let joined = std::thread::spawn(move || {
        assert!(
            tokio::runtime::Handle::try_current().is_err(),
            "test thread must replicate macOS main thread with no ambient Tokio TLS reactor"
        );

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path();

        let settings = Arc::new(
            SettingsStore::open(
                data_dir.join("settings.json"),
                data_dir.to_string_lossy().to_string(),
                data_dir.to_str().unwrap(),
                Arc::new(TestEncryptor),
            )
            .unwrap(),
        );
        let mut patch = serde_json::Map::new();
        patch.insert(
            "asrBaseUrl".into(),
            serde_json::Value::String("http://127.0.0.1:9/v1".into()),
        );
        settings.update(&patch).unwrap();

        let db = Arc::new(Db::open_in_memory().unwrap());
        let meta = MetaStore::new(db);
        let normalizer = Arc::new(RpcNormalizerBridge::new());
        let http = reqwest::Client::new();
        let store = Arc::new(MaterialStore::new(
            data_dir,
            http,
            meta,
            normalizer.clone(),
            settings.clone(),
        ));
        let media_cache = MediaCache::new(data_dir);
        let events = Arc::new(NoopEvents);
        let shell = Arc::new(NoopShell);

        // 1. SyncCoordinator::start from bare thread (previously panicked at sync.rs:330)
        let sync_coord = Arc::new(SyncCoordinator::new());
        let (tick_tx, tick_rx) = mpsc::channel::<()>();
        sync_coord.start(
            &handle,
            settings.clone(),
            Arc::new(move || {
                let tx = tick_tx.clone();
                Box::pin(async move {
                    let _ = tx.send(());
                })
            }),
        );

        // 2. UpdateService::start from bare thread (previously panicked at updates/service.rs:865)
        let updates = Arc::new(UpdateService::new(
            handle.clone(),
            UpdateServiceConfig {
                current_version: "0.2.0-alpha.5".into(),
                owner: "Leonezz".into(),
                repo: "quire".into(),
                platform: "darwin".into(),
                arch: "arm64".into(),
                downloads_dir: data_dir.join("downloads"),
                updates_dir: data_dir.join("updates"),
                install_target: None,
            },
            settings.clone(),
            events.clone(),
            shell,
            Arc::new(|| {}),
        ));
        updates.start();

        // 3. TranscriptionService::start from bare thread (previously panicked at transcribe/service.rs:167)
        let materials_dir = data_dir.join("materials");
        fs::create_dir_all(&materials_dir).unwrap();
        let material_id = "0123456789abcdef";
        fs::write(
            materials_dir.join(format!("{material_id}.json")),
            serde_json::json!({
                "id": material_id,
                "url": "https://example.com/ep1",
                "finalUrl": "https://example.com/ep1",
                "title": "Episode 1",
                "fetchedAt": "2026-12-05T00:00:00Z",
                "readingMinutes": 10,
                "origin": "feed",
                "mediaType": "audio/mpeg",
                "quality": {
                    "completeness": "declared_full",
                    "conformance": "conformant",
                    "identityConfidence": "strong",
                    "safety": "safe",
                    "warnings": []
                },
                "media": {
                    "kind": "audio",
                    "provider": "podcast",
                    "streamUrl": "http://127.0.0.1:9/ep1.mp3",
                    "transcriptOrigin": "absent"
                }
            })
            .to_string(),
        )
        .unwrap();

        let transcribe = Arc::new(TranscriptionService::new(
            handle.clone(),
            data_dir,
            store,
            media_cache,
            normalizer,
            settings,
            events,
        ));
        let job = transcribe
            .start(material_id, Some("openai_compatible".into()))
            .expect("TranscriptionService::start must succeed from non-Tokio thread");
        assert_eq!(job.material_id, material_id);
        assert_eq!(job.phase, "preparing");

        // Wake SyncCoordinator's initial sleep via stop or wait briefly to ensure runtime stays healthy,
        // then shut down all background tasks cleanly.
        transcribe.cancel(material_id);
        updates.stop();
        sync_coord.stop();
        let _ = tick_rx.recv_timeout(Duration::from_millis(50));
    })
    .join();

    joined.expect("non-Tokio thread entrypoint test panicked");
    rt.shutdown_timeout(Duration::from_secs(2));
}
