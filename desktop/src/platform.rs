// What differs between the Mac and Windows apps: where a standalone build keeps its files, and
// how alerts, links and the clipboard reach the system.
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

// A standalone build (scripts/package.mjs) keeps the app code and its own Node beside the shell:
// Sheet.app/Contents/Resources on macOS, resources\ next to Sheet.exe on Windows.
pub fn bundled() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    #[cfg(not(windows))]
    let resources = exe.parent()?.parent()?.join("Resources");
    #[cfg(windows)]
    let resources = exe.parent()?.join("resources");
    resources.join("app").join("BUILD-INFO.json").is_file().then_some(resources)
}

pub fn bundled_node(resources: &Path) -> PathBuf {
    if cfg!(windows) { resources.join("node").join("node.exe") } else { resources.join("node").join("bin").join("node") }
}

// Apps opened from Finder get a minimal PATH, so look where Node is usually installed.
pub const NODE_DIRS: &[&str] = if cfg!(windows) { &[] } else { &["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] };

// Same folder as os.homedir() in Node.
pub fn home() -> PathBuf {
    PathBuf::from(std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default())
}

// Child processes of the windowless Windows app would otherwise each open a console window.
pub fn no_console(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

#[cfg(not(windows))]
pub fn alert(title: &str, message: &str) {
    let quote = |s: &str| format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""));
    let script = format!("display alert {} message {} as critical", quote(title), quote(message));
    let _ = Command::new("osascript").arg("-e").arg(script).status();
}

#[cfg(windows)]
pub fn alert(title: &str, message: &str) {
    use windows::core::HSTRING;
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND};
    unsafe { MessageBoxW(None, &HSTRING::from(message), &HSTRING::from(title), MB_OK | MB_ICONERROR | MB_SETFOREGROUND); }
}

// Opens a web link in the browser, or a folder in Finder / Explorer.
#[cfg(not(windows))]
pub fn open_external(target: &str) {
    let _ = Command::new("open").arg(target).status();
}

#[cfg(windows)]
pub fn open_external(target: &str) {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(target), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL); }
}

pub fn copy(text: &str) {
    let tool = if cfg!(windows) { "clip" } else { "pbcopy" };
    if let Ok(mut child) = no_console(Command::new(tool).stdin(Stdio::piped())).spawn() {
        if let Some(mut stdin) = child.stdin.take() { let _ = stdin.write_all(text.as_bytes()); }
        let _ = child.wait();
    }
}
