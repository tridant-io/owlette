//! The picture on a path that is too small, too full, or loses packets.
//!
//! On 2026-12-30 a phone watching a Mac on the same wifi froze every few
//! seconds, and nothing before a release ran video over anything but a clean
//! loopback. Here the real estimator, [`PathEstimate`] and `Governor` send a
//! modelled 60 fps encoder's frames, on simulated time, through a bottleneck
//! with a finite queue, to a viewer that waits for frames as Chrome does: in
//! order, repaired by NACK, a keyframe asked for when nothing decodes.
//!
//! The table of every network, with the delay rule 4.2.22 shipped beside it:
//!
//! ```text
//! cd agent/swoop
//! cargo test --release --test media_bad_path -- --ignored --nocapture
//! ```

use std::collections::{BTreeMap, VecDeque};
use std::net::SocketAddr;
use std::ops::Range;
use std::sync::Arc;
use std::time::{Duration, Instant};

use owlette_swoop::signal::messages::channel::Feedback;
use owlette_swoop::transport::estimate::{PathEstimate, START_BPS};
use owlette_swoop::transport::governor::{Governor, GovernorConfig};
use owlette_swoop::transport::pacer::{Admission, SendPacer};
use str0m::bwe::{Bitrate, BweKind};
use str0m::change::{SdpAnswer, SdpOffer};
use str0m::crypto::{
    AeadAes256GcmCipher, CryptoError, SrtpProvider, SupportedAeadAes128Gcm, SupportedAeadAes256Gcm,
    SupportedAes128CmSha1_80,
};
use str0m::format::Codec;
use str0m::media::{Direction, Frequency, KeyframeRequestKind, MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive, Transmit};
use str0m::rtp::rtcp::Rtcp;
use str0m::rtp::{Extension, ExtensionMap, RawPacket};
use str0m::{Candidate, Event, Input, Output, Rtc, RtcConfig};

const HOST: &str = "10.0.0.1:5000";
const VIEWER: &str = "10.0.0.2:6000";
const FRAME: Duration = Duration::from_nanos(16_666_667);
/// One turn of the session loop.
const TURN: Duration = Duration::from_millis(1);
/// Governor evaluations and the viewer's `fb`, both twice a second.
const REPORT: Duration = Duration::from_millis(500);
/// How often the session takes the path's rate to the governor.
const PATH: Duration = Duration::from_millis(100);
/// Frames already encoded at the old rate when it changes.
const ENCODER_LAG: usize = 3;
const IDR_COOLDOWN: Duration = Duration::from_millis(250);
/// A gap in the picture a person sees as a freeze.
const FREEZE: Duration = Duration::from_millis(200);
/// How long the page waits for a frame it can decode before it asks for a
/// keyframe. Chrome's own patience is three seconds.
const PAGE_WAITS: Duration = Duration::from_millis(500);
const CHROME_WAITS: Duration = Duration::from_secs(3);
/// The preset a retina Mac gets.
const CEILING: u32 = 80_000_000;

/// The bottleneck toward the viewer.
#[derive(Clone, Copy)]
struct Net {
    name: &'static str,
    mbps: f64,
    /// Another rate for the middle third of the run.
    middle_mbps: Option<f64>,
    room: usize,
    one_way_ms: u64,
    /// In a thousand, each packet, whatever the rate.
    loss: u64,
    /// How long it carries nothing twice a second, as wifi does while another
    /// station or a phone's power saving has the air.
    stalls_ms: u64,
    /// Somebody at a desktop: eight seconds of a caret, then two of motion.
    still: bool,
}

const fn net(name: &'static str, mbps: f64, room: usize, one_way_ms: u64, loss: u64) -> Net {
    Net {
        name,
        mbps,
        middle_mbps: None,
        room,
        one_way_ms,
        loss,
        stalls_ms: 0,
        still: false,
    }
}

const NETS: [Net; 16] = [
    net("wired lan, 1 gbps", 1000.0, 1000, 1, 0),
    net("wifi 100, short queue", 100.0, 64, 3, 0),
    net("wifi 40, short queue", 40.0, 64, 3, 0),
    net("wifi 40, long queue", 40.0, 256, 3, 0),
    net("wifi 15, short queue", 15.0, 64, 5, 0),
    net("hotel 5", 5.0, 128, 20, 0),
    net("phone network 20, deep queue", 20.0, 1000, 30, 0),
    net("overseas 50, 1 % loss", 50.0, 256, 150, 10),
    net("100, 3 % loss", 100.0, 256, 15, 30),
    net("100, 12 % loss", 100.0, 256, 5, 120),
    net("100, 25 % loss", 100.0, 256, 5, 250),
    Net {
        middle_mbps: Some(5.0),
        ..net("50, then 5, then 50", 50.0, 256, 10, 0)
    },
    Net {
        stalls_ms: 60,
        ..net("wifi 100, pauses of 60 ms", 100.0, 1000, 3, 0)
    },
    Net {
        stalls_ms: 150,
        ..net("wifi 40, pauses of 150 ms", 40.0, 1000, 3, 0)
    },
    Net {
        still: true,
        ..net("wifi 100, a desktop", 100.0, 256, 3, 0)
    },
    Net {
        still: true,
        ..net("overseas 50, a desktop", 50.0, 256, 150, 0)
    },
];

/// splitmix64: a seeded coin that is the same on every machine.
struct Coin(u64);

impl Coin {
    fn lands_below(&mut self, per_mille: u64) -> bool {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        (z ^ (z >> 31)) % 1000 < per_mille
    }
}

struct Datagram {
    arrives: Instant,
    source: SocketAddr,
    destination: SocketAddr,
    contents: Vec<u8>,
}

struct Link {
    net: Net,
    coin: Coin,
    host: SocketAddr,
    /// Unset until the picture starts, so every run connects.
    since: Option<Instant>,
    length: Duration,
    /// When each packet in the bottleneck's queue has left it.
    leaving: VecDeque<Instant>,
    toward_host: VecDeque<Datagram>,
    toward_viewer: VecDeque<Datagram>,
    sent: u64,
    dropped: u64,
}

impl Link {
    fn mbps(&self, now: Instant) -> f64 {
        let third = self.length / 3;
        match (self.net.middle_mbps, self.since) {
            (Some(middle), Some(since)) if (since + third..since + third * 2).contains(&now) => {
                middle
            }
            _ => self.net.mbps,
        }
    }

    fn send(&mut self, now: Instant, t: &Transmit) {
        self.deliver(now, t.source, t.destination, t.contents.to_vec());
    }

    fn deliver(
        &mut self,
        now: Instant,
        source: SocketAddr,
        destination: SocketAddr,
        contents: Vec<u8>,
    ) {
        let arrives = now + Duration::from_millis(self.net.one_way_ms);
        let mut datagram = Datagram {
            arrives,
            source,
            destination,
            contents,
        };
        if destination == self.host {
            if self.since.is_none() || !self.coin.lands_below(self.net.loss) {
                self.toward_host.push_back(datagram);
            }
            return;
        }
        if self.since.is_some() {
            self.sent += 1;
            while self.leaving.front().is_some_and(|left| *left <= now) {
                self.leaving.pop_front();
            }
            if self.leaving.len() >= self.net.room || self.coin.lands_below(self.net.loss) {
                self.dropped += 1;
                return;
            }
            let takes = (datagram.contents.len() + 28) as f64 * 8.0 / (self.mbps(now) * 1e6);
            let starts = self.leaving.back().map_or(now, |last| (*last).max(now));
            let left = self.after_the_pause(starts) + Duration::from_secs_f64(takes);
            self.leaving.push_back(left);
            datagram.arrives = left + Duration::from_millis(self.net.one_way_ms);
        }
        self.toward_viewer.push_back(datagram);
    }

    fn after_the_pause(&self, at: Instant) -> Instant {
        let into = at.duration_since(self.since.unwrap_or(at)).as_micros() as u64 % 500_000;
        at + Duration::from_micros((self.net.stalls_ms * 1000).saturating_sub(into))
    }

    fn next_arrival(&self) -> Option<Instant> {
        [self.toward_host.front(), self.toward_viewer.front()]
            .into_iter()
            .flatten()
            .map(|d| d.arrives)
            .min()
    }
}

/// Resend requests the way chrome makes them (libwebrtc's `NackRequester`):
/// each gap at once, again every round trip, ten times, for up to a thousand
/// packets. str0m's own receiver forgets a packet a hundred later, 11 ms at
/// 80 mbps, and would fail every lossy path here on its own.
#[derive(Default)]
struct Resends {
    newest: Option<u64>,
    missing: BTreeMap<u64, (Instant, u8)>,
    /// The list outgrew chrome's: it forgets it and asks for a keyframe.
    overflowed: bool,
}

impl Resends {
    const MOST: usize = 1000;
    const TRIES: u8 = 10;

    /// The full sequence number of one that arrived, and the gap before it.
    fn arrived(&mut self, now: Instant, seq: u16) -> (u64, Vec<u64>) {
        let near = self.newest.unwrap_or(u64::from(seq) + (1 << 16));
        let ahead = i64::from(seq.wrapping_sub(near as u16) as i16);
        let seq = near.wrapping_add_signed(ahead);
        self.missing.remove(&seq);
        let gap: Vec<u64> = self
            .newest
            .map_or(Vec::new(), |newest| (newest + 1..seq).collect());
        self.newest = Some(near.max(seq));
        self.missing
            .extend(gap.iter().map(|lost| (*lost, (now, 1))));
        if self.missing.len() > Self::MOST {
            self.missing.clear();
            self.overflowed = true;
            return (seq, Vec::new());
        }
        (seq, gap)
    }

    /// What was asked for a round trip ago and is still not here.
    fn due(&mut self, now: Instant, round_trip: Duration) -> Vec<u64> {
        self.missing.retain(|_, (_, tries)| *tries < Self::TRIES);
        let late = self
            .missing
            .iter_mut()
            .filter(|(_, (at, _))| now.duration_since(*at) >= round_trip);
        late.map(|(seq, (at, tries))| {
            (*at, *tries) = (now, *tries + 1);
            *seq
        })
        .collect()
    }
}

/// An rtcp NACK for `lost`, unencrypted as srtcp allows, under a tag only
/// [`RigSrtp`] takes. Runs share an entry, as in chrome's.
fn nack(ssrc: u32, lost: &[u64]) -> Vec<u8> {
    let mut words = vec![0u32, 1, ssrc];
    let mut lost = lost.iter().copied().peekable();
    while let Some(first) = lost.next() {
        let mut after = 0u32;
        while let Some(next) = lost.next_if(|next| next - first <= 16) {
            after |= 1 << (next - first - 1);
        }
        words.push(u32::from(first as u16) << 16 | after);
    }
    words[0] = 0x81CD_0000 | (words.len() as u32 - 1);
    let mut packet: Vec<u8> = words.iter().flat_map(|w| w.to_be_bytes()).collect();
    packet.extend(RIG_TAG);
    packet.extend([0; 4]);
    packet
}

const RIG_TAG: [u8; 16] = *b"the bad path rig";

/// The host's srtp, which also takes what [`nack`] writes: str0m has no way to
/// send a resend request of one's own. aes-256-gcm is what two str0m ends pick.
#[derive(Debug)]
struct RigSrtp;

fn real_srtp() -> &'static dyn SrtpProvider {
    str0m::crypto::from_feature_flags().srtp_provider
}

impl SrtpProvider for RigSrtp {
    fn aes_128_cm_sha1_80(&self) -> &'static dyn SupportedAes128CmSha1_80 {
        real_srtp().aes_128_cm_sha1_80()
    }
    fn aead_aes_128_gcm(&self) -> &'static dyn SupportedAeadAes128Gcm {
        real_srtp().aead_aes_128_gcm()
    }
    fn aead_aes_256_gcm(&self) -> &'static dyn SupportedAeadAes256Gcm {
        &RigSrtp
    }
    fn srtp_aes_128_ecb_round(&self, key: &[u8], input: &[u8], output: &mut [u8]) {
        real_srtp().srtp_aes_128_ecb_round(key, input, output);
    }
    fn srtp_aes_256_ecb_round(&self, key: &[u8], input: &[u8], output: &mut [u8]) {
        real_srtp().srtp_aes_256_ecb_round(key, input, output);
    }
}

impl SupportedAeadAes256Gcm for RigSrtp {
    fn create_cipher(&self, key: [u8; 32], encrypt: bool) -> Box<dyn AeadAes256GcmCipher> {
        let real = real_srtp().aead_aes_256_gcm().create_cipher(key, encrypt);
        Box::new(RigCipher(real))
    }
}

#[derive(Debug)]
struct RigCipher(Box<dyn AeadAes256GcmCipher>);

impl AeadAes256GcmCipher for RigCipher {
    fn encrypt(
        &mut self,
        iv: &[u8; 12],
        aad: &[u8],
        input: &[u8],
        output: &mut [u8],
    ) -> Result<(), CryptoError> {
        self.0.encrypt(iv, aad, input, output)
    }

    fn decrypt(
        &mut self,
        iv: &[u8; 12],
        aads: &[&[u8]],
        input: &[u8],
        output: &mut [u8],
    ) -> Result<usize, CryptoError> {
        if input == RIG_TAG {
            return Ok(0);
        }
        self.0.decrypt(iv, aads, input, output)
    }
}

/// What a viewer knows of one frame, by its rtp time.
#[derive(Default)]
struct Pieces {
    first: Option<u64>,
    last: Option<u64>,
    have: u64,
    key: bool,
    bytes: usize,
}

/// Chrome's half: frames in order, whole, or a new start from a keyframe.
#[derive(Default)]
struct Viewer {
    pieces: BTreeMap<u64, Pieces>,
    /// The sequence number the next decodable frame has to start at.
    next: Option<u64>,
    /// When each frame could be decoded, and its rtp time.
    shown: Vec<(Instant, u64, usize)>,
    seen: std::collections::HashSet<u64>,
    asked: Option<Instant>,
    asks: u32,
}

impl Viewer {
    fn packet(&mut self, now: Instant, seq: u64, time: u64, marker: bool, payload: &[u8]) {
        if !self.seen.insert(seq) || self.next.is_some_and(|next| seq < next) {
            return;
        }
        let kind = payload.first().map_or(0, |b| b & 0x1f);
        let (start, nal) = match kind {
            28 => (payload[1] & 0x80 != 0, payload[1] & 0x1f),
            other => (true, other),
        };
        let frame = self.pieces.entry(time).or_default();
        frame.have += 1;
        frame.bytes += payload.len();
        frame.key |= nal == 5;
        if start {
            frame.first = Some(frame.first.map_or(seq, |first| first.min(seq)));
        }
        if marker {
            frame.last = Some(seq);
        }
        self.show(now);
    }

    fn show(&mut self, now: Instant) {
        loop {
            let ready = self.pieces.iter().find_map(|(time, f)| {
                let (first, last) = (f.first?, f.last?);
                let whole = last >= first && f.have == last - first + 1;
                (whole && (f.key || self.next == Some(first))).then_some((*time, last, f.bytes))
            });
            let Some((time, last, bytes)) = ready else {
                return;
            };
            self.next = Some(last + 1);
            self.pieces = self.pieces.split_off(&(time + 1));
            self.shown.push((now, time, bytes));
        }
    }

    fn wants_keyframe(&mut self, now: Instant, began: Instant, waits: Duration) -> bool {
        let since = self.shown.last().map_or(began, |(at, ..)| *at);
        let due = now.duration_since(since) >= waits
            && self
                .asked
                .is_none_or(|at| now.duration_since(at) >= waits.max(Duration::from_secs(1)));
        if due {
            self.asked = Some(now);
            self.asks += 1;
        }
        due
    }
}

struct End {
    rtc: Rtc,
    wake: Instant,
    said: Vec<Output>,
}

impl End {
    /// One input, then all str0m has to say after it: it keeps only the last
    /// packet of two inputs in a row.
    fn feed(&mut self, input: Input) {
        self.rtc.handle_input(input).unwrap();
        self.drain();
    }

    fn drain(&mut self) {
        loop {
            match self.rtc.poll_output().unwrap() {
                Output::Timeout(at) => {
                    self.wake = at;
                    return;
                }
                other => self.said.push(other),
            }
        }
    }

    /// Every timer due before the next turn: str0m's pacer lets one packet go
    /// for each, and asks for the next a microsecond later.
    fn turn(&mut self, now: Instant) {
        self.feed(Input::Timeout(now));
        while self.wake < now + TURN {
            self.feed(Input::Timeout(self.wake.max(now)));
        }
    }
}

fn config(viewer: bool, estimated: bool) -> RtcConfig {
    let mut exts = ExtensionMap::standard();
    exts.set(3, Extension::TransportSequenceNumber);
    let config = RtcConfig::new()
        .clear_codecs()
        .enable_h264(true)
        .set_stats_interval(Some(Duration::from_millis(200)))
        .set_extension_map(exts)
        .enable_raw_packets(true);
    let config = if viewer {
        config
    } else {
        let mut crypto = str0m::crypto::from_feature_flags();
        crypto.srtp_provider = &RigSrtp;
        config.set_crypto_provider(Arc::new(crypto))
    };
    if estimated && !viewer {
        config
            .enable_bwe(Some(Bitrate::bps(u64::from(START_BPS))))
            .set_bwe_smoothing(false)
    } else {
        config
    }
}

/// The start is judged apart from the rest.
const SETTLED: Duration = Duration::from_secs(10);

/// How the run went.
#[derive(Debug, Clone, Copy)]
struct Outcome {
    start_frozen_s: f64,
    frozen_pct: f64,
    freezes_per_min: f64,
    delay_p50_ms: f64,
    delay_p95_ms: f64,
    shown_mbps: f64,
    target_mbps: f64,
    lost_pct: f64,
    /// Packets the host sent again because the viewer asked.
    resent: u64,
    asks: u32,
}

/// `estimated`: the path's estimate, as every current browser gets; without it,
/// the delay rule and its admission gate.
fn run(net: Net, estimated: bool, seconds: u64, seed: u64) -> Outcome {
    let mut now = Instant::now();
    let (host_addr, viewer_addr): (SocketAddr, SocketAddr) =
        (HOST.parse().unwrap(), VIEWER.parse().unwrap());
    let mut host = End {
        rtc: config(false, estimated).build(now),
        wake: now,
        said: Vec::new(),
    };
    let mut viewer = End {
        rtc: config(true, estimated).build(now),
        wake: now,
        said: Vec::new(),
    };
    host.rtc
        .add_local_candidate(Candidate::host(host_addr, "udp").unwrap());
    viewer
        .rtc
        .add_local_candidate(Candidate::host(viewer_addr, "udp").unwrap());
    let mut api = viewer.rtc.sdp_api();
    let mid: Mid = api.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
    let (offer, pending) = api.apply().unwrap();
    let offer = SdpOffer::from_sdp_string(&offer.to_sdp_string()).unwrap();
    let answer = host.rtc.sdp_api().accept_offer(offer).unwrap();
    let answer = SdpAnswer::from_sdp_string(&answer.to_sdp_string()).unwrap();
    viewer.rtc.sdp_api().accept_answer(pending, answer).unwrap();

    let length = Duration::from_secs(seconds);
    let mut link = Link {
        net,
        coin: Coin(seed),
        host: host_addr,
        since: None,
        length,
        leaving: VecDeque::new(),
        toward_host: VecDeque::new(),
        toward_viewer: VecDeque::new(),
        sent: 0,
        dropped: 0,
    };

    let start_bps = if estimated { START_BPS } else { CEILING };
    let mut governor = Governor::new(GovernorConfig::new(CEILING));
    let mut path = PathEstimate::new(now, START_BPS);
    let mut pacer = SendPacer::new(now, u64::from(start_bps), 60);
    let mut screen = Viewer::default();
    let mut resends = Resends::default();
    let waits = if estimated { PAGE_WAITS } else { CHROME_WAITS };
    let (mut picture_pt, mut picture_ssrc, mut next_ask) = (None::<Pt>, 0u32, now);
    let mut target = start_bps;
    let mut rates: VecDeque<u32> = VecDeque::from(vec![start_bps; ENCODER_LAG]);
    let (mut frame_id, mut captured) = (0u32, Vec::<Instant>::new());
    let (mut want_key, mut withheld, mut last_key) = (true, false, None::<Instant>);
    let (mut next_frame, mut next_report, mut next_path) = (now, now, now);
    // when the screen had nothing new to show
    let mut unchanged = Vec::<Instant>::new();
    let mut began: Option<Instant> = None;
    let mut heard: VecDeque<(Instant, Feedback)> = VecDeque::new();
    let mut resent = 0u64;
    let (mut target_sum, mut target_n) = (0.0, 0u32);
    let opened = now;

    loop {
        if began.is_some_and(|start| now >= start + length) {
            break;
        }
        assert!(
            now < opened + Duration::from_secs(20) || began.is_some(),
            "never connected"
        );

        // what has arrived
        while link.toward_host.front().is_some_and(|d| d.arrives <= now) {
            let d = link.toward_host.pop_front().unwrap();
            receive(&mut host, now, &d);
        }
        while link.toward_viewer.front().is_some_and(|d| d.arrives <= now) {
            let d = link.toward_viewer.pop_front().unwrap();
            receive(&mut viewer, now, &d);
        }

        path.tick(now);
        if let Some(start) = began {
            if estimated && now >= next_path {
                next_path += PATH;
                governor.on_path_rate(path.carries_bps());
                target = governor.target_bps();
            }
            // the encoder's next frame
            let into = now.duration_since(start).as_millis();
            let caret = net.still && into % 10_000 < 8_000;
            if now >= next_frame && caret && into % 500 >= 17 {
                next_frame += FRAME;
                captured.push(now);
                unchanged.push(now);
                frame_id += 1;
            } else if now >= next_frame {
                next_frame += FRAME;
                rates.push_back(target);
                let rate = rates.pop_front().unwrap();
                let budget = f64::from(rate) / 8.0 / 60.0;
                let key =
                    want_key && last_key.is_none_or(|at| now.duration_since(at) >= IDR_COOLDOWN);
                // 280 KB at 80 mbps and 130 KB at 25, as TEC-MBA's log has them
                let bytes = match (key, caret) {
                    (true, _) => 60_000.0 + 1.4 * budget,
                    (false, true) => 4_000.0,
                    (false, false) => budget,
                } as usize;
                let waiting = host
                    .rtc
                    .direct_api()
                    .stream_tx_by_mid(mid, None)
                    .and_then(|stream| stream.queue_info().map(|info| info.byte_size()))
                    .unwrap_or(0);
                captured.push(now);
                // a full path's frame is not encoded at all; the delay rule's
                // gate refuses one that is, and that is a hole
                let encoded = !estimated || path.has_room(u64::from(target), waiting);
                let admitted = encoded
                    && (estimated
                        || (key || !withheld) && pacer.admit(now, bytes, key) == Admission::Send);
                if admitted {
                    if key {
                        (want_key, withheld, last_key) = (false, false, Some(now));
                    }
                    let mut data = vec![0xAA; bytes.max(64)];
                    data[..5].copy_from_slice(&[0, 0, 0, 1, if key { 0x65 } else { 0x41 }]);
                    let time = MediaTime::new(u64::from(frame_id) * 1500, Frequency::NINETY_KHZ);
                    governor.on_frame_sent(frame_id, now.duration_since(opened).as_micros() as u64);
                    host.rtc
                        .writer(mid)
                        .unwrap()
                        .write(picture_pt.unwrap(), now, time, data)
                        .unwrap();
                } else if encoded {
                    governor.on_frame_withheld();
                    (withheld, want_key) = (true, true);
                }
                frame_id += 1;
            }
            // the viewer's reports, and the governor's look at them
            if now >= next_report {
                next_report += REPORT;
                let arrives = now + Duration::from_millis(net.one_way_ms);
                if let Some((at, time, _)) = screen.shown.last() {
                    if now.duration_since(*at) < REPORT {
                        let us = at.duration_since(opened).as_micros() as i64;
                        let fb = Feedback::Fb {
                            frame_id: (*time / 1500) as u32,
                            t_arrival_us: us,
                            t_decode_us: us,
                            t_present_us: us,
                            clock_offset_us: 0,
                        };
                        heard.push_back((arrives, fb));
                    }
                }
                while heard.front().is_some_and(|(at, _)| *at <= now) {
                    let (_, feedback) = heard.pop_front().unwrap();
                    governor.on_feedback(now, &feedback);
                }
                governor.on_report(now, pacer.stats());
                target = governor.target_bps();
                pacer.set_ceiling(now, u64::from(target));
                if now >= start + SETTLED {
                    target_sum += f64::from(target);
                    target_n += 1;
                }
            }
            if now >= next_ask {
                next_ask += Duration::from_millis(20);
                let round_trip = Duration::from_millis(net.one_way_ms * 2 + 10);
                ask(&mut link, now, picture_ssrc, &resends.due(now, round_trip));
            }
            let overflowed = std::mem::take(&mut resends.overflowed);
            screen.asks += u32::from(overflowed);
            if screen.wants_keyframe(now, start, waits) || overflowed {
                if let Some(rx) = viewer.rtc.direct_api().stream_rx_by_mid(mid, None) {
                    rx.request_keyframe(KeyframeRequestKind::Pli);
                }
            }
        }

        host.turn(now);
        viewer.turn(now);
        for said in std::mem::take(&mut host.said) {
            match said {
                Output::Transmit(t) => link.send(now, &t),
                Output::Event(Event::KeyframeRequest(_)) => want_key = true,
                Output::Event(Event::EgressBitrateEstimate(BweKind::Twcc { estimate, .. })) => {
                    path.estimated(estimate.as_u64());
                }
                Output::Event(Event::RawPacket(raw)) if began.is_some() => match *raw {
                    RawPacket::RtpTx(header, packet) => {
                        let resend = Some(header.payload_type) != picture_pt;
                        resent += u64::from(resend);
                        if let Some(seq) = header.ext_vals.transport_cc {
                            path.sent(now, seq, packet.len(), resend);
                        }
                    }
                    RawPacket::RtcpRx(Rtcp::Twcc(report)) => {
                        let arrived = report.delta.len();
                        if let Some(bps) =
                            path.report(now, report.base_seq, report.status_count, arrived)
                        {
                            host.rtc.bwe().reset(Bitrate::bps(bps));
                        }
                    }
                    _ => {}
                },
                Output::Event(Event::Connected) => {
                    picture_pt = host.rtc.writer(mid).and_then(|w| {
                        let found = w.payload_params().find(|p| p.spec().codec == Codec::H264);
                        found.map(|p| p.pt())
                    });
                    if estimated {
                        host.rtc
                            .direct_api()
                            .stream_tx_by_mid(mid, None)
                            .expect("the picture's stream")
                            .set_rtx_cache(8192, Duration::from_secs(3), Some(0.5));
                        let desired = Bitrate::bps(u64::from(CEILING) * 11 / 10);
                        host.rtc.bwe().set_bitrate(Bitrate::ZERO, desired);
                    }
                    (began, link.since) = (Some(now), Some(now));
                    (next_ask, next_frame, next_path, next_report) = (now, now, now, now + REPORT);
                    pacer = SendPacer::new(now, u64::from(start_bps), 60);
                }
                _ => {}
            }
        }
        for said in std::mem::take(&mut viewer.said) {
            match said {
                Output::Transmit(t) => link.send(now, &t),
                Output::Event(Event::RawPacket(raw)) => {
                    let RawPacket::RtpRx(header, payload) = *raw else {
                        continue;
                    };
                    let media = picture_pt == Some(header.payload_type);
                    let (seq, payload) = match payload.split_first_chunk::<2>() {
                        _ if media => (header.sequence_number, &payload[..]),
                        Some((original, rest)) if !rest.is_empty() => {
                            (u16::from_be_bytes(*original), rest)
                        }
                        _ => continue,
                    };
                    if media {
                        picture_ssrc = *header.ssrc;
                    }
                    let (seq, lost) = resends.arrived(now, seq);
                    ask(&mut link, now, picture_ssrc, &lost);
                    screen.packet(
                        now,
                        seq,
                        u64::from(header.timestamp),
                        header.marker,
                        payload,
                    );
                    // chrome stops asking for frames it is already past
                    if let Some(next) = screen.next {
                        resends.missing = resends.missing.split_off(&next);
                    }
                }
                _ => {}
            }
        }

        // the host turns once a millisecond; nothing between two turns matters
        let next = [Some(host.wake), Some(viewer.wake), link.next_arrival()];
        let next = next.into_iter().flatten().min().unwrap();
        now = if began.is_some() {
            now + TURN
        } else {
            next.max(now + TURN)
        };
    }

    let target = target_sum / f64::from(target_n.max(1));
    outcome(
        &screen,
        &captured,
        &unchanged,
        began.unwrap()..now,
        &link,
        target,
        resent,
    )
}

fn ask(link: &mut Link, now: Instant, ssrc: u32, lost: &[u64]) {
    for lost in lost.chunks(200) {
        link.deliver(now, VIEWER.parse().unwrap(), link.host, nack(ssrc, lost));
    }
}

fn receive(end: &mut End, now: Instant, d: &Datagram) {
    let contents = d.contents.as_slice().try_into().unwrap();
    let packet = Receive {
        proto: Protocol::Udp,
        source: d.source,
        destination: d.destination,
        contents,
    };
    end.feed(Input::Receive(now, packet));
}

fn outcome(
    screen: &Viewer,
    captured: &[Instant],
    unchanged: &[Instant],
    run: Range<Instant>,
    link: &Link,
    target: f64,
    resent: u64,
) -> Outcome {
    let Range { start, end } = run;
    let settled = start + SETTLED;
    let mut marks = vec![start];
    marks.extend(screen.shown.iter().map(|(at, ..)| *at));
    marks.extend(unchanged);
    marks.push(end);
    marks.sort();
    let (mut early, mut late, mut freezes) = (0.0, 0.0, 0u32);
    for pair in marks.windows(2) {
        if pair[1].duration_since(pair[0]) < FREEZE {
            continue;
        }
        let split = settled.clamp(pair[0], pair[1]);
        early += split.duration_since(pair[0]).as_secs_f64();
        late += pair[1].duration_since(split).as_secs_f64();
        freezes += u32::from(pair[1] > settled);
    }
    let rest = end.duration_since(settled).as_secs_f64();
    let after = || screen.shown.iter().filter(|(at, ..)| *at >= settled);
    let mut delays: Vec<f64> = after()
        .map(|(at, time, _)| {
            at.duration_since(captured[(*time / 1500) as usize])
                .as_secs_f64()
                * 1e3
        })
        .collect();
    delays.sort_by(f64::total_cmp);
    let pick = |share: f64| {
        delays
            .get((delays.len() as f64 * share) as usize)
            .copied()
            .unwrap_or(f64::NAN)
    };
    Outcome {
        start_frozen_s: early,
        frozen_pct: late / rest * 100.0,
        freezes_per_min: f64::from(freezes) * 60.0 / rest,
        delay_p50_ms: pick(0.5),
        delay_p95_ms: pick(0.95),
        shown_mbps: after().map(|(_, _, bytes)| *bytes as f64).sum::<f64>() * 8.0 / rest / 1e6,
        target_mbps: target / 1e6,
        lost_pct: link.dropped as f64 / link.sent.max(1) as f64 * 100.0,
        resent,
        asks: screen.asks,
    }
}

impl std::fmt::Display for Outcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "first 10 s {:>4.1} s frozen | then {:>5.1} %, {:>4.1}/min | delay {:>5.0} / {:>5.0} ms | shown {:>5.1} of {:>5.1} mbps | lost {:>4.1} % | resent {:>6} | asked {}",
            self.start_frozen_s, self.frozen_pct, self.freezes_per_min, self.delay_p50_ms, self.delay_p95_ms,
            self.shown_mbps, self.target_mbps, self.lost_pct, self.resent, self.asks
        )
    }
}

/// Every network, eight at a time.
fn run_all(estimated: bool) -> Vec<(Net, Outcome)> {
    std::thread::scope(|scope| {
        let handles: Vec<_> = NETS
            .chunks(NETS.len().div_ceil(8))
            .map(|nets| {
                scope.spawn(move || {
                    nets.iter()
                        .map(|n| (*n, run(*n, estimated, 40, 7)))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|handle| handle.join().unwrap())
            .collect()
    })
}

/// What a person must still get on each: the most of the time after the start
/// that may be frozen, in percent, and the least picture in mbps. 4.2.22 stood
/// still on every one but the wired lan.
#[test]
fn the_picture_holds_on_every_bad_path() {
    const HOLDS: [(f64, f64); 16] = [
        (0.0, 75.0),
        (1.0, 65.0),
        (1.0, 25.0),
        (1.0, 25.0),
        (1.0, 9.0),
        (1.0, 3.5),
        (1.0, 14.0),
        // a lost packet costs the round trip it takes to send again, 300 ms
        (30.0, 14.0),
        (1.0, 60.0),
        // the page leaves these two for the relay
        (10.0, 0.8),
        (40.0, 0.2),
        (10.0, 12.0),
        (1.0, 10.0),
        (1.0, 5.0),
        (1.0, 10.0),
        (5.0, 2.5),
    ];
    let mut failed = Vec::new();
    for ((net, outcome), (frozen, mbps)) in run_all(true).into_iter().zip(HOLDS) {
        println!("{:<30} {outcome}", net.name);
        if outcome.frozen_pct > frozen || outcome.shown_mbps < mbps {
            failed.push(net.name);
        }
        // a link that loses packets proves nothing unless the host heard of them
        if net.loss > 0 && outcome.resent == 0 {
            failed.push("the host never heard a resend request");
        }
    }
    assert!(failed.is_empty(), "{failed:?}");
}

#[test]
#[ignore = "a table to read, not a check"]
fn table() {
    for (rule, estimated) in [("estimated", true), ("delay rule", false)] {
        for (net, outcome) in run_all(estimated) {
            println!("{rule:<11} {:<30} {outcome}", net.name);
        }
    }
}
