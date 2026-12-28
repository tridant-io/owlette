//! Quitting asks first, and then stops everything: the service, owlette swoop
//! and this app (owner, 2026-12-28). Opening owlette starts the service again.
//!
//! Cmd+Q and the Dock icon's quit both arrive as `terminate:`, which tao's
//! delegate lets through unasked, and launchd honours a clean exit until the
//! next login. One keystroke took swoop and screenshots off a Mac without a word
//! (2026-12-28). Tauri reports neither quit before it happens, so the delegate
//! method AppKit asks is added to tao's delegate here. `AppHandle::exit` stops
//! the run loop instead of terminating, so a confirmed quit is not asked twice.

use std::sync::atomic::{AtomicBool, Ordering};
use std::process::Command;
use std::sync::OnceLock;
use std::thread;

use objc2::ffi::{class_addMethod, object_getClass};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{msg_send, sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};
use objc2_foundation::NSAppleEventManager;
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

use crate::{service_ctl, tray};

/// `kAEQuitReason`. macOS puts it on the quit event of a log out, a restart and
/// a shut down, none of which this app may hold up.
const QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");

/// `NSUInteger (id, SEL, NSApplication *)`.
const SHOULD_TERMINATE_TYPES: &std::ffi::CStr = c"Q@:@";

static APP: OnceLock<AppHandle> = OnceLock::new();

/// Up while the question is on screen: a second quit must not stack another.
static ASKING: AtomicBool = AtomicBool::new(false);

/// Put the question in front of `terminate:`. Called from setup, on the main
/// thread, where tao's delegate is already in place.
pub fn install(app: &AppHandle) {
  let Some(mtm) = MainThreadMarker::new() else {
    log::warn!("not on the main thread; quitting will not ask first");
    return;
  };
  let ns_app = NSApplication::sharedApplication(mtm);
  let Some(delegate) = ns_app.delegate() else {
    log::warn!("no application delegate; quitting will not ask first");
    return;
  };
  let _ = APP.set(app.clone());

  let imp: extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> NSApplicationTerminateReply =
    should_terminate;
  // SAFETY: the delegate is live and its class registered. The function's
  // signature is the one `SHOULD_TERMINATE_TYPES` spells out, and adding a
  // method never replaces one tao might define itself.
  let added = unsafe {
    let class = object_getClass(Retained::as_ptr(&delegate).cast::<AnyObject>()) as *mut AnyClass;
    class_addMethod(
      class,
      sel!(applicationShouldTerminate:),
      std::mem::transmute::<
        extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> NSApplicationTerminateReply,
        Imp,
      >(imp),
      SHOULD_TERMINATE_TYPES.as_ptr(),
    )
  };
  if !added.as_bool() {
    log::warn!(
      "the delegate answers applicationShouldTerminate itself; quitting will not ask first"
    );
    return;
  }
  // AppKit may read which methods a delegate has when it is set.
  ns_app.setDelegate(Some(&delegate));
}

extern "C-unwind" fn should_terminate(
  _this: &AnyObject,
  _cmd: Sel,
  _sender: &AnyObject,
) -> NSApplicationTerminateReply {
  match APP.get() {
    Some(app) if !session_is_ending() => {
      ask(app);
      NSApplicationTerminateReply::TerminateCancel
    }
    _ => NSApplicationTerminateReply::TerminateNow,
  }
}

/// Whether the quit being answered came with a log out, a restart or a shut down.
fn session_is_ending() -> bool {
  let Some(event) = NSAppleEventManager::sharedAppleEventManager().currentAppleEvent() else {
    return false;
  };
  // SAFETY: the selector takes an `AEKeyword`, a u32, and returns an
  // autoreleased descriptor or nil. The typed binding needs a further crate.
  let reason: Option<Retained<AnyObject>> =
    unsafe { msg_send![&*event, attributeDescriptorForKeyword: QUIT_REASON] };
  reason.is_some()
}

/// Ask, and quit only on a yes.
pub fn ask(app: &AppHandle) {
  if ASKING.swap(true, Ordering::Relaxed) {
    return;
  }
  let handle = app.clone();
  app
    .dialog()
    .message(
      "owlette and owlette swoop stop running. your processes keep running, but are no longer managed until you open owlette again.\n\nto put only the window away, close it.",
    )
    .title("quit owlette?")
    .buttons(MessageDialogButtons::OkCancelCustom(
      "quit".to_owned(),
      "cancel".to_owned(),
    ))
    .show(move |quit| {
      ASKING.store(false, Ordering::Relaxed);
      if quit {
        log::info!("quit confirmed");
        thread::spawn(move || quit_everything(&handle));
      }
    });
}

/// The app goes last and goes either way, as `exit` does on the other platforms:
/// a service that does not answer must not keep it on screen.
fn quit_everything(app: &AppHandle) {
  tray::hide_main_window(app);
  // exits 1 when the viewer is not open
  if let Err(error) = Command::new("/usr/bin/pkill").args(["-x", "owlette-swoop-viewer"]).status() {
    log::warn!("could not close owlette swoop: {error}");
  }
  match service_ctl::stop() {
    Ok(outcome) => log::info!("service stop issued ({})", outcome.method),
    Err(error) => log::error!("could not stop the service on quit: {error}"),
  }
  app.exit(0);
}
