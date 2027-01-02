mod editor;
mod edits;
mod export;
mod forward;
mod keys;
mod known_hosts;
mod local;
mod notes;
mod sftp;
mod ssh;
mod state;
mod store;
mod tabs;
mod update;
mod vault;

/// Hi-Way is an app, not a browser: WebView2's browser shortcuts are switched off — F12 /
/// Ctrl+Shift+I / J / C (dev tools), Ctrl+J (downloads), Ctrl+P (print), Ctrl+F / F3 (find),
/// Ctrl+R / F5 (reload), Ctrl+S, Alt+Left / Right (back / forward), Ctrl+Plus / Minus (browser
/// zoom), and the like. The keys still reach the page, so the app's own shortcuts (zoom
/// included) and the terminals keep working; editing keys (Ctrl+C / V / X / A / Z) are unaffected.
fn disable_browser_shortcuts<R: tauri::Runtime>(w: &tauri::WebviewWindow<R>) {
    #[cfg(windows)]
    {
        let r = w.with_webview(|wv| {
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
            use windows_core::Interface;
            let apply = || -> windows_core::Result<()> {
                let settings = unsafe { wv.controller().CoreWebView2()?.Settings()? };
                let s3 = settings.cast::<ICoreWebView2Settings3>()?;
                unsafe { s3.SetAreBrowserAcceleratorKeysEnabled(false) }
            };
            if let Err(e) = apply() {
                eprintln!("could not switch off the browser shortcuts: {e}");
            }
        });
        if let Err(e) = r {
            eprintln!("could not switch off the browser shortcuts: {e}");
        }
    }
    #[cfg(not(windows))]
    let _ = w;
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri_plugin_window_state::StateFlags;
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            // where the window was, how big, and whether it was maximized (saved when Hi-Way exits)
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::POSITION | StateFlags::SIZE | StateFlags::MAXIMIZED)
                .build(),
        )
        .manage(state::AppState::default())
        .manage(sftp::SftpState::default())
        .manage(forward::ForwardState::default())
        .setup(|app| {
            use tauri::Manager;
            if let Some(w) = app.get_webview_window("main") {
                disable_browser_shortcuts(&w);
                // made hidden (tauri.conf.json), so that it does not jump to its place on screen
                let _ = w.show();
                let _ = w.set_focus();
            }
            // plain copies of server files that a crash (or a shutdown) left in the temp folder
            std::thread::spawn(edits::sweep);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // vault (encrypted storage for everything below)
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_set_password,
            vault::vault_older_copies,
            vault::vault_reset,
            vault::vault_get_items,
            vault::vault_set_items,
            // notes: locked ones, images, reminders
            notes::note_unlock,
            notes::note_lock,
            notes::note_image_add,
            notes::note_image_get,
            notes::note_reminder_notify,
            // the tabs to bring back at the next start
            tabs::tabs_load,
            tabs::tabs_save,
            update::update_check,
            // backup files
            export::export_basic,
            export::export_advanced,
            export::import_pick,
            export::import_unlock,
            export::import_apply,
            export::import_cancel,
            // store
            store::store_load,
            store::store_upsert_session,
            store::store_delete_session,
            store::store_set_folders,
            // ssh core
            ssh::ssh_connect,
            ssh::ssh_disconnect,
            ssh::conn_list,
            ssh::conn_check,
            ssh::ssh_hostkey_respond,
            known_hosts::known_hosts_list,
            known_hosts::known_hosts_remove,
            ssh::term_open,
            ssh::term_write,
            ssh::term_resize,
            ssh::term_close,
            // local shells (share term_write / term_resize / term_close)
            local::local_shells,
            local::local_term_open,
            // sftp + local fs
            sftp::sftp_open,
            sftp::sftp_close,
            sftp::sftp_home,
            sftp::sftp_list,
            sftp::sftp_mkdir,
            sftp::sftp_create_file,
            sftp::sftp_remove,
            sftp::sftp_rename,
            sftp::sftp_chmod,
            sftp::sftp_stat,
            sftp::sftp_readlink,
            sftp::sftp_users_groups,
            sftp::sftp_set_props,
            sftp::sftp_dir_size,
            sftp::sftp_checksum,
            sftp::archive::sftp_compress,
            sftp::archive::sftp_extract,
            sftp::sftp_download,
            sftp::sftp_upload,
            sftp::transfer_cancel,
            sftp::local_home,
            sftp::local_drives,
            sftp::local_list,
            sftp::local_mkdir,
            sftp::local_create_file,
            sftp::local_rename,
            sftp::local_remove,
            sftp::local_delete_permanent,
            edits::edit_temp_file,
            edits::edit_temp_synced,
            edits::edit_temp_cleanup,
            edits::edit_temp_leftovers,
            edits::edit_temp_discard,
            sftp::local_mtime,
            editor::editors_list,
            editor::open_in_editor,
            // keys
            keys::key_generate,
            keys::key_inspect,
            keys::key_list_default,
            keys::key_install,
            keys::key_default_dir,
            // forwarding
            forward::forward_start,
            forward::forward_stop,
            forward::forward_list,
        ])
        .build(tauri::generate_context!())
        .expect("error while running Hi-Way")
        .run(|_, event| {
            if let tauri::RunEvent::Exit = event {
                edits::close_all();
                vault::close();
            }
        });
}
