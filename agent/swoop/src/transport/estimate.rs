//! What the path to one viewer carries, and whether it has room for a frame
//! right now.
//!
//! str0m runs the estimator: GoogCC, the one Chrome and Meet use, fed by the
//! transport-wide reports every browser sends back. This keeps its own count of
//! the same reports, for what str0m does not do with them:
//!
//! - **Room.** A path that suddenly slows is full long before an estimate says
//!   so. Once more is unanswered than the path holds at its rate, the next frame
//!   is not encoded, and a frame never encoded leaves no hole to repair. Chrome
//!   calls it the congestion window.
//! - **The estimator's blind spot.** str0m 0.26 remembers the last
//!   [`REMEMBERED`] packets it sent and ignores a report about older ones. A
//!   path that fell from 50 to 5 Mbps left its estimate standing at 40 with nine
//!   packets in ten lost. What those reports say arrived is the path's rate, so
//!   the estimator starts again from that.
//! - **The encoder's part.** Resent packets and headers use the same path.
//!
//! `tests/media_bad_path.rs` runs it over a dozen networks, and the numbers here
//! are the ones that came out best there.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use crate::transport::governor::MinWindow;

/// Where a path nobody has measured yet starts. The estimator's first probes
/// reach a wired LAN's full rate within a second or two; a slow phone network
/// started at 20 Mbps took longer than that to recover.
pub const START_BPS: u32 = 10_000_000;

/// How many sent packets str0m matches a report against, fixed in its
/// `Session::new`.
const REMEMBERED: usize = 1000;
/// Nothing new is encoded past this many unanswered, short of [`REMEMBERED`].
const MAX_UNANSWERED: usize = 900;
/// What a long round trip may keep unanswered all the time, which leaves a
/// keyframe room below [`MAX_UNANSWERED`].
const STANDING_UNANSWERED: f64 = 700.0;
const PACKET_BITS: f64 = 1200.0 * 8.0;

/// How much longer than its best round trip a path may take to answer before it
/// counts as full.
const FULL_AFTER: Duration = Duration::from_millis(150);
/// Always room for this much, or a slow path would never take a frame at all.
const MIN_ROOM_BYTES: f64 = 20_000.0;

/// The part of the estimate that is picture; the rest is headers and slack.
const PICTURE_SHARE: f64 = 0.92;
/// Resends never take more than half: past that the picture is what is lost.
const LEAST_SHARE: f64 = 0.5;

/// A standing queue is drained at this share of the estimate, from when it is
/// longer than [`QUEUE_LONG`] until it is shorter than [`QUEUE_SHORT`].
const DRAIN_SHARE: f64 = 0.6;
const QUEUE_LONG: Duration = Duration::from_millis(60);
const QUEUE_SHORT: Duration = Duration::from_millis(30);
/// How far back the best round trip is looked for, so a path that got longer
/// for good is not drained for ever.
const BEST_WITHIN: Duration = Duration::from_secs(15);

/// The span the arrived bytes are measured over, and the least that says
/// anything.
const ARRIVED_OVER: Duration = Duration::from_millis(300);
const ARRIVED_LEAST: Duration = Duration::from_millis(90);
/// The estimator starts again a little under what got through, so the queue
/// that built up drains.
const RESTART_SHARE: f64 = 0.85;
const RESTART_LEAST_BPS: f64 = 300_000.0;

/// How often the resend rate is taken.
const RESENDS_EVERY: Duration = Duration::from_millis(200);

/// A packet nobody answered for this long is lost, and with it the wait for its
/// answer: after an outage no report comes until something new is sent.
const LOST_AFTER: Duration = Duration::from_secs(1);

#[derive(Debug)]
pub struct PathEstimate {
    estimate_bps: f64,
    /// When each packet no report has covered yet left, and its bytes.
    unanswered: VecDeque<(Instant, usize)>,
    /// The transport-wide sequence number of the first of them.
    first: u16,
    in_flight: usize,
    /// When each report came, and the bytes it said arrived.
    arrived: VecDeque<(Instant, usize)>,
    rtt: Duration,
    rtts: MinWindow,
    resent: usize,
    resent_since: Instant,
    resend_bps: f64,
    draining_bps: Option<f64>,
}

impl PathEstimate {
    pub fn new(now: Instant, start_bps: u32) -> Self {
        Self {
            estimate_bps: f64::from(start_bps),
            unanswered: VecDeque::new(),
            first: 0,
            in_flight: 0,
            arrived: VecDeque::new(),
            rtt: Duration::ZERO,
            rtts: MinWindow::new(BEST_WITHIN),
            resent: 0,
            resent_since: now,
            resend_bps: 0.0,
            draining_bps: None,
        }
    }

    /// str0m's newest estimate.
    pub fn estimated(&mut self, bps: u64) {
        self.estimate_bps = bps as f64;
    }

    /// One packet left. `resend` is anything that is not a frame's or a sound's
    /// own packet.
    pub fn sent(&mut self, now: Instant, seq: u16, bytes: usize, resend: bool) {
        if seq != self.first.wrapping_add(self.unanswered.len() as u16) {
            self.unanswered.clear();
            self.in_flight = 0;
        }
        if self.unanswered.is_empty() {
            self.first = seq;
        }
        self.unanswered.push_back((now, bytes));
        self.in_flight += bytes;
        if resend {
            self.resent += bytes;
        }
    }

    /// One of the viewer's reports: it covers `count` packets from `base` on, and
    /// `arrived` of them did. `Some` is the rate the estimator must start again
    /// from, because it can no longer see what the path does.
    pub fn report(&mut self, now: Instant, base: u16, count: u16, arrived: usize) -> Option<u64> {
        let fresh = base.wrapping_add(count).wrapping_sub(self.first) as i16;
        if fresh <= 0 || fresh as usize > self.unanswered.len() {
            return None;
        }
        let answered_before = self.first.wrapping_sub(base) as i16;
        let blind = self.unanswered.len() as i64 + i64::from(answered_before) > REMEMBERED as i64;

        let fresh = fresh as usize;
        let (mut bytes, mut left) = (0, now);
        for (at, size) in self.unanswered.drain(..fresh) {
            (bytes, left) = (bytes + size, at);
        }
        self.first = self.first.wrapping_add(fresh as u16);
        self.in_flight -= bytes;
        self.rtt = now.saturating_duration_since(left);
        self.rtts.push(now, self.rtt.as_micros() as i64);

        self.arrived
            .push_back((now, bytes * arrived.min(fresh) / fresh));
        while self.arrived.len() > 2
            && now.saturating_duration_since(self.arrived[1].0) > ARRIVED_OVER
        {
            self.arrived.pop_front();
        }

        let restart = blind
            .then(|| self.arrived_bps())
            .flatten()
            .map(|bps| (bps * RESTART_SHARE).max(RESTART_LEAST_BPS))
            .filter(|bps| *bps < self.estimate_bps);
        if let Some(bps) = restart {
            self.estimate_bps = bps;
        }

        let queue = self.rtt.saturating_sub(self.best_rtt());
        self.draining_bps = match self.draining_bps {
            None if queue > QUEUE_LONG.max(self.best_rtt() / 2) => {
                Some(self.estimate_bps * DRAIN_SHARE)
            }
            Some(_) if queue < QUEUE_SHORT => None,
            unchanged => unchanged,
        };
        restart.map(|bps| bps as u64)
    }

    /// Once a turn: what time alone changes.
    pub fn tick(&mut self, now: Instant) {
        let lost_after = LOST_AFTER.max(self.best_rtt() * 4);
        while let Some((left, bytes)) = self.unanswered.front().copied() {
            if now.saturating_duration_since(left) < lost_after {
                break;
            }
            self.unanswered.pop_front();
            self.first = self.first.wrapping_add(1);
            self.in_flight -= bytes;
        }
        let over = now.saturating_duration_since(self.resent_since);
        if over >= RESENDS_EVERY {
            self.resend_bps = self.resent as f64 * 8.0 / over.as_secs_f64();
            (self.resent, self.resent_since) = (0, now);
        }
    }

    /// The rate the encoder may run at.
    pub fn carries_bps(&self) -> u32 {
        let picture = self.estimate_bps * PICTURE_SHARE - self.resend_bps;
        let bps = picture
            .max(self.estimate_bps * LEAST_SHARE)
            .min(self.draining_bps.unwrap_or(f64::MAX))
            // zero before the first report, which is no cap
            .min(STANDING_UNANSWERED * PACKET_BITS / self.rtt.as_secs_f64());
        bps as u32
    }

    /// Whether the path has room for another frame at `target_bps`, with `queued`
    /// bytes still waiting to leave.
    pub fn has_room(&self, target_bps: u64, queued: usize) -> bool {
        self.unanswered.len() < MAX_UNANSWERED && self.used(target_bps, queued) < 1.0
    }

    /// How full the path is at `target_bps`: 1 is full.
    pub fn used(&self, target_bps: u64, queued: usize) -> f64 {
        // before the first report the round trip is anyone's guess
        let best = self.rtts.min().map_or(Duration::from_secs(1), |us| {
            Duration::from_micros(us as u64)
        });
        let bps = (target_bps as f64).min(self.estimate_bps);
        let holds = bps / 8.0 * (best + FULL_AFTER).as_secs_f64();
        (self.in_flight + queued) as f64 / holds.max(MIN_ROOM_BYTES)
    }

    pub fn rtt(&self) -> Duration {
        self.rtt
    }

    fn best_rtt(&self) -> Duration {
        Duration::from_micros(self.rtts.min().unwrap_or(0) as u64)
    }

    fn arrived_bps(&self) -> Option<f64> {
        let (first, last) = (self.arrived.front()?.0, self.arrived.back()?.0);
        let span = last.saturating_duration_since(first);
        // the first report's bytes arrived before the span began
        let bytes: usize = self.arrived.iter().skip(1).map(|(_, bytes)| bytes).sum();
        (span >= ARRIVED_LEAST).then(|| bytes as f64 * 8.0 / span.as_secs_f64())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PACKET: usize = 1200;

    /// A path at 12 mbps, 1250 packets a second, that answers every 50 ms.
    struct Path {
        estimate: PathEstimate,
        began: Instant,
        ms: u64,
        seq: u16,
    }

    impl Path {
        fn new() -> Self {
            let began = Instant::now();
            // close to where the sequence wraps, which every session reaches
            Self {
                estimate: PathEstimate::new(began, 12_000_000),
                began,
                ms: 0,
                seq: 65_500,
            }
        }

        fn now(&self) -> Instant {
            self.began + Duration::from_millis(self.ms)
        }

        fn send(&mut self, count: u16, resend: bool) {
            for _ in 0..count {
                self.estimate.sent(self.now(), self.seq, PACKET, resend);
                self.seq = self.seq.wrapping_add(1);
            }
        }

        fn wait(&mut self, ms: u64) {
            self.ms += ms;
            self.estimate.tick(self.now());
        }

        /// A report on the last `count` packets sent.
        fn hear(&mut self, count: u16, arrived: usize) -> Option<u64> {
            self.estimate
                .report(self.now(), self.seq.wrapping_sub(count), count, arrived)
        }

        /// `rounds` of 50 ms with everything arriving `rtt_ms` after it left.
        fn hum(&mut self, rounds: u32, rtt_ms: u64) {
            for _ in 0..rounds {
                self.send(62, false);
                self.wait(rtt_ms);
                assert_eq!(self.hear(62, 62), None);
                self.wait(50 - rtt_ms);
            }
        }
    }

    #[test]
    fn a_quiet_path_carries_its_estimate_less_the_headers() {
        let mut path = Path::new();
        path.hum(20, 10);
        assert_eq!(path.estimate.carries_bps(), 11_040_000);
        assert!(path.estimate.has_room(11_040_000, 0));
    }

    /// 12 mbps for a 10 ms round trip and 150 ms more is 240 KB.
    #[test]
    fn a_path_with_too_much_unanswered_has_no_room_until_it_answers() {
        let mut path = Path::new();
        path.hum(20, 10);
        path.send(190, false);
        assert!(path.estimate.has_room(12_000_000, 0));
        assert!(
            !path.estimate.has_room(12_000_000, 20_000),
            "what waits to leave counts too"
        );
        path.send(20, false);
        assert!(!path.estimate.has_room(12_000_000, 0));
        path.wait(10);
        path.hear(210, 210);
        assert!(path.estimate.has_room(12_000_000, 0));
    }

    /// With nothing sent, nothing is ever answered: a path that went away and
    /// came back would otherwise be full for good.
    #[test]
    fn a_silence_empties_the_path() {
        let mut path = Path::new();
        path.hum(20, 10);
        path.send(400, false);
        path.wait(900);
        assert!(!path.estimate.has_room(12_000_000, 0));
        path.wait(200);
        assert!(path.estimate.has_room(12_000_000, 0));
        // and the count carries on from what is sent next
        path.hum(1, 10);
        assert!(path.estimate.has_room(12_000_000, 0));
    }

    #[test]
    fn resends_come_out_of_the_pictures_share_and_never_take_more_than_half() {
        let mut path = Path::new();
        path.hum(20, 10);
        // 4.8 mbps of them
        for _ in 0..4 {
            path.send(25, true);
            path.wait(50);
            path.hear(25, 25);
        }
        assert_eq!(path.estimate.carries_bps(), 6_240_000);
        for _ in 0..4 {
            path.send(62, true);
            path.wait(50);
            path.hear(62, 62);
        }
        assert_eq!(path.estimate.carries_bps(), 6_000_000);
    }

    #[test]
    fn a_standing_queue_is_drained_and_then_let_be() {
        let mut path = Path::new();
        path.hum(20, 10);
        path.send(62, false);
        path.wait(90);
        path.hear(62, 62);
        assert_eq!(path.estimate.carries_bps(), 7_200_000);
        path.hum(1, 45);
        assert_eq!(
            path.estimate.carries_bps(),
            7_200_000,
            "half drained is not drained"
        );
        path.hum(1, 20);
        assert_eq!(path.estimate.carries_bps(), 11_040_000);
    }

    /// 700 packets of 1200 bytes a round trip: 22.4 mbps at 300 ms.
    #[test]
    fn a_long_round_trip_is_held_to_what_str0m_remembers() {
        let mut path = Path::new();
        path.estimate.estimated(50_000_000);
        for _ in 0..4 {
            path.send(100, false);
            path.wait(300);
            path.hear(100, 100);
        }
        assert_eq!(path.estimate.carries_bps(), 22_400_000);
        path.send(MAX_UNANSWERED as u16, false);
        assert!(!path.estimate.has_room(80_000_000, 0));
    }

    /// The path fell to a tenth while the estimate stood: str0m has forgotten
    /// the packets these reports are about, so it is told what got through.
    #[test]
    fn an_estimate_str0m_can_no_longer_correct_starts_again_from_what_arrived() {
        let mut path = Path::new();
        path.estimate.estimated(50_000_000);
        path.send(1400, false);
        let mut restarts = Vec::new();
        for round in 0u16..6 {
            path.wait(50);
            let base = path.seq.wrapping_sub(1400).wrapping_add(round * 50);
            restarts.extend(path.estimate.report(path.now(), base, 50, 25));
        }
        // 25 packets every 50 ms is 4.8 mbps, and it starts under that
        assert_eq!(
            restarts,
            vec![4_080_000],
            "once, for the reports str0m cannot see"
        );
        assert!(path.estimate.carries_bps() < 4_080_000);
    }

    /// A report whose first packets were lost begins before the last one ended.
    /// Taken for an old one, it restarted the estimator on every lossy path.
    #[test]
    fn a_report_that_overlaps_the_last_one_is_not_an_old_one() {
        let mut path = Path::new();
        path.hum(20, 10);
        path.send(62, false);
        path.wait(10);
        assert_eq!(path.hear(80, 40), None);
        assert_eq!(path.hear(62, 40), None, "said twice, counted once");
        assert_eq!(path.estimate.in_flight, 0);
    }
}
