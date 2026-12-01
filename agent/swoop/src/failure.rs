//! Why a streamer that exits non-zero exited, as the `exiting` line's `detail`
//! (PROTOCOL.md §6).
//!
//! Every failure point that swallows an error into an empty probe or a bare
//! exit code notes it here first, under the rung or stage it belongs to. On a
//! non-zero exit [`detail`] renders the notes that explain that exit, plus the
//! display being captured, into one short line the agent puts in the site log
//! and on the session record. One streamer process is one session, so one
//! ledger for the process is the session's.
//!
//! Nothing is probed at exit: an `mf-hw` probe changes what NVENC answers for
//! the rest of the process (`encode::select`), so a late diagnosis would
//! describe a machine the session never saw. The display's adapter and driver
//! are read at exit, which touches no encoder.
//!
//! What goes in is our own error text — status names, HRESULTs, sizes, device
//! names. Never a bundle field, a url or a token (§7).

use std::fmt::{self, Write as _};
use std::sync::Mutex;

use crate::ipc::Exit;

/// The whole line's ceiling, in bytes.
pub const MAX_DETAIL: usize = 500;

/// One note's ceiling: room for three rungs and the display clause.
const MAX_NOTE: usize = 120;

/// The captured display, kept so the exit can describe it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Display {
    device_name: String,
    width: u32,
    height: u32,
}

struct Ledger {
    /// Rung or stage, and the last error it gave, in the order rungs first failed.
    notes: Vec<(&'static str, String)>,
    display: Option<Display>,
}

static LEDGER: Mutex<Ledger> = Mutex::new(Ledger {
    notes: Vec::new(),
    display: None,
});

fn ledger() -> std::sync::MutexGuard<'static, Ledger> {
    // a panic elsewhere while holding it leaves the notes intact
    LEDGER.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Note what `rung` failed with. A later note for the same rung replaces the
/// earlier one: the last refusal is the one the session ended on.
///
/// The rungs are the encoder chain's names (`nvenc`, `mf-hw`, `mf-sw`,
/// `videotoolbox`) plus `scaler`, `capture`, `signaling` and `error`.
pub fn note(rung: &'static str, error: impl fmt::Display) {
    let text = clean(&error.to_string(), MAX_NOTE);
    let mut ledger = ledger();
    match ledger.notes.iter_mut().find(|(known, _)| *known == rung) {
        Some(slot) => slot.1 = text,
        None => ledger.notes.push((rung, text)),
    }
}

/// The display this session captures, and its size.
pub fn display(device_name: &str, width: u32, height: u32) {
    ledger().display = Some(Display {
        device_name: device_name.to_owned(),
        width,
        height,
    });
}

/// The `detail` for an exit with `exit`, or `None` for a clean exit or one
/// nothing was noted for.
pub fn detail(exit: Exit) -> Option<String> {
    let ledger = ledger();
    let display = match exit {
        Exit::NoEncoder | Exit::NoCaptureSource => ledger.display.as_ref().map(describe),
        _ => None,
    };
    build(exit, &ledger.notes, display.as_deref())
}

/// Which notes explain `exit`: an encoder exit is told by the encoder rungs
/// and the scaler in front of them, every other exit by its own stage.
fn explains(rung: &str, exit: Exit) -> bool {
    match exit {
        Exit::Ok => false,
        Exit::NoEncoder => !matches!(rung, "capture" | "signaling" | "error"),
        Exit::NoCaptureSource => rung == "capture",
        Exit::SignalingUnreachable | Exit::VersionMismatch => rung == "signaling",
        Exit::BundleInvalid | Exit::Internal => rung == "error",
    }
}

/// The line itself: `rung: error` clauses in the order they failed, then the
/// display clause, joined by `; `. The display clause is kept whole and the
/// rungs cut instead, because which machine it was is what a reader has least
/// other way to find out.
fn build(exit: Exit, notes: &[(&'static str, String)], display: Option<&str>) -> Option<String> {
    if exit == Exit::Ok {
        return None;
    }
    let mut rungs = String::new();
    for (rung, error) in notes.iter().filter(|(rung, _)| explains(rung, exit)) {
        if !rungs.is_empty() {
            rungs.push_str("; ");
        }
        let _ = write!(rungs, "{rung}: {error}");
    }
    let display = display.map(|d| clean(d, MAX_DETAIL));
    match (rungs.is_empty(), display) {
        (true, None) => None,
        (true, Some(display)) => Some(display),
        (false, None) => Some(clean(&rungs, MAX_DETAIL)),
        (false, Some(display)) => {
            let room = MAX_DETAIL.saturating_sub(display.len() + "; ".len());
            if room < "x…".len() {
                return Some(display);
            }
            Some(format!("{}; {display}", clean(&rungs, room)))
        }
    }
}

/// One line, control characters out, cut to `max` bytes on a char boundary
/// with a trailing `…` when it was longer.
fn clean(text: &str, max: usize) -> String {
    let flat: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let flat = flat.trim();
    if flat.len() <= max {
        return flat.to_owned();
    }
    let mut end = max.saturating_sub('…'.len_utf8());
    while !flat.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", flat[..end].trim_end())
}

/// `display \\.\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 552.44`, as
/// much of it as this system can say.
fn describe(display: &Display) -> String {
    let facts = facts(&display.device_name);
    let mut line = format!(
        "display {} {}x{}",
        display.device_name, display.width, display.height
    );
    if let Some(hz) = facts.refresh_hz {
        let _ = write!(line, "@{hz}");
    }
    if let Some(adapter) = facts.adapter {
        let _ = write!(line, " on {adapter}");
        if let Some(driver) = facts.driver {
            let _ = write!(line, ", driver {driver}");
        }
    }
    line
}

#[derive(Default)]
struct Facts {
    refresh_hz: Option<u32>,
    adapter: Option<String>,
    driver: Option<String>,
}

/// The adapter driving `device_name`, its driver, and the mode's refresh rate.
#[cfg(windows)]
fn facts(device_name: &str) -> Facts {
    use windows::core::{Interface, HSTRING};
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIDevice, IDXGIFactory1};
    use windows::Win32::Graphics::Gdi::{EnumDisplaySettingsW, DEVMODEW, ENUM_CURRENT_SETTINGS};

    let mut facts = Facts::default();
    let mut mode = DEVMODEW {
        dmSize: std::mem::size_of::<DEVMODEW>() as u16,
        ..Default::default()
    };
    // SAFETY: `mode` is owned here and carries its own size.
    if unsafe { EnumDisplaySettingsW(&HSTRING::from(device_name), ENUM_CURRENT_SETTINGS, &mut mode) }
        .as_bool()
        && mode.dmDisplayFrequency > 1
    {
        facts.refresh_hz = Some(mode.dmDisplayFrequency);
    }

    // SAFETY: plain COM enumeration; every call writes only into locals.
    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        return facts;
    };
    for a in 0.. {
        let Ok(adapter) = (unsafe { factory.EnumAdapters1(a) }) else {
            break;
        };
        for o in 0.. {
            let Ok(output) = (unsafe { adapter.EnumOutputs(o) }) else {
                break;
            };
            let Ok(desc) = (unsafe { output.GetDesc() }) else {
                continue;
            };
            if wide(&desc.DeviceName) != device_name {
                continue;
            }
            if let Ok(adapter_desc) = unsafe { adapter.GetDesc1() } {
                facts.adapter = Some(wide(&adapter_desc.Description));
                // the user-mode driver's version, as the adapter reports it
                let umd = unsafe { adapter.CheckInterfaceSupport(&IDXGIDevice::IID) };
                facts.driver = umd.ok().map(|v| driver_version(adapter_desc.VendorId, v));
            }
            return facts;
        }
    }
    facts
}

#[cfg(not(windows))]
fn facts(_device_name: &str) -> Facts {
    Facts::default()
}

#[cfg(windows)]
fn wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

#[cfg_attr(not(windows), allow(dead_code))]
const NVIDIA: u32 = 0x10DE;

/// A user-mode driver version as its vendor prints it. Windows numbers
/// NVIDIA's `31.0.15.5244`; NVIDIA calls that 552.44 — the last digit of the
/// third part and the fourth part, read as one five-digit number.
// unused off windows, where nothing reads a dxgi driver
#[cfg_attr(not(windows), allow(dead_code))]
fn driver_version(vendor: u32, umd: i64) -> String {
    let umd = umd as u64;
    let parts = [
        (umd >> 48) & 0xFFFF,
        (umd >> 32) & 0xFFFF,
        (umd >> 16) & 0xFFFF,
        umd & 0xFFFF,
    ];
    if vendor == NVIDIA {
        let nvidia = (parts[2] % 10) * 10_000 + parts[3];
        return format!("{}.{:02}", nvidia / 100, nvidia % 100);
    }
    format!("{}.{}.{}.{}", parts[0], parts[1], parts[2], parts[3])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notes(list: &[(&'static str, &str)]) -> Vec<(&'static str, String)> {
        list.iter().map(|(r, e)| (*r, (*e).to_owned())).collect()
    }

    const A6000: &str = r"display \\.\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 472.12";

    #[test]
    fn a_no_encoder_names_every_rung_in_order_then_the_display() {
        let detail = build(
            Exit::NoEncoder,
            &notes(&[
                ("nvenc", "driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer)"),
                ("capture", "not this exit's"),
                ("mf-hw", "no hardware h.264 encoder on this machine"),
            ]),
            Some(A6000),
        );
        assert_eq!(
            detail.as_deref(),
            Some(
                r"nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer); mf-hw: no hardware h.264 encoder on this machine; display \\.\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 472.12"
            )
        );
    }

    #[test]
    fn a_no_capture_source_names_the_capture_stage_alone() {
        let detail = build(
            Exit::NoCaptureSource,
            &notes(&[("nvenc", "x"), ("capture", r"could not duplicate \\.\DISPLAY2: 0x887A0004")]),
            Some(r"display \\.\DISPLAY2 3840x2160"),
        );
        assert_eq!(
            detail.as_deref(),
            Some(r"capture: could not duplicate \\.\DISPLAY2: 0x887A0004; display \\.\DISPLAY2 3840x2160")
        );
    }

    #[test]
    fn a_signaling_exit_carries_no_display() {
        let detail = build(Exit::SignalingUnreachable, &notes(&[("signaling", "unreachable connect")]), None);
        assert_eq!(detail.as_deref(), Some("signaling: unreachable connect"));
    }

    #[test]
    fn a_clean_exit_and_an_unexplained_one_say_nothing() {
        assert_eq!(build(Exit::Ok, &notes(&[("error", "x")]), Some(A6000)), None);
        assert_eq!(build(Exit::Internal, &notes(&[("nvenc", "x")]), None), None);
    }

    #[test]
    fn a_long_line_cuts_the_rungs_and_keeps_the_display_whole() {
        let long = "e".repeat(MAX_NOTE);
        let detail = build(
            Exit::NoEncoder,
            &notes(&[("nvenc", &long), ("mf-hw", &long), ("mf-sw", &long), ("scaler", &long)]),
            Some(A6000),
        )
        .expect("a detail");
        assert!(detail.len() <= MAX_DETAIL, "{} bytes", detail.len());
        assert!(detail.ends_with(A6000), "{detail}");
        assert!(detail.contains("…; display"), "{detail}");
    }

    #[test]
    fn clean_flattens_control_characters_and_cuts_on_a_char_boundary() {
        assert_eq!(clean("a\r\nb\tc ", 100), "a  b c");
        let cut = clean(&"é".repeat(100), 11);
        assert!(cut.len() <= 11 && cut.ends_with('…'), "{cut}");
        assert_eq!(cut, "éééé…");
    }

    #[test]
    fn a_later_note_for_a_rung_replaces_the_earlier_one() {
        note("videotoolbox-test", "first");
        note("videotoolbox-test", "second");
        let ledger = ledger();
        let found: Vec<_> = ledger.notes.iter().filter(|(r, _)| *r == "videotoolbox-test").collect();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].1, "second");
    }

    /// The one part that reads the machine: the output's adapter and driver
    /// come back for a display this machine really has.
    #[cfg(windows)]
    #[test]
    fn the_display_clause_names_this_machines_adapter_and_driver() {
        let outputs = crate::platform::enumerate_outputs().expect("outputs enumerate");
        let output = outputs.first().expect("this machine has a display");
        let line = describe(&Display {
            device_name: output.device_name.clone(),
            width: 1920,
            height: 1080,
        });
        println!("{line}");
        assert!(line.starts_with(&format!("display {} 1920x1080", output.device_name)), "{line}");
        assert!(line.contains(" on ") && line.contains(", driver "), "{line}");
    }

    #[test]
    fn nvidia_drivers_read_the_way_nvidia_prints_them() {
        // 31.0.15.5244 and 32.0.15.6094
        let v = |a: u64, b: u64, c: u64, d: u64| ((a << 48) | (b << 32) | (c << 16) | d) as i64;
        assert_eq!(driver_version(NVIDIA, v(31, 0, 15, 5244)), "552.44");
        assert_eq!(driver_version(NVIDIA, v(32, 0, 15, 6094)), "560.94");
        assert_eq!(driver_version(NVIDIA, v(30, 0, 14, 7212)), "472.12");
        assert_eq!(driver_version(NVIDIA, v(31, 0, 15, 3161)), "531.61");
        assert_eq!(driver_version(0x8086, v(31, 0, 101, 4502)), "31.0.101.4502");
    }
}
