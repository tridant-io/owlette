//! Rate governor: viewer feedback in, a bitrate target and a quality rung out.
//!
//! # Two sources for one target
//!
//! A viewer whose path is estimated ([`crate::transport::estimate`]), which is
//! every current browser, gets the estimate: [`Governor::on_path_rate`] sets the
//! target, inside the same preset, relay cap and uplink share as always, and
//! moves the ladder only for a path that cannot carry [`PATH_FLOOR_BPS`]. The
//! rest of this page is the rule for a viewer without one, and it goes when the
//! estimator has carried a release in the field.
//!
//! # What the delay rule is, and what it is not
//!
//! It is the one-way-delay-rise rule moonlight-web ships: every frame carries
//! the host's send stamp, the viewer reports when the frame arrived, and the
//! difference is compared against the best of a 30-second rolling window. Both
//! clocks' offset is a constant inside that subtraction, so it cancels and no
//! clock sync is needed. A rise above [`GovernorConfig::rise_trigger`] cuts the
//! target 20%, holds it for 2 seconds, then climbs 5% per quiet report, never
//! above the configured setting.
//!
//! It is **not congestion control**, and saying otherwise would be the same
//! mistake the numbers below were gathered to prevent. It never probes, never
//! estimates capacity and never discovers a ceiling — it only ever descends
//! from the one it was given, on fixed constants, with no model of the path. It
//! cannot tell a congested uplink from a busy encoder or a browser tab the
//! compositor has throttled: all three present as a delay rise, and all three
//! get the same 20%.
//!
//! Task 6.5 added the quality ladder under that rule. It did not make any of
//! the paragraph above less true, and it is not a second controller — see the
//! next section for what it actually changes, which is less than its name
//! suggests.
//!
//! # The ladder does not reduce the rate, and saying so matters
//!
//! The encoder is CBR with a one-frame VBV (plan.md D7). Hand a CBR encoder
//! half the frames and it spends the same budget on bigger ones.
//! **[`Governor::target_bps`] is the only output of this module that changes
//! how many bits go on the wire.** The rung is a *quality allocation*: once the
//! rate is pinned at the floor and the path is still degrading, spending that
//! floor on 15 frames a second gives each one four times the bits it had at
//! 60. That is the whole claim, and it is worth less than a capacity estimate.
//!
//! So the ladder is one axis and one index ([`Ceiling::rungs`]): frame rate
//! only, at the ceiling's own resolution, walked down and back up. Resolution
//! is never a rung: below native a 4K desktop's small text is unreadable
//! however clean the motion, and the menu's resolutions are there for a person
//! who would rather have motion. A rung moves only after [`LADDER_DWELL`], and
//! only ever one step per evaluation.
//!
//! # A rung change is a new encoder, and its first frame is an IDR
//!
//! There is no `reconfigure` control message and there is no `VideoDecoder`.
//! Gate G1 chose the RTP media track: the browser renders into a `<video>`,
//! which follows a resolution change by itself, `web/lib/swoop/video/decoder.ts`
//! is an empty stub for exactly that reason, and `signal::messages` is frozen
//! and `deny_unknown_fields` besides, so no such message could be added anyway.
//!
//! What survives from the arm-A design is the only part of it that was ever
//! about correctness: **never emit a chunk whose references the client cannot
//! have.** Every rung move is a frame-rate move, and that is a *new encoder*
//! and not a reconfigure: rate control is sized for the rate an encoder was
//! opened at, so `TierPass::retarget` (`session/mod.rs`) drops the encoder on
//! any change of width, height or fps and forces an IRAP out of the next one,
//! and nothing from the old encoder may follow it. The discipline is the IDR,
//! not a handshake. No congestion move re-plans the encode size, so
//! [`LadderChange::needs_new_encoder`], which says only whether the size must
//! be re-planned, is false for every one of them; it is true only when a
//! preset change ([`Governor::set_ceiling`]) moves the resolution.
//!
//! # Why the trigger is timing and never loss
//!
//! Spike 0.2 §7 measured a pacer holding a second of queue, 87% of the end-to-end
//! delay, with `packetsLost`, `pliCount`, `nackCount` and `freezeCount` all
//! **zero**. That failure presents purely as latency, so a loss-based health
//! check would have called it healthy while the viewer watched a second-old
//! desktop.
//!
//! # Where its three inputs come from
//!
//! 1. **Delay rise**, from `swoop-feedback` `fb` samples at 2 Hz. PROTOCOL §5's
//!    `fb` carries raw stamps and the wire type is `deny_unknown_fields`, so
//!    there is no field for a client-computed rise and none is invented: the
//!    viewer computes its own copy for the stats overlay, this recomputes the
//!    number it actuates on from the stamps plus [`Governor::on_frame_sent`].
//!    A decision that moves the host's encoder is made from the host's own
//!    arithmetic over raw samples, not from a scalar a viewer asserts.
//! 2. **Frame gaps**, from a rise in `stats.framesDropped` — frames the viewer
//!    never decoded. Three or more in one report window; fewer are counted
//!    and not cut ([`GAP_CUT_THRESHOLD`] says why).
//! 3. **The host's own refusals**, from [`PacerStats::dropped_over_budget`],
//!    and the frames its peer withheld after one until the keyframe
//!    ([`Governor::on_frame_withheld`]). Each is a gap at the viewer the host
//!    made itself, matched against the viewer's count and never cut for.
//!
//! Two fields `stats` also carries are read by nothing here, on purpose.
//! `rttMs` is a real measurement (`feedback.ts` refuses to send one before a
//! `pong` has come back) but a rise in it and a rise in one-way delay are the
//! same event seen twice, and actuating on both would double every cut.
//! `decodeQueue` is **always zero** on this path: arm B has no WebCodecs queue
//! to report and `feedback.ts` sends a literal `0`. A trigger on it would look
//! like a viewer-side backpressure signal and would be a constant.
//!
//! # What it cannot detect, stated plainly
//!
//! - **A viewer that goes quiet.** Silence is not a signal here: no reports
//!   means no evaluation and the target sits where it is. A dead path and an
//!   idle desktop look identical.
//! - **Congestion that outlives the reference window.** A queue that builds and
//!   *stays* for more than 30 seconds becomes the new baseline and the rise
//!   goes to zero. That is inherited from the algorithm, not a defect in this
//!   implementation.
//! - **Anything below the trigger.** Standing bufferbloat of 20–40 ms is
//!   invisible by design; the trigger is set above the 30.7 ms p95 the
//!   bake-off measured end to end so ordinary scheduling noise is not a cut.
//! - **Loss.** NACK/RTX hides it and the measured counters were zero anyway.
//! - **Whether a rung it gave up helped.** The ladder has no feedback of its
//!   own: nothing measures the picture after a rung change, so a descent that
//!   made no difference is indistinguishable from one that saved the session.
//!   It walks back up on quiet reports either way.
//! - **A viewer whose own decoder is behind.** That is what `decodeQueue` would
//!   say, and on arm B it says nothing (above).
//!
//! # Applying the target, and the rung
//!
//! [`Governor::on_report`] returns a new bitrate target only when it moved. The
//! caller applies it to **both** [`RtcPeer::set_bitrate_ceiling`] and
//! [`Encoder::set_bitrate`] — the gate and the source have to agree or the gate
//! just drops the difference. A bitrate reconfigure is cheap (spike 0.9: the
//! VBV moves in the same call, no IDR), but a capture rebuild is a *new*
//! encoder (Task 3.7), so whoever rebuilds re-applies [`Governor::target_bps`]
//! to it.
//!
//! [`Governor::take_ladder`] is read straight after `on_report` and answers at
//! most one change per evaluation. The caller owes it two different things:
//!
//! - **Resolution moved** ([`LadderChange::needs_new_encoder`]), which only a
//!   preset change does: re-plan the encode size with
//!   `scale::plan(source, rung.resolution.narrow(limits))` and open a new
//!   encoder at it. Its first frame is an IRAP and no frame from the old one
//!   may follow it. Every rung carries its ceiling's own cap, so the rung's and
//!   the ceiling's are the same cap.
//! - **Frame rate moved**: feed the encoder at most [`QualityRung::fps`] frames
//!   a second, and open a new encoder at that rate: `EncoderConfig::fps` sizes
//!   rate control, and a constant-bitrate encoder opened at 60 and fed 30
//!   spends half its target.
//!
//! **Both actuators are wired.** `session/mod.rs`'s `apply_ladder` drains
//! [`Governor::take_ladder`] after every report and after a `quality` message
//! and re-plans the tiers, which reach capture as one `ToCapture::Tiers`: a new
//! size or frame rate opens a new encoder there. The frame-rate gate
//! (`RateGate`) runs at every rung, the top one included, with 2 ms of slack so
//! a vsync-locked 60 Hz panel loses no frame to jitter.
//!
//! # Three caps, one of them the viewer's, and the order they compose in
//!
//! [`Governor`] holds the viewer's own ceiling exactly as
//! [`Ceiling::from_quality`] produced it, and narrows it on every read by two
//! caps the viewer has no say in:
//!
//! - **the path budget** ([`Governor::set_path_profile`]), which is
//!   [`crate::transport::budget`]'s relay and TLS caps. It moves mid-session:
//!   an ICE restart or a relay→direct promotion changes the profile and this
//!   re-derives, in both directions, without a `quality` message.
//! - **the shared uplink share** ([`Governor::set_uplink_share`]), this
//!   viewer's slice of the one host budget below.
//!
//! Narrowing on read rather than on write is the whole of the ordering
//! discipline `budget.rs` asks for. `Ceiling::from_quality` floors a request at
//! `BITRATE_CAPS_BPS[0]`, so a degraded cap written *into* the stored ceiling
//! would be floored straight back up the next time a viewer touched the quality
//! menu, and the degradation would silently do nothing. Stored raw and clamped
//! on read, it cannot be: there is no order of calls that loses the cap.
//!
//! # One uplink, N controllers probing it
//!
//! [`Governor`] is per viewer, and N of them on one machine are N independent
//! controllers descending from N independent ceilings — each with no model of
//! the path and no idea the other N-1 exist. On a kiosk's DSL line that is N
//! times the same bottleneck being probed at once, which is how bufferbloat
//! gets built by the very thing meant to avoid it.
//!
//! [`UplinkBudget`] is the one estimate of the machine's uplink, and
//! [`UplinkBudget::allocate`] splits it: a floor for every viewer it can pay
//! for, then the remainder proportional-fair over what each one still wants,
//! **controllers before watchers**. Strict priority and not a weight: a
//! controller is the person driving the machine, and a watcher taking a share
//! of the rate that makes the pointer lag is not a trade worth tuning. A
//! watcher the estimate cannot even floor is [`UplinkShare::starved`] and says
//! so; a controller never is while there is a floor left to give.
//!
//! The estimate itself is still owed — nothing here measures an uplink, and
//! this module never will (see the first section). What it does guarantee is
//! that the sum of what it hands out is never more than what it was told, so a
//! real estimate arriving later changes one number and nothing else.
//!
//! [`RtcPeer::set_bitrate_ceiling`]: crate::transport::rtc::RtcPeer::set_bitrate_ceiling
//! [`Encoder::set_bitrate`]: crate::encode::Encoder::set_bitrate
//! [`Ceiling::from_quality`]: crate::session::quality::Ceiling::from_quality

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use crate::session::quality::{Ceiling, QualityRung};
use crate::signal::messages::channel::Feedback;
use crate::transport::budget::PathProfile;
use crate::transport::pacer::PacerStats;

/// How far back the best-of-session reference looks. Long enough that a
/// transient queue cannot become the baseline, short enough that a path which
/// genuinely got better is not held to a minimum it will never see again.
pub const REFERENCE_WINDOW: Duration = Duration::from_secs(30);

/// No second cut inside this, so the encoder has time to comply and the queue
/// it built has time to drain. The first reports after a cut still carry the
/// delay the cut was answering.
pub const HOLD: Duration = Duration::from_secs(2);

/// Above the 30.7 ms p95 the bake-off measured end to end on loopback, so
/// ordinary scheduling noise is not read as congestion.
pub const RISE_TRIGGER: Duration = Duration::from_millis(50);

/// Multiplicative decrease, multiplicative increase. Asymmetric on purpose:
/// down fast because the queue is already built, up slowly because the only
/// way this finds a ceiling is by walking into it again.
const CUT_FACTOR: f64 = 0.80;
const CLIMB_FACTOR: f64 = 1.05;

/// Unexplained dropped frames in one report window below which the window is
/// counted and not cut. `framesDropped` is the viewer's count of frames it
/// never decoded; until 2026-10-14 it was frames never painted, which rose
/// for every frame the compositor skipped (two in one refresh at 60 fps on a
/// 60 Hz screen) and cut a wired lan every two seconds (TEC-B4A). A late
/// frame or a slow decode can still raise it as readily as a loss on the
/// path. Measured at gate M1 on 2026-10-02, a Mac on Wi-Fi at 4K60 reported
/// one dropped frame every two to four seconds; each was a 20 % cut, a two-second hold and a 2.5 MB
/// recovery keyframe, 11 cuts in 40 s took a 50 Mbps target to 20, and the
/// picture stuttered where the path was fine. Real loss is many frames a
/// window, and real congestion is a delay rise, which rule 1 catches alone.
const GAP_CUT_THRESHOLD: u64 = 3;

/// A viewer's reported clock offset moving by more than this invalidates the
/// reference: the subtraction only cancels a *constant* bias, so a step in the
/// offset shifts every past sample and would otherwise fake a rise or hide one.
const OFFSET_STEP_US: i64 = 10_000;

/// Send stamps kept for the `fb` join — 10 seconds at 60 fps. Feedback older
/// than that is useless anyway.
const SEND_RING: usize = 600;

/// Never govern below this: a target small enough to be unwatchable is a
/// failure the viewer should see as a disconnect, not as a slideshow.
const MIN_FLOOR_BPS: u32 = 500_000;

/// The least an estimated path is asked to carry. An eighth of an 80 Mbps preset
/// is twice what a hotel's wifi has, so the estimate gets a floor of its own;
/// under it the ladder and the skipped frames take over.
pub const PATH_FLOOR_BPS: u32 = 1_500_000;

/// How far the estimate has to move the target before the encoder is told.
const PATH_STEP: f64 = 0.03;

/// Consecutive evaluations under [`PATH_FLOOR_BPS`] before a rung is given up:
/// two seconds, so a path that dropped for a moment does not cost an encoder.
const PATH_SHORT_REPORTS: u32 = 4;

/// The floor, when the caller does not name one: a rate cut this far has not
/// been rescued by cutting further.
const DEFAULT_FLOOR_FRACTION: u32 = 8;

/// No rung moves inside this, in either direction. Longer than [`HOLD`] on
/// purpose: the bitrate ladder gets several attempts at a degraded window
/// before the rung ladder is allowed to conclude the rate was never the
/// problem.
pub const LADDER_DWELL: Duration = Duration::from_secs(5);

/// Consecutive quiet evaluations before a rung is given back — 3 s at the 2 Hz
/// report cadence, against the single degraded report that spends one. That
/// asymmetry is the hysteresis, and it is why a flapping path settles at the
/// lower rung instead of between two.
const LADDER_RECOVER_QUIET: u32 = 6;

/// And the rate has to be back at this share of the ceiling first. Giving a
/// rung back while the bitrate is still climbing out of a cut is how one
/// congested window gets paid for twice.
const LADDER_RECOVER_SHARE: f64 = 0.9;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GovernorConfig {
    /// The quality preset. The target never goes above `ceiling.bitrate_bps`,
    /// and the ladder starts at the preset's own frame rate and resolution.
    pub ceiling: Ceiling,
    /// The target never goes below it.
    pub floor_bps: u32,
    pub rise_trigger: Duration,
    pub reference_window: Duration,
    pub hold: Duration,
}

impl GovernorConfig {
    pub fn new(configured_bps: u32) -> Self {
        Self::for_ceiling(Ceiling {
            bitrate_bps: configured_bps,
            ..Ceiling::default()
        })
    }

    pub fn for_ceiling(ceiling: Ceiling) -> Self {
        Self {
            ceiling,
            floor_bps: (ceiling.bitrate_bps / DEFAULT_FLOOR_FRACTION)
                .max(MIN_FLOOR_BPS)
                .min(ceiling.bitrate_bps),
            rise_trigger: RISE_TRIGGER,
            reference_window: REFERENCE_WINDOW,
            hold: HOLD,
        }
    }
}

/// One word for the stats line: what the governor is doing right now.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum GovernorState {
    /// At the preset's ceiling with nothing to answer.
    #[default]
    Ceiling,
    /// Inside the hold after a cut, where no report can move anything.
    Holding,
    /// Below the ceiling and walking back up.
    Climbing,
    /// At the floor. Every further degraded window is answered by the ladder,
    /// or — once that is spent too — by nothing at all.
    Pinned,
}

/// A rung the governor has just moved to, and the one it came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LadderChange {
    pub rung: QualityRung,
    pub previous: QualityRung,
}

impl LadderChange {
    /// A resolution move is a new encoder at a new size. A frame-rate move is
    /// a new encoder too, at the new rate, which the tier set carries; this
    /// says only whether the size has to be re-planned.
    pub fn needs_new_encoder(&self) -> bool {
        self.rung.resolution != self.previous.resolution
    }
}

/// Counters, because a rate that moved and nobody can say why is the failure
/// mode this whole module exists to avoid.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GovernorStats {
    /// Evaluations that answered a degraded window — counted whether or not the
    /// floor left any room, so a session pinned at the floor and still
    /// degrading is visible rather than looking settled.
    pub cuts: u64,
    /// Evaluations that actually raised the target. A quiet report at the
    /// ceiling is not a climb.
    pub climbs: u64,
    /// `fb` samples that joined a send stamp.
    pub delay_samples: u64,
    /// `fb` for a frame this governor never saw sent — too old for the ring, or
    /// a viewer reporting something that was never sent to it.
    pub unmatched_feedback: u64,
    pub frame_gaps: u64,
    /// Admission-gate refusals observed between reports.
    pub local_refusals: u64,
    pub reference_resets: u64,
    pub last_owd_us: i64,
    pub last_rise_us: i64,
    /// Rungs given up, and rungs given back. Both, because a session that spent
    /// its whole life walking one rung up and down is a tuning bug and looks
    /// identical to a settled one if only the current rung is reported.
    pub ladder_down: u64,
    pub ladder_up: u64,
    /// Where the ladder stands, and how far down the preset it is.
    pub rung: QualityRung,
    pub rung_index: u32,
}

/// The rolling minimum, as a monotonic deque: the front is the smallest sample
/// still inside the window, maintained in amortised O(1).
#[derive(Debug)]
pub(crate) struct MinWindow {
    window: Duration,
    samples: VecDeque<(Instant, i64)>,
}

impl MinWindow {
    pub(crate) fn new(window: Duration) -> Self {
        Self {
            window,
            samples: VecDeque::new(),
        }
    }

    pub(crate) fn push(&mut self, now: Instant, value: i64) {
        while self.samples.back().is_some_and(|&(_, v)| v >= value) {
            self.samples.pop_back();
        }
        self.samples.push_back((now, value));
        while self
            .samples
            .front()
            .is_some_and(|&(t, _)| now.saturating_duration_since(t) > self.window)
        {
            self.samples.pop_front();
        }
    }

    pub(crate) fn min(&self) -> Option<i64> {
        self.samples.front().map(|&(_, v)| v)
    }

    fn clear(&mut self) {
        self.samples.clear();
    }
}

/// One viewer's rate governor. Driven from the thread that owns the peer.
#[derive(Debug)]
pub struct Governor {
    /// The viewer's own ceiling, stored exactly as `Ceiling::from_quality`
    /// produced it. The two caps below narrow it on read and never write to
    /// it — see the module head on why that order is the whole discipline.
    cfg: GovernorConfig,
    /// The live path's own cap, once ICE has selected a pair.
    path: Option<PathProfile>,
    /// This viewer's slice of the host's shared uplink.
    share_bps: Option<u32>,
    /// What the path carries, for a viewer whose reports say.
    path_bps: Option<u32>,
    /// Consecutive evaluations with the path under the floor.
    short_reports: u32,
    target_bps: u32,
    /// `(frame_id, send_us)`, oldest first. `send_us` is §4's stamp:
    /// microseconds since `streamerEpoch`.
    sent: VecDeque<(u32, u64)>,
    reference: MinWindow,
    last_offset_us: Option<i64>,
    last_frames_dropped: Option<u32>,
    last_dropped_over_budget: u64,
    /// Viewer-reported gaps since the last report, not yet judged.
    pending_gap_rise: u64,
    /// Frames the host refused or withheld that no viewer gap has been matched
    /// to yet. Each is a gap at the viewer a moment later, and that gap is the
    /// host's own doing — not the path's.
    unmatched_refusals: u64,
    /// Set by anything degrading between reports, cleared by each evaluation.
    degraded: bool,
    hold_until: Option<Instant>,
    /// The preset's ladder, richest first, rebuilt whenever the preset moves.
    rungs: Vec<QualityRung>,
    rung: usize,
    rung_moved_at: Option<Instant>,
    /// Consecutive evaluations with nothing to answer. Reset by a degraded one
    /// and by a rung move.
    quiet_reports: u32,
    /// A rung move the caller has not collected yet.
    pending: Option<LadderChange>,
    stats: GovernorStats,
}

impl Governor {
    pub fn new(cfg: GovernorConfig) -> Self {
        let cfg = GovernorConfig {
            floor_bps: cfg.floor_bps.min(cfg.ceiling.bitrate_bps),
            ..cfg
        };
        let rungs = cfg.ceiling.rungs();
        let stats = GovernorStats {
            rung: *rungs.first().expect("a ceiling always has its own rung"),
            ..GovernorStats::default()
        };
        Self {
            cfg,
            path: None,
            share_bps: None,
            path_bps: None,
            short_reports: 0,
            target_bps: cfg.ceiling.bitrate_bps,
            sent: VecDeque::with_capacity(SEND_RING),
            reference: MinWindow::new(cfg.reference_window),
            last_offset_us: None,
            last_frames_dropped: None,
            last_dropped_over_budget: 0,
            pending_gap_rise: 0,
            unmatched_refusals: 0,
            degraded: false,
            hold_until: None,
            rungs,
            rung: 0,
            rung_moved_at: None,
            quiet_reports: 0,
            pending: None,
            stats,
        }
    }

    pub fn target_bps(&self) -> u32 {
        self.target_bps
    }

    pub fn stats(&self) -> GovernorStats {
        self.stats
    }

    /// The ceiling actually in force: the viewer's, narrowed by the path budget
    /// and by this viewer's share of the host uplink. This is the number the
    /// stats line shows, because a cap the session is holding and nobody can
    /// see is the failure this module exists to avoid.
    pub fn ceiling(&self) -> Ceiling {
        let ceiling = match self.path {
            Some(profile) => profile.rate_budget().clamp(self.cfg.ceiling),
            None => self.cfg.ceiling,
        };
        match self.share_bps {
            Some(share) => Ceiling {
                bitrate_bps: ceiling.bitrate_bps.min(share),
                ..ceiling
            },
            None => ceiling,
        }
    }

    /// The ceiling the viewer asked for, before either cap. For a stats line
    /// that wants to show both, and for nothing that actuates.
    pub fn requested_ceiling(&self) -> Ceiling {
        self.cfg.ceiling
    }

    /// The live path changed — ICE selected a pair, an ICE restart moved it, or
    /// the one relay→direct promotion landed — so the budget it carries is
    /// re-derived over the viewer's own ceiling.
    ///
    /// The clamp is applied here over the *raw* ceiling every time rather than
    /// written into it, so a later `quality` message cannot floor a degraded
    /// cap back up and a promotion off the relay gives the rate back.
    pub fn set_path_profile(&mut self, profile: PathProfile) {
        if self.path == Some(profile) {
            return;
        }
        let previous = self.rung();
        self.path = Some(profile);
        self.restart_ladder(previous);
    }

    /// The live path, once ICE has selected a pair.
    pub fn path_profile(&self) -> Option<PathProfile> {
        self.path
    }

    /// This viewer's slice of the host's shared uplink
    /// ([`UplinkBudget::allocate`]). Bitrate only: a share says how many bits
    /// this viewer may have, never how they are spent, so it moves no rung.
    ///
    /// A target already above the new share comes down at once rather than
    /// waiting for a report — the point of the shared budget is that N viewers
    /// do not each probe for the whole of one bottleneck, and a share that only
    /// took effect on the next evaluation would let them.
    pub fn set_uplink_share(&mut self, bps: u32) {
        if self.share_bps == Some(bps) {
            return;
        }
        self.share_bps = Some(bps);
        let ceiling = self.ceiling().bitrate_bps;
        self.target_bps = self.target_bps.clamp(self.floor_bps().min(ceiling), ceiling);
    }

    /// This viewer's share of the host uplink, if one has been allocated.
    pub fn uplink_share_bps(&self) -> Option<u32> {
        self.share_bps
    }

    /// The frame rate and resolution the ladder currently allows.
    pub fn rung(&self) -> QualityRung {
        *self.rungs.get(self.rung).expect("the index is only ever moved inside the ladder")
    }

    /// The rung move the last [`Governor::on_report`] produced, if any. Read it
    /// straight after that call; at most one move per evaluation.
    pub fn take_ladder(&mut self) -> Option<LadderChange> {
        self.pending.take()
    }

    /// One word for the stats line.
    pub fn state(&self, now: Instant) -> GovernorState {
        if self.hold_until.is_some_and(|until| now < until) {
            return GovernorState::Holding;
        }
        if self.target_bps >= self.ceiling().bitrate_bps {
            return GovernorState::Ceiling;
        }
        if self.target_bps <= self.floor_bps() {
            return GovernorState::Pinned;
        }
        GovernorState::Climbing
    }

    /// The best one-way delay still inside the reference window, in µs. It
    /// carries whatever constant offset the two clocks have — only differences
    /// against it mean anything.
    pub fn reference_min_us(&self) -> Option<i64> {
        self.reference.min()
    }

    /// Move the bitrate ceiling alone, leaving the other two axes where the
    /// preset put them. A target already above the new ceiling comes down at
    /// once rather than waiting for a report.
    pub fn set_configured_bps(&mut self, configured_bps: u32) {
        self.set_ceiling(Ceiling {
            bitrate_bps: configured_bps,
            ..self.cfg.ceiling
        });
    }

    /// A viewer's §5 `quality` message, whole.
    ///
    /// A new preset is a new ladder and it is descended from the top: the old
    /// index counted rungs that no longer exist, and a person who has just
    /// stated what they want should get it before the governor starts taking it
    /// away again.
    pub fn set_ceiling(&mut self, ceiling: Ceiling) {
        if self.cfg.ceiling == ceiling {
            return;
        }
        let previous = self.rung();
        self.cfg.ceiling = ceiling;
        self.cfg.floor_bps = self.cfg.floor_bps.min(ceiling.bitrate_bps);
        self.restart_ladder(previous);
    }

    /// A cap moved, on any of the three axes and from any of the three sources:
    /// rebuild the ladder under the ceiling now in force and descend it from
    /// the top. The old index counted rungs that may no longer exist.
    fn restart_ladder(&mut self, previous: QualityRung) {
        let ceiling = self.ceiling();
        self.target_bps = self
            .target_bps
            .clamp(self.floor_bps().min(ceiling.bitrate_bps), ceiling.bitrate_bps);
        self.rungs = ceiling.rungs();
        self.rung = 0;
        self.rung_moved_at = None;
        self.quiet_reports = 0;
        let rung = self.rung();
        self.stats.rung = rung;
        self.stats.rung_index = 0;
        if rung != previous {
            self.pending = Some(LadderChange { rung, previous });
        }
    }

    /// Record a frame's send stamp so its feedback can be joined later. Called
    /// for every frame handed to the transport, not only sampled ones.
    pub fn on_frame_sent(&mut self, frame_id: u32, send_us: u64) {
        if self.sent.len() == SEND_RING {
            self.sent.pop_front();
        }
        self.sent.push_back((frame_id, send_us));
    }

    /// A frame this viewer's peer held back until its next IRAP, after a hole
    /// in its stream. The viewer counts it missing like any other, so it is
    /// matched like a refusal: one refused delta withholds every frame up to
    /// the keyframe, and judging only the refusal itself read that run as the
    /// path's loss and cut 20% for it (TEC-B4A, 2026-10-13, 1,973 cuts in a
    /// day). Nothing before the first frame sent is a gap the viewer can count.
    pub fn on_frame_withheld(&mut self) {
        if !self.sent.is_empty() {
            self.unmatched_refusals = self.unmatched_refusals.saturating_add(1);
        }
    }

    /// One `swoop-feedback` message from the viewer. `ping`/`pong` is the
    /// signaling layer's to answer; nothing here actuates on it, because the
    /// offset it produces already arrives inside every `fb`.
    pub fn on_feedback(&mut self, now: Instant, feedback: &Feedback) {
        match *feedback {
            Feedback::Fb {
                frame_id,
                t_arrival_us,
                clock_offset_us,
                ..
            } => self.on_delay_sample(now, frame_id, t_arrival_us, clock_offset_us),
            Feedback::Stats { frames_dropped, .. } => {
                let previous = self.last_frames_dropped.replace(frames_dropped);
                // Only a rise counts: the counter is cumulative, and a viewer
                // that reconnected starts a new one. Judged at the next
                // report, against the frames the host itself refused.
                if let Some(prev) = previous {
                    if frames_dropped > prev {
                        self.pending_gap_rise += u64::from(frames_dropped - prev);
                    }
                }
            }
            Feedback::Ping { .. } | Feedback::Pong { .. } => {}
        }
    }

    fn floor_bps(&self) -> u32 {
        match self.path_bps {
            Some(_) => PATH_FLOOR_BPS,
            None => self.cfg.floor_bps,
        }
    }

    /// What the path to this viewer carries now, as often as it is known. The new
    /// target, or `None` when it did not move enough to tell the encoder.
    pub fn on_path_rate(&mut self, bps: u32) -> Option<u32> {
        let measured = self.path_bps.replace(bps).is_some();
        let ceiling = self.ceiling().bitrate_bps;
        let target = bps.clamp(PATH_FLOOR_BPS.min(ceiling), ceiling);
        let previous = f64::from(self.target_bps);
        let moved = (f64::from(target) - previous).abs();
        // the ceiling itself is always reached, or the state never says so
        if moved == 0.0 || (target != ceiling && moved < previous * PATH_STEP) {
            return None;
        }
        if measured && f64::from(target) <= previous * CUT_FACTOR {
            self.stats.cuts += 1;
        } else if target > self.target_bps {
            self.stats.climbs += 1;
        }
        self.target_bps = target;
        Some(target)
    }

    /// Evaluate one report window and return the new target, or `None` when it
    /// did not move. `pacer` is the peer's current counters — the delta in
    /// [`PacerStats::dropped_over_budget`] is the host's own congestion signal.
    pub fn on_report(&mut self, now: Instant, pacer: PacerStats) -> Option<u32> {
        // A refusal is the pacer doing its job on an encoder overshoot, not a
        // path signal: counted, never a cut. Until 2026-09-23 it was one, and
        // with the viewer reporting the same refused frame as a gap the target
        // was cut twice per overshoot — a loop that took a 50 mbps cap on a
        // wired lan down to a bucket too small for an ordinary delta.
        if pacer.dropped_over_budget > self.last_dropped_over_budget {
            let refused = pacer.dropped_over_budget - self.last_dropped_over_budget;
            self.stats.local_refusals += refused;
            self.unmatched_refusals = self.unmatched_refusals.saturating_add(refused);
        }
        self.last_dropped_over_budget = pacer.dropped_over_budget;

        // A gap the host's own refusals explain is not the path's gap. What is
        // left over after the match is.
        let rise = std::mem::take(&mut self.pending_gap_rise);
        let explained = rise.min(self.unmatched_refusals);
        self.unmatched_refusals -= explained;
        let unexplained = rise - explained;
        if unexplained > 0 {
            self.stats.frame_gaps += 1;
        }
        if unexplained >= GAP_CUT_THRESHOLD {
            self.degraded = true;
        }

        let degraded = std::mem::take(&mut self.degraded);
        if let Some(path_bps) = self.path_bps {
            let short = path_bps < PATH_FLOOR_BPS;
            self.short_reports = if short { self.short_reports.saturating_add(1) } else { 0 };
            self.quiet_reports = if short { 0 } else { self.quiet_reports.saturating_add(1) };
            self.evaluate_ladder(now, self.short_reports >= PATH_SHORT_REPORTS);
            return None;
        }
        // Counted on every report, the held ones included: the quiet run the
        // ladder recovers on is a statement about the path, and the path does
        // not stop being quiet because the encoder is still complying.
        self.quiet_reports = if degraded {
            0
        } else {
            self.quiet_reports.saturating_add(1)
        };
        // The hold covers the climb as well as the cut: the reports right after
        // a cut still carry the delay it was answering, and climbing back
        // through it would make the cut a no-op.
        if self.hold_until.is_some_and(|until| now < until) {
            return None;
        }
        self.hold_until = None;

        let previous = self.target_bps;
        if degraded {
            self.target_bps = self.scale(CUT_FACTOR);
            self.hold_until = Some(now + self.cfg.hold);
            self.stats.cuts += 1;
        } else {
            self.target_bps = self.scale(CLIMB_FACTOR);
            if self.target_bps > previous {
                self.stats.climbs += 1;
            }
        }
        self.evaluate_ladder(now, degraded);
        (self.target_bps != previous).then_some(self.target_bps)
    }

    /// At most one rung, in one direction, and never inside [`LADDER_DWELL`].
    ///
    /// Down only once the bitrate is pinned at the floor: until then the rate
    /// itself is still the answer, and giving up frames while there are bits
    /// left to give up costs motion for nothing.
    fn evaluate_ladder(&mut self, now: Instant, degraded: bool) {
        if self
            .rung_moved_at
            .is_some_and(|at| now.saturating_duration_since(at) < LADDER_DWELL)
        {
            return;
        }
        let ceiling_bps = self.ceiling().bitrate_bps;
        let pinned = self.target_bps <= self.floor_bps().min(ceiling_bps);
        let recovered = match self.path_bps {
            // twice the frames need twice the floor
            Some(path_bps) => path_bps >= PATH_FLOOR_BPS * 2,
            None => f64::from(self.target_bps) >= f64::from(ceiling_bps) * LADDER_RECOVER_SHARE,
        };
        let down = if degraded && pinned && self.rung + 1 < self.rungs.len() {
            true
        } else if !degraded
            && self.rung > 0
            && recovered
            && self.quiet_reports >= LADDER_RECOVER_QUIET
        {
            false
        } else {
            return;
        };

        let previous = self.rung();
        if down {
            self.rung += 1;
            self.stats.ladder_down += 1;
        } else {
            self.rung -= 1;
            self.stats.ladder_up += 1;
        }
        self.rung_moved_at = Some(now);
        self.quiet_reports = 0;
        let rung = self.rung();
        self.stats.rung = rung;
        self.stats.rung_index = self.rung as u32;
        self.pending = Some(LadderChange { rung, previous });
    }

    fn scale(&self, factor: f64) -> u32 {
        let scaled = (f64::from(self.target_bps) * factor).round();
        let scaled = scaled.clamp(0.0, f64::from(u32::MAX)) as u32;
        // The ceiling in force can sit below the configured floor — a relayed
        // path or a thin uplink share does that — and the cap wins, or the
        // degradation would be floored away.
        let ceiling_bps = self.ceiling().bitrate_bps;
        scaled.clamp(self.cfg.floor_bps.min(ceiling_bps), ceiling_bps)
    }

    fn on_delay_sample(
        &mut self,
        now: Instant,
        frame_id: u32,
        t_arrival_us: i64,
        clock_offset_us: i64,
    ) {
        let Some(send_us) = self.send_stamp(frame_id) else {
            self.stats.unmatched_feedback += 1;
            return;
        };
        if self
            .last_offset_us
            .is_some_and(|prev| (clock_offset_us - prev).abs() > OFFSET_STEP_US)
        {
            self.reference.clear();
            self.stats.reference_resets += 1;
        }
        self.last_offset_us = Some(clock_offset_us);

        // The viewer's arrival stamp is on its own clock; the offset it reports
        // puts it on the host's. An error in that offset is a constant and
        // cancels against the window minimum, which is why a *step* in it is
        // the only thing that matters above.
        let owd_us = t_arrival_us.saturating_add(clock_offset_us) - send_us as i64;
        self.reference.push(now, owd_us);
        let rise_us = owd_us - self.reference.min().unwrap_or(owd_us);
        self.stats.delay_samples += 1;
        self.stats.last_owd_us = owd_us;
        self.stats.last_rise_us = rise_us;
        if rise_us >= self.cfg.rise_trigger.as_micros() as i64 {
            self.degraded = true;
        }
    }

    fn send_stamp(&self, frame_id: u32) -> Option<u64> {
        self.sent
            .iter()
            .rev()
            .find(|&&(id, _)| id == frame_id)
            .map(|&(_, send_us)| send_us)
    }
}

/// The least a viewer is worth serving at, and the same number a single
/// governor will not descend below: below it the picture is not a degraded
/// session, it is a disconnect the viewer cannot see.
pub const UPLINK_VIEWER_FLOOR_BPS: u32 = MIN_FLOOR_BPS;

/// One viewer's claim on the shared uplink.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UplinkClaim {
    pub viewer_id: String,
    /// True for a controller. From the verified JWT, never from the viewer.
    pub ctl: bool,
    /// What this viewer would spend alone — its ceiling in force,
    /// [`Governor::ceiling`]. Never its current target: a target that has
    /// already been cut is a viewer asking for its own cut back.
    pub demand_bps: u32,
}

/// What one viewer was given.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UplinkShare {
    pub viewer_id: String,
    pub bps: u32,
    /// The estimate could not even pay this viewer's floor. Never a controller
    /// while a floor is left, and an honest `0` rather than a share too small
    /// to carry a picture.
    pub starved: bool,
}

/// One estimate of the machine's uplink, split across every viewer on it.
///
/// Not a measurement and not a controller — see the module head. It is the
/// arithmetic that stops N per-viewer governors from each treating one
/// bottleneck as their own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UplinkBudget {
    estimate_bps: u32,
    floor_bps: u32,
}

impl UplinkBudget {
    pub fn new(estimate_bps: u32) -> Self {
        Self {
            estimate_bps,
            floor_bps: UPLINK_VIEWER_FLOOR_BPS,
        }
    }

    /// Split the estimate: a floor for every viewer it can pay for, then the
    /// remainder proportional to what each still wants — **controllers first,
    /// to their whole demand, before a watcher sees any of it.**
    ///
    /// The sum of the shares is never more than the estimate. That is the one
    /// property the whole module turns on: a budget that over-allocates is N
    /// controllers probing one bottleneck again, with an extra step.
    pub fn allocate(&self, claims: &[UplinkClaim]) -> Vec<UplinkShare> {
        let mut given: Vec<u32> = vec![0; claims.len()];
        let mut starved: Vec<bool> = vec![false; claims.len()];
        let mut left = self.estimate_bps;

        // Controllers floor first, so a roomful of watchers cannot spend the
        // estimate before the person driving the machine is served.
        let order: Vec<usize> = Self::by_role(claims);
        for at in order.iter().copied() {
            if left >= self.floor_bps {
                given[at] = self.floor_bps;
                left -= self.floor_bps;
            } else {
                starved[at] = true;
            }
        }

        // Then the remainder, controllers to exhaustion before watchers.
        for ctl in [true, false] {
            let group: Vec<usize> = order
                .iter()
                .copied()
                .filter(|at| claims[*at].ctl == ctl && !starved[*at])
                .collect();
            Self::spread(&mut left, &group, claims, &mut given);
        }

        claims
            .iter()
            .enumerate()
            .map(|(at, claim)| UplinkShare {
                viewer_id: claim.viewer_id.clone(),
                bps: given[at],
                starved: starved[at],
            })
            .collect()
    }

    /// Claim indices, controllers first and each group in the roster's own
    /// order, so the same roster always splits the same way.
    fn by_role(claims: &[UplinkClaim]) -> Vec<usize> {
        let controllers = claims.iter().enumerate().filter(|(_, c)| c.ctl);
        let watchers = claims.iter().enumerate().filter(|(_, c)| !c.ctl);
        controllers.chain(watchers).map(|(at, _)| at).collect()
    }

    /// Proportional-fair over what this group still wants above its floor. A
    /// group that wants less than is left takes only what it wants and hands
    /// the rest on; one that wants more splits what there is by share of want,
    /// which is the fair part.
    fn spread(left: &mut u32, group: &[usize], claims: &[UplinkClaim], given: &mut [u32]) {
        let want: Vec<u64> = group
            .iter()
            .map(|at| u64::from(claims[*at].demand_bps.saturating_sub(given[*at])))
            .collect();
        let total: u64 = want.iter().sum();
        if total == 0 || *left == 0 {
            return;
        }
        if u64::from(*left) >= total {
            for (at, want) in group.iter().zip(&want) {
                given[*at] += *want as u32;
            }
            *left -= total as u32;
            return;
        }
        // Integer division only ever rounds down, so the shares cannot sum past
        // what was left — the few bps of rounding stay unallocated on purpose.
        let pot = u64::from(*left);
        for (at, want) in group.iter().zip(&want) {
            let share = (pot * *want / total) as u32;
            given[*at] += share;
            *left -= share;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIGURED: u32 = 20_000_000;
    const REPORT: Duration = Duration::from_millis(500);
    /// One frame interval at 60 fps, in the µs the stamps are in.
    const FRAME_US: u64 = 16_667;

    struct Fixture {
        governor: Governor,
        now: Instant,
        pacer: PacerStats,
        next_frame: u32,
        send_us: u64,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                governor: Governor::new(GovernorConfig::new(CONFIGURED)),
                now: Instant::now(),
                pacer: PacerStats::default(),
                next_frame: 0,
                send_us: 1_000_000,
            }
        }

        /// Send a frame and report its arrival `owd_us` later, on a viewer
        /// clock that is deliberately nowhere near the host's.
        fn frame(&mut self, owd_us: i64) {
            let frame_id = self.next_frame;
            self.next_frame += 1;
            self.send_us += FRAME_US;
            self.governor.on_frame_sent(frame_id, self.send_us);
            const SKEW_US: i64 = 7_000_000;
            self.governor.on_feedback(
                self.now,
                &Feedback::Fb {
                    frame_id,
                    t_arrival_us: self.send_us as i64 + owd_us - SKEW_US,
                    t_decode_us: 0,
                    t_present_us: 0,
                    clock_offset_us: SKEW_US,
                },
            );
        }

        /// One report window: a few frames at `owd_us`, then the evaluation.
        fn report(&mut self, owd_us: i64) -> Option<u32> {
            for _ in 0..3 {
                self.frame(owd_us);
            }
            self.now += REPORT;
            self.governor.on_report(self.now, self.pacer)
        }

        /// One degraded window, then the whole hold, so the next one is free to
        /// act. The good frame keeps the reference window's minimum where it
        /// is — without it the raised delay ages into the baseline and reads as
        /// health long before the target reaches the floor.
        fn degraded_window(&mut self) -> Option<LadderChange> {
            self.frame(GOOD);
            self.report(RISEN);
            self.now += HOLD;
            self.governor.take_ladder()
        }

        /// Cut until the rate has nowhere left to go.
        fn drive_to_the_floor(&mut self) -> Vec<LadderChange> {
            self.report(GOOD);
            let mut changes = Vec::new();
            while self.governor.target_bps() > self.governor.cfg.floor_bps {
                if let Some(change) = self.degraded_window() {
                    changes.push(change);
                }
            }
            changes
        }
    }

    const GOOD: i64 = 5_000;
    const RISEN: i64 = 5_000 + 60_000;

    /// The estimate moves the target at once and in one step, down to a floor of
    /// its own (an eighth of this preset would be 2.5 mbps) and up to the ceiling.
    #[test]
    fn an_estimated_path_sets_the_target_between_its_floor_and_the_ceiling() {
        let mut f = Fixture::new();
        assert_eq!(f.governor.on_path_rate(9_200_000), Some(9_200_000));
        assert_eq!(f.governor.stats().cuts, 0, "the first measurement is no cut");
        assert_eq!(f.governor.on_path_rate(9_300_000), None, "too little to tell the encoder");
        assert_eq!(f.governor.on_path_rate(4_600_000), Some(4_600_000));
        assert_eq!(f.governor.stats().cuts, 1);
        assert_eq!(f.governor.on_path_rate(200_000), Some(PATH_FLOOR_BPS));
        assert_eq!(f.governor.on_path_rate(19_800_000), Some(19_800_000));
        assert_eq!(f.governor.on_path_rate(90_000_000), Some(CONFIGURED), "all of it, however near");
        f.governor.set_path_profile(PathProfile::from_relayed(true));
        assert!(f.governor.target_bps() <= f.governor.ceiling().bitrate_bps);
    }

    /// One controller at a time: the delay rule neither cuts nor climbs a target
    /// the path has set.
    #[test]
    fn an_estimated_path_is_the_only_word_on_the_rate() {
        let mut f = Fixture::new();
        f.governor.on_path_rate(10_000_000);
        f.report(GOOD);
        for _ in 0..10 {
            assert_eq!(f.report(RISEN), None);
        }
        assert_eq!(f.governor.target_bps(), 10_000_000);
    }

    /// Frames are given up only for a path that stays too small for all of them,
    /// and come back once it has room for twice as much.
    #[test]
    fn an_estimated_path_under_the_floor_costs_a_rung_until_it_recovers() {
        let mut f = Fixture::new();
        f.governor.on_path_rate(1_000_000);
        for _ in 1..PATH_SHORT_REPORTS {
            f.report(GOOD);
            assert_eq!(f.governor.take_ladder(), None);
        }
        f.report(GOOD);
        let down = f.governor.take_ladder().expect("two seconds under the floor");
        assert!(down.rung.fps < down.previous.fps);

        f.governor.on_path_rate(2_000_000);
        for _ in 0..20 {
            f.report(GOOD);
        }
        assert_eq!(f.governor.take_ladder(), None, "enough for this rung and not the next");
        f.governor.on_path_rate(4_000_000);
        f.report(GOOD);
        let up = f.governor.take_ladder().expect("room for it again");
        assert_eq!(up.rung, down.previous);
    }

    #[test]
    fn a_delay_rise_cuts_the_target_by_twenty_percent() {
        let mut f = Fixture::new();
        assert_eq!(f.report(GOOD), None, "at the ceiling there is nowhere to go");
        assert_eq!(f.report(RISEN), Some(16_000_000));
        assert_eq!(f.governor.stats().cuts, 1);
    }

    #[test]
    fn no_further_cut_inside_the_two_second_hold() {
        let mut f = Fixture::new();
        f.report(GOOD);
        assert_eq!(f.report(RISEN), Some(16_000_000));
        // Three more reports inside the 2 s hold, every one of them degraded.
        assert_eq!(f.report(RISEN), None);
        assert_eq!(f.report(RISEN), None);
        assert_eq!(f.report(RISEN), None);
        assert_eq!(f.governor.target_bps(), 16_000_000);
        assert_eq!(f.governor.stats().cuts, 1);
        // The fourth lands 2 s after the cut and is free to act again.
        assert_eq!(f.report(RISEN), Some(12_800_000));
    }

    #[test]
    fn a_quiet_report_climbs_five_percent_and_the_hold_covers_the_climb_too() {
        let mut f = Fixture::new();
        f.report(GOOD);
        assert_eq!(f.report(RISEN), Some(16_000_000));
        assert_eq!(f.report(GOOD), None, "quiet, but inside the hold");
        assert_eq!(f.report(GOOD), None);
        assert_eq!(f.report(GOOD), None);
        assert_eq!(f.report(GOOD), Some(16_800_000));
        assert_eq!(f.report(GOOD), Some(17_640_000));
        assert_eq!(f.governor.stats().climbs, 2);
    }

    #[test]
    fn the_climb_stops_dead_at_the_configured_ceiling() {
        let mut f = Fixture::new();
        f.report(RISEN);
        f.now += HOLD;
        for _ in 0..40 {
            f.report(GOOD);
        }
        assert_eq!(f.governor.target_bps(), CONFIGURED);
        assert_eq!(f.report(GOOD), None, "a target that cannot move is not news");
    }

    #[test]
    fn repeated_cuts_stop_at_the_floor() {
        let mut f = Fixture::new();
        let floor = GovernorConfig::new(CONFIGURED).floor_bps;
        f.report(GOOD);
        for _ in 0..15 {
            // One good frame per window, or the raised delay would age into the
            // baseline before the target reached the floor.
            f.frame(GOOD);
            f.report(RISEN);
            f.now += HOLD;
        }
        assert_eq!(f.governor.target_bps(), floor);
        assert_eq!(floor, CONFIGURED / 8);
    }

    #[test]
    fn a_frame_gap_cuts_with_no_delay_rise_at_all() {
        let mut f = Fixture::new();
        f.report(GOOD);
        let stats = |frames_dropped| Feedback::Stats {
            decode_queue: 0,
            frames_dropped,
            jitter_ms: 0.0,
            rtt_ms: 7.0,
            width_css: 1920,
            height_css: 1080,
        };
        f.governor.on_feedback(f.now, &stats(0));
        assert_eq!(f.report(GOOD), None, "a first cumulative count is not a gap");
        f.governor.on_feedback(f.now, &stats(4));
        assert_eq!(f.report(GOOD), Some(16_000_000));
        assert_eq!(f.governor.stats().frame_gaps, 1);
    }

    #[test]
    fn a_dropped_frame_or_two_in_a_window_is_noise_counted_and_not_cut() {
        let mut f = Fixture::new();
        f.report(GOOD);
        let stats = |frames_dropped| Feedback::Stats {
            decode_queue: 0,
            frames_dropped,
            jitter_ms: 0.0,
            rtt_ms: 7.0,
            width_css: 1920,
            height_css: 1080,
        };
        f.governor.on_feedback(f.now, &stats(0));
        f.report(GOOD);

        f.governor.on_feedback(f.now, &stats(1));
        assert_eq!(f.report(GOOD), None, "one skipped frame is the browser's business");
        f.governor.on_feedback(f.now, &stats(3));
        assert_eq!(f.report(GOOD), None, "two are still noise");
        assert_eq!(f.governor.stats().frame_gaps, 2, "but both windows are counted");
        assert_eq!(f.governor.stats().cuts, 0);

        f.governor.on_feedback(f.now, &stats(6));
        assert_eq!(f.report(GOOD), Some(16_000_000), "three in a window is loss");
        assert_eq!(f.governor.stats().frame_gaps, 3);
    }

    #[test]
    fn the_hosts_own_admission_refusal_is_counted_and_is_not_congestion() {
        let mut f = Fixture::new();
        f.report(GOOD);
        f.pacer.dropped_over_budget += 2;
        assert_eq!(f.report(GOOD), None, "a refusal is the pacer's doing, not the path's");
        assert_eq!(f.governor.stats().local_refusals, 2);
        assert_eq!(f.governor.stats().cuts, 0);
    }

    #[test]
    fn a_gap_the_hosts_own_refusals_explain_is_not_a_gap_but_the_rest_is() {
        let mut f = Fixture::new();
        f.report(GOOD);
        let stats = |frames_dropped| Feedback::Stats {
            decode_queue: 0,
            frames_dropped,
            jitter_ms: 0.0,
            rtt_ms: 7.0,
            width_css: 1920,
            height_css: 1080,
        };
        f.governor.on_feedback(f.now, &stats(0));
        f.report(GOOD);

        // two refusals, then the viewer reports two frames missing: explained.
        f.pacer.dropped_over_budget += 2;
        f.governor.on_feedback(f.now, &stats(2));
        assert_eq!(f.report(GOOD), None);
        assert_eq!(f.governor.stats().frame_gaps, 0);

        // three more missing with nothing refused: the path lost them.
        f.governor.on_feedback(f.now, &stats(5));
        assert_eq!(f.report(GOOD), Some(16_000_000));
        assert_eq!(f.governor.stats().frame_gaps, 1);
    }

    #[test]
    fn the_frames_a_hole_withholds_until_its_keyframe_are_the_hosts_not_the_paths() {
        let mut f = Fixture::new();
        f.report(GOOD);
        let stats = |frames_dropped| Feedback::Stats {
            decode_queue: 0,
            frames_dropped,
            jitter_ms: 0.0,
            rtt_ms: 7.0,
            width_css: 1920,
            height_css: 1080,
        };
        f.governor.on_feedback(f.now, &stats(0));
        f.report(GOOD);

        // one refusal, then nine deltas held back for the keyframe: the viewer
        // reports all ten missing, and none of them is the path's.
        f.pacer.dropped_over_budget += 1;
        for _ in 0..9 {
            f.governor.on_frame_withheld();
        }
        f.governor.on_feedback(f.now, &stats(10));
        assert_eq!(f.report(GOOD), None);
        assert_eq!(f.governor.stats().frame_gaps, 0);
        assert_eq!(f.governor.stats().cuts, 0);
    }

    #[test]
    fn frames_withheld_before_the_first_one_sent_are_never_credited() {
        let mut governor = Governor::new(GovernorConfig::new(CONFIGURED));
        governor.on_frame_withheld();
        assert_eq!(governor.unmatched_refusals, 0);
    }

    #[test]
    fn an_offset_step_resets_the_reference_rather_than_faking_a_rise() {
        let mut f = Fixture::new();
        f.report(GOOD);
        // The viewer re-estimates its clock offset and it moves 200 ms. Every
        // past sample is now on a different footing.
        f.governor.on_frame_sent(900, f.send_us);
        f.governor.on_feedback(
            f.now,
            &Feedback::Fb {
                frame_id: 900,
                t_arrival_us: f.send_us as i64 + GOOD - 7_200_000,
                t_decode_us: 0,
                t_present_us: 0,
                clock_offset_us: 7_200_000,
            },
        );
        assert_eq!(f.governor.stats().reference_resets, 1);
        assert_eq!(f.governor.stats().last_rise_us, 0);
        f.now += REPORT;
        assert_eq!(
            f.governor.on_report(f.now, f.pacer),
            None,
            "a clock step is not congestion"
        );
    }

    #[test]
    fn feedback_for_a_frame_that_was_never_sent_is_counted_not_guessed_at() {
        let mut f = Fixture::new();
        f.governor.on_feedback(
            f.now,
            &Feedback::Fb {
                frame_id: 4_242,
                t_arrival_us: 1,
                t_decode_us: 0,
                t_present_us: 0,
                clock_offset_us: 0,
            },
        );
        assert_eq!(f.governor.stats().unmatched_feedback, 1);
        assert_eq!(f.governor.stats().delay_samples, 0);
        assert_eq!(f.governor.reference_min_us(), None);
    }

    #[test]
    fn a_delay_that_outlives_the_window_becomes_the_new_baseline() {
        // Not a bug to fix here — it is the algorithm's known blind spot, and
        // the test pins it so nobody reads the absence of a cut as health.
        let mut f = Fixture::new();
        f.report(GOOD);
        assert_eq!(f.report(RISEN), Some(16_000_000));
        f.now += REFERENCE_WINDOW + HOLD;
        assert_eq!(
            f.report(RISEN),
            Some(16_800_000),
            "the raised delay is all the window holds, so it reads as quiet"
        );
    }

    #[test]
    fn the_ceiling_can_move_under_the_target_and_takes_it_with_it() {
        let mut f = Fixture::new();
        f.governor.set_configured_bps(6_000_000);
        assert_eq!(f.governor.target_bps(), 6_000_000);
        f.now += HOLD;
        for _ in 0..10 {
            f.report(GOOD);
        }
        assert_eq!(f.governor.target_bps(), 6_000_000);
    }

    #[test]
    fn the_rolling_minimum_forgets_samples_older_than_the_window() {
        let mut window = MinWindow::new(Duration::from_secs(30));
        let t0 = Instant::now();
        window.push(t0, 5_000);
        window.push(t0 + Duration::from_secs(1), 9_000);
        assert_eq!(window.min(), Some(5_000));
        window.push(t0 + Duration::from_secs(31), 9_500);
        assert_eq!(window.min(), Some(9_000));
    }

    // ------------------------------------------------------- the ladder ---

    use crate::session::quality::ResolutionCap;

    const TOP: QualityRung = QualityRung {
        fps: 60,
        resolution: ResolutionCap::Native,
    };

    #[test]
    fn the_ladder_does_not_move_until_the_rate_has_run_out() {
        let mut f = Fixture::new();
        let changes = f.drive_to_the_floor();
        // Ten cuts to reach the floor, every one of them a degraded window, and
        // exactly one rung given up: the one on the window where 20% off the
        // target stopped being an answer.
        assert!(f.governor.stats().cuts >= 10);
        assert_eq!(changes.len(), 1, "frames are spent only after bits are");
        assert_eq!(changes[0].previous, TOP);
        assert_eq!(
            changes[0].rung,
            QualityRung {
                fps: 30,
                resolution: ResolutionCap::Native
            }
        );
        assert!(!changes[0].needs_new_encoder());
    }

    /// The scripted trace: sixty seconds of a path that will not recover, then
    /// the ladder has nothing left to give and says so by staying still.
    #[test]
    fn a_path_that_never_recovers_walks_the_ladder_down_once_and_stops() {
        let mut f = Fixture::new();
        let mut changes = f.drive_to_the_floor();
        for _ in 0..40 {
            if let Some(change) = f.degraded_window() {
                changes.push(change);
            }
        }
        let rungs: Vec<QualityRung> = changes.iter().map(|change| change.rung).collect();
        assert_eq!(
            rungs,
            vec![
                QualityRung {
                    fps: 30,
                    resolution: ResolutionCap::Native
                },
                QualityRung {
                    fps: 15,
                    resolution: ResolutionCap::Native
                },
            ],
            "frame rate only, one rung at a time"
        );
        assert_eq!(f.governor.stats().ladder_down, 2);
        assert_eq!(f.governor.stats().ladder_up, 0);
        assert_eq!(f.governor.stats().rung_index, 2);
    }

    /// Every rung move is a frame-rate move: a new encoder at the new rate,
    /// which the tier set carries, and never a new encode size. A preset
    /// change is the one move that re-plans it, and
    /// `a_new_preset_restarts_the_ladder_at_its_own_top` pins that half.
    #[test]
    fn no_congestion_rung_re_plans_the_encode_size() {
        let mut f = Fixture::new();
        let mut changes = f.drive_to_the_floor();
        for _ in 0..40 {
            if let Some(change) = f.degraded_window() {
                changes.push(change);
            }
        }
        let rebuilds: Vec<bool> = changes
            .iter()
            .map(LadderChange::needs_new_encoder)
            .collect();
        assert_eq!(rebuilds, vec![false, false]);
    }

    #[test]
    fn no_rung_moves_twice_inside_the_dwell() {
        let mut f = Fixture::new();
        f.drive_to_the_floor();
        let at = f.now;
        // Two more degraded windows land 2.5 s apart, inside the 5 s dwell.
        assert_eq!(f.degraded_window(), None);
        assert!(f.now.duration_since(at) < LADDER_DWELL);
        assert!(f.degraded_window().is_some(), "and the next one is free");
    }

    /// The other half: a path that recovers gets its rungs back in the order it
    /// lost them, and never faster than the dwell — which is what makes the
    /// ladder a ladder rather than a thing that flaps.
    #[test]
    fn a_recovered_path_gives_the_rungs_back_in_the_order_it_took_them() {
        let mut f = Fixture::new();
        f.drive_to_the_floor();
        for _ in 0..40 {
            f.degraded_window();
        }
        let down = f.governor.stats().ladder_down;
        assert_eq!(down, 2);

        let mut back = Vec::new();
        for _ in 0..400 {
            f.report(GOOD);
            if let Some(change) = f.governor.take_ladder() {
                back.push(change);
            }
        }
        let rungs: Vec<QualityRung> = back.iter().map(|change| change.rung).collect();
        assert_eq!(
            rungs,
            vec![
                QualityRung {
                    fps: 30,
                    resolution: ResolutionCap::Native
                },
                TOP,
            ],
            "exactly the descent, retraced"
        );
        assert_eq!(f.governor.stats().ladder_up, down);
        assert_eq!(f.governor.rung(), TOP);
        assert_eq!(f.governor.target_bps(), CONFIGURED);
    }

    /// No rung is given back while the rate is still climbing out of the cut
    /// that cost it. A quiet report at the floor is not a recovered path.
    #[test]
    fn a_rung_is_not_given_back_on_a_quiet_report_alone() {
        let mut f = Fixture::new();
        f.drive_to_the_floor();
        assert_eq!(f.governor.stats().ladder_down, 1);
        // Well past the dwell, and far more than the six quiet reports the
        // hysteresis asks for — but the target is still down at the floor.
        for _ in 0..30 {
            f.report(GOOD);
            assert_eq!(f.governor.take_ladder(), None);
        }
        assert!(f.governor.target_bps() < CONFIGURED);
        assert_eq!(f.governor.stats().ladder_up, 0);
    }

    #[test]
    fn a_new_preset_restarts_the_ladder_at_its_own_top() {
        let mut f = Fixture::new();
        f.drive_to_the_floor();
        assert_eq!(f.governor.rung().fps, 30);

        let ceiling = Ceiling {
            bitrate_bps: 10_000_000,
            fps: 30,
            resolution: ResolutionCap::P1080,
        };
        f.governor.set_ceiling(ceiling);
        let change = f.governor.take_ladder().expect("the rung moved");
        assert_eq!(
            change.rung,
            QualityRung {
                fps: 30,
                resolution: ResolutionCap::P1080
            }
        );
        assert!(change.needs_new_encoder(), "1080p is a new encode size");
        assert_eq!(f.governor.ceiling(), ceiling);
        assert_eq!(f.governor.stats().rung_index, 0);
    }

    #[test]
    fn a_preset_with_nothing_left_to_trade_simply_stays_where_it_is() {
        let mut f = Fixture::new();
        f.governor.set_ceiling(Ceiling {
            bitrate_bps: 5_000_000,
            fps: 15,
            resolution: ResolutionCap::P720,
        });
        f.governor.take_ladder();
        f.drive_to_the_floor();
        for _ in 0..20 {
            assert_eq!(f.degraded_window(), None);
        }
        assert_eq!(f.governor.stats().ladder_down, 0);
        assert!(f.governor.stats().cuts > 0, "the rate still answered");
    }

    // -------------------------------------------------- the path budget ---

    /// The trap `budget.rs` names: `Ceiling::from_quality` floors at 5 Mbps, so
    /// a degraded cap written *into* the stored ceiling would be floored back
    /// up the next time the viewer touched the quality menu. Stored raw and
    /// clamped on read, no order of calls can lose it.
    #[test]
    fn the_governor_applies_the_path_clamp_after_the_menus_own_floor() {
        let asked = Ceiling::from_quality("native", 50_000, 60);
        let mut governor = Governor::new(GovernorConfig::for_ceiling(asked));
        governor.set_path_profile(PathProfile::RelayTls);
        assert_eq!(governor.ceiling().bitrate_bps, 6_000_000);
        assert_eq!(governor.ceiling().fps, 30, "and the fps cap with it");
        assert_eq!(governor.target_bps(), 6_000_000, "the target came down at once");

        // The viewer works the quality menu again, twice, in both directions.
        for kbps in [30_000, 5_000, 50_000] {
            governor.set_ceiling(Ceiling::from_quality("native", kbps, 60));
            assert!(
                governor.ceiling().bitrate_bps <= 6_000_000,
                "{kbps} kbps asked, and the tls cap still holds"
            );
            assert!(governor.ceiling().fps <= 30);
            assert!(governor.target_bps() <= 6_000_000);
        }
        assert_eq!(
            governor.requested_ceiling().bitrate_bps,
            50_000_000,
            "what the viewer asked for is kept whole underneath"
        );
        // The configured floor (50 Mbps / 8) sits *above* the degraded cap, and
        // the cap is the one that wins.
        assert!(GovernorConfig::for_ceiling(asked).floor_bps > 6_000_000);
        assert!(governor.target_bps() <= governor.ceiling().bitrate_bps);
    }

    #[test]
    fn a_relayed_path_caps_the_ladder_as_well_as_the_rate() {
        let mut f = Fixture::new();
        assert_eq!(f.governor.rung(), TOP);
        f.governor.set_path_profile(PathProfile::RelayTls);
        let change = f.governor.take_ladder().expect("the top rung moved");
        assert_eq!(change.previous, TOP);
        assert_eq!(
            change.rung,
            QualityRung {
                fps: 30,
                resolution: ResolutionCap::Native
            },
            "a 30 fps cap has no 60 fps rung to descend from"
        );
        assert_eq!(f.governor.stats().rung_index, 0);
    }

    /// An ICE restart or the one relay→direct promotion moves the profile under
    /// a live session, and the rate has to move with it — in both directions,
    /// with no `quality` message to prompt it.
    #[test]
    fn a_path_that_changes_mid_session_re_derives_rather_than_accumulates() {
        let mut f = Fixture::new();
        f.governor.set_path_profile(PathProfile::RelayTls);
        assert_eq!(f.governor.target_bps(), 6_000_000);
        f.governor.set_path_profile(PathProfile::RelayUdp);
        assert_eq!(f.governor.ceiling().bitrate_bps, 20_000_000, "20 is under the 25 cap");
        f.governor.set_path_profile(PathProfile::Direct);
        assert_eq!(f.governor.ceiling(), Ceiling::default());
        assert_eq!(f.governor.path_profile(), Some(PathProfile::Direct));
        // and re-reporting the same pair is not a ladder restart.
        f.governor.take_ladder();
        f.governor.set_path_profile(PathProfile::Direct);
        assert_eq!(f.governor.take_ladder(), None);
    }

    // ------------------------------------------- the shared host uplink ---

    fn claim(viewer_id: &str, ctl: bool, demand_bps: u32) -> UplinkClaim {
        UplinkClaim {
            viewer_id: viewer_id.to_owned(),
            ctl,
            demand_bps,
        }
    }

    #[test]
    fn the_shared_budget_never_allocates_more_than_the_estimate() {
        let rosters: [Vec<UplinkClaim>; 4] = [
            vec![claim("a", true, 50_000_000)],
            vec![claim("a", true, 50_000_000), claim("b", false, 50_000_000)],
            vec![
                claim("a", true, 20_000_000),
                claim("b", false, 5_000_000),
                claim("c", false, 20_000_000),
            ],
            // Eight viewers on a 2 Mbps uplink: most of them cannot be floored.
            (0..8)
                .map(|i| claim(&format!("v{i}"), i == 0, 20_000_000))
                .collect(),
        ];
        for estimate in [0, 500_000, 2_000_000, 10_000_000, 200_000_000] {
            let budget = UplinkBudget::new(estimate);
            for roster in &rosters {
                let shares = budget.allocate(roster);
                let total: u64 = shares.iter().map(|s| u64::from(s.bps)).sum();
                assert!(
                    total <= u64::from(estimate),
                    "{} viewers allocated {total} of {estimate}",
                    roster.len()
                );
                assert_eq!(shares.len(), roster.len(), "everyone gets an answer");
                for (share, claim) in shares.iter().zip(roster) {
                    assert_eq!(share.viewer_id, claim.viewer_id, "in the roster's order");
                    assert!(share.bps <= claim.demand_bps, "nobody is given more than it wants");
                    assert_eq!(share.starved, share.bps == 0);
                }
            }
        }
    }

    #[test]
    fn a_watcher_never_starves_a_controller() {
        // A DSL uplink and four viewers: the floors alone are most of it.
        let budget = UplinkBudget::new(1_200_000);
        let roster = [
            claim("w1", false, 20_000_000),
            claim("w2", false, 20_000_000),
            claim("w3", false, 20_000_000),
            claim("ctl", true, 20_000_000),
        ];
        let shares = budget.allocate(&roster);
        let controller = shares.iter().find(|s| s.viewer_id == "ctl").expect("served");
        assert!(!controller.starved, "the person driving is floored first");
        assert_eq!(controller.bps, 700_000, "its floor plus the whole remainder");
        for watcher in shares.iter().filter(|s| s.viewer_id != "ctl") {
            assert!(
                watcher.bps < controller.bps,
                "{} took a share of the controller's rate",
                watcher.viewer_id
            );
        }
        assert_eq!(
            shares.iter().filter(|s| s.starved).count(),
            2,
            "the estimate floors two of the four, and says so about the rest"
        );
        // The roster's order cannot change who is served: the controller is
        // last here and still first.
        assert_eq!(shares.iter().map(|s| s.bps).collect::<Vec<_>>(), vec![
            500_000, 0, 0, 700_000
        ]);
    }

    #[test]
    fn the_remainder_is_proportional_to_what_each_viewer_still_wants() {
        let budget = UplinkBudget::new(20_000_000);
        // Two controllers, so the split inside the group is the fair part.
        let shares = budget.allocate(&[
            claim("a", true, 30_000_000),
            claim("b", true, 10_000_000),
            claim("c", false, 20_000_000),
        ]);
        // 1.5 Mbps of floors, 18.5 left; a wants 29.5 and b 9.5 of it, so the
        // controllers take it all in a 29.5:9.5 ratio and the watcher keeps its
        // floor alone.
        assert_eq!(shares[0].bps, 500_000 + 13_993_589);
        assert_eq!(shares[1].bps, 500_000 + 4_506_410);
        assert_eq!(
            shares[2].bps, 500_001,
            "its floor, and the one bps the controllers' rounding left behind"
        );
        let total: u64 = shares.iter().map(|s| u64::from(s.bps)).sum();
        assert!(total <= 20_000_000);
    }

    #[test]
    fn a_share_smaller_than_the_viewers_own_ceiling_is_the_one_that_binds() {
        let mut f = Fixture::new();
        f.governor.set_uplink_share(4_000_000);
        assert_eq!(f.governor.ceiling().bitrate_bps, 4_000_000);
        assert_eq!(f.governor.target_bps(), 4_000_000, "at once, not next report");
        assert_eq!(f.governor.uplink_share_bps(), Some(4_000_000));
        // It never raises: a viewer allocated more than its ceiling still has
        // its ceiling.
        f.governor.set_uplink_share(200_000_000);
        assert_eq!(f.governor.ceiling(), Ceiling::default());
        // And a share below the configured floor wins over the floor, or the
        // shared budget would be allocating bits the viewer then ignores.
        f.governor.set_uplink_share(600_000);
        assert_eq!(f.governor.target_bps(), 600_000);
        assert!(f.governor.cfg.floor_bps > 600_000);
        f.now += HOLD;
        for _ in 0..20 {
            f.report(GOOD);
        }
        assert_eq!(f.governor.target_bps(), 600_000, "and the climb stops there");
    }

    #[test]
    fn the_state_word_says_which_of_the_four_things_it_is_doing() {
        let mut f = Fixture::new();
        // The first window is the reference: a delay is only raised against
        // something, so the rise the cut answers needs a quiet window first.
        f.report(GOOD);
        assert_eq!(f.governor.state(f.now), GovernorState::Ceiling);
        f.report(RISEN);
        assert_eq!(f.governor.state(f.now), GovernorState::Holding);
        f.now += HOLD;
        assert_eq!(f.governor.state(f.now), GovernorState::Climbing);
        f.drive_to_the_floor();
        f.now += HOLD;
        assert_eq!(f.governor.state(f.now), GovernorState::Pinned);
    }
}
