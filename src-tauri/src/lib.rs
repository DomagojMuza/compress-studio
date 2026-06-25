mod compress;

use compress::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            compress::inspect_paths,
            compress::run_job,
            compress::cancel_job,
            compress::check_ffmpeg,
            compress::preview_compress,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
