// Windows'ta release sürümünde ek konsol penceresi açılmasın
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod stream_proxy;

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, State, WindowEvent, Wry,
};

const TRAY_ID: &str = "main";

/// Tepsi menüsünde arayüzden güncellenen öğeler
struct TrayItems {
    now: MenuItem<Wry>,
    toggle: MenuItem<Wry>,
}

/// Arayüz, çalan radyo değiştikçe bunu çağırır; tepsi menüsü ve ipucu güncellenir.
#[tauri::command]
fn set_now_playing(
    app: AppHandle,
    items: State<'_, TrayItems>,
    name: Option<String>,
    playing: bool,
) -> Result<(), String> {
    let label = name.clone().unwrap_or_else(|| "Radyo seçilmedi".into());
    let now_text = if playing { format!("♪ {label}") } else { label.clone() };
    items.now.set_text(now_text).map_err(|e| e.to_string())?;
    items
        .toggle
        .set_text(if playing { "Durdur" } else { "Çal" })
        .map_err(|e| e.to_string())?;
    items.toggle.set_enabled(name.is_some()).map_err(|e| e.to_string())?;
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tip = if playing { format!("Türk Radyoları — {label}") } else { "Türk Radyoları".into() };
        let _ = tray.set_tooltip(Some(tip));
    }
    Ok(())
}

/// Arayüzün yerel yayın aktarıcısına bağlanması için adres bilgisi
#[tauri::command]
fn stream_proxy_info(info: State<'_, Option<stream_proxy::ProxyInfo>>) -> Option<stream_proxy::ProxyInfo> {
    info.inner().clone()
}

/// Fareyle üzerine gelinen radyonun yayınına önceden bağlan (hızlı geçiş)
#[tauri::command]
fn prewarm_stream(url: String) {
    stream_proxy::prewarm(url);
}

/// Hata ayıklama: RADIO_DEBUG ortam değişkeni varsa arayüzden gelen mesajı yazdır
#[tauri::command]
fn debug_log(msg: String) {
    if std::env::var("RADIO_DEBUG").is_ok() {
        eprintln!("UI {msg}");
    }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn main() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![set_now_playing, stream_proxy_info, debug_log, prewarm_stream])
        .setup(|app| {
            // Arabellekli yayın aktarıcısını başlat (başarısız olursa arayüz doğrudan bağlanır)
            let proxy = tauri::async_runtime::block_on(stream_proxy::start()).ok();
            app.manage(proxy);

            let now = MenuItem::with_id(app, "now", "Radyo seçilmedi", false, None::<&str>)?;
            let toggle = MenuItem::with_id(app, "toggle", "Çal", false, None::<&str>)?;
            let show = MenuItem::with_id(app, "show", "Pencereyi Göster", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Çıkış", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(app, &[&now, &toggle, &sep1, &show, &sep2, &quit])?;

            // macOS menü çubuğunda tek renk "template" simge, Windows'ta renkli uygulama simgesi
            #[cfg(target_os = "macos")]
            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
            #[cfg(not(target_os = "macos"))]
            let icon = app.default_window_icon().cloned().expect("uygulama simgesi yok");

            let builder = TrayIconBuilder::with_id(TRAY_ID);
            #[cfg(target_os = "macos")]
            let builder = builder.icon_templated(icon);
            #[cfg(not(target_os = "macos"))]
            let builder = builder.icon(icon);

            builder
                .tooltip("Türk Radyoları")
                .menu(&menu)
                // macOS'ta tıklayınca menü açılır; Windows'ta sol tık pencereyi açar, sağ tık menüyü
                .show_menu_on_left_click(cfg!(target_os = "macos"))
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => {
                        let _ = app.emit("tray-toggle", ());
                    }
                    "show" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if !cfg!(target_os = "macos") {
                            show_main(tray.app_handle());
                        }
                    }
                })
                .build(app)?;

            app.manage(TrayItems { now, toggle });
            Ok(())
        })
        // Pencere kapatılınca uygulama kapanmaz, tepsiye gizlenir; radyo çalmaya devam eder
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("uygulama başlatılamadı");

    app.run(|_app, _event| {
        // macOS: Dock simgesine tıklanınca gizli pencereyi geri getir
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = _event {
            show_main(_app);
        }
    });
}
