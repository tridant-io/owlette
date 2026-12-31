//! what a window shows behind its page: before the first paint, which waits on
//! the network, and between two documents. left alone it is white on every os,
//! a flash on a dark desktop. the desktop app's two colors
//! (`desktop/src-tauri/src/window_state.rs`).

use tauri::utils::config::Color;
use tauri::{Theme, WebviewWindow};

/// the srgb `--background` of owlette.app's `web/app/globals.css`:
/// `oklch(0.145 0.03 250)` dark and `oklch(0.975 0.006 250)` light
pub const DARK_BACKGROUND: Color = Color(0x02, 0x0b, 0x16, 0xff);
const LIGHT_BACKGROUND: Color = Color(0xf4, 0xf7, 0xfb, 0xff);

/// give `window` the background and, on windows, the edge of `theme`; anything
/// but light is dark.
pub fn paint(window: &WebviewWindow, theme: Theme) {
  let color = match theme {
    Theme::Light => LIGHT_BACKGROUND,
    _ => DARK_BACKGROUND,
  };
  if let Err(error) = window.set_background_color(Some(color)) {
    log::warn!(
      "could not color the background of {}: {error}",
      window.label()
    );
  }
  #[cfg(windows)]
  crate::edge_windows::paint(&window.as_ref().window(), theme);
}

#[cfg(test)]
mod tests {
  #[test]
  fn the_backgrounds_are_the_pages_own() {
    // the hexes are these tokens in srgb; a palette change must re-derive them,
    // or a window opens in one colour and its page paints another
    let css = include_str!("../../../web/app/globals.css");
    assert!(
      css.contains("--background: oklch(0.975 0.006 250);"),
      "light --background moved"
    );
    assert!(
      css.contains("--background: oklch(0.145 0.03 250);"),
      "dark --background moved"
    );
  }
}
