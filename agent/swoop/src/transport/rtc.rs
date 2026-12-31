//! The str0m peer connection: one per viewer, the browser offers and the host
//! answers (plan.md D8). Arm B of gate G1 — an RTP media track rendered into a
//! `<video>` element — lifted from the bake-off host's measured arm B
//! (`spikes/bakeoff-host/src/sinks/rtp_track.rs`, since removed; git has it)
//! and reshaped around the product's [`VideoSink`] seam, five data channels and
//! [`SendPacer`].
//!
//! # The three settings that decide whether arm B is fast
//!
//! 1. **`playout-delay` with `min = 0` and `max ∈ (0, 500] ms` — never
//!    `max = 0`.** Chrome takes the low-latency render path for any
//!    `min == 0 && max ≤ 500`. With `max == 0` it *also* takes the
//!    `FrameDecodeTiming::MaxWaitingTime` branch where the wait is always
//!    ≤ −5 ms, so whenever two temporal units are decodable at once every one
//!    but the newest is dropped — which on a non-scalable H.26x stream breaks
//!    the reference chain and Chrome PLIs. The extension is absent from
//!    str0m's `ExtensionMap::standard()`, so it is set explicitly below;
//!    without it the jitter buffer is free to grow to 40,950 ms.
//! 2. **`transport-wide-cc`**, which is what carries per-packet feedback.
//! 3. **One codec in the answer**, so the negotiated payload type cannot drift
//!    from what the encoder is producing.
//!
//! # Audio is a second RTP track, and it is deliberately not on the video one
//!
//! Behind the `audio-opus` feature the peer also negotiates Opus and carries
//! [`crate::audio`]'s frames on the `audio` m-line §3 describes. Two things
//! about it are load-bearing:
//!
//! - **Its own `MediaStream`.** str0m gives media built from a remote offer
//!   `Msid::random()` when the offerer named none, and a browser's `recvonly`
//!   transceivers name none — so the two tracks arrive under different stream
//!   ids and the browser cannot A/V-sync them. Sharing the video stream would
//!   hold the picture back to the audio clock, which is the whole of arm B's
//!   measured latency.
//! - **It does not go through [`SendPacer`].** The pacer is the video budget:
//!   it exists to drop a delta frame rather than queue it. Opus at 128 kbps is
//!   0.6% of a 20 Mbps video target and a dropped packet is an audible gap, so
//!   audio is written straight to str0m.
//!
//! # The estimator, and driving its pacer
//!
//! With [`PeerConfig::enable_bwe`] str0m estimates the path (GoogCC) and paces
//! what it sends to the estimate. [`PathEstimate`] keeps the host's own count of
//! the same reports beside it. The session turns it on for every viewer whose
//! offer has transport-wide reports, which is every current browser; a page that
//! leaves `transport-cc` out of its offer gets the peer without either, governed
//! by [`crate::transport::governor`]'s delay rule alone.
//!
//! str0m's pacer lets **one packet go per `Input::Timeout`** and asks to be woken
//! a microsecond later for the next. Spike 0.2 §7 ran one timeout per turn, read
//! the result as "GoogCC settles at 8.9 Mbps on loopback with a second of
//! queue", and left the estimator off for it. [`RtcPeer::poll`] therefore runs
//! every timeout that is due before it returns.
//!
//! # What is not here yet, on purpose
//!
//! One socket bound to one explicit address, so `Receive::destination` is
//! exactly the candidate str0m advertised and no `IP_PKTINFO` is needed.
//! That means one host candidate, plus the server-reflexive address a STUN
//! server sees that same socket at ([`crate::transport::stun`]) and the
//! relayed address a TURN server allocates for it ([`crate::transport::turn`]);
//! both servers' datagrams are taken off the socket before str0m sees them,
//! and what the relay carries is handed to str0m as a receive at the relayed
//! address. Multi-interface gathering is not here: a second interface would
//! be a second socket, and [`add_local_candidate`](RtcPeer::add_local_candidate)
//! trickles whatever it is given.
//!
//! # Loopback check (manual, `#[ignore]`d)
//!
//! ```text
//! cd agent/swoop
//! cargo test --lib transport::rtc::tests::loopback -- --ignored --nocapture
//! ```
//!
//! Two peers on 127.0.0.1, ICE + DTLS + SCTP, 60 s of 60 fps synthetic access
//! units at the configured bitrate plus one `swoop-meta` record per frame.
//! Expected: the two peers connect, `channel_write_refusals == 0` and
//! `dropped_over_budget == 0` for the whole run, and every record accounted
//! for in `channel_writes`. A non-zero refusal count at the configured
//! bitrate means the 128 KiB `MAX_BUFFERED_ACROSS_STREAMS` ceiling is being
//! reached by the metadata channel alone, which is a protocol-side problem
//! rather than a tuning one.
//!
//! # Answering a real browser (manual, `#[ignore]`d)
//!
//! ```text
//! cd agent/swoop
//! SWOOP_OFFER_SDP=offer.sdp SWOOP_ANSWER_SDP=answer.sdp \
//!   cargo test --lib transport::rtc::tests::answers_an_offer_from_a_file -- --ignored
//! ```
//!
//! Answers one offer captured from a browser, writes the SDP back out for the
//! same browser to apply, and then runs ICE, DTLS and SCTP against it until the
//! five channels of §3 are open. It is the only check that puts our answer in
//! front of a real SDP parser, and str0m's own is not one: str0m 0.23.1 wrote a
//! rejected m-line with no format, read it back without complaint, and Chrome
//! threw the whole description away for it. Vanilla ICE, so the offer has to
//! carry its candidates inline and Chrome's mDNS obfuscation has to be off
//! (`--disable-features=WebRtcHideLocalIpsWithMdns`).

use std::collections::VecDeque;
use std::net::{SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use str0m::bwe::{Bitrate, BweKind};
use str0m::change::SdpOffer;
use str0m::channel::ChannelId;
use str0m::format::Codec as Str0mCodec;
use str0m::media::{MediaAdded, MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::rtp::rtcp::Rtcp;
use str0m::rtp::{Extension, ExtensionMap, RawPacket};
use str0m::{Candidate, CandidateKind, Event, IceConnectionState, Input, Output, Rtc, RtcConfig};

use crate::encode::{Codec, EncodedFrame};
use crate::signal::messages::channel::Channel;
use crate::transport::estimate::{PathEstimate, START_BPS};
use crate::transport::ice_policy::{self, IceEvent};
use crate::transport::pacer::{Admission, PacerStats, SendPacer};
use crate::transport::stun::{self, Binding};
use crate::transport::turn::{self, Allocation, Race, TurnServer};
use crate::transport::VideoSink;

/// Chrome's low-latency render path needs `min = 0` and `max ≤ 500 ms`; the
/// wire granularity is 10 ms. 100 ms is the middle of the safe range.
pub const PLAYOUT_DELAY_MIN_MS: u64 = 0;
pub const PLAYOUT_DELAY_MAX_MS: u64 = 100;

/// Header-extension ids, exactly as the bake-off negotiated them against
/// Chrome 153. Id 2 displaces `AbsoluteSendTime` from
/// `ExtensionMap::standard()`: abs-send-time feeds the REMB estimator, which
/// this configuration does not run, and playout-delay is the single largest
/// latency lever on this arm.
const EXT_ID_PLAYOUT_DELAY: u8 = 2;
const EXT_ID_TWCC: u8 = 3;

/// The Opus payload type, which is also str0m's own default for it — so a
/// hand-built payload params entry and anything that falls back to the library
/// default name the same number.
#[cfg(feature = "audio-opus")]
const OPUS_PT: u8 = 111;

/// str0m caps SCTP buffering at 128 KiB across *every* channel on the
/// association (`DEFAULT_MAX_BUFFERED_AMOUNT`, `sctp/mod.rs`; settable since
/// 0.24.1 and left at that default here), and spike 0.2 §13.4 measured that
/// cap doing useful work as an accidental latency bound — raising it to 2 MB
/// dropped carried throughput to 42.3 Mbps. Our queue sits in front of it and
/// gets half: enough to ride out a refusal, small enough that it cannot become
/// the standing queue the pacer exists to prevent.
const OUT_QUEUE_HIGH_WATERMARK: usize = 64 * 1024;

/// How much of that queue feature records (clipboard chunks, cursor shapes)
/// may fill. The session holds them back past it, so the other half is always
/// the session's own: a queue full enough to drop its oldest record got there
/// on `swoop-meta` and the like, never on a backlog the features built.
pub const OUT_QUEUE_FEATURE_BYTES: usize = OUT_QUEUE_HIGH_WATERMARK / 2;

/// One datagram. str0m's target MTU is well under this.
const RECV_BUF_BYTES: usize = 2048;

/// How far past what the encoder may use the estimator looks, so it can tell
/// that the whole of it is there.
const PROBE_PAST: f64 = 1.1;

/// What a lost packet can be sent again from: a second at the highest rate.
/// str0m's own 1,024 packets are 120 ms of it, less than an overseas round trip.
const RESEND_PACKETS: usize = 8192;
const RESEND_FOR: Duration = Duration::from_secs(3);
/// Past this share of resends str0m drops those it has queued. Its own 15% gave
/// up exactly when a wifi burst needed them.
const RESEND_SHARE: f32 = 0.5;

/// The most of either kind one turn handles, so neither can hold the session's
/// other viewers up.
const MOST_DATAGRAMS_A_TURN: usize = 256;
const MOST_TIMEOUTS_A_TURN: usize = 512;
/// A timeout due within this is run now rather than a turn later.
const SOON: Duration = Duration::from_micros(50);

/// How many of the viewer's relay candidates are remembered, for the one
/// question [`crate::transport::ice_policy`] asks about the selected pair. A
/// browser trickles a handful; the cap is because the list is the viewer's own
/// input and it is held for the life of the peer.
const MAX_TRACKED_RELAYS: usize = 32;

/// How many of the viewer's candidates are remembered by kind, for naming the
/// pair media goes out on. The oldest goes first: a restart's candidates are
/// the ones the pair is chosen from.
const MAX_TRACKED_REMOTES: usize = 32;

/// How often str0m reports what the picture's RTP stream did, and what the
/// viewer's receiver reports said about it.
const EGRESS_STATS_INTERVAL: Duration = Duration::from_secs(1);

// --------------------------------------------------------------- config ---

/// Everything one viewer's peer needs to exist.
#[derive(Debug, Clone)]
pub struct PeerConfig {
    /// An explicit address, never `0.0.0.0` — see the module doc.
    pub bind_addr: SocketAddr,
    /// The codec chosen for this viewer (browser capability ∩ host encoders).
    /// Exactly one is enabled in the answer so the negotiated payload type
    /// cannot drift from what the encoder produces.
    pub codec: Codec,
    pub fps: u32,
    /// The pacer's starting ceiling — the encoder's own CBR target until a
    /// governor moves it.
    pub bitrate_bps: u32,
    /// Ticks per second of `platform::clock` (`QueryPerformanceFrequency` on
    /// Windows). The caller owns the capture clock, so it supplies the tick
    /// rate rather than this module guessing at one; see
    /// [`crate::platform::clock::hz`].
    pub qpc_hz: i64,
    /// Whether the viewer sends transport-wide reports, so its path can be
    /// estimated ([`crate::transport::estimate`]).
    pub enable_bwe: bool,
    /// The IPv4 STUN server this peer asks for its server-reflexive address.
    /// `None` gathers the host candidate alone.
    pub stun_server: Option<SocketAddr>,
    /// The TURN server this peer allocates a relayed address on, from its own
    /// socket. `None` gathers no relay candidate, and a viewer behind a
    /// symmetric NAT then has no pair with this host.
    pub turn_server: Option<TurnServer>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerState {
    Negotiating,
    Connected,
    Closed,
}

/// What the peer tells the session. Everything periodic is a counter in
/// [`PeerStats`] instead; these are edges.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerEvent {
    /// ICE and DTLS are up; media flows from here.
    Connected,
    /// The viewer's end closed the DTLS or the SCTP association. Final for
    /// this peer — where ICE losing its pair is an `Ice` edge the policy
    /// waits out, because a lid, a roam or a blip comes back.
    Closed,
    /// The nominated pair sends to one of this machine's own addresses: the
    /// viewer is on the machine it is watching.
    SameMachine,
    /// A local candidate to trickle to the viewer through the signaling
    /// client, as an SDP `candidate:` attribute value.
    LocalCandidate(String),
    /// An edge for [`crate::transport::ice_policy::IcePolicy::observe`]. The
    /// policy is the session's, not the peer's — it outlives a renegotiation
    /// and it is the thread with the clock — so the peer only reports.
    Ice(IceEvent),
    /// PLI or FIR. The session coalesces keyframes across viewers and asks the
    /// encoder once (plan.md D14) — this is never forwarded straight through.
    KeyframeRequest,
    ChannelOpen(Channel),
    ChannelClose(Channel),
    ChannelData {
        channel: Channel,
        binary: bool,
        data: Vec<u8>,
    },
    /// A channel whose label is not one of PROTOCOL §3's five. Never wired up,
    /// never written to, and the label is reported so the refusal is visible.
    ChannelRefused(String),
    /// The pacer refused a delta frame. Without an estimate this and the
    /// viewer's own feedback are the only congestion signals there are, so it
    /// is an event and not just a counter.
    FrameDropped {
        frame_id: u64,
        bytes: usize,
    },
    /// `Channel::write` returned `Ok(false)` — SCTP had no room inside the
    /// 128 KiB shared ceiling. The record stays queued and is retried.
    ChannelWriteRefused {
        channel: Channel,
        queued_bytes: usize,
    },
    /// The out-queue hit its watermark and the oldest record was dropped to
    /// make room. Never silent, but `overflows` — the running count — lets the
    /// session say so once in a while rather than sixty times a second.
    ChannelQueueOverflow {
        channel: Channel,
        overflows: u64,
    },
    /// A received datagram was thrown away. Sent for the first and then every
    /// hundredth, with the running count, so a stray burst is visible without
    /// becoming a line per packet.
    DatagramDropped {
        dropped: u64,
        reason: String,
    },
    /// The first IRAP this peer put on the wire: from here a viewer can
    /// decode. Once per peer.
    FirstKeyframe { bytes: usize, rtp_90k: u32 },
}

/// A permission or channel the relay dropped: the peer's address goes on
/// being offered and the next transmit to it asks again.
fn permission_dropped(peer: std::net::IpAddr, failure: turn::Failure) {
    ::log::info!("swoop: the relay dropped its permission for {peer} ({failure:?})");
}

/// No address of the relay answered the Allocate, and every one is asked
/// again after `wait`. Only the first round that comes to nothing is a
/// warning; the rounds after it would be one every few minutes for a whole
/// session.
fn relay_unanswered(wait: Duration) {
    let level = if wait == turn::FIRST_RETRY {
        ::log::Level::Warn
    } else {
        ::log::Level::Debug
    };
    ::log::log!(
        level,
        "swoop: the relay never answered the Allocate; no relay candidate yet, \
         asking every address again in {} s. this network may not allow udp out \
         to the relay",
        wait.as_secs()
    );
}

/// Put one datagram on the socket. A refusal is counted, logged sparingly and
/// survived: before nomination str0m tries every candidate pair, and a
/// destination this host has no route to (a viewer's vpn address, an address
/// family the socket does not carry) is one pair failing its check, which ICE
/// handles by never nominating it. Ending the peer for it — what `?` did here
/// until 2026-09-23 — took a live session down for a candidate that was never
/// going to carry it.
fn send_datagram(
    socket: &UdpSocket,
    stats: &mut PeerStats,
    contents: &[u8],
    destination: SocketAddr,
) -> bool {
    match socket.send_to(contents, destination) {
        Ok(_) => {
            stats.datagrams_sent += 1;
            true
        }
        Err(error) => {
            stats.datagrams_send_failed += 1;
            // the first few and then one in a hundred: enough to see a pair
            // that never worked, not a log line per retry
            if stats.datagrams_send_failed <= 3 || stats.datagrams_send_failed.is_multiple_of(100) {
                ::log::debug!(
                    "swoop: send_to {destination} refused ({error}); {} refused so far",
                    stats.datagrams_send_failed
                );
            }
            false
        }
    }
}

/// Count one received datagram that was thrown away, and report the first and
/// every hundredth with the running count.
fn drop_datagram(
    stats: &mut PeerStats,
    reason: impl std::fmt::Display,
    events: &mut Vec<PeerEvent>,
) {
    stats.datagrams_dropped += 1;
    let dropped = stats.datagrams_dropped;
    if dropped == 1 || dropped.is_multiple_of(100) {
        events.push(PeerEvent::DatagramDropped {
            dropped,
            reason: reason.to_string(),
        });
    }
}

/// Whether `ip` is one of this machine's own addresses: only those can be
/// bound. A viewer reached at one is on this machine — the address is
/// delivered locally, so nothing on another network can answer at it, however
/// its own private addresses happen to be numbered.
fn is_this_machine(ip: std::net::IpAddr) -> bool {
    !ip.is_unspecified() && UdpSocket::bind(SocketAddr::new(ip, 0)).is_ok()
}

/// One peer's counters, which is what a governor reads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PeerStats {
    pub pacer: PacerStats,
    /// Datagrams this peer put on the socket.
    pub datagrams_sent: u64,
    /// Datagrams the socket refused: one unreachable candidate (a vpn address
    /// answering WSAENETUNREACH) is a fact about that pair, not the peer, and
    /// ICE drops the pair itself when nothing answers on it.
    pub datagrams_send_failed: u64,
    /// Datagrams received and thrown away: one that does not demultiplex, a
    /// STUN message that does not parse, or one from the STUN server that is
    /// not an answer to this peer's binding. A stray packet is a fact about
    /// that packet, not the peer.
    pub datagrams_dropped: u64,
    /// Access units handed to str0m's packetizer.
    pub frames_written: u64,
    pub channel_writes: u64,
    /// `Ok(false)` from `Channel::write`, cumulative.
    pub channel_write_refusals: u64,
    pub channel_queue_overflows: u64,
    /// Records dropped because the transport had closed their channel.
    pub channel_closed_drops: u64,
    pub channels_refused: u64,
    /// One for the initial offer, one more per accepted ICE restart.
    pub negotiations: u64,
    pub keyframe_requests: u64,
    /// Opus frames written to the audio track. Stays 0 without the
    /// `audio-opus` feature, and 0 with it on a machine that has no render
    /// endpoint — the two are told apart by `status`, not by this.
    pub audio_packets_written: u64,
    /// Datagrams from the viewer's side: on the socket from anyone but the
    /// STUN and TURN servers, and relayed to us through the allocation.
    pub datagrams_received: u64,
    /// The picture's RTP stream as str0m last reported it.
    pub video_egress: VideoEgress,
}

/// The picture's RTP stream once a second, from str0m's egress stats: what
/// went out, what the viewer asked back, and what its receiver reports said.
/// A viewer that shows nothing while this counts packets and its reports
/// follow the sequence is receiving and not decoding; one whose reports stop
/// is not receiving at all.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct VideoEgress {
    /// RTP packets sent, retransmissions included.
    pub packets: u64,
    pub plis: u64,
    pub firs: u64,
    pub nacks: u64,
    /// Fraction lost in the receiver reports of the last interval, in
    /// thousandths; `None` when none came in it.
    pub loss_permille: Option<u16>,
    pub rtt: Option<Duration>,
    /// The highest sequence number and the cumulative loss the viewer's
    /// last receiver report gave; `None` before its first.
    pub receiver_max_seq: Option<u64>,
    pub receiver_lost: Option<u64>,
}

impl VideoEgress {
    fn from_stats(stats: &str0m::stats::MediaEgressStats) -> Self {
        Self {
            packets: stats.packets,
            plis: stats.plis,
            firs: stats.firs,
            nacks: stats.nacks,
            loss_permille: stats
                .loss
                .map(|fraction| (fraction.clamp(0.0, 1.0) * 1000.0).round() as u16),
            rtt: stats.rtt,
            receiver_max_seq: stats.remote.as_ref().map(|r| *r.maximum_sequence_number),
            receiver_lost: stats.remote.as_ref().map(|r| r.packets_lost),
        }
    }
}

impl std::fmt::Display for VideoEgress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} rtp packets out, {} pli, {} fir, {} nack",
            self.packets, self.plis, self.firs, self.nacks
        )?;
        match (self.receiver_max_seq, self.receiver_lost) {
            (Some(seq), Some(lost)) => write!(f, ", receiver report at seq {seq} with {lost} lost")?,
            _ => write!(f, ", no receiver report yet")?,
        }
        if let Some(loss) = self.loss_permille {
            write!(f, ", {}.{}% lost lately", loss / 10, loss % 10)?;
        }
        if let Some(rtt) = self.rtt {
            write!(f, ", rtt {} ms", rtt.as_millis())?;
        }
        Ok(())
    }
}

// ------------------------------------------------------------ out queue ---

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WriteOutcome {
    Accepted,
    /// `Ok(false)`: no room inside the 128 KiB shared ceiling right now.
    NoRoom,
    /// The channel is not open yet: the browser opens the five, so a record
    /// can be ready before its channel is. The record waits.
    NotOpen,
    /// The channel was open and the transport has since closed it. Nothing
    /// will ever carry the record, so it is dropped rather than left at the
    /// head of the queue — where it starved every other channel for the rest
    /// of a session (B4A, 2026-09-24: str0m closed `swoop-feedback` under
    /// the browser, and every later cursor and meta record overflowed behind
    /// the pong that was queued for it).
    Closed,
}

#[derive(Debug)]
struct Outbound {
    channel: Channel,
    binary: bool,
    data: Vec<u8>,
}

/// One FIFO for all five channels, because the buffering ceiling it feeds is
/// shared across all five: separate queues would only let one channel's
/// backlog hide another's. A single FIFO also preserves per-channel order for
/// free.
#[derive(Debug, Default)]
struct OutQueue {
    queued: VecDeque<Outbound>,
    bytes: usize,
    writes: u64,
    refusals: u64,
    overflows: u64,
    /// Records dropped because their channel had closed.
    closed_drops: u64,
}

impl OutQueue {
    fn push(&mut self, channel: Channel, binary: bool, data: Vec<u8>, events: &mut Vec<PeerEvent>) {
        while self.bytes + data.len() > OUT_QUEUE_HIGH_WATERMARK {
            let Some(dropped) = self.queued.pop_front() else {
                break;
            };
            self.bytes -= dropped.data.len();
            self.overflows += 1;
            events.push(PeerEvent::ChannelQueueOverflow {
                channel: dropped.channel,
                overflows: self.overflows,
            });
        }
        self.bytes += data.len();
        self.queued.push_back(Outbound {
            channel,
            binary,
            data,
        });
    }

    /// Write as much as the transport will take, stopping at the first refusal
    /// so ordering holds. A record whose channel is not open yet steps aside
    /// and keeps its place among its own channel's records; one whose channel
    /// has closed is dropped. Neither holds up the other channels. `write` is
    /// the seam the unit tests substitute a fake channel through.
    fn drain(
        &mut self,
        events: &mut Vec<PeerEvent>,
        mut write: impl FnMut(Channel, bool, &[u8]) -> WriteOutcome,
    ) {
        let mut waiting: VecDeque<Outbound> = VecDeque::new();
        while let Some(item) = self.queued.pop_front() {
            match write(item.channel, item.binary, &item.data) {
                WriteOutcome::Accepted => {
                    self.bytes -= item.data.len();
                    self.writes += 1;
                }
                WriteOutcome::NoRoom => {
                    self.refusals += 1;
                    events.push(PeerEvent::ChannelWriteRefused {
                        channel: item.channel,
                        queued_bytes: self.bytes,
                    });
                    self.queued.push_front(item);
                    break;
                }
                WriteOutcome::NotOpen => waiting.push_back(item),
                WriteOutcome::Closed => {
                    self.bytes -= item.data.len();
                    self.closed_drops += 1;
                }
            }
        }
        if !waiting.is_empty() {
            // The waiting records go back in front of whatever the refusal
            // left, so per-channel order is untouched: every record of a
            // waiting channel was visited, in order, before the stop.
            waiting.append(&mut self.queued);
            self.queued = waiting;
        }
    }
}

// ---------------------------------------------------------------- audio ---

/// The audio track's half of one peer: what the `audio` m-line negotiated, and
/// where its frames come from.
///
/// One struct rather than three fields so the feature gate is a single `#[cfg]`
/// on [`RtcPeer`] instead of one per field.
#[cfg(feature = "audio-opus")]
#[derive(Debug, Default)]
struct AudioLeg {
    mid: Option<Mid>,
    pt: Option<Pt>,
    track: Option<crate::audio::AudioTrack>,
}

// ----------------------------------------------------------------- peer ---

/// Whether a peer may be sent a delta.
///
/// A frame that never reaches the viewer — refused by the pacer, refused by
/// the transport, or reported lost by a PLI or an `idr` — is a hole in its
/// reference chain, and every delta after it decodes against a picture the
/// viewer never had. Chrome cannot see that hole: H.264 and H.265 continuity is
/// the RTP sequence number, and a frame never handed to str0m consumes none, so
/// it sends no PLI and paints the smear until the next keyframe (TEC-B4A,
/// 2026-10-13: one hole stood for 14 s). So after a hole nothing but an IRAP
/// goes out, and the stream freezes for a keyframe instead of smearing.
#[derive(Debug, Default, Clone, Copy)]
struct IrapGate {
    irap_sent: bool,
    hole: bool,
}

impl IrapGate {
    fn hole(&mut self) {
        self.hole = true;
    }

    /// A frame reached the transport; an IRAP closes any hole before it.
    fn written(&mut self, is_irap: bool) {
        if is_irap {
            self.irap_sent = true;
            self.hole = false;
        }
    }

    fn wants_irap(&self) -> bool {
        !self.irap_sent || self.hole
    }
}

/// One viewer's peer connection.
///
/// Driven from exactly one thread: [`accept_offer`](Self::accept_offer), then
/// [`VideoSink::send`] and [`poll`](Self::poll) in a loop until
/// [`PeerState::Closed`].
pub struct RtcPeer {
    rtc: Rtc,
    socket: UdpSocket,
    local_addr: SocketAddr,
    codec: Codec,
    qpc_hz: i64,
    state: PeerState,
    mid: Option<Mid>,
    pt: Option<Pt>,
    #[cfg(feature = "audio-opus")]
    audio: AudioLeg,
    buf: Vec<u8>,
    pacer: SendPacer,
    /// `None` for a viewer that sends no transport-wide reports.
    estimate: Option<PathEstimate>,
    most_wanted: u32,
    out: OutQueue,
    channels: Vec<(ChannelId, Channel)>,
    /// Channels the transport closed under the browser. The browser owns the
    /// five (PROTOCOL §3) and never learns of a close it did not make, so a
    /// closed channel stays closed for the life of this peer; its records are
    /// dropped and the viewer's own watchdog decides what to do about it.
    closed_channels: Vec<Channel>,
    /// The addresses of the viewer's `typ relay` candidates: the remote half
    /// of the pair classification below, `relay` and `sending_from` being the
    /// local half.
    remote_relays: Vec<SocketAddr>,
    /// Every trickled viewer candidate's address and kind, newest last, for
    /// [`pair_kinds`](RtcPeer::pair_kinds).
    remote_kinds: VecDeque<(SocketAddr, &'static str)>,
    /// Where str0m last asked for a packet to go. See [`RtcPeer::on_send_addr`].
    sending_to: Option<SocketAddr>,
    /// The STUN binding that learns this socket's server-reflexive address.
    /// It stays after it is answered, so a retransmit's second answer is
    /// still recognised and kept away from str0m.
    stun: Option<Binding>,
    /// This socket's TURN allocation, once the race has one granted. Its
    /// datagrams are taken off the socket before str0m, as
    /// the binding's are, and what it relays is fed to str0m as if it had
    /// arrived at the relayed address.
    turn: Option<Allocation>,
    /// Every address of the relay asked at once, and asked again later when
    /// none answers, until one grants an allocation. Kept for the peer's life, so a loser's
    /// late answer is still known for the relay's and never reaches str0m.
    race: Option<Race>,
    /// The relayed address, once allocated: str0m's local relay candidate, and
    /// the `source` of every transmit that must go through the server. Kept
    /// after the allocation is lost, so those transmits are still known for
    /// what they are and dropped rather than sent from the host socket.
    relay: Option<SocketAddr>,
    /// Which local address str0m last sent a nominated-pair packet from. With
    /// `relay`, it says whether the host's own leg of the pair is relayed.
    sending_from: Option<SocketAddr>,
    /// Emitted on the next poll: candidates are gathered while answering, and
    /// the caller's event vector only exists inside `poll`.
    pending_events: VecDeque<PeerEvent>,
    gate: IrapGate,
    /// The first frame's capture tick, so RTP time starts near zero.
    rtp_base_qpc: Option<i64>,
    last_rtp_90k: Option<u32>,
    stats: PeerStats,
}

/// The allocation goes back when the peer does: a Refresh with lifetime 0,
/// sent once and not waited for, so the server does not hold a billable
/// allocation for the rest of its lifetime after the session ended.
impl Drop for RtcPeer {
    fn drop(&mut self) {
        if let Some(turn) = self.turn.as_mut() {
            let server = turn.server();
            if let Some(release) = turn.release() {
                let _ = self.socket.send_to(&release, server);
            }
        }
    }
}

impl RtcPeer {
    /// Bind this peer's socket and build its `Rtc`. No I/O with the viewer
    /// happens until [`accept_offer`](Self::accept_offer).
    pub fn bind(cfg: PeerConfig) -> Result<Self> {
        let socket = UdpSocket::bind(cfg.bind_addr)
            .with_context(|| format!("bind {} for udp", cfg.bind_addr))?;
        let local_addr = socket.local_addr().context("local_addr")?;

        let mut exts = ExtensionMap::standard();
        exts.set(EXT_ID_PLAYOUT_DELAY, Extension::PlayoutDelay);
        exts.set(EXT_ID_TWCC, Extension::TransportSequenceNumber);

        let mut builder = RtcConfig::new()
            .set_stats_interval(Some(EGRESS_STATS_INTERVAL))
            .clear_codecs()
            .enable_h264(cfg.codec == Codec::H264)
            .enable_h265(cfg.codec == Codec::H265)
            .set_extension_map(exts)
            // the viewer's reports, which `estimate` counts for itself
            .enable_raw_packets(cfg.enable_bwe);
        // str0m's own `enable_opus` sets `minptime` and `useinbandfec` but
        // leaves stereo and DTX to the defaults — mono, and DTX the receiver's
        // choice. §3's fmtp names all four, so the payload type is configured
        // outright rather than enabled and then hoped about.
        #[cfg(feature = "audio-opus")]
        builder.codec_config().add_config(
            OPUS_PT.into(),
            None,
            Str0mCodec::Opus,
            str0m::media::Frequency::FORTY_EIGHT_KHZ,
            Some(crate::audio::opus::CHANNELS as u8),
            str0m::format::FormatParams {
                min_p_time: Some(crate::audio::opus::FRAME_MS as u8),
                stereo: Some(true),
                sprop_stereo: Some(true),
                use_inband_fec: Some(true),
                // Off: a desktop's silence is information, and a receiver whose
                // clock stops during it drifts. `audio::opus::Timeline` sends
                // comfort silence instead.
                use_dtx: Some(false),
                ..Default::default()
            },
        );
        let start = Bitrate::bps(u64::from(START_BPS));
        if cfg.enable_bwe {
            // smoothing holds a drop back for seconds, which is the queue it is about
            builder = builder.enable_bwe(Some(start)).set_bwe_smoothing(false);
        }
        let rtc = builder.build(Instant::now());

        // started at bind and not on the first offer: the mapping has to be
        // this socket's, and nothing in it depends on the offer. the session
        // answers in the turn it binds, so the request still leaves on the
        // first poll after the answer and the candidate trickles. a loopback
        // socket cannot reach a server off the box, so it does not try.
        let reachable = |server: SocketAddr| {
            server.is_ipv4() == local_addr.is_ipv4()
                && (server.ip().is_loopback() || !local_addr.ip().is_loopback())
        };
        let stun = cfg
            .stun_server
            .filter(|server| reachable(*server))
            .map(|server| Binding::new(server, Instant::now()));
        // the allocation too is this socket's, so it starts here: a viewer
        // behind a symmetric nat can only ever reach the relayed address.
        let race = cfg.turn_server.and_then(|mut server| {
            server.addrs.retain(|addr| reachable(*addr));
            Race::start(server, Instant::now())
        });

        Ok(Self {
            rtc,
            socket,
            local_addr,
            codec: cfg.codec,
            qpc_hz: cfg.qpc_hz.max(1),
            state: PeerState::Negotiating,
            mid: None,
            pt: None,
            #[cfg(feature = "audio-opus")]
            audio: AudioLeg::default(),
            buf: vec![0u8; RECV_BUF_BYTES],
            pacer: SendPacer::new(Instant::now(), u64::from(cfg.bitrate_bps), cfg.fps),
            estimate: cfg
                .enable_bwe
                .then(|| PathEstimate::new(Instant::now(), START_BPS)),
            most_wanted: 0,
            out: OutQueue::default(),
            channels: Vec::new(),
            closed_channels: Vec::new(),
            remote_relays: Vec::new(),
            remote_kinds: VecDeque::new(),
            sending_to: None,
            stun,
            turn: None,
            race,
            relay: None,
            sending_from: None,
            pending_events: VecDeque::new(),
            gate: IrapGate::default(),
            rtp_base_qpc: None,
            last_rtp_90k: None,
            stats: PeerStats::default(),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn state(&self) -> PeerState {
        self.state
    }

    pub fn stats(&self) -> PeerStats {
        PeerStats {
            pacer: self.pacer.stats(),
            channel_writes: self.out.writes,
            channel_write_refusals: self.out.refusals,
            channel_queue_overflows: self.out.overflows,
            channel_closed_drops: self.out.closed_drops,
            ..self.stats
        }
    }

    /// Measured egress for this viewer over the last closed second.
    pub fn sent_bps(&self) -> u64 {
        self.pacer.sent_bps()
    }

    /// Move the pacer's ceiling. Task 4.7's governor is the caller.
    pub fn set_bitrate_ceiling(&mut self, bitrate_bps: u32) {
        self.pacer
            .set_ceiling(Instant::now(), u64::from(bitrate_bps));
    }

    /// The most this viewer may ever be sent, which is as far as the estimator
    /// looks for more.
    pub fn set_most_wanted(&mut self, bps: u32) {
        // told again, str0m probes again: only a change is worth that
        if self.estimate.is_some() && self.most_wanted != bps {
            self.most_wanted = bps;
            let desired = Bitrate::from(f64::from(bps) * PROBE_PAST);
            // zero: str0m pads at its own 50 kbps, never at a rate of ours
            self.rtc.bwe().set_bitrate(Bitrate::ZERO, desired);
        }
    }

    /// The rate the path to this viewer carries, for a viewer whose reports say.
    pub fn path_bps(&self) -> Option<u32> {
        self.estimate.as_ref().map(PathEstimate::carries_bps)
    }

    /// The path in words, for the rate line.
    pub fn path(&self) -> String {
        let pair = self
            .pair_kinds()
            .map_or_else(|| "none".to_owned(), |(ours, theirs)| format!("{ours}-{theirs}"));
        let carries = self.estimate.as_ref().map_or_else(
            || "not estimated".to_owned(),
            |path| format!("carries {} kbps at rtt {} ms", path.carries_bps() / 1000, path.rtt().as_millis()),
        );
        format!("pair {pair}, path {carries}; {}", self.stats.video_egress)
    }

    /// Whether the path has room for another frame now. One that is not encoded
    /// costs nothing; one encoded and lost costs a keyframe.
    pub fn has_room(&mut self) -> bool {
        let (target, queued) = (self.pacer.ceiling_bps(), self.queued_bytes_on_track());
        self.estimate.as_ref().is_none_or(|path| path.has_room(target, queued))
    }

    /// Whether the path is so full that a frame encoded for someone else on the
    /// same tier would only wait in the queue behind it.
    pub fn is_choked(&mut self) -> bool {
        let (target, queued) = (self.pacer.ceiling_bps(), self.queued_bytes_on_track());
        self.estimate.as_ref().is_some_and(|path| path.used(target, queued) > 2.0)
    }

    /// What str0m's pacer has yet to let go of on the picture's track, resends
    /// included.
    fn queued_bytes_on_track(&mut self) -> usize {
        let Some(mid) = self.mid else {
            return 0;
        };
        self.rtc
            .direct_api()
            .stream_tx_by_mid(mid, None)
            .and_then(|stream| stream.queue_info().map(|info| info.byte_size()))
            .unwrap_or(0)
    }

    /// The frame rate this peer's tier is encoded at, which sizes the pacer's
    /// burst: a 30 fps frame is twice a 60 fps one at the same rate.
    pub fn set_frame_rate(&mut self, fps: u32) {
        self.pacer.set_frame_rate(Instant::now(), fps);
    }

    /// This viewer lost its place in the stream — its `idr` on
    /// `swoop-control`, or frames it never got while ICE was down — so nothing
    /// but an IRAP goes to it from here, exactly as after a PLI. Holding only:
    /// the keyframe itself is the session's to ask for.
    pub fn hold_for_irap(&mut self) {
        self.gate.hole();
    }

    /// This peer's local DTLS certificate fingerprint, in the spelling SDP
    /// uses (`sha-256 AB:CD:…`).
    ///
    /// Task 3.9 MACs it with `k = HKDF(K_session, viewerId)` so the relay
    /// cannot MITM the session (plan.md D8). It is stable for the life of the
    /// peer, including across an ICE restart.
    pub fn dtls_fingerprint(&mut self) -> String {
        self.rtc.direct_api().local_dtls_fingerprint().to_string()
    }

    /// The peer's own fingerprint on the **established** DTLS session, computed
    /// from the certificate it presented as the handshake completed.
    ///
    /// PROTOCOL §10 binds a lease renewal to this rather than to the offer's
    /// `a=fingerprint:` line: the offer is a claim made before any handshake,
    /// this is the certificate that actually authenticated. `None` until
    /// `PeerEvent::Connected` — before that there is no session to bind to.
    /// `tests/dtls_fingerprint.rs` is the proof that str0m reports the peer's
    /// and not our own.
    pub fn remote_dtls_fingerprint(&mut self) -> Option<String> {
        self.rtc
            .direct_api()
            .remote_dtls_fingerprint()
            .map(|f| f.to_string())
    }

    /// The RTP timestamp of the last access unit written — the join key the
    /// `swoop-meta` record carries. `None` before the first frame.
    pub fn last_rtp_timestamp_90k(&self) -> Option<u32> {
        self.last_rtp_90k
    }

    /// Answer a browser offer. The first call negotiates; every later one is
    /// an ICE restart, which str0m accepts while keeping its local candidates
    /// (measured in spike 0.2 §8: media never stopped, a 0.2 ms gap).
    pub fn accept_offer(&mut self, offer: &str) -> Result<String> {
        let parsed = SdpOffer::from_sdp_string(offer).map_err(|e| anyhow!("parse offer: {e}"))?;
        // the candidates an offer carries go into str0m with it and never
        // through `add_remote_candidate`, so their relay permissions are
        // asked for here, and their kinds noted
        for line in offer.lines() {
            let Some(parsed) = line
                .trim_end()
                .strip_prefix("a=candidate:")
                .and_then(ice_policy::parse_candidate)
            else {
                continue;
            };
            let Ok(ip) = parsed.address.parse::<std::net::IpAddr>() else {
                continue;
            };
            self.permit_on_relay(ip);
            let kind = match parsed.kind {
                ice_policy::CandidateKind::Host => "host",
                ice_policy::CandidateKind::Srflx => "srflx",
                ice_policy::CandidateKind::Prflx => "prflx",
                ice_policy::CandidateKind::Relay => "relay",
            };
            self.note_remote(SocketAddr::new(ip, parsed.port), kind);
        }
        if self.stats.negotiations == 0 {
            let candidate = Candidate::host(self.local_addr, ice_policy::LOCAL_TRANSPORT)
                .map_err(|e| anyhow!("host candidate for {}: {e}", self.local_addr))?;
            self.add_local_candidate(candidate)?;
        }
        let answer = self
            .rtc
            .sdp_api()
            .accept_offer(parsed)
            .map_err(|e| anyhow!("accept_offer: {e}"))?
            .to_sdp_string();
        self.stats.negotiations += 1;
        Ok(answer)
    }

    /// Add one local candidate and queue it for trickling. The host candidate
    /// is added while answering, the server-reflexive one when the STUN server
    /// answers, the relayed one when the TURN server allocates.
    pub fn add_local_candidate(&mut self, candidate: Candidate) -> Result<()> {
        // §2 of the ICE policy: a passive ICE-TCP candidate is unreachable from
        // every browser we serve, so one is never gathered — and a relay
        // candidate arrives over udp too.
        if !ice_policy::gathers_local_transport(&candidate.proto().to_string()) {
            return Err(anyhow!(
                "swoop gathers {} candidates only",
                ice_policy::LOCAL_TRANSPORT
            ));
        }
        let sdp = candidate.to_sdp_string();
        if self.rtc.add_local_candidate(candidate).is_none() {
            return Err(anyhow!("str0m rejected the local candidate {sdp}"));
        }
        self.pending_events
            .push_back(PeerEvent::LocalCandidate(sdp));
        Ok(())
    }

    /// A candidate trickled by the viewer, as the SDP attribute value.
    ///
    /// It has already been through
    /// [`crate::transport::ice_policy::admit_remote`] — an mDNS name arrives
    /// here resolved, because str0m parses a candidate into a `SocketAddr` and
    /// has no resolver of its own.
    pub fn add_remote_candidate(&mut self, candidate: &str) -> Result<()> {
        let parsed = Candidate::from_sdp_string(candidate)
            .map_err(|e| anyhow!("parse remote candidate: {e}"))?;
        if parsed.kind() == CandidateKind::Relayed
            && self.remote_relays.len() < MAX_TRACKED_RELAYS
            && !self.remote_relays.contains(&parsed.addr())
        {
            self.remote_relays.push(parsed.addr());
        }
        let kind = match parsed.kind() {
            CandidateKind::Host => "host",
            CandidateKind::ServerReflexive => "srflx",
            CandidateKind::Relayed => "relay",
            _ => "prflx",
        };
        self.note_remote(parsed.addr(), kind);
        // the relay drops anything for a peer it has no permission for, so
        // every address the viewer offers is permitted as it arrives, ahead
        // of the first check str0m sends it through the relay. queued until
        // the allocation exists; refused for anything but public ipv4.
        self.permit_on_relay(parsed.addr().ip());
        self.rtc.add_remote_candidate(parsed);
        Ok(())
    }

    /// Ask the relay to let `peer` through: of the allocation there is, and,
    /// until there is a relay, of whichever allocation wins a race next.
    fn permit_on_relay(&mut self, peer: std::net::IpAddr) {
        if let Some(turn) = self.turn.as_mut() {
            turn.permit(peer);
        }
        if self.relay.is_none() {
            if let Some(race) = self.race.as_mut() {
                race.permit(peer);
            }
        }
    }

    /// Is the pair ICE is on a relayed one?
    ///
    /// str0m names the selected pair only by its two addresses, never by
    /// candidate type, so this is what can be known for certain instead:
    /// every packet it asks to be sent once the peer is up goes to the
    /// nominated remote candidate from the nominated local one, so the
    /// destination *is* the viewer's candidate and the source is ours. A
    /// destination that is none of the viewer's relay candidates, from a
    /// source that is not our relayed address, is a direct pair — including a
    /// peer-reflexive address str0m learned and we were never told about,
    /// which is direct by definition.
    fn sending_over_relay(&self) -> bool {
        self.sending_to
            .is_some_and(|addr| self.remote_relays.contains(&addr))
            || (self.relay.is_some() && self.sending_from == self.relay)
    }

    /// The kinds of the pair media goes out on, ours and the viewer's, once
    /// there is one: no addresses, so it can be logged. Ours is `relay` or
    /// `host` (a server-reflexive candidate sends from the host socket); the
    /// viewer's is the kind it trickled that address as, or `prflx` for one
    /// str0m learned from a check and was never told about.
    pub fn pair_kinds(&self) -> Option<(&'static str, &'static str)> {
        let to = self.sending_to?;
        let local = if self.relay.is_some() && self.sending_from == self.relay {
            "relay"
        } else {
            "host"
        };
        let remote = self
            .remote_kinds
            .iter()
            .rev()
            .find(|(addr, _)| *addr == to)
            .map_or("prflx", |(_, kind)| *kind);
        Some((local, remote))
    }

    fn note_remote(&mut self, addr: SocketAddr, kind: &'static str) {
        if self.remote_kinds.len() == MAX_TRACKED_REMOTES {
            self.remote_kinds.pop_front();
        }
        self.remote_kinds.push_back((addr, kind));
    }

    /// One nominated-pair datagram's source and destination. A change of
    /// either under a live peer is the pair changing, which is exactly what
    /// the promotion timer wants — before the peer is up there is no
    /// selection to report.
    fn on_send_addr(
        &mut self,
        source: SocketAddr,
        destination: SocketAddr,
        events: &mut Vec<PeerEvent>,
    ) {
        if self.state != PeerState::Connected
            || (self.sending_to == Some(destination) && self.sending_from == Some(source))
        {
            return;
        }
        if self.sending_to.is_some() {
            self.restart_estimate();
        }
        self.sending_to = Some(destination);
        self.sending_from = Some(source);
        if self.relay == Some(source) {
            // the nominated pair runs through our allocation: four bytes of
            // channel framing per packet from here instead of thirty-six
            if let Some(turn) = self.turn.as_mut() {
                turn.bind_channel(destination);
            }
        }
        events.push(PeerEvent::Ice(IceEvent::PairChanged {
            relayed: self.sending_over_relay(),
        }));
        if !self.sending_over_relay() && is_this_machine(destination.ip()) {
            events.push(PeerEvent::SameMachine);
        }
    }

    /// Another pair is another path, and what the last one carried says nothing
    /// about it.
    fn restart_estimate(&mut self) {
        if let Some(path) = self.estimate.as_mut() {
            *path = PathEstimate::new(Instant::now(), START_BPS);
            self.rtc.bwe().reset(Bitrate::bps(u64::from(START_BPS)));
        }
    }

    /// Queue one record for a channel. Never blocks and never writes straight
    /// through: [`poll`](Self::poll) drains the queue so one refusal cannot
    /// stall the caller.
    pub fn write_channel(&mut self, channel: Channel, binary: bool, data: Vec<u8>) {
        let mut events = Vec::new();
        self.out.push(channel, binary, data, &mut events);
        self.pending_events.extend(events);
    }

    /// Bytes queued for the transport and not yet taken by it.
    pub fn queued_bytes(&self) -> usize {
        self.out.bytes
    }

    /// One turn: everything that has arrived, then everything that is due,
    /// appending what it learned to `events`. It never waits on the socket: a
    /// peer with nothing to read would hold up the session's others, and Windows
    /// rounds a read timeout up to its 15.6 ms clock tick. `wait` is how long to
    /// sleep afterwards when nothing is due sooner.
    pub fn poll(
        &mut self,
        now: Instant,
        wait: Duration,
        events: &mut Vec<PeerEvent>,
    ) -> Result<()> {
        events.extend(self.pending_events.drain(..));
        self.receive(events)?;
        self.drain_out(events);
        self.send_stun(now);
        self.tend_relay(now);
        self.send_turn(now);
        if let Some(path) = self.estimate.as_mut() {
            path.tick(now);
        }
        let deadline = self.run_due(now, events)?;
        if self.state == PeerState::Closed || wait.is_zero() {
            return Ok(());
        }

        // a stun retransmit, and the allocation's refreshes and retransmits,
        // are timers str0m does not know about
        let deadline = self
            .stun
            .as_ref()
            .and_then(Binding::deadline)
            .into_iter()
            .chain(self.turn.as_ref().and_then(Allocation::deadline))
            .chain(self.race.as_ref().and_then(Race::deadline))
            .fold(deadline, Instant::min);
        std::thread::sleep(deadline.saturating_duration_since(Instant::now()).min(wait));
        Ok(())
    }

    /// Every timeout str0m has due, and when the next one is.
    ///
    /// str0m does not packetise on `write`: a write is queued per media and ONE
    /// queued write per media is packetised by each `handle_input(Timeout)`,
    /// never by `poll_output`. A queue past 100 (512 since str0m 0.25) is
    /// refused as "Consecutive calls to write() without poll_output() in
    /// between" — the wording is about polling, the rule is about timeouts.
    /// Audio arrives at 100 frames a second and this ran one timeout per call,
    /// so the audio queue grew until every write was refused (B4A, 2026-09-24).
    /// So another audio frame is another timeout, and so is each packet the
    /// pacer has let go.
    fn run_due(&mut self, turn: Instant, events: &mut Vec<PeerEvent>) -> Result<Instant> {
        let entered = Instant::now();
        let mut deadline = turn;
        for _ in 0..MOST_TIMEOUTS_A_TURN {
            let now = turn + entered.elapsed();
            self.rtc
                .handle_input(Input::Timeout(now))
                .context("handle_input timeout")?;
            deadline = self.drain(now, events)?;
            #[cfg(feature = "audio-opus")]
            let wrote_audio = self.drain_audio(now);
            #[cfg(not(feature = "audio-opus"))]
            let wrote_audio = false;
            if !wrote_audio && deadline > now + SOON {
                break;
            }
        }
        Ok(deadline)
    }

    /// Everything str0m answers one input with, and when it wants the next. Every
    /// input is drained before another: one on top of an undrained one loses the
    /// packets of the first.
    fn drain(&mut self, now: Instant, events: &mut Vec<PeerEvent>) -> Result<Instant> {
        loop {
            match self.rtc.poll_output().context("poll_output")? {
                Output::Timeout(t) => return Ok(t),
                Output::Transmit(t) => {
                    let destination = t.destination;
                    // RFC 7983's demultiplexer: 0..=3 is STUN, which goes to
                    // every pair still being checked. Everything above it —
                    // DTLS, SRTP, SCTP — goes only to the pair ICE nominated,
                    // which is what makes its destination a pair report.
                    let nominated = t.contents.first().is_some_and(|first| *first > 3);
                    let sent = if self.relay.is_some_and(|relay| relay == t.source) {
                        self.send_relayed(destination, &t.contents, events)
                    } else {
                        send_datagram(&self.socket, &mut self.stats, &t.contents, destination)
                            .then_some(t.contents.len())
                    };
                    let Some(len) = sent else {
                        continue;
                    };
                    self.pacer.record_sent(now, len);
                    if nominated {
                        self.on_send_addr(t.source, destination, events);
                    }
                }
                Output::Event(e) => self.handle_event(e, events),
            }
        }
    }

    /// Every datagram already on the socket. It is non-blocking only while it
    /// is read: a send that finds the buffer full waits for it, not fails.
    fn receive(&mut self, events: &mut Vec<PeerEvent>) -> Result<()> {
        self.socket.set_nonblocking(true).context("set_nonblocking")?;
        let mut received = Ok(());
        for _ in 0..MOST_DATAGRAMS_A_TURN {
            let (n, source) = match self.socket.recv_from(&mut self.buf) {
                Ok(datagram) => datagram,
                // Windows reports an ICMP port-unreachable from a *previous*
                // send on the next receive: routine while ICE is still probing,
                // never fatal, and what is behind it still counts.
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => continue,
                Err(_) => break,
            };
            received = self.on_datagram(n, source, events);
            if received.is_err() {
                break;
            }
        }
        self.socket.set_nonblocking(false).context("set_nonblocking")?;
        received
    }

    fn on_datagram(
        &mut self,
        n: usize,
        source: SocketAddr,
        events: &mut Vec<PeerEvent>,
    ) -> Result<()> {
        let now = Instant::now();
        if self.is_server(source) {
            self.on_server_datagram(n, source, events)?;
        } else {
            match self.buf[..n].try_into() {
                Ok(contents) => {
                    self.stats.datagrams_received += 1;
                    self.rtc
                        .handle_input(Input::Receive(
                            now,
                            Receive {
                                proto: Protocol::Udp,
                                source,
                                destination: self.local_addr,
                                contents,
                            },
                        ))
                        .context("handle_input receive")?;
                }
                // the socket takes whatever reaches its port, and a packet
                // nothing here can demultiplex never reached the association.
                Err(error) => drop_datagram(&mut self.stats, error, events),
            }
        }
        self.drain(now, events).map(drop)
    }

    /// Mark the peer closed. str0m 0.26.0's `disconnect` only sets its state:
    /// no DTLS close and no RTCP BYE go out, and the session drops the peer
    /// straight after.
    pub fn disconnect(&mut self) {
        self.rtc.disconnect();
    }

    /// Whether this peer holds a live relayed address: its own `typ relay`
    /// candidate has been, or is about to be, trickled to the viewer.
    #[cfg(test)]
    pub fn holds_relay(&self) -> bool {
        self.relay.is_some() && self.turn.is_some()
    }

    /// A datagram from `source` is the STUN or TURN server's, never the
    /// viewer's: any address the relay was raced on is the relay's. The STUN
    /// and TURN servers may resolve to one address, so what it is for is
    /// settled by its contents in [`on_server_datagram`](Self::on_server_datagram).
    fn is_server(&self, source: SocketAddr) -> bool {
        self.stun.as_ref().is_some_and(|b| b.server() == source)
            || self.turn.as_ref().is_some_and(|t| t.server() == source)
            || self.race.as_ref().is_some_and(|race| race.contains(source))
    }

    /// One datagram from a server: the binding's answer, the allocation's,
    /// or the race's. A raced address that is not the allocation's is
    /// never handed to the allocation, which would take a stray ChannelData
    /// for the viewer's media.
    fn on_server_datagram(
        &mut self,
        len: usize,
        source: SocketAddr,
        events: &mut Vec<PeerEvent>,
    ) -> Result<()> {
        if self.stun.as_ref().is_some_and(|b| b.server() == source)
            && self.on_stun_datagram(len)
        {
            return Ok(());
        }
        if self.turn.as_ref().is_some_and(|t| t.server() == source) {
            return self.on_turn_datagram(len, events);
        }
        if self.race.as_ref().is_some_and(|race| race.contains(source)) {
            self.on_race_datagram(len, source);
            return Ok(());
        }
        drop_datagram(&mut self.stats, "not an answer to this peer's stun binding", events);
        Ok(())
    }

    /// The STUN request that is due, from this peer's own socket.
    fn send_stun(&mut self, now: Instant) {
        let Some(binding) = self.stun.as_mut() else {
            return;
        };
        match binding.poll(now) {
            Some(stun::Step::Send(request)) => {
                send_datagram(&self.socket, &mut self.stats, &request, binding.server());
            }
            Some(stun::Step::GaveUp) => {
                ::log::info!("swoop: the stun server never answered; no server-reflexive candidate")
            }
            None => {}
        }
    }

    /// A datagram from the STUN server, which never reaches str0m: its parser
    /// refuses a binding answer without MESSAGE-INTEGRITY, and its agent one to
    /// a transaction it did not start. `false` when it was not the binding's.
    fn on_stun_datagram(&mut self, len: usize) -> bool {
        let Some(binding) = self.stun.as_mut() else {
            return false;
        };
        match binding.on_datagram(&self.buf[..len]) {
            stun::Reply::Mapped(mapped) if mapped == self.local_addr => ::log::info!(
                "swoop: no nat between this peer and the stun server; the host candidate is the public one"
            ),
            stun::Reply::Mapped(mapped) => {
                let added = Candidate::server_reflexive(
                    mapped,
                    self.local_addr,
                    ice_policy::LOCAL_TRANSPORT,
                )
                .map_err(|e| anyhow!("{e}"))
                .and_then(|candidate| self.add_local_candidate(candidate));
                match added {
                    Ok(()) => ::log::info!("swoop: server-reflexive candidate gathered"),
                    Err(e) => ::log::warn!("swoop: no server-reflexive candidate: {e}"),
                }
            }
            stun::Reply::Unusable => ::log::info!(
                "swoop: the stun server's answer held no ipv4 mapping; no server-reflexive candidate"
            ),
            stun::Reply::Repeat => {}
            stun::Reply::Foreign => return false,
        }
        true
    }

    /// The race's requests that are due, every address's from this peer's
    /// own socket, an address that went quiet after its challenge, and a
    /// round that came to nothing.
    fn tend_relay(&mut self, now: Instant) {
        let Some(race) = self.race.as_mut() else {
            return;
        };
        for round in race.poll(now) {
            match round {
                turn::Round::Send { to, request } => {
                    send_datagram(&self.socket, &mut self.stats, &request, to);
                }
                turn::Round::Quiet(addr) => ::log::info!(
                    "swoop: the relay answered on {addr} and then went quiet; \
                     allocating on the next address that answered, if any"
                ),
                turn::Round::Unanswered { retry_in } => relay_unanswered(retry_in),
            }
        }
    }

    /// A datagram from one of the relay's raced addresses. The race hands
    /// over the first allocation one grants, and gives back a grant that
    /// comes after that; anything else from them — a challenge, silence, a
    /// refusal while another may answer, a late answer — is the race's and
    /// goes nowhere, uncounted, since a healthy session draws a late answer
    /// or two.
    fn on_race_datagram(&mut self, len: usize, source: SocketAddr) {
        let Some(race) = self.race.as_mut() else {
            return;
        };
        match race.on_datagram(source, &self.buf[..len], Instant::now()) {
            Some(turn::Answer::Allocated(allocation, after)) => {
                ::log::info!(
                    "swoop: the relay allocated on {source}, {} ms after it was asked",
                    after.as_millis()
                );
                let relayed = allocation.relayed_addr();
                self.turn = Some(*allocation);
                if let Some(relayed) = relayed {
                    self.on_relay_allocated(relayed);
                }
            }
            Some(turn::Answer::Release(release)) => {
                ::log::info!(
                    "swoop: the relay granted {source} after it was given up on; giving it back"
                );
                send_datagram(&self.socket, &mut self.stats, &release, source);
            }
            Some(turn::Answer::Mismatch(addr)) => ::log::info!(
                "swoop: the relay already holds an allocation for this socket on {addr}; \
                 not asking there again"
            ),
            Some(turn::Answer::Refused(failure)) => self.on_relay_never_allocated(failure),
            None => {}
        }
    }

    /// The allocation's requests that are due — refreshes, permissions,
    /// channel bindings, retransmits — from
    /// this peer's own socket, and what it gave up on.
    fn send_turn(&mut self, now: Instant) {
        let Some(turn) = self.turn.as_mut() else {
            return;
        };
        let server = turn.server();
        for step in turn.poll(now) {
            match step {
                turn::Step::Send(request) => {
                    send_datagram(&self.socket, &mut self.stats, &request, server);
                }
                turn::Step::Failed(failure) => self.on_relay_lost(failure),
                turn::Step::Dropped { peer, failure } => permission_dropped(peer, failure),
            }
        }
    }

    /// A datagram from the TURN server. The allocation's own traffic stops
    /// here; what the server relayed from the viewer goes to str0m as a
    /// receive at the relayed address, which is the local candidate it is
    /// addressed to.
    fn on_turn_datagram(&mut self, len: usize, events: &mut Vec<PeerEvent>) -> Result<()> {
        let Self {
            turn, buf, rtc, relay, stats, ..
        } = self;
        let Some(turn) = turn.as_mut() else {
            return Ok(());
        };
        let failure = match turn.on_datagram(&buf[..len]) {
            turn::Event::Relayed { peer, payload } => {
                let Some(destination) = *relay else {
                    return Ok(());
                };
                stats.datagrams_received += 1;
                match payload.try_into() {
                    Ok(contents) => rtc
                        .handle_input(Input::Receive(
                            Instant::now(),
                            Receive {
                                proto: Protocol::Udp,
                                source: peer,
                                destination,
                                contents,
                            },
                        ))
                        .context("handle_input relayed receive")?,
                    Err(error) => drop_datagram(stats, error, events),
                }
                return Ok(());
            }
            turn::Event::Failed(failure) => Some(failure),
            turn::Event::Dropped { peer, failure } => {
                permission_dropped(peer, failure);
                None
            }
            // the race hands the allocation over already granted
            turn::Event::Allocated { .. } | turn::Event::Consumed => None,
            turn::Event::Foreign => {
                drop_datagram(stats, "not the relay's", events);
                None
            }
        };
        if let Some(failure) = failure {
            self.on_relay_lost(failure);
        }
        Ok(())
    }

    /// The server granted a relayed address: it becomes this peer's relay
    /// candidate, trickled to the viewer like the server-reflexive one.
    fn on_relay_allocated(&mut self, relayed: SocketAddr) {
        let added = Candidate::relayed(relayed, self.local_addr, ice_policy::LOCAL_TRANSPORT)
            .map_err(|e| anyhow!("{e}"))
            .and_then(|candidate| self.add_local_candidate(candidate));
        match added {
            Ok(()) => {
                self.relay = Some(relayed);
                ::log::info!("swoop: relay candidate gathered");
            }
            Err(e) => ::log::warn!("swoop: no relay candidate: {e}"),
        }
    }

    /// The allocation is over: the candidate is taken out of ICE, so a pair
    /// on it is given up and a restart does not pair it again, and the
    /// allocation goes so that nothing more is sent from the dead address
    /// (`send_relayed` drops what str0m still hands it). What is said here is
    /// why, for the operator reading a session that never got a relay.
    fn on_relay_lost(&mut self, failure: turn::Failure) {
        let Some(relayed) = self.relay else {
            return self.on_relay_never_allocated(failure);
        };
        self.turn = None;
        if let Ok(candidate) =
            Candidate::relayed(relayed, self.local_addr, ice_policy::LOCAL_TRANSPORT)
        {
            self.rtc.direct_api().invalidate_candidate(&candidate);
        }
        ::log::warn!("swoop: the relay allocation is lost ({failure:?})");
    }

    /// The allocation failed before there was a relay, or the race ended on
    /// the server's refusal: every address again later, or nothing when the
    /// server refused.
    fn on_relay_never_allocated(&mut self, failure: turn::Failure) {
        self.turn = None;
        let outcome = self
            .race
            .as_mut()
            .map_or(turn::Outcome::GiveUp, |race| race.on_failed(Instant::now(), failure));
        match (failure, outcome) {
            (turn::Failure::Unanswered(_), turn::Outcome::RetryIn(wait)) => relay_unanswered(wait),
            (turn::Failure::Refused { method, code }, _) => ::log::warn!(
                "swoop: the relay refused the {method:?} with {code}; no relay candidate"
            ),
            (failure, _) => ::log::warn!("swoop: no relay candidate ({failure:?})"),
        }
    }

    /// One of str0m's transmits from the relayed address: framed for the
    /// server, which forwards it to `peer`. The bytes put on the wire, or
    /// `None` when nothing was — no permission for the peer yet, in which
    /// case one is asked for and the retransmit gets through, or no
    /// allocation any more, in which case it is dropped: sent from the host
    /// socket instead it would reach a direct peer with the relay's identity.
    fn send_relayed(
        &mut self,
        peer: SocketAddr,
        contents: &[u8],
        events: &mut Vec<PeerEvent>,
    ) -> Option<usize> {
        let Some(turn) = self.turn.as_mut() else {
            drop_datagram(&mut self.stats, "the relay allocation is gone", events);
            return None;
        };
        match turn.wrap(peer, contents) {
            Some(framed) => {
                send_datagram(&self.socket, &mut self.stats, &framed, turn.server())
                    .then_some(framed.len())
            }
            // str0m pairs the relay candidate with every candidate the viewer
            // offered, its LAN and VPN ones too, and no relay reaches those:
            // a check on such a pair is one that cannot work, not a fault, so
            // it goes nowhere without a word (B4A, 2026-12-06: a relay-prflx
            // pair to 192.168.88.10 on every same-LAN session)
            None if !turn::reaches(peer.ip()) => None,
            None => {
                if !turn.permit(peer.ip()) {
                    drop_datagram(&mut self.stats, "the relay allocation is over", events);
                }
                None
            }
        }
    }

    fn drain_out(&mut self, events: &mut Vec<PeerEvent>) {
        let Self {
            out,
            rtc,
            channels,
            closed_channels,
            ..
        } = self;
        out.drain(events, |channel, binary, data| {
            let Some(id) = channels
                .iter()
                .find(|(_, c)| *c == channel)
                .map(|(id, _)| *id)
            else {
                return if closed_channels.contains(&channel) {
                    WriteOutcome::Closed
                } else {
                    WriteOutcome::NotOpen
                };
            };
            let Some(mut ch) = rtc.channel(id) else {
                return WriteOutcome::NotOpen;
            };
            match ch.write(binary, data) {
                Ok(true) => WriteOutcome::Accepted,
                Ok(false) => WriteOutcome::NoRoom,
                Err(_) => WriteOutcome::NotOpen,
            }
        });
    }

    fn handle_event(&mut self, event: Event, events: &mut Vec<PeerEvent>) {
        match event {
            Event::Connected => {
                self.state = PeerState::Connected;
                self.keep_for_resends();
                events.push(PeerEvent::Connected);
            }
            // ICE reached a pair. `Completed` restates it once gathering is
            // over, and either one re-arms the policy's promotion timer against
            // whatever pair is now carrying the packets.
            Event::IceConnectionStateChange(
                IceConnectionState::Connected | IceConnectionState::Completed,
            ) => events.push(PeerEvent::Ice(IceEvent::Connected {
                relayed: self.sending_over_relay(),
            })),
            // Not the viewer leaving: the path went quiet. The policy asks for
            // the ICE restart that brings it back — the browser's re-offer goes
            // through `accept_offer` on this same peer — and the session bounds
            // how long it waits.
            Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                events.push(PeerEvent::Ice(IceEvent::Disconnected))
            }
            // the first negotiation, or a restart: str0m clears the pairs and
            // the remote candidates, and an ice agent with no remote candidate
            // checks for good without ever saying `disconnected`, so the policy
            // bounds it (TEC-A4D, 2026-11-10).
            Event::IceConnectionStateChange(IceConnectionState::Checking) => {
                events.push(PeerEvent::Ice(IceEvent::Checking))
            }
            // The viewer's end closed DTLS or SCTP. Nothing comes back from that.
            Event::Closed => {
                self.state = PeerState::Closed;
                events.push(PeerEvent::Closed);
            }
            Event::MediaAdded(m) => self.on_media_added(&m),
            Event::ChannelOpen(id, label) => match channel_from_label(&label) {
                Some(channel) => {
                    self.channels.push((id, channel));
                    self.closed_channels.retain(|c| *c != channel);
                    events.push(PeerEvent::ChannelOpen(channel));
                }
                None => {
                    // PROTOCOL §3: the host refuses any label that is not one
                    // of the five, and never creates a channel itself.
                    self.stats.channels_refused += 1;
                    events.push(PeerEvent::ChannelRefused(label));
                }
            },
            Event::ChannelClose(id) => {
                if let Some(pos) = self.channels.iter().position(|(c, _)| *c == id) {
                    let (_, channel) = self.channels.remove(pos);
                    self.closed_channels.push(channel);
                    events.push(PeerEvent::ChannelClose(channel));
                }
            }
            Event::ChannelData(d) => {
                if let Some((_, channel)) = self.channels.iter().find(|(id, _)| *id == d.id) {
                    events.push(PeerEvent::ChannelData {
                        channel: *channel,
                        binary: d.binary,
                        data: d.data,
                    });
                }
            }
            Event::MediaEgressStats(egress) if Some(egress.mid) == self.mid => {
                self.stats.video_egress = VideoEgress::from_stats(&egress);
            }
            Event::KeyframeRequest(_) => {
                self.gate.hole();
                self.stats.keyframe_requests += 1;
                events.push(PeerEvent::KeyframeRequest);
            }
            Event::EgressBitrateEstimate(BweKind::Twcc { estimate, .. }) => {
                if let Some(path) = self.estimate.as_mut() {
                    path.estimated(estimate.as_u64());
                }
            }
            Event::RawPacket(packet) => self.count(*packet),
            _ => {}
        }
    }

    /// A packet as str0m sent it, or a report as the viewer did.
    fn count(&mut self, packet: RawPacket) {
        let Some(path) = self.estimate.as_mut() else {
            return;
        };
        let now = Instant::now();
        match packet {
            RawPacket::RtpTx(header, payload) => {
                #[cfg(feature = "audio-opus")]
                let sound = Some(header.payload_type) == self.audio.pt;
                #[cfg(not(feature = "audio-opus"))]
                let sound = false;
                if let Some(seq) = header.ext_vals.transport_cc {
                    let resend = !sound && Some(header.payload_type) != self.pt;
                    path.sent(now, seq, payload.len(), resend);
                }
            }
            RawPacket::RtcpRx(Rtcp::Twcc(report)) => {
                // one delta for each packet that arrived
                let arrived = report.delta.len();
                let restart = path.report(now, report.base_seq, report.status_count, arrived);
                if let Some(bps) = restart {
                    self.rtc.bwe().reset(Bitrate::bps(bps));
                }
            }
            _ => {}
        }
    }

    fn keep_for_resends(&mut self) {
        let (Some(mid), Some(_)) = (self.mid, self.estimate.as_ref()) else {
            return;
        };
        if let Some(stream) = self.rtc.direct_api().stream_tx_by_mid(mid, None) {
            stream.set_rtx_cache(RESEND_PACKETS, RESEND_FOR, Some(RESEND_SHARE));
        }
    }

    /// One negotiated m-line. §3 has two: the picture, and — behind
    /// `audio-opus` — the audio track, which keeps its own mid and payload
    /// type so neither can overwrite the other's.
    fn on_media_added(&mut self, m: &MediaAdded) {
        if m.kind == MediaKind::Audio {
            #[cfg(feature = "audio-opus")]
            {
                self.audio.mid = Some(m.mid);
                self.audio.pt = self.resolve_pt(m.mid, Str0mCodec::Opus);
                if self.audio.pt.is_none() {
                    ::log::error!("no opus payload type on the audio mid {}", m.mid);
                }
            }
            // Without the feature there is no Opus in the answer, so an audio
            // m-line the browser offered was rejected and carries nothing.
            return;
        }
        self.mid = Some(m.mid);
        let want = match self.codec {
            Codec::H264 => Str0mCodec::H264,
            Codec::H265 => Str0mCodec::H265,
        };
        self.pt = self.resolve_pt(m.mid, want);
        if self.pt.is_none() {
            ::log::error!(
                "no payload type on mid {} matched the negotiated codec {:?}",
                m.mid,
                self.codec
            );
        }
    }

    /// Resolve the payload type for one codec on a negotiated m-line.
    ///
    /// Matching is on the codec alone. `PayloadParams::resend()` is *not* an
    /// "is this an RTX parameter" test despite how it reads — str0m stores the
    /// repairing RTX payload type there, so it is `Some` for every real video
    /// codec that has RTX. An RTX entry identifies itself by its own
    /// `spec().codec`.
    fn resolve_pt(&mut self, mid: Mid, want: Str0mCodec) -> Option<Pt> {
        self.rtc
            .writer(mid)?
            .payload_params()
            .find(|p| p.spec().codec == want)
            .map(|p| p.pt())
    }

    /// Hand this peer the viewer's audio. Each viewer gets its own track, so
    /// one viewer draining slowly cannot take another's audio with it.
    #[cfg(feature = "audio-opus")]
    pub fn set_audio_source(&mut self, track: crate::audio::AudioTrack) {
        self.audio.track = Some(track);
    }

    /// Write whatever audio is waiting. Straight to str0m, never through the
    /// pacer — see the module doc.
    #[cfg(feature = "audio-opus")]
    /// Write ONE queued audio frame, and say whether it did: the caller runs
    /// a `poll_output` round between writes, which is the transport's rule.
    fn drain_audio(&mut self, now: Instant) -> bool {
        if self.state != PeerState::Connected {
            return false;
        }
        let (Some(mid), Some(pt), Some(track)) =
            (self.audio.mid, self.audio.pt, self.audio.track.clone())
        else {
            return false;
        };
        let Some(packet) = track.try_recv() else {
            return false;
        };
        let Some(writer) = self.rtc.writer(mid) else {
            return false;
        };
        // The capture clock's own timestamp, contiguous across every
        // device gap because `audio::opus::Timeline` filled the holes.
        let time = MediaTime::new(packet.rtp_48k, str0m::media::Frequency::FORTY_EIGHT_KHZ);
        if let Err(e) = writer.write(pt, now, time, packet.payload.as_slice()) {
            // One bad write is not a dead session: the next frame is 10 ms
            // away and the timeline does not depend on this one landing.
            ::log::warn!("swoop: audio frame at {} not written: {e}", packet.rtp_48k);
            return false;
        }
        self.stats.audio_packets_written += 1;
        true
    }

    /// The pacer's verdict on one frame. A refused one is a hole in this
    /// peer's reference chain, so the gate holds every delta after it.
    fn admit(&mut self, now: Instant, frame: &EncodedFrame) -> bool {
        if self.pacer.admit(now, frame.data.len(), frame.is_irap) == Admission::DropOverBudget {
            self.gate.hole();
            self.pending_events.push_back(PeerEvent::FrameDropped {
                frame_id: frame.frame_id,
                bytes: frame.data.len(),
            });
            return false;
        }
        true
    }

    /// 90 kHz media time for one frame, from the capture clock the front half
    /// stamped it with — not from send time, which would fold this thread's
    /// scheduling into the receiver's jitter estimate.
    fn rtp_timestamp_90k(&mut self, captured_qpc: i64) -> u64 {
        let base = *self.rtp_base_qpc.get_or_insert(captured_qpc);
        let ticks = i128::from(captured_qpc.saturating_sub(base)).max(0);
        (ticks * 90_000 / i128::from(self.qpc_hz)) as u64
    }
}

impl VideoSink for RtcPeer {
    fn send(&mut self, frame: &EncodedFrame) -> Result<()> {
        if self.state != PeerState::Connected {
            return Ok(());
        }
        let (Some(mid), Some(pt)) = (self.mid, self.pt) else {
            return Ok(());
        };
        let now = Instant::now();
        // an estimated path was asked for room before this frame was encoded
        if self.estimate.is_none() && !self.admit(now, frame) {
            return Ok(());
        }

        let rtp = self.rtp_timestamp_90k(frame.captured_qpc);
        let written = self
            .rtc
            .writer(mid)
            .ok_or_else(|| anyhow!("no writer for mid {mid}"))
            .and_then(|writer| {
                writer
                    .playout_delay(
                        MediaTime::from_hundredths(PLAYOUT_DELAY_MIN_MS / 10),
                        MediaTime::from_hundredths(PLAYOUT_DELAY_MAX_MS / 10),
                    )
                    .write(pt, now, MediaTime::from_90khz(rtp), frame.data.as_slice())
                    .map_err(|e| anyhow!("write frame {}: {e}", frame.frame_id))
            });
        if let Err(e) = written {
            self.gate.hole();
            return Err(e);
        }

        self.last_rtp_90k = Some(rtp as u32);
        self.stats.frames_written += 1;
        if frame.is_irap && !self.gate.irap_sent {
            self.pending_events.push_back(PeerEvent::FirstKeyframe {
                bytes: frame.data.len(),
                rtp_90k: rtp as u32,
            });
        }
        self.gate.written(frame.is_irap);
        Ok(())
    }

    fn wants_irap(&self) -> bool {
        self.gate.wants_irap()
    }
}

/// The five labels of PROTOCOL §3. Spelled here rather than derived from
/// serde so the transport does not have to serialize an enum to write a
/// header; the test below pins the two spellings together.
fn channel_label(channel: Channel) -> &'static str {
    match channel {
        Channel::SwoopInput => "swoop-input",
        Channel::SwoopCursor => "swoop-cursor",
        Channel::SwoopControl => "swoop-control",
        Channel::SwoopFeedback => "swoop-feedback",
        Channel::SwoopMeta => "swoop-meta",
    }
}

fn channel_from_label(label: &str) -> Option<Channel> {
    [
        Channel::SwoopInput,
        Channel::SwoopCursor,
        Channel::SwoopControl,
        Channel::SwoopFeedback,
        Channel::SwoopMeta,
    ]
    .into_iter()
    .find(|c| channel_label(*c) == label)
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_this_machines_own_addresses_are_this_machine() {
        let ip = |s: &str| s.parse::<std::net::IpAddr>().expect("ip");
        assert!(super::is_this_machine(ip("127.0.0.1")));
        assert!(!super::is_this_machine(ip("0.0.0.0")), "binds, but is no one's address");
        // TEST-NET-1, for documentation only: never anyone's address
        assert!(!super::is_this_machine(ip("192.0.2.1")));
        // the address this machine sends to the world from, when it has a route
        let probe = std::net::UdpSocket::bind("0.0.0.0:0").expect("bind");
        if probe.connect("192.0.2.1:9").is_ok() {
            let own = probe.local_addr().expect("local addr").ip();
            assert!(super::is_this_machine(own), "{own} is this machine's");
        }
    }

    #[test]
    fn a_refused_send_is_counted_and_survived() {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").expect("bind");
        let mut stats = super::PeerStats::default();
        // an address family the socket does not carry: refused synchronously
        let unreachable: std::net::SocketAddr = "[::1]:9".parse().expect("addr");
        assert!(!super::send_datagram(&socket, &mut stats, b"", unreachable));
        assert_eq!(stats.datagrams_send_failed, 1);
        assert_eq!(stats.datagrams_sent, 0);
        // and a reachable one still counts as sent
        let reachable = socket.local_addr().expect("local");
        assert!(super::send_datagram(&socket, &mut stats, b"", reachable));
        assert_eq!(stats.datagrams_sent, 1);
    }

    use super::*;

    fn events() -> Vec<PeerEvent> {
        Vec::new()
    }

    fn loopback_config() -> PeerConfig {
        PeerConfig {
            bind_addr: "127.0.0.1:0".parse().expect("a literal address"),
            codec: Codec::H264,
            fps: 60,
            bitrate_bps: 20_000_000,
            qpc_hz: 10_000_000,
            enable_bwe: false,
            stun_server: None,
            turn_server: None,
        }
    }

    fn loopback_peer() -> RtcPeer {
        RtcPeer::bind(loopback_config()).expect("bind on loopback")
    }

    fn frame(frame_id: u64, bytes: usize, is_irap: bool) -> EncodedFrame {
        EncodedFrame {
            data: vec![0; bytes],
            is_irap,
            codec: Codec::H264,
            width: 1920,
            height: 1080,
            frame_id,
            captured_qpc: 0,
            encoded_qpc: 0,
        }
    }

    /// The smear on TEC-B4A, 2026-10-13: a delta the pacer refused left a hole
    /// Chrome cannot see, and the deltas behind it went out anyway.
    #[test]
    fn a_refused_delta_holds_every_later_delta_until_an_irap() {
        let mut peer = loopback_peer();
        let now = Instant::now();
        assert!(peer.admit(now, &frame(0, 1_000, true)));
        peer.gate.written(true);
        assert!(!peer.wants_irap(), "streaming");

        // far more than the bucket holds at 20 mbps
        assert!(!peer.admit(now, &frame(1, 10_000_000, false)));
        assert!(peer.wants_irap(), "a refused delta is a hole");
        assert!(matches!(
            peer.pending_events.pop_back(),
            Some(PeerEvent::FrameDropped { frame_id: 1, .. })
        ));

        // a later delta that would fit changes nothing; only an irap closes it
        peer.gate.written(false);
        assert!(peer.wants_irap());
        peer.gate.written(true);
        assert!(!peer.wants_irap());
    }

    #[test]
    fn a_viewer_that_lost_its_place_is_held_like_a_pli() {
        let mut peer = loopback_peer();
        peer.gate.written(true);
        peer.hold_for_irap();
        assert!(peer.wants_irap());
        peer.gate.written(true);
        assert!(!peer.wants_irap());
    }

    /// A loopback peer that asks a fake STUN server, that server, and the
    /// request the peer's first poll sent it.
    fn asking_a_fake_stun_server() -> (RtcPeer, UdpSocket, Vec<u8>) {
        let server = UdpSocket::bind("127.0.0.1:0").expect("bind a fake stun server");
        server
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("read timeout");
        let mut peer = RtcPeer::bind(PeerConfig {
            stun_server: Some(server.local_addr().expect("server address")),
            ..loopback_config()
        })
        .expect("bind on loopback");
        peer.poll(Instant::now(), Duration::from_millis(1), &mut events())
            .expect("poll");
        let mut buf = [0u8; 64];
        let (n, from) = server.recv_from(&mut buf).expect("the first poll asks");
        assert_eq!(from, peer.local_addr(), "asked from the peer's own socket");
        (peer, server, buf[..n].to_vec())
    }

    /// Ten turns, more than the datagrams any test here queues: each poll
    /// reads one, and a candidate surfaces on the poll after its answer.
    fn local_candidates_over_ten_polls(peer: &mut RtcPeer) -> Vec<String> {
        let mut ev = events();
        for _ in 0..10 {
            peer.poll(Instant::now(), Duration::from_millis(20), &mut ev)
                .expect("poll");
        }
        ev.into_iter()
            .filter_map(|event| match event {
                PeerEvent::LocalCandidate(candidate) => Some(candidate),
                _ => None,
            })
            .collect()
    }

    /// What the session reads to hold feature records back: every byte waiting
    /// for the transport, here a record whose channel is not open yet.
    #[test]
    fn queued_bytes_counts_what_waits_for_the_transport() {
        let mut peer = loopback_peer();
        assert_eq!(peer.queued_bytes(), 0);
        peer.write_channel(Channel::SwoopControl, false, vec![0u8; 1000]);
        peer.write_channel(Channel::SwoopMeta, true, vec![0u8; 24]);
        assert_eq!(peer.queued_bytes(), 1024);
    }

    /// A lost pair is an edge the policy waits out, so the peer stays; a closed
    /// association is the viewer's end having gone, and the peer goes with it.
    #[test]
    fn a_lost_ice_pair_holds_the_peer_and_a_closed_association_ends_it() {
        let mut peer = loopback_peer();
        let mut ev = events();
        peer.handle_event(
            Event::IceConnectionStateChange(IceConnectionState::Disconnected),
            &mut ev,
        );
        assert_eq!(ev, vec![PeerEvent::Ice(IceEvent::Disconnected)]);
        assert_ne!(peer.state(), PeerState::Closed);

        ev.clear();
        peer.handle_event(Event::Closed, &mut ev);
        assert_eq!(ev, vec![PeerEvent::Closed]);
        assert_eq!(peer.state(), PeerState::Closed);
    }

    /// Anything can reach the socket's port. A datagram nothing demultiplexes,
    /// and a stun header that does not parse, are counted and dropped, and the
    /// first is reported. Either one used to end the viewer.
    #[test]
    fn a_datagram_that_does_not_parse_is_counted_and_the_peer_lives_on() {
        let mut peer = loopback_peer();
        let stray = UdpSocket::bind("127.0.0.1:0").expect("bind a stray sender");
        stray
            .send_to(&[0xff, 0x00, 0x01], peer.local_addr())
            .expect("send");
        // byte 0 and the length say stun; the magic cookie does not.
        stray.send_to(&[0u8; 20], peer.local_addr()).expect("send");

        let mut ev = events();
        for _ in 0..2 {
            peer.poll(Instant::now(), Duration::from_millis(200), &mut ev)
                .expect("a stray datagram is not the peer's end");
        }
        assert_eq!(peer.stats().datagrams_dropped, 2);
        assert_ne!(peer.state(), PeerState::Closed);
        // the first poll also starts ice checking, which may come before either:
        // macos hands a datagram over a moment after it was sent
        ev.retain(|e| *e != PeerEvent::Ice(IceEvent::Checking));
        assert!(
            matches!(ev.as_slice(), [PeerEvent::DatagramDropped { dropped: 1, .. }]),
            "the first drop is reported and the second only counted: {ev:?}"
        );
    }

    /// The STUN server's answer, naming an address that is not the socket's,
    /// is one server-reflexive candidate on the trickle. Only an answer from
    /// the server to this binding counts: the same bytes from anywhere else go
    /// to str0m, which refuses them, and another transaction from the server
    /// is counted and dropped.
    #[test]
    fn the_stun_servers_answer_becomes_one_trickled_srflx_candidate() {
        let (mut peer, server, request) = asking_a_fake_stun_server();
        let answer = stun::success_for(&request, "192.0.2.1:32853".parse().expect("an address"));
        let stray = UdpSocket::bind("127.0.0.1:0").expect("bind a stray sender");
        stray.send_to(&answer, peer.local_addr()).expect("send");
        let mut other = answer.clone();
        other[19] ^= 0x01;
        server.send_to(&other, peer.local_addr()).expect("send");
        server.send_to(&answer, peer.local_addr()).expect("send");
        // a retransmit's answer, which is not a second candidate
        server.send_to(&answer, peer.local_addr()).expect("send");

        let candidates = local_candidates_over_ten_polls(&mut peer);
        assert_eq!(candidates.len(), 1, "{candidates:?}");
        assert!(
            candidates[0].contains(" 192.0.2.1 32853 typ srflx"),
            "{}",
            candidates[0]
        );
        assert_eq!(
            peer.stats().datagrams_dropped,
            2,
            "the stray and the other transaction"
        );
    }

    /// No NAT: the server sees the socket's own address, which the host
    /// candidate already is.
    #[test]
    fn a_mapping_that_is_the_sockets_own_address_is_no_candidate() {
        let (mut peer, server, request) = asking_a_fake_stun_server();
        let answer = stun::success_for(&request, peer.local_addr());
        server.send_to(&answer, peer.local_addr()).expect("send");

        assert_eq!(
            local_candidates_over_ten_polls(&mut peer),
            Vec::<String>::new()
        );
        assert_eq!(peer.stats().datagrams_dropped, 0);
    }

    // ------------------------------------------------------------ relay ---

    const FAKE_TURN_USER: &str = "1700000000:owlette";
    const FAKE_TURN_PASS: &str = "not-a-real-credential";

    /// A fake TURN server whose relayed address is public, as a real one's is
    /// (the client refuses to permit or bind anything else), and a loopback
    /// peer allocating on it.
    fn peer_allocating_on_a_fake_relay() -> (RtcPeer, turn::fake::FakeTurn) {
        let server = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.5:40000".parse().expect("an address"),
        );
        let peer = RtcPeer::bind(PeerConfig {
            turn_server: Some(TurnServer {
                addrs: vec![server.addr()],
                username: FAKE_TURN_USER.to_owned(),
                password: crate::bundle::Secret::for_tests(FAKE_TURN_PASS),
            }),
            ..loopback_config()
        })
        .expect("bind on loopback");
        (peer, server)
    }

    /// Polls the peer and pumps the server until the peer holds a relay or
    /// the turns run out, returning every candidate it trickled meanwhile.
    fn trickled_until_relayed(peer: &mut RtcPeer, server: &mut turn::fake::FakeTurn) -> Vec<String> {
        let mut ev = events();
        for _ in 0..40 {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            server.pump();
            if peer.holds_relay() {
                // one more turn drains the candidate event the allocation queued
                peer.poll(Instant::now(), Duration::from_millis(1), &mut ev)
                    .expect("poll");
                break;
            }
        }
        ev.into_iter()
            .filter_map(|event| match event {
                PeerEvent::LocalCandidate(candidate) => Some(candidate),
                _ => None,
            })
            .collect()
    }

    /// The allocation runs from the peer's own socket: the challenge, the
    /// signed retry, and the relayed address the server grants becomes the
    /// one `typ relay` candidate the viewer is told about. Dropping the peer
    /// gives the allocation back.
    #[test]
    fn the_fake_relays_allocation_becomes_one_trickled_relay_candidate() {
        let (mut peer, mut server) = peer_allocating_on_a_fake_relay();
        assert!(!peer.holds_relay());

        let candidates = trickled_until_relayed(&mut peer, &mut server);
        assert!(peer.holds_relay(), "the allocation never completed");
        assert_eq!(candidates.len(), 1, "{candidates:?}");
        assert!(
            candidates[0].contains(" 203.0.113.5 40000 typ relay"),
            "{}",
            candidates[0]
        );
        assert_eq!(peer.stats().datagrams_dropped, 0);

        drop(peer);
        // the release crosses the loopback after the drop, so one pump can run
        // before it lands: give it the same 40 turns of 5 ms the allocation gets
        for _ in 0..40 {
            server.pump();
            if server.released {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(server.released, "the peer did not give its allocation back");
    }

    /// str0m pairs the relay candidate with the viewer's LAN address too, and
    /// checks that pair: nothing a relay can carry, so it is not sent, asks
    /// for no permission, and is neither a drop nor a warning.
    #[test]
    fn a_check_toward_a_private_address_from_the_relay_is_not_a_drop() {
        let (mut peer, mut server) = peer_allocating_on_a_fake_relay();
        trickled_until_relayed(&mut peer, &mut server);
        let mut ev = events();
        let sent_before = peer.stats().datagrams_sent;
        assert_eq!(
            peer.send_relayed("192.168.88.10:50552".parse().expect("an address"), &[0x00; 20], &mut ev),
            None
        );
        assert_eq!(peer.stats().datagrams_dropped, 0);
        assert_eq!(peer.stats().datagrams_sent, sent_before);
        assert!(ev.is_empty(), "{ev:?}");
    }

    /// The allocation is lost under a live peer — a refresh refused once the
    /// credential's ttl has passed is the way it happens, which `alloc`'s own
    /// tests drive through the clock. From then on the peer holds no relay,
    /// and what str0m still hands it from the dead address is dropped and
    /// counted rather than sent from the host socket.
    #[test]
    fn a_lost_allocation_takes_the_relay_away_and_drops_what_was_for_it() {
        let (mut peer, mut server) = peer_allocating_on_a_fake_relay();
        trickled_until_relayed(&mut peer, &mut server);
        let relayed = server.relayed();
        assert!(peer.holds_relay());

        peer.on_relay_lost(turn::Failure::Refused {
            method: turn::Method::Refresh,
            code: 401,
        });
        assert!(!peer.holds_relay());

        let mut ev = events();
        let dropped_before = peer.stats().datagrams_dropped;
        let sent_before = peer.stats().datagrams_sent;
        assert_eq!(
            peer.send_relayed("198.51.100.7:50000".parse().expect("an address"), &[0x16; 40], &mut ev),
            None
        );
        assert_eq!(peer.stats().datagrams_dropped, dropped_before + 1);
        assert_eq!(peer.stats().datagrams_sent, sent_before);
        assert_eq!(peer.relay, Some(relayed), "the dead address stays known");
    }

    /// The relay's first address is a dead flow, as one in three fresh flows
    /// to Cloudflare's 3478 was from TEC-A4D on 2026-12-06: the peer asked
    /// every address at once from the same socket, so the one that answers
    /// gives it its relay in one round trip, with no wait on the silent one.
    #[test]
    fn a_silent_relay_address_gives_way_to_the_next_one() {
        let silent = UdpSocket::bind("127.0.0.1:0").expect("bind a silent server");
        silent.set_nonblocking(true).expect("nonblocking");
        let mut server = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.5:40000".parse().expect("an address"),
        );
        let mut peer = RtcPeer::bind(PeerConfig {
            turn_server: Some(TurnServer {
                addrs: vec![silent.local_addr().expect("address"), server.addr()],
                username: FAKE_TURN_USER.to_owned(),
                password: crate::bundle::Secret::for_tests(FAKE_TURN_PASS),
            }),
            ..loopback_config()
        })
        .expect("bind on loopback");

        let mut ev = events();
        let started = Instant::now();
        let give_up = started + Duration::from_secs(3);
        while !peer.holds_relay() && Instant::now() < give_up {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            server.pump();
        }
        let took = started.elapsed();
        assert!(peer.holds_relay(), "the answering address was never asked");
        // under the 2 s a sequential failover took, with room for a loaded runner
        assert!(took < Duration::from_millis(1_500), "the relay took {took:?}");
        let mut buf = [0u8; 1500];
        let (_, from) = silent
            .recv_from(&mut buf)
            .expect("the silent address was asked too");
        assert_eq!(from, peer.local_addr(), "asked from the peer's own socket");
        peer.poll(Instant::now(), Duration::from_millis(1), &mut ev)
            .expect("poll");
        assert!(
            ev.iter().any(|e| matches!(e, PeerEvent::LocalCandidate(c) if c.contains(" 203.0.113.5 40000 typ relay"))),
            "{ev:?}"
        );
    }

    /// The first address to answer its challenge lets nothing signed through
    /// after it, as a site firewall or dns proxy can do to a flow: about a
    /// second on, the peer allocates on the next address that answered its
    /// challenge, instead of waiting out the signed Allocate's 39.5 s.
    #[test]
    fn a_relay_address_quiet_after_its_challenge_gives_way_to_the_next_answered_one() {
        let mut quiet = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.5:40000".parse().expect("an address"),
        );
        quiet.quiet_after_challenge = true;
        let mut next = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.6:40000".parse().expect("an address"),
        );
        let mut peer = RtcPeer::bind(PeerConfig {
            turn_server: Some(TurnServer {
                addrs: vec![quiet.addr(), next.addr()],
                username: FAKE_TURN_USER.to_owned(),
                password: crate::bundle::Secret::for_tests(FAKE_TURN_PASS),
            }),
            ..loopback_config()
        })
        .expect("bind on loopback");

        let mut ev = events();
        let started = Instant::now();
        let give_up = started + Duration::from_secs(5);
        while !peer.holds_relay() && Instant::now() < give_up {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            quiet.pump();
            // the quiet address answers its challenge first, so it wins
            if started.elapsed() > Duration::from_millis(100) {
                next.pump();
            }
        }
        let took = started.elapsed();
        assert!(peer.holds_relay(), "never moved on from the quiet address");
        assert!(quiet.signed_requests > 0, "the quiet address never won");
        assert!(!quiet.allocated());
        assert_eq!(peer.turn.as_ref().map(Allocation::server), Some(next.addr()));
        // a second of silence, with room for a loaded runner, against 39.5 s
        assert!(took >= Duration::from_secs(1), "the relay took {took:?}");
        assert!(took < Duration::from_secs(3), "the relay took {took:?}");
        peer.poll(Instant::now(), Duration::from_millis(1), &mut ev)
            .expect("poll");
        assert!(
            ev.iter().any(|e| matches!(e, PeerEvent::LocalCandidate(c) if c.contains(" 203.0.113.6 40000 typ relay"))),
            "{ev:?}"
        );
    }

    /// The quiet address's grant comes after all, once the peer holds its
    /// relay on the next one: the allocation it holds for this socket is
    /// given back at once, so a later session's Allocate there is not met
    /// with a 437, and the relay in use stays the next one's.
    #[test]
    fn a_late_grant_after_the_relay_is_held_is_given_back() {
        let mut quiet = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.5:40000".parse().expect("an address"),
        );
        quiet.quiet_after_challenge = true;
        let mut next = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.6:40000".parse().expect("an address"),
        );
        let mut peer = RtcPeer::bind(PeerConfig {
            turn_server: Some(TurnServer {
                addrs: vec![quiet.addr(), next.addr()],
                username: FAKE_TURN_USER.to_owned(),
                password: crate::bundle::Secret::for_tests(FAKE_TURN_PASS),
            }),
            ..loopback_config()
        })
        .expect("bind on loopback");

        let mut ev = events();
        let give_up = Instant::now() + Duration::from_secs(5);
        let started = Instant::now();
        while !peer.holds_relay() && Instant::now() < give_up {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            quiet.pump();
            if started.elapsed() > Duration::from_millis(100) {
                next.pump();
            }
        }
        assert!(peer.holds_relay(), "never moved on from the quiet address");

        quiet.answer_held();
        while !quiet.released && Instant::now() < give_up {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            quiet.pump();
        }
        assert!(quiet.released, "the late allocation was never given back");
        assert_eq!(peer.turn.as_ref().map(Allocation::server), Some(next.addr()));
        assert!(next.allocated());
    }

    /// The only address goes quiet after its challenge and the rounds wait;
    /// its grant then comes late, and is the peer's relay.
    #[test]
    fn a_late_grant_with_no_relay_yet_becomes_the_relay() {
        let mut quiet = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.5:40000".parse().expect("an address"),
        );
        quiet.quiet_after_challenge = true;
        let mut peer = RtcPeer::bind(PeerConfig {
            turn_server: Some(TurnServer {
                addrs: vec![quiet.addr()],
                username: FAKE_TURN_USER.to_owned(),
                password: crate::bundle::Secret::for_tests(FAKE_TURN_PASS),
            }),
            ..loopback_config()
        })
        .expect("bind on loopback");

        let mut ev = events();
        let started = Instant::now();
        // past the second the signed allocate gets, so the rounds wait
        while started.elapsed() < Duration::from_millis(1_300) {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            quiet.pump();
        }
        assert!(quiet.signed_requests > 0 && !peer.holds_relay());

        quiet.answer_held();
        let give_up = Instant::now() + Duration::from_secs(2);
        while !peer.holds_relay() && Instant::now() < give_up {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            quiet.pump();
        }
        assert!(peer.holds_relay(), "the late grant was not taken");
        assert_eq!(peer.turn.as_ref().map(Allocation::server), Some(quiet.addr()));
        peer.poll(Instant::now(), Duration::from_millis(1), &mut ev)
            .expect("poll");
        assert!(
            ev.iter().any(|e| matches!(e, PeerEvent::LocalCandidate(c) if c.contains(" 203.0.113.5 40000 typ relay"))),
            "{ev:?}"
        );
    }

    /// Two of the relay's addresses both answer, the second after the race
    /// is won: the allocation stays on the first, the second holds nothing,
    /// and its late challenge reaches neither str0m nor the drop count.
    #[test]
    fn a_losing_addresss_late_answer_goes_nowhere() {
        let mut first = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.5:40000".parse().expect("an address"),
        );
        let mut late = turn::fake::FakeTurn::new(
            FAKE_TURN_USER,
            FAKE_TURN_PASS,
            "203.0.113.6:40000".parse().expect("an address"),
        );
        let mut peer = RtcPeer::bind(PeerConfig {
            turn_server: Some(TurnServer {
                addrs: vec![late.addr(), first.addr()],
                username: FAKE_TURN_USER.to_owned(),
                password: crate::bundle::Secret::for_tests(FAKE_TURN_PASS),
            }),
            ..loopback_config()
        })
        .expect("bind on loopback");

        let candidates = trickled_until_relayed(&mut peer, &mut first);
        assert!(peer.holds_relay(), "the answering address never won");
        assert_eq!(candidates.len(), 1, "{candidates:?}");
        assert!(candidates[0].contains(" 203.0.113.5 40000 typ relay"), "{}", candidates[0]);

        let before = peer.stats();
        let mut ev = events();
        late.pump();
        for _ in 0..10 {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            late.pump();
        }
        assert!(!late.allocated(), "the loser was asked to allocate");
        assert_eq!(peer.turn.as_ref().map(Allocation::server), Some(first.addr()));
        assert_eq!(peer.stats().datagrams_dropped, before.datagrams_dropped);
        assert_eq!(peer.stats().datagrams_received, before.datagrams_received);
        assert!(
            !ev.iter().any(|e| matches!(e, PeerEvent::LocalCandidate(_))),
            "{ev:?}"
        );
    }

    /// A relay the peer cannot reach is said once and costs the session
    /// nothing but the candidate: no relay, no drop, no error.
    #[test]
    fn a_relay_that_never_answers_leaves_the_peer_without_one() {
        let silent = UdpSocket::bind("127.0.0.1:0").expect("bind a silent server");
        let mut peer = RtcPeer::bind(PeerConfig {
            turn_server: Some(TurnServer {
                addrs: vec![silent.local_addr().expect("address")],
                username: FAKE_TURN_USER.to_owned(),
                password: crate::bundle::Secret::for_tests(FAKE_TURN_PASS),
            }),
            ..loopback_config()
        })
        .expect("bind on loopback");
        let mut ev = events();
        for _ in 0..5 {
            peer.poll(Instant::now(), Duration::from_millis(1), &mut ev)
                .expect("poll");
        }
        assert!(!peer.holds_relay());
        assert!(
            !ev.iter().any(|e| matches!(e, PeerEvent::LocalCandidate(c) if c.contains("typ relay"))),
            "{ev:?}"
        );
    }

    /// A host and a viewer that met only through the fake relay, as
    /// [`connect_through_the_fake_relay`] left them.
    struct Relayed {
        host: RtcPeer,
        server: turn::fake::FakeTurn,
        viewer: Rtc,
        viewer_v4: std::net::SocketAddrV4,
        viewer_connected: bool,
        /// The host's last pair report: is the nominated pair relayed.
        host_relayed_pair: Option<bool>,
    }

    /// The viewer is a bare `Rtc` whose only candidate is an unroutable
    /// public address, and whose only knowledge of the host is the relay
    /// candidate; every byte between them goes through the fake server, which
    /// checks permissions as a real one does.
    fn connect_through_the_fake_relay() -> Relayed {
        use str0m::media::{Direction, MediaKind};

        let (mut host, mut server) = peer_allocating_on_a_fake_relay();
        let viewer_addr: SocketAddr = "198.51.100.7:50000".parse().expect("an address");
        let SocketAddr::V4(viewer_v4) = viewer_addr else {
            unreachable!()
        };

        let mut exts = ExtensionMap::standard();
        exts.set(EXT_ID_PLAYOUT_DELAY, Extension::PlayoutDelay);
        exts.set(EXT_ID_TWCC, Extension::TransportSequenceNumber);
        let mut viewer = RtcConfig::new()
            .clear_codecs()
            .enable_h264(true)
            .set_extension_map(exts)
            .build(Instant::now());
        viewer.add_local_candidate(Candidate::host(viewer_addr, "udp").expect("viewer candidate"));
        let mut api = viewer.sdp_api();
        api.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        api.add_channel("swoop-meta".to_string());
        let (offer, pending) = api.apply().expect("the offer has changes");

        let answer = host
            .accept_offer(&offer.to_sdp_string())
            .expect("the host answers");
        viewer
            .sdp_api()
            .accept_answer(
                pending,
                str0m::change::SdpAnswer::from_sdp_string(&answer).expect("parse answer"),
            )
            .expect("the viewer applies the answer");

        let mut ev = events();
        let mut host_relayed_pair = None;
        let mut viewer_connected = false;
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            host.poll(Instant::now(), Duration::from_millis(1), &mut ev)
                .expect("host poll");
            for event in ev.drain(..) {
                match event {
                    // the viewer learns the relay candidate and nothing else:
                    // the host candidate is a loopback address it cannot use
                    PeerEvent::LocalCandidate(candidate) if candidate.contains("typ relay") => {
                        viewer.add_remote_candidate(
                            Candidate::from_sdp_string(&candidate).expect("a candidate"),
                        );
                    }
                    // ice connects before anything but checks has gone out, so
                    // the pair report that counts is the one made once media
                    // flows, from the nominated transmit's own addresses
                    PeerEvent::Ice(
                        IceEvent::Connected { relayed } | IceEvent::PairChanged { relayed },
                    ) => host_relayed_pair = Some(relayed),
                    _ => {}
                }
            }
            server.pump();
            while let Some((peer, payload)) = server.to_peers.pop_front() {
                if peer != viewer_v4 {
                    continue;
                }
                if let Ok(contents) = payload[..].try_into() {
                    viewer
                        .handle_input(Input::Receive(
                            Instant::now(),
                            Receive {
                                proto: Protocol::Udp,
                                source: server.relayed(),
                                destination: viewer_addr,
                                contents,
                            },
                        ))
                        .expect("viewer handle_input");
                }
            }
            loop {
                match viewer.poll_output().expect("viewer poll_output") {
                    Output::Timeout(_) => break,
                    Output::Transmit(t) => {
                        // only the relayed address exists for the viewer
                        if t.destination == server.relayed() {
                            server.deliver_from_peer(viewer_v4, &t.contents);
                        }
                    }
                    Output::Event(Event::Connected) => viewer_connected = true,
                    Output::Event(_) => {}
                }
            }
            viewer
                .handle_input(Input::Timeout(Instant::now()))
                .expect("viewer timeout");
            if viewer_connected && host.state() == PeerState::Connected && server.channel_for(viewer_v4).is_some() {
                break;
            }
        }
        Relayed {
            host,
            server,
            viewer,
            viewer_v4,
            viewer_connected,
            host_relayed_pair,
        }
    }

    /// The whole point of the allocation: a viewer that can reach nothing of
    /// the host's but its relayed address still connects. The host reports the
    /// pair as relayed, and once it is nominated the host binds a channel for it.
    #[test]
    fn two_peers_connect_only_through_the_fake_relay() {
        let Relayed {
            host,
            server,
            viewer_v4,
            viewer_connected,
            host_relayed_pair,
            ..
        } = connect_through_the_fake_relay();

        assert!(host.holds_relay(), "the host never allocated");
        assert!(
            server.permitted(*viewer_v4.ip()),
            "the host never permitted the viewer's address on the relay"
        );
        assert!(viewer_connected, "the viewer never completed ICE + DTLS through the relay");
        assert_eq!(host.state(), PeerState::Connected, "the host never completed ICE + DTLS");
        assert_eq!(
            host_relayed_pair,
            Some(true),
            "the host did not report the nominated pair as relayed"
        );
        assert!(
            server.channel_for(viewer_v4).is_some(),
            "the host never bound a channel for the nominated peer"
        );
    }

    /// How a relayed viewer goes quiet once the promotion restart is asked for.
    #[derive(Debug, Clone, Copy)]
    enum Quiet {
        /// No re-offer reaches the host.
        NoRestart,
        /// A restart offer naming the viewer's candidates, as str0m's own does.
        RestartWithCandidates,
        /// A restart offer naming none, as a browser's does: its candidates
        /// would trickle after it.
        RestartWithoutCandidates,
    }

    /// One viewer's share of the session loop, in simulated time: the peer's
    /// poll, every ice edge into the policy (`on_ice_event`) and the policy's
    /// timers (`pump_ice`). Whether the session lets the viewer go within
    /// `horizon` of it going quiet.
    fn let_go_within(quiet: Quiet, horizon: Duration) -> bool {
        use crate::transport::ice_policy::{IceAction, IcePolicy, RestartReason, PROMOTION_PROBE};

        let mut link = connect_through_the_fake_relay();
        assert_eq!(
            link.host.state(),
            PeerState::Connected,
            "no relayed session to start from"
        );
        let mut policy = IcePolicy::new();
        let mut t = Instant::now();
        policy.observe(t, IceEvent::Connected { relayed: true });
        t += PROMOTION_PROBE;
        assert_eq!(
            policy.poll(t),
            Some(IceAction::RestartIce(RestartReason::RelayPromotion))
        );
        if !matches!(quiet, Quiet::NoRestart) {
            let mut api = link.viewer.sdp_api();
            let with_candidates = matches!(quiet, Quiet::RestartWithCandidates);
            api.ice_restart(with_candidates);
            let (offer, _) = api.apply().expect("a restart is a change");
            let sdp = offer.to_sdp_string();
            assert_eq!(
                sdp.contains("a=candidate:"),
                with_candidates,
                "{quiet:?}'s offer"
            );
            link.host
                .accept_offer(&sdp)
                .expect("the host answers the restart");
        }
        // from here the viewer sends nothing: no candidate, no packet. the
        // relay stays up, as it did on TEC-A4D.
        drop(link.viewer);
        let quiet_at = t;
        let mut ev = events();
        while t < quiet_at + horizon {
            // half-second turns: every timer in play counts in seconds
            t += Duration::from_millis(500);
            link.host
                .poll(t, Duration::from_millis(1), &mut ev)
                .expect("host poll");
            link.server.pump();
            link.server.to_peers.clear();
            let mut gone = false;
            for event in ev.drain(..) {
                match event {
                    PeerEvent::Ice(edge) => {
                        gone |= policy.observe(t, edge) == Some(IceAction::GiveUp)
                    }
                    PeerEvent::Closed => gone = true,
                    _ => {}
                }
            }
            gone |= policy.poll(t) == Some(IceAction::GiveUp);
            if gone {
                return true;
            }
        }
        false
    }

    /// TEC-A4D, 2026-11-10: a viewer admitted, connected over the relay and
    /// asked for the promotion restart, then silent: no verify, no packet. It
    /// sat on the roster for hours, its records overflowing the queue. Of the
    /// three ways it can go quiet, a browser's restart offer whose candidates
    /// never follow is the one that held it for good; every one of them is let
    /// go within PROTOCOL §10's bound for a lost path: str0m's `disconnected`
    /// 15–25 s after the last packet, then `DISCONNECTED_LIMIT`.
    #[test]
    fn a_relayed_viewer_that_goes_quiet_after_the_promotion_ask_is_let_go() {
        use crate::transport::ice_policy::DISCONNECTED_LIMIT;
        let bound = Duration::from_secs(25) + DISCONNECTED_LIMIT;
        for quiet in [
            Quiet::NoRestart,
            Quiet::RestartWithCandidates,
            Quiet::RestartWithoutCandidates,
        ] {
            assert!(
                let_go_within(quiet, bound),
                "{quiet:?}: still held {bound:?} after it went quiet"
            );
        }
    }

    #[test]
    fn the_five_labels_are_spelled_the_way_the_wire_spells_them() {
        // The enum's serde spelling is the protocol's; this keeps the
        // transport's hand-written table from drifting away from it.
        for channel in [
            Channel::SwoopInput,
            Channel::SwoopCursor,
            Channel::SwoopControl,
            Channel::SwoopFeedback,
            Channel::SwoopMeta,
        ] {
            let serde = serde_json::to_string(&channel).expect("it serializes");
            assert_eq!(serde, format!("\"{}\"", channel_label(channel)));
            assert_eq!(channel_from_label(channel_label(channel)), Some(channel));
        }
        assert_eq!(channel_from_label("swoop-clipboard"), None);
        assert_eq!(channel_from_label("swoop-video"), None);
    }

    #[test]
    fn playout_delay_is_never_max_zero_and_lands_on_the_wire_granularity() {
        // max = 0 takes Chrome's fast-forward branch, which drops every
        // decodable temporal unit but the newest and breaks a non-scalable
        // H.26x reference chain. The wire carries two 12-bit fields of 10 ms.
        assert_eq!(PLAYOUT_DELAY_MIN_MS, 0);
        const { assert!(PLAYOUT_DELAY_MAX_MS > 0 && PLAYOUT_DELAY_MAX_MS <= 500) };
        assert_eq!(PLAYOUT_DELAY_MAX_MS % 10, 0);
        assert_eq!(
            MediaTime::from_hundredths(PLAYOUT_DELAY_MAX_MS / 10).as_seconds(),
            0.1
        );
    }

    #[test]
    fn the_extension_map_carries_playout_delay_which_standard_does_not() {
        let standard = ExtensionMap::standard();
        assert!(
            standard.id_of(Extension::PlayoutDelay).is_none(),
            "str0m's standard map gained playout-delay; the explicit set() in bind() may be redundant"
        );
        let mut exts = ExtensionMap::standard();
        exts.set(EXT_ID_PLAYOUT_DELAY, Extension::PlayoutDelay);
        exts.set(EXT_ID_TWCC, Extension::TransportSequenceNumber);
        assert_eq!(
            exts.id_of(Extension::PlayoutDelay),
            Some(EXT_ID_PLAYOUT_DELAY)
        );
        assert_eq!(
            exts.id_of(Extension::TransportSequenceNumber),
            Some(EXT_ID_TWCC)
        );
    }

    /// The fmtp §3 promises and the payload params `bind` builds are two
    /// spellings of one decision, and a receiver believes the second.
    #[cfg(feature = "audio-opus")]
    #[test]
    fn the_opus_payload_params_say_what_the_fmtp_says() {
        use crate::audio::opus;

        let mut config = RtcConfig::new().clear_codecs();
        config.codec_config().add_config(
            OPUS_PT.into(),
            None,
            Str0mCodec::Opus,
            str0m::media::Frequency::FORTY_EIGHT_KHZ,
            Some(opus::CHANNELS as u8),
            str0m::format::FormatParams {
                min_p_time: Some(opus::FRAME_MS as u8),
                stereo: Some(true),
                sprop_stereo: Some(true),
                use_inband_fec: Some(true),
                use_dtx: Some(false),
                ..Default::default()
            },
        );
        let params = config.codec_config().params();
        assert_eq!(params.len(), 1, "one audio payload type, and nothing else");
        let spec = params[0].spec();
        assert_eq!(spec.codec, Str0mCodec::Opus);
        assert_eq!(spec.clock_rate.get(), opus::SAMPLE_RATE_HZ);
        assert_eq!(spec.channels, Some(opus::CHANNELS as u8));

        // str0m formats fmtp from these fields; comparing the rendered form is
        // what catches a field going missing rather than going wrong.
        let rendered = spec.format.to_string();
        for pair in opus::FMTP.split("; ") {
            assert!(rendered.contains(pair), "fmtp is missing {pair}: {rendered}");
        }
    }

    /// The regression that cost a live session: a default build answered the
    /// browser's `audio` m-line with `m=audio 0 UDP/TLS/RTP/SAVPF ` and nothing
    /// after it, and Chrome threw the whole answer away. str0m 0.23.1 wrote
    /// that line and the host put the offer's formats back on it; str0m writes
    /// `0` there since 0.25 (#1101), and this holds a later pin to it.
    ///
    /// The offer is built with str0m rather than pasted from a browser because
    /// what makes the m-line rejectable is the *host* having no Opus, not
    /// anything Chrome spells unusually — and a synthetic offer is one the
    /// assertions can name payload types from.
    #[test]
    fn the_answer_never_carries_an_m_line_with_no_format() {
        use str0m::media::{Direction, MediaKind};

        let mut host = RtcPeer::bind(PeerConfig {
            bind_addr: "127.0.0.1:0".parse().expect("a literal address"),
            codec: Codec::H264,
            fps: 60,
            bitrate_bps: 20_000_000,
            qpc_hz: 10_000_000,
            enable_bwe: false,
            stun_server: None,
            turn_server: None,
        })
        .expect("bind host");

        // The viewer's shape from `web/lib/swoop/peer.ts` `start()`: both
        // tracks recvonly, audio offered unconditionally.
        let mut viewer = RtcConfig::new()
            .clear_codecs()
            .enable_h264(true)
            .enable_opus(true, false)
            .build(Instant::now());
        let mut api = viewer.sdp_api();
        api.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        api.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
        api.add_channel("swoop-meta".to_string());
        let (offer, _pending) = api.apply().expect("the offer has changes");
        let offer = offer.to_sdp_string();

        let answer = host.accept_offer(&offer).expect("the host answers");

        for line in answer.lines().filter(|l| l.starts_with("m=")) {
            assert!(
                line.split_whitespace().count() > 3,
                "rfc 4566 media-field is 1*(SP fmt), rejected or not: {line:?}"
            );
        }

        let audio = answer
            .lines()
            .find(|l| l.starts_with("m=audio"))
            .expect("the answer mirrors the offer's m-lines");
        #[cfg(not(feature = "audio-opus"))]
        assert!(
            audio.starts_with("m=audio 0 "),
            "no opus to answer with, so the m-line is rejected: {audio:?}"
        );
        #[cfg(feature = "audio-opus")]
        assert!(
            audio.starts_with("m=audio 9 "),
            "with opus the m-line is live and untouched: {audio:?}"
        );
    }

    #[test]
    fn a_refused_write_is_counted_retried_and_never_lost() {
        let mut queue = OutQueue::default();
        let mut ev = events();
        queue.push(Channel::SwoopMeta, true, vec![0u8; 48], &mut ev);
        queue.push(Channel::SwoopMeta, true, vec![1u8; 48], &mut ev);
        assert!(ev.is_empty());

        // A fake channel with no room, which is exactly `Ok(false)` from
        // str0m inside the 128 KiB ceiling shared by all five channels.
        queue.drain(&mut ev, |_, _, _| WriteOutcome::NoRoom);
        assert_eq!(
            queue.refusals, 1,
            "one refusal per drain, not one per record"
        );
        assert_eq!(queue.writes, 0);
        assert_eq!(queue.queued.len(), 2, "nothing is dropped on a refusal");
        assert!(matches!(
            ev.as_slice(),
            [PeerEvent::ChannelWriteRefused {
                channel: Channel::SwoopMeta,
                queued_bytes: 96
            }]
        ));

        // Room again: both records go, in the order they were queued.
        let mut written = Vec::new();
        queue.drain(&mut ev, |_, _, data| {
            written.push(data[0]);
            WriteOutcome::Accepted
        });
        assert_eq!(written, vec![0, 1]);
        assert_eq!(queue.writes, 2);
        assert_eq!(queue.bytes, 0);
        assert!(queue.queued.is_empty());
    }

    #[test]
    fn a_record_for_a_channel_the_browser_has_not_opened_waits_rather_than_counting() {
        let mut queue = OutQueue::default();
        let mut ev = events();
        queue.push(Channel::SwoopCursor, false, vec![2u8; 16], &mut ev);
        queue.drain(&mut ev, |_, _, _| WriteOutcome::NotOpen);
        assert_eq!(
            queue.refusals, 0,
            "an unopened channel is not a full transport"
        );
        assert_eq!(queue.queued.len(), 1);
        assert_eq!(queue.bytes, 16);
        assert!(ev.is_empty());
    }

    #[test]
    fn a_waiting_channel_does_not_hold_up_the_others_and_keeps_its_own_order() {
        let mut queue = OutQueue::default();
        let mut ev = events();
        queue.push(Channel::SwoopFeedback, false, vec![1u8; 8], &mut ev);
        queue.push(Channel::SwoopMeta, true, vec![2u8; 8], &mut ev);
        queue.push(Channel::SwoopFeedback, false, vec![3u8; 8], &mut ev);
        queue.push(Channel::SwoopCursor, false, vec![4u8; 8], &mut ev);

        let mut written = Vec::new();
        queue.drain(&mut ev, |channel, _, data| {
            if channel == Channel::SwoopFeedback {
                return WriteOutcome::NotOpen;
            }
            written.push(data[0]);
            WriteOutcome::Accepted
        });
        assert_eq!(written, vec![2, 4], "the open channels went through");
        assert_eq!(
            queue.queued.iter().map(|i| i.data[0]).collect::<Vec<_>>(),
            vec![1, 3],
            "the waiting channel's records are still queued, in order"
        );
        assert_eq!(queue.bytes, 16);
        assert!(ev.is_empty());

        // The channel opens: its records go, oldest first.
        written.clear();
        queue.drain(&mut ev, |_, _, data| {
            written.push(data[0]);
            WriteOutcome::Accepted
        });
        assert_eq!(written, vec![1, 3]);
        assert!(queue.queued.is_empty());
        assert_eq!(queue.bytes, 0);
    }

    #[test]
    fn a_refusal_behind_a_waiting_record_keeps_every_channel_in_order() {
        let mut queue = OutQueue::default();
        let mut ev = events();
        queue.push(Channel::SwoopFeedback, false, vec![1u8; 8], &mut ev);
        queue.push(Channel::SwoopMeta, true, vec![2u8; 8], &mut ev);
        queue.push(Channel::SwoopMeta, true, vec![3u8; 8], &mut ev);
        queue.push(Channel::SwoopFeedback, false, vec![4u8; 8], &mut ev);

        // Feedback is not open; the transport takes one meta record and then
        // has no room for the second.
        let mut taken = 0;
        queue.drain(&mut ev, |channel, _, _| {
            if channel == Channel::SwoopFeedback {
                return WriteOutcome::NotOpen;
            }
            taken += 1;
            if taken == 1 {
                WriteOutcome::Accepted
            } else {
                WriteOutcome::NoRoom
            }
        });
        assert_eq!(
            queue.queued.iter().map(|i| i.data[0]).collect::<Vec<_>>(),
            vec![1, 3, 4],
            "the waiting record leads, the refused one follows, the unvisited one is last"
        );
        assert_eq!(queue.refusals, 1);
        assert_eq!(queue.bytes, 24);
    }

    #[test]
    fn a_record_for_a_channel_the_transport_closed_is_dropped_not_kept_at_the_head() {
        let mut queue = OutQueue::default();
        let mut ev = events();
        queue.push(Channel::SwoopFeedback, false, vec![1u8; 8], &mut ev);
        queue.push(Channel::SwoopMeta, true, vec![2u8; 8], &mut ev);
        queue.push(Channel::SwoopCursor, false, vec![3u8; 8], &mut ev);

        let mut written = Vec::new();
        queue.drain(&mut ev, |channel, _, data| {
            if channel == Channel::SwoopFeedback {
                return WriteOutcome::Closed;
            }
            written.push(data[0]);
            WriteOutcome::Accepted
        });
        assert_eq!(written, vec![2, 3], "nothing waited behind the dead record");
        assert_eq!(queue.closed_drops, 1);
        assert_eq!(queue.refusals, 0);
        assert!(queue.queued.is_empty());
        assert_eq!(queue.bytes, 0);
        assert!(ev.is_empty());
    }

    #[test]
    fn the_watermark_drops_the_oldest_record_and_says_so() {
        let mut queue = OutQueue::default();
        let mut ev = events();
        // Fill to the watermark with records nothing is draining.
        for _ in 0..8 {
            queue.push(Channel::SwoopControl, false, vec![0u8; 8 * 1024], &mut ev);
        }
        assert_eq!(queue.bytes, OUT_QUEUE_HIGH_WATERMARK);
        assert_eq!(queue.overflows, 0);
        assert!(ev.is_empty());

        queue.push(Channel::SwoopMeta, true, vec![9u8; 48], &mut ev);
        assert_eq!(queue.overflows, 1);
        assert!(queue.bytes <= OUT_QUEUE_HIGH_WATERMARK);
        assert!(matches!(
            ev.as_slice(),
            [PeerEvent::ChannelQueueOverflow {
                channel: Channel::SwoopControl,
                overflows: 1
            }]
        ));
        // The newest record survived — it is the one the viewer still needs.
        assert_eq!(
            queue.queued.back().map(|i| i.channel),
            Some(Channel::SwoopMeta)
        );
    }

    /// Answer one offer captured from a real browser and then connect to it,
    /// for the round-trip the module doc describes. Both paths come from the
    /// environment so the harness driving the browser owns the files.
    #[test]
    #[ignore]
    fn answers_an_offer_from_a_file() {
        let offer_path = std::env::var("SWOOP_OFFER_SDP").expect("SWOOP_OFFER_SDP");
        let answer_path = std::env::var("SWOOP_ANSWER_SDP").expect("SWOOP_ANSWER_SDP");
        let offer = std::fs::read_to_string(&offer_path).expect("read the offer");
        // The address the product binds (`session::local_bind_addr`): the
        // interface that would reach the internet. A loopback socket cannot
        // answer a browser candidate gathered on a real one.
        let route = UdpSocket::bind("0.0.0.0:0")
            .and_then(|s| {
                s.connect("1.1.1.1:53")?;
                s.local_addr()
            })
            .expect("a route to the internet");
        let mut peer = RtcPeer::bind(PeerConfig {
            bind_addr: SocketAddr::new(route.ip(), 0),
            codec: Codec::H264,
            fps: 60,
            bitrate_bps: 20_000_000,
            qpc_hz: 10_000_000,
            enable_bwe: false,
            stun_server: None,
            turn_server: None,
        })
        .expect("bind");
        let answer = peer.accept_offer(&offer).expect("the host answers");
        std::fs::write(&answer_path, &answer).expect("write the answer");

        // The browser applies it, ICE and DTLS run, and the five channels of §3
        // open — which is the whole of "a session connected", and what a
        // discarded answer stopped at `connecting`.
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut ev = events();
        let mut opened = Vec::new();
        while Instant::now() < deadline && opened.len() < 5 {
            peer.poll(Instant::now(), Duration::from_millis(5), &mut ev)
                .expect("poll");
            for event in ev.drain(..) {
                if let PeerEvent::ChannelOpen(channel) = event {
                    opened.push(channel);
                }
            }
        }
        assert_eq!(
            peer.state(),
            PeerState::Connected,
            "the browser never completed ice + dtls"
        );
        assert_eq!(opened.len(), 5, "channels opened: {opened:?}");
    }

    /// Binds a udp socket on loopback.
    #[test]
    #[ignore]
    fn binds_and_reports_a_concrete_local_address() {
        let mut peer = RtcPeer::bind(PeerConfig {
            bind_addr: "127.0.0.1:0".parse().expect("a literal address"),
            codec: Codec::H264,
            fps: 60,
            bitrate_bps: 20_000_000,
            qpc_hz: 10_000_000,
            enable_bwe: false,
            stun_server: None,
            turn_server: None,
        })
        .expect("bind");
        assert!(peer.local_addr().port() > 0);
        assert_eq!(peer.state(), PeerState::Negotiating);
        assert!(peer.wants_irap(), "a peer that has sent nothing needs one");
        // Task 3.9 MACs this; it exists before a viewer does.
        let fingerprint = peer.dtls_fingerprint();
        assert!(fingerprint.starts_with("sha-256 "), "{fingerprint}");
    }

    /// Two peers on loopback, ICE + DTLS + SCTP + one media track. See the
    /// module doc for the command and the expected result.
    #[test]
    #[ignore]
    fn loopback_two_peers_connect_and_carry_a_track() {
        use str0m::media::{Direction, MediaKind};

        let mut host = RtcPeer::bind(PeerConfig {
            bind_addr: "127.0.0.1:0".parse().expect("a literal address"),
            codec: Codec::H264,
            fps: 60,
            bitrate_bps: 20_000_000,
            qpc_hz: 10_000_000,
            enable_bwe: false,
            stun_server: None,
            turn_server: None,
        })
        .expect("bind host");

        let viewer_socket = UdpSocket::bind("127.0.0.1:0").expect("bind viewer");
        viewer_socket
            .set_read_timeout(Some(Duration::from_millis(1)))
            .expect("read timeout");
        let viewer_addr = viewer_socket.local_addr().expect("viewer addr");

        let mut exts = ExtensionMap::standard();
        exts.set(EXT_ID_PLAYOUT_DELAY, Extension::PlayoutDelay);
        exts.set(EXT_ID_TWCC, Extension::TransportSequenceNumber);
        let mut viewer = RtcConfig::new()
            .clear_codecs()
            .enable_h264(true)
            .set_extension_map(exts)
            .build(Instant::now());
        viewer.add_local_candidate(
            Candidate::host(viewer_addr, "udp").expect("viewer host candidate"),
        );

        let mut api = viewer.sdp_api();
        api.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        api.add_channel("swoop-meta".to_string());
        let (offer, pending) = api.apply().expect("the offer has changes");

        let answer = host
            .accept_offer(&offer.to_sdp_string())
            .expect("the host answers");
        viewer
            .sdp_api()
            .accept_answer(
                pending,
                str0m::change::SdpAnswer::from_sdp_string(&answer).expect("parse answer"),
            )
            .expect("the viewer applies the answer");

        // 60 s of 60 fps at the configured 20 Mbps: 41,666 bytes an interval.
        const FRAME_INTERVAL: Duration = Duration::from_nanos(16_666_667);
        const FRAMES: u64 = 60 * 60;
        const FRAME_BYTES: usize = 41_000;

        let mut buf = vec![0u8; RECV_BUF_BYTES];
        let mut ev = events();
        let deadline = Instant::now() + Duration::from_secs(90);
        let mut frame_id = 0u64;
        let mut connected = false;
        let mut next_frame_at = Instant::now();

        while Instant::now() < deadline {
            let now = Instant::now();
            host.poll(now, Duration::from_millis(1), &mut ev)
                .expect("host poll");

            // The viewer half, hand-driven: it is a bare `Rtc`, not an RtcPeer.
            loop {
                match viewer.poll_output().expect("viewer poll_output") {
                    Output::Timeout(_) => break,
                    Output::Transmit(t) => {
                        viewer_socket
                            .send_to(&t.contents, t.destination)
                            .expect("viewer send");
                    }
                    Output::Event(Event::Connected) => connected = true,
                    Output::Event(_) => {}
                }
            }
            if let Ok((n, source)) = viewer_socket.recv_from(&mut buf) {
                let contents = buf[..n].try_into().expect("a datagram");
                viewer
                    .handle_input(Input::Receive(
                        Instant::now(),
                        Receive {
                            proto: Protocol::Udp,
                            source,
                            destination: viewer_addr,
                            contents,
                        },
                    ))
                    .expect("viewer handle_input");
            } else {
                viewer
                    .handle_input(Input::Timeout(Instant::now()))
                    .expect("viewer timeout");
            }

            // Paced at the capture rate, because a source that hands the
            // transport frames as fast as the loop spins is measuring the loop.
            if host.state() == PeerState::Connected && connected && Instant::now() >= next_frame_at
            {
                // One frame plus its meta record, the shape the product sends.
                let frame = EncodedFrame {
                    data: vec![0u8; FRAME_BYTES],
                    is_irap: frame_id == 0,
                    codec: Codec::H264,
                    width: 1920,
                    height: 1080,
                    frame_id,
                    captured_qpc: (frame_id as i64) * 166_667,
                    encoded_qpc: (frame_id as i64) * 166_667,
                };
                host.send(&frame).expect("write the frame");
                host.write_channel(Channel::SwoopMeta, true, vec![0u8; 48]);
                frame_id += 1;
                next_frame_at = Instant::now() + FRAME_INTERVAL;
                if frame_id >= FRAMES {
                    break;
                }
            }
        }

        let stats = host.stats();
        assert!(connected, "the two peers never completed ICE + DTLS");
        assert_eq!(frame_id, FRAMES, "the run did not reach 60 s of frames");
        assert_eq!(
            stats.channel_write_refusals, 0,
            "sctp refused a meta record inside the 128 KiB shared ceiling"
        );
        assert_eq!(
            stats.pacer.dropped_over_budget, 0,
            "the pacer refused a frame at its own configured ceiling"
        );
        assert!(stats.datagrams_sent > 0);
        assert!(host.last_rtp_timestamp_90k().is_some());
    }

    /// A bare str0m viewer on loopback, driven by hand, that counts the
    /// picture's media it receives.
    struct LoopViewer {
        rtc: Rtc,
        socket: UdpSocket,
        addr: SocketAddr,
        buf: Vec<u8>,
        connected: bool,
        media: u64,
    }

    impl LoopViewer {
        fn new() -> Self {
            let socket = UdpSocket::bind("127.0.0.1:0").expect("bind viewer");
            socket
                .set_read_timeout(Some(Duration::from_millis(1)))
                .expect("read timeout");
            let addr = socket.local_addr().expect("viewer addr");
            let mut exts = ExtensionMap::standard();
            exts.set(EXT_ID_PLAYOUT_DELAY, Extension::PlayoutDelay);
            exts.set(EXT_ID_TWCC, Extension::TransportSequenceNumber);
            let mut rtc = RtcConfig::new()
                .clear_codecs()
                .enable_h264(true)
                .set_extension_map(exts)
                .build(Instant::now());
            rtc.add_local_candidate(Candidate::host(addr, "udp").expect("viewer candidate"));
            Self {
                rtc,
                socket,
                addr,
                buf: vec![0u8; RECV_BUF_BYTES],
                connected: false,
                media: 0,
            }
        }

        /// The first offer, or an ICE restart, answered by `host`.
        fn negotiate(&mut self, host: &mut RtcPeer, restart: bool) {
            use str0m::media::{Direction, MediaKind};
            let mut api = self.rtc.sdp_api();
            if restart {
                api.ice_restart(true);
            } else {
                api.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
                api.add_channel("swoop-meta".to_string());
            }
            let (offer, pending) = api.apply().expect("the offer has changes");
            let answer = host
                .accept_offer(&offer.to_sdp_string())
                .expect("the host answers");
            self.rtc
                .sdp_api()
                .accept_answer(
                    pending,
                    str0m::change::SdpAnswer::from_sdp_string(&answer).expect("parse answer"),
                )
                .expect("the viewer applies the answer");
        }

        fn turn(&mut self) {
            loop {
                match self.rtc.poll_output().expect("viewer poll_output") {
                    // its reports are timers, and packets may never pause for one
                    Output::Timeout(due) if due <= Instant::now() => {
                        self.rtc
                            .handle_input(Input::Timeout(Instant::now()))
                            .expect("viewer timeout");
                    }
                    Output::Timeout(_) => break,
                    Output::Transmit(t) => {
                        let _ = self.socket.send_to(&t.contents, t.destination);
                    }
                    Output::Event(Event::Connected) => self.connected = true,
                    Output::Event(Event::MediaData(_)) => self.media += 1,
                    Output::Event(_) => {}
                }
            }
            let input = match self.socket.recv_from(&mut self.buf) {
                Ok((n, source)) => Input::Receive(
                    Instant::now(),
                    Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: self.addr,
                        contents: self.buf[..n].try_into().expect("a datagram"),
                    },
                ),
                Err(_) => Input::Timeout(Instant::now()),
            };
            self.rtc.handle_input(input).expect("viewer handle_input");
        }
    }

    fn loopback_frame(frame_id: u64, is_irap: bool) -> EncodedFrame {
        EncodedFrame {
            data: vec![0u8; 4_000],
            is_irap,
            codec: Codec::H264,
            width: 1280,
            height: 720,
            frame_id,
            captured_qpc: (frame_id as i64) * 166_667,
            encoded_qpc: (frame_id as i64) * 166_667,
        }
    }

    /// Turns both ends for `run`, sending a frame every 16 ms once both are
    /// up, a keyframe first; the host's events go into `ev`.
    fn stream_for(host: &mut RtcPeer, viewer: &mut LoopViewer, run: Duration, ev: &mut Vec<PeerEvent>) {
        let until = Instant::now() + run;
        let mut next_frame_at = Instant::now();
        while Instant::now() < until {
            host.poll(Instant::now(), Duration::from_millis(1), ev)
                .expect("host poll");
            viewer.turn();
            if host.state() == PeerState::Connected && viewer.connected && Instant::now() >= next_frame_at {
                let id = host.stats().frames_written;
                host.send(&loopback_frame(id, id == 0)).expect("write the frame");
                next_frame_at = Instant::now() + Duration::from_millis(16);
            }
        }
    }

    /// What the "no picture feedback" warning says comes from here: the
    /// picture's RTP counted once a second, the viewer's receiver reports
    /// following it, datagrams coming back, the pair's kinds, and the first
    /// keyframe said once. Loopback, about 2.5 s.
    #[test]
    fn a_streaming_peer_reports_its_egress_its_pair_and_its_first_keyframe() {
        let mut host = RtcPeer::bind(loopback_config()).expect("bind host");
        let mut viewer = LoopViewer::new();
        viewer.negotiate(&mut host, false);
        let mut ev = events();
        stream_for(&mut host, &mut viewer, Duration::from_millis(2_500), &mut ev);

        assert!(viewer.media > 0, "the viewer received no media");
        let stats = host.stats();
        assert!(stats.datagrams_received > 0);
        assert!(stats.video_egress.packets > 0, "{:?}", stats.video_egress);
        assert!(
            stats.video_egress.receiver_max_seq.is_some(),
            "no receiver report reached the host: {:?}",
            stats.video_egress
        );
        // the viewer's candidate came inside its offer
        assert_eq!(host.pair_kinds(), Some(("host", "host")));
        let firsts: Vec<_> = ev
            .iter()
            .filter(|e| matches!(e, PeerEvent::FirstKeyframe { .. }))
            .collect();
        assert_eq!(firsts.len(), 1, "{firsts:?}");
        assert!(stats.video_egress.to_string().contains("rtp packets out"));
    }

    /// The hung session of 2026-12-04 on A4D: a restart asked before the
    /// first frame existed, then six minutes at 60 fps that the page never
    /// showed. Here the restart lands before any frame and the picture still
    /// reaches the viewer afterwards, so str0m's restart alone does not send
    /// media somewhere the viewer is not. Loopback, about 3 s.
    #[test]
    fn media_reaches_the_viewer_after_a_restart_before_the_first_frame() {
        let mut host = RtcPeer::bind(loopback_config()).expect("bind host");
        let mut viewer = LoopViewer::new();
        viewer.negotiate(&mut host, false);
        let mut ev = events();
        let until = Instant::now() + Duration::from_secs(2);
        while !(host.state() == PeerState::Connected && viewer.connected) && Instant::now() < until {
            host.poll(Instant::now(), Duration::from_millis(1), &mut ev)
                .expect("host poll");
            viewer.turn();
        }
        assert!(viewer.connected, "never connected");
        assert_eq!(host.stats().frames_written, 0);

        viewer.negotiate(&mut host, true);
        stream_for(&mut host, &mut viewer, Duration::from_millis(1_500), &mut ev);
        assert!(host.stats().frames_written > 0);
        assert!(viewer.media > 0, "the picture never reached the viewer after the restart");
    }

    /// Spike 0.2 §7 found str0m's estimator at 8.9 Mbps on loopback with a
    /// second of queue, and it stayed off for it. That was one pacer wake a
    /// turn; here is the whole of a retina preset, and next to no queue. 6 s.
    #[test]
    #[cfg_attr(
        all(debug_assertions, not(windows)),
        ignore = "a timing: off windows run it with --release, where rust-crypto is fast enough"
    )]
    fn an_estimated_path_reaches_the_ceiling_and_queues_nothing() {
        const CEILING: u32 = 80_000_000;
        let frame_every = Duration::from_micros(16_667);
        let mut host = RtcPeer::bind(PeerConfig { enable_bwe: true, ..loopback_config() }).expect("bind host");
        let mut viewer = LoopViewer::new();
        viewer.negotiate(&mut host, false);
        let done = std::sync::atomic::AtomicBool::new(false);
        let (mut rate, mut skipped, mut longest) = (0, 0, Duration::ZERO);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    viewer.turn();
                }
            });
            let mut ev = events();
            let began = Instant::now();
            let mut next_frame = began;
            while began.elapsed() < Duration::from_secs(6) {
                host.poll(Instant::now(), Duration::from_millis(2), &mut ev).expect("host poll");
                if host.state() != PeerState::Connected || Instant::now() < next_frame {
                    continue;
                }
                next_frame = Instant::now().max(next_frame + frame_every);
                host.set_most_wanted(CEILING);
                rate = host.path_bps().expect("an estimated peer").min(CEILING);
                host.set_bitrate_ceiling(rate);
                let settled = began.elapsed() > Duration::from_secs(3);
                if settled {
                    let waiting = host.queued_bytes_on_track() as f64 * 8.0 / f64::from(rate);
                    longest = longest.max(Duration::from_secs_f64(waiting));
                }
                if host.has_room() {
                    let id = host.stats().frames_written;
                    let mut frame = loopback_frame(id, id == 0);
                    frame.data.resize(rate as usize / 8 / 60, 0);
                    host.send(&frame).expect("write the frame");
                } else {
                    skipped += u32::from(settled);
                }
            }
            done.store(true, std::sync::atomic::Ordering::Relaxed);
        });
        println!("{} mbps, {skipped} skipped, waited {longest:?} at most, {}", rate / 1_000_000, host.path());
        assert!(rate > 60_000_000, "settled at {rate}");
        assert!(longest < Duration::from_millis(50), "queued {longest:?}");
        assert!(viewer.media > 250, "{} frames arrived", viewer.media);
    }

    /// Audio arrives faster than the session polls: five 10 ms frames per
    /// poll here, a ratio the product sees whenever a poll waits on the
    /// socket. str0m packetises one queued write per media per timeout and
    /// refused a queue past 100 (512 since 0.25), so a poll that ran one
    /// timeout lost every audio frame after the first second (B4A,
    /// 2026-09-24). Loopback.
    #[cfg(feature = "audio-opus")]
    #[test]
    fn audio_queued_faster_than_the_poll_rate_is_all_written() {
        use crate::audio::{AudioPacket, AudioTrack};
        use str0m::media::Direction;

        let mut host = RtcPeer::bind(PeerConfig {
            bind_addr: "127.0.0.1:0".parse().expect("a literal address"),
            codec: Codec::H264,
            fps: 60,
            bitrate_bps: 20_000_000,
            qpc_hz: 10_000_000,
            enable_bwe: false,
            stun_server: None,
            turn_server: None,
        })
        .expect("bind host");
        let (audio_tx, track) = AudioTrack::channel();
        host.set_audio_source(track);

        let viewer_socket = UdpSocket::bind("127.0.0.1:0").expect("bind viewer");
        viewer_socket
            .set_read_timeout(Some(Duration::from_millis(1)))
            .expect("read timeout");
        let viewer_addr = viewer_socket.local_addr().expect("viewer addr");

        let mut exts = ExtensionMap::standard();
        exts.set(EXT_ID_PLAYOUT_DELAY, Extension::PlayoutDelay);
        exts.set(EXT_ID_TWCC, Extension::TransportSequenceNumber);
        let mut viewer = RtcConfig::new()
            .clear_codecs()
            .enable_h264(true)
            .enable_opus(true, false)
            .set_extension_map(exts)
            .build(Instant::now());
        viewer.add_local_candidate(
            Candidate::host(viewer_addr, "udp").expect("viewer host candidate"),
        );
        let mut api = viewer.sdp_api();
        api.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        api.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
        let (offer, pending) = api.apply().expect("the offer has changes");
        let answer = host
            .accept_offer(&offer.to_sdp_string())
            .expect("the host answers");
        viewer
            .sdp_api()
            .accept_answer(
                pending,
                str0m::change::SdpAnswer::from_sdp_string(&answer).expect("parse answer"),
            )
            .expect("the viewer applies the answer");

        const POLLS: u64 = 40;
        const AUDIO_PER_POLL: u64 = 5;
        let mut buf = vec![0u8; RECV_BUF_BYTES];
        let mut ev = events();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut connected = false;
        let mut polls_with_media = 0u64;
        while Instant::now() < deadline {
            host.poll(Instant::now(), Duration::from_millis(1), &mut ev)
                .expect("host poll");
            loop {
                match viewer.poll_output().expect("viewer poll_output") {
                    Output::Timeout(_) => break,
                    Output::Transmit(t) => {
                        viewer_socket
                            .send_to(&t.contents, t.destination)
                            .expect("viewer send");
                    }
                    Output::Event(Event::Connected) => connected = true,
                    Output::Event(_) => {}
                }
            }
            if let Ok((n, source)) = viewer_socket.recv_from(&mut buf) {
                let contents = buf[..n].try_into().expect("a datagram");
                viewer
                    .handle_input(Input::Receive(
                        Instant::now(),
                        Receive {
                            proto: Protocol::Udp,
                            source,
                            destination: viewer_addr,
                            contents,
                        },
                    ))
                    .expect("viewer handle_input");
            } else {
                viewer
                    .handle_input(Input::Timeout(Instant::now()))
                    .expect("viewer timeout");
            }
            if polls_with_media == POLLS {
                break;
            }
            if host.state() == PeerState::Connected && connected {
                // the product's order: the video frame between polls, with
                // the audio that arrived meanwhile waiting on the track.
                for i in 0..AUDIO_PER_POLL {
                    let n = polls_with_media * AUDIO_PER_POLL + i;
                    audio_tx
                        .send(AudioPacket { rtp_48k: n * 480, payload: vec![0xfc; 20] })
                        .expect("queue an audio frame");
                }
                host.send(&EncodedFrame {
                    data: vec![0u8; 4_000],
                    is_irap: polls_with_media == 0,
                    codec: Codec::H264,
                    width: 1920,
                    height: 1080,
                    frame_id: polls_with_media,
                    captured_qpc: (polls_with_media as i64) * 166_667,
                    encoded_qpc: (polls_with_media as i64) * 166_667,
                })
                .expect("write the frame");
                polls_with_media += 1;
            }
        }
        assert!(connected, "the two peers never completed ICE + DTLS");
        let stats = host.stats();
        assert_eq!(stats.frames_written, POLLS);
        assert_eq!(
            stats.audio_packets_written,
            POLLS * AUDIO_PER_POLL,
            "audio frames were refused once str0m's per-media queue filled"
        );
    }
}
