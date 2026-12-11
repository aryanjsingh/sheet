//! Atomic native app replacement. The helper is this same Rust executable, copied outside
//! the installed bundle before launch, so Windows can replace the executable after exit.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

#[derive(Debug, Serialize, Deserialize)]
pub struct InstallPlan {
    pub parent_pid: u32,
    pub current_app: PathBuf,
    pub staged_app: PathBuf,
    pub backup_app: PathBuf,
    pub relaunch: bool,
}

pub fn maybe_run_helper() -> bool {
    let mut args = std::env::args_os();
    let _ = args.next();
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--install-update")) {
        return false;
    }
    let result = args
        .next()
        .ok_or_else(|| "Missing update plan".to_string())
        .and_then(|path| fs::read(path).map_err(|e| e.to_string()))
        .and_then(|bytes| serde_json::from_slice::<InstallPlan>(&bytes).map_err(|e| e.to_string()))
        .and_then(install);
    if let Err(e) = result {
        eprintln!("Sheet update failed: {e}");
        std::process::exit(1);
    }
    true
}

pub fn prepare(archive: &Path, expected_version: &str, work: &Path) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let app = exe
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or("Not an installed Sheet app")?
        .to_path_buf();
    #[cfg(not(target_os = "macos"))]
    let app = exe.parent().ok_or("No app directory")?.to_path_buf();
    if !crate::platform::bundled().is_some() {
        return Err("Only a standalone Sheet app can install an update".into());
    }
    fs::create_dir_all(work).map_err(|e| e.to_string())?;
    let extracted = work.join("extracted");
    if extracted.exists() {
        return Err("An update extraction already exists; retry with a fresh folder".into());
    }
    fs::create_dir(&extracted).map_err(|e| e.to_string())?;
    // Validate the archive before extraction. No absolute paths or traversal, even in signed releases.
    let listing = crate::platform::no_console(Command::new("tar").args(["-tf"]).arg(archive))
        .output()
        .map_err(|e| e.to_string())?;
    if !listing.status.success() {
        return Err("The update archive could not be inspected".into());
    }
    let names = String::from_utf8(listing.stdout).map_err(|_| "Invalid archive names")?;
    if names.lines().any(|name| !safe_archive_path(name)) {
        return Err("The update archive contains unsafe paths".into());
    }
    let details = crate::platform::no_console(Command::new("tar").args(["-tvf"]).arg(archive))
        .output()
        .map_err(|e| e.to_string())?;
    if !details.status.success() {
        return Err("The update archive metadata could not be inspected".into());
    }
    // Reject links before extraction, not after: an earlier symlink could redirect a later file.
    if String::from_utf8_lossy(&details.stdout)
        .lines()
        .any(|line| !line.starts_with(['-', 'd']))
    {
        return Err(
            "The Rust app update archive must contain only ordinary files and directories".into(),
        );
    }
    let status = if cfg!(target_os = "macos") {
        Command::new("ditto")
            .args(["-x", "-k"])
            .arg(archive)
            .arg(&extracted)
            .status()
    } else {
        crate::platform::no_console(
            Command::new("tar")
                .args(["-xf"])
                .arg(archive)
                .arg("-C")
                .arg(&extracted),
        )
        .status()
    }
    .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("The update archive could not be extracted".into());
    }
    // A symlink outside the stage must never influence bundle inspection or installation.
    validate_links(&extracted, &extracted)?;
    let candidates = fs::read_dir(&extracted)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect::<Vec<_>>();
    let staged = candidates
        .into_iter()
        .find(|p| {
            if cfg!(target_os = "macos") {
                p.join("Contents/Resources/app/BUILD-INFO.json").is_file()
            } else {
                p.join("resources/app/BUILD-INFO.json").is_file()
            }
        })
        .ok_or("No standalone Sheet app in the update")?;
    let info_path = if cfg!(target_os = "macos") {
        staged.join("Contents/Resources/app/BUILD-INFO.json")
    } else {
        staged.join("resources/app/BUILD-INFO.json")
    };
    let info: serde_json::Value =
        serde_json::from_slice(&fs::read(info_path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    validate_metadata(&info, expected_version)?;
    let executable = app_executable(&staged);
    let assets = info_path_for(&staged)
        .parent()
        .ok_or("Missing app resources")?
        .to_path_buf();
    for required in [
        executable,
        assets.join("index.html"),
        assets.join("pkg/sheet_ui.js"),
        assets.join("pkg/sheet_ui_bg.wasm"),
    ] {
        if !required.is_file() {
            return Err(format!("The update is incomplete: {}", required.display()));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if !Command::new("codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(&staged)
            .status()
            .map_err(|e| e.to_string())?
            .success()
        {
            return Err("The downloaded app's code signature is invalid".into());
        }
        // An ad-hoc signature also verifies, so an update that replaces a Developer ID
        // build must come from the same team. Ad-hoc installs keep their old behavior.
        if let Some(team) = team_identifier(&app) {
            if team_identifier(&staged).as_deref() != Some(team.as_str()) {
                return Err("The update was not signed by the same developer as this app".into());
            }
        }
    }
    // Stage beside the target so the final swap is atomic, even if downloads are on another volume.
    let parent = app.parent().ok_or("No application parent")?;
    let staging = parent.join(format!(".Sheet-update-{}", std::process::id()));
    if staging.exists() {
        return Err("A previous app replacement is still pending".into());
    }
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("ditto")
            .arg(&staged)
            .arg(&staging)
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("Could not stage the app beside its install location".into());
        }
    }
    #[cfg(not(target_os = "macos"))]
    copy_tree(&staged, &staging)?;
    let backup = parent.join(format!(".Sheet-before-update-{}", std::process::id()));
    let plan = InstallPlan {
        parent_pid: std::process::id(),
        current_app: app,
        staged_app: staging,
        backup_app: backup,
        relaunch: true,
    };
    let plan_file = work.join("install-plan.json");
    fs::write(
        &plan_file,
        serde_json::to_vec(&plan).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let helper = work.join(if cfg!(windows) {
        "sheet-update-helper.exe"
    } else {
        "sheet-update-helper"
    });
    fs::copy(exe, &helper).map_err(|e| e.to_string())?;
    Ok(plan_file)
}

pub fn launch(plan: &Path) -> Result<(), String> {
    let helper = plan
        .parent()
        .ok_or("No plan directory")?
        .join(if cfg!(windows) {
            "sheet-update-helper.exe"
        } else {
            "sheet-update-helper"
        });
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(plan.parent().ok_or("No plan directory")?.join("update.log"))
        .map_err(|e| e.to_string())?;
    let errors = log.try_clone().map_err(|e| e.to_string())?;
    crate::platform::no_console(Command::new(helper).arg("--install-update").arg(plan))
        .stdin(std::process::Stdio::null())
        .stdout(log)
        .stderr(errors)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}
fn install(plan: InstallPlan) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(120);
    while process_exists(plan.parent_pid) {
        if Instant::now() >= deadline {
            return Err("The running app did not finish saving; it has not been replaced".into());
        }
        thread::sleep(Duration::from_millis(200));
    }
    if let Err(error) = replace_app(&plan.current_app, &plan.staged_app, &plan.backup_app) {
        if plan.relaunch {
            let _ = relaunch(&plan.current_app);
        }
        return Err(error);
    }
    if plan.relaunch {
        if let Err(error) = relaunch(&plan.current_app) {
            // Keep both versions intact while putting the known working version back.
            fs::rename(&plan.current_app, &plan.staged_app)
                .map_err(|e| format!("{error}; could not move failed update aside: {e}"))?;
            fs::rename(&plan.backup_app, &plan.current_app)
                .map_err(|e| format!("{error}; could not restore previous app: {e}"))?;
            let _ = relaunch(&plan.current_app);
            return Err(format!(
                "The update could not launch; the previous app was restored: {error}"
            ));
        }
    }
    // Keep the previous app for recovery. No user files are touched by the replacement.
    Ok(())
}
fn info_path_for(app: &Path) -> PathBuf {
    app.join(if cfg!(target_os = "macos") {
        "Contents/Resources/app/BUILD-INFO.json"
    } else {
        "resources/app/BUILD-INFO.json"
    })
}
/// The Developer ID team of a signed app, or None for an ad-hoc build.
#[cfg(target_os = "macos")]
fn team_identifier(app: &Path) -> Option<String> {
    let output = Command::new("codesign")
        .args(["-dv", "--verbose=4"])
        .arg(app)
        .output()
        .ok()?;
    // codesign prints its details on stderr.
    parse_team_identifier(&String::from_utf8_lossy(&output.stderr))
}
#[cfg(target_os = "macos")]
fn parse_team_identifier(text: &str) -> Option<String> {
    text.lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .filter(|team| *team != "not set")
        .map(str::to_owned)
}
fn app_executable(app: &Path) -> PathBuf {
    app.join(if cfg!(target_os = "macos") {
        "Contents/MacOS/Sheet"
    } else if cfg!(windows) {
        "Sheet.exe"
    } else {
        "Sheet"
    })
}
// Release builds name their target as Node does (darwin/win32, arm64/x64): Sheet 1.x checks
// BUILD-INFO.json with those names before installing an update.
fn node_target() -> (&'static str, &'static str) {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    (platform, arch)
}
fn validate_metadata(info: &serde_json::Value, expected_version: &str) -> Result<(), String> {
    let (platform, arch) = node_target();
    let platform_ok = info["platform"] == platform || info["platform"] == std::env::consts::OS;
    let arch_ok = info["arch"] == arch || info["arch"] == std::env::consts::ARCH;
    if info["version"] != expected_version
        || info["runtime"] != "rust"
        || info["standalone"] != true
        || !platform_ok
        || !arch_ok
    {
        return Err("The downloaded update is not the requested standalone Rust app for this platform and architecture".into());
    }
    Ok(())
}
fn replace_app(current: &Path, staged: &Path, backup: &Path) -> Result<(), String> {
    if backup.exists() {
        return Err("The update backup path already exists".into());
    }
    fs::rename(current, backup).map_err(|e| format!("Could not retain the previous app: {e}"))?;
    if let Err(error) = fs::rename(staged, current) {
        let restore = fs::rename(backup, current);
        return Err(format!(
            "App replacement failed: {error}; restore: {restore:?}"
        ));
    }
    Ok(())
}
fn relaunch(app: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg(app).status().map(|s| s.success());
    #[cfg(not(target_os = "macos"))]
    let result = crate::platform::no_console(&mut Command::new(app_executable(app)))
        .spawn()
        .map(|_| true);
    if result.unwrap_or(false) {
        Ok(())
    } else {
        Err(format!("Could not launch {}", app.display()))
    }
}
fn process_exists(pid: u32) -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut code = 0u32;
            let alive = GetExitCodeProcess(handle, &mut code).is_ok() && code == 259;
            let _ = CloseHandle(handle);
            alive
        }
    }
}
fn safe_archive_path(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(['/', '\\'])
        && !name.contains(':')
        && !name.contains('\\')
        && !name.split('/').any(|part| part == "..")
}
fn validate_links(root: &Path, directory: &Path) -> Result<(), String> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    for entry in fs::read_dir(directory).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let resolved = entry.path().canonicalize().map_err(|e| e.to_string())?;
        if !resolved.starts_with(&root) {
            return Err("Archive link escapes its extraction directory".into());
        }
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            validate_links(&root, &entry.path())?;
        }
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn copy_tree(source: &Path, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for item in fs::read_dir(source).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let target = dest.join(item.file_name());
        if item.file_type().map_err(|e| e.to_string())?.is_dir() {
            copy_tree(&item.path(), &target)?;
        } else {
            fs::copy(item.path(), target).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    #[test]
    fn ad_hoc_signatures_have_no_team_to_pin() {
        let ad_hoc = "Identifier=dev.sheet.desktop\nTeamIdentifier=not set\n";
        assert_eq!(parse_team_identifier(ad_hoc), None);
        let developer = "Identifier=dev.sheet.desktop\nTeamIdentifier=ABCDE12345\n";
        assert_eq!(parse_team_identifier(developer).as_deref(), Some("ABCDE12345"));
        assert_eq!(parse_team_identifier("no signing info"), None);
    }
    #[test]
    fn archive_paths_cannot_escape_the_stage() {
        for unsafe_path in [
            "/tmp/a",
            "../a",
            "Sheet.app/../../a",
            "C:/a",
            "Sheet.app\\..\\a",
        ] {
            assert!(!safe_archive_path(unsafe_path));
        }
        assert!(safe_archive_path("Sheet.app/Contents/MacOS/Sheet"));
    }
    #[test]
    fn update_metadata_rejects_wrong_target_and_incomplete_kind() {
        let (platform, arch) = node_target();
        let mut info = serde_json::json!({"version":"1.2.0","runtime":"rust","standalone":true,"platform":platform,"arch":arch});
        assert!(validate_metadata(&info, "1.2.0").is_ok());
        let rust_named = serde_json::json!({"version":"1.2.0","runtime":"rust","standalone":true,"platform":std::env::consts::OS,"arch":std::env::consts::ARCH});
        assert!(validate_metadata(&rust_named, "1.2.0").is_ok());
        assert!(validate_metadata(&info, "1.3.0").is_err());
        info["arch"] = serde_json::json!("other");
        assert!(validate_metadata(&info, "1.2.0").is_err());
    }
    #[test]
    fn failed_replacement_restores_existing_app() {
        let dir =
            std::env::temp_dir().join(format!("sheet-update-rollback-{}", std::process::id()));
        let current = dir.join("current");
        let staged = dir.join("missing");
        let backup = dir.join("backup");
        fs::create_dir_all(&current).unwrap();
        fs::write(current.join("saved-app"), b"original").unwrap();
        assert!(replace_app(&current, &staged, &backup).is_err());
        assert_eq!(fs::read(current.join("saved-app")).unwrap(), b"original");
        assert!(!backup.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
