use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tracing_subscriber::fmt::time::ChronoLocal;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::EnvFilter;

const MAX_LOG_FILE_BYTES: u64 = 10 * 1024 * 1024;
static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

struct RotatingFile {
    path: PathBuf,
    backup_path: PathBuf,
    file: Option<File>,
    written: u64,
}

impl RotatingFile {
    fn open(dir: &Path) -> Self {
        let _ = fs::create_dir_all(dir);
        let path = dir.join("quire.log");
        let backup_path = dir.join("quire.1.log");
        let mut written = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if written >= MAX_LOG_FILE_BYTES {
            let _ = fs::rename(&path, &backup_path);
            written = 0;
        }
        let file = OpenOptions::new().create(true).append(true).open(&path).ok();
        Self {
            path,
            backup_path,
            file,
            written,
        }
    }

    fn write_bytes(&mut self, buf: &[u8]) {
        if self.written + (buf.len() as u64) > MAX_LOG_FILE_BYTES {
            self.file.take();
            let _ = fs::rename(&self.path, backup_path_of(&self.backup_path));
            self.file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&self.path)
                .ok();
            self.written = 0;
        }
        if let Some(ref mut f) = self.file {
            if f.write_all(buf).is_ok() {
                self.written += buf.len() as u64;
                let _ = f.flush();
            }
        }
    }
}

fn backup_path_of(p: &Path) -> PathBuf {
    p.to_path_buf()
}

#[derive(Clone)]
struct TeeWriter {
    file: Arc<Mutex<RotatingFile>>,
}

struct TeeGuard {
    file: Arc<Mutex<RotatingFile>>,
    buf: Vec<u8>,
}

impl Write for TeeGuard {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Drop for TeeGuard {
    fn drop(&mut self) {
        if self.buf.is_empty() {
            return;
        }
        let _ = io::stderr().write_all(&self.buf);
        if let Ok(mut guard) = self.file.lock() {
            guard.write_bytes(&self.buf);
        }
    }
}

impl<'a> MakeWriter<'a> for TeeWriter {
    type Writer = TeeGuard;

    fn make_writer(&'a self) -> Self::Writer {
        TeeGuard {
            file: self.file.clone(),
            buf: Vec::with_capacity(256),
        }
    }
}

/// Initializes the global `tracing` subscriber writing structured events to both `stderr`
/// and `<data_dir>/logs/quire.log` (with 10 MB rotation). Safe to call more than once.
pub fn init_logging(data_dir: &Path) -> PathBuf {
    LOG_PATH
        .get_or_init(|| {
            let log_dir = data_dir.join("logs");
            let log_file = log_dir.join("quire.log");
            let writer = TeeWriter {
                file: Arc::new(Mutex::new(RotatingFile::open(&log_dir))),
            };
            let filter = EnvFilter::try_from_env("QUIRE_LOG")
                .or_else(|_| EnvFilter::try_from_default_env())
                .unwrap_or_else(|_| {
                    EnvFilter::new(
                        "quire_engine=debug,quire_desktop_lib=debug,quire_desktop=debug,renderer=debug,warn",
                    )
                });
            let _ = tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_timer(ChronoLocal::new("%Y-%m-%dT%H:%M:%S%.3f%:z".into()))
                .with_ansi(false)
                .with_target(true)
                .with_writer(writer)
                .try_init();
            log_file
        })
        .clone()
}
