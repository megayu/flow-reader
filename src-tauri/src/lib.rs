use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use tauri::{Emitter, Manager, WindowEvent};

mod atomic_file;
mod diagnostics;
pub mod dictionary;
mod file_manager;
mod storage;
mod storage_activity;
mod tasks;
mod translation;

const OPEN_FILES_EVENT: &str = "flow-open-files";

#[cfg(target_os = "windows")]
struct NativeWindowIcons {
    small: isize,
    big: isize,
}

#[cfg(target_os = "windows")]
impl Drop for NativeWindowIcons {
    fn drop(&mut self) {
        use windows_sys::Win32::UI::WindowsAndMessaging::DestroyIcon;

        unsafe {
            DestroyIcon(self.small as _);
            DestroyIcon(self.big as _);
        }
    }
}

#[cfg(target_os = "windows")]
fn register_native_window_icons(window: &tauri::WebviewWindow) -> std::io::Result<NativeWindowIcons> {
    use windows_sys::Win32::{
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
            WindowsAndMessaging::{
                ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_DEFAULTCOLOR, LoadImageW, SM_CXICON, SM_CXSMICON, SM_CYICON,
                SM_CYSMICON, SendMessageW, WM_SETICON,
            },
        },
    };

    const APP_ICON_RESOURCE_ID: usize = 32512;

    let hwnd = window
        .hwnd()
        .map_err(|error| std::io::Error::other(error.to_string()))?
        .0 as _;
    let module = unsafe { GetModuleHandleW(std::ptr::null()) };
    if module.is_null() {
        return Err(std::io::Error::last_os_error());
    }

    let dpi = unsafe { GetDpiForWindow(hwnd) };
    let small_width = unsafe { GetSystemMetricsForDpi(SM_CXSMICON, dpi) };
    let small_height = unsafe { GetSystemMetricsForDpi(SM_CYSMICON, dpi) };
    let big_width = unsafe { GetSystemMetricsForDpi(SM_CXICON, dpi) };
    let big_height = unsafe { GetSystemMetricsForDpi(SM_CYICON, dpi) };
    let resource = APP_ICON_RESOURCE_ID as *const u16;
    let small = unsafe { LoadImageW(module, resource, IMAGE_ICON, small_width, small_height, LR_DEFAULTCOLOR) };
    if small.is_null() {
        return Err(std::io::Error::last_os_error());
    }

    let big = unsafe { LoadImageW(module, resource, IMAGE_ICON, big_width, big_height, LR_DEFAULTCOLOR) };
    if big.is_null() {
        unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::DestroyIcon(small as _);
        }
        return Err(std::io::Error::last_os_error());
    }

    unsafe {
        SendMessageW(hwnd, WM_SETICON, ICON_SMALL as _, small as _);
        SendMessageW(hwnd, WM_SETICON, ICON_BIG as _, big as _);
    }

    Ok(NativeWindowIcons {
        small: small as isize,
        big: big as isize,
    })
}

#[derive(Default)]
struct PendingOpenFileState {
    paths: Vec<PathBuf>,
    listener_ready: bool,
}

#[derive(Default)]
struct PendingOpenFiles(Mutex<PendingOpenFileState>);

#[derive(Default)]
struct AppCloseCoordinator(AtomicBool);

#[tauri::command]
fn get_window_ui_state(app: tauri::AppHandle) -> Result<storage::WindowUiState, String> {
    storage::runtime_window_ui_state(&app)
}

#[tauri::command]
fn save_app_state(
    window: tauri::Window,
    storage: storage_activity::StorageAccess<'_, storage::AppStorage>,
    close_state: storage::AppCloseInput,
) -> Result<(), String> {
    storage::persist_app_close_state(&window, &storage, close_state)
}

#[tauri::command]
fn persist_app_close_state(
    window: tauri::Window,
    storage: storage_activity::StorageAccess<'_, storage::AppStorage>,
    coordinator: tauri::State<'_, AppCloseCoordinator>,
    close_state: storage::AppCloseInput,
) -> Result<(), String> {
    if !coordinator.0.load(Ordering::SeqCst) {
        return Err("app close was not requested".to_string());
    }
    storage::persist_app_close_state(&window, &storage, close_state)?;
    if !coordinator.0.swap(false, Ordering::SeqCst) || !storage_activity::begin_exit() {
        return Err("app close was cancelled".to_string());
    }
    begin_app_exit(window.app_handle().clone());
    Ok(())
}

#[tauri::command]
fn cancel_app_close(state: tauri::State<'_, AppCloseCoordinator>) {
    state.0.store(false, Ordering::SeqCst);
}

fn begin_app_exit(app: tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        app.exit(0);
        return;
    };
    let _ = window.hide();
    std::thread::spawn(move || {
        if let Some(tasks) = app.try_state::<tasks::TaskService>() {
            tasks.begin_shutdown();
            tasks.cancel_background();
        }
        if let Some(storage) = app.try_state::<storage::AppStorage>() {
            storage.flush_for_exit();
            if let Err(error) = storage::cleanup_all_external_book_heavy_files(&storage) {
                eprintln!("Failed to cleanup external book files: {error}");
            }
        }
        app.exit(0);
    });
}

#[tauri::command]
async fn list_system_fonts() -> Result<Vec<system_fonts::SystemFont>, String> {
    tauri::async_runtime::spawn_blocking(system_fonts::list)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn resolve_legacy_font(value: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || system_fonts::resolve_legacy(&value))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn take_pending_open_paths(state: tauri::State<'_, PendingOpenFiles>) -> Vec<String> {
    let mut pending = state.0.lock().expect("pending open file lock poisoned");
    pending.listener_ready = true;

    pending
        .paths
        .drain(..)
        .map(|path| path.to_string_lossy().to_string())
        .collect()
}

#[tauri::command]
fn filter_directory_paths(paths: Vec<String>) -> Vec<String> {
    paths.into_iter().filter(|path| Path::new(path).is_dir()).collect()
}

#[tauri::command]
fn write_annotation_export(output_path: String, contents: String) -> Result<(), String> {
    let _permit = storage_activity::StorageOperation::enter()?;
    fs::write(PathBuf::from(output_path), contents).map_err(|error| error.to_string())
}

#[tauri::command]
fn is_devtools_enabled() -> bool {
    cfg!(feature = "devtools")
}

#[tauri::command]
fn toggle_devtools(window: tauri::WebviewWindow) {
    #[cfg(feature = "devtools")]
    {
        if window.is_devtools_open() {
            window.close_devtools();
        } else {
            window.open_devtools();
        }
    }

    #[cfg(not(feature = "devtools"))]
    {
        let _ = window;
    }
}

fn valid_external_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    !url.is_empty()
        && url.len() <= 8192
        && !url.chars().any(char::is_control)
        && (lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:"))
}

fn spawn_external_url_command(url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url])
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("failed to open external URL: {error}"))
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("failed to open external URL: {error}"))
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("failed to open external URL: {error}"))
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
    {
        let _ = url;
        Err("opening external URLs is not supported on this platform".to_string())
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    if !valid_external_url(&url) {
        return Err("only http, https, and mailto URLs can be opened externally".to_string());
    }

    spawn_external_url_command(&url)
}

fn collect_epub_paths<I, P>(paths: I) -> Vec<PathBuf>
where
    I: IntoIterator<Item = P>,
    P: Into<PathBuf>,
{
    let paths = paths.into_iter().map(Into::into).collect::<Vec<PathBuf>>();
    // Protocol activation must never double as a request to open local files.
    if paths
        .iter()
        .any(|path| path.to_str().is_some_and(is_flow_reader_deep_link))
    {
        return Vec::new();
    }
    paths.into_iter().filter(|path| is_epub_file(path)).collect()
}

fn is_epub_file(path: &Path) -> bool {
    storage::is_epub_file(path)
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn is_flow_reader_deep_link(value: &str) -> bool {
    tauri::Url::parse(value).is_ok_and(|url| url.scheme() == "flow-reader")
}

fn dispatch_open_paths(app: &tauri::AppHandle, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }

    {
        let state = app.state::<PendingOpenFiles>();
        let mut pending = state.0.lock().expect("pending open file lock poisoned");
        if !pending.listener_ready {
            pending.paths.extend(paths);
            return;
        }
    }

    let payload = paths
        .iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect::<Vec<_>>();
    if let Some(window) = app.get_webview_window("main") {
        focus_main_window(app);
        let _ = window.emit(OPEN_FILES_EVENT, payload);
    }
}

#[cfg(target_os = "macos")]
fn collect_opened_epub_urls(urls: Vec<tauri::Url>) -> Vec<PathBuf> {
    collect_epub_paths(urls.into_iter().filter_map(|url| url.to_file_path().ok()))
}

#[cfg(target_os = "macos")]
fn macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};

    // Tauri's predefined Quit calls terminate: directly, bypassing the main window's close handler.
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(application)) = menu.items()?.first() {
        let label = PredefinedMenuItem::quit(app, None)?.text()?;
        for (index, item) in application.items()?.into_iter().enumerate() {
            if let MenuItemKind::Predefined(item) = item
                && item.text()? == label
            {
                let quit = MenuItem::new(app, label, true, Some("Cmd+Q"))?;
                application.remove(&item)?;
                application.insert(&quit, index)?;
                let id = quit.id().clone();
                app.on_menu_event(move |app, event| {
                    if event.id() == &id
                        && let Some(window) = app.get_webview_window("main")
                    {
                        let _ = window.close();
                    }
                });
                break;
            }
        }
    }
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Windows single-instance IPC uses an unescaped pipe as its argv separator.
    // Reject it before the plugin can turn one URL into additional file arguments.
    #[cfg(windows)]
    if std::env::args_os()
        .skip(1)
        .any(|arg| arg.to_string_lossy().contains('|'))
    {
        return;
    }

    let pending_open_files = collect_epub_paths(std::env::args_os().skip(1));

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let has_deep_link = argv.iter().any(|arg| is_flow_reader_deep_link(arg));
            let paths = collect_epub_paths(argv);
            if has_deep_link {
                focus_main_window(app);
            }
            dispatch_open_paths(app, paths);
        }))
        .plugin(tauri_plugin_deep_link::init());

    #[cfg(feature = "updater")]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_menu);

    builder
        .register_uri_scheme_protocol("dictionary", |context, request| {
            let Ok(_operation) = storage_activity::StorageOperation::enter() else {
                return tauri::http::Response::builder().status(503).body(Vec::new()).unwrap();
            };
            dictionary::mdict::resource_protocol_response(context.app_handle(), request)
        })
        .register_asynchronous_uri_scheme_protocol("epub", |context, request, responder| {
            let app = context.app_handle().clone();
            drop(tauri::async_runtime::spawn_blocking(move || {
                let Ok(_operation) = storage_activity::StorageOperation::enter() else {
                    responder.respond(tauri::http::Response::builder().status(503).body(Vec::new()).unwrap());
                    return;
                };
                responder.respond(storage::archive_resource_protocol_response(&app, request));
            }));
        })
        .manage(PendingOpenFiles(Mutex::new(PendingOpenFileState {
            paths: pending_open_files,
            listener_ready: false,
        })))
        .manage(AppCloseCoordinator::default())
        .manage(storage::RuntimeWindowState::default())
        .manage(tasks::TaskService::default())
        .manage(storage::SearchRequests::default())
        .manage(dictionary::create_http_client().expect("dictionary HTTP client"))
        .manage(translation::TranslationHttpClient::new().expect("translation HTTP client"))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(target_os = "linux")]
            {
                use tauri_plugin_deep_link::DeepLinkExt;

                // AppImages need runtime registration to associate URLs with their current path.
                if let Err(error) = app.deep_link().register_all() {
                    eprintln!("Failed to register deep links: {error}");
                }
            }

            let storage = match storage::AppStorage::load(app.handle()) {
                Ok(storage) => storage,
                Err(error) => {
                    use tauri_plugin_dialog::DialogExt;
                    app.dialog().message(error.clone()).title("Flow Reader").blocking_show();
                    return Err(std::io::Error::other(error).into());
                }
            };
            // Book resources are the only filesystem assets
            // exposed to the WebView; settings and unrelated local files stay private.
            app.asset_protocol_scope()
                .allow_directory(storage.root().join("books"), true)?;
            // Recover interrupted deletes before exposing storage to commands or maintenance.
            if let Some(tasks) = app.try_state::<tasks::TaskService>() {
                tasks.configure_io_for_path(storage.root());
                storage::schedule_existing_pending_delete_cleanup(&storage, &tasks);
            }
            let dictionary_registry = dictionary::registry::DictionaryRegistryStore::open_for_app(storage.root());
            app.manage(dictionary_registry);
            app.manage(dictionary::session::DictionarySessionManager::default());
            app.manage(storage.clone());
            storage.start_derived_cache_maintenance();

            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                app.manage(register_native_window_icons(&window)?);
                storage::restore_window_state(&window);
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }

            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if storage_activity::is_migrating() {
                        api.prevent_close();
                        return;
                    }
                    // Tauri defers closing only once the webview has registered onCloseRequested.
                    window.state::<AppCloseCoordinator>().0.store(true, Ordering::SeqCst);
                }
                WindowEvent::Destroyed => {
                    if storage_activity::is_migrating() {
                        return;
                    }
                    if let Some(storage) = window.try_state::<storage::AppStorage>() {
                        storage.flush_for_exit();
                    }
                }
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    storage::record_window_state(window);
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            storage::migration::get_storage_location,
            storage::migration::validate_storage_target,
            storage::migration::migrate_storage,
            is_devtools_enabled,
            list_system_fonts,
            resolve_legacy_font,
            open_external_url,
            take_pending_open_paths,
            filter_directory_paths,
            write_annotation_export,
            toggle_devtools,
            get_window_ui_state,
            save_app_state,
            persist_app_close_state,
            cancel_app_close,
            dictionary::fetch_zdic,
            dictionary::fetch_merriam_webster,
            dictionary::cancel_dictionary_session,
            translation::fetch_translation,
            translation::cancel_translation_session,
            dictionary::list_local_dictionaries,
            dictionary::lookup_stardict,
            dictionary::lookup_mdict,
            dictionary::load_mdict_stylesheet,
            dictionary::register_local_dictionary,
            dictionary::update_local_dictionary,
            dictionary::relocate_local_dictionary,
            dictionary::remove_local_dictionary,
            storage::list_books,
            storage::get_book,
            storage::get_book_word_count,
            storage::open_book_directory,
            storage::reveal_book_source,
            storage::reveal_exported_file,
            storage::list_tags,
            storage::get_library_pins,
            storage::get_recent_book_ids,
            storage::update_library_pin,
            storage::create_tag,
            storage::update_tag,
            storage::delete_tags,
            storage::merge_tags,
            storage::update_book_reading_status,
            storage::update_book_tags,
            storage::apply_folder_import_tags,
            storage::list_covers,
            storage::import_epub_paths,
            storage::open_external_epub_paths,
            storage::checkpoint::persist_book_state,
            storage::get_text_import_encodings,
            storage::preview_text_import_paths,
            storage::scan_import_folder,
            storage::import_text_paths,
            storage::get_book_reader_source,
            storage::check_book_content_mode_switch,
            storage::switch_book_content_mode,
            storage::check_book_source_statuses,
            storage::clear_book_caches,
            storage::search_book_text,
            storage::cancel_book_text_search,
            storage::load_book_image_index,
            storage::image_download::download_reader_image,
            storage::image_download::write_image_download,
            storage::release_book_reader_cache,
            storage::replace_book_text,
            storage::export_book,
            storage::cleanup_external_book,
            storage::update_book,
            storage::delete_books,
            storage::settings::get_settings,
            storage::settings::update_settings,
            storage::settings::flush_settings,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Flow")
        .run(|_app, _event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &_event
                && storage_activity::is_migrating()
                && *code != Some(tauri::RESTART_EXIT_CODE)
            {
                api.prevent_exit();
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls, .. } = _event {
                dispatch_open_paths(_app, collect_opened_epub_urls(urls));
            }
        });
}

mod system_fonts;
