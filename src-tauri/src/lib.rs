mod catalog;
mod commands;
mod config;
mod embedded;
mod player;
mod sidecar;
mod stream;
mod subs;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("exco=info,librqbit=warn")),
        )
        .with_writer(std::io::stderr)
        .try_init();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let state = commands::AppState::new();
            state.embedded.attach(app.handle().clone());
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::search,
            commands::resolve_magnets,
            commands::discover_season,
            commands::resolve_torrent,
            commands::start_stream,
            commands::stream_stats,
            commands::report_playback,
            commands::stop_stream,
            commands::find_subtitles,
            commands::open_in_mpv,
            commands::mpv_open,
            commands::mpv_layout,
            commands::mpv_state,
            commands::mpv_close,
            commands::mpv_set_pause,
            commands::mpv_seek,
            commands::mpv_set_volume,
            commands::mpv_set_mute,
            commands::mpv_set_audio,
            commands::mpv_set_subtitle,
            commands::get_config,
            commands::set_config,
            commands::get_history,
            commands::remove_history,
            commands::clear_history,
            commands::app_info,
            commands::cache_info,
            commands::clear_cache,
            commands::remove_cache_entry,
            commands::get_catalog,
            commands::get_catalog_meta,
        ])
        .build(tauri::generate_context!())
        .expect("could not build exco");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let state = app_handle.state::<commands::AppState>();
            state.embedded.close();
            let sidecar = state.sidecar.clone();
            let streams = state.streams_cell.get().cloned();
            tauri::async_runtime::block_on(async move {
                if let Some(streams) = streams {
                    streams.shutdown().await;
                }
                sidecar.shutdown().await;
            });
        }
    });
}
