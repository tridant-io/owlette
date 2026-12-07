//! Windows: the seam's names over the Win32 backends, the QPC clock, and
//! process setup.
//!
//! **A session keeps the display lit**, as on a Mac. Desktop Duplication of
//! an asleep display opens and then hands out nothing until something else
//! wakes it: on TEC-A4D the first frame came 18 to 77 s late, each in the
//! millisecond the display came back, and never inside a long display-off
//! stretch. So every [`CaptureSource`] declares the user active, which lights
//! the display, and holds a display-required power request until it is
//! dropped: from the session's start to the pause after its last viewer, and
//! again from the next viewer on. The listing needs no wake, unlike a Mac's:
//! DXGI lists an asleep display's output as attached, which is how those
//! sessions opened their capture at all. `probe` takes nothing.

use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Power::{
    PowerClearRequest, PowerCreateRequest, PowerRequestDisplayRequired, PowerSetRequest,
};
use windows::Win32::System::Threading::{
    POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
};

pub use crate::capture::{adapter_vendor, enumerate_outputs, DesktopWatcher};
pub use crate::cursor::{dpi_for_rect, painted_pointer};
pub use crate::gpu::scale::{Downscaler, ScaleError};
pub use crate::input::SendInputInjector as InputInjector;

use crate::capture::{Duplication, OutputInfo, RebuildSignal, Source};
use crate::cursor::PointerSample;
use crate::gpu::Frame;
use crate::input::{Injector, InputEvent, PointerSpace};

// ------------------------------------------------------------------ capture ---

/// A duplication of one output, with a hold on the display.
pub struct CaptureSource {
    capture: Duplication,
    /// Declared after the capture, so it is released after the duplication.
    _awake: DisplayAwake,
}

impl CaptureSource {
    /// Light the display and hold it lit, then duplicate the output.
    pub fn open(output: &OutputInfo, signal: RebuildSignal) -> anyhow::Result<Self> {
        let awake = wake(output);
        let capture = Duplication::open(output, signal)?;
        Ok(Self {
            capture,
            _awake: awake,
        })
    }

    pub fn output(&self) -> &OutputInfo {
        self.capture.output()
    }

    pub fn take_idr_request(&mut self) -> bool {
        self.capture.take_idr_request()
    }

    pub fn request_rebuild(&self) {
        self.capture.request_rebuild();
    }

    pub fn next_frame_with(
        &mut self,
        timeout_ms: u32,
        observer: &mut dyn FnMut(&PointerSample),
    ) -> anyhow::Result<Option<Frame>> {
        self.capture.next_frame_with(timeout_ms, observer)
    }
}

impl Source for CaptureSource {
    fn next_frame(&mut self, timeout_ms: u32) -> anyhow::Result<Option<Frame>> {
        self.capture.next_frame(timeout_ms)
    }

    fn size(&self) -> (u32, u32) {
        self.capture.size()
    }
}

// ------------------------------------------------------------ display sleep ---

/// What `powercfg /requests` shows beside the streamer, as `pmset -g
/// assertions` does on a Mac.
const REQUEST_NAME: &str = "owlette swoop session";

/// `POWER_REQUEST_CONTEXT_VERSION`, in a module this crate does not enable.
const POWER_REQUEST_CONTEXT_VERSION: u32 = 0;

/// The display's idle sleep, held off until this is dropped. `None` when
/// Windows refused, and capture goes on: a lit display captures without it.
/// The request is a handle, so a streamer that crashes or is killed lets go of
/// it with the rest of its handles.
struct DisplayAwake(Option<HANDLE>);

// SAFETY: a kernel handle, which any thread of the process may clear and close.
unsafe impl Send for DisplayAwake {}

impl Drop for DisplayAwake {
    fn drop(&mut self) {
        if let Some(request) = self.0.take() {
            // SAFETY: a request `hold` created and set, and nothing has closed.
            unsafe {
                let _ = PowerClearRequest(request, PowerRequestDisplayRequired);
                let _ = CloseHandle(request);
            }
        }
    }
}

/// Declare the user active, which lights an asleep display, and hold off its
/// idle sleep. Nothing tells a duplication that its display is asleep, so
/// nothing is waited for: the first frame comes once the display is lit.
fn wake(output: &OutputInfo) -> DisplayAwake {
    let awake = match hold() {
        Ok(request) => DisplayAwake(Some(request)),
        Err(e) => {
            ::log::warn!("swoop: could not hold the display awake: {e}");
            DisplayAwake(None)
        }
    };
    if let Err(e) = declare_active(output) {
        ::log::warn!("swoop: could not declare the user active: {e}");
    }
    awake
}

/// A display-required power request, set.
fn hold() -> windows::core::Result<HANDLE> {
    let name: Vec<u16> = REQUEST_NAME.encode_utf16().chain([0]).collect();
    let context = REASON_CONTEXT {
        Version: POWER_REQUEST_CONTEXT_VERSION,
        Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
        Reason: REASON_CONTEXT_0 {
            SimpleReasonString: PWSTR(name.as_ptr().cast_mut()),
        },
    };
    // SAFETY: the context and its string outlive the call, which copies both.
    let request = unsafe { PowerCreateRequest(&context) }?;
    // SAFETY: the request just created; closed here when it cannot be set.
    if let Err(e) = unsafe { PowerSetRequest(request, PowerRequestDisplayRequired) } {
        let _ = unsafe { CloseHandle(request) };
        return Err(e);
    }
    Ok(request)
}

/// A zero-distance pointer move: input as a person's is, which is what lights
/// an asleep display, and it moves nothing. A power request alone holds a lit
/// display on but does not light one that is off.
///
/// Sent from a thread of its own, which ends with the move: the capture
/// thread's desktop handle cannot inject (`crate::input`'s `INJECT_ACCESS`),
/// and the session's input thread must be its own injector's only follower.
/// The injector follows the input desktop when the send falls short, so on a
/// locked machine the move lands on `Winlogon`.
fn declare_active(output: &OutputInfo) -> anyhow::Result<()> {
    let space = PointerSpace::from_output(output);
    std::thread::Builder::new()
        .name("swoop-wake".into())
        .spawn(move || {
            InputInjector::new(space).inject(&InputEvent::MouseMoveRelative { dx: 0, dy: 0 })
        })?
        .join()
        .map_err(|_| anyhow::anyhow!("the wake thread panicked"))?
}

/// QPC ticks: what Desktop Duplication stamps a frame and a pointer update
/// with, so every stamp the session makes is on the capture's own clock.
pub mod clock {
    use anyhow::Context;
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

    pub fn now_ticks() -> i64 {
        let mut ticks = 0i64;
        // SAFETY: writes one i64. QueryPerformanceCounter cannot fail on any
        // Windows this binary runs on, and a zero is a timestamp, not a crash.
        let _ = unsafe { QueryPerformanceCounter(&mut ticks) };
        ticks
    }

    /// `QueryPerformanceFrequency`, for [`crate::transport::rtc::PeerConfig::qpc_hz`].
    /// Fixed for the life of the system, so a caller reads it once.
    pub fn hz() -> anyhow::Result<i64> {
        let mut hz = 0i64;
        unsafe {
            QueryPerformanceFrequency(&mut hz).context("QueryPerformanceFrequency")?;
        }
        Ok(hz)
    }
}

pub mod process {
    use anyhow::Context;
    use windows::core::w;
    use windows::Win32::System::LibraryLoader::{
        SetDefaultDllDirectories, SetDllDirectoryW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };

    /// Pin the DLL search path to System32, before anything else runs.
    ///
    /// This process is started by the service and loads vendor DLLs by absolute
    /// path at runtime, so it never needs the default search order — and the
    /// default search order includes the process's own directory and the current
    /// directory. Called first in `main`, before any dependency has a chance to
    /// load anything.
    ///
    /// Both calls matter: `SetDefaultDllDirectories` restricts the search list, and
    /// `SetDllDirectory("")` removes the current directory from it (the one thing
    /// the first call does not cover on every Windows version).
    pub fn prepare() -> anyhow::Result<()> {
        unsafe {
            SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)
                .and_then(|()| SetDllDirectoryW(w!("")))
        }
        .context("could not pin the dll search path")
    }

    /// Never on Windows: the service starts the streamer itself and ends the
    /// session with its own `kill` when it stops, so nothing is watched here.
    pub fn parent_gone() -> bool {
        false
    }

    /// `%SystemRoot%\System32\<file>`: the absolute path every runtime-loaded
    /// system or driver library is opened by, never a bare name the search
    /// path resolves.
    pub fn system32(file: &str) -> String {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        format!("{root}\\System32\\{file}")
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    use super::*;
    use crate::capture::RebuildSignal;

    /// The tick of this session's last input, a person's or injected.
    fn last_input() -> u32 {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: writes one LASTINPUTINFO whose size it is told.
        assert!(
            unsafe { GetLastInputInfo(&mut info) }.as_bool(),
            "GetLastInputInfo"
        );
        info.dwTime
    }

    /// Opening a session's capture moves this session's last-input tick and
    /// takes a display power request. Input is what lights an asleep display:
    /// before it, Desktop Duplication of an asleep display answered nothing
    /// until something else woke it (TEC-A4D, up to 77 s, and never inside a
    /// long display-off stretch). Whether the display actually lights is the
    /// real-machine half; this is the part a lit, still desktop can show.
    /// **Do not touch the mouse or keyboard while it runs**: a person's input
    /// passes it for the wrong reason.
    ///
    /// ```text
    /// cd agent/swoop
    /// cargo test --lib platform::win::tests::opening_a_capture -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "duplicates this box's real desktop and injects a zero-distance pointer move"]
    fn opening_a_capture_moves_the_last_input_tick_and_takes_a_display_request() {
        let outputs = enumerate_outputs().expect("the outputs");
        let output = outputs.first().expect("an attached output");
        let before = last_input();
        // a tick later than any input so far, so one injected now is newer
        std::thread::sleep(Duration::from_millis(50));
        let source = CaptureSource::open(output, RebuildSignal::new()).expect("a capture");
        assert_ne!(
            last_input(),
            before,
            "opening the capture declared nobody active"
        );
        assert!(
            source._awake.0.is_some(),
            "the capture holds no display request"
        );
    }
}
