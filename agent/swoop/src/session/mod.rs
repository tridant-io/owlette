//! The session loop: the `run` verb, end to end, for every viewer on the box.
//!
//! This is the assembly point. Every module below it is already written and
//! tested on its own; nothing here re-implements any of them, and where one of
//! them documents a call site (`Duplication::next_frame_with`,
//! `Governor::on_report`, `Roster::leave`) this file is what that comment was
//! written for.
//!
//! # One capture, N viewers, min(classes, budget) encoders
//!
//! plan.md D14, wired here and decided nowhere else in this file:
//!
//! - **admission** is [`tiers::admit`] against the machine's measured encoder
//!   budget ([`crate::encode::select::budget`]), so the viewer count can never
//!   exceed the encode sessions the box actually has.
//! - **who is here, and what they may do** is [`crate::viewers::roster::Roster`].
//!   `ctl` arrives through `Roster::verify` over a claim set this host verified
//!   itself and by no other road — there is deliberately no setter.
//! - **the encoders** are [`tiers::plan`]: one per tier, a tier per codec class,
//!   fed at the narrowest of its members' ladder rungs. Because admission caps
//!   viewers at the budget and there are two codec classes, the count is always
//!   the classes present and [`tiers::TierPlan::downgraded`] is always empty —
//!   which is the case D14 is about. See [`tier_encodes`].
//! - **keyframes** are [`tiers::TierKeyframes`]: a join and every PLI inside one
//!   cooldown cost the *tier* one IRAP, not one per viewer.
//! - **rate** is one [`crate::transport::governor::UplinkBudget`] over N
//!   per-viewer governors, controllers floored before watchers.
//!
//! What stays per viewer is everything a peer owns: its `RtcPeer`, its
//! `Governor`, its `IcePolicy` and its `FrameSequencer` — an RTP timestamp and a
//! frame-id run belong to one track, so one shared sequencer would put a
//! dangling reference on every other viewer's wire.
//!
//! # Threads, and why there are four
//!
//! Desktop Duplication is vsync-locked and paces its own thread by blocking in
//! `AcquireNextFrame` (spike 0.8), str0m wants a thread that owns its socket,
//! `SendInput` reaches only the desktop its *calling thread* is attached to,
//! and a read on stdin blocks until the service writes. Those are four
//! different blocking disciplines, so they are four threads:
//!
//! - **session** (this thread) — the signaling socket, every peer connection,
//!   the governors, the roster, the shared input and every stdout event. The
//!   only writer of stdout.
//! - **capture** — duplication, the cursor observer, the downscaler and the
//!   encoder. Everything that touches a GPU texture stays here, because a
//!   `Frame` handle is only valid until the next acquire and `Duplication` is
//!   not `Send`. Encoded bytes leave over a bounded channel. It opens the
//!   duplication per pass rather than once, because the session pauses it.
//! - **input** — the `SendInput` injector, which follows the desktop itself.
//!   Injection is off the capture thread so a key press is not queued behind an
//!   8 ms acquire and an 8 ms encode. The held-key sets are **not** here: they
//!   are per viewer and the gate on them is the roster, so
//!   [`crate::viewers::SharedInput`] lives on the session thread and what
//!   reaches this one is already-resolved [`crate::input::InputEvent`]s.
//! - **stdin** — control lines. EOF means the service is gone (§6).
//!
//! # The four `release_all` triggers (input/mod.rs)
//!
//! Stuck keys are the top user-visible bug of every remote-desktop product, so
//! all four are wired, and every one of them goes through
//! [`SharedInput::release`](crate::viewers::SharedInput::release) for **one**
//! viewer — releasing the viewer that just left must not lift the shift the
//! other controller is still holding:
//!
//! - **viewer disconnect** (bye, kick, dead peer, lapsed lease) — `on_viewer_gone`.
//! - **control revoked** — a re-verified token that no longer carries `ctl`.
//! - **idle timeout / session end** — `teardown`, which releases every viewer.
//! - **desktop switch** — the input thread's injector follows it and reports it;
//!   the session owns the held sets, so it answers with the ups.
//!
//! # Loss recovery, and the floor
//!
//! One keyframe per burst of requests ([`IdrPolicy`], one per tier behind
//! [`tiers::TierKeyframes`]): the window starts at
//! PROTOCOL.md §4's 250 ms, doubles to the 500 ms top of that range while the
//! keyframes are not fixing it, and resets on a quiet stream. The sticky
//! "awaiting" flag is what makes a burst *one* keyframe rather than one each —
//! a receiver that lost a frame asks once per record until an irap arrives.
//! Reference invalidation stays out of v1.
//!
//! The browser's pli is not the only trigger. A frame the send pacer refuses
//! ([`crate::transport::pacer`]) never reaches the decoder either, and the hole
//! it leaves in the reference chain is the same hole a lost packet leaves — so
//! a refusal asks for a keyframe through the same [`IdrPolicy`], which is what
//! keeps a storm of refusals to one keyframe per window. Until it lands that
//! peer is sent nothing but an IRAP (`IrapGate` in [`crate::transport::rtc`]):
//! Chrome cannot see a hole the host made, so a delta sent across one is a
//! smear, and a held one is a short freeze. Each held frame asks again, so a
//! request the window turned down is never lost.
//!
//! The floor is the opposite problem: a still desktop produces no frames at all
//! (`DXGI_ERROR_WAIT_TIMEOUT`, and a genuinely idle output measured 0.28
//! frames/s) and a hardware decoder handed nothing stalls, so [`FloorTimer`]
//! hands the last picture to the encoder again every [`FLOOR_INTERVAL`].
//!
//! On NVENC the floor also sharpens. A scroll is coded at the QP the bitrate
//! allows, and a CBR encoder wins that detail back only from repeats of the
//! picture, so once motion (three fresh frames inside 100 ms) stops, the last
//! picture is repeated on the loop's first wake after each rung interval for
//! [`REFINE_FOR`], then at the floor. The repeats wait until no fresh frame
//! has come for 50 ms or two frame intervals, whichever is longer, so a video
//! is coded from its own frames; a caret or a clock never opens the window.
//! [`feeds`] decides it per tier. mf-sw would pay each repeat in the machine's
//! CPU, mf-hw's rate control is unmeasured on Intel and AMD, and VideoToolbox
//! sends its settle keyframe instead ([`settles`]), so they keep the plain
//! floor.
//!
//! # Capture and the linger
//!
//! §6 keeps the process alive for four minutes after the last viewer leaves,
//! so a browser that reconnects does not pay for a respawn. The indicator is
//! down the moment that viewer goes, though, so [`CaptureGate`] closes the
//! duplication at the **departure** and the next admission opens the next one:
//! capture stops when the last viewer leaves, not when the process exits. The
//! audio capture goes the same way, with the last viewer's track
//! ([`crate::audio`]).
//!
//! # The clock
//!
//! §4's three stamps and `pong`'s `hostUs` are **microseconds since
//! `streamerEpoch`**, all four produced by [`HostClock`] from the same anchor.
//! The browser computes `clockOffsetUs = hostUs − viewerUs`
//! (`web/lib/swoop/feedback.ts`) and the governor undoes it with
//! `owd = tArrivalUs + clockOffsetUs − sendUs`, so the two have to share an
//! epoch or the governor inverts: it would cut on a healthy link and hold on a
//! congested one, with nothing failing.
//!
//! # Rotation
//!
//! Every frame reaches this session upright. Desktop Duplication's texture is
//! a rotated output's framebuffer un-rotated, and capture turns it on the GPU
//! before anything else sees it (`capture`'s own `# Rotation`); macOS hands it
//! over upright already. The browser therefore draws the desktop as it is
//! displayed, the source size is the desktop rect's, and [`PointerSpace`] and
//! [`OutputGeometry`] are built with no rotation over that size: a viewer's
//! point is that point of the desktop, on a turned panel as on any other.
//!
//! # Hardware test (manual, `#[ignore]`d)
//!
//! The picture half — duplication, downscale, encoder — on this box's real
//! desktop, driven by the same capture thread the session spawns:
//!
//! ```text
//! cd agent/swoop
//! cargo test --lib session::host::tests::end_to_end_picture -- --ignored --nocapture
//! ```
//!
//! Expected on the dev box (RTX 2080 Ti, two monitors): `swoop capture:
//! (1920, 1080) -> (1920, 1080) hevc, 180 frames (1 irap, 3074722 bytes),
//! 227 cpos, 28 cshape` — three seconds at 60 fps, **exactly one** IRAP
//! (a second one means the startup rebuild came back), and a cursor stream
//! that answers the pointer moves the test injects. An asleep display needs
//! no waking first: the session wakes it, and while it runs an elevated
//! `powercfg /requests` lists `owlette swoop session` under `DISPLAY` for the
//! test binary, gone once it ends.
//!
//! On a Mac, run the same command with `CMAKE_POLICY_VERSION_MINIMUM=3.5` and
//! `--no-default-features --features encode-videotoolbox,audio-opus`, from a
//! shell that holds Screen Recording and Accessibility. A sleeping display
//! needs no `caffeinate`: the session wakes it. Expected on the rig
//! (MacBook Air, macOS 26.6): `swoop capture: (3420, 2214) -> (3420, 2214)
//! hevc, 74 frames (1 irap, 907709 bytes), 15 cpos, 8 cshape`, and while it
//! runs `pmset -g assertions` lists `PreventUserIdleDisplaySleep named:
//! "owlette swoop session"` for its pid, gone once it ends.
//!
//! The pause and the floor have their own hardware test, which wants a still
//! desktop — its invocation and its expected line are on
//! `pause_closes_the_duplication_and_the_floor_holds_a_still_desktop`.
//!
//! # The whole `run` verb (manual, needs a room)
//!
//! The other half cannot be a unit test: it needs a bundle minted by the api
//! for this machine and a reachable signaling room, and the bundle is never
//! written to disk. With one on stdin:
//!
//! ```text
//! cd agent/swoop
//! cargo build --release
//! echo '<the bundle, one line>' | target/release/owlette-swoop.exe run
//! ```
//!
//! Expected: a `ready` line at once, then `viewer_joined` when a browser opens
//! the swoop page for this machine, then `status` every two seconds. Open a
//! **second** browser and there is a second `viewer_joined` and no
//! `viewer_left` — both pictures run, `status.viewers` reads 2, and `tiers`
//! appears only if the two browsers negotiated different codecs. Ctrl-C, or
//! `{"type":"kill"}` on stdin, ends it with `exiting` and code 0.

pub mod features;
pub mod quality;
pub mod tiers;

use std::time::{Duration, Instant};

use crate::bundle::Indicator;
use crate::clipboard::formats::Payload;
use crate::encode::{Codec, CodecCaps};
use crate::gpu::scale::Limits;
use crate::ipc::{AudioState, Desktop, DisplayState, HostEventKind};
use crate::signal::messages::channel::{Channel, DisplayInfo};
use crate::transport::rtc::OUT_QUEUE_FEATURE_BYTES;
use crate::viewers::lease::LEASE_GRACE;

/// A capture source's answer when the person at the machine stopped the
/// capture with the system's own control, which on macOS is the menu bar's
/// capture indicator (swoop-macos owner decision 7). The session ends on it
/// as it does on a `kill`, with code 0, rather than capturing again over them.
/// Desktop Duplication has no such control, so no Windows source returns it.
#[derive(Debug, thiserror::Error)]
#[error("the person at the machine stopped the capture")]
pub struct StoppedAtHost;

/// A host feature that lives for the length of a session.
///
/// Implementations must not block — every one of them runs on the session
/// thread, between two turns of the loop that drives the peer. Whatever has to
/// block runs on the feature's own thread and reaches this one over a channel
/// the feature owns.
///
/// [`features`] documents the whole contract, including how a module is
/// registered; this is only the shape.
pub trait Feature: Send {
    /// Stable name. It is what the tests pin, so it is spelled the same as the
    /// module and the same as its entry in [`features::FEATURE_NAMES`].
    fn name(&self) -> &'static str;

    fn start(&mut self, session: &SessionHandle) -> anyhow::Result<()>;

    fn stop(&mut self);

    /// One inbound data-channel payload, offered to every feature.
    ///
    /// `ctl` is this host's own verdict for the viewer that sent it, from the
    /// token the host verified itself — never the room's claim. A feature that
    /// acts on a gated message checks it; `swoop-control` also carries
    /// ungated traffic (`quality`, `mute`), so the session cannot gate the
    /// whole channel on a feature's behalf.
    ///
    /// A payload this feature does not own is not an error — every feature is
    /// offered every payload, and §5 shares `swoop-control` between control
    /// and the clipboard. `Err` means the message *was* this feature's and it
    /// could not be honoured; it is logged and nothing else.
    fn on_message(
        &mut self,
        _channel: Channel,
        _ctl: bool,
        _payload: &[u8],
    ) -> anyhow::Result<()> {
        Ok(())
    }

    /// A viewer's whole clip through the room (`clipboard::room`), from one the
    /// session has just checked for `ctl`. The clipboard's.
    fn on_clip(&mut self, _clip: &Payload) {}

    /// The clipboard's own [`FeatureRequest::Copy`], back to go out on
    /// `swoop-control`: a small one, or one that somebody did not get through
    /// the room. `seq` numbers the copies, whichever way they go.
    fn send_copy(&mut self, _seq: u32, _copy: &Payload) {}

    /// The feature's turn to produce outbound records. Called once per turn of
    /// the session loop while a viewer's peer is connected; the session drains
    /// the outbox and writes it.
    ///
    /// The outbox also carries [`FeatureRequest`]s — asking a worker thread to
    /// do something, or asking the service for a ctrl+alt+del. A feature that
    /// decides in [`Feature::on_message`] holds the decision itself and queues
    /// it here, one turn (2 ms) later.
    fn poll(&mut self, _now: Instant, _out: &mut Outbox) {}

    /// The answer to this feature's own [`FeatureRequest::Sas`], off stdin.
    ///
    /// Routed, not broadcast: the session remembers which feature asked and
    /// tells only that one. `ok` is false when the service could not raise the
    /// secure attention sequence at all.
    fn on_sas_result(&mut self, _ok: bool) {}

    /// Somebody joined a session with nobody in it. What a feature picked up
    /// of the machine until now had no viewer, and this one was not there for
    /// it.
    fn on_first_viewer(&mut self) {}

    /// This feature's contribution to §6's `status` event, filled in place.
    ///
    /// Pulled rather than pushed, because `status` is a snapshot on the
    /// session's own two-second cadence and a feature that had to push would
    /// need a clock of its own. Leave a field alone when there is nothing to
    /// say about it.
    ///
    /// `&mut self` and called **whether or not a viewer is connected**, unlike
    /// [`Feature::poll`]: a watcher thread's news arrives on the feature's own
    /// channel, and a headless machine or a locked desktop is exactly what the
    /// service wants reported while nobody is watching.
    fn status(&mut self, _out: &mut FeatureStatus) {}

    /// This feature's display list for §5's `hello-host`.
    ///
    /// `signal/messages.rs` is frozen, so a display list cannot arrive as a new
    /// host→viewer message: it rides the field that already exists. The first
    /// feature to return a non-empty list wins, and an empty one leaves the
    /// session's own single-display fallback in place.
    fn hello_displays(&mut self) -> Vec<DisplayInfo> {
        Vec::new()
    }
}

/// What the features contribute to one `status` event (§6).
///
/// One struct rather than three trait methods: every field is somebody's and
/// nobody's twice, and a feature that fills a field it does not own is a bug
/// the merge cannot see. A field left `None` is absent from the wire.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FeatureStatus {
    /// `securedesk`: the input desktop by name.
    pub desktop: Option<Desktop>,
    /// `audio`: the render endpoint.
    pub audio: Option<AudioState>,
    /// `displays`: whether this machine has a usable output at all.
    pub displays: Option<DisplayState>,
    /// `clipboard`: whether this machine reads its own clipboard, so what is
    /// copied here reaches a viewer. `None` until the feature has started.
    pub clipboard: Option<bool>,
}

/// What a feature may ask the session to do on its behalf.
///
/// A feature owns no IO and holds no channel: the capture and input threads are
/// reached only from the session thread, which is the one place that knows
/// whether they are still there. Queued through [`Outbox::request`], drained
/// once per turn, and every hand-off to a worker is a `try_send` — a capture
/// thread inside a ten-second re-duplication must never hold the session up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeatureRequest {
    /// Ctrl+alt+del: the streamer asks, the **service** calls `SendSAS`, and
    /// the answer comes back to this feature's [`Feature::on_sas_result`].
    Sas,
    /// Capture this output instead, and move the pointer space with it. §5's
    /// absolute mouse coordinates are normalised to the selected display, so
    /// the two move together or the pointer lands on the wrong monitor.
    ///
    /// `index` is the one §5's `display` message and `hello-host`'s
    /// `displays[]` use — the feature's own numbering, which it resolves to an
    /// output itself.
    SelectOutput {
        index: u32,
        output: crate::capture::OutputInfo,
    },
    /// One row for `POST /api/agent/swoop/events`, by way of the service.
    Audit {
        kind: HostEventKind,
        reason: Option<String>,
    },
    /// What was just copied at the machine, for every viewer here.
    Copy(Payload),
}

/// One outbound record from a feature.
///
/// No binary flag: §5's channel traffic is JSON text, and the one binary
/// channel — `swoop-meta` — carries the session's own frame records, which a
/// feature has no business interleaving with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outbound {
    pub channel: Channel,
    pub payload: Vec<u8>,
}

/// The most a feature may have waiting for the session at once.
///
/// Half the transport's own 64 KiB queue, so a `swoop-meta` record always fits
/// beside a feature's backlog. It is also the largest single record a feature
/// can send, and §5's biggest is a 16 KiB clipboard chunk — about 22 KiB once
/// it is base64 inside JSON, comfortably under this.
pub const OUTBOX_BURST_BYTES: usize = 32 * 1024;

/// How fast that allowance comes back: ~8 Mbps, two fifths of the default video
/// target, and only while a feature has something to send. A 15 MiB clipboard
/// image — about 20 MiB once base64 inside JSON — takes about 20 s, and a
/// typical compressed 4K screenshot a few. A viewer whose transport queue is
/// full slows it further (`feature_room`).
pub const OUTBOX_REFILL_BYTES_PER_SEC: usize = 1024 * 1024;

/// A feature's whole outbound path: a bounded, paced buffer that the session
/// thread drains and writes.
///
/// Bounded, because the transport keeps at most 64 KiB queued across all five
/// channels and evicts the **oldest** record when that fills — so a feature
/// queueing without limit would throw away the `swoop-meta` records the
/// picture depends on. Paced as well as bounded, because the bound alone is
/// not enough: the session turns every 2 ms, and a feature handed a fresh
/// allowance every turn would still push megabytes a second down a link sized
/// for video.
///
/// **On overflow nothing is dropped.** [`send`](Self::send) returns `false`
/// and the record is not queued; the feature still holds its own data and
/// offers it again on a later poll. That is what a chunked transfer wants — a
/// silently dropped middle chunk is a corrupt paste, where a refused one is
/// just a slower paste.
#[derive(Debug)]
pub struct Outbox {
    queued: Vec<Outbound>,
    requests: Vec<FeatureRequest>,
    allowance: usize,
    refilled_at: Instant,
    refused: u64,
}

/// The most requests one feature may have waiting after a single poll.
///
/// Small on purpose: a request is an edge — a desktop moved, a display was
/// picked, a ctrl+alt+del was asked for — and a feature with eight of them
/// pending has stopped producing edges and started producing a queue.
pub const MAX_PENDING_REQUESTS: usize = 8;

impl Outbox {
    pub fn new(now: Instant) -> Self {
        Self {
            queued: Vec::new(),
            requests: Vec::new(),
            allowance: OUTBOX_BURST_BYTES,
            refilled_at: now,
            refused: 0,
        }
    }

    /// Ask the session to do something on this feature's behalf. `false` means
    /// the queue was full and the request was **not** taken — the same contract
    /// as [`send`](Self::send): nothing is dropped behind the feature's back,
    /// and it may offer the request again on a later poll.
    pub fn request(&mut self, request: FeatureRequest) -> bool {
        if self.requests.len() >= MAX_PENDING_REQUESTS {
            self.refused += 1;
            return false;
        }
        self.requests.push(request);
        true
    }

    /// Queue one record. `false` means it did not fit in what is left of the
    /// allowance — try again on a later poll.
    pub fn send(&mut self, channel: Channel, payload: Vec<u8>) -> bool {
        if payload.len() > self.allowance {
            self.refused += 1;
            return false;
        }
        self.allowance -= payload.len();
        self.queued.push(Outbound { channel, payload });
        true
    }

    /// Records refused for want of allowance, cumulative.
    pub fn refused(&self) -> u64 {
        self.refused
    }

    fn refill(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.refilled_at);
        let gained = OUTBOX_REFILL_BYTES_PER_SEC as u128 * elapsed.as_nanos() / 1_000_000_000;
        // A turn too short to earn a whole byte keeps its remainder rather than
        // rounding it away: at 500 Hz that rounding would be the whole rate.
        if gained == 0 {
            return;
        }
        self.refilled_at = now;
        // Clamped before it is added: a long gap earns more than the burst
        // anyway, and the unclamped sum is an overflow on a 32-bit `usize`.
        let gained = gained.min(OUTBOX_BURST_BYTES as u128) as usize;
        self.allowance = (self.allowance + gained).min(OUTBOX_BURST_BYTES);
    }

    /// Hold this turn's sends to `room` ([`feature_room`]). What is refused
    /// stays with its feature, exactly as for the allowance itself.
    fn limit_to(&mut self, room: usize) {
        self.allowance = self.allowance.min(room);
    }

    fn take(&mut self) -> Vec<Outbound> {
        std::mem::take(&mut self.queued)
    }

    /// Drained after **each** feature's poll, not after all of them: the
    /// session has to know which feature asked, and a `Sas` whose answer went
    /// to the wrong feature is a handshake that never completes.
    pub(crate) fn take_requests(&mut self) -> Vec<FeatureRequest> {
        std::mem::take(&mut self.requests)
    }
}

/// How much feature output the connected viewers' transport queues can take
/// this turn: the least room any of them has left under
/// [`OUT_QUEUE_FEATURE_BYTES`], given what each has queued and whether its
/// path is up.
///
/// A transport queue that fills drops its oldest record, on any channel, and a
/// clip chunk dropped there is the page throwing away the whole transfer — so
/// feature records wait here for room instead. The slowest viewer sets the
/// pace, which is right for a clipboard they all share. A viewer whose path is
/// down does not: its queue cannot drain until the path is back, and one
/// watcher's closed lid must not hold everyone else's clipboard up for the
/// length of its hold. With every path down there is no room at all.
fn feature_room(viewers: impl IntoIterator<Item = (usize, bool)>) -> usize {
    viewers
        .into_iter()
        .filter(|&(_, up)| up)
        .map(|(queued, _)| OUT_QUEUE_FEATURE_BYTES.saturating_sub(queued))
        .min()
        .unwrap_or(0)
}

/// What a feature is handed when the session starts it.
///
/// The session's facts, not its channels: a feature runs on the session thread
/// and starts before any viewer has joined, so there is no peer to write to and
/// nothing it could hold across a turn of the loop. Channel traffic reaches a
/// feature later, through [`Feature::on_message`] and [`Feature::poll`].
#[derive(Debug, Clone)]
pub struct SessionHandle {
    pub sid: String,
    pub indicator: Indicator,
    /// §5's session floor for control, not a grant — a viewer's own `ctl` comes
    /// from its jwt.
    pub ctl: bool,
    /// The captured texture's size. The encoded size is not known until a
    /// viewer's offer has named a codec.
    pub source: (u32, u32),
}

/// §4: idr requests are coalesced by the host, so a browser may ask as often as
/// it likes. This is the bottom of PROTOCOL.md §4's 250–500 ms range.
pub const IDR_COOLDOWN: Duration = Duration::from_millis(250);

/// The top of that range, and where the backoff stops. A receiver in a loss
/// storm asks for a keyframe on every gap and each one costs about twenty delta
/// frames: answering every request is how a link that dropped one packet ends
/// up sending nothing but iraps.
pub const IDR_COOLDOWN_MAX: Duration = Duration::from_millis(500);

/// Quiet for this long and the window is back at [`IDR_COOLDOWN`]: the stream
/// recovered, and the next loss is a new event rather than a continuation.
const IDR_BACKOFF_RESET: Duration = Duration::from_secs(5);

/// How long the sticky "awaiting idr" state holds before the request is
/// presumed lost. The encoder answers on the next frame it is handed, and the
/// floor guarantees one every [`FLOOR_INTERVAL`] — so anything past this is a
/// request that died with the encoder it was sent to.
const IDR_AWAIT_DEADLINE: Duration = Duration::from_secs(1);

/// The loss-recovery policy: one keyframe per burst of requests, and a widening
/// window when the keyframes are not fixing it. Reference invalidation stays
/// out of v1 — this is the whole of it.
#[derive(Debug)]
pub struct IdrPolicy {
    cooldown: Duration,
    asked_at: Option<Instant>,
    /// Asked for, not yet seen on the wire. Sticky, because a receiver that
    /// dropped a frame asks once per record until the keyframe arrives.
    awaiting: bool,
    /// Keyframes actually forced, after the coalescing above. Reported on
    /// `status`: a session spending its link on iraps and one recovering from a
    /// single loss look identical from the bitrate alone.
    forced: u64,
}

impl IdrPolicy {
    pub fn new() -> Self {
        Self {
            cooldown: IDR_COOLDOWN,
            asked_at: None,
            awaiting: false,
            forced: 0,
        }
    }

    /// Answer one keyframe request. `true` means ask the encoder; `false` means
    /// the keyframe this request wants is already on its way.
    pub fn request(&mut self, now: Instant) -> bool {
        if let Some(asked) = self.asked_at {
            let since = now.saturating_duration_since(asked);
            if self.awaiting && since < IDR_AWAIT_DEADLINE {
                return false;
            }
            if since >= IDR_BACKOFF_RESET {
                self.cooldown = IDR_COOLDOWN;
            } else if since < self.cooldown {
                return false;
            } else {
                self.cooldown = (self.cooldown * 2).min(IDR_COOLDOWN_MAX);
            }
        }
        self.asked_at = Some(now);
        self.awaiting = true;
        self.forced += 1;
        true
    }

    /// An irap reached the wire, so the burst it answers is over.
    pub fn answered(&mut self) {
        self.awaiting = false;
    }

    /// Keyframes forced since the session started, cumulative.
    pub fn forced(&self) -> u64 {
        self.forced
    }
}

impl Default for IdrPolicy {
    fn default() -> Self {
        Self::new()
    }
}

/// The floor frame rate. A hardware decoder handed nothing at all stalls
/// (plan.md D5), and a static desktop produces nothing by design — Desktop
/// Duplication answers `DXGI_ERROR_WAIT_TIMEOUT` and the 0.8 box measured an
/// idle output at 0.28 frames/s. A repeat of a still picture is a few hundred
/// bytes, so 2 Hz costs nothing and is well inside every stall threshold.
///
/// On NVENC a picture that has just stopped moving is repeated faster than
/// this for [`REFINE_FOR`] ([`FloorTimer::refine_due`]); everywhere else, and
/// outside that window, this is the whole floor.
pub const FLOOR_INTERVAL: Duration = Duration::from_millis(500);

/// How long a picture that stopped moving is repeated at its rung's rate, from
/// the last fresh frame of the motion. Motion is coded at whatever QP the
/// bitrate allowed, and only a repeat lets a CBR encoder win back the detail
/// it crushed: at the floor's 2 Hz that takes seconds, at the rung's rate half
/// a second (NVENC's quarter-res two-pass, swoop-clarity task 2.1's
/// still-frame test). Each repeat stays inside its frame's share of the bitrate.
pub const REFINE_FOR: Duration = Duration::from_millis(500);

/// Three fresh frames inside this are motion: a scroll, a drag, a video. A
/// caret, a clock or typing never puts three so close together.
const MOTION_SPAN: Duration = Duration::from_millis(100);

/// The shortest quiet before a refining repeat, whatever the rung: a 24–60 fps
/// source is coded from its own frames while it moves, and the encoder never
/// runs at the rung's rate on top of it.
const QUIET_MIN: Duration = Duration::from_millis(50);

/// How long after the last big move a Mac tier sends its settle keyframe.
const SETTLE_AFTER: Duration = Duration::from_secs(1);

/// Whether a frame took more than its share of the rate: something big moved.
/// A caret, a clock or a menu-bar meter stays well under it.
pub fn moved(bytes: usize, bitrate_bps: u32, fps: u32) -> bool {
    bytes > (bitrate_bps / 8 / fps.max(1)) as usize
}

/// Whether the next frame goes out as a keyframe: on macOS, once, a second
/// after the last big move. At gate M1 (2026-09-30) smear from motion stayed
/// on the Mac's picture once it settled: the later frames do not win back the
/// detail VideoToolbox's per-frame cap cut while it moved. Timed from the last
/// big frame rather than from a still screen, because a Mac's screen is seldom
/// still (a menu-bar meter or a caret changes it every second). Windows keeps
/// its frames as they were.
pub fn settles(moved_at: Option<Instant>, now: Instant) -> bool {
    cfg!(target_os = "macos")
        && moved_at.is_some_and(|at| now.saturating_duration_since(at) >= SETTLE_AFTER)
}

/// When the last frame was handed to the encoder, and whether the floor is due.
/// One whose encoder was handed nothing yet is due at once: a new tier's first
/// picture is the one already captured, and a still desktop brings no other.
#[derive(Debug, Default)]
pub struct FloorTimer {
    last: Option<Instant>,
    /// The screen's last three fresh frames, oldest first.
    recent: [Option<Instant>; 3],
    /// The end of the refinement window the last motion opened.
    refine_until: Option<Instant>,
    /// The screen moved while every viewer's path was full, so what is on it
    /// has not gone out.
    owed: bool,
}

impl FloorTimer {
    pub fn fed(&mut self, now: Instant) {
        self.last = Some(now);
    }

    /// Whether `interval` has passed since the encoder was last handed a frame.
    fn waited(&self, now: Instant, interval: Duration) -> bool {
        self.last
            .is_none_or(|last| now.saturating_duration_since(last) >= interval)
    }

    /// A fresh frame from the screen, whether or not the rate gate passes it.
    /// One that makes three inside [`MOTION_SPAN`] (re)opens the refinement
    /// window; a lone one only restarts the quiet.
    pub fn fresh(&mut self, now: Instant) {
        self.recent = [self.recent[1], self.recent[2], Some(now)];
        if self.recent[0].is_some_and(|first| now.saturating_duration_since(first) <= MOTION_SPAN) {
            self.refine_until = Some(now + REFINE_FOR);
        }
    }

    pub fn due(&self, now: Instant) -> bool {
        self.waited(now, FLOOR_INTERVAL)
    }

    /// Whether a refining repeat is due: inside the window, once no fresh frame
    /// has come for max([`QUIET_MIN`], two of `interval`), one `interval`
    /// after the last frame the encoder was handed.
    pub fn refine_due(&self, now: Instant, interval: Duration) -> bool {
        let (Some(until), Some(seen)) = (self.refine_until, self.recent[2]) else {
            return false;
        };
        now < until
            && now.saturating_duration_since(seen) >= QUIET_MIN.max(interval * 2)
            && self.waited(now, interval)
    }
}

/// The capture loop's per-tier decision: whether this turn hands the encoder a
/// frame, at one per `interval` (the tier's rung). A fresh frame is the
/// screen's motion before it is the gate's, so it is recorded before the rate
/// gate decides; a repeat is the floor's, or with `refine` (NVENC only) a
/// refining one. The caller marks the floor fed once the encoder took it.
///
/// Nothing is handed over while the path of everyone on the tier is `full`: a
/// frame encoded then only waits behind what is already there, and one never
/// encoded leaves no hole. What the screen became meanwhile goes out first.
pub fn feeds(
    floor: &mut FloorTimer,
    gate: &mut RateGate,
    fresh: bool,
    full: bool,
    now: Instant,
    interval: Duration,
    refine: bool,
) -> bool {
    if full {
        floor.owed |= fresh;
        return false;
    }
    if fresh || floor.owed {
        floor.fresh(now);
        let admitted = gate.admit(now, interval);
        floor.owed &= !admitted;
        return admitted;
    }
    floor.due(now) || (refine && floor.refine_due(now, interval))
}

/// How early a frame may arrive against its rung's slot and still go to the
/// encoder. Desktop Duplication delivers a 60 Hz panel at a 16.65 ms p50 with
/// a 1.35 ms sd (`capture`), so a gate with no slack at 60 would drop every
/// frame that lands a hair early.
const RATE_GATE_SLACK: Duration = Duration::from_millis(2);

/// The ladder's frame-rate rung, enforced by handing the encoder fewer frames,
/// the top rung included: the encoder's rate control, its per-frame budget and
/// the pacer are all sized for 60, so a 120 Hz or variable-refresh panel handed
/// through whole overshoots its bitrate by its rate over 60.
///
/// Slotted rather than timed from the last frame: each admission books the
/// next slot one interval after its own, so a frame that came late does not
/// push the next one late. A slot never lags the frame that filled it, so a
/// still desktop banks one frame at most and never a burst.
#[derive(Debug, Default)]
pub struct RateGate {
    next: Option<Instant>,
}

impl RateGate {
    /// Whether a fresh frame at `now` goes to the encoder, at one per `interval`.
    pub fn admit(&mut self, now: Instant, interval: Duration) -> bool {
        match self.next {
            Some(next) if now + RATE_GATE_SLACK < next => false,
            Some(next) => {
                self.next = Some((next + interval).max(now));
                true
            }
            None => {
                self.next = Some(now + interval);
                true
            }
        }
    }
}

/// How long frames may go out to a viewer with no `fb` coming back before the
/// log says so. The browser reports twice a second whenever it presented a new
/// frame (`web/lib/swoop/feedback.ts`) and the floor sends one every
/// [`FLOOR_INTERVAL`] on a still desktop, so this is twenty missed reports and
/// not a quiet screen.
pub const FEEDBACK_SILENCE: Duration = Duration::from_secs(10);

/// How recent a viewer's last ping must be for its feedback channel to count as
/// up. It pings once a second; a channel that carries no ping either is a dead
/// path, which ICE and the viewer's own watchdog already answer.
const PING_FRESH: Duration = Duration::from_secs(5);

/// A viewer whose picture stopped while everything else carried on: frames
/// written to it, its pings still arriving, and no `fb` back, which is a
/// decoder that stopped presenting. The governor reads that silence as no
/// signal and holds its target (`transport/governor.rs`), which is right for
/// the rate and leaves the log with nothing to say; this is only the log line,
/// once per episode.
#[derive(Debug)]
pub struct FeedbackWatch {
    /// The last `fb`, or the last look that found nothing going out: a viewer
    /// sent no frames owes no feedback.
    quiet_since: Instant,
    last_ping: Option<Instant>,
    silent: bool,
}

impl FeedbackWatch {
    pub fn new(now: Instant) -> Self {
        Self {
            quiet_since: now,
            last_ping: None,
            silent: false,
        }
    }

    pub fn ping(&mut self, now: Instant) {
        self.last_ping = Some(now);
    }

    /// One `fb`. `Some` is how long the silence it ends had lasted, when that
    /// silence was reported.
    pub fn fb(&mut self, now: Instant) -> Option<Duration> {
        let silence = now.saturating_duration_since(self.quiet_since);
        self.quiet_since = now;
        std::mem::take(&mut self.silent).then_some(silence)
    }

    /// Nothing went out to this viewer since the last look.
    pub fn idle(&mut self, now: Instant) {
        if !self.silent {
            self.quiet_since = now;
        }
    }

    /// Frames went out to this viewer since the last look. `Some` is the
    /// silence to report, the first time it reaches [`FEEDBACK_SILENCE`].
    pub fn sending(&mut self, now: Instant) -> Option<Duration> {
        let silence = now.saturating_duration_since(self.quiet_since);
        let pinging = self
            .last_ping
            .is_some_and(|at| now.saturating_duration_since(at) < PING_FRESH);
        if self.silent || !pinging || silence < FEEDBACK_SILENCE {
            return None;
        }
        self.silent = true;
        Some(silence)
    }
}

/// §5's control gate for the `swoop-control` channel, host side: a viewer
/// without `ctl` that sends something gated is dropped and the attempt is
/// reported — once per viewer, because the attempt is as often a held key
/// repeating at 30 Hz as a deliberate one.
///
/// `swoop-input`'s refusals are [`crate::viewers::SharedInput`]'s, which
/// re-reports a viewer that keeps at it; this channel carries deliberate
/// messages rather than a key repeat, so one line per viewer is the whole of it.
#[derive(Debug, Default)]
pub struct Denials {
    /// Per viewer, not one slot: one viewer's report must never suppress
    /// another's, which is exactly what a single slot did.
    reported: std::collections::BTreeSet<String>,
    count: u64,
}

impl Denials {
    /// `true` the first time this viewer is refused, which is the attempt worth
    /// reporting.
    pub fn note(&mut self, viewer: &str) -> bool {
        self.count += 1;
        self.reported.insert(viewer.to_owned())
    }

    pub fn count(&self) -> u64 {
        self.count
    }

    /// A departure clears that viewer's report, so a browser that reconnects
    /// with the same id gets its own first event rather than silence.
    pub fn forget(&mut self, viewer: &str) {
        self.reported.remove(viewer);
    }
}

/// §5's `mute` is one viewer's, and the machine has one audio capture for all
/// of them. The page starts muted and says nothing until its first toggle, so
/// a viewer is known to listen only once it has sent `mute` off. Until the
/// session's first `mute` the machine is audible, as it always was; after it,
/// only while a viewer in the session is listening.
#[derive(Debug, Default)]
pub struct MuteVotes {
    listening: std::collections::BTreeSet<String>,
    voted: bool,
    quiet: bool,
}

impl MuteVotes {
    /// This viewer's own `mute`. `Some` with the session's state when it moved.
    pub fn vote(&mut self, viewer: &str, on: bool, present: &[String]) -> Option<bool> {
        self.voted = true;
        if on {
            self.listening.remove(viewer);
        } else {
            self.listening.insert(viewer.to_owned());
        }
        self.settle(present)
    }

    /// After a join or a departure, with the viewers now in the session. One
    /// that left takes its vote with it.
    pub fn settle(&mut self, present: &[String]) -> Option<bool> {
        self.listening.retain(|viewer| present.contains(viewer));
        let quiet = self.voted && self.listening.is_empty();
        (quiet != self.quiet).then(|| {
            self.quiet = quiet;
            quiet
        })
    }
}

/// The one ctrl+alt+del with the service. One at a time, because the service
/// answers in order and a second would take the first one's answer.
///
/// The service can skip an answer (a sid it does not recognise, a pipe write
/// that failed), so the slot has a deadline: without one, a lost answer left
/// every later ctrl+alt+del refused for the rest of the session.
#[derive(Debug, Default)]
pub struct SasSlot {
    pending: Option<(&'static str, String, Instant)>,
}

impl SasSlot {
    /// How long one request holds the slot: `securedesk`'s own wait before it
    /// asks again, so its next ask finds the slot free.
    pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

    /// `true` when this request is the one in flight now, and the service is
    /// owed a `sas_request` for it.
    pub fn ask(&mut self, feature: &'static str, viewer: &str, now: Instant) -> bool {
        if let Some((_, _, asked)) = self.pending {
            if now.duration_since(asked) < Self::ANSWER_TIMEOUT {
                return false;
            }
        }
        self.pending = Some((feature, viewer.to_owned(), now));
        true
    }

    /// The feature and viewer the service's answer belongs to.
    pub fn answer(&mut self) -> Option<(&'static str, String)> {
        self.pending.take().map(|(feature, viewer, _)| (feature, viewer))
    }
}

/// A viewer's first lease, which is what it is served on.
///
/// The room's admission is the word of a relay this host does not trust
/// (`signal/client.rs`), and a connected peer is only a network path. The
/// host's own check of the viewer's token, and of the dtls fingerprint §11
/// binds it to, is §10's `lease`, so nothing of the machine goes out before
/// one verifies: not the picture, the audio, the cursor, the roster, the
/// features' records or `hello-host`.
///
/// The browser presents its first lease as `swoop-control` opens
/// (`web/lib/swoop/peer.ts`), so a peer that connected and presented none
/// within a late renewal's grace never will, and is ended.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum FirstLease {
    /// No peer connected yet, so nothing can have been presented.
    #[default]
    Awaited,
    /// Connected, and owes its first lease by then.
    Due(Instant),
    /// Verified. Served from here; the lease ledger keeps the clock.
    Verified,
    /// Past its deadline with none, and on its way out.
    Missed,
}

impl FirstLease {
    /// The peer connected: the clock starts, once.
    pub fn connected(&mut self, now: Instant) {
        if *self == Self::Awaited {
            *self = Self::Due(now + LEASE_GRACE);
        }
    }

    /// A lease verified. `true` the first time, which is when serving starts.
    pub fn verified(&mut self) -> bool {
        match self {
            Self::Awaited | Self::Due(_) => {
                *self = Self::Verified;
                true
            }
            Self::Verified | Self::Missed => false,
        }
    }

    pub fn served(self) -> bool {
        self == Self::Verified
    }

    /// `true` once, when the deadline passed with no lease verified.
    pub fn missed(&mut self, now: Instant) -> bool {
        match *self {
            Self::Due(by) if now >= by => {
                *self = Self::Missed;
                true
            }
            _ => false,
        }
    }
}

/// §6: how long the streamer outlives its last viewer. The api keeps a seat
/// until its five-minute lease runs out, and a page back within that rejoins
/// this session, so a longer linger would wait for nobody.
const LINGER: Duration = Duration::from_secs(4 * 60);

/// The same for a session nobody has joined. Short, because its capture is
/// open the whole time.
const UNJOINED_LINGER: Duration = Duration::from_secs(60);

/// Capture runs only while somebody is watching.
///
/// §6 keeps the process alive for the linger after the last viewer leaves, but
/// a capture running behind a cleared indicator is exactly what the indicator
/// promises never happens — so the departure stops it, not the exit.
#[derive(Debug)]
pub struct CaptureGate {
    running: bool,
}

impl CaptureGate {
    /// The state the session starts in: the duplication is already open,
    /// because `ready` reports the size it found before the room is dialled.
    pub fn open() -> Self {
        Self { running: true }
    }

    /// `true` when the gate moved and the caller owes capture a command.
    pub fn set(&mut self, running: bool) -> bool {
        if self.running == running {
            return false;
        }
        self.running = running;
        true
    }

    /// How long a session with nobody in it goes on. Capture is still running
    /// then only when nobody ever joined: a departure stops it.
    pub fn linger(&self) -> Duration {
        if self.running {
            UNJOINED_LINGER
        } else {
            LINGER
        }
    }
}

/// The wire spelling of a codec, which is **not** `Codec`'s serde spelling:
/// `web/lib/swoop/protocol.ts` and the `swoop-meta` header both say `hevc`,
/// and so do the golden pipe vectors.
pub fn codec_wire_name(codec: Codec) -> &'static str {
    match codec {
        Codec::H265 => "hevc",
        Codec::H264 => "h264",
    }
}

/// The codec for one viewer: the host's preference order, narrowed to what the
/// browser's offer actually carries.
///
/// A sniff of the offer rather than a capability message, because the offer is
/// the only statement of decoder support that arrives before the answer has to
/// name exactly one codec (`PeerConfig::codec`) — and an answer that named a
/// codec the browser did not offer would negotiate a payload type nothing can
/// decode.
pub fn pick_codec(offer_sdp: &str, available: &[Codec]) -> Option<Codec> {
    let offered = offer_sdp.to_ascii_lowercase();
    // `Codec`'s declaration order is plan.md D5's preference order.
    for codec in [Codec::H265, Codec::H264] {
        if !available.contains(&codec) {
            continue;
        }
        let token = match codec {
            Codec::H265 => "h265",
            Codec::H264 => "h264",
        };
        if offered.contains(token) {
            return Some(codec);
        }
    }
    None
}

/// The viewers a rung took their codec with: each is its id and the codec its
/// answer negotiated, `None` before it has one. The answer named one payload
/// type, so nothing else can be sent on that peer; a `bye` has the page offer
/// again, and [`pick_codec`] matches the new offer against what is left.
pub fn stranded<'a>(
    viewers: impl IntoIterator<Item = (&'a str, Option<Codec>)>,
    available: &[Codec],
) -> Vec<String> {
    viewers
        .into_iter()
        .filter(|(_, negotiated)| negotiated.is_some_and(|codec| !available.contains(&codec)))
        .map(|(id, _)| id.to_owned())
        .collect()
}

/// This backend's ceiling for one codec. Both axes independently, because NVENC
/// allows 4096 for H.264 and 8192 for HEVC while AMF caps both at 4096.
pub fn limits_for(caps: &[CodecCaps], codec: Codec) -> Option<Limits> {
    caps.iter().find(|c| c.codec == codec).map(|c| Limits {
        max_width: c.max_width,
        max_height: c.max_height,
    })
}

/// The one estimate of this machine's uplink, split across every viewer by
/// [`UplinkBudget`](crate::transport::governor::UplinkBudget).
///
/// Nothing measures an uplink yet — `governor.rs`'s own head says so and says
/// it never will — so this is the top of the quality menu: the most a single
/// viewer can ask for. One viewer is therefore never capped by the split, which
/// is exactly the behaviour before it existed, and N viewers divide a fixed pie
/// instead of each probing the whole of one bottleneck. A real estimate arriving
/// later changes this number and nothing else.
pub const HOST_UPLINK_ESTIMATE_BPS: u32 =
    quality::BITRATE_CAPS_BPS[quality::BITRATE_CAPS_BPS.len() - 1];

/// What the session does with one `viewer-join` the room admitted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Joining {
    /// Already on the roster. A browser that re-offers after an ICE restart is
    /// admitted again by the room and is **not** a second viewer.
    Known,
    Admit,
    /// No encode session left for it (D14). Audited, never silent.
    Refuse(tiers::BudgetRefusal),
}

/// The admission rule, whole. Pure so the one decision that used to be an
/// unconditional bye is testable without a room.
pub fn on_join(viewer: &str, present: &[String], encoder_budget: u32) -> Joining {
    if present.iter().any(|id| id == viewer) {
        return Joining::Known;
    }
    match tiers::admit(present.len() as u32, encoder_budget) {
        Ok(()) => Joining::Admit,
        Err(refusal) => Joining::Refuse(refusal),
    }
}

/// One tier's encoder, as the capture thread is asked for it.
///
/// `codec` is the tier key, so a frame that comes back naming a codec names the
/// tier that produced it and the viewers it is fanned out to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TierEncode {
    pub codec: Codec,
    pub width: u32,
    pub height: u32,
    pub bitrate_bps: u32,
    pub fps: u32,
}

/// Where one viewer's rate governor currently stands. The live half of
/// [`tiers::TierViewer`]: that carries the *ceiling* a rate class is read from,
/// this carries the rung the ladder has actually descended to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerRate {
    pub viewer_id: String,
    /// `Governor::target_bps`.
    pub target_bps: u32,
    /// `Governor::rung`.
    pub rung: quality::QualityRung,
}

/// One encoder per tier, sized and paced for the **narrowest** of its members on
/// every axis — the rule [`tiers::Tier::ceiling`] states, read off each member's
/// live ladder rung because the rung is what actuates and never sits above the
/// ceiling that tier was planned from.
///
/// A tier whose members have all gone, or whose codec this backend has no limits
/// for, yields no encoder rather than one nobody watches.
pub fn tier_encodes(
    plan: &tiers::TierPlan,
    rates: &[ViewerRate],
    caps: &[CodecCaps],
    source: (u32, u32),
) -> Vec<TierEncode> {
    plan.tiers
        .iter()
        .filter_map(|tier| {
            let members = || {
                tier.viewers
                    .iter()
                    .filter_map(|id| rates.iter().find(|rate| rate.viewer_id == *id))
            };
            let bitrate_bps = members().map(|rate| rate.target_bps).min()?;
            let fps = members().map(|rate| rate.rung.fps).min()?;
            // `Native` is no cap at all, so it loses to any rung that names a
            // height — the same ordering `tiers::narrowest` uses.
            let resolution = members()
                .map(|rate| rate.rung.resolution)
                .min_by_key(|cap| cap.max_height().unwrap_or(u32::MAX))?;
            let limits = resolution.narrow(limits_for(caps, tier.codec)?);
            let (width, height) = match crate::gpu::scale::plan(source, limits) {
                crate::gpu::scale::Plan::AsIs => source,
                crate::gpu::scale::Plan::Downscale { width, height } => (width, height),
                // Degenerate canvas. `on_offer` refuses the viewer on this
                // before a peer exists; there is nothing left to encode here.
                crate::gpu::scale::Plan::Refuse => return None,
            };
            Some(TierEncode {
                codec: tier.codec,
                width,
                height,
                bitrate_bps,
                fps,
            })
        })
        .collect()
}

pub use host::run;

mod host {
    use std::io::{self, BufRead};
    use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs, UdpSocket};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, Instant};

    use crossbeam_channel::{bounded, Receiver, SendTimeoutError, Sender, TryRecvError};

    use super::{
        codec_wire_name, feature_room, feeds, limits_for, moved, pick_codec, settles, tier_encodes,
        tiers, CaptureGate, Denials, Feature, FeatureRequest, FeatureStatus, FeedbackWatch, FirstLease,
        FloorTimer, Joining, MuteVotes, Outbox, RateGate, SasSlot, SessionHandle, TierEncode,
        ViewerRate, HOST_UPLINK_ESTIMATE_BPS,
    };
    use crate::bundle::{Bundle, Indicator, TimeAnchor, TokenError};
    use crate::capture::{OutputInfo, RebuildSignal, Source, ACQUIRE_TIMEOUT_MS};
    use crate::cursor::{CursorTracker, OutputGeometry};
    use crate::encode::{
        select, BackendCaps, Codec, CodecCaps, EncodedFrame, Encoder, EncoderConfig,
    };
    use crate::failure;
    use crate::gpu::scale::{self, Plan};
    use crate::gpu::Frame;
    use crate::input::{InputEvent, Injector, PointerSpace};
    use crate::ipc::{
        self, Control, Event, Exit, ExitReason, GovernorPhase, HostEventKind, KillReason,
        LeftReason, MediaPath,
    };
    use crate::platform::{self, DesktopWatcher, Downscaler, InputInjector};
    #[cfg(not(all(windows, feature = "testhooks")))]
    use crate::platform::CaptureSource;
    // a `testhooks` build opens its capture passes through the test pattern's
    // seam, which is the desktop unless the bundle asked for the pattern
    #[cfg(all(windows, feature = "testhooks"))]
    use crate::capture::testpattern::{self, PassSource as CaptureSource};
    use crate::bundle::Secret;
    use crate::clipboard::formats::{Payload, CLIPBOARD_AUDIT_BYTES};
    use crate::clipboard::room::{self, RoomClip, RoomCopy};
    use crate::signal::client::{host_ready, Effect, SignalTransport};
    use crate::signal::messages::channel::{
        self, Channel, Control as ControlMessage, Feedback, Input as InputMessage,
    };
    use crate::signal::messages::Message;
    use crate::signal::{
        Denial, DenialReason, Handshake, Reaction, RetryPolicy, RoomSocket, SignalClient,
    };
    use crate::transport::framing::{flags, FrameCodec, FrameHeader, FrameSequencer, FrameStamps};
    use crate::transport::governor::{
        Governor, GovernorConfig, GovernorState, UplinkBudget, UplinkClaim,
    };
    use crate::transport::ice_policy::{
        admit_remote, ifwatch::InterfaceWatcher, needs_lookup, Admission, DropReason, IceAction,
        IceEvent, IcePolicy, NoLookup, SystemResolver, DISCONNECTED_LIMIT,
    };
    use crate::transport::rtc::{PeerConfig, PeerEvent, PeerState, RtcPeer};
    use crate::transport::budget::PathProfile;
    use crate::transport::stun;
    use crate::transport::turn::{self, TurnServer};
    use crate::transport::VideoSink;
    use crate::viewers::lease::LeaseLedger;
    use crate::viewers::roster::Roster;
    use crate::viewers::SharedInput;

    use super::quality::{auto_bitrate_bps, Ceiling};
    use super::tiers::{TierKeyframes, TierPlan, TierViewer};

    /// One turn of the session loop, slept through when nothing is due sooner,
    /// so it is also the worst case an encoded frame waits in the channel before
    /// it is sent — small enough not to matter next to an 8 ms acquire, large
    /// enough that an idle session is not a spin.
    const TICK: Duration = Duration::from_millis(2);

    /// How often the governor evaluates. The viewer reports `fb` at 2 Hz and
    /// `stats` at 1 Hz, so anything faster only re-reads the same window.
    const REPORT_INTERVAL: Duration = Duration::from_millis(500);

    /// How often the encoder's rate follows an estimated path. The viewer's
    /// reports are 50 to 250 ms apart.
    const PATH_INTERVAL: Duration = Duration::from_millis(100);

    /// How often the `status` event goes to the service.
    const STATUS_INTERVAL: Duration = Duration::from_secs(2);
    /// How often the rate story goes to the service log while somebody watches,
    /// besides on every cut: gate M1 had nothing to read when a session fell
    /// short of 60 fps.
    const STATUS_LOG_INTERVAL: Duration = Duration::from_secs(10);

    /// Desktop Duplication is vsync-locked at the panel's rate, which is not
    /// always 60; 60 is what the encoder's rate control and the pacer are sized
    /// for, so [`RateGate`] holds the top rung to it.
    const TARGET_FPS: u32 = 60;

    /// Capture → session, and it is bounded because the whole point is that a
    /// session thread which fell behind drops a frame rather than stalling
    /// capture for it. Sized for the cursor messages, which outnumber frames:
    /// the session drains the channel every [`TICK`], so a frame that cannot
    /// get in means the session is already in trouble — and the next frame is
    /// then an IRAP, so the gap cannot dangle.
    const WORKER_QUEUE: usize = 64;

    /// What the session and the capture thread share besides their queues.
    #[derive(Debug, Default)]
    struct CaptureShared {
        /// Encoded frames the capture thread had no room for in the worker
        /// queue, counted there and taken by the rate line.
        drops: AtomicU64,
        /// Per tier (its [`Codec`] is the index), whether the path of everyone
        /// on it is full. A frame encoded then would only wait behind what is
        /// already there; one never encoded leaves no hole.
        full: [AtomicBool; 2],
        /// Frames left out for that.
        skipped: AtomicU64,
    }

    /// How long to wait for the capture thread's first word. The source bounds
    /// its own open, a re-duplication on Windows at 10 s, so this only has to
    /// outlast that.
    #[cfg(not(target_os = "macos"))]
    const CAPTURE_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
    #[cfg(target_os = "macos")]
    const CAPTURE_OPEN_TIMEOUT: Duration =
        Duration::from_secs(crate::capture::sck::OPEN_LIMIT.as_secs() + 5);

    /// How long the dialled room waits for the session to take it before its
    /// viewers are told this machine is starting, and how often they are told
    /// again. Most starts take the room well inside the first of these and say
    /// nothing. The page gives a first offer 20 s, and starts that wait over on
    /// every `host-ready` (`ANSWER_TIMEOUT_MS` in `web/lib/swoop/peer.ts`): a
    /// start slower than that lost its viewer while it was still coming up
    /// (TEC-MBA, 2026-12-26). Each one also has the page send its offer and
    /// candidates again, so it is not said more often than the wait needs.
    const STARTING_AFTER: Duration = Duration::from_secs(2);
    const STARTING_EVERY: Duration = Duration::from_secs(10);

    /// How long a peer's bind waits for a STUN or TURN server whose name is still
    /// being resolved. The session thread waits with it, so it is short; the
    /// names have been resolving since the process started.
    const SERVER_WAIT: Duration = Duration::from_millis(500);

    // ------------------------------------------------------------- clock ---

    fn qpc_now() -> i64 {
        platform::clock::now_ticks()
    }

    /// `platform::clock` ticks (QPC on Windows) → §4's microseconds since
    /// `streamerEpoch`.
    ///
    /// The base is read once from the bundle's time anchor, so it carries the
    /// api's clock and never the kiosk's. A second of error in it is a constant
    /// bias shared by every stamp and by `pong`, which is precisely what both
    /// consumers cancel out: the governor subtracts against a window minimum
    /// and the browser subtracts `hostUs − viewerUs`.
    #[derive(Debug, Clone, Copy)]
    struct HostClock {
        hz: i64,
        base_qpc: i64,
        base_us: i64,
    }

    impl HostClock {
        fn new(hz: i64, anchor: TimeAnchor, streamer_epoch: i64) -> Self {
            Self {
                hz: hz.max(1),
                base_qpc: qpc_now(),
                base_us: anchor
                    .now_unix()
                    .saturating_mul(1_000_000)
                    .saturating_sub(streamer_epoch)
                    .max(0),
            }
        }

        fn us(&self, qpc: i64) -> u64 {
            let delta = i128::from(qpc.saturating_sub(self.base_qpc));
            let us = i128::from(self.base_us) + delta * 1_000_000 / i128::from(self.hz);
            us.clamp(0, i128::from(u64::MAX)) as u64
        }

        fn now_us(&self) -> u64 {
            self.us(qpc_now())
        }
    }

    // ---------------------------------------------------------- messages ---

    /// Capture and input → session.
    enum FromWorker {
        /// The duplication is open. Carries the frame size, the desktop as it
        /// is displayed, which is what the encoder and the browser are sized
        /// from.
        Opened { width: u32, height: u32 },
        /// Capture or encode could not start at all.
        Failed(Exit),
        /// The source answered [`super::StoppedAtHost`]: the person at the
        /// machine ended the capture, and the session ends as a `kill` does.
        StoppedAtHost,
        Frame(Box<EncodedFrame>),
        Cursor(channel::Cursor),
        /// The source's frame size changed under a rebuild; the session
        /// re-plans and re-sends [`ToCapture::Encode`].
        SourceSize { width: u32, height: u32 },
        /// A duplication was opened or rebuilt, and this is the output as it
        /// stands now. A mode change moves and resizes outputs, and moves the
        /// virtual desktop under every one of them whichever display it was
        /// made on, so the session sets the pointer space again from this.
        Output(OutputInfo),
        /// Which backend the selection chain actually opened on. Sent when it
        /// changes, which on a machine with one compiled backend is once.
        Backend(&'static str),
        /// The table changed: a rung failed its first frame or nothing opened
        /// for a tier's codec, and is out for the rest of the session, or one
        /// below was probed. The per-codec limits of what is left, which the
        /// tiers are re-planned from — the rung below may cap smaller, or lack
        /// a codec a viewer is on. After a rung left, capture has dropped
        /// every tier and opens none until the next [`ToCapture::Tiers`].
        Rungs(Vec<CodecCaps>),
        /// Trigger 4 of `release_all`: the input thread's injector followed the
        /// desktop. The held sets are the session's, so the ups are too.
        DesktopSwitched,
        /// The process that started this streamer has gone: on macOS and
        /// Linux that is the desktop app, whose grants the injector works
        /// under. The session ends so the page comes back under the app that
        /// replaces it, rather than keep a picture whose keyboard is dead.
        ParentGone,
    }

    /// Session → capture.
    enum ToCapture {
        /// The whole tier set: one encoder per entry, keyed by codec class.
        ///
        /// A tier whose codec is already running and whose size and frame rate
        /// are unchanged keeps its encoder; a **size** or **frame-rate** change
        /// drops it (`TierPass::retarget`), because the new encoder is opened
        /// at them and its first frame is an IRAP that nothing from the old one
        /// may follow. The bitrate moves in place. A codec not named here has
        /// lost its last viewer and its encoder closes.
        Tiers(Vec<TierEncode>),
        /// Force one keyframe out of one tier's encoder.
        Idr(Codec),
        /// Re-send the pointer whole. A viewer that has just arrived has an
        /// empty shape cache, and the tracker only emits on a change.
        CursorSnapshot,
        /// Duplicate this output instead. The duplication, the encoders and the
        /// scalers are all pinned to the old one, so this ends the pass rather
        /// than being applied inside it.
        Output(OutputInfo),
        /// The last viewer left: close the duplication until one comes back.
        /// Not a stop — §6's linger keeps the process alive, and the next
        /// viewer arrives on the same threads.
        Pause,
        Resume,
        Stop,
    }

    /// Session → input.
    ///
    /// Already-resolved events, never a viewer's message: the held sets are per
    /// viewer and the gate on them is the roster, both of which live on the
    /// session thread ([`SharedInput`]). This thread injects and nothing else.
    enum ToInput {
        Inject(Vec<InputEvent>),
        /// Normalise absolute coordinates against this display as it stands
        /// now: after a capture retarget, and after every rebuild.
        Space(PointerSpace),
        Stop,
    }

    /// Service → session, off stdin.
    enum FromService {
        Control(Control),
        /// EOF: §6 says the service is gone and the streamer exits 0.
        Eof,
    }

    /// Session → the candidate resolver.
    ///
    /// **Every** remote candidate goes through it, not only the `.local` ones:
    /// `admit_remote` is the one place the admission rules live, and deciding
    /// here which ones need a resolver would be a second copy of them. The cost
    /// is one turn — 2 ms — on a candidate that did not need resolving.
    struct ToResolver {
        viewer: String,
        candidate: String,
    }

    /// The resolver's answer: the attribute to hand the ICE agent — rewritten
    /// when the name resolved — or why it is not being handed one.
    struct FromResolver {
        viewer: String,
        admitted: Result<String, DropReason>,
    }

    // ------------------------------------------------------------- entry ---

    /// The `run` verb. `stdin` is the reader line 1 was taken from — the same
    /// one, because a fresh reader would lose whatever it had already buffered.
    pub fn run(bundle: Bundle, stdin: impl BufRead + Send + 'static) -> Exit {
        let sid = bundle.sid.clone();
        let (exit, reason) = drive(bundle, stdin);
        ::log::info!("swoop: exiting {} ({reason:?})", exit.code());
        let detail = failure::detail(exit);
        if let Some(detail) = &detail {
            ::log::error!("swoop: exit detail: {detail}");
        }
        let _ = ipc::emit(
            &mut io::stdout(),
            &Event::Exiting {
                sid,
                code: exit.code(),
                reason,
                detail,
            },
        );
        exit
    }

    fn drive(bundle: Bundle, stdin: impl BufRead + Send + 'static) -> (Exit, ExitReason) {
        let started = Instant::now();
        let hz = match platform::clock::hz() {
            Ok(hz) => hz,
            Err(e) => {
                ::log::error!("swoop: no performance counter: {e}");
                failure::note("error", format_args!("no performance counter: {e}"));
                return (Exit::Internal, ExitReason::Error);
            }
        };
        let clock = HostClock::new(hz, bundle.time_anchor(), bundle.streamer_epoch);

        // The test-only hook, which only a `testhooks` build parses at all.
        #[cfg(feature = "testhooks")]
        if let Some(exit) = refuse_unknown_overrides(bundle.overrides.as_ref()) {
            return (exit, ExitReason::Error);
        }

        // Before the room is dialled: an offer that waited in the room while the
        // capture opened is answered the moment the session starts, and a peer
        // bound without these servers has no address a viewer off this network
        // can reach (TEC-MBA, 2026-12-30: the names were in 12 and 32 ms after
        // the peer was bound).
        let (stun_rx, turn_rx) = resolve_servers(&bundle);

        // The room is dialled now, on a thread of its own, and its socket is
        // taken only once capture is open: the handshake is a round trip to
        // the room, about 110 ms on TEC-B4A, that used to start after the 290
        // ms the outputs, the encoder probe and the duplication take. A viewer
        // that offers into the socket before then is not lost: the room
        // forwards it, and it waits in the socket for the session loop.
        let room = first_dial_in_background(
            bundle.sid.clone(),
            bundle.signal_url.clone(),
            bundle.site.clone(),
            bundle.machine.clone(),
            bundle.host_token.clone(),
        );

        // Locally before the room's answer is read: a box that cannot capture
        // or encode should say so with 12 or 13 rather than with whatever the
        // room said.
        #[cfg(all(windows, feature = "testhooks"))]
        let enumerated = match bundle.overrides.as_ref().and_then(|o| o.source.as_deref()) {
            Some(testpattern::SOURCE) => Ok(vec![testpattern::output()]),
            _ => platform::enumerate_outputs(),
        };
        #[cfg(not(all(windows, feature = "testhooks")))]
        let enumerated = platform::enumerate_outputs();
        let outputs = match enumerated {
            Ok(outputs) if !outputs.is_empty() => outputs,
            Ok(_) => {
                ::log::error!("swoop: no attached output to duplicate");
                failure::note("capture", "no attached output to duplicate");
                return (Exit::NoCaptureSource, ExitReason::Error);
            }
            Err(e) => {
                ::log::error!("swoop: could not enumerate outputs: {e}");
                failure::note("capture", format_args!("could not enumerate outputs: {e}"));
                return (Exit::NoCaptureSource, ExitReason::Error);
            }
        };
        let displays = outputs.len() as u32;
        let output = primary(&outputs).clone();
        failure::display(
            &output.device_name,
            output.desktop_rect.width().unsigned_abs(),
            output.desktop_rect.height().unsigned_abs(),
        );

        // Probed once, here, and then carried: NVENC's `probe` opens encode
        // sessions until the driver refuses in order to count them, and the
        // capture thread opens a new encoder on every rung, every retarget and
        // every ACCESS_LOST recovery. For the adapter this output is on: an
        // encoder opens on the device its picture was captured on.
        let caps = select::probe_chain(platform::adapter_vendor(&output.device_name));
        #[cfg(feature = "testhooks")]
        let caps = overridden_caps(caps, bundle.overrides.as_ref());
        let codec_caps = select::codec_caps(&caps);
        let codecs: Vec<Codec> = codec_caps.iter().map(|c| c.codec).collect();
        // D14's admission cap and tier count, measured here because `caps` is
        // about to be handed to the capture thread.
        let encoder_budget = select::budget(&caps);
        if codecs.is_empty() {
            ::log::error!("swoop: no encoder backend on this machine");
            return (Exit::NoEncoder, ExitReason::Error);
        }
        ::log::info!(
            "swoop: {displays} output(s) found and encoders probed in {} ms",
            started.elapsed().as_millis()
        );

        let stop = Arc::new(AtomicBool::new(false));
        let shared = Arc::new(CaptureShared::default());
        let (worker_tx, worker_rx) = bounded::<FromWorker>(WORKER_QUEUE);
        let (capture_tx, capture_rx) = bounded::<ToCapture>(8);
        let (input_tx, input_rx) = bounded::<ToInput>(256);
        let (service_tx, service_rx) = bounded::<FromService>(8);
        let (resolver_tx, resolver_work) = bounded::<ToResolver>(32);
        let (resolved_tx, resolved_rx) = bounded::<FromResolver>(32);

        let spawned = {
            let tx = worker_tx.clone();
            let stop = Arc::clone(&stop);
            let shared = Arc::clone(&shared);
            let output = output.clone();
            thread::Builder::new()
                .name("swoop-capture".into())
                .spawn(move || capture_thread(output, caps, clock, tx, capture_rx, stop, shared))
        };
        let capture_handle = match spawned {
            Ok(handle) => handle,
            Err(e) => {
                ::log::error!("swoop: could not start the capture thread: {e}");
                failure::note("error", format_args!("could not start the capture thread: {e}"));
                return (Exit::Internal, ExitReason::Error);
            }
        };

        // The frame size, a rotated output's turned upright. This
        // is also the last thing that can produce exit 12 or 13, so `ready`
        // goes out once it has arrived and **before** the dial's answer is
        // read: a machine whose relay is down should still tell the service
        // what it can do, and the failure it then reports is 14 and nothing
        // else.
        let source = match worker_rx.recv_timeout(CAPTURE_OPEN_TIMEOUT) {
            Ok(FromWorker::Opened { width, height }) => (width, height),
            Ok(FromWorker::Failed(exit)) => {
                stop.store(true, Ordering::Relaxed);
                let _ = capture_handle.join();
                return (exit, ExitReason::Error);
            }
            _ => {
                ::log::error!("swoop: capture did not open within {CAPTURE_OPEN_TIMEOUT:?}");
                failure::note(
                    "capture",
                    format_args!("{} did not open within {CAPTURE_OPEN_TIMEOUT:?}", output.device_name),
                );
                stop.store(true, Ordering::Relaxed);
                return (Exit::NoCaptureSource, ExitReason::Error);
            }
        };

        let _ = ipc::emit(
            &mut io::stdout(),
            &Event::Ready {
                sid: bundle.sid.clone(),
                pid: std::process::id(),
                version: env!("CARGO_PKG_VERSION").to_owned(),
                protocol_version: crate::bundle::SWOOP_PROTOCOL_VERSION,
                codecs: codecs.iter().map(|c| codec_wire_name(*c).to_owned()).collect(),
                displays,
            },
        );

        let input_handle = {
            let tx = worker_tx;
            let stop = Arc::clone(&stop);
            let space = PointerSpace::from_output(&output);
            thread::Builder::new()
                .name("swoop-input".into())
                .spawn(move || input_thread(space, tx, input_rx, stop))
                .ok()
        };

        thread::Builder::new()
            .name("swoop-stdin".into())
            .spawn(move || stdin_thread(stdin, service_tx))
            .ok();

        // Detached like the stdin thread, and for the same reason: it ends when
        // its channel closes, and what it is blocked in is a resolver call the
        // process exit takes with it.
        thread::Builder::new()
            .name("swoop-resolver".into())
            .spawn(move || resolver_thread(resolver_work, resolved_tx))
            .ok();

        let outcome = connect_and_serve(
            &bundle,
            Wiring {
                clock,
                started,
                output,
                source,
                codecs,
                codec_caps,
                encoder_budget,
                worker_rx,
                capture_tx: capture_tx.clone(),
                shared,
                input_tx: input_tx.clone(),
                service_rx,
                resolver_tx,
                resolved_rx,
                stun_rx,
                turn_rx,
                room,
            },
        );

        let _ = capture_tx.send(ToCapture::Stop);
        let _ = input_tx.send(ToInput::Stop);
        stop.store(true, Ordering::Relaxed);
        let _ = capture_handle.join();
        if let Some(handle) = input_handle {
            let _ = handle.join();
        }
        outcome
    }

    /// The bundle's `overrides`, checked against what this build can honour.
    /// A source or an encoder it cannot is refused, never ignored: quietly
    /// streaming the real desktop, or on whatever rung the chain picks, is how
    /// a ci run that proved nothing looks like one that passed. A refused name
    /// is not logged — it is a bundle field like any other.
    #[cfg(feature = "testhooks")]
    fn refuse_unknown_overrides(overrides: Option<&crate::bundle::Overrides>) -> Option<Exit> {
        let overrides = overrides?;
        #[cfg(windows)]
        let pattern = Some(testpattern::SOURCE);
        // the pattern renders into a d3d11 texture
        #[cfg(not(windows))]
        let pattern: Option<&str> = None;
        if overrides.source.is_some() && overrides.source.as_deref() != pattern {
            ::log::error!("swoop: the override source is not one this build has");
            failure::note("capture", "the test override names a source this build does not have");
            return Some(Exit::NoCaptureSource);
        }
        if let Some(encoder) = overrides.encoder.as_deref() {
            if override_backend(encoder).is_none() {
                ::log::error!("swoop: the override encoder is not a rung of this build's chain");
                failure::note("encoder", "the test override names an encoder this build does not have");
                return Some(Exit::NoEncoder);
            }
        }
        None
    }

    /// The rung an override names. `soft` is the chain's last rung, the
    /// software floor, whatever this system calls it — the protocol's golden
    /// bundle names it that way.
    #[cfg(feature = "testhooks")]
    fn override_backend(name: &str) -> Option<&'static str> {
        if name == "soft" {
            return select::CHAIN.last().copied();
        }
        select::CHAIN.iter().find(|backend| **backend == name).copied()
    }

    /// The probed backends, narrowed to the one an override names, probing
    /// down the chain to it when the session's own probe stopped above it. A
    /// rung this machine does not have leaves nothing, which is exit 13.
    #[cfg(feature = "testhooks")]
    fn overridden_caps(
        mut caps: Vec<BackendCaps>,
        overrides: Option<&crate::bundle::Overrides>,
    ) -> Vec<BackendCaps> {
        match overrides
            .and_then(|o| o.encoder.as_deref())
            .and_then(override_backend)
        {
            Some(backend) => {
                ::log::info!("swoop: encoding only on {backend} (test override)");
                while !caps.iter().any(|c| c.backend == backend) && select::probe_further(&mut caps) {}
                caps.into_iter().filter(|c| c.backend == backend).collect()
            }
            None => caps,
        }
    }

    /// §6's `status.testOverride`, as one short string. The names are fixed
    /// vocabulary, not bundle secrets, so they may be reported.
    #[cfg(feature = "testhooks")]
    fn describe_override(bundle: &Bundle) -> Option<String> {
        let overrides = bundle.overrides.as_ref()?;
        let mut parts = Vec::new();
        if let Some(source) = overrides.source.as_deref() {
            parts.push(format!("source={source}"));
        }
        if let Some(encoder) = overrides.encoder.as_deref() {
            parts.push(format!("encoder={encoder}"));
        }
        (!parts.is_empty()).then(|| parts.join(" "))
    }

    /// A release build does not parse `overrides` at all — it exits 10 on a
    /// bundle carrying one — so there is never anything to name.
    #[cfg(not(feature = "testhooks"))]
    fn describe_override(_bundle: &Bundle) -> Option<String> {
        None
    }

    /// The streamer's refusal vocabulary, narrowed to the audit route's.
    ///
    /// `DenialReason` is the finer of the two and stays that way — it is the
    /// `reason` code on the event. This is the one place the two are joined,
    /// so a reason added over there cannot quietly become a 400 here.
    fn host_event_kind(reason: DenialReason) -> HostEventKind {
        match reason {
            DenialReason::TooManyViewers
            | DenialReason::JoinTooSoon
            | DenialReason::JoinRateExceeded => HostEventKind::JoinRefused,
            DenialReason::OfferFingerprintMissing => HostEventKind::FpMismatch,
            DenialReason::UnknownViewer | DenialReason::ViewerMismatch => {
                HostEventKind::JwtRejected
            }
            DenialReason::Token(TokenError::FpMissing | TokenError::FpMismatch) => {
                HostEventKind::FpMismatch
            }
            // §10: the connect token *is* the first lease, so an expired one is
            // a lease that lapsed and not a token that was forged.
            DenialReason::Token(TokenError::Expired) => HostEventKind::LeaseExpired,
            DenialReason::Token(_) => HostEventKind::JwtRejected,
        }
    }

    /// The governor's state word, in the spelling §6's `status` uses. The two
    /// vocabularies are joined here and nowhere else, so a state added over
    /// there cannot quietly go unreported.
    fn governor_phase(state: GovernorState) -> GovernorPhase {
        match state {
            GovernorState::Ceiling => GovernorPhase::Ceiling,
            GovernorState::Holding => GovernorPhase::Holding,
            GovernorState::Climbing => GovernorPhase::Climbing,
            GovernorState::Pinned => GovernorPhase::Pinned,
        }
    }

    /// The `bye` every viewer gets when the service ends the session. The
    /// service's own stop is a host going away to come back, so the page
    /// starts again. Every other kill is somebody's decision and final:
    /// `session_change` above all, which is another tab or device taking the
    /// machine, and told to come back the two would trade it forever.
    fn kill_left_reason(reason: Option<KillReason>) -> LeftReason {
        match reason {
            Some(KillReason::ServiceStop) => LeftReason::Restart,
            None => LeftReason::Kill,
        }
    }

    /// Everything the session loop was handed rather than built.
    struct Wiring {
        clock: HostClock,
        started: Instant,
        output: OutputInfo,
        source: (u32, u32),
        codecs: Vec<Codec>,
        codec_caps: Vec<CodecCaps>,
        encoder_budget: u32,
        worker_rx: Receiver<FromWorker>,
        capture_tx: Sender<ToCapture>,
        shared: Arc<CaptureShared>,
        input_tx: Sender<ToInput>,
        service_rx: Receiver<FromService>,
        resolver_tx: Sender<ToResolver>,
        resolved_rx: Receiver<FromResolver>,
        stun_rx: Receiver<SocketAddr>,
        turn_rx: Receiver<TurnServer>,
        /// The first dial, started before capture; `None` when its thread
        /// could not start, and the dial is then made here.
        room: Option<Receiver<Result<RoomSocket, DialFailure>>>,
    }

    fn connect_and_serve(bundle: &Bundle, w: Wiring) -> (Exit, ExitReason) {
        let dialed = match w.room {
            Some(dialing) => first_dial_answer(&dialing),
            None => dial_room(&bundle.signal_url, &bundle.site, &bundle.machine, bundle.host_token.expose()),
        };
        let socket = match dialed {
            Ok(socket) => socket,
            Err(DialFailure::Lost) => {
                ::log::error!("swoop: the dial thread ended without an answer");
                failure::note("signaling", format_args!("the dial thread ended without an answer (it panicked)"));
                return (Exit::SignalingUnreachable, ExitReason::Error);
            }
            Err(DialFailure::BadUrl(e)) => {
                // The bundle parsed; its `signalUrl` is simply not this room's.
                // There is nothing to dial, which is what 14 means.
                ::log::error!("swoop: cannot dial the room: {e}");
                failure::note("signaling", format_args!("cannot dial the room: {e}"));
                return (Exit::SignalingUnreachable, ExitReason::Error);
            }
            Err(DialFailure::Refused(signal)) => {
                // The distinction is the point: only the three auth words
                // buy a re-mint, and the streamer holds no credential to
                // re-mint with — so it names the reason and exits, and the
                // agent respawns it with a fresh bundle.
                ::log::error!("swoop: the room refused this bundle ({signal})");
                failure::note("signaling", format_args!("the room refused this bundle ({signal})"));
                return (RetryPolicy::default().exit(), ExitReason::Error);
            }
            Err(DialFailure::Exhausted { attempts, last }) => {
                failure::note("signaling", format_args!("{attempts} dial attempts failed, the last with {last}"));
                return (RetryPolicy::default().exit(), ExitReason::Error);
            }
        };

        let client = match SignalClient::from_bundle(bundle) {
            Ok(client) => client,
            Err(e) => {
                ::log::error!("swoop: bundle refused by the signaling client: {}", e.reason());
                failure::note("error", format_args!("bundle refused: {}", e.reason()));
                return (Exit::BundleInvalid, ExitReason::Error);
            }
        };

        let mut live = Live {
            sid: bundle.sid.clone(),
            indicator: bundle.indicator,
            streamer_epoch: bundle.streamer_epoch,
            session_cap: Duration::from_secs(bundle.enablement.session_cap_seconds),
            client,
            socket,
            signal_url: bundle.signal_url.clone(),
            site: bundle.site.clone(),
            machine: bundle.machine.clone(),
            out: io::stdout(),
            viewers: Vec::new(),
            roster: Roster::new(bundle.ctl),
            input: SharedInput::new(),
            plan: TierPlan::default(),
            keyframes: TierKeyframes::new(),
            settle: None,
            uplink: UplinkBudget::new(HOST_UPLINK_ESTIMATE_BPS),
            encoder_budget: w.encoder_budget,
            tiers: Vec::new(),
            tiers_sent: Vec::new(),
            clock: w.clock,
            started: w.started,
            source: w.source,
            codecs: w.codecs,
            codec_caps: w.codec_caps,
            leases: LeaseLedger::from_bundle(bundle),
            capture_tx: w.capture_tx,
            shared: w.shared,
            input_tx: w.input_tx,
            worker_rx: w.worker_rx,
            service_rx: w.service_rx,
            resolver_tx: w.resolver_tx,
            resolved_rx: w.resolved_rx,
            stun_rx: w.stun_rx,
            stun_server: None,
            turn_rx: w.turn_rx,
            turn_server: None,
            ifwatch: match InterfaceWatcher::start() {
                Ok(watcher) => Some(watcher),
                Err(rc) => {
                    ::log::warn!("swoop: no interface-change notifications (os error {rc})");
                    None
                }
            },
            bind_addr: local_bind_addr(),
            signal_down_since: None,
            token_asked_at: None,
            redialing: None,
            idle_since: Some(w.started),
            capture: CaptureGate::open(),
            denials: Denials::default(),
            last_report: w.started,
            last_path: w.started,
            last_status: w.started,
            status_logged: w.started,
            cuts_logged: 0,
            window: Window::new(w.started),
            encoder: None,
            display: 0,
            captured: w.output,
            sas: SasSlot::default(),
            sas_viewer: None,
            control_viewer: None,
            mutes: MuteVotes::default(),
            test_override: describe_override(bundle),
            features: Vec::new(),
            outbox: Outbox::new(w.started),
            outbox_refused_logged: 0,
            copy: None,
            copies: 0,
        };

        // The browser offers as soon as it is in the room, and the relay drops
        // an offer sent into a room with no host. `host-ready` is the nudge
        // that makes it re-send the one it has (`web/lib/swoop/peer.ts`).
        let ready = live.client.host_ready(None);
        live.send(&ready);

        let handle = SessionHandle {
            sid: bundle.sid.clone(),
            indicator: bundle.indicator,
            ctl: bundle.ctl,
            source: live.source,
        };
        ::log::info!(
            "swoop: up to {} viewer(s), one encoder per codec class",
            live.encoder_budget.max(1)
        );
        // They live on `Live` because the loop hands them the channel traffic
        // and drains what they produce; a feature that fails to start stays
        // registered, so its name still appears and its `stop` still runs.
        let mut features = super::features::registry();
        for feature in features.iter_mut() {
            if let Err(e) = feature.start(&handle) {
                ::log::warn!("swoop: feature {} did not start: {e}", feature.name());
            }
        }
        live.features = features;
        let outcome = live.serve();
        for feature in live.features.iter_mut().rev() {
            feature.stop();
        }
        outcome
    }

    // -------------------------------------------------------------- live ---

    /// What the session thread owns.
    struct Live {
        sid: String,
        indicator: Indicator,
        /// §7's unix microseconds, echoed to the browser in `hello-host`. Not
        /// the same number as [`HostClock::base_us`], which is an offset from it.
        streamer_epoch: i64,
        session_cap: Duration,
        client: SignalClient,
        socket: RoomSocket,
        /// For a re-dial with a fresh token (`Control::Token`): the room does
        /// not move, only the credential does.
        signal_url: String,
        /// When the signaling socket was found closed under a live viewer,
        /// and when the service was last asked for the token to redial with.
        /// The media path does not need the room — offers, candidates and
        /// leases ride the peer's own channels once it is up — so a live
        /// session outlives its socket and only a viewerless one exits.
        signal_down_since: Option<Instant>,
        token_asked_at: Option<Instant>,
        /// A re-dial in flight on its own thread, and where its socket lands.
        redialing: Option<Receiver<Result<RoomSocket, String>>>,
        site: String,
        machine: String,
        out: io::Stdout,
        /// Every viewer's peer and its own rate control, in join order.
        viewers: Vec<Viewer>,
        /// Who is here and what each one may do. The only road to `ctl`.
        roster: Roster,
        /// Per-viewer held keys, last-input-wins, and §5's refusal reporting.
        input: SharedInput,
        /// The current assignment of viewers to encoders (D14). Recomputed by
        /// [`Live::retier`] on every change to the roster or the ladders.
        plan: TierPlan,
        /// One [`IdrPolicy`](super::IdrPolicy) per tier: a join and every PLI
        /// inside the cooldown cost that tier one IRAP between them.
        keyframes: TierKeyframes,
        /// The settle keyframe's clock: the tier and the moment of the last
        /// frame over its share of the rate ([`moved`]), answered by one
        /// keyframe a second later ([`settles`]).
        settle: Option<(Codec, Instant)>,
        /// One estimate of this machine's uplink, split across the viewers.
        uplink: UplinkBudget,
        /// `probe`'s measured concurrent encode sessions: the admission cap and
        /// the ceiling on the tier count.
        encoder_budget: u32,
        /// The current plan's encoders, and where `hello-host` reads a viewer's
        /// encoded size from.
        tiers: Vec<TierEncode>,
        /// What capture was actually told, which is not always the same thing:
        /// the message is a `try_send` and a busy capture thread refuses it. A
        /// report that moves nothing sends nothing; a refused one is offered
        /// again on the next.
        tiers_sent: Vec<TierEncode>,
        clock: HostClock,
        started: Instant,
        /// The captured texture's size.
        source: (u32, u32),
        codecs: Vec<Codec>,
        codec_caps: Vec<CodecCaps>,
        /// §10's lease per viewer: when it lapses, in the bundle's own time
        /// base. `viewers/lease.rs` does the bookkeeping; `sweep_leases` is
        /// what this session owes a lease that did.
        leases: LeaseLedger,
        capture_tx: Sender<ToCapture>,
        shared: Arc<CaptureShared>,
        input_tx: Sender<ToInput>,
        worker_rx: Receiver<FromWorker>,
        service_rx: Receiver<FromService>,
        resolver_tx: Sender<ToResolver>,
        resolved_rx: Receiver<FromResolver>,
        /// The bundle's STUN server, once the stun thread has resolved it; read
        /// through [`resolved`].
        stun_rx: Receiver<SocketAddr>,
        stun_server: Option<SocketAddr>,
        /// The bundle's TURN server and credentials, once the turn thread has
        /// resolved it; read through [`resolved`].
        turn_rx: Receiver<TurnServer>,
        turn_server: Option<TurnServer>,
        /// The interface watcher (`NotifyIpInterfaceChange` on Windows, a
        /// `getifaddrs` walk elsewhere), as a flag this loop reads. A machine
        /// that would not start it carries on without the trigger rather than
        /// failing the session.
        ifwatch: Option<InterfaceWatcher>,
        bind_addr: SocketAddr,
        idle_since: Option<Instant>,
        capture: CaptureGate,
        denials: Denials,
        last_report: Instant,
        last_path: Instant,
        last_status: Instant,
        /// When the rate story was last logged, and the cuts it reported.
        status_logged: Instant,
        cuts_logged: u64,
        /// What the next rate line reports besides the rate.
        window: Window,
        /// The backend the capture thread's encoders are open on, as the
        /// selection chain named it. `None` until the first encoder opens —
        /// a session with no viewer has no encoder and nothing to report.
        encoder: Option<&'static str>,
        /// Which output is being captured, in the numbering `hello-host`
        /// advertises. Zero until a feature picks another one.
        display: u32,
        /// The output capture was last pointed at, as it stood then: what a
        /// rebuilt duplication's [`FromWorker::Output`] is checked against.
        captured: OutputInfo,
        /// The feature whose [`FeatureRequest::Sas`] is outstanding, by name,
        /// and the viewer it was asked for. `sas_result` goes to that feature
        /// and to nothing else, and §5's `sas-result` to that viewer alone.
        sas: SasSlot,
        /// The controller whose `sas` passed the gate last. Recorded at the
        /// gate, not taken from `control_viewer`: the feature raises its
        /// request a turn later, after anyone's swoop-control traffic.
        sas_viewer: Option<String>,
        /// Whose `swoop-control` payload the features were last offered.
        /// [`Feature::on_message`] carries the `ctl` verdict but not the id, so
        /// this is how a [`FeatureRequest`] raised from inside one — a
        /// `sas_request`, a clipboard audit row — names the viewer behind it.
        control_viewer: Option<String>,
        /// Every viewer's own `mute`. The features are told the session's,
        /// never one viewer's.
        mutes: MuteVotes,
        /// The bundle's test-only `overrides`, named on every `status`. Always
        /// `None` on a release build, which refuses a bundle carrying one.
        test_override: Option<String>,
        features: Vec<Box<dyn Feature>>,
        /// What the features produced this turn, bounded and paced so a
        /// clipboard transfer cannot evict the picture's records.
        outbox: Outbox,
        /// The outbox's refusal count as last logged, so the line is written
        /// when the count moves and not on every status tick for the rest of
        /// the session (B4A logged "refused 9 records" every two seconds for
        /// hours after nine refusals in its first minute).
        outbox_refused_logged: u64,
        /// The copy crossing the room now, and how many copies there have been.
        copy: Option<RoomCopy>,
        copies: u32,
    }

    /// One viewer's peer and everything that belongs to that one track.
    ///
    /// `ctl` is deliberately **not** here: it is the roster's, from a token this
    /// host verified, and a second copy is a second thing to get wrong.
    struct Viewer {
        id: String,
        /// The codec its answer negotiated, which is also the tier it is served
        /// from. Fixed at `bind`: the host answers and never offers, so a
        /// viewer's payload type cannot be renegotiated afterwards.
        codec: Codec,
        announced: bool,
        peer: Option<RtcPeer>,
        /// The large clip crossing the room now.
        clip: Option<RoomClip>,
        /// Whether it takes a large copy that way: it said so, and none has
        /// failed to reach it.
        clip_room: bool,
        lease: FirstLease,
        /// Per viewer, because N viewers on one machine are N independent
        /// controllers. `UplinkBudget` is what stops them each probing the whole
        /// of one bottleneck.
        governor: Governor,
        /// §7.5's ICE decisions, per peer: a promotion attempt belongs to one
        /// ICE agent and a new peer gets a new one.
        ice: IcePolicy,
        /// The selected pair is relayed, on either end; `None` until ICE has
        /// selected one. Status says `relay` while any viewer is, and the
        /// governor caps that viewer's rate.
        relayed: Option<bool>,
        /// Per track. One shared sequencer would mark another viewer's delta as
        /// a recovery point the moment this one's pacer refused a frame.
        sequencer: FrameSequencer,
        /// The last encoded size this viewer was sent, so a change sets
        /// `RESOLUTION_CHANGED` exactly once on its wire.
        last_size: Option<(u16, u16)>,
        /// `peer.stats().frames_written` at the last `status`.
        frames_at_status: u64,
        /// `peer.stats().datagrams_received` at the last `status`.
        received_at_status: u64,
        /// The highest sequence number the viewer's receiver reports named at
        /// the last `status`: its advance, not its value, says whether media
        /// still lands, since the sequence starts at a random number.
        reported_seq_at_status: Option<u64>,
        feedback: FeedbackWatch,
    }

    impl Viewer {
        /// `auto_bps` is what `auto` means for the source being captured.
        fn new(id: String, auto_bps: u32) -> Self {
            Self {
                id,
                // The baseline every browser decodes, until its answer names
                // one: a viewer counted before that can never invent a tier.
                codec: Codec::H264,
                announced: false,
                peer: None,
                clip: None,
                clip_room: false,
                lease: FirstLease::default(),
                governor: Governor::new(GovernorConfig::new(auto_bps)),
                ice: IcePolicy::new(),
                relayed: None,
                sequencer: FrameSequencer::new(),
                last_size: None,
                frames_at_status: 0,
                received_at_status: 0,
                reported_seq_at_status: None,
                feedback: FeedbackWatch::new(Instant::now()),
            }
        }

        fn connected(&self) -> bool {
            self.peer
                .as_ref()
                .is_some_and(|peer| peer.state() == PeerState::Connected)
        }

        /// Whether anything of the machine goes to this viewer.
        fn served(&self) -> bool {
            self.lease.served() && self.connected()
        }
    }

    /// What the rate line adds per window, so the log can tell a late host loop
    /// from a viewer whose decoder stopped: TEC-B4A's picture froze for three
    /// minutes on 2026-10-07 with the host sending throughout, and nothing in
    /// the log said which side had stalled. Counted from the last line logged.
    #[derive(Debug)]
    struct Window {
        since: Instant,
        /// Keyframes the session asked an encoder for, after the coalescing.
        keyframes_forced: u64,
        /// PLI and FIR, from every viewer.
        keyframes_requested: u64,
        /// `idr` on `swoop-control`: a page that saw a gap, apart from the
        /// browser's own PLI and FIR.
        keyframes_asked_by_page: u64,
        /// Deltas a viewer's send pacer refused.
        pacer_refusals: u64,
        /// The longest turn of the session loop, and the longest stdout write
        /// inside one: the write is synchronous, so a service that stops
        /// draining the pipe stalls every peer behind it.
        longest_turn: Duration,
        longest_emit: Duration,
    }

    impl Window {
        fn new(now: Instant) -> Self {
            Self {
                since: now,
                keyframes_forced: 0,
                keyframes_requested: 0,
                keyframes_asked_by_page: 0,
                pacer_refusals: 0,
                longest_turn: Duration::ZERO,
                longest_emit: Duration::ZERO,
            }
        }
    }

    impl Live {
        fn viewer(&self, id: &str) -> Option<&Viewer> {
            self.viewers.iter().find(|v| v.id == id)
        }

        fn viewer_mut(&mut self, id: &str) -> Option<&mut Viewer> {
            self.viewers.iter_mut().find(|v| v.id == id)
        }

        fn emit(&mut self, event: &Event) {
            let started = Instant::now();
            if let Err(e) = ipc::emit(&mut self.out, event) {
                // A half-written line desynchronises the service's reader, and
                // a broken pipe means the service is already gone.
                ::log::error!("swoop: stdout event failed: {e}");
            }
            self.window.longest_emit = self.window.longest_emit.max(started.elapsed());
        }

        fn send(&mut self, message: &Message) {
            match serde_json::to_string(message) {
                Ok(text) => {
                    if let Err(e) = self.socket.send_text(&text) {
                        ::log::warn!("swoop: {} not sent: {e}", message.type_name());
                    }
                }
                Err(e) => ::log::error!("swoop: could not encode {}: {e}", message.type_name()),
            }
        }

        fn serve(&mut self) -> (Exit, ExitReason) {
            loop {
                let turn = Instant::now();
                if let Some(end) = self.pump_service() {
                    return end;
                }
                self.pump_redial();
                if let Some(end) = self.pump_socket() {
                    return end;
                }
                if let Some(end) = self.pump_workers() {
                    return end;
                }
                if let Some(end) = self.pump_peers() {
                    return end;
                }
                self.pump_candidates();
                self.pump_ice();
                self.pump_features();
                self.pump_copy();
                self.tick();
                if let Some(end) = self.deadlines() {
                    return end;
                }
                self.window.longest_turn = self.window.longest_turn.max(turn.elapsed());
            }
        }

        /// How often the service is asked again while the room stays
        /// unreachable: the service's own retry cadence, so one ask per
        /// attempt it would make anyway.
        const TOKEN_ASK_INTERVAL: Duration = Duration::from_secs(20);

        /// A fresh host token from the service: dial the room again with it and
        /// swap the socket. The old one closes on drop, and the room announces
        /// nothing for a host that goes, so every viewer keeps its peer and its
        /// picture; the room replays their joins, which the client already
        /// holds. A failed dial keeps the old socket — it works until its token
        /// expires, and the service retries the mint before then.
        ///
        /// The dial is a blocking tls and websocket handshake, so it runs on its
        /// own thread: on this one it stalled every peer and the capture queue
        /// behind it, about a second each time (352 re-dials and 63 frames
        /// refused at once on TEC-B4A, 2026-10-13). A newer token replaces a
        /// dial still in flight, whose socket is then dropped unused.
        fn redial(&mut self, host_token: &Secret) {
            if let Err(e) =
                Handshake::with_token(&self.signal_url, &self.site, &self.machine, host_token.expose())
            {
                ::log::warn!("swoop: token refresh refused, room unchanged ({e})");
                return;
            }
            match dial_in_background(
                self.signal_url.clone(),
                self.site.clone(),
                self.machine.clone(),
                host_token.clone(),
            ) {
                Ok(dialing) => self.redialing = Some(dialing),
                Err(e) => ::log::warn!("swoop: could not start the re-dial ({e}); keeping the old socket"),
            }
        }

        /// The re-dial's answer, once it has one.
        fn pump_redial(&mut self) {
            let Some(dialing) = &self.redialing else {
                return;
            };
            let dialed = match dialing.try_recv() {
                Ok(dialed) => dialed,
                Err(TryRecvError::Empty) => return,
                Err(TryRecvError::Disconnected) => Err("the dial thread ended".to_owned()),
            };
            self.redialing = None;
            match dialed {
                Ok(socket) => {
                    self.socket = socket;
                    match self.signal_down_since.take() {
                        Some(since) => ::log::info!(
                            "swoop: signaling recovered after {:.0} s without the room",
                            since.elapsed().as_secs_f64()
                        ),
                        None => ::log::info!("swoop: room re-dialed with a fresh host token"),
                    }
                    self.token_asked_at = None;
                    if let Some(copy) = self.copy.as_mut() {
                        copy.resume();
                    }
                }
                Err(e) => {
                    ::log::warn!("swoop: re-dial with the fresh token failed ({e}); keeping the old socket");
                }
            }
        }

        /// stdin. EOF is the service going away, which §6 makes a clean exit.
        fn pump_service(&mut self) -> Option<(Exit, ExitReason)> {
            loop {
                match self.service_rx.try_recv() {
                    Ok(FromService::Control(Control::Kill { sid, reason })) => {
                        if sid.as_deref().is_some_and(|s| s != self.sid) {
                            ::log::info!("swoop: a kill for another session ignored");
                            continue;
                        }
                        let left = kill_left_reason(reason);
                        return Some(self.teardown(Exit::Ok, ExitReason::Kill, left));
                    }
                    Ok(FromService::Control(Control::SasResult { ok })) => {
                        self.on_sas_result(ok);
                    }
                    Ok(FromService::Control(Control::Token { host_token })) => {
                        self.redial(&host_token);
                    }
                    Ok(FromService::Eof) | Err(TryRecvError::Disconnected) => {
                        ::log::info!("swoop: stdin closed, the service is gone");
                        // a service that is gone is stopping, whether or not it
                        // got to say so.
                        let left = kill_left_reason(Some(KillReason::ServiceStop));
                        return Some(self.teardown(Exit::Ok, ExitReason::Kill, left));
                    }
                    Err(TryRecvError::Empty) => return None,
                }
            }
        }

        fn pump_socket(&mut self) -> Option<(Exit, ExitReason)> {
            // Bounded so a talkative room cannot starve capture of a turn.
            for _ in 0..32 {
                let Some(incoming) = self.socket.poll() else {
                    break;
                };
                let effects = match self.client.drive(&mut self.socket, &incoming) {
                    Ok(effects) => effects,
                    Err(e) => {
                        ::log::error!("swoop: signaling failed: {e}");
                        failure::note("signaling", "the signaling client failed");
                        return Some(self.teardown(
                            Exit::SignalingUnreachable,
                            ExitReason::SignalLost,
                            LeftReason::Timeout,
                        ));
                    }
                };
                if let Some(end) = self.apply(effects) {
                    return Some(end);
                }
            }
            if !self.socket.is_open() {
                return self.on_signal_down();
            }
            None
        }

        /// The socket is closed. With no viewer live there is nothing to
        /// keep alive and the exit is the one it always was; with one, the
        /// session stays and the service is asked for the token a redial
        /// needs (owner ruling: a session stays up indefinitely). The lease
        /// ledger still ends a viewer whose renewals stop, so a room that
        /// never comes back still costs no more than one session's linger.
        fn on_signal_down(&mut self) -> Option<(Exit, ExitReason)> {
            let live = self.viewers.iter().filter(|v| v.peer.is_some()).count();
            if live == 0 {
                ::log::error!("swoop: the signaling socket closed");
                failure::note("signaling", "the signaling socket closed");
                return Some(self.teardown(
                    Exit::SignalingUnreachable,
                    ExitReason::SignalLost,
                    LeftReason::Timeout,
                ));
            }
            let now = Instant::now();
            if self.signal_down_since.is_none() {
                ::log::error!(
                    "swoop: the signaling socket closed with {live} viewer(s) live; keeping the session and asking for a fresh token"
                );
                self.signal_down_since = Some(now);
            }
            let ask = match self.token_asked_at {
                None => true,
                Some(at) => now.duration_since(at) >= Self::TOKEN_ASK_INTERVAL,
            };
            if ask {
                self.token_asked_at = Some(now);
                let event = Event::TokenNeeded { sid: self.sid.clone() };
                self.emit(&event);
            }
            None
        }

        fn apply(&mut self, effects: Vec<Effect>) -> Option<(Exit, ExitReason)> {
            for effect in effects {
                match effect {
                    Effect::Admitted { viewer, ctl } => self.on_admitted(viewer, ctl),
                    Effect::Offer { viewer, sdp, .. } => self.on_offer(&viewer, &sdp),
                    Effect::Candidate {
                        viewer, candidate, ..
                    } => self.admit_candidate(viewer, candidate),
                    Effect::Clip { viewer, seq, chunk, data } => {
                        self.on_room_clip(&viewer, seq, chunk, &data)
                    }
                    Effect::ViewerGone { viewer, reason } => self.on_viewer_gone(&viewer, reason),
                    Effect::Denied(denial) => self.on_denial(denial),
                    Effect::RoomError { code, reaction } => {
                        ::log::warn!("swoop: room error {code} ({reaction:?})");
                    }
                    Effect::Refused(refusal) => {
                        ::log::warn!("swoop: refused a forwarded frame: {refusal}");
                    }
                    Effect::Send(message) => self.send(&message),
                    Effect::Exit(exit, reason) => {
                        match exit {
                            Exit::VersionMismatch => {
                                failure::note("signaling", "the room speaks another swoop protocol version")
                            }
                            Exit::Internal => {
                                failure::note("error", "the room did not admit this socket as the session's host")
                            }
                            _ => {}
                        }
                        return Some(self.teardown(exit, reason, LeftReason::Kill))
                    }
                }
            }
            None
        }

        fn is_viewer(&self, viewer: &str) -> bool {
            self.viewers.iter().any(|v| v.id == viewer)
        }

        fn on_admitted(&mut self, viewer: String, ctl: bool) {
            let present = self.viewer_ids();
            match super::on_join(&viewer, &present, self.encoder_budget) {
                // A re-offer after an ice restart is admitted again by the room
                // and is not a second viewer.
                Joining::Known => return,
                Joining::Refuse(refusal) => {
                    ::log::warn!("swoop: viewer {viewer} refused, {refusal}");
                    self.host_event(
                        refusal.kind(),
                        Some(viewer.clone()),
                        Some(refusal.reason().to_owned()),
                    );
                    let effects = self.client.end_viewer(&viewer, LeftReason::Bye);
                    let _ = self.apply(effects);
                    return;
                }
                Joining::Admit => {}
            }
            ::log::info!("swoop: viewer {viewer} admitted (room ctl {ctl})");
            if self.idle_since.take().is_some() {
                for feature in &mut self.features {
                    feature.on_first_viewer();
                }
            }
            if self.capture.set(true) {
                let _ = self.capture_tx.try_send(ToCapture::Resume);
            }
            // Watch-only: the room's `ctl` reaches no field here, and there is
            // no setter for one — only `Roster::verify` over a verified token.
            self.roster.join(&viewer);
            self.viewers.push(Viewer::new(viewer.clone(), auto_bitrate_bps(self.source)));
            self.settle_mute();
            let ready = self.client.host_ready(Some(&viewer));
            self.send(&ready);
            self.publish_roster();
        }

        /// §5's `roster`, whole on every change rather than as a delta — a
        /// viewer that joined late has no earlier state to apply one to.
        /// `swoop-control` is ordered and reliable, so a departure can never be
        /// the frame that goes missing and leaves a ghost in everyone's list.
        fn publish_roster(&mut self) {
            let presence = self.roster.presence(self.clock.now_us() as i64);
            self.broadcast(None, Channel::SwoopControl, &presence);
        }

        /// One host → viewer record to every served viewer, optionally
        /// skipping one — §5's `vpos` is never sent back to the controller it
        /// came from, which has its own cursor.
        ///
        /// Served only: a record queued against a peer that is still
        /// negotiating sits in that peer's out-queue behind nothing, one for a
        /// viewer whose first lease has not verified goes to a browser the host
        /// has not checked, and the state it carries is re-sent whole when that
        /// viewer's first lease verifies.
        fn broadcast<T: serde::Serialize>(
            &mut self,
            skip: Option<&str>,
            channel: Channel,
            message: &T,
        ) {
            for at in 0..self.viewers.len() {
                if !self.viewers[at].served() || skip == Some(self.viewers[at].id.as_str()) {
                    continue;
                }
                self.write_json_to(at, channel, message);
            }
        }

        fn on_offer(&mut self, viewer: &str, sdp: &str) {
            let Some(at) = self.viewers.iter().position(|v| v.id == viewer) else {
                return;
            };
            if self.viewers[at].peer.is_none() && !self.bind_peer(at, sdp) {
                return;
            }

            // Every later offer is an ICE restart; str0m keeps its candidates.
            let answer = match self.viewers[at]
                .peer
                .as_mut()
                .expect("bound above")
                .accept_offer(sdp)
            {
                Ok(answer) => answer,
                Err(e) => {
                    ::log::error!("swoop: could not answer the offer: {e}");
                    return;
                }
            };
            match self.client.answer(viewer, &answer) {
                Ok(message) => self.send(&message),
                Err(e) => ::log::error!("swoop: could not mac the answer: {e}"),
            }

            let announce = {
                let v = &mut self.viewers[at];
                (!v.announced).then(|| {
                    v.announced = true;
                    (v.id.clone(), v.codec)
                })
            };
            if let Some((id, codec)) = announce {
                // The room's claim, which is what the service is told; nothing
                // is *granted* on it until the host verifies the token itself.
                let ctl = self.client.room_control_claim(&id);
                let event = Event::ViewerJoined {
                    sid: self.sid.clone(),
                    viewer: id,
                    ctl,
                    codec: codec_wire_name(codec).to_owned(),
                };
                self.emit(&event);
            }
        }

        /// This viewer's first offer: pick its codec and bind its peer. Its tier
        /// waits for its first lease (`start_serving`). `false` means
        /// the viewer was refused and is already on its way out.
        fn bind_peer(&mut self, at: usize, sdp: &str) -> bool {
            let viewer = self.viewers[at].id.clone();
            let Some(codec) = pick_codec(sdp, &self.codecs) else {
                ::log::error!("swoop: the offer carries no codec this host can encode");
                let effects = self.client.end_viewer(&viewer, LeftReason::Bye);
                let _ = self.apply(effects);
                return false;
            };
            // The widest this codec allows, before any ladder rung narrows it:
            // a refusal here is a canvas with no legal encode size at all. Two
            // 4K panels side by side is 7680 wide, over H.264's 4096, and
            // without the downscale a Mosaic box cannot stream at all.
            let Some(limits) = limits_for(&self.codec_caps, codec) else {
                ::log::error!("swoop: no limits for {codec:?}");
                return false;
            };
            if scale::plan(self.source, limits) == Plan::Refuse {
                ::log::error!(
                    "swoop: {}x{} has no legal encode size",
                    self.source.0,
                    self.source.1
                );
                let effects = self.client.end_viewer(&viewer, LeftReason::Bye);
                let _ = self.apply(effects);
                return false;
            }
            // the address to bind is the one that routes to the VIEWER, read off
            // the offer's own candidates: with a vpn up, the internet route the
            // session-wide address came from goes through the tunnel, and a
            // host candidate on the tunnel is unreachable from the lan (the
            // on-and-off connects of 2026-09-23). an offer with no candidate
            // yet keeps the session-wide address.
            let bind_addr = bind_addr_toward_offer(sdp).unwrap_or(self.bind_addr);
            ::log::info!("swoop: viewer {viewer} peer binds {bind_addr}");
            let stun_server = resolved(&mut self.stun_server, &self.stun_rx);
            let turn_server = resolved(&mut self.turn_server, &self.turn_rx);
            let peer = match RtcPeer::bind(PeerConfig {
                bind_addr,
                codec,
                fps: TARGET_FPS,
                bitrate_bps: self.viewers[at].governor.target_bps(),
                qpc_hz: self.clock.hz,
                enable_bwe: reports_arrivals(sdp),
                stun_server,
                turn_server,
            }) {
                Ok(peer) => peer,
                Err(e) => {
                    ::log::error!("swoop: could not bind the peer: {e}");
                    return false;
                }
            };
            self.viewers[at].peer = Some(peer);
            self.viewers[at].codec = codec;
            let fingerprint = self.viewers[at]
                .peer
                .as_mut()
                .expect("just bound")
                .dtls_fingerprint();
            if let Err(e) = self.client.set_host_fingerprint(&viewer, &fingerprint) {
                ::log::error!("swoop: local dtls fingerprint unusable: {e}");
                return false;
            }
            self.roster.set_codec(&viewer, codec);
            ::log::info!(
                "swoop: {}x{} captured, viewer {viewer} on the {} tier",
                self.source.0,
                self.source.1,
                codec_wire_name(codec)
            );
            true
        }

        fn on_viewer_gone(&mut self, viewer: &str, reason: LeftReason) {
            let Some(at) = self.viewers.iter().position(|v| v.id == viewer) else {
                return;
            };
            // This viewer's held keys and nobody else's: releasing the one that
            // dropped mid-chord must not lift the shift another controller is
            // still holding. `SendInput` resets no keyboard state, so a
            // departure that skips this leaves those keys down forever.
            self.release_input(viewer);
            let mut gone = self.viewers.remove(at);
            // The peer, the governor, the ICE policy and the frame sequencer all
            // belong to that one track and go with it — a promotion attempt held
            // across would leave the next session on relay for good.
            if let Some(peer) = gone.peer.as_mut() {
                peer.disconnect();
            }
            self.roster.leave(viewer);
            self.denials.forget(viewer);
            if let Some(copy) = self.copy.as_mut() {
                copy.leave(viewer);
            }
            self.settle_mute();
            // A feature's next request must not be attributed to the viewer that
            // just left.
            if self.control_viewer.as_deref() == Some(viewer) {
                self.control_viewer = None;
            }
            // A viewer that left by any other road than a lapse: a stale entry
            // would be swept as an expiry long after it went.
            self.leases.forget(viewer);
            if self.viewers.is_empty() {
                // At the last departure, not at the exit: the linger keeps the
                // process alive for minutes yet and the indicator is already
                // down. Never a blocking send — a capture thread inside a
                // re-duplication can take ten seconds to read its channel, and
                // the peers cannot wait that long for their next turn.
                if self.capture.set(false) {
                    let _ = self.capture_tx.try_send(ToCapture::Pause);
                }
                // The pause closed the encoders with the duplication, so §6's
                // quiet line stays the nine-field one it promises.
                self.encoder = None;
                self.idle_since = Some(Instant::now());
            }
            self.retier();
            self.publish_roster();
            let event = Event::ViewerLeft {
                sid: self.sid.clone(),
                viewer: viewer.to_owned(),
                reason,
            };
            self.emit(&event);
        }

        /// Everything one viewer is holding, released and injected. The single
        /// road out for a leave, a kick, a lapsed lease and a revoked `ctl`.
        fn release_input(&mut self, viewer: &str) {
            let events = self.input.release(viewer);
            self.inject_release(events);
        }

        /// Point the injector at `output` as it stands now. When the pointer
        /// space `moved`, everything held is released first: the ups belong
        /// on the coordinate space the keys went down on.
        fn point_input_at(&mut self, output: OutputInfo, moved: bool) {
            if moved {
                let held = self.input.release_all();
                self.inject_release(held);
            }
            let space = PointerSpace::from_output(&output);
            let _ = self.input_tx.try_send(ToInput::Space(space));
            self.captured = output;
        }

        /// A release is the one thing on the input channel that may not be
        /// dropped: `SendInput` resets no keyboard state, so an up that does not
        /// fit is a key held down on the machine forever. The channel is 256
        /// deep and drained every 20 ms by a thread that cannot block the way
        /// capture can, so this waits where `on_input` refuses.
        fn inject_release(&mut self, events: Vec<InputEvent>) {
            if events.is_empty() {
                return;
            }
            let _ = self.input_tx.send(ToInput::Inject(events));
        }

        fn pump_workers(&mut self) -> Option<(Exit, ExitReason)> {
            loop {
                match self.worker_rx.try_recv() {
                    Ok(FromWorker::Frame(frame)) => self.on_frame(*frame),
                    // The machine's own pointer, which is one thing however
                    // many people are watching (§5).
                    Ok(FromWorker::Cursor(message)) => {
                        self.broadcast(None, Channel::SwoopCursor, &message)
                    }
                    Ok(FromWorker::SourceSize { width, height }) => {
                        ::log::info!(
                            "swoop: the captured source is {width}x{height}, was {}x{}",
                            self.source.0,
                            self.source.1
                        );
                        self.source = (width, height);
                        // Capture dropped its encoders with the old texture, so
                        // this is a resend and not a diff — a new source that
                        // happens to plan to the same encode size would
                        // otherwise leave that pass with no encoder at all.
                        self.tiers_sent.clear();
                        self.retier();
                    }
                    // One from the output capture has since been pointed away
                    // from is stale: the retarget set the space already.
                    Ok(FromWorker::Output(output)) => {
                        if output.device_name == self.captured.device_name {
                            // Sent for an unmoved output too: it is what has the
                            // injector re-read the virtual desktop's bounds.
                            let moved = output.desktop_rect != self.captured.desktop_rect;
                            self.point_input_at(output, moved);
                        }
                    }
                    Ok(FromWorker::Backend(backend)) => self.encoder = Some(backend),
                    // A viewer on a codec no rung left encodes is sent a `bye`,
                    // which the page answers with a new offer to this same
                    // session; capture dropped its tiers, so the rest are
                    // re-planned and sent whole.
                    Ok(FromWorker::Rungs(codec_caps)) => {
                        self.codecs = codec_caps.iter().map(|c| c.codec).collect();
                        self.codec_caps = codec_caps;
                        let negotiated = self
                            .viewers
                            .iter()
                            .map(|v| (v.id.as_str(), v.peer.is_some().then_some(v.codec)));
                        for viewer in super::stranded(negotiated, &self.codecs) {
                            ::log::warn!("swoop: nothing encodes viewer {viewer}'s codec any more, it offers again");
                            let effects = self.client.end_viewer(&viewer, LeftReason::Bye);
                            let _ = self.apply(effects);
                        }
                        self.tiers_sent.clear();
                        self.retier();
                    }
                    // Trigger 4 of `release_all`. The injector follows on the
                    // input thread because a desktop association belongs to the
                    // thread that made it; the held sets are here, so the ups are
                    // too.
                    Ok(FromWorker::DesktopSwitched) => {
                        let events = self.input.release_all();
                        self.inject_release(events);
                    }
                    Ok(FromWorker::Failed(exit)) => {
                        ::log::error!("swoop: capture stopped: exit {}", exit.code());
                        return Some(self.teardown(exit, ExitReason::Error, LeftReason::Timeout));
                    }
                    // The kill's own ending: a decision, not a failure, and the
                    // page stops rather than starting the next session.
                    Ok(FromWorker::StoppedAtHost) => {
                        return Some(self.teardown(Exit::Ok, ExitReason::Kill, LeftReason::Kill));
                    }
                    // Not a decision: `Restart` has the page start its next
                    // session, which the service spawns under the app that
                    // comes back. With no app it is refused and the page says so.
                    Ok(FromWorker::ParentGone) => {
                        ::log::warn!("swoop: the app that started this streamer is gone, ending the session");
                        return Some(self.teardown(Exit::Ok, ExitReason::Kill, LeftReason::Restart));
                    }
                    Ok(FromWorker::Opened { .. }) => {}
                    Err(TryRecvError::Empty) => return None,
                    Err(TryRecvError::Disconnected) => {
                        ::log::error!("swoop: the capture thread is gone");
                        failure::note("capture", "the capture thread is gone");
                        return Some(self.teardown(
                            Exit::NoCaptureSource,
                            ExitReason::Error,
                            LeftReason::Timeout,
                        ));
                    }
                }
            }
        }

        /// Re-plan the tiers and tell capture, if anything actually moved.
        ///
        /// The one place the assignment, the keyframe policies and the
        /// capture-side encoders change together — a roster change, a ladder
        /// move, a `quality` message and a mode change all land here. Cheap
        /// enough to call on any of them: it is arithmetic over at most
        /// `encoder_budget` viewers and it sends nothing when nothing moved.
        ///
        /// [`tiers::TierPlan::downgraded`] is always empty by construction:
        /// admission caps the viewer count at the encoder budget and there are
        /// two codec classes, so `min(classes, budget)` is always `classes` and
        /// no class is ever collapsed. That is D14's promise — nobody is
        /// downgraded because another viewer's browser cannot decode HEVC — and
        /// it holds without this file choosing anything.
        fn retier(&mut self) {
            // Only viewers whose first lease verified: one still to offer has
            // negotiated nothing, and planning it would open an encoder for the
            // baseline codec it may not end up on; one still to lease is sent
            // no frame, and must not size or pace a tier somebody else watches.
            let served = || self.viewers.iter().filter(|v| v.lease.served());
            let planned: Vec<TierViewer> = served()
                .map(|v| TierViewer {
                    viewer_id: v.id.clone(),
                    ctl: self.roster.control_granted(&v.id),
                    codec_class: v.codec,
                    ceiling: v.governor.ceiling(),
                })
                .collect();
            let rates: Vec<ViewerRate> = served()
                .map(|v| ViewerRate {
                    viewer_id: v.id.clone(),
                    target_bps: v.governor.target_bps(),
                    rung: v.governor.rung(),
                })
                .collect();
            self.plan = tiers::plan(&planned, self.encoder_budget);
            // A tier that no longer exists must not carry its cooldown, or the
            // next viewer of that class waits out somebody else's window.
            self.keyframes.retain(&self.plan);
            self.tiers = tier_encodes(&self.plan, &rates, &self.codec_caps, self.source);
            // Each member's pacer bursts in its tier's frames, not 60 fps ones.
            for tier in &self.plan.tiers {
                let Some(fps) = self.tiers.iter().find(|t| t.codec == tier.codec).map(|t| t.fps)
                else {
                    continue;
                };
                for id in &tier.viewers {
                    if let Some(peer) =
                        self.viewers.iter_mut().find(|v| v.id == *id).and_then(|v| v.peer.as_mut())
                    {
                        peer.set_frame_rate(fps);
                    }
                }
            }
            if self.tiers == self.tiers_sent {
                return;
            }
            // Never a blocking send — a capture thread inside a ten-second
            // re-duplication cannot be waited on by the thread that turns every
            // peer. `tiers_sent` is therefore what capture was *told*, kept apart
            // from what was planned: a refused message leaves it stale and the
            // next report (500 ms) offers the difference again.
            if self
                .capture_tx
                .try_send(ToCapture::Tiers(self.tiers.clone()))
                .is_err()
            {
                ::log::debug!("swoop: capture is busy, the tier set will be offered again");
                return;
            }
            self.tiers_sent = self.tiers.clone();
        }

        /// What one tier's encoder emits, for §5's `hello-host`. The source size
        /// until the first plan lands, which is the largest it can ever be.
        fn tier_size(&self, codec: Codec) -> (u32, u32) {
            self.tiers
                .iter()
                .find(|tier| tier.codec == codec)
                .map_or(self.source, |tier| (tier.width, tier.height))
        }

        /// One encoded frame, fanned out to every viewer on the tier that
        /// produced it.
        ///
        /// The codec **is** the tier key (`tiers::TierKeyframes` is keyed the
        /// same way), so a frame names its own audience. Everything downstream
        /// of the send is per viewer — the rtp timestamp, the frame sequencer
        /// and the resolution-change flag all belong to one track.
        fn on_frame(&mut self, frame: EncodedFrame) {
            /// What the peer did with the frame. Kept out of the peer's borrow
            /// so the governor, the sequencer and the clock can be reached
            /// afterwards.
            enum Outcome {
                Skipped,
                /// Withheld until an IRAP: the peer has none yet, or a hole
                /// since its last, and this frame is a delta or did not go.
                NeedsIrap,
                /// Written, with the rtp timestamp that is the browser's join key.
                Sent(u32),
            }

            let Some(tier) = self.plan.tiers.iter().find(|tier| tier.codec == frame.codec) else {
                // The tier lost its last viewer between the encode and here.
                return;
            };
            let members: Vec<usize> = tier
                .viewers
                .iter()
                .filter_map(|id| self.viewers.iter().position(|v| v.id == *id))
                .collect();

            let size = (frame.width as u16, frame.height as u16);
            // §4: send is "immediately before the frame was handed to the
            // transport", and the governor joins its feedback on this stamp.
            let send_us = self.clock.now_us();
            let stamps = FrameStamps {
                capture_us: self.clock.us(frame.captured_qpc),
                encode_us: self.clock.us(frame.encoded_qpc),
                send_us,
            };
            let frame_id = frame.frame_id as u32;
            let now = Instant::now();
            if !frame.is_irap {
                let (rate, fps) = self
                    .tiers
                    .iter()
                    .find(|t| t.codec == frame.codec)
                    .map_or((0, TARGET_FPS), |t| (t.bitrate_bps, t.fps));
                if rate > 0 && moved(frame.data.len(), rate, fps) {
                    self.settle = Some((frame.codec, now));
                }
            }

            let mut answered = false;
            let mut needs_irap = false;
            let shared = members.len() > 1;
            for at in members {
                let v = &mut self.viewers[at];
                let changed = v.last_size.is_some_and(|last| last != size);
                let choked = shared && v.peer.as_mut().is_some_and(RtcPeer::is_choked);
                let outcome = match v.peer.as_mut() {
                    None => Outcome::Skipped,
                    Some(peer) if peer.state() != PeerState::Connected => Outcome::Skipped,
                    // ICE lost its pair: a frame now only fills the uplink on its
                    // way nowhere, and the reconnect asks for the keyframe. The
                    // frames it never got are a hole like any other, so the
                    // peer holds deltas until that keyframe lands.
                    Some(peer) if v.ice.down_for(now).is_some() => {
                        peer.hold_for_irap();
                        Outcome::Skipped
                    }
                    // Encoded because somebody else on the tier had room. This
                    // one starts again on a keyframe once it has some.
                    Some(peer) if choked => {
                        peer.hold_for_irap();
                        Outcome::Skipped
                    }
                    Some(peer) if peer.wants_irap() && !frame.is_irap => {
                        // Never the first thing a decoder sees: a delta whose
                        // references it never had is a black stream, not a lost
                        // frame. One IRAP answers every viewer waiting on one,
                        // and one with no room for it waits until it has some.
                        if peer.has_room() {
                            Outcome::NeedsIrap
                        } else {
                            Outcome::Skipped
                        }
                    }
                    Some(peer) => {
                        let before = peer.stats().frames_written;
                        match peer.send(&frame) {
                            // A hole the peer now holds every delta behind.
                            Err(e) => {
                                ::log::warn!("swoop: frame {} not sent: {e}", frame.frame_id);
                                Outcome::NeedsIrap
                            }
                            // The pacer refused it, or the track is not writable
                            // yet. No record either: the browser would otherwise
                            // join a frame that never arrived to a stale stamp.
                            Ok(()) if peer.stats().frames_written == before => Outcome::Skipped,
                            Ok(()) => Outcome::Sent(peer.last_rtp_timestamp_90k().unwrap_or(0)),
                        }
                    }
                };
                let rtp = match outcome {
                    Outcome::Skipped => continue,
                    Outcome::NeedsIrap => {
                        // The viewer will count it missing; it is the host's.
                        v.governor.on_frame_withheld();
                        needs_irap = true;
                        continue;
                    }
                    Outcome::Sent(rtp) => rtp,
                };

                v.last_size = Some(size);
                answered |= frame.is_irap;
                v.governor.on_frame_sent(frame_id, send_us);

                let mut header =
                    FrameHeader::meta_record(frame_codec(frame.codec), frame_id, rtp, size, stamps);
                if frame.is_irap {
                    header.flags |= flags::IRAP;
                }
                if changed {
                    header.flags |= flags::RESOLUTION_CHANGED;
                }
                // Never IRAP on a frame-id gap: §4 has the receiver drop to the
                // next recovery point, and a delta stamped IRAP is a chunk whose
                // references the decoder never had.
                v.sequencer.prepare(&mut header);
                let record = header.encode();
                if let Some(peer) = v.peer.as_mut() {
                    peer.write_channel(Channel::SwoopMeta, true, record.to_vec());
                }
            }

            if answered {
                // The keyframe a burst of requests was asking for is on this
                // tier's wire; the next request is a new event.
                self.keyframes.answered(frame.codec);
            }
            // Coalesced: three viewers all waiting for their first recovery
            // point cost the tier one IRAP between them, not three.
            if needs_irap {
                self.request_idr(frame.codec);
            }
        }

        /// Every peer's turn. Only the last one sleeps out the loop's [`TICK`]: a
        /// wait in each would make the turn N × 2 ms and put it in front of every
        /// encoded frame.
        fn pump_peers(&mut self) -> Option<(Exit, ExitReason)> {
            let live = self.viewers.iter().filter(|v| v.peer.is_some()).count();
            if live == 0 {
                // Nothing to drive, so the loop's own tick has to pace it.
                thread::sleep(TICK);
                return None;
            }
            let mut left = live;
            let mut collected: Vec<(String, PeerEvent)> = Vec::new();
            let mut failed: Vec<String> = Vec::new();
            for v in self.viewers.iter_mut() {
                let Some(peer) = v.peer.as_mut() else {
                    continue;
                };
                left -= 1;
                let wait = if left == 0 { TICK } else { Duration::ZERO };
                let mut events = Vec::new();
                if let Err(e) = peer.poll(Instant::now(), wait, &mut events) {
                    // `:#` for the chain: the outer context alone read as
                    // "poll_output" in #328 and said nothing about why
                    ::log::error!("swoop: viewer {} peer poll failed: {e:#}", v.id);
                    failed.push(v.id.clone());
                    continue;
                }
                collected.extend(events.into_iter().map(|event| (v.id.clone(), event)));
            }
            // Ended before the events are dispatched, so nothing is delivered to
            // a viewer that is already on its way out.
            for viewer in failed {
                let effects = self.client.end_viewer(&viewer, LeftReason::Timeout);
                let _ = self.apply(effects);
            }
            for (viewer, event) in collected {
                self.on_peer_event(&viewer, event);
            }
            self.mark_full_tiers();
            None
        }

        /// Tell the capture thread which tiers nobody has room for.
        fn mark_full_tiers(&mut self) {
            for codec in [Codec::H265, Codec::H264] {
                let mut watched = false;
                let mut room = false;
                for v in self.viewers.iter_mut().filter(|v| v.codec == codec && v.served()) {
                    watched = true;
                    room |= v.peer.as_mut().is_some_and(RtcPeer::has_room);
                }
                self.shared.full[codec as usize].store(watched && !room, Ordering::Relaxed);
            }
        }

        /// One candidate the viewer trickled.
        ///
        /// An address is admitted here, at once. A `.local` name goes to the
        /// resolver thread: `admit_remote` looks it up through the machine's
        /// resolver, which **blocks** for as long as that resolver takes (on
        /// Windows a second, found or not), and this is the thread that turns
        /// the peer every 2 ms. Only names queue there, so a viewer's
        /// server-reflexive and relay candidates never wait out a lookup. A
        /// full queue means the resolver is still inside one; the name is
        /// refused rather than queued behind it, which costs one pair and
        /// never a turn.
        fn admit_candidate(&mut self, viewer: String, candidate: String) {
            if !self.is_viewer(&viewer) {
                return;
            }
            if !needs_lookup(&candidate) {
                let admitted = admitted(candidate.clone(), admit_remote(&candidate, &NoLookup));
                return self.add_admitted(&viewer, admitted);
            }
            if self
                .resolver_tx
                .try_send(ToResolver { viewer, candidate })
                .is_err()
            {
                ::log::warn!(
                    "swoop: the candidate resolver is busy, a remote candidate was dropped"
                );
            }
        }

        /// What the resolver answered, handed to the ICE agent.
        ///
        /// A candidate for a viewer that has since gone is dropped: it would be
        /// added to whatever peer is here now, which is a different session.
        fn pump_candidates(&mut self) {
            loop {
                let Ok(answer) = self.resolved_rx.try_recv() else {
                    return;
                };
                if self.is_viewer(&answer.viewer) {
                    self.add_admitted(&answer.viewer, answer.admitted);
                }
            }
        }

        /// One admitted candidate to the viewer's ICE agent. The reason and
        /// never the attribute when it is refused: a candidate's address has
        /// no business in a log line.
        fn add_admitted(&mut self, viewer: &str, admitted: Result<String, DropReason>) {
            let candidate = match admitted {
                Ok(candidate) => candidate,
                Err(reason) => {
                    ::log::debug!("swoop: remote candidate refused ({reason:?})");
                    return;
                }
            };
            if let Some(peer) = self.viewer_mut(viewer).and_then(|v| v.peer.as_mut()) {
                if let Err(e) = peer.add_remote_candidate(&candidate) {
                    ::log::warn!("swoop: bad remote candidate: {e}");
                }
            }
        }

        /// Every ICE policy's turn: the interface watcher's flag, then the
        /// timers. One policy per viewer, because one policy per *ICE agent* is
        /// what it is — but the machine's interfaces changed once, so the flag
        /// is read once and offered to all of them.
        ///
        /// The flag is taken every turn whether or not there is a peer — it
        /// means "something changed since it was last read", and one left
        /// standing between viewers would be read as a change under the next
        /// one.
        fn pump_ice(&mut self) {
            let changed = self.ifwatch.as_ref().is_some_and(|w| w.take_changed());
            let now = Instant::now();
            let mut actions: Vec<(String, IceAction)> = Vec::new();
            for v in self.viewers.iter_mut() {
                if v.peer.is_none() {
                    continue;
                }
                if changed {
                    if let Some(action) = v.ice.observe(now, IceEvent::InterfaceChanged) {
                        actions.push((v.id.clone(), action));
                    }
                }
                if let Some(action) = v.ice.poll(now) {
                    actions.push((v.id.clone(), action));
                }
            }
            for (viewer, action) in actions {
                self.on_ice_action(&viewer, action);
            }
        }

        /// What the policy asks for.
        ///
        /// The host answers and never offers (plan.md D8), so it is the ICE
        /// *controlled* agent: it cannot renegotiate by itself. `host-ready` is
        /// the ask the protocol gives it, and str0m's own ICE restart happens in
        /// `accept_offer` when the browser's re-offer arrives carrying fresh
        /// credentials — which is the "every later offer is an ICE restart" path
        /// in `on_offer`.
        fn on_ice_action(&mut self, viewer: &str, action: IceAction) {
            match action {
                IceAction::RestartIce(reason) => {
                    ::log::info!("swoop: asking viewer {viewer} for an ice restart ({reason:?})");
                    let ready = self.client.host_ready(Some(viewer));
                    self.send(&ready);
                }
                IceAction::GiveUp => {
                    ::log::info!(
                        "swoop: viewer {viewer} without a working ice pair for {} s, dropping it",
                        DISCONNECTED_LIMIT.as_secs()
                    );
                    let effects = self.client.end_viewer(viewer, LeftReason::Timeout);
                    let _ = self.apply(effects);
                }
            }
        }

        /// One ICE edge from a viewer's peer, for its policy, and a log line for
        /// the two an operator reads: the path going down and coming back.
        fn on_ice_event(&mut self, viewer: &str, event: IceEvent) {
            let now = Instant::now();
            let Some(v) = self.viewer_mut(viewer) else {
                return;
            };
            let codec = v.codec;
            let down_for = v.ice.down_for(now);
            let action = v.ice.observe(now, event);
            let pair_known = v.peer.as_ref().is_some_and(|peer| peer.pair_kinds().is_some());
            if let Some(relayed) = path_to_report(event, pair_known) {
                // the first path is said too, direct or not: a log that names
                // only relayed ones reads as a fleet that mostly relays
                if v.relayed != Some(relayed) {
                    ::log::info!(
                        "swoop: viewer {viewer} media path is {}",
                        if relayed { "relay" } else { "direct" }
                    );
                }
                v.relayed = Some(relayed);
                v.governor.set_path_profile(PathProfile::from_relayed(relayed));
            }
            match (event, down_for) {
                (IceEvent::Disconnected, None) => ::log::info!(
                    "swoop: viewer {viewer} ice disconnected, holding it up to {} s",
                    DISCONNECTED_LIMIT.as_secs()
                ),
                (IceEvent::Connected { .. } | IceEvent::PairChanged { .. }, Some(down)) => {
                    ::log::info!(
                        "swoop: viewer {viewer} ice reconnected after {:.0} s",
                        down.as_secs_f64()
                    );
                    // no frame went out while it was down, so its decoder has
                    // nothing to continue from.
                    self.request_idr(codec);
                }
                _ => {}
            }
            if let Some(action) = action {
                self.on_ice_action(viewer, action);
            }
        }

        /// Every feature's turn to produce, then the one write.
        ///
        /// Only while at least one viewer is served: a feature's outbound is
        /// for the viewers, and there is nothing to hold it in before one
        /// arrives. Whatever a feature must keep across that gap, it keeps
        /// itself. What it produces is host → viewer, so it goes to all of them.
        fn pump_features(&mut self) {
            if !self.viewers.iter().any(Viewer::served) {
                return;
            }
            let now = Instant::now();
            self.outbox.refill(now);
            // records wait for transport room, requests do not: a request is not
            // bytes on the wire, and every feature is still polled for them.
            self.outbox.limit_to(feature_room(
                self.viewers
                    .iter()
                    .filter(|v| v.served())
                    .filter_map(|v| {
                        let peer = v.peer.as_ref()?;
                        Some((peer.queued_bytes(), v.ice.down_for(now).is_none()))
                    }),
            ));
            // Drained per feature rather than once at the end: a request has to
            // carry who made it, and `sas_result` routed to the wrong feature
            // is a handshake that never completes.
            let mut asked: Vec<(&'static str, FeatureRequest)> = Vec::new();
            for feature in self.features.iter_mut() {
                feature.poll(now, &mut self.outbox);
                let name = feature.name();
                asked.extend(
                    self.outbox
                        .take_requests()
                        .into_iter()
                        .map(|request| (name, request)),
                );
            }
            // Host → viewer, so it goes to every served one. A feature that
            // wanted to answer a single viewer would need an id on the trait,
            // which §5's shared `swoop-control` does not give it.
            for record in self.outbox.take() {
                for at in 0..self.viewers.len() {
                    if !self.viewers[at].served() {
                        continue;
                    }
                    if let Some(peer) = self.viewers[at].peer.as_mut() {
                        peer.write_channel(record.channel, false, record.payload.clone());
                    }
                }
            }
            for (name, request) in asked {
                self.on_request(name, request, now);
            }
        }

        /// One [`FeatureRequest`], acted on by the only thread that holds the
        /// worker channels. Every hand-off is a `try_send`: a capture thread
        /// inside a ten-second re-duplication must never hold the loop up.
        fn on_request(&mut self, feature: &'static str, request: FeatureRequest, now: Instant) {
            match request {
                FeatureRequest::Sas => {
                    // §6's `sas_request` names a viewer, and there is no
                    // ctrl+alt+del without a controller still here to have
                    // asked for it.
                    let asker = self.sas_viewer.take().filter(|viewer| {
                        self.is_viewer(viewer) && self.roster.control_granted(viewer)
                    });
                    let Some(viewer) = asker.filter(|viewer| self.sas.ask(feature, viewer, now))
                    else {
                        // answered, so the feature is not left waiting on a
                        // request that was never sent
                        self.route_sas_result(feature, false);
                        return;
                    };
                    let event = Event::SasRequest {
                        sid: self.sid.clone(),
                        viewer,
                    };
                    self.emit(&event);
                }
                FeatureRequest::SelectOutput { index, output } => {
                    if self.capture_tx.try_send(ToCapture::Output(output.clone())).is_err() {
                        // Eight deep and drained every pass: a full channel is
                        // a wedged capture thread, not a busy one.
                        ::log::warn!(
                            "swoop: capture is not taking commands, display {index} not selected"
                        );
                        return;
                    }
                    self.point_input_at(output, true);
                    self.display = index;
                    // The retarget ends the capture pass, and a new pass has no
                    // encoders until it is asked for them again. `retier` sends
                    // the same set, so it is forced rather than diffed.
                    self.tiers_sent.clear();
                    self.retier();
                }
                FeatureRequest::Audit { kind, reason } => {
                    let viewer = self.control_viewer.clone();
                    self.host_event(kind, viewer, reason);
                }
                FeatureRequest::Copy(copy) => self.send_copy(copy, now),
            }
        }

        /// What was just copied at the machine, to everyone whose path is up. A
        /// large one goes through the room when they all take it that way. It
        /// takes the place of one still crossing.
        fn send_copy(&mut self, copy: Payload, now: Instant) {
            self.copies += 1;
            self.end_copy();
            let here = |v: &&Viewer| v.served() && v.ice.down_for(now).is_none();
            let to: Vec<String> = self.viewers.iter().filter(here).map(|v| v.id.clone()).collect();
            let key = room::fresh_key().filter(|_| {
                copy.bytes.len() as u64 > CLIPBOARD_AUDIT_BYTES
                    && self.socket.is_open()
                    && !to.is_empty()
                    && self.viewers.iter().filter(here).all(|v| v.clip_room)
            });
            let Some(key) = key else {
                self.send_copy_here(self.copies, &copy);
                return;
            };
            let (copy, announce) = RoomCopy::new(self.copies, copy, &key, &to, now);
            for viewer in &to {
                self.write_json(viewer, Channel::SwoopControl, &announce);
            }
            self.copy = Some(copy);
        }

        fn send_copy_here(&mut self, seq: u32, copy: &Payload) {
            for feature in self.features.iter_mut() {
                feature.send_copy(seq, copy);
            }
        }

        /// The copy crossing the room: its next chunk, one a turn, and once nobody
        /// waits on it, the other way for whoever did not get it.
        fn pump_copy(&mut self) {
            let Some(copy) = self.copy.as_mut() else {
                return;
            };
            let now = Instant::now();
            if !copy.over(now) {
                if self.socket.is_open() {
                    if let Some(chunk) = copy.chunk(now) {
                        self.send(&chunk);
                    }
                }
                return;
            }
            if let Some(copy) = self.end_copy().filter(|copy| !copy.missed.is_empty()) {
                self.send_copy_here(copy.seq, &copy.copy);
            }
        }

        /// Nothing more of the copy crossing the room. Whoever missed it gets the
        /// next ones the other way.
        fn end_copy(&mut self) -> Option<RoomCopy> {
            let copy = self.copy.take()?;
            for viewer in &copy.missed {
                if let Some(v) = self.viewer_mut(viewer) {
                    v.clip_room = false;
                }
            }
            Some(copy)
        }

        /// The service's answer to a `sas_request`, routed to the feature that
        /// asked and to nothing else.
        fn on_sas_result(&mut self, ok: bool) {
            let Some((name, viewer)) = self.sas.answer() else {
                ::log::warn!("swoop: unexpected sas_result ok={ok}");
                return;
            };
            if self.is_viewer(&viewer) {
                self.write_json(&viewer, Channel::SwoopControl, &ControlMessage::SasResult { ok });
            }
            self.route_sas_result(name, ok);
        }

        fn route_sas_result(&mut self, name: &'static str, ok: bool) {
            match self.features.iter_mut().find(|f| f.name() == name) {
                Some(feature) => feature.on_sas_result(ok),
                None => ::log::warn!("swoop: feature {name} is gone, sas_result dropped"),
            }
        }

        /// Offer one inbound payload to every feature.
        ///
        /// Every feature sees every payload on a channel it may read, because
        /// §5 shares `swoop-control` between the control messages and the
        /// clipboard — the session cannot tell whose a payload is without
        /// parsing it, and that parse belongs to the feature.
        fn offer_to_features(&mut self, viewer: &str, channel: Channel, data: &[u8]) {
            // The host's own verdict from the token it verified, never the
            // room's claim — the roster is the one place it lives.
            let ctl = self.roster.control_granted(viewer);
            if channel == Channel::SwoopControl {
                self.control_viewer = Some(viewer.to_owned());
            }
            self.offer(channel, ctl, data);
        }

        fn offer(&mut self, channel: Channel, ctl: bool, data: &[u8]) {
            for feature in self.features.iter_mut() {
                if let Err(e) = feature.on_message(channel, ctl, data) {
                    ::log::warn!(
                        "swoop: feature {} could not handle a {channel:?} message: {e}",
                        feature.name()
                    );
                }
            }
        }

        /// The session's `mute`, as the one `audio` reads. Nobody's message,
        /// so no viewer is named and nothing gated rides on it.
        fn tell_features_mute(&mut self, on: bool) {
            match serde_json::to_vec(&ControlMessage::Mute { on }) {
                Ok(payload) => self.offer(Channel::SwoopControl, false, &payload),
                Err(e) => ::log::error!("swoop: could not encode mute: {e}"),
            }
        }

        fn viewer_ids(&self) -> Vec<String> {
            self.viewers.iter().map(|v| v.id.clone()).collect()
        }

        /// After a join or a departure: a viewer that left takes its `mute`
        /// with it, and a newcomer's page starts muted.
        fn settle_mute(&mut self) {
            let present = self.viewer_ids();
            if let Some(quiet) = self.mutes.settle(&present) {
                self.tell_features_mute(quiet);
            }
        }

        fn on_peer_event(&mut self, viewer: &str, event: PeerEvent) {
            let Some(codec) = self.viewer(viewer).map(|v| v.codec) else {
                // It left between the poll and the dispatch.
                return;
            };
            match event {
                PeerEvent::Connected => {
                    ::log::info!("swoop: viewer {viewer} peer connected");
                    self.bind_dtls_session(viewer);
                    if let Some(v) = self.viewer_mut(viewer) {
                        v.lease.connected(Instant::now());
                    }
                }
                PeerEvent::Closed => {
                    // No `bye` came, so the room never said the viewer left —
                    // its end closed the association. That is a timeout, and
                    // the release matters.
                    ::log::info!("swoop: viewer {viewer} peer closed");
                    let effects = self.client.end_viewer(viewer, LeftReason::Timeout);
                    let _ = self.apply(effects);
                }
                // A machine watched from itself is a picture of the picture,
                // and its input lands on the page that sends it.
                PeerEvent::SameMachine => {
                    ::log::info!("swoop: viewer {viewer} is on this machine; ending its session");
                    let effects = self.client.end_viewer(viewer, LeftReason::SameMachine);
                    let _ = self.apply(effects);
                }
                PeerEvent::LocalCandidate(candidate) => {
                    // One bundled m-line, so mid 0 is the only one there is.
                    let message = Message::Candidate {
                        candidate,
                        sdp_mid: "0".to_owned(),
                        sdp_m_line_index: 0,
                        to: Some(viewer.to_owned()),
                        from: None,
                        from_role: None,
                        server_time_ms: None,
                    };
                    self.send(&message);
                }
                PeerEvent::Ice(event) => self.on_ice_event(viewer, event),
                PeerEvent::KeyframeRequest => {
                    self.window.keyframes_requested += 1;
                    self.request_idr(codec);
                }
                PeerEvent::ChannelOpen(channel) => ::log::debug!("swoop: {channel:?} open"),
                // The browser owns the five and never re-opens one it did
                // not close, so from here the peer drops that channel's
                // records and the viewer's pong watchdog is what recovers.
                PeerEvent::ChannelClose(channel) => {
                    ::log::warn!("swoop: {channel:?} closed by the transport for {viewer}")
                }
                PeerEvent::ChannelData {
                    channel,
                    binary,
                    data,
                } => self.on_channel_data(viewer, channel, binary, &data),
                PeerEvent::ChannelRefused(label) => {
                    ::log::warn!("swoop: refused a channel labeled {label}")
                }
                PeerEvent::FrameDropped { frame_id, bytes } => {
                    // A delta the pacer refused is a hole in the reference
                    // chain, not one missing picture: every frame after it
                    // decodes against something the viewer never had, and
                    // nothing else in the loop notices. Same coalescing as a
                    // browser's pli, so a drop storm costs one keyframe per
                    // window rather than one per drop.
                    ::log::debug!("swoop: pacer refused frame {frame_id} ({bytes} bytes)");
                    self.window.pacer_refusals += 1;
                    self.request_idr(codec);
                }
                PeerEvent::ChannelWriteRefused {
                    channel,
                    queued_bytes,
                } => ::log::debug!("swoop: {channel:?} write refused, {queued_bytes} queued"),
                PeerEvent::ChannelQueueOverflow { channel, overflows } => {
                    // Once, and then every five hundredth: a starved queue
                    // overflows sixty times a second, and the log is what the
                    // starvation is diagnosed from.
                    if overflows == 1 || overflows % 500 == 0 {
                        ::log::warn!(
                            "swoop: {channel:?} queue overflowed for {viewer} ({overflows} records dropped so far)"
                        )
                    }
                }
                PeerEvent::DatagramDropped { dropped, reason } => ::log::warn!(
                    "swoop: dropped a datagram for {viewer} ({reason}); {dropped} dropped so far"
                ),
                PeerEvent::FirstKeyframe { bytes, rtp_90k } => ::log::info!(
                    "swoop: viewer {viewer}: first keyframe written, {bytes} bytes at rtp {rtp_90k}"
                ),
            }
        }

        /// §10: every token this viewer presents from here is checked against
        /// the fingerprint of the **established** dtls session rather than the
        /// offer's claim, which is the whole argument for carrying the token on
        /// `swoop-control` instead of putting a field on the offer.
        ///
        /// `Connected` fires before any channel opens, so the connect token —
        /// which §10 makes the first lease — is bound to it too.
        fn bind_dtls_session(&mut self, viewer: &str) {
            let Some(fingerprint) = self
                .viewer_mut(viewer)
                .and_then(|v| v.peer.as_mut())
                .and_then(RtcPeer::remote_dtls_fingerprint)
            else {
                // Nothing to bind to, so `Viewer::fingerprint` keeps preferring
                // the offer's — weaker, and never silently treated as absent.
                ::log::warn!("swoop: the peer connected with no remote certificate to bind to");
                return;
            };
            // The fingerprint itself is never logged.
            if let Err(e) = self.client.set_viewer_dtls_fingerprint(viewer, &fingerprint) {
                ::log::warn!("swoop: viewer {viewer} not bound to its dtls session: {e}");
            }
        }

        fn on_channel_data(&mut self, viewer: &str, ch: Channel, binary: bool, data: &[u8]) {
            let to_features = match ch {
                Channel::SwoopControl if !binary => self.on_control(viewer, data),
                Channel::SwoopInput if !binary => {
                    self.on_input(viewer, data);
                    true
                }
                Channel::SwoopFeedback if !binary => {
                    self.on_feedback(viewer, data);
                    true
                }
                // Host → viewer channels, and §3's channels are text.
                _ => {
                    ::log::warn!("swoop: unexpected data on {ch:?} (binary {binary})");
                    return;
                }
            };
            if to_features {
                self.offer_to_features(viewer, ch, data);
            }
        }

        /// `false` when the features must not be offered this payload as it
        /// came: a `mute`, which reaches them as the session's own, and any
        /// control message from a viewer the session no longer holds.
        fn on_control(&mut self, viewer: &str, data: &[u8]) -> bool {
            let Ok(message) = serde_json::from_slice::<ControlMessage>(data) else {
                // Not a malformation: §5 shares this channel with the
                // clipboard, so a payload the control codec refuses is the
                // expected shape of a clip frame. `offer_to_features` still
                // gets it.
                ::log::debug!("swoop: a swoop-control payload is not a control message");
                return true;
            };
            if !self.is_viewer(viewer) {
                return false;
            }
            // The roster's verdict, from the token this host verified itself.
            if message.requires_control() && !self.roster.control_granted(viewer) {
                self.deny(viewer, "gated_control");
                return true;
            }
            match message {
                // §8's viewer token has no field on `offer`, so both ends put
                // the connect token on §10's `lease` frame: the first lease IS
                // the connect token, and there is one verification path.
                ControlMessage::Lease { token } => {
                    let verdict = self.client.verify_viewer_token(viewer, &token);
                    match verdict {
                        Ok(claims) => {
                            let before = self.roster.control_granted(viewer);
                            // The one road to `ctl`: a claim set this host
                            // verified, against a roster that ands the bundle's
                            // own floor over it. There is no setter.
                            let granted = self.roster.verify(viewer, &claims);
                            if before && !granted {
                                // Control taken away mid-chord is a departure as
                                // far as the desktop is concerned.
                                self.release_input(viewer);
                            }
                            ::log::info!("swoop: viewer {viewer} verified, ctl {granted}");
                            // §10's 5-minute lease, not the token's 60-second
                            // `exp`: the browser renews at 60% of whatever it is
                            // answered with, and the token's life would make
                            // that a full membership re-check every 36 seconds.
                            let expires_at = self.leases.renew(viewer);
                            self.roster.set_lease(viewer, expires_at);
                            if self.viewer_mut(viewer).is_some_and(|v| v.lease.verified()) {
                                self.start_serving(viewer);
                            }
                            let ok = ControlMessage::LeaseOk { expires_at };
                            self.write_json(viewer, Channel::SwoopControl, &ok);
                            // `ctl` is on every roster line, so a grant or a
                            // revocation is a change everyone has to see.
                            self.publish_roster();
                            if before != granted {
                                // A controller is floored before a watcher, so
                                // the split moves with the verdict.
                                self.retier();
                            }
                        }
                        Err(denial) => {
                            self.on_denial(denial);
                            self.leases.forget(viewer);
                            let effects = self.client.end_viewer(viewer, LeftReason::LeaseExpired);
                            // Never an exit: `end_viewer` produces a bye and a
                            // departure, nothing that ends the process.
                            let _ = self.apply(effects);
                        }
                    }
                }
                // The viewer saw a gap and drops everything until an IRAP, so
                // its peer holds deltas until one is written, as for a PLI —
                // and keeps asking, so a request the cooldown turned down is
                // asked again on the next frame rather than lost.
                ControlMessage::Idr => {
                    self.window.keyframes_asked_by_page += 1;
                    if let Some(v) = self.viewer_mut(viewer) {
                        if let Some(peer) = v.peer.as_mut() {
                            peer.hold_for_irap();
                        }
                        let codec = v.codec;
                        self.request_idr(codec);
                    }
                }
                // All three axes, not just the bitrate: `preset` carries the
                // resolution cap, which is the one axis §5 gives no field of
                // its own. Per viewer — §5 allows a watcher its own quality —
                // so it moves that viewer's ladder and nobody else's.
                ControlMessage::Quality {
                    preset,
                    max_bitrate_kbps,
                    max_fps,
                } => {
                    let ceiling = Ceiling::from_quality_with_auto(
                        &preset,
                        max_bitrate_kbps,
                        max_fps,
                        auto_bitrate_bps(self.source),
                    );
                    let Some(v) = self.viewer_mut(viewer) else {
                        return true;
                    };
                    v.governor.set_ceiling(ceiling);
                    let target = v.governor.target_bps();
                    self.apply_bitrate(viewer, target);
                    // A new preset restarts the ladder at its own top, which is
                    // a rung move like any other, and its tier is sized for the
                    // narrowest of its members.
                    self.apply_ladder(viewer);
                }
                // The `securedesk` feature asks the service for it, for this
                // viewer: past the gate above, so a controller.
                ControlMessage::Sas => {
                    ::log::info!("swoop: viewer {viewer} asked for ctrl+alt+del");
                    self.sas_viewer = Some(viewer.to_owned());
                }
                ControlMessage::Display { index } => {
                    ::log::info!("swoop: display {index} requested (task 6.4)")
                }
                // This viewer's own: the machine stays audible while another
                // viewer in the session is listening.
                ControlMessage::Mute { on } => {
                    let present = self.viewer_ids();
                    if let Some(quiet) = self.mutes.vote(viewer, on, &present) {
                        self.tell_features_mute(quiet);
                    }
                    return false;
                }
                ControlMessage::ClipKey { seq, fmt, total_bytes, key } => {
                    // the room is this clip's only way in: a host that has lost
                    // it says so, and the viewer sends the clip here instead.
                    let clip = match RoomClip::open(seq, fmt, total_bytes, &key) {
                        Ok(clip) => self.socket.is_open().then_some(clip),
                        Err(refusal) => {
                            ::log::warn!("swoop: viewer {viewer}'s clip refused, {refusal}");
                            None
                        }
                    };
                    let ready = match clip {
                        Some(_) => ControlMessage::ClipGot { seq, bytes: 0 },
                        None => ControlMessage::ClipDone { seq, ok: false },
                    };
                    if let Some(v) = self.viewer_mut(viewer) {
                        v.clip = clip;
                    }
                    self.write_json(viewer, Channel::SwoopControl, &ready);
                    return false;
                }
                ControlMessage::ClipRoom => {
                    if let Some(v) = self.viewer_mut(viewer) {
                        v.clip_room = true;
                    }
                    return false;
                }
                ControlMessage::ClipGot { seq, bytes } => {
                    if let Some(copy) = self.copy.as_mut() {
                        copy.got(viewer, seq, bytes, Instant::now());
                    }
                    return false;
                }
                ControlMessage::ClipDone { seq, ok } => {
                    if let Some(copy) = self.copy.as_mut() {
                        copy.done(viewer, seq, ok);
                    }
                    return false;
                }
                // Host → viewer types, which a viewer may not send.
                ControlMessage::HelloHost { .. }
                | ControlMessage::SasResult { .. }
                | ControlMessage::LeaseOk { .. }
                | ControlMessage::Ended { .. } => {
                    ::log::warn!("swoop: viewer sent a host-only control message")
                }
            }
            true
        }

        /// One chunk of the clip this viewer announced with `clip-key`.
        fn on_room_clip(&mut self, viewer: &str, seq: u32, chunk: u32, data: &str) {
            let Some(v) = self.viewer_mut(viewer) else {
                return;
            };
            let Some(crossing) = v.clip.as_mut() else {
                return;
            };
            let clip = match crossing.accept(seq, chunk, data) {
                Ok(None) => {
                    let got = ControlMessage::ClipGot { seq, bytes: crossing.received() };
                    self.write_json(viewer, Channel::SwoopControl, &got);
                    return;
                }
                Ok(clip) => clip,
                Err(refusal) => {
                    ::log::warn!("swoop: viewer {viewer}'s clip refused, {refusal}");
                    None
                }
            };
            v.clip = None;
            // asked again here, not only at the key: control may have been
            // taken away while the clip crossed.
            let ctl = self.roster.control_granted(viewer);
            if !ctl {
                self.deny(viewer, "gated_control");
            }
            let clip = clip.filter(|_| ctl);
            if let Some(clip) = &clip {
                for feature in self.features.iter_mut() {
                    feature.on_clip(clip);
                }
                self.control_viewer = Some(viewer.to_owned());
            }
            let done = ControlMessage::ClipDone { seq, ok: clip.is_some() };
            self.write_json(viewer, Channel::SwoopControl, &done);
        }

        /// One §5 input message from one viewer.
        ///
        /// The gate, the per-viewer held set, last-input-wins and the refusal
        /// reporting are all [`SharedInput`]'s; this routes what came out of it.
        fn on_input(&mut self, viewer: &str, data: &[u8]) {
            if !self.is_viewer(viewer) {
                return;
            }
            let Ok(message) = serde_json::from_slice::<InputMessage>(data) else {
                ::log::warn!("swoop: malformed input message");
                return;
            };
            // The roster is the enforcement point, and its `ctl` comes from the
            // token this host verified — never from anything the browser says,
            // and never from the room's claim at join.
            let outcome = self
                .input
                .accept(&self.roster, viewer, &message, Instant::now());
            if !outcome.events.is_empty() {
                let _ = self.input_tx.try_send(ToInput::Inject(outcome.events));
            }
            if let Some(denial) = outcome.denial {
                ::log::warn!("swoop: viewer {viewer} sent input without ctl, dropped");
                self.host_event(
                    denial.kind,
                    Some(denial.viewer),
                    Some(denial.reason.to_owned()),
                );
            }
            // §5: where each *other* controller is pointing, so a session with
            // more than one of them can draw them. Never back to the viewer it
            // came from — that one has its own cursor.
            if let Some(cursor) = outcome.cursor {
                self.broadcast(Some(viewer), Channel::SwoopCursor, &cursor);
            }
        }

        /// §5: a viewer without `ctl` that sends something gated on
        /// `swoop-control` is dropped and the attempt is reported.
        ///
        /// Once per viewer, not once per message: [`Denials`] is the rate
        /// limit. The count of everything it suppressed rides `status`.
        ///
        /// `what` is a reason code, never prose — the route refuses anything
        /// outside `^[a-z0-9_]{1,48}$` and refuses the whole batch with it.
        fn deny(&mut self, viewer: &str, what: &'static str) {
            if self.denials.note(viewer) {
                ::log::warn!("swoop: viewer {viewer} sent {what} without ctl, dropped");
                self.host_event(
                    HostEventKind::InputNotPermitted,
                    Some(viewer.to_owned()),
                    Some(what.to_owned()),
                );
            }
        }

        /// A refusal the streamer is the only witness to. The log keeps the
        /// detail; the event is what reaches the audit trail.
        fn on_denial(&mut self, denial: Denial) {
            ::log::warn!("swoop: viewer denied: {denial}");
            let reason = denial.reason.reason().to_owned();
            self.host_event(
                host_event_kind(denial.reason),
                Some(denial.viewer),
                Some(reason),
            );
        }

        /// One row for `POST /api/agent/swoop/events`, out through the service.
        fn host_event(
            &mut self,
            kind: HostEventKind,
            viewer: Option<String>,
            reason: Option<String>,
        ) {
            let event = Event::HostEvent {
                sid: self.sid.clone(),
                kind,
                viewer,
                reason,
            };
            self.emit(&event);
        }

        fn on_feedback(&mut self, viewer: &str, data: &[u8]) {
            let Ok(message) = serde_json::from_slice::<Feedback>(data) else {
                ::log::warn!("swoop: malformed feedback message");
                return;
            };
            let now = Instant::now();
            if let Feedback::Ping { id, t_us } = message {
                if let Some(v) = self.viewer_mut(viewer) {
                    v.feedback.ping(now);
                }
                // `hostUs` must be in the same epoch as §4's `tSendUs`: the
                // browser's offset is `hostUs − viewerUs` and the governor
                // undoes it against the send stamp. The reply goes back on
                // `swoop-feedback`, which is where the viewer listens for it.
                let pong = Feedback::Pong {
                    id,
                    t_us,
                    host_us: self.clock.now_us() as i64,
                };
                self.write_json(viewer, Channel::SwoopFeedback, &pong);
                return;
            }
            // Each viewer's own path, measured by its own governor.
            if let Some(v) = self.viewer_mut(viewer) {
                if matches!(message, Feedback::Fb { .. }) {
                    if let Some(silence) = v.feedback.fb(now) {
                        ::log::info!(
                            "swoop: viewer {viewer}: picture feedback resumed after {} s",
                            silence.as_secs()
                        );
                    }
                }
                v.governor.on_feedback(now, &message);
            }
        }

        fn write_json<T: serde::Serialize>(&mut self, viewer: &str, channel: Channel, message: &T) {
            let Some(at) = self.viewers.iter().position(|v| v.id == viewer) else {
                return;
            };
            self.write_json_to(at, channel, message);
        }

        fn write_json_to<T: serde::Serialize>(&mut self, at: usize, channel: Channel, message: &T) {
            let Some(peer) = self.viewers[at].peer.as_mut() else {
                return;
            };
            match serde_json::to_vec(message) {
                Ok(bytes) => peer.write_channel(channel, false, bytes),
                Err(e) => ::log::error!("swoop: could not encode a {channel:?} message: {e}"),
            }
        }

        /// A viewer's first verified lease: everything withheld until now
        /// starts, its tier first, so `hello-host` names the size it will get.
        fn start_serving(&mut self, viewer: &str) {
            let Some(codec) = self.viewer(viewer).map(|v| v.codec) else {
                return;
            };
            // §3's audio is a second RTP track, so it cannot ride the feature
            // outbox: the track is subscribed here, once per peer, and written
            // by the peer itself. A machine with no endpoint simply never puts
            // a packet on it.
            #[cfg(feature = "audio-opus")]
            if let Some(peer) = self.viewer_mut(viewer).and_then(|v| v.peer.as_mut()) {
                peer.set_audio_source(crate::audio::subscribe());
            }
            self.retier();
            // A viewer joining a tier somebody else is already watching has no
            // recovery point, and the running encoder is emitting deltas.
            // Through the tier's own policy, so a second joiner inside the
            // cooldown is served by the first's IRAP. A tier this viewer opened
            // needs nothing: its encoder's first frame is an IRAP by
            // construction, and asking would put a keyframe on `status.idrs`
            // that nothing paid for.
            let shared = self
                .plan
                .tier_of(viewer)
                .is_some_and(|tier| tier.viewers.len() > 1);
            if shared {
                self.request_idr(codec);
            }
            self.send_hello_host(viewer);
        }

        fn send_hello_host(&mut self, viewer: &str) {
            let Some(at) = self.viewers.iter().position(|v| v.id == viewer) else {
                return;
            };
            let codec = self.viewers[at].codec;
            // This viewer's own tier, not the session's: two tiers can be two
            // sizes, and the browser sizes its canvas from this.
            let encoded = self.tier_size(codec);
            // The `displays` feature enumerates them properly; until it does,
            // the fallback advertises only the display being streamed rather
            // than putting a switcher in the browser for a switch this session
            // cannot honour. `ready` still tells the service the true count.
            let displays = self
                .features
                .iter_mut()
                .map(|feature| feature.hello_displays())
                .find(|list| !list.is_empty())
                .unwrap_or_else(|| {
                    vec![channel::DisplayInfo {
                        index: 0,
                        width: encoded.0,
                        height: encoded.1,
                        primary: true,
                    }]
                });
            let hello = ControlMessage::HelloHost {
                codec: codec_wire_name(codec).to_owned(),
                width: encoded.0,
                height: encoded.1,
                displays,
                streamer_epoch: self.streamer_epoch,
                protocol_version: crate::bundle::SWOOP_PROTOCOL_VERSION,
                clipboard_reads: self.feature_status().clipboard.unwrap_or(true),
                clip_room: true,
            };
            self.write_json_to(at, Channel::SwoopControl, &hello);
            // Who else is here, to the browser the host has just verified.
            let presence = self.roster.presence(self.clock.now_us() as i64);
            self.write_json_to(at, Channel::SwoopControl, &presence);
            // This viewer's shape cache is empty and the tracker only emits on
            // a change, so the pointer has to be asked for whole.
            let _ = self.capture_tx.try_send(ToCapture::CursorSnapshot);
        }

        /// §4: a host coalesces idr requests behind a cooldown, so a browser may
        /// ask as often as it likes. One [`IdrPolicy`] per **tier**
        /// ([`TierKeyframes`]), so three viewers of one class reporting the same
        /// loss cost one IRAP between them.
        fn request_idr(&mut self, codec: Codec) {
            // The policy books an ask as on its way, and a booked ask holds the
            // next ones off until an IRAP or its deadline; one a full queue then
            // lost would freeze a gated viewer for that long. The session is the
            // queue's only sender, so a free slot here is still free below, and
            // a gated peer asks again on its next frame.
            if self.capture_tx.is_full() {
                return;
            }
            if !self.keyframes.request(codec, Instant::now()) {
                return;
            }
            self.window.keyframes_forced += 1;
            let _ = self.capture_tx.try_send(ToCapture::Idr(codec));
        }

        /// The gate and the source have to agree, or the gate just drops the
        /// difference. The peer's pacer is this viewer's; the encoder is the
        /// tier's, so it takes the narrowest of its members and `retier` is what
        /// works that out.
        fn apply_bitrate(&mut self, viewer: &str, bps: u32) {
            if let Some(peer) = self.viewer_mut(viewer).and_then(|v| v.peer.as_mut()) {
                peer.set_bitrate_ceiling(bps);
            }
            self.retier();
        }

        /// The governor's other output, which is two different things to act
        /// on and is why `LadderChange::needs_new_encoder` exists.
        ///
        /// A resolution move is a **new encoder**: a rebuild yields a new
        /// device and the backend refuses a foreign texture (spike 3.7), so it
        /// goes through `retier`, whose `Tiers` drops the old encoder and the
        /// scaler and forces the irap that §4 requires of a resolution change.
        /// A frame-rate move is a new encoder at the new rate, by the same
        /// road. Both are the same call here, because a tier is sized and paced
        /// for the narrowest of its members either way.
        fn apply_ladder(&mut self, viewer: &str) {
            let moved = self
                .viewer_mut(viewer)
                .and_then(|v| v.governor.take_ladder())
                .is_some();
            if moved {
                self.retier();
            }
        }

        /// Every feature's word, for the status line and for `hello-host`.
        fn feature_status(&mut self) -> FeatureStatus {
            let mut contributed = FeatureStatus::default();
            for feature in self.features.iter_mut() {
                feature.status(&mut contributed);
            }
            contributed
        }

        fn tick(&mut self) {
            let now = Instant::now();
            if now.duration_since(self.last_path) >= PATH_INTERVAL {
                self.last_path = now;
                self.follow_paths();
            }
            if now.duration_since(self.last_report) >= REPORT_INTERVAL {
                self.last_report = now;
                self.report(now);
            }
            if now.duration_since(self.last_status) >= STATUS_INTERVAL {
                self.status(now);
            }
            if let Some((codec, at)) = self.settle {
                if settles(Some(at), now) {
                    self.settle = None;
                    self.request_idr(codec);
                }
            }
        }

        /// Each viewer's rate goes where its path does. [`Self::report`] is twice
        /// a second, which is a long time to send 50 Mbps into a path that now
        /// carries five.
        fn follow_paths(&mut self) {
            let mut moved = false;
            for v in self.viewers.iter_mut() {
                let Some(peer) = v.peer.as_mut() else {
                    continue;
                };
                peer.set_most_wanted(v.governor.ceiling().bitrate_bps);
                if let Some(bps) = peer.path_bps().and_then(|bps| v.governor.on_path_rate(bps)) {
                    peer.set_bitrate_ceiling(bps);
                    moved = true;
                }
            }
            if moved {
                self.retier();
            }
        }

        /// One governor evaluation per viewer, then the one split of the host
        /// uplink over all of them.
        ///
        /// The split comes **after** the evaluations, so it is applied over the
        /// ceilings those evaluations left in force; and it is one `retier` at
        /// the end rather than one per viewer, because a tier is sized for the
        /// narrowest of its members and N recomputations would send N identical
        /// messages to capture.
        fn report(&mut self, now: Instant) {
            for at in 0..self.viewers.len() {
                let Some(pacer) = self.viewers[at].peer.as_ref().map(|p| p.stats().pacer) else {
                    continue;
                };
                if let Some(bps) = self.viewers[at].governor.on_report(now, pacer) {
                    if let Some(peer) = self.viewers[at].peer.as_mut() {
                        peer.set_bitrate_ceiling(bps);
                    }
                }
                // Drained straight after the evaluation that produced it — at
                // most one move per report — and acted on by the `retier` below,
                // which reads the rung the move left behind. A change left
                // pending would be read as this viewer's *next* move.
                let _ = self.viewers[at].governor.take_ladder();
            }
            self.allocate_uplink();
            // Unconditional, because it is also the retry for a tier set the
            // capture thread was too busy to take. It sends nothing when nothing
            // moved.
            self.retier();
        }

        /// One estimate of the machine's uplink, split across every viewer:
        /// a floor each while there is one to give, then the remainder
        /// proportional-fair with **controllers before watchers**.
        ///
        /// Without it N viewers are N independent congestion controllers each
        /// treating one DSL line as its own, which is how bufferbloat gets built
        /// by the very thing meant to avoid it. `ctl` is the roster's, so a
        /// watcher can never buy itself a controller's floor.
        fn allocate_uplink(&mut self) {
            if self.viewers.is_empty() {
                return;
            }
            let claims: Vec<UplinkClaim> = self
                .viewers
                .iter()
                .map(|v| UplinkClaim {
                    viewer_id: v.id.clone(),
                    ctl: self.roster.control_granted(&v.id),
                    // The ceiling in force and never the current target: a
                    // target already cut is a viewer asking for its own cut back.
                    demand_bps: v.governor.ceiling().bitrate_bps,
                })
                .collect();
            for share in self.uplink.allocate(&claims) {
                if share.starved {
                    ::log::warn!(
                        "swoop: viewer {} has no uplink share left to give it",
                        share.viewer_id
                    );
                }
                if let Some(v) = self.viewer_mut(&share.viewer_id) {
                    v.governor.set_uplink_share(share.bps);
                }
            }
        }

        fn status(&mut self, now: Instant) {
            let elapsed = now.duration_since(self.last_status);
            self.last_status = now;
            // Machine-wide: what every peer put on the link, against what every
            // governor is aiming at. §6's pair, summed — a target the link never
            // delivered is invisible from either number alone, and with one
            // viewer both are exactly what they were before the fan-out.
            let mut bitrate_kbps = 0u32;
            let mut target_kbps = 0u32;
            // The *stream's* rate and not the sum of N copies of it: the busiest
            // viewer is the one whose picture is whole.
            let mut fps = 0u32;
            for v in self.viewers.iter_mut() {
                let Some(peer) = v.peer.as_ref() else {
                    v.feedback.idle(now);
                    continue;
                };
                bitrate_kbps = bitrate_kbps.saturating_add((peer.sent_bps() / 1000) as u32);
                target_kbps = target_kbps.saturating_add(v.governor.target_bps() / 1000);
                let stats = peer.stats();
                let written = stats.frames_written.saturating_sub(v.frames_at_status);
                v.frames_at_status = stats.frames_written;
                let received = stats.datagrams_received.saturating_sub(v.received_at_status);
                v.received_at_status = stats.datagrams_received;
                let reported_seq = stats.video_egress.receiver_max_seq;
                let landed = reported_seq
                    .zip(v.reported_seq_at_status)
                    .map(|(seq, before)| seq.saturating_sub(before));
                v.reported_seq_at_status = reported_seq;
                fps = fps.max(per_second(written, elapsed));
                if written == 0 {
                    v.feedback.idle(now);
                } else if let Some(silence) = v.feedback.sending(now) {
                    // what tells "not receiving" from "receiving and not
                    // showing": the pair, whether anything still comes back
                    // on it, and what the receiver reports say (A4D,
                    // 2026-12-04: six minutes at 60 fps and a black page)
                    let pair = peer
                        .pair_kinds()
                        .map_or_else(|| "none".to_owned(), |(ours, theirs)| format!("{ours}-{theirs}"));
                    let landed = landed.map_or_else(|| "unknown".to_owned(), |n| n.to_string());
                    ::log::warn!(
                        "swoop: viewer {}: frames going out, no picture feedback for {} s; pair {pair}, in {} s {received} datagrams from the viewer and {landed} rtp packets its reports say arrived; {}",
                        v.id,
                        silence.as_secs(),
                        elapsed.as_secs(),
                        stats.video_egress
                    );
                }
            }
            // The outbox's refusals have no `status` field — nothing outside
            // this process can act on them — so they stay a log line.
            if self.outbox.refused() != self.outbox_refused_logged {
                self.outbox_refused_logged = self.outbox.refused();
                ::log::info!(
                    "swoop: the feature outbox has refused {} records",
                    self.outbox.refused()
                );
            }
            let contributed = self.feature_status();
            // The governor's own view, and only while somebody is watching:
            // with no peer there is no rate being governed, and §6 promises a
            // quiet session the nine-field line. N governors report as the
            // **most degraded** of them, which is the one an operator called
            // about; the two rate numbers above stay machine-wide sums.
            let worst = self
                .viewers
                .iter()
                .filter(|v| v.peer.is_some())
                .min_by_key(|v| v.governor.target_bps());
            let governed = worst.map(|v| (v.governor.ceiling(), v.governor.stats(), v.governor.state(now)));
            if let Some(v) = worst {
                let stats = v.governor.stats();
                if stats.cuts != self.cuts_logged
                    || now.duration_since(self.status_logged) >= STATUS_LOG_INTERVAL
                {
                    self.cuts_logged = stats.cuts;
                    self.status_logged = now;
                    let rung = v.governor.rung();
                    let window = std::mem::replace(&mut self.window, Window::new(now));
                    ::log::info!(
                        "swoop: {fps} fps sent, {bitrate_kbps} kbps on the wire, target {target_kbps} kbps, rung {}fps/{}, {} cuts, {} gaps, governor {:?}; in {} s: {} keyframes forced, {} requested by viewers, {} asked by the page, {} pacer refusals, {} capture drops, {} left out for a full path, longest turn {} ms, longest stdout write {} ms; {}",
                        rung.fps,
                        rung.resolution.wire_name(),
                        stats.cuts,
                        stats.frame_gaps,
                        v.governor.state(now),
                        now.duration_since(window.since).as_secs(),
                        window.keyframes_forced,
                        window.keyframes_requested,
                        window.keyframes_asked_by_page,
                        window.pacer_refusals,
                        self.shared.drops.swap(0, Ordering::Relaxed),
                        self.shared.skipped.swap(0, Ordering::Relaxed),
                        window.longest_turn.as_millis(),
                        window.longest_emit.as_millis(),
                        v.peer.as_ref().map_or_else(String::new, RtcPeer::path)
                    );
                }
            } else {
                // Nobody watching: the next viewer's first line starts here.
                self.window = Window::new(now);
                self.shared.drops.store(0, Ordering::Relaxed);
                self.shared.skipped.store(0, Ordering::Relaxed);
            }
            let denials = self.denials.count() + self.input.denials();
            let dropped = self.input.dropped();
            let idrs = self.keyframes.total_forced();
            let event = Event::Status {
                sid: self.sid.clone(),
                viewers: self.roster.len() as u32,
                controllers: self.roster.controllers(),
                indicator: self.indicator,
                bitrate_kbps,
                fps,
                path: if self.viewers.iter().any(|v| v.relayed == Some(true)) {
                    MediaPath::Relay
                } else {
                    MediaPath::Direct
                },
                display: self.display,
                uptime_s: now.duration_since(self.started).as_secs(),
                desktop: contributed.desktop,
                audio: contributed.audio,
                displays: contributed.displays,
                // Absent means zero, and a session that refused nothing is the
                // normal one — carrying a `0` on every line would say nothing
                // two thousand times a session.
                input_dropped: (dropped > 0).then_some(dropped),
                denials: (denials > 0).then_some(denials),
                test_override: self.test_override.clone(),
                encoder: self.encoder.map(str::to_owned),
                // Absent means one, which is every session on a machine whose
                // viewers all negotiated the same codec.
                tiers: (self.plan.tier_count() > 1).then(|| self.plan.tier_count() as u32),
                preset: governed.map(|(ceiling, _, _)| ceiling.label()),
                target_kbps: governed.map(|_| target_kbps),
                rung_fps: governed.map(|(_, stats, _)| stats.rung.fps),
                rung_resolution: governed
                    .map(|(_, stats, _)| stats.rung.resolution.wire_name().to_owned()),
                // Absent is the preset's own rung, which is where a healthy
                // session sits — the same "absent means zero" as the counters.
                rung_index: governed
                    .map(|(_, stats, _)| stats.rung_index)
                    .filter(|index| *index > 0),
                governor: governed.map(|(_, _, state)| governor_phase(state)),
                idrs: (idrs > 0).then_some(idrs),
            };
            self.emit(&event);
        }

        fn deadlines(&mut self) -> Option<(Exit, ExitReason)> {
            let now = Instant::now();
            if now.duration_since(self.started) >= self.session_cap {
                return Some(self.teardown(Exit::Ok, ExitReason::SessionCap, LeftReason::Timeout));
            }
            self.sweep_leases();
            self.sweep_first_leases(now);
            if self
                .idle_since
                .is_some_and(|since| now.duration_since(since) >= self.capture.linger())
            {
                return Some(self.teardown(Exit::Ok, ExitReason::Idle, LeftReason::Timeout));
            }
            None
        }

        /// §10: a lease that lapsed past its grace costs that viewer its
        /// session, and nobody else theirs.
        ///
        /// A `bye` would have taken this viewer through `on_viewer_gone`
        /// already; a lapse is the case where none came, so this is the only
        /// thing that drops it. `end_viewer`'s `ViewerGone` is what closes the
        /// peer and releases **that viewer's** held keys — a viewer dropped
        /// mid-chord leaves them down on the machine otherwise, and releasing
        /// everyone's would lift the other controller's chord with it.
        fn sweep_leases(&mut self) {
            for viewer in self.leases.lapsed() {
                ::log::warn!("swoop: viewer {viewer} lease lapsed past the grace, dropping it");
                // Before the drop and not after it: `end_viewer` answers a
                // viewer the client has already released with no effects at
                // all, so an entry left here would be swept again on every turn
                // of the loop and written to the audit trail each time.
                self.leases.forget(&viewer);
                self.host_event(
                    HostEventKind::LeaseExpired,
                    Some(viewer.clone()),
                    Some("lease_expired".to_owned()),
                );
                let effects = self.client.end_viewer(&viewer, LeftReason::LeaseExpired);
                // Never an exit: `end_viewer` produces a bye and a departure.
                let _ = self.apply(effects);
            }
        }

        /// A connected viewer whose first lease never verified: it was sent
        /// nothing of the machine, and it goes the way a lapsed lease does.
        fn sweep_first_leases(&mut self, now: Instant) {
            let missed: Vec<String> = self
                .viewers
                .iter_mut()
                .filter_map(|v| v.lease.missed(now).then(|| v.id.clone()))
                .collect();
            for viewer in missed {
                ::log::warn!("swoop: viewer {viewer} presented no lease in time, dropping it");
                self.host_event(
                    HostEventKind::LeaseExpired,
                    Some(viewer.clone()),
                    Some("lease_expired".to_owned()),
                );
                let effects = self.client.end_viewer(&viewer, LeftReason::LeaseExpired);
                // Never an exit: `end_viewer` produces a bye and a departure.
                let _ = self.apply(effects);
            }
        }

        /// End the session: the viewer is told, everything it held is released,
        /// and the peer is closed before the process goes.
        fn teardown(
            &mut self,
            exit: Exit,
            reason: ExitReason,
            left: LeftReason,
        ) -> (Exit, ExitReason) {
            // The session is ending, so every viewer's held keys come up — the
            // one place a blanket release is the right one.
            let events = self.input.release_all();
            self.inject_release(events);
            let mut gone: Vec<Viewer> = std::mem::take(&mut self.viewers);
            for v in gone.iter_mut() {
                if let Some(peer) = v.peer.as_mut() {
                    peer.disconnect();
                }
            }
            for viewer in gone.into_iter().map(|v| v.id) {
                let effects = self.client.end_viewer(&viewer, left);
                for effect in effects {
                    // The room's own `kill` already closed the socket inside
                    // `drive`, so there is nothing to say goodbye on — and the
                    // viewer heard that kill from the room directly. Every
                    // other ending still owes it a `bye`.
                    if let (Effect::Send(message), true) = (effect, self.socket.is_open()) {
                        self.send(&message);
                    }
                }
                let event = Event::ViewerLeft {
                    sid: self.sid.clone(),
                    viewer,
                    reason: left,
                };
                self.emit(&event);
            }
            if self.socket.is_open() {
                self.socket.close(1000, "bye");
            }
            (exit, reason)
        }
    }

    // ------------------------------------------------------------ threads ---

    /// Capture, cursor, scale and encode. Everything that touches a GPU texture
    /// is on this thread, because a `Frame`'s handle is only valid until the
    /// next acquire and `Duplication` is not `Send`.
    ///
    /// The duplication is opened per pass rather than once for the process:
    /// §6's linger outlives the last viewer by minutes, and nothing may be
    /// captured behind an indicator that has already come down.
    fn capture_thread(
        output: OutputInfo,
        caps: Vec<BackendCaps>,
        clock: HostClock,
        tx: Sender<FromWorker>,
        rx: Receiver<ToCapture>,
        stop: Arc<AtomicBool>,
        shared: Arc<CaptureShared>,
    ) {
        // Attached before the duplication is opened, and its first result is
        // dropped: `follow` reports "the desktop changed" on the initial
        // attach too, and acting on that would rebuild a duplication that was
        // only just created — a wasted re-duplication and a second IDR on the
        // startup path G2 is measured on.
        let mut watcher = DesktopWatcher::new();
        watcher.follow();

        let mut ctx = CaptureCtx {
            output,
            caps,
            clock,
            tx,
            rx,
            stop,
            shared,
            watcher,
            wanted: Vec::new(),
            reported: None,
            backend: None,
        };
        while !ctx.stop.load(Ordering::Relaxed) {
            match capture_pass(&mut ctx) {
                Pass::Paused => {
                    // The encoders went with the pass, so the next viewer's is a
                    // fresh selection and is reported again.
                    ctx.backend = None;
                    if !wait_for_resume(&mut ctx) {
                        return;
                    }
                }
                // `ctx.output` already names the new one; the next pass opens
                // it, and its size reaches the session as a `SourceSize`.
                Pass::Retarget => {}
                Pass::Done => return,
            }
        }
    }

    /// What the capture thread keeps across a pause.
    struct CaptureCtx {
        output: OutputInfo,
        /// What every compiled backend reported, probed once by `drive`. The
        /// selection table is a pure function over it, so a rebuild picks a
        /// backend without touching a driver again — NVENC's own probe counts
        /// sessions by opening them until it is refused.
        caps: Vec<BackendCaps>,
        clock: HostClock,
        tx: Sender<FromWorker>,
        rx: Receiver<ToCapture>,
        stop: Arc<AtomicBool>,
        shared: Arc<CaptureShared>,
        /// Not `Send`: a desktop association belongs to the thread that made
        /// it, so it is created on this thread and never leaves it.
        watcher: DesktopWatcher,
        /// The tier set the session last asked for, kept across a pause and a
        /// retarget: the rate and the rung it carries are the governors' current
        /// word, and a new pass opens its encoders at that and never at the
        /// config's default.
        wanted: Vec<TierEncode>,
        /// The source size the session has been told about. It hears `Opened`
        /// once; every later open reports a change or says nothing.
        reported: Option<(u32, u32)>,
        /// Which backend the last encoder opened on, so a rebuild that lands on
        /// the same one is not re-reported to the session. It also decides
        /// whether the floor refines, for every tier of the pass.
        backend: Option<&'static str>,
    }

    /// One tier's live encoder on the capture thread.
    struct TierPass {
        want: TierEncode,
        encoder: Option<Box<dyn Encoder>>,
        /// The rung `encoder` opened on, until it has taken a frame: a failure
        /// before then is the rung's, and it leaves the chain.
        unproven: Option<&'static str>,
        /// This tier's own downscaler: two tiers can be two sizes, and a scaler
        /// belongs to the size it was opened for.
        scaler: Option<Downscaler>,
        force_irap: bool,
        /// When this tier's encoder was last handed anything, and when the
        /// screen last moved, for the floor and its refinement.
        floor: FloorTimer,
        /// Its rung's frame rate, over the fresh frames.
        gate: RateGate,
    }

    impl TierPass {
        fn new(want: TierEncode) -> Self {
            Self {
                want,
                encoder: None,
                unproven: None,
                scaler: None,
                // A new tier's first frame is a recovery point or its viewers
                // see nothing at all.
                force_irap: true,
                // due at once: the picture already captured goes out on the
                // next turn, not a floor interval after the viewer verified
                floor: FloorTimer::default(),
                gate: RateGate::default(),
            }
        }

        /// A size change is a **new encoder**: the backend refuses a foreign
        /// texture and §4 requires an IRAP with nothing from the old one after
        /// it. So is a frame-rate change: rate control is sized for the rate an
        /// encoder was opened at (NVENC's `frameRateNum`, the MFT's media type),
        /// and a constant-bitrate one told 60 and fed 30 spends half its target
        /// (TEC-B4A's 30 fps rows, 2026-10-13). The bitrate moves in place.
        fn retarget(&mut self, want: TierEncode) {
            if (self.want.width, self.want.height, self.want.fps)
                != (want.width, want.height, want.fps)
            {
                self.encoder = None;
                self.unproven = None;
                self.scaler = None;
                self.force_irap = true;
            } else if self.want.bitrate_bps != want.bitrate_bps {
                if let Some(encoder) = self.encoder.as_mut() {
                    if let Err(e) = encoder.set_bitrate(want.bitrate_bps) {
                        ::log::warn!("swoop: could not move the bitrate: {e}");
                    }
                }
            }
            self.want = want;
        }

        /// Drop the encoder and the scaler: the device under them is gone, or
        /// the session has to be told a new size before there is anything to
        /// encode at all.
        fn rebuild(&mut self) {
            self.encoder = None;
            self.unproven = None;
            self.scaler = None;
            self.force_irap = true;
        }
    }

    /// Apply a new tier set to the running encoders, keeping every one whose
    /// codec, size and frame rate are unchanged. A tier the set does not name has lost its
    /// last viewer and its encoder closes here.
    fn apply_tiers(tiers: &mut Vec<TierPass>, wanted: &[TierEncode]) {
        let mut next: Vec<TierPass> = Vec::with_capacity(wanted.len());
        for want in wanted {
            match tiers.iter().position(|tier| tier.want.codec == want.codec) {
                Some(at) => {
                    let mut tier = tiers.remove(at);
                    tier.retarget(*want);
                    next.push(tier);
                }
                None => next.push(TierPass::new(*want)),
            }
        }
        *tiers = next;
    }

    /// Tell every open encoder how many tiers the pass encodes. They encode one
    /// after another, so each gated encoder judges its share of the pass's
    /// encode-time budget; a tier with no encoder yet is told when it opens.
    fn share_among(tiers: &mut [TierPass]) {
        let count = tiers.len();
        for encoder in tiers.iter_mut().filter_map(|tier| tier.encoder.as_mut()) {
            encoder.share_encode_time(count);
        }
    }

    enum Pass {
        /// The last viewer left: the duplication is closed and the thread waits
        /// for the next one.
        Paused,
        /// A feature picked another output: the duplication, the encoder and
        /// the scaler all belonged to the old one, so the pass ends and the
        /// next one opens the new one.
        Retarget,
        /// A stop, a dead channel, or a failure already reported to the session.
        Done,
    }

    /// Nothing is captured here — the duplication is closed and there is
    /// nothing to poll for until a viewer comes back.
    fn wait_for_resume(ctx: &mut CaptureCtx) -> bool {
        while !ctx.stop.load(Ordering::Relaxed) {
            match ctx.rx.recv_timeout(Duration::from_millis(100)) {
                Ok(ToCapture::Resume) => return true,
                // The session's last word on the tier set, kept for the pass
                // the next viewer opens.
                Ok(ToCapture::Tiers(wanted)) => ctx.wanted = wanted,
                // Nothing is open to retarget, so it is only the output the
                // resume will duplicate.
                Ok(ToCapture::Output(output)) => ctx.output = output,
                Ok(ToCapture::Stop) | Err(crossbeam_channel::RecvTimeoutError::Disconnected) => {
                    return false
                }
                // `Idr`, `CursorSnapshot`, a second `Pause`: there is no
                // duplication to answer them with, and the resume rebuilds every
                // encoder, every scaler and the cursor cache anyway.
                Ok(_) => {}
                Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
            }
        }
        false
    }

    /// One open duplication, from the first acquire to a pause or an exit.
    fn capture_pass(ctx: &mut CaptureCtx) -> Pass {
        let signal = RebuildSignal::new();
        let mut source = match CaptureSource::open(&ctx.output, signal) {
            Ok(source) => source,
            Err(e) => {
                ::log::error!("swoop: could not duplicate {}: {e}", ctx.output.device_name);
                failure::note("capture", format_args!("could not duplicate {}: {e}", ctx.output.device_name));
                let _ = ctx.tx.try_send(FromWorker::Failed(Exit::NoCaptureSource));
                return Pass::Done;
            }
        };
        let mut size = source.size();
        failure::display(&ctx.output.device_name, size.0, size.1);
        let opened = match ctx.reported {
            None => ctx.tx.try_send(FromWorker::Opened {
                width: size.0,
                height: size.1,
            }),
            // A mode change while nothing was being captured. The session
            // re-tiers on this and sends the `Tiers` that opens the encoders.
            Some(last) if last != size => ctx.tx.try_send(FromWorker::SourceSize {
                width: size.0,
                height: size.1,
            }),
            Some(_) => Ok(()),
        };
        if opened.is_err() {
            return Pass::Done;
        }
        ctx.reported = Some(size);

        let mut tracker = CursorTracker::new();
        let mut geometry = OutputGeometry::for_output(source.output(), size);
        // One encoder per tier, opened from whatever the session last asked for
        // — a pass that starts after a pause inherits the governors' current
        // word rather than the config's defaults.
        let mut tiers: Vec<TierPass> = Vec::new();
        apply_tiers(&mut tiers, &ctx.wanted);
        // The last **captured** picture, for the floor. The surface behind it
        // belongs to the duplication, which reuses one texture and overwrites it
        // on the next frame that carries a picture — so the handle stays
        // readable exactly as long as the duplication is not rebuilt, and every
        // path that rebuilds it clears this. Pre-scale, because two tiers can be
        // two sizes and the repeat goes through each one's own scaler.
        let mut last_source: Option<Frame> = None;

        while !ctx.stop.load(Ordering::Relaxed) {
            loop {
                match ctx.rx.try_recv() {
                    Ok(ToCapture::Tiers(wanted)) => {
                        ctx.wanted = wanted;
                        apply_tiers(&mut tiers, &ctx.wanted);
                        share_among(&mut tiers);
                    }
                    Ok(ToCapture::Idr(codec)) => {
                        if let Some(tier) = tiers.iter_mut().find(|t| t.want.codec == codec) {
                            tier.force_irap = true;
                        }
                    }
                    Ok(ToCapture::CursorSnapshot) => {
                        if let Some(shape) = tracker.current_shape() {
                            let _ = ctx.tx.try_send(FromWorker::Cursor(shape));
                        }
                    }
                    Ok(ToCapture::Output(output)) => {
                        ctx.output = output;
                        return Pass::Retarget;
                    }
                    Ok(ToCapture::Pause) => return Pass::Paused,
                    // Already running: the session sends one on every
                    // admission, and only the first of those is a resume.
                    Ok(ToCapture::Resume) => {}
                    Ok(ToCapture::Stop) | Err(TryRecvError::Disconnected) => return Pass::Done,
                    Err(TryRecvError::Empty) => break,
                }
            }

            if ctx.watcher.follow() {
                // A desktop switch does the same damage to a duplication as an
                // ACCESS_LOST, and the new device is a new encoder.
                source.request_rebuild();
            }

            let mut pointer = Vec::new();
            let acquired = {
                let geometry = &geometry;
                let tracker = &mut tracker;
                let pointer = &mut pointer;
                let clock = ctx.clock;
                source.next_frame_with(ACQUIRE_TIMEOUT_MS, &mut |sample| {
                    // Most cursor news arrives on frames that carry no picture
                    // at all, and the shape is only legal to read while the
                    // frame is held — which is why this is an observer.
                    //
                    // `ts_ticks` is `platform::clock` ticks; §5's `tsUs` is the
                    // same epoch as every other stamp the viewer is sent. a
                    // frame with no pointer news has none, so a pointer the
                    // system paints in mid-drag is stamped now.
                    let ts_us = match sample.ts_ticks {
                        0 => clock.now_us(),
                        ticks => clock.us(ticks),
                    } as i64;
                    let position = crate::cursor::with_painted(
                        sample.position,
                        platform::painted_pointer,
                        geometry,
                    );
                    if let Some(at) = position {
                        if let Some(message) = tracker.on_position(at, geometry, ts_us) {
                            pointer.push(message);
                        }
                    }
                    if let Some((shape, bytes)) = sample.shape {
                        // the dpi read again with every shape: a scaling
                        // change rebuilds nothing, and is the next shape's.
                        match tracker.on_shape(&shape, bytes, &geometry.at_current_dpi()) {
                            Ok(Some(message)) => pointer.push(message),
                            Ok(None) => {}
                            Err(e) => ::log::warn!("swoop: cursor shape: {e}"),
                        }
                    }
                })
            };
            for message in pointer {
                let _ = ctx.tx.try_send(FromWorker::Cursor(message));
            }

            let frame = match acquired {
                Ok(frame) => frame,
                // The source logged who stopped it; the session ends cleanly.
                Err(e) if e.is::<super::StoppedAtHost>() => {
                    let _ = ctx.tx.try_send(FromWorker::StoppedAtHost);
                    return Pass::Done;
                }
                Err(e) => {
                    ::log::error!("swoop: capture failed: {e}");
                    failure::note("capture", format_args!("capture of {} failed: {e}", ctx.output.device_name));
                    let _ = ctx.tx.try_send(FromWorker::Failed(Exit::NoCaptureSource));
                    return Pass::Done;
                }
            };
            // Taken after the acquire and not before it: `next_frame_with`
            // rebuilds inside itself on an ACCESS_LOST, and the texture
            // `last_source` points at went with the duplication that owned it.
            // True once after every rebuild — the device is new, so every
            // encoder and scaler pinned to the old one is gone with it.
            if source.take_idr_request() {
                for tier in tiers.iter_mut() {
                    tier.rebuild();
                }
                last_source = None;
                // The rebuild re-read the output, and a mode change can have
                // moved it without resizing it: the pointer is tracked, and
                // injected, in the rect it has now.
                geometry = OutputGeometry::for_output(source.output(), source.size());
                let _ = ctx.tx.try_send(FromWorker::Output(source.output().clone()));
            }
            if source.size() != size {
                size = source.size();
                failure::display(&ctx.output.device_name, size.0, size.1);
                ctx.reported = Some(size);
                geometry = OutputGeometry::for_output(source.output(), size);
                let _ = ctx.tx.try_send(FromWorker::SourceSize {
                    width: size.0,
                    height: size.1,
                });
                // The session re-tiers on this and sends a new `Tiers`; until it
                // does there is nothing sized for this source to feed.
                tiers.clear();
                ctx.wanted.clear();
                last_source = None;
            }

            let now = Instant::now();
            let fresh = frame.is_some();
            if let Some(frame) = frame {
                last_source = Some(frame);
            }
            let Some(last) = last_source.as_ref() else {
                continue;
            };
            // The floor. Desktop Duplication answers `WAIT_TIMEOUT` on a static
            // desktop and a hardware decoder handed nothing stalls, so the last
            // picture goes out again — stamped now, because the browser's stage
            // breakdown measures this frame's trip and not the age of its
            // pixels. Per tier, because each one's decoder is its own.
            let captured = Frame {
                handle: last.handle,
                width: last.width,
                height: last.height,
                captured_qpc: if fresh { last.captured_qpc } else { qpc_now() },
            };

            let mut rebuilt = false;
            // the session heard a rung left the table: every tier waits for its next set
            let mut lost = false;
            let count = tiers.len();
            let refine = ctx.backend == Some("nvenc");
            for tier in tiers.iter_mut() {
                // the ladder's frame-rate rung is enforced here, and only here:
                // a CBR encoder handed every frame just spends the same budget
                // on all of them
                let interval = frame_interval(tier.want.fps);
                let full = ctx.shared.full[tier.want.codec as usize].load(Ordering::Relaxed);
                if full && fresh {
                    ctx.shared.skipped.fetch_add(1, Ordering::Relaxed);
                }
                if !feeds(&mut tier.floor, &mut tier.gate, fresh, full, now, interval, refine) {
                    continue;
                }

                let (width, height) = (tier.want.width, tier.want.height);
                if tier.scaler.is_none() && (width, height) != (captured.width, captured.height) {
                    match Downscaler::open(&captured, width, height) {
                        Ok(opened) => tier.scaler = Some(opened),
                        Err(e) => {
                            ::log::error!("swoop: could not open the downscaler: {e}");
                            failure::note("scaler", &e);
                            let _ = ctx.tx.try_send(FromWorker::Failed(e.exit()));
                            return Pass::Done;
                        }
                    }
                }
                let feed = match tier.scaler.as_mut().map(|scaler| scaler.scale(&captured)) {
                    Some(Ok(scaled)) => scaled,
                    Some(Err(e)) => {
                        // A new device under the scaler: rebuild both next turn.
                        ::log::warn!("swoop: downscale failed: {e}");
                        tier.rebuild();
                        rebuilt = true;
                        continue;
                    }
                    None => Frame {
                        handle: captured.handle,
                        width: captured.width,
                        height: captured.height,
                        captured_qpc: captured.captured_qpc,
                    },
                };

                if tier.encoder.is_none() {
                    let cfg = EncoderConfig {
                        codec: tier.want.codec,
                        width,
                        height,
                        // The rate it is fed at: a constant-bitrate encoder
                        // told 60 and handed 30 spends half its target.
                        fps: tier.want.fps,
                        // A rebuild is a new encoder, so the governor's current
                        // target is re-applied here rather than inherited.
                        bitrate_bps: tier.want.bitrate_bps,
                    };
                    // The chain, not NVENC: `select::create` walks down it, so a
                    // backend that probed fine and then refused the session
                    // costs one rung rather than the session.
                    let probed = ctx.caps.len();
                    let created = select::create(&mut ctx.caps, &cfg);
                    // rungs probed because every one above refused to open: the
                    // session plans its tiers from what is left
                    if created.is_ok() && ctx.caps.len() != probed {
                        let _ = ctx.tx.try_send(FromWorker::Rungs(select::codec_caps(&ctx.caps)));
                    }
                    match created {
                        Ok((backend, mut created)) => {
                            // A backend that finishes frames on its own thread
                            // hands them straight to the session; the rest
                            // answer them from `encode` below.
                            let tx = ctx.tx.clone();
                            let shared = Arc::clone(&ctx.shared);
                            created.set_sink(Box::new(move |frame| hand_over(&tx, &shared.drops, frame)));
                            created.share_encode_time(count);
                            tier.encoder = Some(created);
                            tier.unproven = Some(backend);
                            if ctx.backend != Some(backend) {
                                ctx.backend = Some(backend);
                                ::log::info!("swoop: encoding on {backend}");
                                let _ = ctx.tx.try_send(FromWorker::Backend(backend));
                            }
                        }
                        Err(e) => {
                            ::log::error!("swoop: could not open the encoder: {e}");
                            // a rung's own refusal is noted already; this is the chain running out
                            if e.is::<select::SelectError>() {
                                failure::note("encoder", &e);
                            }
                            ctx.caps = select::refused(&ctx.caps, cfg.codec, width, height);
                            let Some(heard) = tell_what_is_left(ctx) else {
                                return Pass::Done;
                            };
                            lost = heard;
                            break;
                        }
                    }
                }
                let Some(session) = tier.encoder.as_mut() else {
                    continue;
                };
                match session.encode(&feed, tier.force_irap) {
                    Ok(encoded) => {
                        // The floor is measured from the last frame the encoder
                        // was given, not from the last one it answered: an
                        // encoder that runs a frame behind is not a stalled
                        // desktop.
                        tier.floor.fed(now);
                        tier.unproven = None;
                        // Cleared on the submit the encoder accepted, not on
                        // an answer: a backend that delivers through its sink
                        // answers nothing here, and the forced frame is in
                        // its queue already.
                        tier.force_irap = false;
                        if let Some(encoded) = encoded {
                            // The next one is an IRAP, so the gap a dropped
                            // frame leaves cannot dangle.
                            if !hand_over(&ctx.tx, &ctx.shared.drops, encoded) {
                                tier.force_irap = true;
                            }
                        }
                    }
                    Err(e) => {
                        // DeviceChanged and SizeChanged both mean the surface
                        // moved under the session: drop it and open a new one.
                        ::log::warn!("swoop: encode failed: {e}");
                        // On its first frame it is the rung that failed, not
                        // the surface, and opening it again fails the same way.
                        if let Some(backend) = tier.unproven.take() {
                            ::log::warn!("swoop: {backend} is out for the rest of this session");
                            failure::note(backend, format_args!("first frame failed: {e}"));
                            ctx.caps = select::without(&ctx.caps, backend);
                            select::probe_further(&mut ctx.caps);
                            let Some(heard) = tell_what_is_left(ctx) else {
                                return Pass::Done;
                            };
                            lost = heard;
                        }
                        tier.rebuild();
                        rebuilt = true;
                        if lost {
                            break;
                        }
                    }
                }
            }
            // The session byes the viewers of a codec that went and sends the
            // tiers of the rest whole, as it does after a `SourceSize`. One that
            // did not hear keeps them, and the next frame tells it again.
            if lost {
                tiers.clear();
                ctx.wanted.clear();
            }
            // A scaler or an encoder that failed did so against this texture, so
            // it is not one to hand out again on the floor.
            if rebuilt {
                last_source = None;
            }
        }
        Pass::Done
    }

    /// Tell the session what a rung left behind in `ctx.caps`, and whether it
    /// heard. `None` is exit 13, sent here, when that is no codec at all, which
    /// is the one time this machine has no encoder: a rung that takes a codec
    /// with it (TEC-C3A's NVENC, the only one with H.265 there) leaves the rest
    /// to serve.
    fn tell_what_is_left(ctx: &CaptureCtx) -> Option<bool> {
        let left = select::codec_caps(&ctx.caps);
        if left.is_empty() {
            ::log::error!("swoop: no encoder is left on this machine");
            let _ = ctx.tx.try_send(FromWorker::Failed(Exit::NoEncoder));
            return None;
        }
        // Waited for, briefly, where a frame never is: the pass opens nothing
        // until the session answers this, and the session drains the queue
        // every turn.
        let heard = ctx.tx.send_timeout(FromWorker::Rungs(left), Duration::from_secs(1)).is_ok();
        if !heard {
            ::log::warn!("swoop: the session did not take what the encoder chain has left");
        }
        Some(heard)
    }

    /// Input injection, on the one thread that follows the input desktop.
    fn input_thread(
        space: PointerSpace,
        tx: Sender<FromWorker>,
        rx: Receiver<ToInput>,
        stop: Arc<AtomicBool>,
    ) {
        // The injector is this thread's only desktop follower. Capture's
        // watcher ran here too once, and whichever of the two followed a switch
        // second left the thread on a handle the other did not expect: through
        // capture's, nothing could be injected until the next switch.
        let mut injector = InputInjector::new(space);
        // The parent is checked here, on the thread whose work dies with it,
        // once a second; the thread itself stays, so the session's closing
        // release still reaches the machine.
        let mut parent_checked = Instant::now();
        let mut parent_reported = false;

        while !stop.load(Ordering::Relaxed) {
            // Trigger 4 of `release_all`. `follow_desktop` switches and reports
            // in one call, so this thread is already on the new desktop when the
            // ups the session answers with arrive — and it is the session that
            // answers, because the held sets are per viewer and live there.
            if injector.follow_desktop() {
                let _ = tx.try_send(FromWorker::DesktopSwitched);
                injector.refresh_bounds();
            }
            if !parent_reported && parent_checked.elapsed() >= Duration::from_secs(1) {
                parent_checked = Instant::now();
                if platform::process::parent_gone() {
                    parent_reported = true;
                    let _ = tx.try_send(FromWorker::ParentGone);
                }
            }
            match rx.recv_timeout(Duration::from_millis(20)) {
                Ok(ToInput::Inject(events)) => {
                    if let Err(e) = injector.inject_all(&events) {
                        ::log::warn!("swoop: input injection failed: {e}");
                    }
                }
                // A new display is a new coordinate space, and a mode change may
                // have moved the virtual desktop with it. When the space itself
                // moved, the session released everything held before it sent
                // this — the ups belong on the desktop the keys went down on.
                Ok(ToInput::Space(space)) => {
                    injector.set_space(space);
                    injector.refresh_bounds();
                }
                Ok(ToInput::Stop) => return,
                Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
                Err(crossbeam_channel::RecvTimeoutError::Disconnected) => return,
            }
        }
    }

    /// The viewer's candidates, admitted off the session thread.
    ///
    /// This thread exists for one call: `SystemResolver::resolve` goes to the
    /// system resolver (the DNS client on Windows, mDNSResponder on macOS) for
    /// a `*.local` name and blocks until it answers or gives up. On the
    /// session thread that would be a stall in the loop that drives the peer;
    /// here it costs nothing but this thread.
    fn resolver_thread(rx: Receiver<ToResolver>, tx: Sender<FromResolver>) {
        let resolver = SystemResolver;
        while let Ok(work) = rx.recv() {
            let admission = admit_remote(&work.candidate, &resolver);
            let answer = FromResolver {
                viewer: work.viewer,
                admitted: admitted(work.candidate, admission),
            };
            if tx.send(answer).is_err() {
                return;
            }
        }
    }

    /// The attribute to hand the ICE agent, or why there is none.
    fn admitted(candidate: String, admission: Admission) -> Result<String, DropReason> {
        match admission {
            Admission::Accept => Ok(candidate),
            // str0m parses a candidate into a `SocketAddr`, so the name has
            // to be gone by the time it sees the attribute.
            Admission::Resolved(rewritten) => Ok(rewritten),
            Admission::Drop(reason) => Err(reason),
        }
    }

    /// The bundle's STUN and TURN servers, each resolved on a thread of its own.
    /// Detached like the stdin thread. A thread that resolved nothing drops its
    /// end, and so does this for a server the bundle does not name, so nobody
    /// waits on either.
    fn resolve_servers(bundle: &Bundle) -> (Receiver<SocketAddr>, Receiver<TurnServer>) {
        let (stun_tx, stun_rx) = bounded::<SocketAddr>(1);
        let stun_url = bundle
            .ice_servers
            .iter()
            .flat_map(|server| &server.urls)
            .find_map(|url| stun::server_host_port(url));
        match stun_url {
            Some((host, port)) => {
                let host = host.to_owned();
                thread::Builder::new()
                    .name("swoop-stun".into())
                    .spawn(move || stun_thread(&host, port, stun_tx))
                    .ok();
            }
            None => ::log::info!(
                "swoop: no stun server in the bundle; peers gather host candidates only"
            ),
        }
        // the relay the same way: the bundle carries it with its credentials
        // only when the api minted some, and without one a peer gathers no
        // relay candidate, which the log says once here.
        let (turn_tx, turn_rx) = bounded::<TurnServer>(1);
        match turn_server_in(bundle) {
            Some((urls, username, password)) => {
                thread::Builder::new()
                    .name("swoop-turn".into())
                    .spawn(move || turn_thread(&urls, username, password, turn_tx))
                    .ok();
            }
            None => ::log::info!(
                "swoop: no relay in the bundle; a viewer behind a strict router cannot reach this machine"
            ),
        }
        (stun_rx, turn_rx)
    }

    /// A server [`resolve_servers`] is resolving, waited for while it can still
    /// come and kept once it is in.
    fn resolved<T: Clone>(known: &mut Option<T>, resolving: &Receiver<T>) -> Option<T> {
        if known.is_none() {
            *known = resolving.recv_timeout(SERVER_WAIT).ok();
        }
        known.clone()
    }

    /// The bundle's STUN server, resolved off the session thread for the same
    /// reason as the candidates: a name lookup blocks for as long as the
    /// system resolver takes. IPv4 only, because every peer binds IPv4.
    fn stun_thread(host: &str, port: u16, tx: Sender<SocketAddr>) {
        if let Some(server) = resolve_server("stun", host, port, "server-reflexive") {
            let _ = tx.send(server);
        }
    }

    /// A relay's `turn:` URLs over UDP, as host and port, in the bundle's order.
    type TurnUrls = Vec<(String, u16)>;

    /// The bundle's TURN server, resolved the same way, with the credentials
    /// the bundle carried for it: every one of its URLs, in the bundle's
    /// order, and port 53 on each of their IPs, for a peer to ask all at
    /// once (`turn::Race`).
    fn turn_thread(
        urls: &[(String, u16)],
        username: String,
        password: Secret,
        tx: Sender<TurnServer>,
    ) {
        let mut addrs: Vec<SocketAddr> = Vec::new();
        for (host, port) in urls {
            if let Some(addr) = resolve_server("turn", host, *port, "relay") {
                if !addrs.contains(&addr) {
                    addrs.push(addr);
                }
            }
        }
        if !addrs.is_empty() {
            let _ = tx.send(TurnServer {
                addrs: turn::with_port_53(&addrs),
                username,
                password,
            });
        }
    }

    /// One server's first IPv4 address, or why there is none.
    fn resolve_server(kind: &str, host: &str, port: u16, candidates: &str) -> Option<SocketAddr> {
        let found = (host, port)
            .to_socket_addrs()
            .map(|mut addrs| addrs.find(SocketAddr::is_ipv4));
        match found {
            Ok(Some(server)) => {
                ::log::info!("swoop: {kind} server {host}:{port} is {server}");
                Some(server)
            }
            Ok(None) => {
                ::log::info!("swoop: {kind} server {host} has no ipv4 address; no {candidates} candidates");
                None
            }
            Err(e) => {
                ::log::info!("swoop: {kind} server {host} did not resolve ({e}); no {candidates} candidates");
                None
            }
        }
    }

    /// The first server the bundle names with credentials and a `turn:` URL
    /// over UDP: the host and port of each such URL it lists, to resolve,
    /// and the username and password. A relay entry without credentials is
    /// no relay: the server would refuse it.
    fn turn_server_in(bundle: &Bundle) -> Option<(TurnUrls, String, Secret)> {
        bundle.ice_servers.iter().find_map(|server| {
            let username = server.username.as_ref()?;
            let password = server.credential.as_ref()?;
            let urls: TurnUrls = server
                .urls
                .iter()
                .filter_map(|url| turn::server_host_port(url))
                .map(|(host, port)| (host.to_owned(), port))
                .collect();
            (!urls.is_empty()).then(|| (urls, username.clone(), password.clone()))
        })
    }

    /// Control lines. Line 1 was the bundle and was read before this started.
    fn stdin_thread(mut stdin: impl BufRead, tx: Sender<FromService>) {
        let mut line = String::new();
        loop {
            line.clear();
            match stdin.read_line(&mut line) {
                Ok(0) => {
                    let _ = tx.send(FromService::Eof);
                    return;
                }
                Ok(_) => match ipc::parse_control(line.trim_end()) {
                    Ok(control) => {
                        if tx.send(FromService::Control(control)).is_err() {
                            return;
                        }
                    }
                    // Never the line itself: line 1 was the bundle and a parser
                    // error quotes what it choked on.
                    Err(e) => ::log::warn!("swoop: {e}"),
                },
                Err(e) => {
                    ::log::warn!("swoop: stdin read failed: {e}");
                    let _ = tx.send(FromService::Eof);
                    return;
                }
            }
        }
    }

    // ------------------------------------------------------------ helpers ---

    /// The primary output: the one whose desktop rect starts at the origin.
    /// Every other output's coordinates are relative to it and can be negative.
    fn primary(outputs: &[OutputInfo]) -> &OutputInfo {
        outputs
            .iter()
            .find(|o| o.desktop_rect.left == 0 && o.desktop_rect.top == 0)
            .unwrap_or(&outputs[0])
    }

    /// The address to bind for one viewer: the interface the os routes to
    /// the viewer's first host candidate (then its first server-reflexive
    /// one), port 0. None when the offer carries no usable candidate.
    fn bind_addr_toward_offer(sdp: &str) -> Option<SocketAddr> {
        offer_candidate_ips(sdp)
            .into_iter()
            .find_map(|remote| bind_addr_toward(remote).map(|ip| SocketAddr::new(ip, 0)))
    }

    /// The IPv4 addresses of an offer's `a=candidate:` lines, host candidates
    /// first, then server-reflexive, in the offer's own order. An mdns name,
    /// an ipv6 address or a relay candidate says nothing about which of our
    /// interfaces faces the viewer, so they are left out.
    fn offer_candidate_ips(sdp: &str) -> Vec<IpAddr> {
        let mut host = Vec::new();
        let mut srflx = Vec::new();
        for line in sdp.lines() {
            let line = line.trim_end();
            let Some(rest) = line.strip_prefix("a=candidate:") else { continue };
            // foundation component transport priority address port typ <type> ...
            let fields: Vec<&str> = rest.split_whitespace().collect();
            if fields.len() < 8 || !fields[2].eq_ignore_ascii_case("udp") || fields[6] != "typ" {
                continue;
            }
            let Ok(ip) = fields[4].parse::<Ipv4Addr>() else { continue };
            // loopback stays: the same-box session offers it, and toward it
            // the right interface is loopback.
            if ip.is_unspecified() {
                continue;
            }
            match fields[7] {
                "host" => host.push(IpAddr::V4(ip)),
                "srflx" => srflx.push(IpAddr::V4(ip)),
                _ => {}
            }
        }
        host.extend(srflx);
        host
    }

    /// The local address the os would send from to reach `remote`: a connected
    /// udp socket's own address, no packet sent. A lan peer resolves to the lan
    /// interface even while a full-tunnel vpn holds the default route.
    fn bind_addr_toward(remote: IpAddr) -> Option<IpAddr> {
        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
        socket.connect((remote, 9)).ok()?;
        let ip = socket.local_addr().ok()?.ip();
        (!ip.is_unspecified()).then_some(ip)
    }

    /// One host candidate, on the interface that would reach the internet. A
    /// udp `connect` sends nothing; it only picks the route. Each peer learns
    /// its own server-reflexive and relayed candidates (`transport::stun`,
    /// `transport::turn`) from its own socket.
    fn local_bind_addr() -> SocketAddr {
        let found = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
            .and_then(|socket| {
                socket.connect((Ipv4Addr::new(1, 1, 1, 1), 53))?;
                socket.local_addr()
            })
            .ok();
        SocketAddr::new(
            found.map_or(IpAddr::V4(Ipv4Addr::LOCALHOST), |addr| addr.ip()),
            0,
        )
    }

    /// Why a session's first dial gave up. Text only, and only a failure's
    /// class: it is noted and logged by the session thread, which decides the
    /// exit, and nothing of the bundle is in it.
    #[derive(Debug)]
    enum DialFailure {
        /// The bundle's `signalUrl` is not this room's.
        BadUrl(String),
        /// One of the three auth words. A retry with the same token earns the
        /// same answer.
        Refused(String),
        Exhausted { attempts: u32, last: String },
        /// The dial thread ended without sending an answer: it panicked. Not
        /// an attempt the room turned down, so it is not counted as one.
        Lost,
    }

    /// What the first dial came to, waited for.
    fn first_dial_answer(
        dialing: &Receiver<Result<RoomSocket, DialFailure>>,
    ) -> Result<RoomSocket, DialFailure> {
        dialing.recv().unwrap_or(Err(DialFailure::Lost))
    }

    /// A new session's socket to its room, with the dial ladder. Blocking.
    fn dial_room(signal_url: &str, site: &str, machine: &str, token: &str) -> Result<RoomSocket, DialFailure> {
        let handshake = Handshake::with_token(signal_url, site, machine, token)
            .map_err(|e| DialFailure::BadUrl(e.to_string()))?;
        let policy = RetryPolicy::default();
        let mut attempt = 0u32;
        loop {
            if attempt > 0 {
                thread::sleep(policy.delay(attempt, rand::random::<f64>()));
            }
            match RoomSocket::dial(&handshake) {
                Ok(socket) => return Ok(socket),
                Err(e) => {
                    if let Reaction::Remint(signal) = e.reaction() {
                        return Err(DialFailure::Refused(signal.to_string()));
                    }
                    attempt += 1;
                    ::log::warn!("swoop: dial attempt {attempt} failed ({e})");
                    if policy.exhausted(attempt) {
                        return Err(DialFailure::Exhausted { attempts: attempt, last: e.to_string() });
                    }
                }
            }
        }
    }

    /// [`dial_room`] on a thread of its own, started before capture opens,
    /// which keeps the room's viewers waiting until the session takes the
    /// socket. `None` when the thread could not start.
    fn first_dial_in_background(
        sid: String,
        signal_url: String,
        site: String,
        machine: String,
        host_token: Secret,
    ) -> Option<Receiver<Result<RoomSocket, DialFailure>>> {
        // no buffer: the socket stays with this thread until the session asks.
        let (tx, rx) = bounded(0);
        thread::Builder::new()
            .name("swoop-dial".into())
            .spawn(move || {
                let started = Instant::now();
                match dial_room(&signal_url, &site, &machine, host_token.expose()) {
                    Ok(socket) => {
                        ::log::info!("swoop: room dialed in {} ms", started.elapsed().as_millis());
                        hold_room(&tx, socket, &sid, STARTING_AFTER, STARTING_EVERY);
                    }
                    // a session that ended before the room answered is not listening
                    Err(e) => {
                        let _ = tx.send(Err(e));
                    }
                }
            })
            .ok()?;
        Some(rx)
    }

    /// Hand the dialled room to the session when it asks, and until then tell
    /// the viewers in it that this machine is starting. That is `host-ready`:
    /// it is the one word the page waits longer for, and the offer it brings
    /// back waits in the socket like the first.
    fn hold_room(
        tx: &Sender<Result<RoomSocket, DialFailure>>,
        mut socket: RoomSocket,
        sid: &str,
        after: Duration,
        every: Duration,
    ) {
        let mut wait = after;
        while let Err(SendTimeoutError::Timeout(Ok(held))) = tx.send_timeout(Ok(socket), wait) {
            socket = held;
            wait = every;
            let said = serde_json::to_string(&host_ready(sid, None))
                .map_err(anyhow::Error::from)
                .and_then(|text| socket.send_text(&text));
            match said {
                Ok(()) => ::log::info!("swoop: still starting; the room's viewers were told to wait"),
                Err(e) => ::log::warn!("swoop: host-ready not sent: {e}"),
            }
        }
    }

    /// Dial the room on a thread of its own and hand back where the socket
    /// lands. The handshake was checked by the caller; the thread only waits.
    fn dial_in_background(
        signal_url: String,
        site: String,
        machine: String,
        host_token: Secret,
    ) -> io::Result<Receiver<Result<RoomSocket, String>>> {
        let (tx, rx) = bounded(1);
        thread::Builder::new()
            .name("swoop-redial".into())
            .spawn(move || {
                let dialed = Handshake::with_token(&signal_url, &site, &machine, host_token.expose())
                    .map_err(|e| e.to_string())
                    .and_then(|handshake| RoomSocket::dial(&handshake).map_err(|e| e.to_string()));
                let _ = tx.send(dialed);
            })?;
        Ok(rx)
    }

    /// One frame interval at `fps`, for the capture loop's rate gate. A rung of
    /// zero is not a rung — `quality::MIN_LADDER_FPS` is the bottom — but the
    /// clamp is here rather than trusted, because the divisor is the one thing
    /// that cannot be wrong.
    fn frame_interval(fps: u32) -> Duration {
        Duration::from_micros(1_000_000 / u64::from(fps.max(1)))
    }

    /// One encoded frame onto the worker queue, or counted as dropped. A full
    /// queue means the session thread fell behind, and capture never waits on
    /// it.
    fn hand_over(tx: &Sender<FromWorker>, drops: &AtomicU64, frame: EncodedFrame) -> bool {
        let sent = tx.try_send(FromWorker::Frame(Box::new(frame))).is_ok();
        if !sent {
            drops.fetch_add(1, Ordering::Relaxed);
        }
        sent
    }

    /// A count over a window, per second and rounded. Fractional seconds,
    /// because the status tick runs late whenever the loop does: whole seconds
    /// read a late tick as 81–91 fps on a 60 Hz panel (TEC-B4A, 2026-10-07).
    fn per_second(count: u64, over: Duration) -> u32 {
        let secs = over.as_secs_f64();
        if secs <= 0.0 {
            return 0;
        }
        (count as f64 / secs).round() as u32
    }

    fn frame_codec(codec: Codec) -> FrameCodec {
        match codec {
            Codec::H265 => FrameCodec::Hevc,
            Codec::H264 => FrameCodec::H264,
        }
    }

    /// Whether the viewer says which packets arrived, so its path can be
    /// estimated. A page that leaves it out of the offer is governed without: the
    /// way back from the site if the estimator ever does harm in the field.
    fn reports_arrivals(sdp: &str) -> bool {
        sdp.contains(" transport-cc") && sdp.contains("transport-wide-cc")
    }

    /// The path an ICE edge says media is on, when it can say: only once the
    /// peer has seen a datagram on the nominated pair. ICE connects before
    /// DTLS sends one, so the first `Connected` carries a default, and the
    /// `PairChanged` the first nominated datagram raises carries the path.
    fn path_to_report(event: IceEvent, pair_known: bool) -> Option<bool> {
        match event {
            IceEvent::Connected { relayed } | IceEvent::PairChanged { relayed } if pair_known => {
                Some(relayed)
            }
            _ => None,
        }
    }

    #[cfg(test)]
    mod tests {
        use std::sync::Mutex;

        use super::*;

        /// ICE says it is connected before the first DTLS datagram has gone
        /// out on the nominated pair, so the peer cannot yet say which pair it
        /// is and its `relayed` is a default: every relay-forced session on
        /// TEC-B4A (2026-12-06, 12 of 12) logged "media path is direct" 45 ms
        /// before "media path is relay". Only a known pair is reported.
        #[test]
        fn a_path_is_reported_only_once_the_pair_is_known() {
            assert_eq!(path_to_report(IceEvent::Connected { relayed: false }, false), None);
            assert_eq!(path_to_report(IceEvent::Connected { relayed: true }, true), Some(true));
            assert_eq!(path_to_report(IceEvent::PairChanged { relayed: true }, true), Some(true));
            assert_eq!(path_to_report(IceEvent::PairChanged { relayed: false }, true), Some(false));
            assert_eq!(path_to_report(IceEvent::Disconnected, true), None);
            assert_eq!(path_to_report(IceEvent::Checking, true), None);
        }

        /// The site can send a viewer back to the delay rule by leaving either
        /// line out of its offer, and a browser without them gets it anyway.
        #[test]
        fn a_path_is_estimated_only_for_a_viewer_that_says_what_arrived() {
            let ext = "a=extmap:4 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01\r\n";
            let feedback = "a=rtcp-fb:96 transport-cc\r\n";
            assert!(reports_arrivals(&format!("v=0\r\n{ext}{feedback}")));
            assert!(!reports_arrivals(&format!("v=0\r\n{ext}a=rtcp-fb:96 nack\r\n")));
            assert!(!reports_arrivals(&format!("v=0\r\n{feedback}")));
        }

        const OFFER_WITH_CANDIDATES: &str = "v=0\r\n\
            a=candidate:1 1 udp 2122260223 192.168.1.44 51234 typ host generation 0\r\n\
            a=candidate:2 1 udp 2122194687 100.101.102.103 51235 typ host generation 0\r\n\
            a=candidate:3 1 udp 1686052607 203.0.113.9 51234 typ srflx raddr 192.168.1.44 rport 51234\r\n\
            a=candidate:4 1 udp 2122260223 abcd-1234.local 51236 typ host\r\n\
            a=candidate:5 1 tcp 1518280447 192.168.1.44 9 typ host tcptype active\r\n\
            a=candidate:6 1 udp 41885439 198.51.100.7 3478 typ relay raddr 203.0.113.9 rport 51234\r\n";

        /// Cloudflare's list names the relay over UDP on 3478 and 443 (dev's
        /// bundle, 2026-12-06), and a peer needs both: about one fresh flow in
        /// three to either port went unanswered from TEC-A4D and TEC-B4A that
        /// day, while others to the same address were answered.
        #[test]
        fn every_udp_relay_url_is_taken_in_the_bundles_order() {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("testdata/protocol/bundle/bundle-valid.json");
            let mut line: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(path).expect("the vector reads"))
                    .expect("json");
            // the list as dev's sessions route returned it, credentials aside
            line["iceServers"] = serde_json::json!([
                { "urls": ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] },
                {
                    "urls": [
                        "turn:turn.cloudflare.com:3478?transport=udp",
                        "turn:turn.cloudflare.com:3478?transport=tcp",
                        "turns:turn.cloudflare.com:5349?transport=tcp",
                        "turn:turn.cloudflare.com:443?transport=udp",
                        "turn:turn.cloudflare.com:80?transport=tcp",
                        "turns:turn.cloudflare.com:443?transport=tcp"
                    ],
                    "username": "FAKE-TURN-USERNAME",
                    "credential": "FAKE-TURN-CREDENTIAL"
                }
            ]);
            let agent_version = line["agentVersion"].as_str().expect("version").to_owned();
            let bundle = Bundle::parse(
                &line.to_string(),
                crate::bundle::BuildVersions {
                    protocol_version: crate::bundle::SWOOP_PROTOCOL_VERSION,
                    agent_version: &agent_version,
                },
            )
            .unwrap_or_else(|_| panic!("the bundle parses"));
            let (urls, username, _) = turn_server_in(&bundle).expect("a relay");
            assert_eq!(
                urls,
                [
                    ("turn.cloudflare.com".to_owned(), 3478),
                    ("turn.cloudflare.com".to_owned(), 443)
                ]
            );
            assert_eq!(username, "FAKE-TURN-USERNAME");
        }

        /// The offer that waited in the room is answered at once, and its peer
        /// asks these servers for its addresses only as it is bound.
        #[test]
        fn a_server_still_resolving_is_waited_for() {
            let (tx, resolving) = bounded::<u16>(1);
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(50));
                let _ = tx.send(3478);
            });
            let mut known = None;
            assert_eq!(resolved(&mut known, &resolving), Some(3478));
            assert_eq!(resolved(&mut known, &resolving), Some(3478), "kept for the next viewer");
        }

        #[test]
        fn a_server_nobody_is_resolving_is_not_waited_for() {
            let (tx, resolving) = bounded::<u16>(1);
            drop(tx);
            let asked = Instant::now();
            assert_eq!(resolved(&mut None, &resolving), None);
            assert!(asked.elapsed() < SERVER_WAIT / 2);
        }

        #[test]
        fn an_offers_udp_host_candidates_come_first_then_srflx_and_nothing_else() {
            let ips = offer_candidate_ips(OFFER_WITH_CANDIDATES);
            assert_eq!(
                ips,
                vec![
                    IpAddr::V4(Ipv4Addr::new(192, 168, 1, 44)),
                    IpAddr::V4(Ipv4Addr::new(100, 101, 102, 103)),
                    IpAddr::V4(Ipv4Addr::new(203, 0, 113, 9)),
                ]
            );
            assert!(offer_candidate_ips("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n").is_empty());
        }

        #[test]
        fn the_bind_address_is_the_interface_that_routes_to_the_viewer() {
            // loopback is the one route every box has: toward 127.0.0.1 the os
            // answers from 127.0.0.1, never from the internet-route interface.
            assert_eq!(bind_addr_toward(IpAddr::V4(Ipv4Addr::LOCALHOST)), Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));
            let offer = "a=candidate:1 1 udp 1 127.0.0.1 5000 typ host\r\n";
            assert_eq!(bind_addr_toward_offer(offer), Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)));
            assert_eq!(bind_addr_toward_offer("v=0\r\n"), None);
        }

        /// The re-dial's handshake ran on the session thread and stalled every
        /// peer behind it for about a second at a time (TEC-B4A, 2026-10-13).
        #[test]
        fn a_redial_never_waits_on_the_room() {
            let room = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a silent room");
            let url = format!(
                "ws://{}/v1/room/site/machine",
                room.local_addr().expect("its address")
            );
            let started = Instant::now();
            let dialing = dial_in_background(
                url,
                "site".to_owned(),
                "machine".to_owned(),
                Secret::for_tests("token"),
            )
            .expect("the dial thread starts");
            assert!(started.elapsed() < Duration::from_millis(100), "the caller waited");

            let (held, _) = room.accept().expect("the dial reached the room");
            assert!(
                matches!(dialing.try_recv(), Err(TryRecvError::Empty)),
                "still waiting on a room that says nothing"
            );
            drop(held);
            drop(room);
            assert!(matches!(
                dialing.recv_timeout(Duration::from_secs(5)),
                Ok(Err(_))
            ));
        }

        /// The first dial ran on the session thread once capture had opened: a
        /// round trip to the room in series with the 290 ms before it
        /// (TEC-B4A, 2026-12-07).
        #[test]
        fn the_first_dial_never_waits_on_the_room() {
            let room = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a silent room");
            let url = format!(
                "ws://{}/v1/room/site/machine",
                room.local_addr().expect("its address")
            );
            let started = Instant::now();
            let dialing = first_dial_in_background(
                "sid_1".to_owned(),
                url,
                "site".to_owned(),
                "machine".to_owned(),
                Secret::for_tests("token"),
            )
            .expect("the dial thread starts");
            assert!(started.elapsed() < Duration::from_millis(100), "the caller waited");

            let (held, _) = room.accept().expect("the dial reached the room");
            assert!(
                matches!(dialing.try_recv(), Err(TryRecvError::Empty)),
                "still waiting on a room that says nothing"
            );
            // a room that hangs up on every dial is walked down the ladder, then
            // reported. the listener stays: a connect to a closed port takes
            // about 2 s to be refused on windows, and a freed port can be taken
            // by a process that never answers.
            let hanging_up = thread::spawn(move || {
                for _ in 0..4 {
                    drop(room.accept());
                }
            });
            drop(held);
            assert!(matches!(
                dialing.recv_timeout(Duration::from_secs(10)),
                Ok(Err(DialFailure::Exhausted { attempts: 5, .. }))
            ));
            hanging_up.join().expect("four more dials were hung up on");
        }

        /// A room that takes one dial and passes on every text frame it hears.
        fn listening_room() -> (String, Receiver<String>) {
            use tungstenite::handshake::server::{Request, Response};

            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a room");
            let url = format!(
                "ws://{}/v1/room/site/machine",
                listener.local_addr().expect("its address")
            );
            let (tx, heard) = crossbeam_channel::unbounded();
            thread::spawn(move || {
                let Ok((stream, _)) = listener.accept() else { return };
                // the error type is tungstenite's handshake callback's, not ours.
                #[allow(clippy::result_large_err)]
                let echo = |_: &Request, mut response: Response| {
                    let value = crate::signal::SUBPROTOCOL.parse().expect("a header value");
                    response.headers_mut().insert("sec-websocket-protocol", value);
                    Ok(response)
                };
                let Ok(mut socket) = tungstenite::accept_hdr(stream, echo) else { return };
                while let Ok(frame) = socket.read() {
                    if let tungstenite::Message::Text(text) = frame {
                        let _ = tx.send(text.as_str().to_owned());
                    }
                }
            });
            (url, heard)
        }

        /// The page gave up 20 s after its offer while the streamer was still
        /// opening its capture, and came back to the same session (TEC-MBA,
        /// 2026-12-26).
        #[test]
        fn a_slow_start_keeps_its_viewers_waiting() {
            let (url, heard) = listening_room();
            let dialing = first_dial_in_background(
                "sid_1".to_owned(),
                url,
                "site".to_owned(),
                "machine".to_owned(),
                Secret::for_tests("token"),
            )
            .expect("the dial thread starts");

            let said = heard
                .recv_timeout(STARTING_AFTER + Duration::from_secs(5))
                .expect("the room hears from a machine that is still starting");
            let said: serde_json::Value = serde_json::from_str(&said).expect("json");
            assert_eq!(said, serde_json::json!({ "type": "host-ready", "sid": "sid_1" }));

            let socket = first_dial_answer(&dialing).expect("the socket is still the session's to take");
            assert!(socket.is_open());
        }

        #[test]
        fn a_starting_machine_says_so_until_the_session_takes_the_room() {
            let (url, heard) = listening_room();
            let socket = dial_room(&url, "site", "machine", "token").expect("the room answers");
            let (tx, dialing) = bounded(0);
            let every = Duration::from_millis(100);
            let holding = thread::spawn(move || hold_room(&tx, socket, "sid_1", every, every));

            for _ in 0..3 {
                heard.recv_timeout(Duration::from_secs(5)).expect("said again");
            }
            let _socket = first_dial_answer(&dialing).expect("the socket");
            holding.join().expect("the thread ends once the socket is taken");
            while heard.recv_timeout(every).is_ok() {}
            assert!(heard.recv_timeout(every * 5).is_err(), "said after the session took the room");
        }

        #[test]
        fn a_dial_thread_that_ended_without_an_answer_is_not_an_attempt() {
            let (tx, dialing) = bounded::<Result<RoomSocket, DialFailure>>(1);
            drop(tx);
            assert!(matches!(first_dial_answer(&dialing), Err(DialFailure::Lost)));
        }

        #[test]
        fn a_url_that_is_not_this_room_is_not_dialled() {
            assert!(matches!(
                dial_room("ws://127.0.0.1:9/v1/room/another/machine", "site", "machine", "token"),
                Err(DialFailure::BadUrl(_))
            ));
        }

        #[test]
        fn a_frame_rate_move_rebuilds_the_encoder_and_a_bitrate_move_does_not() {
            let want = TierEncode {
                codec: Codec::H264,
                width: 1920,
                height: 1080,
                bitrate_bps: 20_000_000,
                fps: 60,
            };
            let mut tier = TierPass::new(want);
            tier.force_irap = false;

            tier.retarget(TierEncode {
                bitrate_bps: 16_000_000,
                ..want
            });
            assert!(!tier.force_irap, "a bitrate moves in place");

            tier.retarget(TierEncode {
                bitrate_bps: 16_000_000,
                fps: 30,
                ..want
            });
            assert!(tier.force_irap, "a frame rate is a new encoder, opened at it");
            assert_eq!(tier.want.fps, 30);
        }

        /// A new tier is handed the picture already captured on the loop's very
        /// next turn. A still desktop brings nothing fresh, and waiting out a
        /// floor interval held every session's first frame back by half a
        /// second (TEC-B4A, 2026-12-06: the viewer verified, then `encoding on
        /// nvenc` 521 ms later).
        #[test]
        fn a_new_tier_takes_the_last_picture_on_its_first_turn() {
            let want = TierEncode {
                codec: Codec::H264,
                width: 1920,
                height: 1080,
                bitrate_bps: 20_000_000,
                fps: 60,
            };
            let now = Instant::now();
            let mut tier = TierPass::new(want);
            assert!(feeds(
                &mut tier.floor,
                &mut tier.gate,
                false,
                false,
                now,
                frame_interval(want.fps),
                true,
            ));
        }

        /// One tier at the session's own defaults, for the hardware tests that
        /// drive the capture thread without a roster behind them.
        fn one_tier(codec: Codec, encoded: (u32, u32)) -> TierEncode {
            TierEncode {
                codec,
                width: encoded.0,
                height: encoded.1,
                bitrate_bps: crate::session::quality::DEFAULT_BITRATE_BPS,
                fps: TARGET_FPS,
            }
        }

        /// The audit route's `type` field is closed and refuses the whole batch
        /// on an unrecognised one, so every refusal the streamer can produce
        /// has to land on a name that route knows.
        #[test]
        fn every_denial_reason_maps_onto_the_audit_routes_vocabulary() {
            assert_eq!(
                host_event_kind(DenialReason::TooManyViewers),
                HostEventKind::JoinRefused
            );
            assert_eq!(
                host_event_kind(DenialReason::JoinRateExceeded),
                HostEventKind::JoinRefused
            );
            assert_eq!(
                host_event_kind(DenialReason::OfferFingerprintMissing),
                HostEventKind::FpMismatch
            );
            assert_eq!(
                host_event_kind(DenialReason::Token(TokenError::FpMismatch)),
                HostEventKind::FpMismatch
            );
            assert_eq!(
                host_event_kind(DenialReason::Token(TokenError::Expired)),
                HostEventKind::LeaseExpired
            );
            assert_eq!(
                host_event_kind(DenialReason::Token(TokenError::BadSignature)),
                HostEventKind::JwtRejected
            );
            assert_eq!(
                host_event_kind(DenialReason::UnknownViewer),
                HostEventKind::JwtRejected
            );
        }

        /// The two vocabularies are joined in one place, so every state the
        /// governor can be in has a word on the wire rather than going
        /// unreported.
        #[test]
        fn every_governor_state_has_a_word_on_the_status_line() {
            assert_eq!(governor_phase(GovernorState::Ceiling), GovernorPhase::Ceiling);
            assert_eq!(governor_phase(GovernorState::Holding), GovernorPhase::Holding);
            assert_eq!(
                governor_phase(GovernorState::Climbing),
                GovernorPhase::Climbing
            );
            assert_eq!(governor_phase(GovernorState::Pinned), GovernorPhase::Pinned);
        }

        /// An agent update ends a session without ending it for good: the
        /// service's own stop, and stdin closing under it, tell every viewer to
        /// come back. A kill with no reason — `session_change`, `swoop_kill` —
        /// stays final.
        #[test]
        fn only_the_services_own_stop_tells_a_viewer_to_come_back() {
            assert_eq!(
                kill_left_reason(Some(KillReason::ServiceStop)),
                LeftReason::Restart
            );
            assert_eq!(kill_left_reason(None), LeftReason::Kill);
        }

        /// The frame-rate rung is enforced by feeding the encoder less often,
        /// one frame per interval of the rung.
        #[test]
        fn a_frame_rate_rung_is_one_interval() {
            use crate::session::quality::{FPS_CAPS, MIN_LADDER_FPS};

            assert_eq!(frame_interval(30), Duration::from_micros(33_333));
            assert_eq!(frame_interval(MIN_LADDER_FPS), Duration::from_micros(66_666));
            // Every rung below the top is at least a whole 60 fps frame apart,
            // so the gate actually drops something.
            for fps in FPS_CAPS.into_iter().chain([MIN_LADDER_FPS]) {
                if fps < TARGET_FPS {
                    assert!(frame_interval(fps) > frame_interval(TARGET_FPS));
                }
            }
            // A divisor that cannot be zero, whatever it is handed.
            assert_eq!(frame_interval(0), Duration::from_micros(1_000_000));
        }

        /// Frames the gate takes from ten seconds of a panel at `period_us`,
        /// each frame up to a millisecond and a half off its vsync either way.
        fn gated(period_us: u64, frames: u64, interval: Duration) -> usize {
            const JITTER_US: [i64; 6] = [0, 1_500, -1_500, 800, -1_200, 300];
            let t0 = Instant::now();
            let mut gate = RateGate::default();
            (0..frames)
                .filter(|k| {
                    let jitter = JITTER_US[*k as usize % JITTER_US.len()];
                    let at = (2_000 + k * period_us).saturating_add_signed(jitter);
                    gate.admit(t0 + Duration::from_micros(at), interval)
                })
                .count()
        }

        /// The top rung is gated like every other, because the encoder and the
        /// pacer are sized for 60 whatever the panel runs at — and the gate's
        /// slack and slots are what keep it from decimating a 60 Hz panel.
        #[test]
        fn the_top_rung_holds_a_120_hz_panel_to_60_and_passes_a_60_hz_one_whole() {
            let top = frame_interval(TARGET_FPS);
            assert_eq!(
                gated(16_667, 600, top),
                600,
                "a 60 Hz panel lost frames to jitter"
            );
            let capped = gated(8_333, 1_200, top);
            assert!(
                (599..=601).contains(&capped),
                "a 120 Hz panel came through at {capped} frames in 10 s"
            );
            let half = gated(16_667, 600, frame_interval(30));
            assert!(
                (299..=301).contains(&half),
                "a 30 fps rung took {half} of 600"
            );
        }

        /// A still desktop banks at most the one frame that ends it: after a
        /// pause the next two go, the third waits for its slot.
        #[test]
        fn a_pause_banks_one_frame_and_never_a_burst() {
            let top = frame_interval(TARGET_FPS);
            let t0 = Instant::now();
            let mut gate = RateGate::default();
            assert!(gate.admit(t0, top));
            let woke = t0 + Duration::from_secs(1);
            assert!(gate.admit(woke, top));
            assert!(gate.admit(woke + Duration::from_millis(1), top));
            assert!(!gate.admit(woke + Duration::from_millis(4), top));
            assert!(gate.admit(woke + top, top));
        }

        /// The status tick runs late whenever the loop does, so the rate is per
        /// fractional second: 174 frames over 2.9 s is a 60 Hz stream, not 87.
        #[test]
        fn the_sent_rate_is_counted_over_fractional_seconds() {
            assert_eq!(per_second(174, Duration::from_millis(2_900)), 60);
            assert_eq!(per_second(120, Duration::from_secs(2)), 60);
            assert_eq!(per_second(7, Duration::ZERO), 0);
        }

        /// The route validates `reason` against `^[a-z0-9_]{1,48}$` and refuses
        /// the batch on a miss, so the finer vocabulary has to survive the trip.
        #[test]
        fn every_denial_reason_is_a_code_the_route_will_accept() {
            let reasons = [
                DenialReason::TooManyViewers,
                DenialReason::JoinTooSoon,
                DenialReason::JoinRateExceeded,
                DenialReason::UnknownViewer,
                DenialReason::OfferFingerprintMissing,
                DenialReason::ViewerMismatch,
                DenialReason::Token(TokenError::Malformed),
                DenialReason::Token(TokenError::JtiReplayed),
            ];
            for reason in reasons {
                let code = reason.reason();
                assert!((1..=48).contains(&code.len()), "{code} is the wrong length");
                assert!(
                    code.bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'),
                    "{code} is not a reason code"
                );
            }
        }

        /// The host half of the session on real hardware: duplication →
        /// downscale-if-needed → encoder, plus injection → the pointer the
        /// cursor tracker reports, driven by the same threads the session
        /// spawns with nothing stubbed.
        ///
        /// **It moves the real mouse pointer on this machine**, twice, because
        /// that is the only way to prove the cursor stream: the tracker emits
        /// on a change and a stationary desktop is silent by design (20.4% of
        /// frames carry no pointer news at all).
        ///
        /// The room half cannot be tested from here — it needs a bundle minted
        /// by the api for this machine, which is the `run` invocation in this
        /// module's head comment.
        #[test]
        #[ignore = "captures this box's real desktop, opens its encoder and moves the pointer"]
        fn end_to_end_picture() {
            let outputs = platform::enumerate_outputs().expect("the platform enumerates its outputs");
            assert!(!outputs.is_empty(), "no attached output to duplicate");
            let output = primary(&outputs).clone();
            let space = output.clone();

            let backends = select::probe_chain(None);
            let caps: Vec<CodecCaps> = backends
                .iter()
                .flat_map(|backend| backend.codecs.iter().cloned())
                .collect();
            assert!(!caps.is_empty(), "no encoder backend on this machine");
            let codec = caps[0].codec;
            let limits = limits_for(&caps, codec).expect("the codec it just reported");

            let clock = HostClock::new(
                platform::clock::hz().expect("a host clock"),
                crate::bundle::TimeAnchor::new(0),
                0,
            );
            let stop = Arc::new(AtomicBool::new(false));
            let (tx, rx) = bounded::<FromWorker>(WORKER_QUEUE);
            let (capture_tx, capture_rx) = bounded::<ToCapture>(8);
            let handle = {
                let stop = Arc::clone(&stop);
                thread::spawn(move || {
                    capture_thread(
                        output,
                        backends,
                        clock,
                        tx,
                        capture_rx,
                        stop,
                        Arc::default(),
                    )
                })
            };

            let source = match rx.recv_timeout(CAPTURE_OPEN_TIMEOUT) {
                Ok(FromWorker::Opened { width, height }) => (width, height),
                Ok(FromWorker::Failed(exit)) => {
                    stop.store(true, Ordering::Relaxed);
                    panic!("capture did not open: exit {}", exit.code());
                }
                _ => {
                    stop.store(true, Ordering::Relaxed);
                    panic!("capture said nothing within {CAPTURE_OPEN_TIMEOUT:?}");
                }
            };
            let encoded = match scale::plan(source, limits) {
                Plan::AsIs => source,
                Plan::Downscale { width, height } => (width, height),
                Plan::Refuse => panic!("{source:?} has no legal encode size"),
            };
            capture_tx
                .send(ToCapture::Tiers(vec![one_tier(codec, encoded)]))
                .expect("the capture thread is running");

            // The pointer has to actually move, or the tracker has nothing to
            // report — and a move injected here is the same call the input
            // thread makes, so it proves that half at the same time. Paced on
            // the clock and not on frames: a busy desktop delivers 60 frames a
            // second and an idle one delivers none, and the pointer has to move
            // somewhere it was not already sitting either way.
            let mut injector = InputInjector::new(PointerSpace::from_output(&space));
            let spots = [(0.25f32, 0.25f32), (0.75, 0.65), (0.4, 0.8), (0.6, 0.2)];
            let mut spot = 0usize;
            let mut next_move = Instant::now();

            let deadline = Instant::now() + Duration::from_secs(3);
            let (mut frames, mut iraps, mut bytes) = (0u32, 0u32, 0usize);
            let (mut positions, mut shapes) = (0u32, 0u32);
            while Instant::now() < deadline {
                if Instant::now() >= next_move {
                    let (x, y) = spots[spot % spots.len()];
                    spot += 1;
                    injector
                        .inject(&InputEvent::MouseMove { x, y })
                        .expect("the injector reaches this desktop");
                    next_move = Instant::now() + Duration::from_millis(200);
                }
                match rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(FromWorker::Frame(frame)) => {
                        frames += 1;
                        bytes += frame.data.len();
                        iraps += u32::from(frame.is_irap);
                    }
                    Ok(FromWorker::Cursor(channel::Cursor::Cpos { .. })) => positions += 1,
                    Ok(FromWorker::Cursor(channel::Cursor::Cshape { .. })) => shapes += 1,
                    Ok(FromWorker::Failed(exit)) => panic!("capture failed: exit {}", exit.code()),
                    Ok(_) => {}
                    // A static desktop is silent, which is the normal case and
                    // not a reason to stop looking.
                    Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
                    Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
                }
            }
            stop.store(true, Ordering::Relaxed);
            let _ = capture_tx.send(ToCapture::Stop);
            let _ = handle.join();

            println!(
                "swoop capture: {source:?} -> {encoded:?} {}, {frames} frames ({iraps} irap, \
                 {bytes} bytes), {positions} cpos, {shapes} cshape",
                codec_wire_name(codec)
            );
            assert!(frames > 0, "no encoded frame in five seconds");
            assert_eq!(iraps, 1, "a session opens with exactly one irap and no needless rebuild");
            assert!(positions > 0, "the injected pointer moves produced no cpos");
        }

        /// A display mode changed under the real capture and input threads:
        /// duplication, cursor, encoder and injector, everything a session
        /// runs but the network. Start it, then change display modes from
        /// another process while it runs, and leave the last change in place
        /// until it ends. `SWOOP_SOAK_S` is how long it runs (30 by default)
        /// and `SWOOP_SOAK_OUTPUT` the output it captures (the primary by
        /// default). It answers `SourceSize` and `Output` the way the session
        /// does, and wants frames still arriving at the end at the size the
        /// output ended on, and a tap landing where it was tapped. It moves
        /// the real pointer, and puts it back.
        ///
        /// Before the fix a change that landed while a frame was held ended
        /// capture with exit 12, about one change in two on TEC-B4A, and a tap
        /// after any change landed in the old rect.
        ///
        /// ```text
        /// cd agent/swoop
        /// cargo test --lib session::host::tests::a_mode_change -- --ignored --nocapture
        /// ```
        ///
        /// Expected on TEC-B4A, its primary taken from 1080p to 4K: `swoop mode
        /// change: 1 rebuild(s), N frames, \\.\DISPLAY2 ended at (3840, 2160)`
        /// with N in the hundreds.
        ///
        /// On a Mac, with the features and the display awake as `capture::sck`
        /// says, and the run's Screen Recording and Accessibility grants:
        ///
        /// ```text
        /// CMAKE_POLICY_VERSION_MINIMUM=3.5 cargo test --locked --no-default-features \
        ///     --features encode-videotoolbox,audio-opus --lib \
        ///     session::host::tests::a_mode_change -- --ignored --nocapture
        /// ```
        ///
        /// Before the fix a Mac's stream went on at the size it was opened
        /// at and nothing was rebuilt, so this failed on its rebuild count.
        #[cfg(any(windows, target_os = "macos"))]
        #[test]
        #[ignore = "captures this box's real desktop, opens its encoder and moves the pointer while its display modes are changed"]
        fn a_mode_change_leaves_the_picture_and_the_pointer_working() {
            let outputs = platform::enumerate_outputs().expect("the platform enumerates its outputs");
            let output = match std::env::var("SWOOP_SOAK_OUTPUT") {
                Ok(name) => outputs
                    .iter()
                    .find(|output| output.device_name == name)
                    .expect("no such attached output"),
                Err(_) => primary(&outputs),
            }
            .clone();
            let name = output.device_name.clone();
            let mut rect = output.desktop_rect;
            let soak = Duration::from_secs(
                std::env::var("SWOOP_SOAK_S")
                    .ok()
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(30),
            );

            let backends = select::probe_chain(None);
            let caps: Vec<CodecCaps> = backends
                .iter()
                .flat_map(|backend| backend.codecs.iter().cloned())
                .collect();
            assert!(!caps.is_empty(), "no encoder backend on this machine");
            let codec = caps[0].codec;
            let limits = limits_for(&caps, codec).expect("the codec it just reported");
            let tier = |source: (u32, u32)| match scale::plan(source, limits) {
                Plan::AsIs => one_tier(codec, source),
                Plan::Downscale { width, height } => one_tier(codec, (width, height)),
                Plan::Refuse => panic!("{source:?} has no legal encode size"),
            };

            let clock = HostClock::new(
                platform::clock::hz().expect("a host clock"),
                crate::bundle::TimeAnchor::new(0),
                0,
            );
            let stop = Arc::new(AtomicBool::new(false));
            let (tx, rx) = bounded::<FromWorker>(WORKER_QUEUE);
            let (capture_tx, capture_rx) = bounded::<ToCapture>(8);
            let (input_tx, input_rx) = bounded::<ToInput>(8);
            let input_handle = {
                let (tx, stop) = (tx.clone(), Arc::clone(&stop));
                let space = PointerSpace::from_output(&output);
                thread::spawn(move || input_thread(space, tx, input_rx, stop))
            };
            let handle = {
                let stop = Arc::clone(&stop);
                thread::spawn(move || {
                    capture_thread(output, backends, clock, tx, capture_rx, stop, Arc::default())
                })
            };

            let mut source = match rx.recv_timeout(CAPTURE_OPEN_TIMEOUT) {
                Ok(FromWorker::Opened { width, height }) => (width, height),
                _ => {
                    stop.store(true, Ordering::Relaxed);
                    panic!("capture did not open within {CAPTURE_OPEN_TIMEOUT:?}");
                }
            };
            let mut want = tier(source);
            capture_tx
                .send(ToCapture::Tiers(vec![want]))
                .expect("the capture thread is running");
            let _pointer = PointerPutBack::hold();

            let started = Instant::now();
            // every duplication reports its output, the first one included
            let mut reports = 0u32;
            let mut frames = 0u32;
            let mut last: Option<(Instant, (u32, u32))> = None;
            let mut failed = None;
            while started.elapsed() < soak {
                match rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(FromWorker::Frame(frame)) => {
                        frames += 1;
                        last = Some((Instant::now(), (frame.width, frame.height)));
                    }
                    Ok(FromWorker::SourceSize { width, height }) => {
                        source = (width, height);
                        want = tier(source);
                        capture_tx
                            .send(ToCapture::Tiers(vec![want]))
                            .expect("the capture thread is running");
                    }
                    Ok(FromWorker::Output(output)) => {
                        reports += 1;
                        rect = output.desktop_rect;
                        input_tx
                            .send(ToInput::Space(PointerSpace::from_output(&output)))
                            .expect("the input thread is running");
                    }
                    Ok(FromWorker::Failed(exit)) => {
                        failed = Some((started.elapsed(), exit.code()));
                        break;
                    }
                    Ok(_) => {}
                    Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
                    Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
                }
            }

            let mut misses = Vec::new();
            if failed.is_none() {
                for point in [(0.25f32, 0.75f32), (0.9, 0.1), (0.5, 0.5)] {
                    let (at, spot) = tap(&input_tx, rect, point);
                    println!("swoop mode change: tap {point:?} -> {at:?}, wanted {spot:?}");
                    if !within_a_pixel(at, spot) {
                        misses.push(format!("{point:?} -> {at:?}, not {spot:?}"));
                    }
                }
            }
            stop.store(true, Ordering::Relaxed);
            let _ = capture_tx.send(ToCapture::Stop);
            let _ = input_tx.send(ToInput::Stop);
            let _ = handle.join();
            let _ = input_handle.join();

            let rebuilds = reports.saturating_sub(1);
            println!("swoop mode change: {rebuilds} rebuild(s), {frames} frames, {name} ended at {source:?}");
            if let Some((at, code)) = failed {
                panic!("capture ended {} ms in at {source:?}: exit {code}", at.as_millis());
            }
            assert!(rebuilds > 0, "no display mode changed while this ran");
            // what capture said the output is, against what the system says now
            let now = platform::enumerate_outputs().expect("the platform enumerates its outputs");
            let now = now
                .iter()
                .find(|output| output.device_name == name)
                .expect("the output is still attached");
            assert_eq!(rect, now.desktop_rect, "capture reported another rect than {name} has");
            assert_eq!(
                source,
                (rect.width() as u32, rect.height() as u32),
                "the source is not the output's size"
            );
            let (at, size) = last.expect("no encoded frame at all");
            assert!(
                at.elapsed() < Duration::from_secs(5),
                "the last encoded frame is {} ms old",
                at.elapsed().as_millis()
            );
            assert_eq!(size, (want.width, want.height), "the last frame is not the tier's size");
            assert!(misses.is_empty(), "taps landed off {name}'s rect {rect:?}: {misses:?}");
        }

        /// The two things Task 5.1 added to the capture thread, on the real
        /// duplication: a pause actually closes it, and a resume opens the next
        /// one — plus the floor, which is the only reason frames keep arriving
        /// while nothing on this desktop moves.
        ///
        /// **Do not touch the mouse or keyboard while it runs**: the floor half
        /// only proves anything on a still desktop. A busy one delivers 60 fps
        /// and the assertion passes for the wrong reason, which is why the
        /// count it wants is small.
        ///
        /// ```text
        /// cd agent/swoop
        /// cargo test --lib session::host::tests::pause_closes_the_duplication -- --ignored --nocapture
        /// ```
        ///
        /// Expected on the dev box: `swoop pause: N frames still, 0 while
        /// paused, M after the resume` with N ≥ 2 and M ≥ 1.
        #[test]
        #[ignore = "captures this box's real desktop and opens its encoder"]
        fn pause_closes_the_duplication_and_the_floor_holds_a_still_desktop() {
            let outputs = platform::enumerate_outputs().expect("the platform enumerates its outputs");
            assert!(!outputs.is_empty(), "no attached output to duplicate");
            let output = primary(&outputs).clone();

            let backends = select::probe_chain(None);
            let caps: Vec<CodecCaps> = backends
                .iter()
                .flat_map(|backend| backend.codecs.iter().cloned())
                .collect();
            assert!(!caps.is_empty(), "no encoder backend on this machine");
            let codec = caps[0].codec;
            let limits = limits_for(&caps, codec).expect("the codec it just reported");

            let clock = HostClock::new(
                platform::clock::hz().expect("a host clock"),
                crate::bundle::TimeAnchor::new(0),
                0,
            );
            let stop = Arc::new(AtomicBool::new(false));
            let (tx, rx) = bounded::<FromWorker>(WORKER_QUEUE);
            let (capture_tx, capture_rx) = bounded::<ToCapture>(8);
            let handle = {
                let stop = Arc::clone(&stop);
                thread::spawn(move || {
                    capture_thread(
                        output,
                        backends,
                        clock,
                        tx,
                        capture_rx,
                        stop,
                        Arc::default(),
                    )
                })
            };

            let source = match rx.recv_timeout(CAPTURE_OPEN_TIMEOUT) {
                Ok(FromWorker::Opened { width, height }) => (width, height),
                _ => {
                    stop.store(true, Ordering::Relaxed);
                    panic!("capture did not open within {CAPTURE_OPEN_TIMEOUT:?}");
                }
            };
            let encoded = match scale::plan(source, limits) {
                Plan::AsIs => source,
                Plan::Downscale { width, height } => (width, height),
                Plan::Refuse => panic!("{source:?} has no legal encode size"),
            };
            /// Frames in a window, and nothing else — the cursor and the size
            /// messages are not what this test is about.
            fn frames(rx: &Receiver<FromWorker>, window: Duration) -> u32 {
                let deadline = Instant::now() + window;
                let mut seen = 0;
                while let Some(left) = deadline.checked_duration_since(Instant::now()) {
                    match rx.recv_timeout(left) {
                        Ok(FromWorker::Frame(_)) => seen += 1,
                        Ok(FromWorker::Failed(exit)) => panic!("capture failed: {}", exit.code()),
                        Ok(_) => {}
                        Err(_) => break,
                    }
                }
                seen
            }

            capture_tx
                .send(ToCapture::Tiers(vec![one_tier(codec, encoded)]))
                .expect("the capture thread is running");
            let still = frames(&rx, Duration::from_millis(1_500));

            capture_tx
                .send(ToCapture::Pause)
                .expect("the capture thread is running");
            // Whatever was already in flight when the pause was read is not a
            // capture that kept running.
            let _ = frames(&rx, Duration::from_millis(300));
            let paused = frames(&rx, Duration::from_secs(1));

            capture_tx
                .send(ToCapture::Resume)
                .expect("the capture thread is running");
            // A new duplication is a new device and a new encoder; the pass
            // re-opens them from the tier set it kept across the pause, so this
            // is only here to prove the resume does not need telling again.
            let resumed = frames(&rx, Duration::from_secs(5));

            stop.store(true, Ordering::Relaxed);
            let _ = capture_tx.send(ToCapture::Stop);
            let _ = handle.join();

            println!(
                "swoop pause: {still} frames still, {paused} while paused, {resumed} after the resume"
            );
            assert!(still >= 2, "the floor did not feed a still desktop");
            assert_eq!(paused, 0, "capture kept running behind a cleared indicator");
            assert!(resumed >= 1, "the resume did not re-open the duplication");
        }

        /// Swoop-clarity task 3.3 on the real capture thread: a picture that
        /// stops moving is repeated at its rung's rate for half a second on
        /// NVENC, and only at the floor on any other backend (mf-sw here).
        ///
        /// **Do not touch the mouse or keyboard while it runs**, and leave the
        /// rest of the primary display still: anything else that repaints there
        /// is a fresh frame (a spinner counts, even under the popup), and the
        /// test refuses to judge a screen that sent more than 2 frames in 350 ms
        /// before the popup moved.
        ///
        /// ```text
        /// cd agent/swoop
        /// cargo test --lib session::host::tests::a_still_screen_refines -- --ignored --nocapture
        /// ```
        ///
        /// Expected on the dev box: `swoop refine: in 350 ms of a still screen
        /// nvenc sent A frames and mf-sw B; 100 to 450 ms after the last paint,
        /// N and M` with A and B ≤ 2, N ≥ 10 and M ≤ 2.
        #[cfg(windows)]
        #[test]
        #[ignore = "paints a window on this box's real desktop, captures it and opens its encoder"]
        fn a_still_screen_refines_after_motion() {
            // nvenc first: on the dev box an nvenc session opened after this
            // process probed the media foundation rungs fails
            // NV_ENC_ERR_INVALID_VERSION
            let probed = select::probe_chain(None);
            let mut soft = probed.clone();
            let (on, on_still, refined) = frames_after_motion(probed);
            while !soft.iter().any(|caps| caps.backend == "mf-sw") && select::probe_further(&mut soft) {}
            let soft: Vec<BackendCaps> = soft.into_iter().filter(|caps| caps.backend == "mf-sw").collect();
            let (off, off_still, floored) = frames_after_motion(soft);
            println!(
                "swoop refine: in 350 ms of a still screen {} sent {on_still} frames and {} {off_still}; \
                 100 to 450 ms after the last paint, {refined} and {floored}",
                on.unwrap_or("nothing"),
                off.unwrap_or("nothing")
            );
            assert_eq!(on, Some("nvenc"), "the probed chain did not encode on nvenc");
            assert_eq!(off, Some("mf-sw"), "the filtered chain did not encode on mf-sw");
            // a display that repaints on its own feeds fresh frames all along,
            // and the counts below would pass or fail for the wrong reason
            assert!(
                on_still <= 2 && off_still <= 2,
                "the primary display is not still: something on it repaints on its own"
            );
            assert!(refined >= 10, "nvenc did not repeat the still picture at its rung");
            assert!(floored <= 2, "mf-sw repeated a still picture faster than the floor");
        }

        /// One capture thread on the primary display over `backends`, with a
        /// popup on it: left still, then painted white and black in turn every
        /// 16 ms for a second, then still again. The backend the thread
        /// reported, and how many encoded frames arrived in 350 ms of the first
        /// stillness and between 100 and 450 ms after the last paint.
        #[cfg(windows)]
        fn frames_after_motion(backends: Vec<BackendCaps>) -> (Option<&'static str>, usize, usize) {
            let outputs = platform::enumerate_outputs().expect("the platform enumerates its outputs");
            let output = primary(&outputs).clone();
            let caps = select::codec_caps(&backends);
            assert!(!caps.is_empty(), "no encoder backend in {backends:?}");
            let codec = caps[0].codec;
            let limits = limits_for(&caps, codec).expect("the codec it just reported");

            let clock = HostClock::new(
                platform::clock::hz().expect("a host clock"),
                crate::bundle::TimeAnchor::new(0),
                0,
            );
            let stop = Arc::new(AtomicBool::new(false));
            let (tx, rx) = bounded::<FromWorker>(WORKER_QUEUE);
            let (capture_tx, capture_rx) = bounded::<ToCapture>(8);
            let handle = {
                let stop = Arc::clone(&stop);
                thread::spawn(move || {
                    capture_thread(output, backends, clock, tx, capture_rx, stop, Arc::default())
                })
            };
            let source = match rx.recv_timeout(CAPTURE_OPEN_TIMEOUT) {
                Ok(FromWorker::Opened { width, height }) => (width, height),
                _ => {
                    stop.store(true, Ordering::Relaxed);
                    panic!("capture did not open within {CAPTURE_OPEN_TIMEOUT:?}");
                }
            };
            let encoded = match scale::plan(source, limits) {
                Plan::AsIs => source,
                Plan::Downscale { width, height } => (width, height),
                Plan::Refuse => panic!("{source:?} has no legal encode size"),
            };
            capture_tx
                .send(ToCapture::Tiers(vec![one_tier(codec, encoded)]))
                .expect("the capture thread is running");

            // the primary display's top-left is the desktop's origin
            let popup = Popup::open(100, 100);
            let mut backend = None;
            // the encoder opens, and anything the popup's arrival started ends
            arrivals(&rx, Instant::now() + Duration::from_secs(1), &mut backend);
            let still = arrivals(&rx, Instant::now() + Duration::from_millis(350), &mut backend).len();
            let moving = Instant::now() + Duration::from_secs(1);
            let mut white = false;
            let painted = loop {
                white = !white;
                popup.paint(white);
                let painted = Instant::now();
                arrivals(&rx, painted + Duration::from_millis(16), &mut backend);
                if Instant::now() >= moving {
                    break painted;
                }
            };
            let seen = arrivals(&rx, painted + Duration::from_millis(600), &mut backend);
            drop(popup);

            stop.store(true, Ordering::Relaxed);
            let _ = capture_tx.send(ToCapture::Stop);
            let _ = handle.join();

            let counted = (painted + Duration::from_millis(100))..=(painted + Duration::from_millis(450));
            (backend, still, seen.iter().filter(|at| counted.contains(at)).count())
        }

        /// When each encoded frame arrived before `until`, noting the backend
        /// if the capture thread reports one meanwhile.
        #[cfg(windows)]
        fn arrivals(rx: &Receiver<FromWorker>, until: Instant, backend: &mut Option<&'static str>) -> Vec<Instant> {
            let mut seen = Vec::new();
            while let Some(left) = until.checked_duration_since(Instant::now()) {
                match rx.recv_timeout(left) {
                    Ok(FromWorker::Frame(_)) => seen.push(Instant::now()),
                    Ok(FromWorker::Backend(name)) => *backend = Some(name),
                    Ok(FromWorker::Failed(exit)) => panic!("capture failed: {}", exit.code()),
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            seen
        }

        /// TEC-C3A on this box: NVENC answers H.265, the viewer is answered
        /// H.265, and the first frame fails `NV_ENC_ERR_NO_ENCODE_DEVICE`
        /// (the seam's, standing in for a display on another adapter).
        /// Capture holds while the page comes back, about two seconds, and
        /// the offer it comes back with is served H.264 on the hardware MFT
        /// by the same capture thread. A popup on the primary display is
        /// painted throughout, so there is always a next frame.
        ///
        /// Before the fix the frame after the eviction ended capture with
        /// exit 13.
        ///
        /// ```text
        /// cd agent/swoop
        /// cargo test --lib session::host::tests::a_codec_nvenc_took -- --ignored --nocapture
        /// ```
        #[cfg(windows)]
        #[test]
        #[ignore = "paints a window on this box's real desktop, captures it and opens its hardware mft"]
        fn a_codec_nvenc_took_with_it_is_served_on_the_rung_below_after_a_new_offer() {
            let outputs = platform::enumerate_outputs().expect("the platform enumerates its outputs");
            let output = primary(&outputs).clone();
            let limits = |codec, max| CodecCaps {
                codec,
                max_width: max,
                max_height: max,
            };
            // what the A6000 answered, from the card the display is not on
            let backends = vec![BackendCaps {
                backend: "nvenc",
                codecs: vec![limits(Codec::H265, 8192), limits(Codec::H264, 4096)],
                accepts_bgra_texture: true,
                max_fps: 60,
                concurrent_sessions: 8,
            }];
            let probed = select::codec_caps(&backends);
            *select::FAILS_FIRST_FRAME.lock().expect("the seam") = Some("nvenc");

            let clock = HostClock::new(
                platform::clock::hz().expect("a host clock"),
                crate::bundle::TimeAnchor::new(0),
                0,
            );
            let stop = Arc::new(AtomicBool::new(false));
            let (tx, rx) = bounded::<FromWorker>(WORKER_QUEUE);
            let (capture_tx, capture_rx) = bounded::<ToCapture>(8);
            let handle = {
                let stop = Arc::clone(&stop);
                thread::spawn(move || {
                    capture_thread(output, backends, clock, tx, capture_rx, stop, Arc::default())
                })
            };
            let source = match rx.recv_timeout(CAPTURE_OPEN_TIMEOUT) {
                Ok(FromWorker::Opened { width, height }) => (width, height),
                _ => {
                    stop.store(true, Ordering::Relaxed);
                    panic!("capture did not open within {CAPTURE_OPEN_TIMEOUT:?}");
                }
            };
            let tier = |caps: &[CodecCaps], codec| {
                let encoded = match scale::plan(source, limits_for(caps, codec).expect("a codec it lists")) {
                    Plan::AsIs => source,
                    Plan::Downscale { width, height } => (width, height),
                    Plan::Refuse => panic!("{source:?} has no legal encode size"),
                };
                one_tier(codec, encoded)
            };
            let offer = "m=video 9 UDP/TLS/RTP/SAVPF 96 98\r\na=rtpmap:96 H264/90000\r\na=rtpmap:98 H265/90000\r\n";
            let answered = pick_codec(offer, &[Codec::H265, Codec::H264]).expect("the first offer");
            assert_eq!(answered, Codec::H265);
            capture_tx
                .send(ToCapture::Tiers(vec![tier(&probed, answered)]))
                .expect("the capture thread is running");

            let popup = Popup::open(100, 100);
            let evicted = painting(&popup, &rx, Duration::from_secs(5), |heard| heard.rungs.is_some());
            let held = painting(&popup, &rx, Duration::from_secs(2), |_| false);
            let left = evicted.rungs.clone().unwrap_or_default();
            let codecs: Vec<Codec> = left.iter().map(|c| c.codec).collect();
            let again = pick_codec(offer, &codecs);
            let mut served = Heard::default();
            if let (None, None, Some(codec)) = (evicted.failed, held.failed, again) {
                // the session's side: its one viewer went, and the one that
                // came back is answered with what is left
                capture_tx.send(ToCapture::Pause).expect("the capture thread is running");
                capture_tx.send(ToCapture::Resume).expect("the capture thread is running");
                capture_tx
                    .send(ToCapture::Tiers(vec![tier(&left, codec)]))
                    .expect("the capture thread is running");
                served = painting(&popup, &rx, Duration::from_secs(3), |_| false);
            }
            drop(popup);
            stop.store(true, Ordering::Relaxed);
            let _ = capture_tx.send(ToCapture::Stop);
            let _ = handle.join();
            *select::FAILS_FIRST_FRAME.lock().expect("the seam") = None;

            println!(
                "swoop codec fallback: left {codecs:?}, the new offer answered {again:?}, \
                 {} frames on {}",
                served.frames,
                served.backend.unwrap_or("nothing")
            );
            for (when, heard) in [("the eviction", &evicted), ("the hold", &held), ("the new offer", &served)] {
                if let Some(exit) = heard.failed {
                    panic!("capture exited {} during {when}", exit.code());
                }
            }
            assert!(evicted.rungs.is_some(), "capture did not say nvenc left within 5 s");
            assert_eq!(codecs, [Codec::H264], "the hardware mft is h.264 only");
            assert_eq!(again, Some(Codec::H264));
            assert_eq!(served.backend, Some("mf-hw"));
            assert!(served.frames > 0, "no h.264 frame in 3 s");
        }

        /// What capture said while a popup was painted.
        #[cfg(windows)]
        #[derive(Default)]
        struct Heard {
            frames: usize,
            backend: Option<&'static str>,
            rungs: Option<Vec<CodecCaps>>,
            failed: Option<Exit>,
        }

        /// Paint `popup` white and black in turn every 16 ms, for `within` or
        /// until capture fails or `done` holds.
        #[cfg(windows)]
        fn painting(
            popup: &Popup,
            rx: &Receiver<FromWorker>,
            within: Duration,
            done: impl Fn(&Heard) -> bool,
        ) -> Heard {
            let until = Instant::now() + within;
            let mut heard = Heard::default();
            let mut white = false;
            while Instant::now() < until && heard.failed.is_none() && !done(&heard) {
                white = !white;
                popup.paint(white);
                let turn = Instant::now() + Duration::from_millis(16);
                while let Some(left) = turn.checked_duration_since(Instant::now()) {
                    match rx.recv_timeout(left) {
                        Ok(FromWorker::Frame(_)) => heard.frames += 1,
                        Ok(FromWorker::Backend(name)) => heard.backend = Some(name),
                        Ok(FromWorker::Rungs(rungs)) => heard.rungs = Some(rungs),
                        Ok(FromWorker::Failed(exit)) => heard.failed = Some(exit),
                        Ok(_) => {}
                        Err(_) => break,
                    }
                }
            }
            heard
        }

        /// A topmost 200x200 popup the test paints, closed when it drops. A
        /// system `STATIC` window, so there is no class to register, shown
        /// without taking the focus.
        #[cfg(windows)]
        struct Popup(windows::Win32::Foundation::HWND);

        #[cfg(windows)]
        impl Popup {
            const SIZE: i32 = 200;

            fn open(x: i32, y: i32) -> Self {
                use windows::core::w;
                use windows::Win32::UI::WindowsAndMessaging::{
                    CreateWindowExW, ShowWindow, SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE,
                    WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
                };

                let hwnd = unsafe {
                    CreateWindowExW(
                        WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                        w!("STATIC"),
                        w!(""),
                        WS_POPUP,
                        x,
                        y,
                        Self::SIZE,
                        Self::SIZE,
                        None,
                        None,
                        None,
                        None,
                    )
                }
                .expect("a popup on this desktop");
                let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
                Self(hwnd)
            }

            /// Fill it white or black, after the messages it is owed.
            fn paint(&self, white: bool) {
                use windows::Win32::Foundation::{COLORREF, RECT};
                use windows::Win32::Graphics::Gdi::{
                    CreateSolidBrush, DeleteObject, FillRect, GdiFlush, GetDC, ReleaseDC,
                };
                use windows::Win32::UI::WindowsAndMessaging::{DispatchMessageW, PeekMessageW, MSG, PM_REMOVE};

                let area = RECT {
                    left: 0,
                    top: 0,
                    right: Self::SIZE,
                    bottom: Self::SIZE,
                };
                unsafe {
                    let mut msg = MSG::default();
                    while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                        DispatchMessageW(&msg);
                    }
                    let dc = GetDC(Some(self.0));
                    let brush = CreateSolidBrush(COLORREF(if white { 0x00ff_ffff } else { 0 }));
                    FillRect(dc, &area, brush);
                    let _ = DeleteObject(brush.into());
                    let _ = GdiFlush();
                    ReleaseDC(Some(self.0), dc);
                }
            }
        }

        #[cfg(windows)]
        impl Drop for Popup {
            fn drop(&mut self) {
                let _ = unsafe { windows::Win32::UI::WindowsAndMessaging::DestroyWindow(self.0) };
            }
        }

        /// The system pointer, put back where a hardware test found it.
        #[cfg(windows)]
        struct PointerPutBack(windows::Win32::Foundation::POINT);

        #[cfg(windows)]
        impl PointerPutBack {
            fn hold() -> Self {
                let mut was = windows::Win32::Foundation::POINT::default();
                unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut was) }
                    .expect("the pointer's position");
                Self(was)
            }
        }

        #[cfg(windows)]
        impl Drop for PointerPutBack {
            fn drop(&mut self) {
                let _ = unsafe {
                    windows::Win32::UI::WindowsAndMessaging::SetCursorPos(self.0.x, self.0.y)
                };
            }
        }

        /// Where the system pointer is, in the virtual desktop's pixels.
        #[cfg(windows)]
        fn pointer_pixel() -> (i32, i32) {
            let mut at = windows::Win32::Foundation::POINT::default();
            unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut at) }
                .expect("the pointer's position");
            (at.x, at.y)
        }

        #[cfg(target_os = "macos")]
        struct PointerPutBack(objc2_core_foundation::CGPoint);

        #[cfg(target_os = "macos")]
        impl PointerPutBack {
            fn hold() -> Self {
                Self(mac_pointer())
            }
        }

        #[cfg(target_os = "macos")]
        impl Drop for PointerPutBack {
            fn drop(&mut self) {
                use objc2_core_graphics::{CGEvent, CGEventTapLocation, CGEventType, CGMouseButton};
                if let Some(event) =
                    CGEvent::new_mouse_event(None, CGEventType::MouseMoved, self.0, CGMouseButton::Left)
                {
                    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&*event));
                }
            }
        }

        /// Where the system pointer is, in global points.
        #[cfg(target_os = "macos")]
        fn mac_pointer() -> objc2_core_foundation::CGPoint {
            use objc2_core_graphics::CGEvent;
            CGEvent::new(None)
                .map(|event| CGEvent::location(Some(&*event)))
                .expect("the pointer's position")
        }

        /// Where the system pointer is, as a pixel of the display it is on
        /// (decision 13): the space the rect capture reports is in, whether
        /// or not that rect is still the display's. Off every display, as a
        /// pointer left from before a mode change can read until the tap's
        /// move lands, it is a pixel of the main display, not clamped to it.
        #[cfg(target_os = "macos")]
        fn pointer_pixel() -> (i32, i32) {
            use crate::platform::macos::{display_ids, display_pixel_rect, display_point_rect};
            let at = mac_pointer();
            let on = |id: &u32| {
                let (x, y, width, height) = display_point_rect(*id);
                (x..x + width).contains(&at.x) && (y..y + height).contains(&at.y)
            };
            let id = display_ids()
                .into_iter()
                .find(on)
                .unwrap_or_else(|| objc2_core_graphics::CGMainDisplayID());
            let (x, y, width, height) = display_point_rect(id);
            let pixels = display_pixel_rect(id);
            (
                pixels.left + ((at.x - x) * f64::from(pixels.width()) / width.max(1.0)).floor() as i32,
                pixels.top + ((at.y - y) * f64::from(pixels.height()) / height.max(1.0)).floor() as i32,
            )
        }

        /// One pixel of slack: `SendInput` rounds through 0..65535, and a Mac
        /// pointer posted in points reads back in the cell it fell in.
        #[cfg(any(windows, target_os = "macos"))]
        fn within_a_pixel(at: (i32, i32), want: (i32, i32)) -> bool {
            (at.0 - want.0).abs() <= 1 && (at.1 - want.1).abs() <= 1
        }

        /// Move the pointer to a viewer point through the input thread: where
        /// the system pointer went, and where that point of `rect` is. The
        /// picture is the desktop as displayed, so a viewer point is that
        /// point of the desktop rect. Waits up to a second for the two to meet.
        #[cfg(any(windows, target_os = "macos"))]
        fn tap(
            input_tx: &Sender<ToInput>,
            rect: crate::capture::Rect,
            (x, y): (f32, f32),
        ) -> ((i32, i32), (i32, i32)) {
            input_tx
                .send(ToInput::Inject(vec![InputEvent::MouseMove { x, y }]))
                .expect("the input thread is running");
            let want = (
                rect.left + (f64::from(x) * f64::from(rect.width() - 1)).round() as i32,
                rect.top + (f64::from(y) * f64::from(rect.height() - 1)).round() as i32,
            );
            let deadline = Instant::now() + Duration::from_secs(1);
            loop {
                let at = pointer_pixel();
                if within_a_pixel(at, want) || Instant::now() >= deadline {
                    return (at, want);
                }
                thread::sleep(Duration::from_millis(10));
            }
        }

        /// Every attached output that is rotated. With none, a rotation test
        /// would pass having proved nothing, so it fails and says what is owed.
        #[cfg(windows)]
        fn rotated_outputs(proof: &str) -> Vec<OutputInfo> {
            let outputs = platform::enumerate_outputs().expect("the platform enumerates its outputs");
            let rotated: Vec<OutputInfo> = outputs
                .iter()
                .filter(|output| output.rotation != crate::capture::Rotation::Identity)
                .cloned()
                .collect();
            if rotated.is_empty() {
                let attached: Vec<String> = outputs
                    .iter()
                    .map(|output| format!("{} {:?}", output.device_name, output.rotation))
                    .collect();
                panic!(
                    "skipped: no rotated output is attached ({}), so {proof} is owed",
                    attached.join(", ")
                );
            }
            rotated
        }

        /// A rotated display streams upright: on every rotated output, the
        /// frame the capture pass hands its encoder is the desktop rect's
        /// size, and a popup at the desktop's top-left is at the frame's
        /// top-left, painted white and then black. Leave that corner alone
        /// while it runs.
        ///
        /// ```text
        /// cd agent/swoop
        /// cargo test -- --ignored rotat --test-threads=1 --nocapture
        /// ```
        ///
        /// Expected on TEC-A4D, whose DISPLAY2 is rotate270: `swoop rotation:
        /// \\.\DISPLAY2 Rotate270, frame 2160x3840, fed 2160x3840, the popup at
        /// its top-left`. With no rotated output it fails with `skipped: ...`.
        #[cfg(windows)]
        #[test]
        #[ignore = "paints a window on this box's rotated display and captures it"]
        fn a_rotated_display_streams_upright() {
            use windows::core::Interface;
            use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;

            use crate::capture::Duplication;
            use crate::gpu::scale::Readback;

            for output in rotated_outputs("the upright frame's proof") {
                let rect = output.desktop_rect;
                let (width, height) = (rect.width() as u32, rect.height() as u32);
                // before the duplication: it moves this thread onto the input
                // desktop without the right to create windows
                let popup = Popup::open(rect.left, rect.top);
                let mut source = Duplication::open(&output, RebuildSignal::new())
                    .unwrap_or_else(|e| panic!("duplicate {}: {e:#}", output.device_name));
                let mut scaler: Option<Downscaler> = None;
                let mut fed_size = (0, 0);
                for white in [true, false] {
                    popup.paint(white);
                    let deadline = Instant::now() + Duration::from_secs(3);
                    loop {
                        assert!(
                            Instant::now() < deadline,
                            "{}: the popup at the desktop's top-left never reached the frame's",
                            output.device_name
                        );
                        let Some(frame) = source.next_frame(ACQUIRE_TIMEOUT_MS).expect("acquire") else {
                            continue;
                        };
                        assert_eq!(
                            (frame.width, frame.height),
                            (width, height),
                            "{} {:?}: the frame is not the desktop rect's size",
                            output.device_name,
                            output.rotation
                        );
                        // the capture pass's own step: a tier over h.264's
                        // ceiling is fed through its scaler
                        let fed = match scale::plan((width, height), crate::displays::policy::ceiling(Codec::H264)) {
                            Plan::AsIs => frame,
                            Plan::Downscale { width, height } => scaler
                                .get_or_insert_with(|| Downscaler::open(&frame, width, height).expect("a scaler"))
                                .scale(&frame)
                                .expect("a scaled frame"),
                            Plan::Refuse => panic!("{width}x{height} has no legal encode size"),
                        };
                        fed_size = (fed.width, fed.height);
                        let raw = fed.handle as *mut std::ffi::c_void;
                        // SAFETY: borrowed from the source or the scaler, both alive.
                        let texture = unsafe { ID3D11Texture2D::from_raw_borrowed(&raw) }.expect("the fed texture");
                        let device = unsafe { texture.GetDevice() }.expect("its device");
                        // the popup's middle, where the fed frame has it
                        let half = (Popup::SIZE / 2) as u32;
                        let (x, y) = (half * fed.width / width, half * fed.height / height);
                        let pixel = Readback::bgra(&device, fed.width, fed.height)
                            .expect("a readback")
                            .read(texture, |pixels, pitch| {
                                let at = y as usize * pitch + x as usize * 4;
                                [pixels[at], pixels[at + 1], pixels[at + 2]]
                            })
                            .expect("the fed frame's pixels");
                        let painted = if white { pixel.iter().all(|&c| c >= 250) } else { pixel.iter().all(|&c| c <= 5) };
                        if painted {
                            break;
                        }
                    }
                }
                println!(
                    "swoop rotation: {} {:?}, frame {width}x{height}, fed {}x{}, the popup at its top-left",
                    output.device_name, output.rotation, fed_size.0, fed_size.1
                );
            }
        }

        /// A tap on a rotated display lands where it was tapped: a pointer move
        /// at a viewer point, sent through the session's input thread with the
        /// pointer space the session builds for that output, puts the system
        /// pointer at that point of the desktop rect. The pointer is put back
        /// where it was, pass or fail.
        ///
        /// Expected on TEC-A4D: `swoop rotation: \\.\DISPLAY2 Rotate270, (0.25,
        /// 0.75) -> (-1620, 1741)` and `(0.9, 0.1) -> (-217, -754)`. With no
        /// rotated output it fails with `skipped: ...`.
        #[cfg(windows)]
        #[test]
        #[ignore = "moves the real mouse pointer on this box's rotated display"]
        fn a_tap_on_a_rotated_display_lands_where_it_was_tapped() {
            let outputs = rotated_outputs("the tap's proof");
            let _pointer = PointerPutBack::hold();

            for output in outputs {
                let rect = output.desktop_rect;
                let stop = Arc::new(AtomicBool::new(false));
                let (tx, _rx) = bounded::<FromWorker>(WORKER_QUEUE);
                let (input_tx, input_rx) = bounded::<ToInput>(8);
                let handle = {
                    let stop = Arc::clone(&stop);
                    let space = PointerSpace::from_output(&output);
                    thread::spawn(move || input_thread(space, tx, input_rx, stop))
                };
                for (x, y) in [(0.25f32, 0.75f32), (0.9, 0.1)] {
                    let (at, want) = tap(&input_tx, rect, (x, y));
                    assert!(
                        within_a_pixel(at, want),
                        "{} {:?}: ({x}, {y}) put the pointer at {at:?}, not {want:?}",
                        output.device_name,
                        output.rotation
                    );
                    println!(
                        "swoop rotation: {} {:?}, ({x}, {y}) -> ({}, {})",
                        output.device_name, output.rotation, at.0, at.1
                    );
                }
                stop.store(true, Ordering::Relaxed);
                let _ = input_tx.send(ToInput::Stop);
                let _ = handle.join();
            }
        }

        // linux has no chain yet, so nothing to override
        #[cfg(all(feature = "testhooks", any(windows, target_os = "macos")))]
        #[test]
        fn an_override_names_one_rung_and_soft_is_the_floor() {
            use crate::bundle::Overrides;

            let overrides = |source: Option<&str>, encoder: Option<&str>| Overrides {
                source: source.map(str::to_owned),
                encoder: encoder.map(str::to_owned),
            };
            let floor = *select::CHAIN.last().expect("a chain");
            assert_eq!(override_backend("soft"), Some(floor));
            assert_eq!(override_backend(select::CHAIN[0]), Some(select::CHAIN[0]));
            assert_eq!(override_backend("x264"), None);

            // what this build can honour passes; anything else is the exit it
            // would have hit for real, never a quiet fallback
            assert_eq!(refuse_unknown_overrides(None), None);
            assert_eq!(
                refuse_unknown_overrides(Some(&overrides(None, Some("soft")))),
                None
            );
            assert_eq!(
                refuse_unknown_overrides(Some(&overrides(None, Some("x264")))),
                Some(Exit::NoEncoder)
            );
            assert_eq!(
                refuse_unknown_overrides(Some(&overrides(Some("webcam"), None))),
                Some(Exit::NoCaptureSource)
            );
            #[cfg(windows)]
            assert_eq!(
                refuse_unknown_overrides(Some(&overrides(Some("testpattern"), Some("mf-sw")))),
                None
            );

            let rung = |backend: &'static str| BackendCaps {
                backend,
                codecs: vec![CodecCaps {
                    codec: Codec::H264,
                    max_width: 1280,
                    max_height: 720,
                }],
                accepts_bgra_texture: false,
                max_fps: 30,
                concurrent_sessions: 4,
            };
            let probed: Vec<BackendCaps> = select::CHAIN.iter().map(|b| rung(b)).collect();
            let narrowed = overridden_caps(probed.clone(), Some(&overrides(None, Some("soft"))));
            assert_eq!(
                narrowed.iter().map(|c| c.backend).collect::<Vec<_>>(),
                vec![floor]
            );
            assert_eq!(overridden_caps(probed.clone(), None).len(), probed.len());
        }

        /// An encoder that only remembers the tier counts it is told.
        struct Told(Arc<Mutex<Vec<usize>>>);

        impl Encoder for Told {
            fn encode(&mut self, _frame: &Frame, _force_irap: bool) -> anyhow::Result<Option<EncodedFrame>> {
                Ok(None)
            }

            fn set_bitrate(&mut self, _bitrate_bps: u32) -> anyhow::Result<()> {
                Ok(())
            }

            fn share_encode_time(&mut self, tiers: usize) {
                self.0.lock().expect("the record").push(tiers);
            }
        }

        /// The pass encodes its tiers one after another, so an H.264 and an
        /// HEVC viewer watching at once halve each encoder's share of the
        /// encode-time budget.
        #[test]
        fn every_open_encoder_is_told_its_share_of_the_pass() {
            let want = |codec| TierEncode {
                codec,
                width: 1920,
                height: 1080,
                bitrate_bps: 20_000_000,
                fps: 60,
            };
            let told = |record: &Arc<Mutex<Vec<usize>>>| record.lock().expect("the record").clone();
            let mut tiers = Vec::new();
            apply_tiers(&mut tiers, &[want(Codec::H264)]);
            let h264 = Arc::new(Mutex::new(Vec::new()));
            tiers[0].encoder = Some(Box::new(Told(Arc::clone(&h264))));

            apply_tiers(&mut tiers, &[want(Codec::H264), want(Codec::H265)]);
            share_among(&mut tiers);
            assert_eq!(told(&h264), vec![2]);
            // the new hevc tier has no encoder yet: it is skipped here and told
            // when the pass opens one
            assert!(tiers[1].encoder.is_none());

            let h265 = Arc::new(Mutex::new(Vec::new()));
            tiers[1].encoder = Some(Box::new(Told(Arc::clone(&h265))));
            share_among(&mut tiers);
            assert_eq!(told(&h264), vec![2, 2]);
            assert_eq!(told(&h265), vec![2]);

            apply_tiers(&mut tiers, &[want(Codec::H264)]);
            share_among(&mut tiers);
            assert_eq!(told(&h264), vec![2, 2, 1]);
            assert_eq!(told(&h265), vec![2], "a closed encoder is told nothing");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use super::*;
    use crate::bundle::{Bundle, BuildVersions};
    use crate::ipc::{emit, exit, Event};

    fn vectors() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata/protocol")
    }

    /// The agent version the bundle vectors were authored against — swoop's own
    /// release, not whatever this working tree says. Read from the accept
    /// vector, exactly as `tests/protocol_vectors.rs` reads it, so the two
    /// cannot drift.
    fn build() -> BuildVersions<'static> {
        let valid = fs::read_to_string(vectors().join("bundle/bundle-valid.json"))
            .expect("the valid bundle vector is present");
        let parsed: serde_json::Value = serde_json::from_str(&valid).expect("it is json");
        let version = parsed["agentVersion"]
            .as_str()
            .expect("bundle-valid.json names an agentVersion")
            .to_owned();
        BuildVersions {
            protocol_version: crate::bundle::SWOOP_PROTOCOL_VERSION,
            agent_version: Box::leak(version.into_boxed_str()),
        }
    }

    /// The verdict only: `Bundle` has no `PartialEq` on purpose — §7 gives it
    /// no way to be printed or compared, and an exit code is what this maps to.
    fn verdict(line: &str) -> Result<(), u8> {
        Bundle::parse(line, build())
            .map(|_| ())
            .map_err(|e| e.exit().code())
    }

    fn parse(file: &str) -> Result<(), u8> {
        let line = fs::read_to_string(vectors().join(file)).expect("the vector is present");
        verdict(&line)
    }

    /// The exit codes §6 fixes, taken through the same mapping `main` uses —
    /// the numbers the agent reports on, so they are contract.
    #[test]
    fn a_bundle_is_accepted_or_maps_to_its_documented_exit_code() {
        assert!(parse("bundle/bundle-valid.json").is_ok());
        // No time anchor: there would be nothing to check `exp` against but the
        // kiosk's wall clock, so the streamer refuses to start.
        assert_eq!(parse("bundle/bundle-missing-anchor.json"), Err(exit::BUNDLE_INVALID));
        assert_eq!(parse("bundle/bundle-version-mismatch.json"), Err(exit::VERSION_MISMATCH));
        // A release build parses no `overrides` at all; under `testhooks` the
        // same vector is a valid bundle, which is the point of the feature.
        #[cfg(not(feature = "testhooks"))]
        assert_eq!(
            parse("bundle/bundle-overrides-no-testhooks.json"),
            Err(exit::BUNDLE_INVALID)
        );
        // Not a bundle at all.
        assert_eq!(verdict("{"), Err(exit::BUNDLE_INVALID));
        assert_eq!(verdict(""), Err(exit::BUNDLE_INVALID));
    }

    /// Every event this session emits, encoded the way the golden vectors spell
    /// it — field order included, because the service reads these as lines.
    #[test]
    fn the_stdout_events_are_written_exactly_as_the_golden_vectors_spell_them() {
        let path = vectors().join("pipe/pipe-stdout-events.ndjson");
        let file = fs::read_to_string(&path).expect("the pipe vector is present");
        let mut seen = 0;
        for line in file.lines().filter(|line| !line.trim().is_empty()) {
            let event: Event = serde_json::from_str(line).expect("a golden event parses");
            let mut out = Vec::new();
            emit(&mut out, &event).expect("writing to a vec never fails");
            assert_eq!(String::from_utf8(out).expect("utf-8"), format!("{line}\n"));
            seen += 1;
        }
        assert_eq!(seen, 6, "ready, viewer_joined, status, sas_request, viewer_left, exiting");
    }

    #[test]
    fn the_wire_spelling_of_hevc_is_not_the_serde_spelling() {
        // `web/lib/swoop/protocol.ts` and the golden pipe vectors both say
        // `hevc`; `Codec`'s own serde spelling is `h265`.
        assert_eq!(codec_wire_name(Codec::H265), "hevc");
        assert_eq!(codec_wire_name(Codec::H264), "h264");
        assert_eq!(
            serde_json::to_string(&Codec::H265).expect("it serializes"),
            "\"h265\""
        );
    }

    #[test]
    fn the_codec_is_the_hosts_preference_narrowed_by_the_offer() {
        let both = [Codec::H265, Codec::H264];
        let h264_only = "m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n";
        let with_h265 = "m=video 9 UDP/TLS/RTP/SAVPF 96 98\r\na=rtpmap:96 H264/90000\r\na=rtpmap:98 H265/90000\r\n";

        assert_eq!(pick_codec(with_h265, &both), Some(Codec::H265));
        // A browser that cannot decode hevc is not handed one.
        assert_eq!(pick_codec(h264_only, &both), Some(Codec::H264));
        // Nor is one this host cannot encode.
        assert_eq!(pick_codec(with_h265, &[Codec::H264]), Some(Codec::H264));
        assert_eq!(pick_codec("m=video 9 UDP/TLS/RTP/SAVPF 96\r\n", &both), None);
        assert_eq!(pick_codec(with_h265, &[]), None);
    }

    /// TEC-C3A's viewer: answered H.265 on NVENC, which then failed its first
    /// frame and took the codec with it. It was left on a payload type nothing
    /// encodes, and the session's tiers named no encoder for it.
    #[test]
    fn a_viewer_on_a_codec_that_left_offers_again_and_gets_what_is_left() {
        use crate::encode::{select, BackendCaps, CodecCaps};

        let rung = |backend, codecs: &[Codec]| BackendCaps {
            backend,
            codecs: codecs
                .iter()
                .map(|&codec| CodecCaps {
                    codec,
                    max_width: 4096,
                    max_height: 4096,
                })
                .collect(),
            accepts_bgra_texture: true,
            max_fps: 60,
            concurrent_sessions: 4,
        };
        let probed = [
            rung("nvenc", &[Codec::H265, Codec::H264]),
            rung("mf-hw", &[Codec::H264]),
        ];
        let left: Vec<Codec> = select::codec_caps(&select::without(&probed, "nvenc"))
            .iter()
            .map(|c| c.codec)
            .collect();
        assert_eq!(left, [Codec::H264]);

        // only a viewer whose answer named the codec that went: one still to
        // offer has negotiated nothing, whatever its placeholder says
        let viewers = [
            ("on-hevc", Some(Codec::H265)),
            ("on-h264", Some(Codec::H264)),
            ("still-to-offer", None),
        ];
        assert_eq!(stranded(viewers, &left), ["on-hevc"]);
        assert!(stranded(viewers, &[Codec::H265, Codec::H264]).is_empty());

        // its next offer carries both again, and is answered with what is left
        let offer = "m=video 9 UDP/TLS/RTP/SAVPF 96 98\r\na=rtpmap:96 H264/90000\r\na=rtpmap:98 H265/90000\r\n";
        assert_eq!(pick_codec(offer, &left), Some(Codec::H264));
    }

    #[test]
    fn limits_are_per_codec_because_the_caps_are() {
        let caps = vec![
            CodecCaps {
                codec: Codec::H265,
                max_width: 8192,
                max_height: 8192,
            },
            CodecCaps {
                codec: Codec::H264,
                max_width: 4096,
                max_height: 4096,
            },
        ];
        assert_eq!(
            limits_for(&caps, Codec::H264),
            Some(Limits {
                max_width: 4096,
                max_height: 4096
            })
        );
        assert_eq!(
            limits_for(&caps, Codec::H265),
            Some(Limits {
                max_width: 8192,
                max_height: 8192
            })
        );
        assert_eq!(limits_for(&[], Codec::H264), None);
    }

    /// Two 4K panels side by side is 7680 wide, over H.264's 4096: without the
    /// downscale a Mosaic box cannot stream at all.
    #[test]
    fn an_over_cap_canvas_is_downscaled_rather_than_refused() {
        let caps = vec![CodecCaps {
            codec: Codec::H264,
            max_width: 4096,
            max_height: 4096,
        }];
        let limits = limits_for(&caps, Codec::H264).expect("h264 caps");
        let plan = crate::gpu::scale::plan((7680, 2160), limits);
        assert_eq!(
            plan,
            crate::gpu::scale::Plan::Downscale {
                width: 4096,
                height: 1152
            }
        );
        assert_eq!(plan.factor(7680), Some(4096.0 / 7680.0));
    }

    /// §4's coalescing, which is the whole of v1's loss recovery: a receiver
    /// that lost a frame asks once per record until the keyframe arrives, and
    /// answering each of them costs about twenty delta frames.
    #[test]
    fn a_burst_of_idr_requests_produces_one_keyframe() {
        let mut idr = IdrPolicy::new();
        let start = Instant::now();
        let asked: usize = (0..10)
            .filter(|i| idr.request(start + Duration::from_millis(*i * 10)))
            .count();
        assert_eq!(asked, 1, "ten requests inside the cooldown are one keyframe");

        // Still one: the sticky state holds past the cooldown until the irap
        // it was asking for is actually on the wire.
        assert!(!idr.request(start + IDR_COOLDOWN + Duration::from_millis(1)));
        idr.answered();
        assert!(idr.request(start + IDR_COOLDOWN + Duration::from_millis(2)));
    }

    /// The pacer's own refusals go through the same policy, and it refuses at
    /// the frame rate — so this is the case that decides whether a congested
    /// link recovers or spends itself on keyframes. The keyframe is exempt from
    /// the pacer, so each one does reach the wire and clears the sticky wait.
    #[test]
    fn a_storm_of_dropped_frames_costs_one_keyframe_per_window() {
        let mut idr = IdrPolicy::new();
        let start = Instant::now();
        let forced_at: Vec<u32> = (0..60u32)
            .filter(|i| {
                let asked = idr.request(start + Duration::from_micros(u64::from(*i) * 16_667));
                if asked {
                    idr.answered();
                }
                asked
            })
            .collect();
        // One second of 60 fps with every frame refused: the first drop, then
        // the 250 ms window, then the 500 ms one it backs off to.
        assert_eq!(forced_at, vec![0, 15, 45]);
        assert_eq!(idr.forced(), 3);
    }

    /// Exponential, capped at the top of PROTOCOL.md §4's range, and reset by a
    /// quiet stream — a session that recovered should not carry the last loss
    /// storm's window for the rest of its life.
    #[test]
    fn the_idr_window_backs_off_and_a_quiet_stream_resets_it() {
        let mut idr = IdrPolicy::new();
        let mut at = Instant::now();
        assert!(idr.request(at));
        idr.answered();

        // 250 ms → 500 ms, and no further: the range is 250–500.
        at += IDR_COOLDOWN;
        assert!(idr.request(at));
        idr.answered();
        at += IDR_COOLDOWN;
        assert!(!idr.request(at), "the window is 500 ms now");
        at += IDR_COOLDOWN;
        assert!(idr.request(at));
        idr.answered();
        at += IDR_COOLDOWN_MAX;
        assert!(idr.request(at), "capped at 500 ms rather than climbing");
        idr.answered();

        // Quiet, then a new event: back at the bottom of the range.
        at += Duration::from_secs(6);
        assert!(idr.request(at));
        idr.answered();
        at += IDR_COOLDOWN;
        assert!(idr.request(at), "the backoff reset with the quiet stream");
    }

    /// `status.idrs` is the count of keyframes actually forced, not of requests
    /// arriving — a receiver in a loss storm asks on every record, and a count
    /// of the asking would say nothing about what the link paid for.
    #[test]
    fn the_idr_count_is_the_keyframes_forced_and_not_the_requests_made() {
        let mut idr = IdrPolicy::new();
        let start = Instant::now();
        assert_eq!(idr.forced(), 0, "a session that lost nothing forced nothing");
        for i in 0..10 {
            idr.request(start + Duration::from_millis(i * 10));
        }
        assert_eq!(idr.forced(), 1, "ten requests inside the cooldown are one keyframe");

        idr.answered();
        assert!(idr.request(start + IDR_COOLDOWN + Duration::from_millis(1)));
        assert_eq!(idr.forced(), 2);
    }

    /// The encoder the request was sent to can be rebuilt out from under it, so
    /// "awaiting" cannot be a state the session never leaves.
    #[test]
    fn an_unanswered_idr_request_does_not_stick_forever() {
        let mut idr = IdrPolicy::new();
        let start = Instant::now();
        assert!(idr.request(start));
        assert!(!idr.request(start + Duration::from_millis(900)));
        assert!(idr.request(start + Duration::from_millis(1_100)));
    }

    /// A hardware decoder handed nothing stalls, and Desktop Duplication
    /// answers `WAIT_TIMEOUT` for as long as the desktop is still — a real
    /// output measured 0.28 frames/s. The loop below is that case: every
    /// acquire times out, and the floor is the only thing that feeds the
    /// encoder.
    #[test]
    fn a_frame_over_its_share_of_the_rate_is_a_move() {
        // 20 mbps at 60 fps is 41_666 bytes a frame
        assert!(!moved(41_666, 20_000_000, 60));
        assert!(moved(41_667, 20_000_000, 60));
        assert!(!moved(900, 20_000_000, 60), "a caret or a menu-bar meter");
    }

    #[test]
    fn a_mac_settles_a_second_after_the_last_big_move_and_windows_never() {
        let at = Instant::now();
        let settled = [
            settles(None, at + Duration::from_secs(5)),
            settles(Some(at), at + Duration::from_millis(999)),
            settles(Some(at), at + SETTLE_AFTER),
        ];
        let expected = if cfg!(target_os = "macos") { [false, false, true] } else { [false; 3] };
        assert_eq!(settled, expected);
    }

    #[test]
    fn the_floor_feeds_the_encoder_on_a_timeout_only_capture_loop() {
        let start = Instant::now();
        let mut floor = FloorTimer::default();
        floor.fed(start);
        let mut fed = 0;
        // Two and a half seconds of 8 ms acquires, none of which carried a
        // frame.
        for tick in 1..=300u32 {
            let now = start + Duration::from_millis(u64::from(tick) * 8);
            if floor.due(now) {
                fed += 1;
                floor.fed(now);
            }
        }
        assert_eq!(fed, 4, "2.4 s at the 500 ms floor is four repeats");

        // A real frame resets it: the floor is a floor, not a second stream.
        let now = start + Duration::from_secs(3);
        floor.fed(now);
        assert!(!floor.due(now + Duration::from_millis(499)));
        assert!(floor.due(now + FLOOR_INTERVAL));
    }

    const RUNG_60: Duration = Duration::from_micros(1_000_000 / 60);
    const RUNG_30: Duration = Duration::from_micros(1_000_000 / 30);

    /// Fresh frames every `period_us` for `count` frames, from the start.
    fn every(period_us: u64, count: u64) -> Vec<Duration> {
        (0..count).map(|k| Duration::from_micros(k * period_us)).collect()
    }

    /// One tier of the capture loop over a script, through [`feeds`]: the loop
    /// wakes at each fresh frame and every millisecond between, until `end`.
    /// The real loop wakes every 8 ms plus its encode, so its repeats land on
    /// the first wake after each interval; this grain is the logic's own. The
    /// fresh frames the encoder was handed, and the repeats, as offsets from
    /// the start.
    fn handed(
        fresh: &[Duration],
        end: Duration,
        interval: Duration,
        refine: bool,
    ) -> (Vec<Duration>, Vec<Duration>) {
        let t0 = Instant::now();
        let mut floor = FloorTimer::default();
        floor.fed(t0);
        let mut gate = RateGate::default();
        let mut ticks: Vec<Duration> = (0..=end.as_millis() as u64)
            .map(Duration::from_millis)
            .chain(fresh.iter().copied())
            .collect();
        ticks.sort();
        ticks.dedup();
        let (mut frames, mut repeats) = (Vec::new(), Vec::new());
        for at in ticks {
            let is_fresh = fresh.binary_search(&at).is_ok();
            if feeds(&mut floor, &mut gate, is_fresh, false, t0 + at, interval, refine) {
                floor.fed(t0 + at);
                if is_fresh {
                    frames.push(at);
                } else {
                    repeats.push(at);
                }
            }
        }
        (frames, repeats)
    }

    /// The gaps between consecutive repeats, after the first.
    fn gaps(repeats: &[Duration]) -> Vec<Duration> {
        repeats.windows(2).map(|pair| pair[1] - pair[0]).collect()
    }

    /// A scroll that stops is sharpened at the rung's rate for half a second
    /// and then left to the floor; while it moves its own frames are enough.
    #[test]
    fn a_scroll_that_stops_is_repeated_at_its_rung_for_half_a_second_then_at_the_floor() {
        let scroll = every(16_667, 60);
        let last = *scroll.last().expect("a scroll");
        let (frames, repeats) = handed(&scroll, Duration::from_millis(2_600), RUNG_60, true);
        assert_eq!(frames, scroll, "a 60 Hz scroll on a 60 fps rung goes through whole");
        assert!(repeats.iter().all(|at| *at > last), "a repeat while it scrolled");

        let (refined, floor): (Vec<Duration>, Vec<Duration>) =
            repeats.iter().copied().partition(|at| *at < last + REFINE_FOR);
        let first = refined[0] - last;
        assert!(
            first >= QUIET_MIN && first < QUIET_MIN + Duration::from_millis(1),
            "the first repeat came {first:?} after the scroll stopped"
        );
        assert!((26..=28).contains(&refined.len()), "{} refining repeats", refined.len());
        for gap in gaps(&refined) {
            assert!(gap >= RUNG_60 && gap <= RUNG_60 + Duration::from_millis(1), "a {gap:?} gap");
        }
        // then exactly today's floor, from the last refining repeat
        let tail: Vec<Duration> = [*refined.last().expect("refined")].into_iter().chain(floor).collect();
        assert_eq!(tail.len(), 3);
        assert_eq!(gaps(&tail), vec![FLOOR_INTERVAL; 2]);
    }

    /// A 30 fps video on a 60 fps rung is coded from its own frames, never at
    /// 60 on top of them, and still sharpens once it stops.
    #[test]
    fn a_slower_source_is_never_repeated_between_its_own_frames() {
        let video = every(33_333, 30);
        let last = *video.last().expect("a video");
        let (frames, repeats) = handed(&video, last + REFINE_FOR, RUNG_60, true);
        assert_eq!(frames, video);
        assert!(repeats.iter().all(|at| *at >= last + QUIET_MIN), "a repeat between its frames");
        assert!((26..=28).contains(&repeats.len()), "{} repeats once it stopped", repeats.len());
    }

    /// A clock or a blinking caret is never motion, so its picture keeps the
    /// plain floor.
    #[test]
    fn a_frame_now_and_then_never_opens_the_window() {
        let ticking = every(530_000, 6);
        let end = Duration::from_secs(4);
        let refined = handed(&ticking, end, RUNG_60, true);
        assert_eq!(refined, handed(&ticking, end, RUNG_60, false));
        assert!(gaps(&refined.1).iter().all(|gap| *gap >= FLOOR_INTERVAL));
    }

    /// A caret blinking while the scroll's window is open delays the next
    /// repeat by the quiet, and the window still closes where the scroll put
    /// it.
    #[test]
    fn a_lone_frame_in_the_window_restarts_the_quiet_and_never_extends_it() {
        let mut script = every(16_667, 60);
        let last = *script.last().expect("a scroll");
        let caret = last + Duration::from_millis(200);
        script.push(caret);
        let (frames, repeats) = handed(&script, Duration::from_millis(2_000), RUNG_60, true);
        assert_eq!(frames.last(), Some(&caret), "the caret is coded as it comes");

        let after: Vec<Duration> = repeats.iter().copied().filter(|at| *at > caret).collect();
        let resumed = after[0] - caret;
        assert!(
            resumed >= QUIET_MIN && resumed < QUIET_MIN + Duration::from_millis(1),
            "the repeats resumed {resumed:?} after the caret"
        );
        let (refined, floor): (Vec<Duration>, Vec<Duration>) =
            after.into_iter().partition(|at| *at < last + REFINE_FOR);
        assert!(refined.len() >= 10, "only {} refining repeats after the caret", refined.len());
        assert_eq!(
            floor[0] - *refined.last().expect("refined"),
            FLOOR_INTERVAL,
            "the caret kept the window open past the scroll's half second"
        );
    }

    /// On a 30 fps rung the quiet is two of its intervals and the repeats come
    /// at its rate, and the gate still holds the scroll to 30.
    #[test]
    fn a_slower_rung_refines_at_its_own_rate() {
        let scroll = every(16_667, 60);
        let last = *scroll.last().expect("a scroll");
        let (frames, repeats) = handed(&scroll, last + REFINE_FOR, RUNG_30, true);
        assert!((29..=31).contains(&frames.len()), "the gate took {} of 60", frames.len());
        let first = repeats[0] - last;
        assert!(
            first >= RUNG_30 * 2 && first < RUNG_30 * 2 + Duration::from_millis(1),
            "the first repeat came {first:?} after the scroll stopped"
        );
        assert!((12..=14).contains(&repeats.len()), "{} refining repeats", repeats.len());
        for gap in gaps(&repeats) {
            assert!(gap >= RUNG_30 && gap <= RUNG_30 + Duration::from_millis(1), "a {gap:?} gap");
        }
    }

    /// A full path costs frames and never the last picture: what the screen
    /// became while there was no room goes out on the first turn there is, once.
    #[test]
    fn a_change_made_while_the_path_was_full_goes_out_when_there_is_room() {
        let t0 = Instant::now();
        let (mut floor, mut gate) = (FloorTimer::default(), RateGate::default());
        let mut fed_at = |ms: u64, fresh: bool, full: bool| {
            let now = t0 + Duration::from_millis(ms);
            let fed = feeds(&mut floor, &mut gate, fresh, full, now, RUNG_60, false);
            if fed {
                floor.fed(now);
            }
            fed
        };
        assert!(fed_at(0, true, false));
        assert!(!fed_at(17, true, true));
        assert!(!fed_at(34, true, true));
        // the screen is still from here, and the floor is due while it is full
        assert!(!fed_at(600, false, true));
        assert!(fed_at(608, false, false), "the last change never went out");
        assert!(!fed_at(616, false, false), "and went out twice");
    }

    /// Every backend but NVENC keeps the floor as it was.
    #[test]
    fn without_refinement_a_scroll_that_stops_gets_only_the_floor() {
        let scroll = every(16_667, 60);
        let last = *scroll.last().expect("a scroll");
        let (frames, repeats) = handed(&scroll, Duration::from_millis(2_600), RUNG_60, false);
        assert_eq!(frames, scroll);
        assert_eq!(repeats.len(), 3);
        let first = repeats[0] - last;
        assert!(
            first >= FLOOR_INTERVAL && first < FLOOR_INTERVAL + Duration::from_millis(1),
            "the first repeat came {first:?} after the scroll stopped"
        );
        assert_eq!(gaps(&repeats), vec![FLOOR_INTERVAL; 2]);
    }

    /// Frames out, pings in and no `fb` back is a decoder that stopped
    /// presenting: reported once when it reaches the threshold, and once more
    /// when the feedback comes back.
    #[test]
    fn a_viewer_whose_frames_go_unanswered_is_reported_once_and_again_on_its_return() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut watch = FeedbackWatch::new(t0);
        watch.ping(at(8_000));
        assert_eq!(
            watch.sending(at(9_000)),
            None,
            "nine seconds is under the threshold"
        );
        watch.ping(at(10_000));
        assert_eq!(watch.sending(at(11_000)), Some(Duration::from_secs(11)));
        watch.ping(at(12_000));
        assert_eq!(watch.sending(at(13_000)), None, "one line per episode");
        assert_eq!(watch.fb(at(14_000)), Some(Duration::from_secs(14)));
        assert_eq!(watch.fb(at(14_500)), None, "and one when it ends");

        // A healthy viewer reports twice a second and is never one.
        for tick in 30..90u64 {
            watch.ping(at(tick * 500));
            watch.fb(at(tick * 500));
            assert_eq!(watch.sending(at(tick * 500 + 1)), None);
        }
    }

    /// Silence is only a stalled picture while frames are going out and the
    /// channel itself is up: a viewer sent nothing owes nothing, and one whose
    /// pings stopped too is a dead path that ICE and its own watchdog answer.
    #[test]
    fn an_idle_stream_or_a_dead_channel_is_not_a_stalled_picture() {
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);

        let mut never_pinged = FeedbackWatch::new(t0);
        assert_eq!(never_pinged.sending(at(20)), None);

        let mut dead = FeedbackWatch::new(t0);
        dead.ping(at(1));
        assert_eq!(dead.sending(at(20)), None, "the last ping is 19 s old");

        let mut idle = FeedbackWatch::new(t0);
        idle.idle(at(19));
        idle.ping(at(20));
        assert_eq!(
            idle.sending(at(21)),
            None,
            "frames have only gone out for 2 s"
        );
        idle.ping(at(29));
        assert_eq!(idle.sending(at(29)), Some(Duration::from_secs(10)));
    }

    /// §5: the attempt is reported, not every message behind it — a held key
    /// repeats at 30 Hz, and a viewer that lost control mid-chord would
    /// otherwise write a log line for each repeat. The drop itself is
    /// `Live::on_control`, which cannot be unit tested without a live room.
    #[test]
    fn a_viewer_without_ctl_is_reported_once_and_counted_every_time() {
        let mut denials = Denials::default();
        assert!(denials.note("viewer_a"));
        for _ in 0..30 {
            assert!(!denials.note("viewer_a"));
        }
        assert_eq!(denials.count(), 31);

        // Per viewer, not one slot: a second watcher's first attempt is its own
        // event and does not suppress or get suppressed by the first's.
        assert!(denials.note("viewer_b"));
        assert!(!denials.note("viewer_a"));

        // A departure clears only the viewer that left.
        denials.forget("viewer_a");
        assert!(denials.note("viewer_a"));
        assert!(!denials.note("viewer_b"));
    }

    /// One viewer muting its own tab must not silence the machine for another
    /// that is listening. The page starts muted and says so only on its first
    /// toggle, so a viewer that never sent `mute` is not a listener to wait for.
    #[test]
    fn one_viewers_mute_does_not_silence_another_that_is_listening() {
        let mut mutes = MuteVotes::default();
        let two = ["viewer_a".to_owned(), "viewer_b".to_owned()];
        // audible until the session's first `mute`, as before.
        assert_eq!(mutes.settle(&two), None);
        assert_eq!(mutes.vote("viewer_a", false, &two), None, "already audible");
        assert_eq!(mutes.vote("viewer_b", false, &two), None);
        assert_eq!(mutes.vote("viewer_b", true, &two), None, "a is still listening");
        assert_eq!(mutes.vote("viewer_a", true, &two), Some(true));
        assert_eq!(mutes.vote("viewer_b", false, &two), Some(false));
        assert_eq!(mutes.vote("viewer_b", true, &two), Some(true));

        // a newcomer's page starts muted, so it does not turn the audio back on
        let three = [two[0].clone(), two[1].clone(), "viewer_c".to_owned()];
        assert_eq!(mutes.settle(&three), None);
        // until it un-mutes, and its departure takes that with it.
        assert_eq!(mutes.vote("viewer_c", false, &three), Some(false));
        assert_eq!(mutes.settle(&two), Some(true));

        // a viewer that only watches never holds the machine audible.
        assert_eq!(mutes.vote("viewer_a", false, &two), Some(false));
        assert_eq!(mutes.vote("viewer_a", true, &two), Some(true));
        assert_eq!(mutes.settle(&[]), None);
    }

    /// One ctrl+alt+del at a time, and an answer that never comes costs the
    /// click that lost it, not every click after it for the rest of the session.
    #[test]
    fn a_lost_sas_answer_costs_one_click() {
        let t0 = Instant::now();
        let mut sas = SasSlot::default();
        assert!(sas.ask("securedesk", "viewer_a", t0));
        assert!(
            !sas.ask("securedesk", "viewer_a", t0 + Duration::from_secs(1)),
            "the first is still with the service"
        );
        // `securedesk` asks again once its own wait is over.
        assert!(sas.ask("securedesk", "viewer_a", t0 + SasSlot::ANSWER_TIMEOUT));
        assert_eq!(sas.answer(), Some(("securedesk", "viewer_a".to_owned())));
        assert_eq!(sas.answer(), None, "one answer per request");
    }

    /// The room admitting a viewer, and its peer connecting, are the relay's
    /// word and the network's: neither is the host's own check of the token
    /// and the fingerprint it is bound to. That check is the first lease, and
    /// nothing of the machine goes out before it. A browser presents its first
    /// lease as `swoop-control` opens, so a connected viewer that presents none
    /// in a renewal's grace is ended, once, rather than left holding a seat.
    #[test]
    fn a_viewer_is_served_nothing_until_its_first_lease_and_is_ended_without_one() {
        let t0 = Instant::now();
        let mut lease = FirstLease::default();
        assert!(!lease.served(), "admitted is not verified");
        lease.connected(t0);
        assert!(!lease.served(), "connected is not verified either");
        assert!(!lease.missed(t0 + LEASE_GRACE - Duration::from_millis(1)));
        assert!(lease.missed(t0 + LEASE_GRACE), "no lease in a renewal's grace");
        assert!(!lease.missed(t0 + LEASE_GRACE * 2), "ended once, not on every turn");
        assert!(!lease.verified(), "a lease after the end serves nothing");
        assert!(!lease.served());

        // the browser's road: the lease follows the channel opening.
        let mut lease = FirstLease::default();
        lease.connected(t0);
        assert!(lease.verified(), "the first verified lease starts serving");
        assert!(lease.served());
        assert!(!lease.verified(), "a renewal is not a second start");
        lease.connected(t0 + Duration::from_secs(60));
        assert!(!lease.missed(t0 + Duration::from_secs(600)), "a verified viewer owes no first lease");
        assert!(lease.served());
    }

    /// §6 keeps the process alive for the linger after the last viewer leaves,
    /// and the indicator is already down — so the departure stops capture and
    /// the exit finds nothing left to stop.
    #[test]
    fn capture_stops_at_the_last_departure_and_not_at_the_exit() {
        let mut gate = CaptureGate::open();
        // The duplication is open before the first viewer: `ready` reports the
        // size it found.
        assert!(!gate.set(true), "a joiner does not re-open what is open");
        assert!(gate.set(false), "the departure pauses capture");
        assert!(!gate.set(false), "the exit has nothing left to pause");
        assert!(gate.set(true), "the next viewer resumes it");
    }

    /// The four minutes are for a viewer on the way back, with nothing captured
    /// meanwhile. A session nobody joined is capturing, and keeps the one.
    #[test]
    fn only_a_session_somebody_left_lingers_for_minutes() {
        let mut gate = CaptureGate::open();
        assert_eq!(gate.linger(), Duration::from_secs(60), "nobody has joined");
        gate.set(true);
        gate.set(false);
        assert_eq!(gate.linger(), Duration::from_secs(4 * 60), "the last viewer left");
    }

    #[test]
    fn the_outbox_refuses_past_its_allowance_and_keeps_what_it_took() {
        let now = Instant::now();
        let mut out = Outbox::new(now);
        assert!(out.send(Channel::SwoopControl, vec![0u8; OUTBOX_BURST_BYTES]));
        assert!(
            !out.send(Channel::SwoopControl, vec![0u8; 1]),
            "the allowance is spent"
        );
        assert_eq!(out.refused(), 1);
        let taken = out.take();
        assert_eq!(taken.len(), 1, "nothing queued was dropped for the refusal");
        assert_eq!(taken[0].channel, Channel::SwoopControl);
        assert!(out.take().is_empty());
    }

    /// A record bigger than the burst could never be sent, so §5's largest —
    /// a 16 KiB clipboard chunk, about 22 KiB base64 in json — has to fit.
    #[test]
    fn a_clipboard_chunk_fits_the_burst() {
        let chunk = crate::signal::messages::channel::CLIPBOARD_CHUNK_MAX_BYTES as usize;
        // base64 is 4 bytes per 3, plus json envelope.
        assert!(chunk.div_ceil(3) * 4 + 512 < OUTBOX_BURST_BYTES);
    }

    #[test]
    fn the_outbox_refills_at_its_rate_and_stops_at_the_burst() {
        let start = Instant::now();
        let mut out = Outbox::new(start);
        assert!(out.send(Channel::SwoopControl, vec![0u8; OUTBOX_BURST_BYTES]));
        let _ = out.take();

        // A turn too short to earn a byte must not throw its remainder away:
        // a hundred of them still add up to the rate.
        for i in 1..=100u64 {
            out.refill(start + Duration::from_nanos(i * 500));
        }
        assert!(
            out.send(Channel::SwoopControl, vec![0u8; 50]),
            "50 us at the refill rate is about 52 bytes"
        );

        out.refill(start + Duration::from_secs(10));
        assert!(out.send(Channel::SwoopControl, vec![0u8; OUTBOX_BURST_BYTES]));
        assert!(
            !out.send(Channel::SwoopControl, vec![0u8; 1]),
            "ten idle seconds still leave only one burst"
        );
    }

    /// A request is an edge. A feature with a queue of them has stopped
    /// producing edges, and the ceiling refuses rather than letting the session
    /// act on a backlog — the refused one is still the feature's to offer again.
    #[test]
    fn the_outbox_refuses_requests_past_its_ceiling() {
        let mut out = Outbox::new(Instant::now());
        for _ in 0..MAX_PENDING_REQUESTS {
            assert!(out.request(FeatureRequest::Sas));
        }
        assert!(!out.request(FeatureRequest::Sas), "the ceiling is the ceiling");
        assert_eq!(out.refused(), 1);

        let taken = out.take_requests();
        assert_eq!(taken.len(), MAX_PENDING_REQUESTS);
        assert!(out.take_requests().is_empty());
        assert!(out.request(FeatureRequest::Sas), "drained, so there is room");
    }

    /// The outbox's two queues are independent: a feature that filled its
    /// record allowance can still ask for a desktop switch, and a request
    /// cannot eat the allowance a clipboard chunk needs.
    #[test]
    fn records_and_requests_do_not_share_a_budget() {
        let mut out = Outbox::new(Instant::now());
        assert!(out.send(Channel::SwoopControl, vec![0u8; OUTBOX_BURST_BYTES]));
        assert!(out.request(FeatureRequest::Sas));
        assert_eq!(out.take().len(), 1);
        assert_eq!(out.take_requests().len(), 1);
    }

    /// The transport queue drops its oldest record once it fills, so feature
    /// records wait for room instead: a turn with a viewer above the gate sends
    /// none, requests still go, and the records go once that queue drains.
    #[test]
    fn feature_records_wait_for_room_in_the_fullest_viewers_queue() {
        let start = Instant::now();
        let mut out = Outbox::new(start);
        // one viewer drained, one holding its whole feature share already.
        out.limit_to(feature_room([(0, true), (OUT_QUEUE_FEATURE_BYTES, true)]));
        assert!(
            !out.send(Channel::SwoopControl, vec![0u8; 1]),
            "above the gate"
        );
        assert!(out.request(FeatureRequest::Sas), "a request is not bytes");
        assert!(out.take().is_empty());

        // part drained: what fits under the share goes, and no more.
        out.refill(start + Duration::from_secs(1));
        out.limit_to(feature_room([
            (0, true),
            (OUT_QUEUE_FEATURE_BYTES - 8 * 1024, true),
        ]));
        assert!(!out.send(Channel::SwoopControl, vec![0u8; 16 * 1024]));
        assert!(out.send(Channel::SwoopControl, vec![0u8; 8 * 1024]));

        // drained: the chunk that waited goes on the next turn.
        out.refill(start + Duration::from_secs(2));
        out.limit_to(feature_room([(0, true), (0, true)]));
        assert!(out.send(Channel::SwoopControl, vec![0u8; 16 * 1024]));
        assert_eq!(out.take().len(), 2);
        assert_eq!(out.take_requests().len(), 1);
    }

    /// A viewer whose path is down cannot drain until it is back, so its full
    /// queue does not hold the others up for the length of its hold; with
    /// every path down there is nowhere for a record to go.
    #[test]
    fn a_viewer_whose_path_is_down_does_not_hold_the_others_up() {
        let full = OUT_QUEUE_FEATURE_BYTES;
        assert_eq!(feature_room([(0, true), (full, false)]), full);
        assert_eq!(
            feature_room([(8 * 1024, true), (full, false)]),
            full - 8 * 1024
        );
        assert_eq!(feature_room([(0, false)]), 0);
    }

    // ------------------------------------------------------- the fan-out ---

    mod multi_viewer {
        use std::time::Duration;

        use super::super::tiers::{self, TierKeyframes, TierViewer};
        use super::*;
        use crate::bundle::{Claims, Role};
        use crate::session::quality::{Ceiling, QualityRung, ResolutionCap};
        use crate::signal::messages::channel::Input;
        use crate::transport::governor::{UplinkBudget, UplinkClaim};
        use crate::viewers::roster::Roster;
        use crate::viewers::SharedInput;

        /// Every machine this has run on so far: eight concurrent encode
        /// sessions, two codec classes.
        const BUDGET: u32 = 8;

        fn claims(viewer: &str, ctl: bool) -> Claims {
            Claims {
                iss: "owlette-api".to_owned(),
                aud: "swoop-host".to_owned(),
                role: Role::Viewer,
                uid: None,
                site: "site_1".to_owned(),
                machine: "machine_1".to_owned(),
                sid: Some("sid_1".to_owned()),
                viewer: Some(viewer.to_owned()),
                ctl: Some(ctl),
                fp: None,
                iat: 1_000_000,
                exp: Some(1_000_060),
                jti: "jti_1".to_owned(),
            }
        }

        fn key(code: &str, down: bool, seq: u64) -> Input {
            Input::K {
                code: code.to_owned(),
                down,
                seq,
                ts_us: 0,
            }
        }

        fn nvenc() -> Vec<CodecCaps> {
            vec![
                CodecCaps {
                    codec: Codec::H265,
                    max_width: 8192,
                    max_height: 8192,
                },
                CodecCaps {
                    codec: Codec::H264,
                    max_width: 4096,
                    max_height: 4096,
                },
            ]
        }

        fn planned(id: &str, ctl: bool, codec_class: Codec) -> TierViewer {
            TierViewer {
                viewer_id: id.to_owned(),
                ctl,
                codec_class,
                ceiling: Ceiling::default(),
            }
        }

        fn rate(id: &str, target_bps: u32, rung: QualityRung) -> ViewerRate {
            ViewerRate {
                viewer_id: id.to_owned(),
                target_bps,
                rung,
            }
        }

        fn top() -> QualityRung {
            QualityRung {
                fps: 60,
                resolution: ResolutionCap::Native,
            }
        }

        /// The line this whole task exists to delete: `on_admitted` used to bye
        /// the second joiner unconditionally.
        #[test]
        fn the_second_and_third_joiner_are_admitted_and_a_re_offer_is_not_a_new_viewer() {
            let alone: Vec<String> = vec!["a".to_owned()];
            assert_eq!(on_join("b", &alone, BUDGET), Joining::Admit);

            let two = vec!["a".to_owned(), "b".to_owned()];
            assert_eq!(on_join("c", &two, BUDGET), Joining::Admit);
            // The room re-admits a browser that re-offers after an ice restart.
            assert_eq!(on_join("b", &two, BUDGET), Joining::Known);
        }

        /// D14's cap is the machine's measured encode sessions, and the refusal
        /// is a row in the audit trail rather than a log line.
        #[test]
        fn a_join_past_the_encoder_budget_is_refused_with_an_audited_reason() {
            let full: Vec<String> = (0..BUDGET).map(|i| format!("v{i}")).collect();
            let Joining::Refuse(refusal) = on_join("one-too-many", &full, BUDGET) else {
                panic!("the budget+1 joiner has no encode session");
            };
            assert_eq!(refusal.kind(), HostEventKind::JoinRefused);
            assert_eq!(refusal.budget, BUDGET);
            assert_eq!(refusal.viewers, BUDGET);
            // `tiers` owns both spellings now; that the code is one the route
            // accepts is asserted there, against the route's own pattern.
            assert_eq!(refusal.reason(), "encoder_budget");
        }

        /// D14's case, through the session's own seam: the plan, then the
        /// encoders it actually asks the capture thread for.
        #[test]
        fn two_codec_classes_on_a_three_budget_machine_are_two_encoders_and_nobody_is_downgraded() {
            let roster = [
                planned("a", true, Codec::H265),
                planned("b", false, Codec::H264),
                planned("c", false, Codec::H265),
            ];
            let plan = tiers::plan(&roster, 3);
            assert!(plan.downgraded.is_empty(), "nobody loses a codec class");

            let rates = [
                rate("a", 20_000_000, top()),
                rate("b", 20_000_000, top()),
                rate("c", 20_000_000, top()),
            ];
            let encodes = tier_encodes(&plan, &rates, &nvenc(), (1920, 1080));
            assert_eq!(encodes.len(), 2, "one encoder per tier, three viewers");
            assert_eq!(encodes[0].codec, Codec::H265);
            assert_eq!(encodes[1].codec, Codec::H264);
            for tier in &encodes {
                assert_eq!((tier.width, tier.height), (1920, 1080));
                assert_eq!(tier.fps, 60);
                assert_eq!(tier.bitrate_bps, 20_000_000);
            }
        }

        /// The tier count is arithmetic over two measured numbers. Six viewers
        /// of one class is **one** encoder, not six.
        #[test]
        fn n_viewers_across_one_class_are_one_encoder() {
            let roster: Vec<TierViewer> = (0..6)
                .map(|i| planned(&format!("v{i}"), i == 0, Codec::H265))
                .collect();
            let rates: Vec<ViewerRate> = (0..6)
                .map(|i| rate(&format!("v{i}"), 20_000_000, top()))
                .collect();
            let plan = tiers::plan(&roster, BUDGET);
            assert_eq!(tier_encodes(&plan, &rates, &nvenc(), (1920, 1080)).len(), 1);
        }

        /// `TierPlan::downgraded` is unreachable from this session, and the
        /// admission cap is why: viewers ≤ budget and there are two codec
        /// classes, so `min(classes, budget)` is always `classes`. That is D14's
        /// promise — nobody is downgraded because another viewer's browser
        /// cannot decode HEVC — and it holds without this file choosing anything.
        #[test]
        fn the_admission_cap_makes_a_codec_downgrade_unreachable() {
            for budget in 1..=BUDGET {
                let mut present: Vec<String> = Vec::new();
                let mut roster: Vec<TierViewer> = Vec::new();
                for i in 0..BUDGET + 2 {
                    let id = format!("v{i}");
                    if on_join(&id, &present, budget) != Joining::Admit {
                        continue;
                    }
                    present.push(id.clone());
                    // Alternating classes, which is the worst case for the
                    // collapse: as many distinct classes as the roster allows.
                    let class = if i % 2 == 0 { Codec::H265 } else { Codec::H264 };
                    roster.push(planned(&id, i == 0, class));
                }
                assert_eq!(present.len(), budget as usize, "budget {budget}");
                let plan = tiers::plan(&roster, budget);
                assert!(
                    plan.downgraded.is_empty(),
                    "budget {budget} collapsed a class: {:?}",
                    plan.downgraded
                );
            }
        }

        /// One stream is fanned out to every member, so the tier's encoder runs
        /// at the narrowest of them — a viewer that asked for 720p30 must not
        /// cost the other one its picture, and must not be sent 50 Mbps of it.
        #[test]
        fn a_tiers_encoder_is_sized_and_paced_for_its_narrowest_member() {
            let roster = [planned("rich", true, Codec::H264), planned("thin", false, Codec::H264)];
            let plan = tiers::plan(&roster, BUDGET);
            let rates = [
                rate("rich", 20_000_000, top()),
                rate(
                    "thin",
                    5_000_000,
                    QualityRung {
                        fps: 30,
                        resolution: ResolutionCap::P720,
                    },
                ),
            ];
            let encodes = tier_encodes(&plan, &rates, &nvenc(), (1920, 1080));
            assert_eq!(encodes.len(), 1);
            assert_eq!(encodes[0].bitrate_bps, 5_000_000);
            assert_eq!(encodes[0].fps, 30);
            assert_eq!((encodes[0].width, encodes[0].height), (1280, 720));
        }

        /// A tier whose last viewer left keeps no encoder open for nobody.
        #[test]
        fn a_tier_with_no_members_left_asks_for_no_encoder() {
            let roster = [planned("a", true, Codec::H265)];
            let plan = tiers::plan(&roster, BUDGET);
            assert!(tier_encodes(&plan, &[], &nvenc(), (1920, 1080)).is_empty());
            assert!(tier_encodes(&tiers::TierPlan::default(), &[], &nvenc(), (1920, 1080)).is_empty());
        }

        /// The two requests the session makes on a join — the peer connecting,
        /// and the first frame finding a peer with no recovery point — plus
        /// every sitting viewer's PLI, all inside one cooldown. One IRAP.
        #[test]
        fn a_join_during_the_idr_cooldown_costs_its_tier_one_keyframe() {
            let mut keyframes = TierKeyframes::new();
            let start = Instant::now();

            // Three viewers already on the hevc tier report the same loss.
            let mut forced = 0;
            for ms in [0u64, 8, 16] {
                forced += u32::from(keyframes.request(Codec::H265, start + Duration::from_millis(ms)));
            }
            // A fourth joins: `PeerEvent::Connected`, then its first frame.
            forced += u32::from(keyframes.request(Codec::H265, start + Duration::from_millis(40)));
            forced += u32::from(keyframes.request(Codec::H265, start + Duration::from_millis(56)));
            assert_eq!(forced, 1, "one idr for the tier, not one per viewer");
            assert_eq!(keyframes.total_forced(), 1);

            // A second tier is a second encoder and owes its own irap.
            assert!(keyframes.request(Codec::H264, start + Duration::from_millis(56)));
            assert_eq!(keyframes.total_forced(), 2);
        }

        /// The stuck-modifier bug, in the shape multi-viewer makes possible:
        /// the blanket `ReleaseAll` this session used to send would have lifted
        /// the other controller's chord with it.
        #[test]
        fn a_departing_viewer_releases_only_the_keys_it_was_holding() {
            let mut roster = Roster::new(true);
            for id in ["driver", "helper"] {
                roster.join(id);
                roster.verify(id, &claims(id, true));
            }
            let mut input = SharedInput::new();
            let now = Instant::now();
            input.accept(&roster, "driver", &key("ShiftLeft", true, 1), now);
            input.accept(&roster, "driver", &key("KeyA", true, 2), now);
            input.accept(&roster, "helper", &key("ControlLeft", true, 1), now);

            // `on_viewer_gone` for one viewer: its own held set and no other.
            let released = input.release("driver");
            assert_eq!(released.len(), 2, "shift and a, both up: {released:?}");
            assert!(!input.holding("driver"));
            assert!(
                input.holding("helper"),
                "the other controller's control is still down"
            );
            roster.leave("driver");
            assert_eq!(roster.len(), 1);

            // And the session ending releases what is left.
            assert_eq!(input.release_all().len(), 1);
            assert!(!input.holding("helper"));
        }

        /// One estimate, split controllers-first. A roomful of watchers cannot
        /// spend the machine's uplink before the person driving it is served —
        /// and `ctl` is the roster's, so a watcher cannot claim otherwise.
        #[test]
        fn a_watcher_never_starves_a_controller() {
            let mut roster = Roster::new(true);
            for id in ["driver", "w1", "w2", "w3", "w4", "w5"] {
                roster.join(id);
            }
            roster.verify("driver", &claims("driver", true));
            // A watcher's own token says it may not drive, whatever it sends.
            roster.verify("w1", &claims("w1", false));

            let claims_out: Vec<UplinkClaim> = roster
                .iter()
                .map(|record| UplinkClaim {
                    viewer_id: record.viewer_id.clone(),
                    ctl: roster.control_granted(&record.viewer_id),
                    demand_bps: Ceiling::default().bitrate_bps,
                })
                .collect();
            assert_eq!(claims_out.iter().filter(|c| c.ctl).count(), 1);

            // A line that cannot pay everyone: two floors' worth for six.
            let thin = UplinkBudget::new(2 * crate::transport::governor::UPLINK_VIEWER_FLOOR_BPS);
            let shares = thin.allocate(&claims_out);
            let driver = shares
                .iter()
                .find(|s| s.viewer_id == "driver")
                .expect("the controller is in the split");
            assert!(!driver.starved, "a controller is floored before any watcher");
            assert!(driver.bps >= crate::transport::governor::UPLINK_VIEWER_FLOOR_BPS);
            assert!(
                shares.iter().filter(|s| s.starved).count() >= 4,
                "the watchers the estimate cannot pay say so rather than pretending"
            );
            let handed: u64 = shares.iter().map(|s| u64::from(s.bps)).sum();
            assert!(handed <= u64::from(2 * crate::transport::governor::UPLINK_VIEWER_FLOOR_BPS));
        }

        /// The estimate is unmeasured, so it is sized at the top of the quality
        /// menu: one viewer must see exactly the session it saw before the split
        /// existed, whatever preset it asks for.
        #[test]
        fn one_viewer_is_never_capped_by_the_shared_uplink() {
            let alone = [UplinkClaim {
                viewer_id: "a".to_owned(),
                ctl: true,
                demand_bps: quality::BITRATE_CAPS_BPS[quality::BITRATE_CAPS_BPS.len() - 1],
            }];
            let shares = UplinkBudget::new(HOST_UPLINK_ESTIMATE_BPS).allocate(&alone);
            assert_eq!(shares[0].bps, alone[0].demand_bps);
            assert!(!shares[0].starved);
        }
    }
}
