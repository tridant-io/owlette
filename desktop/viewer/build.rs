fn main() {
  // a remote page reaches an app command only through a capability, so the
  // command gets a generated permission (allow-swoop-page-state) for
  // capabilities/owlette-pages.json to grant
  tauri_build::try_build(
    tauri_build::Attributes::new()
      .app_manifest(tauri_build::AppManifest::new().commands(&["swoop_page_state"])),
  )
  .expect("failed to run tauri-build");
}
