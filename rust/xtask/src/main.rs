//! Rust-only build and standalone app packaging. Run with `cargo run -p xtask -- build|package`.
use serde_json::json;
use std::{env, fs, io, path::{Path, PathBuf}, process::{Command, ExitCode}, time::{SystemTime, UNIX_EPOCH}};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn main() -> ExitCode {
    match run() { Ok(()) => ExitCode::SUCCESS, Err(e) => { eprintln!("Sheet build: {e}"); ExitCode::FAILURE } }
}
fn run() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize()?;
    let args: Vec<String> = env::args().skip(1).collect();
    let command = args.first().map(String::as_str).unwrap_or("build");
    let debug = args.iter().any(|a| a == "--debug");
    match command {
        "assets" => { build_editor(&root)?; }
        "build" => { build_editor(&root)?; build_native(&root, debug)?; }
        "package" => {
            if !args.iter().any(|a| a == "--no-build") { build_editor(&root)?; build_native(&root, debug)?; }
            let app = package(&root, debug)?;
            if args.iter().any(|a| a == "--install") { install(&app)?; }
        }
        "check-assets" => { check_assets(&root.join("rust/ui/dist"))?; }
        _ => return Err("Usage: cargo run --manifest-path rust/Cargo.toml -p xtask -- assets|build|package [--no-build] [--debug] [--install]|check-assets".into()),
    }
    Ok(())
}
fn execute(command: &mut Command) -> Result<()> {
    eprintln!("  {:?}", command);
    let status = command.status()?;
    if !status.success() { return Err(format!("Build step failed ({status})").into()); }
    Ok(())
}
fn wasm_bindgen(root: &Path) -> Result<PathBuf> {
    let candidates = [env::var_os("WASM_BINDGEN").map(PathBuf::from), Some(root.join("rust/.tools/wasm-bindgen")),
        env::var_os("HOME").map(|p| PathBuf::from(p).join(".cargo/bin/wasm-bindgen"))];
    for candidate in candidates.into_iter().flatten() { if candidate.is_file() { return Ok(candidate); } }
    if Command::new("wasm-bindgen").arg("--version").output().is_ok_and(|o| o.status.success()) { return Ok("wasm-bindgen".into()); }
    Err("Install wasm-bindgen-cli 0.2.128 (`cargo install wasm-bindgen-cli --version 0.2.128 --locked`) or set WASM_BINDGEN to that executable.".into())
}
fn build_editor(root: &Path) -> Result<()> {
    let bindgen = wasm_bindgen(root)?;
    let version = Command::new(&bindgen).arg("--version").output()?;
    if !version.status.success() || !String::from_utf8_lossy(&version.stdout).contains("0.2.128") {
        return Err("The editor requires wasm-bindgen-cli 0.2.128 to match its pinned Rust bindings.".into());
    }
    execute(Command::new("cargo").current_dir(root).args(["build", "--manifest-path", "rust/Cargo.toml", "-p", "sheet-ui", "--target", "wasm32-unknown-unknown", "--release"]))?;
    let pkg = root.join("rust/ui/pkg");
    fs::create_dir_all(&pkg)?;
    execute(Command::new(bindgen).args(["--target", "web", "--no-typescript", "--out-dir"]).arg(&pkg)
        .arg(root.join("rust/target/wasm32-unknown-unknown/release/sheet_ui.wasm")))?;
    stage_assets(root)?;
    Ok(())
}
fn stage_assets(root: &Path) -> Result<()> {
    let out = root.join("rust/ui/dist");
    if out.exists() { fs::remove_dir_all(&out)?; }
    fs::create_dir_all(&out)?;
    for entry in fs::read_dir(root.join("public"))? {
        let entry = entry?;
        if entry.file_type()?.is_file() && matches!(entry.path().extension().and_then(|s| s.to_str()), Some("css" | "svg" | "png" | "ico" | "woff" | "woff2")) {
            fs::copy(entry.path(), out.join(entry.file_name()))?;
        }
    }
    fs::copy(root.join("rust/ui/index.html"), out.join("index.html"))?;
    copy_tree(&root.join("rust/ui/pkg"), &out.join("pkg"))?;
    copy_tree(&root.join("third-party"), &out.join("third-party"))?;
    for entry in fs::read_dir(root.join("rust/ui"))? {
        let entry = entry?;
        if entry.file_type()?.is_file() && entry.path().extension().is_some_and(|s| s == "css") {
            fs::copy(entry.path(), out.join(entry.file_name()))?;
        }
    }
    check_assets(&out)?;
    println!("Rust/WASM editor: {}", out.display());
    Ok(())
}
fn check_assets(dir: &Path) -> Result<()> {
    let html = fs::read_to_string(dir.join("index.html"))?;
    if html.contains("/app/") || html.contains(".mjs") || html.contains("appearance-button") {
        return Err("The Rust editor index still references legacy JavaScript or an appearance toggle.".into());
    }
    if !html.contains("sheet_ui.js") || !html.contains("data-theme=\"dark\"") {
        return Err("The editor must load Rust WASM and set dark mode before first paint.".into());
    }
    for required in ["pkg/sheet_ui.js", "pkg/sheet_ui_bg.wasm", "tokens.css", "spectrum.css", "dashboard.css"] {
        if !dir.join(required).is_file() { return Err(format!("Missing editor asset: {required}").into()); }
    }
    reject_legacy(dir)?;
    Ok(())
}
fn reject_legacy(dir: &Path) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_name() == "node_modules" || entry.file_name() == "node" || entry.path().extension().is_some_and(|e| e == "mjs" || e == "cjs") {
            return Err(format!("Legacy runtime leaked into Rust bundle: {}", entry.path().display()).into());
        }
        if entry.file_type()?.is_dir() { reject_legacy(&entry.path())?; }
    }
    Ok(())
}
fn build_native(root: &Path, debug: bool) -> Result<()> {
    let mut server = Command::new("cargo");
    server.current_dir(root).args(["build", "--manifest-path", "rust/Cargo.toml", "-p", "sheet-server", "-p", "sheet-mcp"]);
    if !debug { server.arg("--release"); }
    execute(&mut server)?;
    let mut desktop = Command::new("cargo");
    desktop.current_dir(root).args(["build", "--manifest-path", "desktop/Cargo.toml"]);
    if !debug { desktop.arg("--release"); }
    execute(&mut desktop)?;
    Ok(())
}
fn copy_tree(source: &Path, dest: &Path) -> io::Result<()> {
    if source.is_file() {
        if let Some(parent) = dest.parent() { fs::create_dir_all(parent)?; }
        fs::copy(source, dest)?;
        return Ok(());
    }
    fs::create_dir_all(dest)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = dest.join(entry.file_name());
        if entry.file_type()?.is_symlink() {
            #[cfg(unix)] std::os::unix::fs::symlink(fs::read_link(entry.path())?, target)?;
            #[cfg(windows)] {
                let original = fs::canonicalize(entry.path())?;
                copy_tree(&original, &target)?;
            }
        } else { copy_tree(&entry.path(), &target)?; }
    }
    Ok(())
}
fn find_chromium(root: &Path) -> Result<PathBuf> {
    if let Some(value) = env::var_os("SHEET_CHROMIUM") {
        let file = PathBuf::from(value);
        if file.is_file() { return Ok(file); }
        return Err("SHEET_CHROMIUM must point to an existing headless Chromium executable.".into());
    }
    let caches = [root.join(".browsers"), root.join("dist/packaged/Sheet.app/Contents/Resources/app/.browsers")];
    for cache in caches {
        if let Ok(entries) = fs::read_dir(cache) {
            let mut entries = entries.filter_map(|e| e.ok()).collect::<Vec<_>>();
            entries.sort_by_key(|e| e.file_name());
            entries.reverse();
            for entry in entries {
                if !entry.file_name().to_string_lossy().starts_with("chromium_headless_shell-") { continue; }
                let names = if cfg!(target_os="macos") {
                    vec![format!("chrome-headless-shell-mac-{}/chrome-headless-shell", if cfg!(target_arch="aarch64") {"arm64"} else {"x64"})]
                } else if cfg!(windows) { vec!["chrome-headless-shell-win64/chrome-headless-shell.exe".into()] }
                else { vec!["chrome-headless-shell-linux64/chrome-headless-shell".into()] };
                for name in names { let file = entry.path().join(name); if file.is_file() { return Ok(file); } }
            }
        }
    }
    Err("A headless Chromium distribution is needed for CSS screenshots/exports. Set SHEET_CHROMIUM to its executable.".into())
}
fn package(root: &Path, debug: bool) -> Result<PathBuf> {
    let assets = root.join("rust/ui/dist");
    check_assets(&assets)?;
    let out = root.join("dist/rust");
    fs::create_dir_all(&out)?;
    let app = if cfg!(target_os="macos") { out.join("Sheet.app") } else { out.join("Sheet") };
    // Only replace this task's generated output, never an installed app or user data.
    if app.exists() { fs::remove_dir_all(&app)?; }
    let (resources, shell) = if cfg!(target_os="macos") {
        (app.join("Contents/Resources"), app.join("Contents/MacOS/Sheet"))
    } else { (app.join("resources"), app.join(if cfg!(windows) {"Sheet.exe"} else {"Sheet"})) };
    copy_tree(&assets, &resources.join("app"))?;
    fs::create_dir_all(shell.parent().ok_or("Missing executable directory")?)?;
    let profile = if debug { "debug" } else { "release" };
    fs::copy(root.join("desktop/target").join(profile).join(if cfg!(windows) {"sheet-desktop.exe"} else {"sheet-desktop"}), &shell)?;
    fs::copy(root.join("rust/target").join(profile).join(if cfg!(windows) {"sheet-mcp.exe"} else {"sheet-mcp"}), shell.parent().ok_or("No executable directory")?.join(if cfg!(windows) {"sheet-mcp.exe"} else {"sheet-mcp"}))?;
    let chromium = find_chromium(root)?;
    copy_tree(chromium.parent().ok_or("Missing Chromium folder")?, &resources.join("app/renderer"))?;
    let ffmpeg = env::var_os("SHEET_FFMPEG").map(PathBuf::from).unwrap_or_else(|| root.join("node_modules/ffmpeg-static").join(if cfg!(windows) {"ffmpeg.exe"} else {"ffmpeg"}));
    if !ffmpeg.is_file() { return Err("Set SHEET_FFMPEG to an ffmpeg executable for video and AVIF export.".into()); }
    fs::copy(ffmpeg, resources.join("app/renderer").join(if cfg!(windows) {"ffmpeg.exe"} else {"ffmpeg"}))?;
    let package: serde_json::Value = serde_json::from_str(&fs::read_to_string(root.join("package.json"))?)?;
    let version = package["version"].as_str().ok_or("No app version")?;
    // Node's target names: installed Sheet 1.x apps compare these before installing an update.
    let (platform, arch) = node_target(env::consts::OS, env::consts::ARCH);
    let info = json!({"version":version,"runtime":"rust","shell":"tauri","editor":"rust-wasm","standalone":true,"platform":platform,"arch":arch,"builtAt":SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs()});
    fs::write(resources.join("app/BUILD-INFO.json"), serde_json::to_vec_pretty(&info)?)?;
    if cfg!(target_os="macos") {
        fs::write(app.join("Contents/Info.plist"), plist(version))?;
        fs::write(app.join("Contents/PkgInfo"), "APPL????")?;
        let icon = root.join("dist/release-icon/Sheet.icns");
        if icon.is_file() { fs::copy(icon, resources.join("Sheet.icns"))?; }
        sign_macos(&app)?;
        let zip = out.join(archive_name(version, env::consts::OS, env::consts::ARCH)?);
        if zip.exists() { fs::remove_file(&zip)?; }
        execute(Command::new("ditto").args(["-c", "-k", "--keepParent"]).arg(&app).arg(&zip))?;
        // Notarization needs a Developer ID signature; it is skipped without credentials.
        if notarize_macos(&zip, &app)? {
            if zip.exists() { fs::remove_file(&zip)?; }
            execute(Command::new("ditto").args(["-c", "-k", "--keepParent"]).arg(&app).arg(&zip))?;
        }
        println!("Archive: {}", zip.display());
    } else if cfg!(windows) {
        let zip = out.join(archive_name(version, env::consts::OS, env::consts::ARCH)?);
        if zip.exists() { fs::remove_file(&zip)?; }
        // Use Windows' libarchive tar; Git's GNU tar cannot create ZIP files.
        let tar = env::var_os("SystemRoot").map(PathBuf::from).ok_or("SystemRoot is not set")?.join("System32/tar.exe");
        execute(Command::new(tar).args(["-a", "-cf"]).arg(&zip).arg("-C").arg(&out).arg("Sheet"))?;
        println!("Archive: {}", zip.display());
    }
    reject_legacy(&resources.join("app"))?;
    println!("Standalone Rust app: {}", app.display());
    Ok(app)
}
/// Sign the app for macOS. The default stays ad-hoc (`-`), which needs nothing.
/// With SHEET_CODESIGN_IDENTITY set to a Developer ID Application identity the
/// nested code is signed first with the hardened runtime, then the bundle, so
/// notarization can accept it. SHEET_ENTITLEMENTS may point at a plist for the
/// nested helpers (Chromium needs JIT entitlements).
fn sign_macos(app: &Path) -> Result<()> {
    let identity = env::var("SHEET_CODESIGN_IDENTITY").unwrap_or_else(|_| "-".into());
    if identity.is_empty() || identity == "-" {
        execute(Command::new("codesign").args(["--force", "--deep", "-s", "-"]).arg(app))?;
        execute(Command::new("codesign").args(["--verify", "--deep", "--strict"]).arg(app))?;
        return Ok(());
    }
    let entitlements = env::var_os("SHEET_ENTITLEMENTS").map(PathBuf::from).filter(|p| p.is_file());
    for item in code_items(app)? {
        let mut command = Command::new("codesign");
        command
            .args(["--force", "--timestamp", "--options", "runtime", "-s"])
            .arg(&identity);
        if item.is_file() {
            if let Some(entitlements) = &entitlements {
                command.arg("--entitlements").arg(entitlements);
            }
        }
        execute(command.arg(&item))?;
    }
    execute(
        Command::new("codesign")
            .args(["--force", "--timestamp", "--options", "runtime", "-s"])
            .arg(&identity)
            .arg(app),
    )?;
    execute(Command::new("codesign").args(["--verify", "--deep", "--strict"]).arg(app))?;
    Ok(())
}

/// Notarize the zipped app and staple the ticket, when credentials are present.
/// Returns whether the archive must be rebuilt afterwards.
fn notarize_macos(zip: &Path, app: &Path) -> Result<bool> {
    let profile = env::var_os("SHEET_NOTARY_PROFILE").filter(|p| !p.is_empty());
    let apple = ["APPLE_ID", "APPLE_TEAM_ID", "APPLE_APP_SPECIFIC_PASSWORD"].map(env::var_os);
    if profile.is_none() && apple.iter().any(Option::is_none) {
        return Ok(false);
    }
    if env::var("SHEET_CODESIGN_IDENTITY").map_or(true, |i| i.is_empty() || i == "-") {
        return Err("Notarization needs SHEET_CODESIGN_IDENTITY set to a Developer ID Application identity.".into());
    }
    let mut command = Command::new("xcrun");
    command.args(["notarytool", "submit"]).arg(zip).arg("--wait");
    if let Some(profile) = profile {
        command.args(["--keychain-profile"]).arg(profile);
    } else if let [Some(id), Some(team), Some(password)] = apple {
        command
            .arg("--apple-id").arg(id)
            .arg("--team-id").arg(team)
            .arg("--password").arg(password);
    }
    execute(&mut command)?;
    execute(Command::new("xcrun").args(["stapler", "staple"]).arg(app))?;
    execute(Command::new("xcrun").args(["stapler", "validate"]).arg(app))?;
    Ok(true)
}

/// Every nested bundle and Mach-O executable inside an app, deepest first, so a
/// signature is never invalidated by signing something it contains.
fn code_items(app: &Path) -> Result<Vec<PathBuf>> {
    let mut items = Vec::new();
    let mut stack = vec![app.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in fs::read_dir(&current)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                let bundle = matches!(
                    path.extension().and_then(|e| e.to_str()),
                    Some("app" | "framework" | "bundle" | "xpc" | "dylib")
                );
                stack.push(path.clone());
                if bundle && path != app {
                    items.push(path);
                }
            } else if kind.is_file() && is_mach_o(&path) {
                items.push(path);
            }
        }
    }
    items.sort_by_key(|path| std::cmp::Reverse(path.components().count()));
    items.dedup();
    Ok(items)
}

fn is_mach_o(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut file) = fs::File::open(path) else { return false };
    let mut magic = [0u8; 4];
    if file.read_exact(&mut magic).is_err() {
        return false;
    }
    matches!(
        magic,
        [0xce, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xce]
            | [0xcf, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xcf]
            | [0xca, 0xfe, 0xba, 0xbe]
            | [0xca, 0xfe, 0xba, 0xbf]
    )
}

fn node_target<'a>(os: &'a str, arch: &'a str) -> (&'a str, &'a str) {
    let platform = match os { "macos" => "darwin", "windows" => "win32", other => other };
    let arch = match arch { "aarch64" => "arm64", "x86_64" => "x64", other => other };
    (platform, arch)
}
fn archive_name(version: &str, platform: &str, arch: &str) -> Result<String> {
    let target = match (platform, arch) {
        ("macos", "aarch64") => "mac-arm64",
        ("macos", "x86_64") => "mac-x64",
        ("windows", "x86_64") => "win-x64",
        _ => return Err(format!("Unsupported update target: {platform}/{arch}").into()),
    };
    Ok(format!("Sheet-{version}-{target}.zip"))
}
fn plist(version: &str) -> String {
    format!(r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Sheet</string><key>CFBundleDisplayName</key><string>Sheet</string>
<key>CFBundleIdentifier</key><string>dev.sheet.desktop</string>
<key>CFBundleExecutable</key><string>Sheet</string><key>CFBundleIconFile</key><string>Sheet.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>{version}</string><key>CFBundleVersion</key><string>{version}</string>
<key>LSMinimumSystemVersion</key><string>12.0</string><key>NSHighResolutionCapable</key><true/>
<key>NSRequiresAquaSystemAppearance</key><false/>
<key>LSApplicationCategoryType</key><string>public.app-category.graphics-design</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>"#)
}
fn install(app: &Path) -> Result<()> {
    if !cfg!(target_os="macos") { return Err("Automatic installation currently targets macOS; the generated folder is portable.".into()); }
    let home = env::var_os("HOME").ok_or("HOME is not set")?;
    let applications = PathBuf::from(home).join("Applications");
    fs::create_dir_all(&applications)?;
    let dest = applications.join("Sheet.app");
    if dest.exists() {
        let backup = applications.join(format!("Sheet.previous-{}.app", SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs()));
        fs::rename(&dest, &backup)?;
        println!("Previous app retained: {}", backup.display());
    }
    execute(Command::new("ditto").arg(app).arg(&dest))?;
    println!("Installed: {}", dest.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archives_match_the_update_feed_names() {
        assert_eq!(archive_name("1.2.0", "macos", "aarch64").unwrap(), "Sheet-1.2.0-mac-arm64.zip");
        assert_eq!(archive_name("1.2.0", "macos", "x86_64").unwrap(), "Sheet-1.2.0-mac-x64.zip");
        assert_eq!(archive_name("1.2.0", "windows", "x86_64").unwrap(), "Sheet-1.2.0-win-x64.zip");
        assert!(archive_name("1.2.0", "windows", "aarch64").is_err());
        assert_eq!(node_target("macos", "aarch64"), ("darwin", "arm64"));
        assert_eq!(node_target("windows", "x86_64"), ("win32", "x64"));
    }
    fn scratch_dir() -> PathBuf {
        let dir = env::temp_dir().join(format!("sheet-xtask-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    #[test]
    fn signing_finds_nested_macho_innermost_first() {
        let temp = scratch_dir();
        let app = temp.join("Sheet.app/Contents");
        let helper = app.join("Frameworks/Helper.app/Contents/MacOS/Helper");
        let main = app.join("MacOS/Sheet");
        for path in [&helper, &main] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            // 64-bit Mach-O little endian.
            fs::write(path, [0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]).unwrap();
        }
        fs::create_dir_all(app.join("Resources")).unwrap();
        fs::write(app.join("Resources/data.json"), b"{}").unwrap();
        let items = code_items(&temp.join("Sheet.app")).unwrap();
        let helper_at = items.iter().position(|p| p == &helper).unwrap();
        let main_at = items.iter().position(|p| p == &main).unwrap();
        assert!(helper_at < main_at, "nested code is signed before its container");
        assert!(items.contains(&app.join("Frameworks/Helper.app")));
        assert!(!items.iter().any(|p| p.ends_with("data.json")));
        fs::remove_dir_all(temp).unwrap();
    }
    #[test]
    fn mach_o_magics_are_recognized() {
        let temp = scratch_dir();
        for magic in [[0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe]] {
            let path = temp.join("binary");
            fs::write(&path, magic).unwrap();
            assert!(is_mach_o(&path));
        }
        let text = temp.join("text");
        fs::write(&text, b"#!/bin/sh\n").unwrap();
        assert!(!is_mach_o(&text));
        assert!(!is_mach_o(&temp.join("missing")));
        fs::remove_dir_all(temp).unwrap();
    }
    #[test]
    fn app_metadata_does_not_depend_on_node_or_electron() {
        let xml = plist("1.2.0");
        assert!(xml.contains("dev.sheet.desktop"));
        assert!(xml.contains("NSAllowsLocalNetworking"));
        assert!(!xml.to_lowercase().contains("electron"));
        assert!(!xml.to_lowercase().contains("node"));
    }
}
