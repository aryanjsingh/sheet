fn main() {
    // The editor is a remote page (the local server), so the shell's commands need explicit
    // permissions; capabilities/editor.json grants them to that origin only.
    let commands = tauri_build::AppManifest::new().commands(&[
        "sheet_reload",
        "sheet_install_update",
        "sheet_window",
        "sheet_menu",
        "sheet_probe",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("tauri build");
}
