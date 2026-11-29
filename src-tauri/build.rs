fn main() {
    // The app manifest (Common Controls v6) is embedded by us instead of tauri-build, because
    // tauri-build links it into the app binary only. Test binaries link the same Windows deps
    // (TaskDialogIndirect etc.) and crash at startup with STATUS_ENTRYPOINT_NOT_FOUND without it.
    // One resource, linked into every artifact => no duplicate manifests in the shipped exe.
    let windows = tauri_build::WindowsAttributes::new_without_app_manifest();
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("failed to run tauri-build");

    if std::env::var("CARGO_CFG_WINDOWS").is_ok() {
        println!("cargo:rerun-if-changed=windows/manifest.rc");
        println!("cargo:rerun-if-changed=windows/app.manifest");
        embed_resource::compile_for_everything("windows/manifest.rc", embed_resource::NONE)
            .manifest_optional()
            .expect("failed to embed the Windows app manifest");
    }
}
