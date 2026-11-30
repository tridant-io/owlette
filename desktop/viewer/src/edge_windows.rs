//! windows 11 draws a 1 px grey edge round a frameless window. every window
//! here gives it the `--border` of the theme its page shows instead, the
//! desktop app's two colours (`desktop/src-tauri/src/window_state.rs`): when
//! the window is built, and on each theme change after, the os's or the one the
//! page sets for its window (`web/components/swoop/ViewerWindowTheme.tsx`).
//! windows 10 has no such attribute and keeps its own edge.

use std::ffi::c_void;

use ::windows::core::HRESULT;
use ::windows::Win32::Foundation::HWND;
use tauri::{Theme, Window};

/// the srgb `--border` of owlette.app's `web/app/globals.css`, which the
/// desktop app's palette shares: `oklch(0.35 0.08 250)` dark and
/// `oklch(0.88 0.016 250)` light, as `rgb` bytes
const DARK_BORDER: (u8, u8, u8) = (0x14, 0x3c, 0x62);
const LIGHT_BORDER: (u8, u8, u8) = (0xd0, 0xd9, 0xe2);

const DWMWA_BORDER_COLOR: u32 = 34;

// declared by hand, as the desktop app does: the `windows` crate binds it
// behind its `Win32_Graphics_Dwm` feature, which this crate does not turn on
#[link(name = "dwmapi")]
extern "system" {
  fn DwmSetWindowAttribute(hwnd: HWND, attribute: u32, value: *const c_void, size: u32) -> HRESULT;
}

/// colour `window`'s edge for `theme`; anything but light is dark.
pub fn paint(window: &Window, theme: Theme) {
  let hwnd = match window.hwnd() {
    Ok(hwnd) => hwnd,
    Err(error) => {
      log::warn!("could not colour the edge of {}: {error}", window.label());
      return;
    }
  };
  let value = colorref(match theme {
    Theme::Light => LIGHT_BORDER,
    _ => DARK_BORDER,
  });
  // SAFETY: a live window of this process and a pointer to a u32 that outlives
  // the call, the size dwm expects for a COLORREF. windows 10 refuses attribute
  // 34, and its edge staying as it was is the answer, so the result is not read
  let _ = unsafe {
    DwmSetWindowAttribute(
      hwnd,
      DWMWA_BORDER_COLOR,
      std::ptr::from_ref(&value).cast(),
      std::mem::size_of::<u32>() as u32,
    )
  };
}

/// win32's COLORREF, `0x00bbggrr`.
fn colorref((red, green, blue): (u8, u8, u8)) -> u32 {
  u32::from(red) | (u32::from(green) << 8) | (u32::from(blue) << 16)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn the_edge_colours_are_the_border_tokens_of_both_apps() {
    // the hexes are these tokens in srgb, the desktop app's edge is the same two,
    // and a palette change must re-derive them in both crates
    for (app, css) in [
      ("owlette.app", include_str!("../../../web/app/globals.css")),
      ("the desktop app", include_str!("../../src/globals.css")),
    ] {
      assert!(
        css.contains("--border: oklch(0.88 0.016 250);"),
        "light --border moved in {app}"
      );
      assert!(
        css.contains("--border: oklch(0.35 0.08 250);"),
        "dark --border moved in {app}"
      );
    }
  }

  #[test]
  fn the_edge_colour_reaches_dwm_as_bgr() {
    // the dark one, whose red and blue differ: a swap would show as an orange edge
    assert_eq!(colorref(DARK_BORDER), 0x0062_3c14);
    assert_eq!(colorref(LIGHT_BORDER), 0x00e2_d9d0);
  }
}
