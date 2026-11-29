mod forward;
mod keys;
mod sftp;
mod ssh;
mod state;
mod store;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(state::AppState::default())
        .manage(sftp::SftpState::default())
        .manage(forward::ForwardState::default())
        .invoke_handler(tauri::generate_handler![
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
