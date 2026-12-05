fn main() {
    ensure_dev_frontend_placeholders();
    #[cfg(target_os = "macos")]
    link_macos_clang_runtime();
    tauri_build::build()
}

/// Ensures `../out/artifact-runtime` and `../out/renderer` exist during debug/test builds
/// in fresh checkouts before `pnpm build:web` has been executed.
fn ensure_dev_frontend_placeholders() {
    if std::env::var("PROFILE").as_deref() != Ok("debug") {
        return;
    }
    let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let runtime_dir = manifest_dir.join("../out/artifact-runtime");
    if !runtime_dir.exists() {
        let _ = std::fs::create_dir_all(&runtime_dir);
        let _ = std::fs::write(runtime_dir.join(".keep"), b"");
    }
    let renderer_dir = manifest_dir.join("../out/renderer");
    if !renderer_dir.exists() {
        let _ = std::fs::create_dir_all(&renderer_dir);
        let _ = std::fs::write(renderer_dir.join("index.html"), b"<!doctype html>");
    }
}

#[cfg(target_os = "macos")]
fn link_macos_clang_runtime() {
    use std::path::Path;
    use std::process::Command;

    let runtime_dir = Command::new("xcrun")
        .args(["clang", "--print-runtime-dir"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .or_else(|| {
            Command::new("clang")
                .arg("--print-runtime-dir")
                .output()
                .ok()
                .filter(|o| o.status.success())
        })
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

    if let Some(dir) = runtime_dir.filter(|d| Path::new(d).join("libclang_rt.osx.a").is_file()) {
        println!("cargo:rustc-link-search=native={dir}");
        println!("cargo:rustc-link-arg=-L{dir}");
        println!("cargo:rustc-link-arg=-lclang_rt.osx");
    }
}
