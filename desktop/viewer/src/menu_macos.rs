//! the menu bar on macos: tauri's own, with "Hard Reload" in its View menu.
//! no shortcut: cmd+shift+r belongs to the browser on the machine.

use tauri::menu::{Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::{AppHandle, Manager};

use crate::{launch, mac, windows};

const HARD_RELOAD_ID: &str = "hard-reload";
// the menu tauri's default puts Enter Full Screen in
const VIEW_MENU: &str = "View";

pub fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
  let menu = Menu::default(app)?;
  let reload = MenuItem::with_id(app, HARD_RELOAD_ID, "Hard Reload", true, None::<&str>)?;
  let line = PredefinedMenuItem::separator(app)?;
  for item in menu.items()? {
    if let MenuItemKind::Submenu(view) = item {
      if view.text()? == VIEW_MENU {
        view.prepend_items(&[&reload, &line])?;
        return Ok(menu);
      }
    }
  }
  log::warn!("no {VIEW_MENU} menu to put Hard Reload in");
  Ok(menu)
}

pub fn on_event(app: &AppHandle, event: MenuEvent) {
  if event.id() == HARD_RELOAD_ID {
    if let Err(error) = hard_reload(app) {
      log::error!("could not reload: {error}");
    }
  }
}

// from the server, past webkit's cache. the page keeps its tabs and each
// reconnects (web/lib/swoop/tabs.ts). a window whose first load failed has no
// page to load again, so it gets the picker
fn hard_reload(app: &AppHandle) -> tauri::Result<()> {
  let Some(webview) = mac::front_webview() else {
    return Ok(());
  };
  // SAFETY: a plain property read on the main thread, where menu events arrive
  if unsafe { webview.URL() }.is_none() {
    log::info!("hard reload: nothing loaded, opening the picker");
    let home = launch::home_url(&app.path().app_data_dir()?, &launch::agent_config_path());
    return windows::load_home(app, home);
  }
  log::info!("hard reload");
  // SAFETY: on the main thread, and the sender may be nil
  unsafe { webview.reloadFromOrigin_(None) };
  Ok(())
}
