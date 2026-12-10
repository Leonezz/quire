use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

const LOCK_FILE_NAME: &str = "instance.lock";
const SOCKET_FILE_NAME: &str = "instance.sock";
/// Stay safely below macOS `sockaddr_un.sun_path` (104 bytes including NUL).
const MAX_INLINE_SOCKET_PATH_LEN: usize = 92;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LockMetadata {
    pid: u32,
    #[serde(default)]
    socket: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ActivationPayload {
    args: Vec<String>,
}

pub enum InstanceLockOutcome {
    Primary(SingleInstanceGuard),
    SecondaryNotified { pid: Option<u32> },
    SecondaryLockHeld { pid: Option<u32> },
}

pub struct SingleInstanceGuard {
    _lock_file: File,
    #[cfg(unix)]
    socket_path: Option<PathBuf>,
    #[cfg(unix)]
    listener: Mutex<Option<std::os::unix::net::UnixListener>>,
    #[cfg(unix)]
    shutdown: Arc<AtomicBool>,
}

impl SingleInstanceGuard {
    /// Acquires an exclusive, kernel-managed single-instance lock for `data_dir`.
    ///
    /// If another Quire process already holds the lock for `data_dir`, forwards `args` over the
    /// primary instance's local activation socket so it can focus its main window (and handle any
    /// `quire://` callback URL) before this secondary process exits without touching `quire.sqlite`,
    /// `settings.json`, or `account.json`.
    pub fn acquire(data_dir: &Path, args: &[String]) -> Result<InstanceLockOutcome, String> {
        fs::create_dir_all(data_dir).map_err(|e| {
            format!(
                "Could not create Quire data directory {}: {e}",
                data_dir.display()
            )
        })?;
        let canonical_dir = data_dir
            .canonicalize()
            .unwrap_or_else(|_| data_dir.to_path_buf());
        let lock_path = canonical_dir.join(LOCK_FILE_NAME);

        #[cfg(unix)]
        {
            Self::acquire_unix(&canonical_dir, &lock_path, args)
        }
        #[cfg(windows)]
        {
            Self::acquire_windows(&lock_path)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = args;
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&lock_path)
                .map_err(|e| format!("Could not open {}: {e}", lock_path.display()))?;
            Ok(InstanceLockOutcome::Primary(Self { _lock_file: file }))
        }
    }

    #[cfg(unix)]
    fn acquire_unix(
        canonical_dir: &Path,
        lock_path: &Path,
        args: &[String],
    ) -> Result<InstanceLockOutcome, String> {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;

        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(lock_path)
            .map_err(|e| format!("Could not open lock file {}: {e}", lock_path.display()))?;

        set_cloexec(file.as_raw_fd());

        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::WouldBlock
                || err.raw_os_error() == Some(libc::EWOULDBLOCK)
                || err.raw_os_error() == Some(libc::EAGAIN)
            {
                let fallback_socket = default_socket_path(canonical_dir);
                return Ok(notify_primary_unix(&mut file, &fallback_socket, args));
            }
            return Err(format!(
                "Could not lock Quire data directory {}: {err}",
                canonical_dir.display()
            ));
        }

        // We hold the exclusive kernel flock; any pre-existing socket file for this data_dir is stale.
        let desired_socket = default_socket_path(canonical_dir);
        let _ = fs::remove_file(&desired_socket);
        let (socket_path, listener) = match bind_activation_listener(&desired_socket) {
            Ok(l) => (Some(desired_socket), Some(l)),
            Err(err) => {
                eprintln!(
                    "Quire single-instance activation socket unavailable ({}): {err}",
                    desired_socket.display()
                );
                (None, None)
            }
        };

        let meta = LockMetadata {
            pid: std::process::id(),
            socket: socket_path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
        };
        let _ = write_lock_metadata(&mut file, &meta);

        Ok(InstanceLockOutcome::Primary(Self {
            _lock_file: file,
            socket_path,
            listener: Mutex::new(listener),
            shutdown: Arc::new(AtomicBool::new(false)),
        }))
    }

    #[cfg(windows)]
    fn acquire_windows(lock_path: &Path) -> Result<InstanceLockOutcome, String> {
        use std::os::windows::fs::OpenOptionsExt;
        const ERROR_SHARING_VIOLATION: i32 = 32;

        match OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .open(lock_path)
        {
            Ok(mut file) => {
                let meta = LockMetadata {
                    pid: std::process::id(),
                    socket: None,
                };
                let _ = write_lock_metadata(&mut file, &meta);
                Ok(InstanceLockOutcome::Primary(Self { _lock_file: file }))
            }
            Err(err) if err.raw_os_error() == Some(ERROR_SHARING_VIOLATION) => {
                Ok(InstanceLockOutcome::SecondaryLockHeld { pid: None })
            }
            Err(err) => Err(format!(
                "Could not lock Quire file {}: {err}",
                lock_path.display()
            )),
        }
    }

    /// Starts the background listener that invokes `on_activate(argv)` whenever a secondary
    /// instance attempts to launch against the same data directory.
    pub fn spawn_listener<F>(&self, on_activate: F)
    where
        F: Fn(Vec<String>) + Send + Sync + 'static,
    {
        #[cfg(unix)]
        {
            let listener = self.listener.lock().ok().and_then(|mut g| g.take());
            let Some(listener) = listener else {
                return;
            };
            let shutdown = self.shutdown.clone();
            let callback = Arc::new(on_activate);
            let _ = std::thread::Builder::new()
                .name("quire-single-instance".into())
                .spawn(move || {
                    for incoming in listener.incoming() {
                        if shutdown.load(Ordering::Acquire) {
                            break;
                        }
                        match incoming {
                            Ok(mut stream) => {
                                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                                let mut buf = Vec::with_capacity(512);
                                let _ = (&mut stream).take(16 * 1024).read_to_end(&mut buf);
                                let args = serde_json::from_slice::<ActivationPayload>(&buf)
                                    .map(|p| p.args)
                                    .unwrap_or_default();
                                callback(args);
                            }
                            Err(err)
                                if err.kind() == std::io::ErrorKind::WouldBlock
                                    || err.kind() == std::io::ErrorKind::Interrupted =>
                            {
                                continue;
                            }
                            Err(_) => {
                                if shutdown.load(Ordering::Acquire) {
                                    break;
                                }
                            }
                        }
                    }
                });
        }
        #[cfg(not(unix))]
        {
            let _ = on_activate;
        }
    }

    #[cfg(all(test, unix))]
    fn lock_fd(&self) -> std::os::unix::io::RawFd {
        use std::os::unix::io::AsRawFd;
        self._lock_file.as_raw_fd()
    }
}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;

            self.shutdown.store(true, Ordering::Release);
            // Unlink the socket *while* `_lock_file` still holds the exclusive flock, preventing
            // any race with a newly starting instance's socket file.
            if let Some(ref sock) = self.socket_path {
                let _ = std::os::unix::net::UnixStream::connect(sock);
                let _ = fs::remove_file(sock);
            }
            // Explicitly unlock via LOCK_UN so concurrent `fork()` windows in sibling threads
            // cannot delay lock release past `Drop`.
            unsafe {
                let _ = libc::flock(self._lock_file.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }
}

fn write_lock_metadata(file: &mut File, meta: &LockMetadata) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(meta)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&bytes)?;
    file.write_all(b"\n")?;
    file.flush()
}

#[cfg(unix)]
fn read_lock_metadata(file: &mut File) -> Option<LockMetadata> {
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut raw = String::new();
    file.take(4096).read_to_string(&mut raw).ok()?;
    serde_json::from_str::<LockMetadata>(raw.trim()).ok()
}

#[cfg(unix)]
fn default_socket_path(canonical_dir: &Path) -> PathBuf {
    let inline = canonical_dir.join(SOCKET_FILE_NAME);
    if inline.as_os_str().len() <= MAX_INLINE_SOCKET_PATH_LEN {
        return inline;
    }
    let mut hasher = Sha256::new();
    hasher.update(canonical_dir.as_os_str().as_encoded_bytes());
    let digest = hex::encode(hasher.finalize());
    let short = &digest[..16];
    PathBuf::from(format!("/tmp/quire-{short}.sock"))
}

#[cfg(unix)]
fn set_cloexec(fd: std::os::unix::io::RawFd) {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags >= 0 {
            let _ = libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
}

#[cfg(unix)]
fn bind_activation_listener(path: &Path) -> std::io::Result<std::os::unix::net::UnixListener> {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::io::AsRawFd;

    let listener = std::os::unix::net::UnixListener::bind(path)?;
    set_cloexec(listener.as_raw_fd());
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    Ok(listener)
}

#[cfg(unix)]
fn notify_primary_unix(
    lock_file: &mut File,
    fallback_socket: &Path,
    args: &[String],
) -> InstanceLockOutcome {
    let payload = serde_json::to_vec(&ActivationPayload {
        args: args.to_vec(),
    })
    .unwrap_or_else(|_| b"{\"args\":[]}".to_vec());

    let mut pid = None;
    for attempt in 0..8 {
        if let Some(meta) = read_lock_metadata(lock_file) {
            pid = Some(meta.pid);
            let target = meta
                .socket
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(|| fallback_socket.to_path_buf());
            if send_activation_unix(&target, &payload) {
                return InstanceLockOutcome::SecondaryNotified { pid };
            }
        } else if send_activation_unix(fallback_socket, &payload) {
            return InstanceLockOutcome::SecondaryNotified { pid };
        }
        if attempt < 7 {
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    InstanceLockOutcome::SecondaryLockHeld { pid }
}

#[cfg(unix)]
fn send_activation_unix(socket_path: &Path, payload: &[u8]) -> bool {
    let Ok(mut stream) = std::os::unix::net::UnixStream::connect(socket_path) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
    stream.write_all(payload).is_ok() && stream.flush().is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn blocks_second_instance_and_forwards_activation_args() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("Quire");

        let guard = match SingleInstanceGuard::acquire(&data_dir, &[]).unwrap() {
            InstanceLockOutcome::Primary(g) => g,
            _ => panic!("expected first instance to become primary"),
        };

        let (tx, rx) = mpsc::channel();
        guard.spawn_listener(move |args| {
            let _ = tx.send(args);
        });

        let forwarded = vec![
            "quire-desktop".to_string(),
            "quire://auth/callback?code=abc&state=xyz".to_string(),
        ];
        let second = SingleInstanceGuard::acquire(&data_dir, &forwarded).unwrap();
        match second {
            InstanceLockOutcome::SecondaryNotified { pid } => {
                assert_eq!(pid, Some(std::process::id()));
                let received = rx
                    .recv_timeout(Duration::from_secs(2))
                    .expect("primary should receive activation payload");
                assert_eq!(received, forwarded);
            }
            InstanceLockOutcome::SecondaryLockHeld { pid } => {
                // Allowed in restricted environments where AF_UNIX sockets are blocked by a sandbox.
                assert_eq!(pid, Some(std::process::id()));
            }
            InstanceLockOutcome::Primary(_) => {
                panic!("second instance on same data_dir must never acquire Primary lock");
            }
        }
    }

    #[test]
    fn releases_lock_on_drop_and_recovers_from_stale_files() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("Quire");
        fs::create_dir_all(&data_dir).unwrap();

        // Simulate stale lock & socket files left behind after a SIGKILL.
        fs::write(
            data_dir.join(LOCK_FILE_NAME),
            r#"{"pid":999999,"socket":"/tmp/nonexistent-quire.sock"}"#,
        )
        .unwrap();
        fs::write(data_dir.join(SOCKET_FILE_NAME), b"stale").unwrap();

        {
            let outcome = SingleInstanceGuard::acquire(&data_dir, &[]).unwrap();
            assert!(matches!(outcome, InstanceLockOutcome::Primary(_)));
        }

        // After drop, a new instance must immediately succeed as Primary.
        let outcome2 = SingleInstanceGuard::acquire(&data_dir, &[]).unwrap();
        assert!(matches!(outcome2, InstanceLockOutcome::Primary(_)));
    }

    #[test]
    fn allows_independent_instances_across_distinct_data_dirs() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();

        let a = SingleInstanceGuard::acquire(dir_a.path(), &[]).unwrap();
        let b = SingleInstanceGuard::acquire(dir_b.path(), &[]).unwrap();

        assert!(matches!(a, InstanceLockOutcome::Primary(_)));
        assert!(matches!(b, InstanceLockOutcome::Primary(_)));
    }

    #[cfg(unix)]
    #[test]
    fn sets_cloexec_on_lock_descriptor_so_updater_children_do_not_inherit_it() {
        let dir = tempfile::tempdir().unwrap();
        let guard = match SingleInstanceGuard::acquire(dir.path(), &[]).unwrap() {
            InstanceLockOutcome::Primary(g) => g,
            _ => panic!("expected primary"),
        };
        let flags = unsafe { libc::fcntl(guard.lock_fd(), libc::F_GETFD) };
        assert!(flags >= 0);
        assert_ne!(
            flags & libc::FD_CLOEXEC,
            0,
            "lock fd must have FD_CLOEXEC so detached updater helpers cannot hold the lock open"
        );
    }

    #[test]
    fn cross_process_second_instance_is_rejected_and_notifies_primary() {
        if let Ok(target_dir) = std::env::var("QUIRE_SINGLE_INSTANCE_TEST_CHILD_DIR") {
            let marker = std::env::var("QUIRE_SINGLE_INSTANCE_TEST_CHILD_MARKER").ok();
            let args = vec![
                "quire-child".to_string(),
                "quire://auth/callback?code=from-child&state=s1".to_string(),
            ];
            let outcome = SingleInstanceGuard::acquire(Path::new(&target_dir), &args).unwrap();
            match outcome {
                InstanceLockOutcome::SecondaryNotified { .. } => {
                    if let Some(m) = marker {
                        let _ = fs::write(m, b"notified");
                    }
                }
                InstanceLockOutcome::SecondaryLockHeld { .. } => {
                    if let Some(m) = marker {
                        let _ = fs::write(m, b"lock_held");
                    }
                }
                InstanceLockOutcome::Primary(_) => {
                    panic!("child process must not acquire primary lock while parent holds it");
                }
            }
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("Quire");
        let marker_path = dir.path().join("child-outcome.txt");
        let guard = match SingleInstanceGuard::acquire(&data_dir, &[]).unwrap() {
            InstanceLockOutcome::Primary(g) => g,
            _ => panic!("expected parent process to acquire primary lock"),
        };

        let (tx, rx) = mpsc::channel();
        guard.spawn_listener(move |args| {
            let _ = tx.send(args);
        });

        let exe = std::env::current_exe().unwrap();
        let status = std::process::Command::new(exe)
            .arg("--exact")
            .arg("app::single_instance::tests::cross_process_second_instance_is_rejected_and_notifies_primary")
            .arg("--nocapture")
            .env("QUIRE_SINGLE_INSTANCE_TEST_CHILD_DIR", &data_dir)
            .env("QUIRE_SINGLE_INSTANCE_TEST_CHILD_MARKER", &marker_path)
            .status()
            .unwrap();
        assert!(status.success(), "child probe process should exit cleanly");

        let child_mode = fs::read_to_string(&marker_path).unwrap_or_default();
        assert!(
            child_mode == "notified" || child_mode == "lock_held",
            "unexpected child outcome: {child_mode}"
        );
        if child_mode == "notified" {
            let received = rx
                .recv_timeout(Duration::from_secs(2))
                .expect("parent should receive forwarded args from child process");
            assert_eq!(
                received,
                vec![
                    "quire-child".to_string(),
                    "quire://auth/callback?code=from-child&state=s1".to_string(),
                ]
            );
        }
    }
}
