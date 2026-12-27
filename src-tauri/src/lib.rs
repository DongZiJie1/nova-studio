mod agent_api;
mod agent_manager;
mod agent_process;
mod commands;
mod datasets;
mod experiments;
mod todo_images;
mod nova_host_process;
mod rpc_types;
mod scheduled_tasks;
mod persistent_agents;
mod scheduler;
mod worktree;

use agent_manager::AgentManager;
use commands::AgentManagerState;
use std::sync::Arc;
use tauri::{Emitter, Manager};

#[cfg(desktop)]
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem, PredefinedMenuItem},
        tray::TrayIconBuilder,
    };

    let version = app.package_info().version.to_string();
    let app_info = MenuItem::with_id(
        app,
        "app_info",
        format!("Nova Studio  v{}", version),
        false,
        None::<&str>,
    )?;
    let status = MenuItem::with_id(app, "status", "●  应用正在运行", false, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let show = MenuItem::with_id(app, "show", "打开 Nova Studio", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Nova Studio", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&app_info, &status, &separator, &show, &quit])?;

    let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-icon.png"))?;
    TrayIconBuilder::with_id("nova-studio-tray")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .tooltip("Nova Studio")
        .icon(tray_icon)
        .icon_as_template(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::init();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Focused(true)) {
                if let Some(manager) = window.try_state::<AgentManagerState>() {
                    manager.0.wake_inbox();
                }
            }
            #[cfg(desktop)]
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                if let Some(pet) = window.get_webview_window("desktop-pet") {
                    let _ = pet.destroy();
                }
            }
        })
        .setup(|app| {
            #[cfg(desktop)]
            setup_tray(app)?;

            if let (Some(main), Some(pet)) = (
                app.get_webview_window("main"),
                app.get_webview_window("desktop-pet"),
            ) {
                if let (Ok(Some(monitor)), Ok(size)) = (main.current_monitor(), pet.outer_size()) {
                    let area = monitor.work_area();
                    let margin = (24.0 * monitor.scale_factor()) as i32;
                    let position = tauri::PhysicalPosition::new(
                        area.position.x + (area.size.width as i32 - size.width as i32 - margin).max(0),
                        area.position.y + (area.size.height as i32 - size.height as i32 - margin).max(0),
                    );
                    if let Err(error) = pet.set_position(position) {
                        log::warn!("Failed to position desktop pet: {error}");
                    }
                }
            }

            // Determine the path to the nova CLI
            // Priority: env var > bundled sidecar (prod) > global npm > dev paths
            let cli_path = resolve_cli_path(app.handle());

            // Bun-compiled binaries look for resource dirs (theme/, export-html/, assets/)
            // next to the executable. Tauri bundles these into Resources/binaries/ instead.
            // Create symlinks so the binary can find them at runtime.
            if let Some(bin_dir) = std::path::Path::new(&cli_path).parent() {
                if let Ok(resource_dir) = app.handle().path().resource_dir() {
                    // Tauri resources preserve the src-tauri/ directory structure
                    let bundled_base = resource_dir.join("binaries");
                    for dir_name in &["theme", "export-html", "assets"] {
                        let bin_resource = bin_dir.join(dir_name);
                        if !bin_resource.exists() {
                            let bundled_resource = bundled_base.join(dir_name);
                            if bundled_resource.exists() {
                                log::info!(
                                    "Linking {} -> {}",
                                    bundled_resource.display(),
                                    bin_resource.display()
                                );
                                #[cfg(unix)]
                                let link_result =
                                    std::os::unix::fs::symlink(&bundled_resource, &bin_resource);
                                #[cfg(windows)]
                                let link_result = std::os::windows::fs::symlink_dir(
                                    &bundled_resource,
                                    &bin_resource,
                                );
                                if let Err(e) = link_result {
                                    log::warn!("Failed to symlink {}: {}", dir_name, e);
                                }
                            } else {
                                log::warn!(
                                    "Resource dir not found in bundle: {}",
                                    bundled_resource.display()
                                );
                            }
                        }
                    }
                }
            }

            // Create the central AgentManager
            let state_path = app.handle().path().app_data_dir()?.join("agents.json");
            if let Some(directory) = state_path.parent() {
                std::fs::create_dir_all(directory)?;
            }
            let studio_lock = std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(state_path.with_file_name("studio.lock"))?;
            studio_lock.try_lock()?;
            app.manage(studio_lock);
            let manager = Arc::new(AgentManager::new(cli_path, state_path));

            let restore_manager = manager.clone();
            tauri::async_runtime::block_on(async move {
                if let Err(error) = restore_manager.restore().await {
                    log::error!("Failed to restore Studio state: {}", error);
                }
            });

            // Restore the delegated task registry before the hub API starts so
            // recovered (orphaned) task states are visible immediately.
            let registry = agent_api::TaskRegistry::default();
            let tasks_path = app.handle().path().app_data_dir()?.join("tasks.json");
            let restore_registry = registry.clone();
            tauri::async_runtime::block_on(async move {
                restore_registry.set_state_path(tasks_path).await;
                if let Err(error) = restore_registry.restore().await {
                    log::error!("Failed to restore task registry: {}", error);
                }
            });

            // Start the HTTP API server for agent tools
            let manager_clone = manager.clone();
            let api_registry = registry.clone();
            let api_port = 9528; // fixed port for now
            tauri::async_runtime::spawn(async move {
                match agent_api::start_api_server(manager_clone.clone(), api_port, api_registry)
                    .await
                {
                    Ok(port) => {
                        manager_clone
                            .set_hub_url(format!("http://127.0.0.1:{}", port))
                            .await;
                        log::info!("Agent API available at http://127.0.0.1:{}", port);
                    }
                    Err(e) => log::error!("Failed to start agent API: {}", e),
                }
            });

            // Store AgentManager as Tauri managed state
            app.manage(AgentManagerState(manager.clone()));
            app.manage(commands::TaskRegistryState(registry));

            // Start the scheduled-task scheduler (定时任务) after the manager is ready.
            let scheduler_handle = scheduler::SchedulerHandle::spawn(
                app.handle().clone(),
                manager.clone(),
            );
            app.manage(scheduler_handle);

            // Set up event forwarding: agent events → Tauri frontend events
            let app_handle = app.handle().clone();
            let manager_ref = app.state::<AgentManagerState>().0.clone();
            tauri::async_runtime::spawn(async move {
                let mut rx = manager_ref.subscribe_global();
                loop {
                    let (agent_id, mut event) = match rx.recv().await {
                        Ok(event) => event,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    };
                    log::debug!(
                        "[event] -> frontend: agent={} type={}",
                        agent_id,
                        msg_type(&event)
                    );
                    if agent_id == "agent-nova-personal" && event["command"] == "get_messages" {
                        manager_ref.label_old_reports(&mut event);
                    }
                    if event["type"] == "personal_attention" && event["heartbeat"] == true {
                        if let Some(window) = app_handle.get_webview_window("main") {
                            if !window.is_focused().unwrap_or(true) {
                                let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
                            }
                        }
                    }
                    let payload = serde_json::json!({
                        "agentId": agent_id,
                        "event": event,
                    });
                    let _ = app_handle.emit("agent-event", &payload);
                }
            });

            let reader = manager.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                    if let Err(error) = reader.wx_run(false, None).await {
                        log::warn!("WeChat reader: {error}");
                    }
                }
            });
            let curator = manager.clone();
            tauri::async_runtime::spawn(async move { curator.inbox_loop().await });
            manager.next_builtin_check("heartbeat", 60);
            let heartbeat_manager = manager.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                    if let Err(error) = heartbeat_manager.heartbeat().await {
                        log::warn!("Nova heartbeat failed: {error}");
                    }
                    heartbeat_manager.next_builtin_check("heartbeat", 15 * 60);
                    tokio::time::sleep(std::time::Duration::from_secs(14 * 60)).await;
                }
            });
            let reflection_manager = manager.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    if let Err(error) = reflection_manager.reflect_if_due().await {
                        log::warn!("Nova reflection failed: {error}");
                    }
                    reflection_manager.next_builtin_check("reflection", 15 * 60);
                    tokio::time::sleep(std::time::Duration::from_secs(15 * 60)).await;
                }
            });
            tauri::async_runtime::spawn(async move {
                loop {
                    if let Err(error) = manager.resume_personal_agent().await {
                        log::warn!("Failed to resume the personal agent: {error}");
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            datasets::pick_dataset, datasets::preview_dataset,
            experiments::read_experiments, experiments::save_experiments,
            persistent_agents::list_persistent_agents,
            persistent_agents::list_installed_agent_skills,
            persistent_agents::list_agent_tools,
            persistent_agents::save_persistent_agent,
            persistent_agents::delete_persistent_agent,
            persistent_agents::run_persistent_agent,
            persistent_agents::get_persistent_agent_memory,
            persistent_agents::archive_persistent_agent_memory,
            commands::ensure_personal_agent,
            commands::set_personal_workspace,
            agent_manager::werss::weread_auth,
            agent_manager::wechat::open_wechat_article,
            agent_manager::wechat::builtin_bots,
            agent_manager::wechat::save_wechat_reader,
            agent_manager::wechat::run_wechat_reader,
            agent_manager::inbox::inbox_status,
            agent_manager::inbox::curate_inbox,
            agent_manager::inbox::dismiss_inbox_item,
            agent_manager::heartbeat::heartbeat_settings,
            agent_manager::heartbeat::save_heartbeat,
            commands::personal_reflection_enabled,
            commands::set_personal_reflection,
            commands::spawn_agent,
            commands::stop_agent,
            commands::list_agents,
            commands::get_agent_info,
            commands::activate_agent,
            commands::send_prompt,
            commands::ask_temporary,
            commands::abort_agent,
            commands::steer_agent,
            commands::cancel_agent,
            commands::force_stop_agent,
            commands::retry_agent,
            commands::retry_task,
            commands::cancel_task,
            commands::list_agent_tasks,
            commands::new_session,
            commands::request_messages,
            commands::personal_history_page,
            commands::fork_session,
            commands::set_message_feedback,
            commands::compact_session,
            commands::set_session_name,
            commands::send_extension_ui_response,
            commands::list_project_files,
            commands::request_session_stats,
            commands::request_execution_traces,
            commands::request_context_snapshot,
            commands::revert_file_change,
            commands::get_model_catalog,
            commands::set_model,
            commands::set_tool_permission_mode,
            commands::respond_tool_permission,
            commands::check_worktree_available,
            commands::get_worktree_status,
            commands::get_worktree_diff,
            commands::accept_worktree,
            commands::reject_worktree,
            commands::save_model_configuration,
            commands::get_model_configurations,
            commands::delete_model_configuration,
            commands::delete_provider_configuration,
            commands::get_search_settings,
            commands::save_search_settings,
            commands::get_user_memory,
            commands::save_user_memory,
            commands::delete_user_memory,
            commands::set_user_memory_enabled,
            commands::get_fact_memory,
            commands::get_fact_memory_source,
            commands::get_memory_suggestions,
            commands::update_fact_memory,
            commands::set_memory_retrieval_interval,
            commands::resolve_memory_suggestion,
            commands::list_todos,
            todo_images::save_todo_image,
            todo_images::read_todo_image,
            commands::create_todo,
            commands::update_todo,
            commands::delete_todo,
            commands::append_todo_progress,
            commands::edit_todo_progress,
            commands::delete_todo_progress,
            scheduled_tasks::proactive::bot_work,
            scheduled_tasks::proactive::save_bot_work,
            scheduled_tasks::list_scheduled_tasks,
            scheduled_tasks::create_scheduled_task,
            scheduled_tasks::update_scheduled_task,
            scheduled_tasks::delete_scheduled_task,
            scheduled_tasks::set_scheduled_task_enabled,
            scheduled_tasks::record_scheduled_run_result,
            scheduler::run_scheduled_task_now,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            if let tauri::RunEvent::ExitRequested { .. } = event {
                let manager = app.state::<AgentManagerState>().0.clone();
                tauri::async_runtime::block_on(async move {
                    if let Err(error) = manager.shutdown().await {
                        log::error!("Failed to shut down Nova host: {error}");
                    }
                });
            }
        });
}

/// Resolve the path to the nova CLI entry point
///
/// Search order:
/// 1. NOVA_CLI_PATH env var (explicit override)
/// 2. Bundled sidecar (production only - check binaries/ dir)
/// 3. `nova` command in PATH (global npm install)
/// 4. Dev mode relative paths
fn resolve_cli_path(app_handle: &tauri::AppHandle) -> String {
    // 1. Explicit env var override (highest priority)
    if let Ok(path) = std::env::var("NOVA_CLI_PATH") {
        if std::path::Path::new(&path).exists() {
            log::info!("Using nova CLI from NOVA_CLI_PATH: {}", path);
            return path;
        }
    }

    // Cross-repository features must use the matching local Nova build in dev.
    // Falling back to an older globally installed CLI can leave Studio waiting
    // for RPC commands that version does not implement.
    #[cfg(dev)]
    {
        let local_nova = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../nova/packages/nova/dist/cli.js");
        if local_nova.exists() {
            let path = local_nova
                .canonicalize()
                .unwrap_or(local_nova)
                .to_string_lossy()
                .into_owned();
            log::info!("Using workspace Nova build: {}", path);
            return path;
        }
    }

    // 2. Try bundled sidecar (production only - dev doesn't bundle externalBin)
    #[cfg(not(dev))]
    {
        // Tauri sidecars are placed next to the main executable (Contents/MacOS/)
        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                let nova_path = exe_dir.join("nova");
                if nova_path.exists() {
                    log::info!("Using bundled nova: {}", nova_path.display());
                    return nova_path.to_string_lossy().to_string();
                }
            }
        }
        // Fallback: check Resources directory
        if let Some(resource_dir) = app_handle.path().resource_dir().ok() {
            let nova_path = resource_dir.join("nova");
            if nova_path.exists() {
                log::info!("Using bundled nova: {}", nova_path.display());
                return nova_path.to_string_lossy().to_string();
            }
        }
    }

    // 3. Try to find `nova` in PATH (user did npm i -g)
    #[cfg(unix)]
    let which_cmd = "which";
    #[cfg(windows)]
    let which_cmd = "where";
    if let Ok(output) = std::process::Command::new(which_cmd).arg("nova").output() {
        if output.status.success() {
            let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
            log::info!("Found nova in PATH: {}", path);
            return path;
        }
    }

    log::warn!("Could not find nova CLI. Install it: npm link @dongzijie1/nova");
    "nova".to_string()
}

fn msg_type(msg: &serde_json::Value) -> String {
    msg.get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string()
}
