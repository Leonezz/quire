fn main() {
    #[cfg(target_os = "macos")]
    link_macos_clang_runtime();
    tauri_build::build()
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
