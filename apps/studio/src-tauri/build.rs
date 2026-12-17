fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "open_studio",
        "backup_arm",
        "backup_chunk",
        "studio_busy",
        "save_bundle",
        "studio_merge_available",
        "merge_session",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).unwrap();
}
