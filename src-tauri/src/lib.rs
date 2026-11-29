mod forward;
mod keys;
mod local;
mod sftp;
mod ssh;
mod state;
mod store;
mod vault;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(state::AppState::default())
        .manage(sftp::SftpState::default())
        .manage(forward::ForwardState::default())
        .invoke_handler(tauri::generate_handler![
            // vault (encrypted storage for everything below)
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_set_password,
            vault::vault_reset,
            vault::vault_get_items,
            vault::vault_set_items,
            // store
            store::store_load,
            store::store_upsert_session,
            store::store_delete_session,
            store::store_set_folders,
            // ssh core
            ssh::ssh_connect,
            ssh::ssh_disconnect,
            ssh::conn_list,
            ssh::ssh_hostkey_respond,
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
            sftp::sftp_remove,
            sftp::sftp_rename,
            sftp::sftp_chmod,
            sftp::sftp_download,
            sftp::sftp_upload,
            sftp::transfer_cancel,
            sftp::local_home,
            sftp::local_drives,
            sftp::local_list,
            sftp::local_mkdir,
            sftp::local_rename,
            sftp::local_remove,
            sftp::local_delete_permanent,
            sftp::edit_temp_file,
            sftp::edit_temp_cleanup,
            sftp::local_mtime,
            sftp::open_in_editor,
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
        .run(tauri::generate_context!())
        .expect("error while running Hi-Way");
}
