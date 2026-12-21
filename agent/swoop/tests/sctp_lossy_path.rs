//! The streamer's data channels on a path that loses packets.
//!
//! The viewer ends a session when no pong has come for eight seconds while ICE
//! is up (`web/lib/swoop/feedback.ts`, `PONG_SILENCE_MS`). On 2026-12-20 that
//! ended six sessions to TEC-A4D in under three hours while the picture kept
//! flowing, on a path with a 200 to 340 ms round trip, about 5 % loss and
//! bursts to 59 % toward the viewer. Pongs and frame records ride unordered
//! channels with a lifetime (PROTOCOL §3), so a lost one is soon gone, and
//! eight seconds without one is the association not delivering.
//!
//! sctp-proto 0.10.4 stops delivering in two ways, and the tests marked red
//! below catch both. Under heavy loss its T3-rtx timer keeps the congestion
//! window at one packet, the frame records outrun it, and 0.10.4 never expires
//! a message it has not sent yet: the pongs queue behind seconds of stale
//! records and arrive after the viewer has given up on their pings. After a
//! cut, abandoned chunks still fill the window, so nothing new goes out until
//! the timer, backed off past the cut, fires. 0.10.7 expires unsent timed
//! messages and frees the window of abandoned ones, but it also abandons timed
//! messages still in flight, delivered or not, which on a round trip longer
//! than the lifetime jams the association another way. That is why the
//! lifetime is 1000 ms rather than the 250 it was; the clipboard test below
//! catches the jam.
//!
//! Two bare `Rtc`s in one process on simulated time, joined by a link that
//! drops a seeded share of datagrams each way after a fixed one-way delay, and
//! that can be cut outright, or made much worse toward the viewer, for a
//! while. No `RtcPeer`: what is under test is str0m's SCTP, which the peer
//! writes into as it is. The streamer's half writes what the session writes to
//! one viewer: a 48-byte frame record on `swoop-meta` sixty times a second, and
//! a pong on `swoop-feedback` once a second, standing in for its answer to the
//! viewer's ping. The viewer's half counts a pong as `SwoopFeedback` does: only
//! while the ping it answers is one of the four newest unanswered, so a pong
//! that comes four seconds late resets nothing; only while the path is up, the
//! clock starting again when it comes back; and only on its timer's ticks.
//!
//! ```text
//! cd agent/swoop
//! cargo test --test sctp_lossy_path -- --nocapture
//! cargo test --test sctp_lossy_path -- --ignored --nocapture never_silences  # red on 0.10.4
//! cargo test --test sctp_lossy_path -- --ignored --nocapture sweep           # the sweeps
//! ```

use std::cell::RefCell;
use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::Once;
use std::time::{Duration, Instant};

use str0m::channel::{ChannelConfig, ChannelId, Reliability};
use str0m::net::{Protocol, Receive, Transmit};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig};

const HOST: &str = "10.0.0.1:5000";
const VIEWER: &str = "10.0.0.2:6000";

const FEEDBACK: &str = "swoop-feedback";
const META: &str = "swoop-meta";
const CONTROL: &str = "swoop-control";

/// PROTOCOL §3: `swoop-feedback` and `swoop-meta` are both unordered with
/// `maxPacketLifeTime: 1000`.
const LIFETIME_MS: u16 = 1000;

/// One §4 frame record a frame, at 60 fps.
const FRAME_INTERVAL: Duration = Duration::from_nanos(16_666_667);
const RECORD_BYTES: usize = 48;

/// `PENDING_PINGS` in `feedback.ts`: a fifth ping abandons the oldest
/// unanswered one, and a pong for an abandoned ping is not counted.
const PENDING_PINGS: u32 = 4;

/// `PONG_SILENCE_MS` in `feedback.ts`.
const SILENCE: Duration = Duration::from_secs(8);

/// How long the viewer's ICE stays `connected` with nothing arriving. The
/// watchdog judges silence only while it does (`linkUp` in `peer.ts`). A
/// browser's ICE is not str0m's, so this is modelled rather than taken from
/// the viewer `Rtc`: libwebrtc marks a connection unwritable after about five
/// seconds without an answer to its checks.
const BROWSER_ICE_GIVES_UP: Duration = Duration::from_secs(5);

/// How long the two ends may take to connect and open both channels on a
/// clean link. Simulated time.
const CONNECT_WITHIN: Duration = Duration::from_secs(30);

/// Which datagrams the path loses, from when the session's traffic starts.
#[derive(Debug, Clone, Copy)]
enum Loss {
    /// Each datagram, each way, with this chance in a thousand.
    Steady(u64),
    /// The steady chance, and the path cut both ways for `length` once every
    /// `every`, the first cut half an `every` in.
    Outages {
        per_mille: u64,
        every: Duration,
        length: Duration,
    },
    /// The steady chance, and toward the viewer a heavier one for `length`
    /// once every `every`, the first half an `every` in: the streamer's own
    /// picture filling the uplink it shares with the data channels.
    Bursts {
        per_mille: u64,
        burst_per_mille: u64,
        every: Duration,
        length: Duration,
    },
}

/// A path: one fixed one-way delay, and what it loses.
#[derive(Debug, Clone, Copy)]
struct Path {
    one_way: Duration,
    loss: Loss,
    /// Whether the viewer's pings cross the lossy path too, the host
    /// answering only those that arrive. Otherwise every ping arrives, and
    /// only the streamer's half is under test.
    lossy_pings: bool,
    /// How often the viewer pings: every other tick of a 500 ms timer, so
    /// once a second while the page is in view, and every two seconds while
    /// it is hidden and WebKit runs its timers once a second.
    ping_every: Duration,
}

impl Path {
    /// TEC-A4D on 2026-12-20: about a 300 ms round trip.
    fn a4d(loss: Loss) -> Self {
        Self {
            one_way: Duration::from_millis(150),
            loss,
            lossy_pings: false,
            ping_every: Duration::from_secs(1),
        }
    }

    /// How long after it is written a pong still counts: its ping left the
    /// viewer one one-way delay before, and the `PENDING_PINGS`-th ping after
    /// it abandons it.
    fn pong_counts_within(&self) -> Duration {
        self.ping_every * PENDING_PINGS - self.one_way
    }

    /// When the path is worse than its steady chance: for `length` once every
    /// `every`.
    fn spells(&self) -> Option<(Duration, Duration)> {
        match self.loss {
            Loss::Steady(_) => None,
            Loss::Outages { every, length, .. } | Loss::Bursts { every, length, .. } => {
                Some((every, length))
            }
        }
    }
}

/// Whether `into` the lossy part of a run falls in a bad spell.
fn in_spell(into: Duration, every: Duration, length: Duration) -> bool {
    (into + every / 2).as_nanos() % every.as_nanos() < length.as_nanos()
}

impl std::fmt::Display for Path {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let pct = |p: u64| format!("{}.{}%", p / 10, p % 10);
        match self.loss {
            Loss::Steady(p) => write!(f, "{} each way", pct(p))?,
            Loss::Outages {
                per_mille,
                every,
                length,
            } => write!(
                f,
                "{} each way, cut for {} s every {} s",
                pct(per_mille),
                secs(length),
                every.as_secs()
            )?,
            Loss::Bursts {
                per_mille,
                burst_per_mille,
                every,
                length,
            } => write!(
                f,
                "{} each way, {} toward the viewer for {} s every {} s",
                pct(per_mille),
                pct(burst_per_mille),
                secs(length),
                every.as_secs()
            )?,
        }
        if self.lossy_pings {
            write!(f, ", pings lossy too")?;
        }
        if self.ping_every != Duration::from_secs(1) {
            write!(f, ", a ping every {} s", self.ping_every.as_secs())?;
        }
        write!(f, ", rtt {} ms", (self.one_way * 2).as_millis())
    }
}

/// splitmix64: a seeded coin that is the same on every machine and every
/// version of every crate.
struct Coin(u64);

impl Coin {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn lands_below(&mut self, per_mille: u64) -> bool {
        self.next() % 1000 < per_mille
    }
}

struct Datagram {
    arrives: Instant,
    source: SocketAddr,
    destination: SocketAddr,
    contents: Vec<u8>,
}

/// Both directions of the path. A fixed delay keeps each direction in order,
/// so a queue each is the whole of it.
struct Link {
    path: Path,
    coin: Coin,
    host: SocketAddr,
    /// Unset while the two ends connect, so every run starts from the same
    /// established association and every throw of the coin is on the session.
    lossy_since: Option<Instant>,
    toward_host: VecDeque<Datagram>,
    toward_viewer: VecDeque<Datagram>,
    sent: u64,
    lost: u64,
}

impl Link {
    fn new(path: Path, seed: u64, host: SocketAddr) -> Self {
        Self {
            path,
            coin: Coin(seed),
            host,
            lossy_since: None,
            toward_host: VecDeque::new(),
            toward_viewer: VecDeque::new(),
            sent: 0,
            lost: 0,
        }
    }

    /// Whether the path loses what leaves at `now` toward the host, or toward
    /// the viewer.
    fn loses(&mut self, now: Instant, toward_host: bool) -> bool {
        let Some(into) = self
            .lossy_since
            .and_then(|since| now.checked_duration_since(since))
        else {
            return false;
        };
        let bad = self
            .path
            .spells()
            .is_some_and(|(every, length)| in_spell(into, every, length));
        let per_mille = match self.path.loss {
            Loss::Outages { .. } if bad => 1000,
            Loss::Bursts {
                burst_per_mille, ..
            } if bad && !toward_host => burst_per_mille,
            Loss::Steady(p)
            | Loss::Outages { per_mille: p, .. }
            | Loss::Bursts { per_mille: p, .. } => p,
        };
        self.coin.lands_below(per_mille)
    }

    fn send(&mut self, now: Instant, t: Transmit) {
        self.sent += 1;
        if self.loses(now, t.destination == self.host) {
            self.lost += 1;
            return;
        }
        let datagram = Datagram {
            arrives: now + self.path.one_way,
            source: t.source,
            destination: t.destination,
            contents: t.contents.to_vec(),
        };
        if t.destination == self.host {
            self.toward_host.push_back(datagram);
        } else {
            self.toward_viewer.push_back(datagram);
        }
    }

    fn next_arrival(&self) -> Option<Instant> {
        [self.toward_host.front(), self.toward_viewer.front()]
            .into_iter()
            .flatten()
            .map(|d| d.arrives)
            .min()
    }

    /// The next datagram due by `now`, and whether it is for the host.
    fn pop_due(&mut self, now: Instant) -> Option<(bool, Datagram)> {
        let host_due = self.toward_host.front().is_some_and(|d| d.arrives <= now);
        let viewer_due = self.toward_viewer.front().is_some_and(|d| d.arrives <= now);
        match (host_due, viewer_due) {
            (true, true) => {
                let host_first = self.toward_host[0].arrives <= self.toward_viewer[0].arrives;
                if host_first {
                    self.toward_host.pop_front().map(|d| (true, d))
                } else {
                    self.toward_viewer.pop_front().map(|d| (false, d))
                }
            }
            (true, false) => self.toward_host.pop_front().map(|d| (true, d)),
            (false, true) => self.toward_viewer.pop_front().map(|d| (false, d)),
            (false, false) => None,
        }
    }
}

/// One end of the connection, driven by hand.
struct End {
    rtc: Rtc,
    wake: Instant,
    /// When the last datagram reached this end.
    heard: Instant,
    ice_up: bool,
    ice_drops: u32,
    opened: Vec<(ChannelId, String)>,
    inbox: Vec<(Instant, ChannelId, Vec<u8>)>,
}

impl End {
    fn new(addr: SocketAddr, now: Instant) -> Self {
        let mut rtc = RtcConfig::new().build(now);
        rtc.add_local_candidate(Candidate::host(addr, "udp").expect("a host candidate"));
        Self {
            rtc,
            wake: now,
            heard: now,
            ice_up: false,
            ice_drops: 0,
            opened: Vec::new(),
            inbox: Vec::new(),
        }
    }

    /// One input, then everything str0m has to say after it.
    fn feed(&mut self, input: Input, now: Instant, link: &mut Link) {
        self.rtc.handle_input(input).expect("handle_input");
        self.drain(now, link);
    }

    fn drain(&mut self, now: Instant, link: &mut Link) {
        loop {
            match self.rtc.poll_output().expect("poll_output") {
                Output::Timeout(at) => {
                    self.wake = at;
                    return;
                }
                Output::Transmit(t) => link.send(now, t),
                Output::Event(Event::IceConnectionStateChange(state)) => {
                    let up = matches!(
                        state,
                        IceConnectionState::Connected | IceConnectionState::Completed
                    );
                    if self.ice_up && !up {
                        self.ice_drops += 1;
                    }
                    self.ice_up = up;
                }
                Output::Event(Event::ChannelOpen(id, label)) => self.opened.push((id, label)),
                Output::Event(Event::ChannelData(data)) => {
                    self.inbox.push((now, data.id, data.data));
                }
                Output::Event(_) => {}
            }
        }
    }

    fn channel(&self, label: &str) -> Option<ChannelId> {
        self.opened
            .iter()
            .find(|(_, open)| open == label)
            .map(|(id, _)| *id)
    }
}

fn shaped(label: &str) -> ChannelConfig {
    ChannelConfig {
        label: label.to_string(),
        ordered: false,
        reliability: Reliability::MaxPacketLifetime {
            lifetime: LIFETIME_MS,
        },
        negotiated: None,
        protocol: "owlette.swoop.v1".to_string(),
    }
}

/// Move the clock to the first thing due, no later than `limit`, and do it:
/// datagrams that arrive, then each end's timers.
fn step(
    now: Instant,
    limit: Instant,
    host: &mut End,
    viewer: &mut End,
    link: &mut Link,
) -> Instant {
    let next = [
        Some(host.wake),
        Some(viewer.wake),
        link.next_arrival(),
        Some(limit),
    ]
    .into_iter()
    .flatten()
    .min()
    .expect("a limit")
    .max(now);
    while let Some((to_host, datagram)) = link.pop_due(next) {
        let end = if to_host { &mut *host } else { &mut *viewer };
        end.heard = next;
        let input = Input::Receive(
            next,
            Receive {
                proto: Protocol::Udp,
                source: datagram.source,
                destination: datagram.destination,
                contents: datagram.contents.as_slice().try_into().expect("a datagram"),
            },
        );
        end.feed(input, next, link);
    }
    if host.wake <= next {
        host.feed(Input::Timeout(next), next, link);
    }
    if viewer.wake <= next {
        viewer.feed(Input::Timeout(next), next, link);
    }
    next
}

// ------------------------------------------------- sctp-proto's own word ---

thread_local! {
    /// The `n_rtos` of every T3-rtx expiry sctp-proto logged on this thread
    /// and nobody has collected yet.
    static T3_EXPIRIES: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

/// Catches sctp-proto's `T3-rtx timed out: n_rtos=N` line, which is the timer
/// backing off in its own words. Thread-local, because the tests in this file
/// run on threads of their own and the logger is one per process.
struct T3Log;

impl log::Log for T3Log {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.target().starts_with("sctp_proto")
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let line = record.args().to_string();
        let Some(rest) = line.split("T3-rtx timed out: n_rtos=").nth(1) else {
            return;
        };
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if let Ok(n) = digits.parse() {
            T3_EXPIRIES.with(|expiries| expiries.borrow_mut().push(n));
        }
    }

    fn flush(&self) {}
}

fn catch_t3_expiries() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        log::set_boxed_logger(Box::new(T3Log)).expect("the only logger in this test binary");
        log::set_max_level(log::LevelFilter::Debug);
    });
}

// ------------------------------------------------------------------ run ---

/// What became of the pong for one ping.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Fate {
    /// The ping was lost on the way, so the host never answered it.
    PingLost,
    /// Written, and never delivered.
    Lost,
    /// Delivered this long after it was written.
    Delivered(Duration),
}

/// What became of the pongs due in one stretch of a run.
#[derive(Default)]
struct Fates {
    written: usize,
    lost: usize,
    /// Delivered, but for a ping the viewer had already given up on.
    late: usize,
    /// The longest any of them took to arrive.
    slowest: Duration,
}

/// What the viewer's watchdog would have seen.
struct Outcome {
    path: Path,
    seed: u64,
    length: Duration,
    /// Every stretch the watchdog timed: from a counted pong to the next, or
    /// to the path going down; the last is the one still open when the run
    /// ended. With its start, since the session's traffic began.
    gaps: Vec<(Duration, Duration)>,
    /// When each counted pong arrived, since the session's traffic began.
    counted: Vec<Duration>,
    /// For each ping in turn: when its pong was due, since the session's
    /// traffic began, and what became of it.
    pongs: Vec<(Duration, Fate)>,
    records_written: u64,
    records_delivered: u64,
    longest_record_gap: Duration,
    refused_writes: u64,
    /// For each second of the run, the most bytes the streamer's SCTP held
    /// for the two channels, written and not yet acknowledged: what a fresh
    /// pong queues behind.
    held: Vec<usize>,
    /// The modelled browser ICE going down: nothing heard for
    /// `BROWSER_ICE_GIVES_UP`.
    link_drops: u32,
    /// str0m's own ICE on either end, for comparison.
    str0m_ice_drops: u32,
    /// Every T3-rtx expiry: when (since the traffic began), and its `n_rtos`.
    t3: Vec<(Duration, u32)>,
    datagrams_sent: u64,
    datagrams_lost: u64,
}

fn run(path: Path, seed: u64, length: Duration) -> Outcome {
    catch_t3_expiries();
    let host_addr: SocketAddr = HOST.parse().expect("an address");
    let viewer_addr: SocketAddr = VIEWER.parse().expect("an address");
    let mut now = Instant::now();
    let mut link = Link::new(path, seed, host_addr);
    let mut host = End::new(host_addr, now);
    let mut viewer = End::new(viewer_addr, now);

    // the browser offers and opens both channels, as it does all five
    let mut api = viewer.rtc.sdp_api();
    api.add_channel_with_config(shaped(FEEDBACK));
    api.add_channel_with_config(shaped(META));
    let (offer, pending) = api.apply().expect("the offer has changes");
    let answer = host
        .rtc
        .sdp_api()
        .accept_offer(offer)
        .expect("the host answers");
    viewer
        .rtc
        .sdp_api()
        .accept_answer(pending, answer)
        .expect("the viewer applies the answer");
    host.drain(now, &mut link);
    viewer.drain(now, &mut link);

    let connect_by = now + CONNECT_WITHIN;
    let open = |end: &End| end.channel(FEEDBACK).is_some() && end.channel(META).is_some();
    while !(open(&host) && open(&viewer) && viewer.ice_up) {
        now = step(now, connect_by, &mut host, &mut viewer, &mut link);
        assert!(
            now < connect_by,
            "the two ends never opened both channels on a clean link (host {:?}, viewer {:?})",
            host.opened,
            viewer.opened
        );
    }
    let host_meta = host.channel(META).expect("open");
    let host_feedback = host.channel(FEEDBACK).expect("open");
    let viewer_meta = viewer.channel(META).expect("open");
    let viewer_feedback = viewer.channel(FEEDBACK).expect("open");
    T3_EXPIRIES.with(|expiries| expiries.borrow_mut().clear());

    let start = now;
    link.lossy_since = Some(start);
    let end = start + length;
    let mut next_record = start;
    let mut next_pong = start;
    let mut outcome = Outcome {
        path,
        seed,
        length,
        gaps: Vec::new(),
        counted: Vec::new(),
        pongs: Vec::new(),
        records_written: 0,
        records_delivered: 0,
        longest_record_gap: Duration::ZERO,
        refused_writes: 0,
        held: Vec::new(),
        link_drops: 0,
        str0m_ice_drops: 0,
        t3: Vec::new(),
        datagrams_sent: 0,
        datagrams_lost: 0,
    };
    // the watchdog: the last counted pong, and whether the path is up
    let mut last_pong: Option<Instant> = None;
    let mut link_up = true;
    let mut last_record = start;
    let counts_within = path.pong_counts_within();

    while now < end {
        let limit = next_record.min(next_pong).min(end);
        now = step(now, limit, &mut host, &mut viewer, &mut link);
        T3_EXPIRIES.with(|expiries| {
            for n in expiries.borrow_mut().drain(..) {
                outcome.t3.push((now - start, n));
            }
        });

        if now >= next_record || now >= next_pong {
            // str0m stamps a chunk with the time of its last input, which in
            // the session loop is never more than a poll old
            host.feed(Input::Timeout(now), now, &mut link);
            // every write is a mutation, and str0m wants a full drain after each
            if now >= next_record {
                let mut channel = host.rtc.channel(host_meta).expect("meta is open");
                if !channel
                    .write(true, &[0u8; RECORD_BYTES])
                    .expect("write a record")
                {
                    outcome.refused_writes += 1;
                }
                host.drain(now, &mut link);
                outcome.records_written += 1;
                next_record += FRAME_INTERVAL;
            }
            if now >= next_pong {
                // a pong carries the index of its ping
                let id = outcome.pongs.len();
                next_pong += path.ping_every;
                // the ping left the viewer one one-way delay ago, as a single
                // datagram, and a lost one counts as gone. a browser's SCTP may
                // resend it inside the 1000 ms lifetime, so this errs toward
                // silence
                if path.lossy_pings && link.loses(now - path.one_way, true) {
                    outcome.pongs.push((now - start, Fate::PingLost));
                } else {
                    let host_us = (now - start).as_micros() + 1_734_000_000_000_000;
                    let pong =
                        format!(r#"{{"t":"pong","id":{id},"tUs":{host_us},"hostUs":{host_us}}}"#);
                    let mut channel = host.rtc.channel(host_feedback).expect("feedback is open");
                    if !channel.write(false, pong.as_bytes()).expect("write a pong") {
                        outcome.refused_writes += 1;
                    }
                    host.drain(now, &mut link);
                    outcome.pongs.push((now - start, Fate::Lost));
                }
            }
            let held = [host_meta, host_feedback]
                .into_iter()
                .map(|id| host.rtc.channel(id).map_or(0, |mut c| c.buffered_amount()))
                .sum::<usize>();
            let second = second_of(now - start);
            if outcome.held.len() <= second {
                outcome.held.resize(second + 1, 0);
            }
            outcome.held[second] = outcome.held[second].max(held);
        }

        // the watchdog judges silence only while the path is up, and starts
        // its clock again when it comes back (`linkUp` in feedback.ts)
        let heard_lately = now - viewer.heard < BROWSER_ICE_GIVES_UP;
        if link_up && !heard_lately {
            link_up = false;
            outcome.link_drops += 1;
            if let Some(last) = last_pong {
                let down_at = viewer.heard + BROWSER_ICE_GIVES_UP;
                outcome.gaps.push((last - start, down_at.max(last) - last));
            }
        } else if !link_up && heard_lately {
            link_up = true;
            last_pong = last_pong.map(|_| now);
        }

        for (at, id, data) in viewer.inbox.drain(..) {
            if id == viewer_meta {
                outcome.records_delivered += 1;
                outcome.longest_record_gap = outcome.longest_record_gap.max(at - last_record);
                last_record = at;
            } else if id == viewer_feedback {
                let pong = pong_id(&data).expect("a pong");
                let took = at - start - outcome.pongs[pong].0;
                outcome.pongs[pong].1 = Fate::Delivered(took);
                if took >= counts_within {
                    continue;
                }
                outcome.counted.push(at - start);
                if let Some(last) = last_pong {
                    outcome.gaps.push((last - start, at - last));
                }
                last_pong = Some(at);
            }
        }
    }
    if let (Some(last), true) = (last_pong, link_up) {
        outcome.gaps.push((last - start, end - last));
    }
    outcome.str0m_ice_drops = viewer.ice_drops + host.ice_drops;
    outcome.datagrams_sent = link.sent;
    outcome.datagrams_lost = link.lost;
    outcome
}

fn pong_id(data: &[u8]) -> Option<usize> {
    let text = std::str::from_utf8(data).ok()?;
    let rest = text.split("\"id\":").nth(1)?;
    rest.split(',').next()?.parse().ok()
}

fn secs(d: Duration) -> String {
    format!("{:.2}", d.as_secs_f64())
}

fn kib(bytes: usize) -> String {
    format!("{:.1}", bytes as f64 / 1024.0)
}

/// Which second of the run a time in it falls in.
fn second_of(d: Duration) -> usize {
    usize::try_from(d.as_secs()).expect("a run of hours at most")
}

impl Outcome {
    /// The stretches in which the watchdog would have ended the session.
    fn silences(&self) -> Vec<(Duration, Duration)> {
        self.gaps
            .iter()
            .copied()
            .filter(|(from, gap)| self.fires(*from, *gap))
            .collect()
    }

    /// The watchdog looks only when its timer ticks, twice a ping interval,
    /// the ticks falling where pings leave the viewer. It fires at the first
    /// tick that finds `SILENCE` since the last pong, if that tick comes
    /// before the stretch ends.
    fn fires(&self, from: Duration, gap: Duration) -> bool {
        // counted from a tick, so the ticks fall on multiples of one
        let tick = (self.path.ping_every / 2).as_nanos();
        let due = (from + SILENCE + self.path.one_way).as_nanos();
        due.div_ceil(tick) * tick < (from + gap + self.path.one_way).as_nanos()
    }

    /// What became of the pongs due in `[from, until)`.
    fn fates(&self, from: Duration, until: Duration) -> Fates {
        let within = self.path.pong_counts_within();
        let mut fates = Fates::default();
        for (_, fate) in self
            .pongs
            .iter()
            .filter(|(due, _)| *due >= from && *due < until)
        {
            match *fate {
                Fate::PingLost => {}
                Fate::Lost => {
                    fates.written += 1;
                    fates.lost += 1;
                }
                Fate::Delivered(took) => {
                    fates.written += 1;
                    fates.late += usize::from(took >= within);
                    fates.slowest = fates.slowest.max(took);
                }
            }
        }
        fates
    }

    /// The most bytes the streamer's SCTP held in any second of
    /// `[from, until]`.
    fn most_held(&self, from: Duration, until: Duration) -> usize {
        let (first, last) = (second_of(from), second_of(until));
        self.held
            .iter()
            .take(last + 1)
            .skip(first)
            .copied()
            .max()
            .unwrap_or(0)
    }

    fn sorted_gaps(&self) -> Vec<Duration> {
        let mut gaps: Vec<Duration> = self.gaps.iter().map(|(_, gap)| *gap).collect();
        gaps.sort();
        gaps
    }

    /// For each bad spell that ended in the run, how long after it the next
    /// pong was counted. A transport that never stalls answers within a ping
    /// interval and a one-way delay.
    fn recoveries(&self) -> Vec<Duration> {
        let Some((every, length)) = self.path.spells() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let mut ended = every / 2 + length;
        while ended < self.length {
            let next = self.counted.partition_point(|at| *at < ended);
            if let Some(at) = self.counted.get(next) {
                out.push(*at - ended);
            }
            ended += every;
        }
        out
    }

    /// One line, for a sweep.
    fn summary(&self) -> String {
        let gaps = self.sorted_gaps();
        let p99 = gaps.get((gaps.len() * 99 / 100).min(gaps.len().saturating_sub(1)));
        let mut recoveries = self.recoveries();
        recoveries.sort();
        let after = if recoveries.is_empty() {
            String::new()
        } else {
            format!(
                ", next pong after a spell p50 {} s max {} s",
                secs(recoveries[recoveries.len() / 2]),
                secs(recoveries[recoveries.len() - 1])
            )
        };
        format!(
            "{}, seed {}: sessions ended {}, max gap {} s, p99 {} s, highest n_rtos {}, \
             most held {} KiB, {} of {} pings answered and counted, path down {} times{}",
            self.path,
            self.seed,
            self.silences().len(),
            gaps.last().map_or("-".into(), |g| secs(*g)),
            p99.map_or("-".into(), |g| secs(*g)),
            self.t3.iter().map(|(_, n)| *n).max().unwrap_or(0),
            kib(self.most_held(Duration::ZERO, self.length)),
            self.counted.len(),
            self.pongs.len(),
            self.link_drops,
            after,
        )
    }

    fn report(&self) -> String {
        let gaps = self.sorted_gaps();
        let at = |q: usize| gaps.get((gaps.len() * q / 100).min(gaps.len().saturating_sub(1)));
        let under = |limit: Duration| gaps.iter().filter(|g| **g < limit).count();
        let ms = Duration::from_millis;
        let mut out = format!(
            "{}, {} s simulated, seed {}\n",
            self.path,
            self.length.as_secs(),
            self.seed,
        );
        out += &format!(
            "  datagrams {} sent, {} lost; browser ice down {} times (str0m's own: {})\n",
            self.datagrams_sent, self.datagrams_lost, self.link_drops, self.str0m_ice_drops
        );
        let all = self.fates(Duration::ZERO, Duration::MAX);
        out += &format!(
            "  pings {}, {} lost on the way; pongs {} written, {} counted\n",
            self.pongs.len(),
            self.pongs
                .iter()
                .filter(|(_, f)| *f == Fate::PingLost)
                .count(),
            all.written,
            self.counted.len(),
        );
        out += &format!(
            "  pongs never delivered {}, delivered too late to count {}, the slowest {} s\n",
            all.lost,
            all.late,
            secs(all.slowest)
        );
        out += &format!(
            "  gaps the watchdog timed: p50 {} s, p90 {} s, p99 {} s, max {} s\n",
            at(50).map_or("-".into(), |g| secs(*g)),
            at(90).map_or("-".into(), |g| secs(*g)),
            at(99).map_or("-".into(), |g| secs(*g)),
            gaps.last().map_or("-".into(), |g| secs(*g)),
        );
        out += &format!(
            "  sessions the watchdog would have ended: {}\n",
            self.silences().len()
        );
        out += &format!(
            "  gaps by length: <1.5 s {}, 1.5-2.5 s {}, 2.5-4 s {}, 4-8 s {}, 8 s and over {}\n",
            under(ms(1_500)),
            under(ms(2_500)) - under(ms(1_500)),
            under(ms(4_000)) - under(ms(2_500)),
            under(SILENCE) - under(ms(4_000)),
            gaps.len() - under(SILENCE),
        );
        out += &format!(
            "  frame records {} written, {} delivered, longest gap {} s; writes refused {}\n",
            self.records_written,
            self.records_delivered,
            secs(self.longest_record_gap),
            self.refused_writes
        );
        out += &format!(
            "  the most the streamer's SCTP held for the two channels at once: {} KiB\n",
            kib(self.most_held(Duration::ZERO, self.length))
        );
        let backoffs = self.t3.iter().filter(|(_, n)| *n > 1).count();
        out += &format!(
            "  t3-rtx expiries {}, of them backed off (n_rtos > 1) {}, highest n_rtos {}\n",
            self.t3.len(),
            backoffs,
            self.t3.iter().map(|(_, n)| *n).max().unwrap_or(0)
        );
        let recoveries: Vec<String> = self.recoveries().iter().map(|r| secs(*r)).collect();
        if !recoveries.is_empty() {
            out += &format!(
                "  the next pong after each bad spell, in seconds: {}\n",
                recoveries.join(", ")
            );
        }
        for (from, gap) in self.gaps.iter().filter(|(_, gap)| *gap >= SILENCE / 2) {
            let until = *from + *gap;
            let inside: Vec<String> = self
                .t3
                .iter()
                .filter(|(at, _)| *at >= *from && *at <= until)
                .map(|(at, n)| format!("+{} s n={}", secs(*at - *from), n))
                .collect();
            let fates = self.fates(*from, until);
            out += &format!(
                "  silence of {} s from {} s{}; pongs written in it {}, never delivered {}, \
                 too late {}, the slowest {} s; most held {} KiB; t3 expiries in it: {}\n",
                secs(*gap),
                secs(*from),
                if self.fires(*from, *gap) {
                    ", the session ended"
                } else {
                    ""
                },
                fates.written,
                fates.lost,
                fates.late,
                secs(fates.slowest),
                kib(self.most_held(*from, until)),
                if inside.is_empty() {
                    "none".to_string()
                } else {
                    inside.join(", ")
                }
            );
        }
        out
    }
}

/// One path at three seeds, side by side.
fn three_seeds(path: Path, length: Duration) -> Vec<Outcome> {
    std::thread::scope(|scope| {
        let runs: Vec<_> = (1..=3)
            .map(|seed| scope.spawn(move || run(path, seed, length)))
            .collect();
        runs.into_iter().map(|r| r.join().expect("a run")).collect()
    })
}

/// No pong silence on any of three seeds that the viewer would end a session
/// for.
fn assert_never_silenced(path: Path, length: Duration) {
    let outcomes = three_seeds(path, length);
    for outcome in &outcomes {
        println!("{}", outcome.report());
    }
    let ended: usize = outcomes.iter().map(|o| o.silences().len()).sum();
    assert_eq!(
        ended, 0,
        "the viewer would have ended sessions for silence; the reports are above"
    );
}

/// 10 % each way, twice TEC-A4D's average that day: fast retransmit and
/// FORWARD-TSN keep the association moving, and no pong waits long.
#[test]
fn ten_percent_loss_each_way_never_silences_the_pongs() {
    assert_never_silenced(Path::a4d(Loss::Steady(100)), Duration::from_secs(300));
}

/// 20 % each way, the most the streamer's own warnings reported on TEC-A4D
/// that day.
#[test]
#[ignore = "red on sctp-proto 0.10.4, the module doc says why; cargo test --test sctp_lossy_path -- --ignored never_silences"]
fn twenty_percent_loss_each_way_never_silences_the_pongs() {
    assert_never_silenced(Path::a4d(Loss::Steady(200)), Duration::from_secs(600));
}

/// Three in four datagrams toward the viewer lost for four seconds once a
/// minute, on 2 % each way: the viewer's RTCP on TEC-A4D reported bursts of
/// loss to 59 % on a path that averaged about 5 %.
#[test]
#[ignore = "red on sctp-proto 0.10.4, the module doc says why; cargo test --test sctp_lossy_path -- --ignored never_silences"]
fn a_burst_of_loss_toward_the_viewer_never_silences_the_pongs() {
    assert_never_silenced(
        Path::a4d(Loss::Bursts {
            per_mille: 20,
            burst_per_mille: 750,
            every: Duration::from_secs(60),
            length: Duration::from_secs(4),
        }),
        Duration::from_secs(600),
    );
}

/// The path cut both ways for three seconds once a minute, on 2 % each way:
/// short enough that the browser's ICE stays up, so the watchdog keeps
/// counting while the streamer's T3-rtx timer backs off.
#[test]
#[ignore = "red on sctp-proto 0.10.4, the module doc says why; cargo test --test sctp_lossy_path -- --ignored never_silences"]
fn a_three_second_cut_never_silences_the_pongs() {
    assert_never_silenced(
        Path::a4d(Loss::Outages {
            per_mille: 20,
            every: Duration::from_secs(60),
            length: Duration::from_secs(3),
        }),
        Duration::from_secs(600),
    );
}

/// PROTOCOL §5: a clipboard image rides `swoop-control`, reliable and ordered,
/// in 16 KiB chunks beside the frame records. On a clean path with a 300 ms
/// round trip it gets through, and the streamer's T3-rtx timer never fires.
/// sctp-proto 0.10.7 to 0.10.9 fail both when the lifetime is shorter than the
/// round trip, as the 250 ms it was: they abandon every frame record still in
/// flight, delivered or not, so each SACK draws a FORWARD-TSN the viewer
/// already has and each of those a SACK. With no loss to end them the
/// exchanges multiply and the image never gets through.
#[test]
fn a_clipboard_image_gets_through_beside_the_records_over_300_ms() {
    let image = 4 * 1024 * 1024;
    let (took, t3) = clipboard_image(Path::a4d(Loss::Steady(0)), image);
    println!(
        "4 MiB on swoop-control, clean 300 ms path: {}; t3 expiries {t3}",
        took.map_or("not through in 30 s".into(), |t| format!("{} s", secs(t)))
    );
    assert_eq!(t3, 0, "the T3-rtx timer fired on a clean path");
    assert!(took.is_some(), "the image did not get through in 30 s");
}

/// How long `bytes` written to `swoop-control` in 16 KiB chunks, as fast as
/// it takes them, took to arrive while the frame records ran beside them, and
/// how many times the streamer's T3-rtx timer fired. Gives up 30 s after the
/// first chunk.
fn clipboard_image(path: Path, bytes: usize) -> (Option<Duration>, usize) {
    catch_t3_expiries();
    let host_addr: SocketAddr = HOST.parse().expect("an address");
    let viewer_addr: SocketAddr = VIEWER.parse().expect("an address");
    let mut now = Instant::now();
    let mut link = Link::new(path, 1, host_addr);
    let mut host = End::new(host_addr, now);
    let mut viewer = End::new(viewer_addr, now);
    let mut api = viewer.rtc.sdp_api();
    api.add_channel_with_config(shaped(FEEDBACK));
    api.add_channel_with_config(shaped(META));
    api.add_channel_with_config(ChannelConfig {
        label: CONTROL.to_string(),
        ordered: true,
        reliability: Reliability::Reliable,
        negotiated: None,
        protocol: "owlette.swoop.v1".to_string(),
    });
    let (offer, pending) = api.apply().expect("the offer has changes");
    let answer = host
        .rtc
        .sdp_api()
        .accept_offer(offer)
        .expect("the host answers");
    viewer
        .rtc
        .sdp_api()
        .accept_answer(pending, answer)
        .expect("the viewer applies the answer");
    host.drain(now, &mut link);
    viewer.drain(now, &mut link);
    let connect_by = now + CONNECT_WITHIN;
    let open = |end: &End| {
        [FEEDBACK, META, CONTROL]
            .iter()
            .all(|label| end.channel(label).is_some())
    };
    while !(open(&host) && open(&viewer) && viewer.ice_up) {
        now = step(now, connect_by, &mut host, &mut viewer, &mut link);
        assert!(now < connect_by, "never connected");
    }
    let host_meta = host.channel(META).expect("open");
    let host_control = host.channel(CONTROL).expect("open");
    let viewer_control = viewer.channel(CONTROL).expect("open");

    let start = now;
    link.lossy_since = Some(start);
    T3_EXPIRIES.with(|expiries| expiries.borrow_mut().clear());
    let t3 = || T3_EXPIRIES.with(|expiries| expiries.borrow().len());
    // the records run alone for a while first, as they do in a session
    let image_from = start + Duration::from_secs(10);
    let give_up = image_from + Duration::from_secs(30);
    let mut next_record = start;
    let chunk = [0u8; 16 * 1024];
    let (mut written, mut arrived) = (0, 0);
    while now < give_up {
        now = step(
            now,
            next_record.min(give_up),
            &mut host,
            &mut viewer,
            &mut link,
        );
        if now >= next_record {
            host.feed(Input::Timeout(now), now, &mut link);
            host.rtc
                .channel(host_meta)
                .expect("meta is open")
                .write(true, &[0u8; RECORD_BYTES])
                .expect("write a record");
            host.drain(now, &mut link);
            next_record += FRAME_INTERVAL;
            while now >= image_from && written < bytes {
                let took = host
                    .rtc
                    .channel(host_control)
                    .expect("control is open")
                    .write(true, &chunk)
                    .expect("write a chunk");
                host.drain(now, &mut link);
                if !took {
                    break;
                }
                written += chunk.len();
            }
        }
        for (at, id, data) in viewer.inbox.drain(..) {
            if id == viewer_control {
                arrived += data.len();
                if arrived >= bytes {
                    return (Some(at - image_from), t3());
                }
            }
        }
    }
    (None, t3())
}

/// Each path at three seeds; prints a line a run, and up to three silences a
/// seed that ended a session, with what the pongs and the T3-rtx timer did in
/// them.
fn sweep(paths: impl IntoIterator<Item = Path>, length: Duration) {
    for path in paths {
        let outcomes = three_seeds(path, length);
        for outcome in &outcomes {
            println!("{}", outcome.summary());
        }
        for outcome in &outcomes {
            let report = outcome.report();
            let ended: Vec<&str> = report
                .lines()
                .filter(|l| l.contains("the session ended"))
                .collect();
            for line in ended.iter().take(3) {
                println!("    seed {}: {}", outcome.seed, line.trim());
            }
            if ended.len() > 3 {
                println!("    seed {}: and {} more", outcome.seed, ended.len() - 3);
            }
        }
    }
}

/// Steady loss from 5 % to 50 % each way.
#[test]
#[ignore = "a sweep that prints; cargo test --test sctp_lossy_path -- --ignored --nocapture sweep"]
fn sweep_steady_loss() {
    sweep(
        [50, 100, 200, 300, 400, 500].map(|p| Path::a4d(Loss::Steady(p))),
        Duration::from_secs(600),
    );
}

/// The path cut outright for half a second to eight seconds once a minute, on
/// 2 % loss each way.
#[test]
#[ignore = "a sweep that prints; cargo test --test sctp_lossy_path -- --ignored --nocapture sweep"]
fn sweep_outages() {
    sweep(
        [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80].map(|tenths| {
            Path::a4d(Loss::Outages {
                per_mille: 20,
                every: Duration::from_secs(60),
                length: Duration::from_millis(tenths * 100),
            })
        }),
        Duration::from_secs(600),
    );
}

/// Toward the viewer only, half to nine in ten datagrams lost for two to eight
/// seconds once a minute, on 2 % each way.
#[test]
#[ignore = "a sweep that prints; cargo test --test sctp_lossy_path -- --ignored --nocapture sweep"]
fn sweep_bursts() {
    let mut paths = Vec::new();
    for burst_per_mille in [500, 750, 900] {
        for seconds in [2, 4, 6, 8] {
            paths.push(Path::a4d(Loss::Bursts {
                per_mille: 20,
                burst_per_mille,
                every: Duration::from_secs(60),
                length: Duration::from_secs(seconds),
            }));
        }
    }
    sweep(paths, Duration::from_secs(600));
}

/// Steady loss with the viewer's pings crossing the path too, the whole round
/// trip the watchdog times, half an hour a seed: on a page in view, and on a
/// hidden one.
#[test]
#[ignore = "a sweep that prints; cargo test --test sctp_lossy_path -- --ignored --nocapture sweep"]
fn sweep_round_trips() {
    let mut paths = Vec::new();
    for ping_every in [1, 2] {
        for p in [100, 200, 300] {
            paths.push(Path {
                lossy_pings: true,
                ping_every: Duration::from_secs(ping_every),
                ..Path::a4d(Loss::Steady(p))
            });
        }
    }
    sweep(paths, Duration::from_secs(1800));
}
