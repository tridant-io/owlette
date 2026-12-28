//! Lanes: extra direct connections that carry one viewer's large clips to this
//! machine (PROTOCOL §5).
//!
//! A peer's data channels share one SCTP association and so one congestion
//! window, which halves at every lost packet and grows back by about a packet a
//! round trip. Over an ocean that is next to nothing: at 215 ms and 1 % loss a
//! 4 MB screenshot took 95 s on `swoop-control`, with the pointer five seconds
//! behind for all of it, since `swoop-input` waits on the same window
//! (2026-12-28). Windows that lose their halves one at a time add up, so the
//! same picture crosses sixteen lanes in about 4 s and input never notices.
//!
//! The page opens the lanes, once it has a large clip to send, and its offers
//! and these answers cross on `swoop-control`: an established channel to a
//! viewer this host has verified, so the fingerprints in them need no mac of
//! their own. A lane is direct or it is not at all. With no path but a relay
//! none opens, and the page sends the clip on `swoop-control` as before.
//!
//! One socket and one thread serve every lane of a viewer. The session holds
//! [`Lanes`], and dropping it ends the thread.

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use crossbeam_channel::{bounded, Receiver, Sender, TryRecvError};
use str0m::change::SdpOffer;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig};

use crate::clipboard::formats::{cap_for, Payload};
use crate::signal::messages::channel::{ClipFormat, CLIPBOARD_CHUNK_MAX_BYTES};
use crate::transport::ice_policy::LOCAL_TRANSPORT;
use crate::transport::stun::{Binding, Reply, Step};

/// The most lanes one viewer may hold; an offer past it takes the oldest one's
/// place. Twice what the page opens, so a page that opens new ones after a
/// blip never waits for the old to be given up on.
const LANES_MAX: usize = 32;

/// A chunk frame's header, four little-endian `u32`s: `seq`, `chunk`,
/// `totalBytes` and the format (0 text, 1 png). The first two alone are the
/// acknowledgement.
const HEADER_BYTES: usize = 16;
const ACK_BYTES: usize = 8;
const CHUNK_BYTES: usize = CLIPBOARD_CHUNK_MAX_BYTES as usize;

/// The longest the thread waits on the socket before it looks for an offer.
const TICK: Duration = Duration::from_millis(20);
const MIN_WAIT: Duration = Duration::from_millis(1);

/// How long the first answers wait for the STUN server, so that they carry the
/// server-reflexive candidate: nothing trickles on a lane.
const STUN_WAIT: Duration = Duration::from_millis(500);

/// How long a lane may be without a path, from its offer or from losing the
/// one it had, before it is given up.
const NO_PATH: Duration = Duration::from_secs(30);

/// How long the thread outlives its last lane. The next offer binds a new
/// socket, whose mapping is asked for afresh.
const IDLE: Duration = Duration::from_secs(30);

const RECV_BUF_BYTES: usize = 2048;

/// What the lanes have for the session.
#[derive(Debug)]
pub enum LaneEvent {
    Answer { lane: u32, sdp: String },
    /// A whole clip, as the viewer numbered it.
    Clip { seq: u32, clip: Payload },
}

pub struct Lanes {
    offers: Sender<(u32, String)>,
    events: Receiver<LaneEvent>,
}

impl Lanes {
    /// Bind the socket and start the thread. `ip` is the address this viewer's
    /// own peer is bound to, which is the interface that reaches it.
    pub fn open(ip: IpAddr, stun_server: Option<SocketAddr>) -> Result<Self> {
        let socket = UdpSocket::bind((ip, 0)).with_context(|| format!("bind {ip} for lanes"))?;
        let local = socket.local_addr().context("local_addr")?;
        let (offers, offers_rx) = bounded(LANES_MAX);
        let (events_tx, events) = bounded(LANES_MAX);
        std::thread::Builder::new()
            .name("swoop-lanes".to_owned())
            .spawn(move || {
                Worker::new(socket, local, stun_server, events_tx).run(&offers_rx);
            })
            .context("spawn the lanes thread")?;
        Ok(Self { offers, events })
    }

    /// Hand over one lane's offer. `false` once the thread is gone, which it is
    /// a while after its last lane was: open new ones.
    pub fn offer(&self, lane: u32, sdp: String) -> bool {
        self.offers.try_send((lane, sdp)).is_ok()
    }

    pub fn poll(&self) -> Option<LaneEvent> {
        self.events.try_recv().ok()
    }
}

struct Worker {
    socket: UdpSocket,
    local: SocketAddr,
    /// `None` with no STUN server. Kept once answered, so a repeated answer is
    /// still told from a lane's own traffic.
    stun: Option<Binding>,
    mapped: Option<SocketAddr>,
    lanes: Vec<Lane>,
    clips: Clips,
    events: Sender<LaneEvent>,
}

impl Worker {
    fn new(
        socket: UdpSocket,
        local: SocketAddr,
        stun_server: Option<SocketAddr>,
        events: Sender<LaneEvent>,
    ) -> Self {
        let now = Instant::now();
        Self {
            socket,
            local,
            stun: stun_server
                .filter(|server| server.is_ipv4() == local.is_ipv4())
                .map(|server| Binding::new(server, now)),
            mapped: None,
            lanes: Vec::new(),
            clips: Clips::default(),
            events,
        }
    }

    fn run(mut self, offers: &Receiver<(u32, String)>) {
        let opened = Instant::now();
        let mut last_lane = opened;
        let mut buf = vec![0u8; RECV_BUF_BYTES];
        loop {
            let now = Instant::now();
            self.ask_stun(now);
            if self.stun_settled() || now >= opened + STUN_WAIT {
                loop {
                    match offers.try_recv() {
                        Ok((id, sdp)) => self.answer(id, &sdp, now),
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => return,
                    }
                }
            }
            let Self { socket, lanes, clips, .. } = &mut self;
            lanes.retain_mut(|lane| {
                (lane.due > now || lane.feed(Input::Timeout(now), socket, clips))
                    && lane.no_path_since.is_none_or(|since| now < since + NO_PATH)
            });
            if !self.lanes.is_empty() {
                last_lane = now;
            } else if now >= last_lane + IDLE {
                return;
            }

            let wait = self
                .lanes
                .iter()
                .map(|lane| lane.due.saturating_duration_since(now))
                .min()
                .map_or(TICK, |due| due.clamp(MIN_WAIT, TICK));
            if self.socket.set_read_timeout(Some(wait)).is_err() {
                return;
            }
            // an error is the timeout, or windows reporting that an earlier
            // send found no one: routine while ice is still probing.
            if let Ok((len, source)) = self.socket.recv_from(&mut buf) {
                self.receive(&buf[..len], source);
            }
            for (seq, clip) in self.clips.done.drain(..) {
                if self.events.send(LaneEvent::Clip { seq, clip }).is_err() {
                    return;
                }
            }
        }
    }

    fn stun_settled(&self) -> bool {
        self.stun.as_ref().is_none_or(|binding| binding.deadline().is_none())
    }

    fn ask_stun(&mut self, now: Instant) {
        if let Some(binding) = self.stun.as_mut() {
            if let Some(Step::Send(request)) = binding.poll(now) {
                let _ = self.socket.send_to(&request, binding.server());
            }
        }
    }

    fn answer(&mut self, id: u32, sdp: &str, now: Instant) {
        match Lane::answer(id, sdp, self.local, self.mapped, now) {
            Ok((lane, sdp)) => {
                if self.lanes.len() >= LANES_MAX {
                    self.lanes.remove(0);
                }
                self.lanes.push(lane);
                let _ = self.events.send(LaneEvent::Answer { lane: id, sdp });
            }
            Err(e) => ::log::warn!("swoop: lane {id} not opened: {e:#}"),
        }
    }

    fn receive(&mut self, datagram: &[u8], source: SocketAddr) {
        if let Some(binding) = self.stun.as_mut().filter(|b| b.server() == source) {
            if let Reply::Mapped(mapped) = binding.on_datagram(datagram) {
                self.mapped = Some(mapped).filter(|mapped| *mapped != self.local);
            }
            return;
        }
        let Ok(contents) = datagram.try_into() else {
            return;
        };
        let input = Input::Receive(
            Instant::now(),
            Receive {
                proto: Protocol::Udp,
                source,
                destination: self.local,
                contents,
            },
        );
        let Some(at) = self.lanes.iter().position(|lane| lane.rtc.accepts(&input)) else {
            return;
        };
        if !self.lanes[at].feed(input, &self.socket, &mut self.clips) {
            self.lanes.remove(at);
        }
    }
}

/// One connection of the viewer's, with one channel on it.
struct Lane {
    rtc: Rtc,
    due: Instant,
    no_path_since: Option<Instant>,
}

impl Lane {
    fn answer(
        id: u32,
        offer: &str,
        local: SocketAddr,
        mapped: Option<SocketAddr>,
        now: Instant,
    ) -> Result<(Self, String)> {
        let offer = SdpOffer::from_sdp_string(&without_names(offer))
            .map_err(|e| anyhow!("parse offer: {e}"))?;
        let mut rtc = RtcConfig::new().clear_codecs().build(now);
        let host = Candidate::host(local, LOCAL_TRANSPORT).map_err(|e| anyhow!("{e}"))?;
        rtc.add_local_candidate(host);
        if let Some(mapped) = mapped {
            let reflexive = Candidate::server_reflexive(mapped, local, LOCAL_TRANSPORT)
                .map_err(|e| anyhow!("{e}"))?;
            rtc.add_local_candidate(reflexive);
        }
        let answer = rtc
            .sdp_api()
            .accept_offer(offer)
            .map_err(|e| anyhow!("accept_offer: {e}"))?;
        ::log::debug!("swoop: lane {id} answered");
        let lane = Self {
            rtc,
            due: now,
            no_path_since: Some(now),
        };
        Ok((lane, answer.to_sdp_string()))
    }

    /// One input, then everything str0m has to say after it. `false` when the
    /// lane is over.
    fn feed(&mut self, input: Input, socket: &UdpSocket, clips: &mut Clips) -> bool {
        if self.rtc.handle_input(input).is_err() {
            return false;
        }
        loop {
            match self.rtc.poll_output() {
                Ok(Output::Timeout(due)) => {
                    self.due = due;
                    return self.rtc.is_alive();
                }
                Ok(Output::Transmit(t)) => {
                    let _ = socket.send_to(&t.contents, t.destination);
                }
                Ok(Output::Event(event)) => match event {
                    Event::ChannelData(data) => {
                        let Some(ack) = clips.take(&data.data) else {
                            continue;
                        };
                        // one with no room for eight bytes is a chunk the page
                        // sends again, on a lane that has some
                        if let Some(mut channel) = self.rtc.channel(data.id) {
                            let _ = channel.write(true, &ack);
                        }
                    }
                    Event::IceConnectionStateChange(
                        IceConnectionState::Connected | IceConnectionState::Completed,
                    ) => self.no_path_since = None,
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                        self.no_path_since = Some(Instant::now());
                    }
                    Event::Closed => return false,
                    _ => {}
                },
                Err(_) => return false,
            }
        }
    }
}

/// The offer without the candidates that name a host instead of an address:
/// a browser hides its own behind mdns names, and str0m refuses the whole offer
/// over one. The host needs none of them, since the page's checks reach it
/// first and carry the address they came from.
fn without_names(offer: &str) -> String {
    offer
        .split_inclusive('\n')
        .filter(|line| {
            line.strip_prefix("a=candidate:").is_none_or(|candidate| {
                candidate
                    .split_whitespace()
                    .nth(4)
                    .is_some_and(|address| address.parse::<IpAddr>().is_ok())
            })
        })
        .collect()
}

/// The clip being put together from whatever order the lanes deliver it in.
#[derive(Default)]
struct Clips {
    current: Option<Incoming>,
    /// The newest clip that was completed, whose chunks may still arrive a
    /// second time.
    completed: Option<u32>,
    done: Vec<(u32, Payload)>,
}

struct Incoming {
    seq: u32,
    clip: Payload,
    have: Vec<bool>,
    left: usize,
    began: Instant,
}

impl Clips {
    /// One chunk frame. The acknowledgement to send back on its lane, or
    /// `None` for a frame that is not a chunk of a clip this takes.
    fn take(&mut self, frame: &[u8]) -> Option<[u8; ACK_BYTES]> {
        let (header, body) = frame.split_at_checked(HEADER_BYTES)?;
        let word = |at: usize| Some(u32::from_le_bytes(header.get(at..at + 4)?.try_into().ok()?));
        let (seq, chunk, total) = (word(0)?, word(4)?, word(8)?);
        let fmt = match word(12)? {
            0 => ClipFormat::Text,
            1 => ClipFormat::Png,
            _ => return None,
        };
        let ack = header[..ACK_BYTES].try_into().ok()?;
        if self.completed.is_some_and(|completed| seq <= completed) {
            return Some(ack);
        }
        // sized before a byte of it is kept
        if total == 0 || u64::from(total) > cap_for(fmt) {
            return None;
        }
        let (total, chunk) = (total as usize, chunk as usize);
        let chunks = total.div_ceil(CHUNK_BYTES);
        let at = chunk * CHUNK_BYTES;
        if chunk >= chunks || body.len() != CHUNK_BYTES.min(total - at) {
            return None;
        }
        // the page sends one clip at a time, so a newer one means it gave this
        // one up, and an older one is a straggler
        if self.current.as_ref().is_none_or(|current| current.seq < seq) {
            self.current = Some(Incoming {
                seq,
                clip: Payload { fmt, bytes: vec![0; total] },
                have: vec![false; chunks],
                left: chunks,
                began: Instant::now(),
            });
        }
        let current = self
            .current
            .as_mut()
            .filter(|c| c.seq == seq && c.clip.fmt == fmt && c.clip.bytes.len() == total)?;
        if !std::mem::replace(&mut current.have[chunk], true) {
            current.clip.bytes[at..at + body.len()].copy_from_slice(body);
            current.left -= 1;
        }
        if current.left == 0 {
            let whole = self.current.take()?;
            ::log::info!(
                "swoop: a clip of {total} bytes came over the lanes in {} ms",
                whole.began.elapsed().as_millis()
            );
            self.completed = Some(seq);
            self.done.push((seq, whole.clip));
        }
        Some(ack)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use str0m::change::SdpAnswer;
    use str0m::channel::{ChannelConfig, ChannelId, Reliability};

    const PNG: u32 = 1;

    fn frame(seq: u32, chunk: u32, total: u32, fmt: u32, body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER_BYTES + body.len());
        for word in [seq, chunk, total, fmt] {
            out.extend_from_slice(&word.to_le_bytes());
        }
        out.extend_from_slice(body);
        out
    }

    /// `bytes` as the page frames them, in order.
    fn frames(seq: u32, bytes: &[u8]) -> Vec<Vec<u8>> {
        bytes
            .chunks(CHUNK_BYTES)
            .enumerate()
            .map(|(at, body)| frame(seq, at as u32, bytes.len() as u32, PNG, body))
            .collect()
    }

    fn picture(len: usize) -> Vec<u8> {
        (0..len).map(|at| (at * 31 % 251) as u8).collect()
    }

    #[test]
    fn a_clip_is_whole_whatever_order_its_chunks_come_in() {
        let bytes = picture(3 * CHUNK_BYTES + 5);
        let mut clips = Clips::default();
        let all = frames(7, &bytes);
        for at in [2, 0, 3] {
            assert_eq!(clips.take(&all[at]).as_ref().map(|a| &a[..]), Some(&all[at][..8]));
            assert!(clips.done.is_empty());
        }
        // one that comes twice is acknowledged twice and counted once
        assert!(clips.take(&all[0]).is_some());
        assert!(clips.done.is_empty());
        assert!(clips.take(&all[1]).is_some());
        assert_eq!(clips.done, vec![(7, Payload::png(bytes))]);
        // and once the clip is whole, it does not start it again
        assert!(clips.take(&all[1]).is_some());
        assert!(clips.current.is_none());
        assert_eq!(clips.done.len(), 1);
    }

    #[test]
    fn a_newer_clip_takes_the_place_of_one_given_up_on() {
        let (old, new) = (picture(2 * CHUNK_BYTES), picture(CHUNK_BYTES + 1));
        let mut clips = Clips::default();
        clips.take(&frames(1, &old)[0]);
        clips.take(&frames(2, &new)[0]);
        assert!(clips.take(&frames(1, &old)[1]).is_none(), "a straggler");
        clips.take(&frames(2, &new)[1]);
        assert_eq!(clips.done, vec![(2, Payload::png(new))]);
    }

    #[test]
    fn a_frame_that_is_no_chunk_is_not_taken() {
        let mut clips = Clips::default();
        let total = CHUNK_BYTES as u32 + 1;
        let cap = u32::try_from(cap_for(ClipFormat::Png)).expect("a cap");
        for bad in [
            Vec::new(),
            vec![0; HEADER_BYTES - 1],
            frame(1, 0, 0, PNG, &[]),
            frame(1, 0, cap + 1, PNG, &[0; CHUNK_BYTES]),
            frame(1, 0, total, 2, &[0; CHUNK_BYTES]),
            frame(1, 0, total, PNG, &[0; 5]),
            frame(1, 1, total, PNG, &[0; 2]),
            frame(1, 2, total, PNG, &[0; 1]),
            frame(1, u32::MAX, total, PNG, &[0; 1]),
        ] {
            assert!(clips.take(&bad).is_none());
        }
        assert!(clips.current.is_none());
    }

    #[test]
    fn a_candidate_that_is_a_name_is_left_out_of_the_offer() {
        let offer = "v=0\r\n\
             a=candidate:1 1 udp 2113937151 0a1b2c3d-aaaa.local 51000 typ host\r\n\
             a=candidate:2 1 udp 1677729535 198.51.100.7 51001 typ srflx raddr 0.0.0.0 rport 0\r\n\
             a=ice-ufrag:abcd\r\n";
        let kept = without_names(offer);
        assert!(!kept.contains(".local"));
        assert_eq!(kept.lines().count(), 3);
    }

    /// The page's end of one lane: a bare str0m peer on its own socket.
    struct PageLane {
        rtc: Rtc,
        socket: UdpSocket,
        open: Option<ChannelId>,
        acks: Vec<Vec<u8>>,
    }

    impl PageLane {
        /// The lane and the offer it makes.
        fn offer() -> (Self, String, str0m::change::SdpPendingOffer) {
            let socket = UdpSocket::bind("127.0.0.1:0").expect("bind");
            socket
                .set_read_timeout(Some(Duration::from_millis(1)))
                .expect("read timeout");
            let addr = socket.local_addr().expect("addr");
            let mut rtc = RtcConfig::new().clear_codecs().build(Instant::now());
            rtc.add_local_candidate(Candidate::host(addr, "udp").expect("candidate"));
            let mut api = rtc.sdp_api();
            api.add_channel_with_config(ChannelConfig {
                label: "swoop-clip".to_owned(),
                ordered: false,
                reliability: Reliability::Reliable,
                negotiated: None,
                protocol: String::new(),
            });
            let (offer, pending) = api.apply().expect("an offer");
            let lane = Self { rtc, socket, open: None, acks: Vec::new() };
            (lane, offer.to_sdp_string(), pending)
        }

        fn turn(&mut self) {
            loop {
                match self.rtc.poll_output().expect("poll_output") {
                    Output::Timeout(_) => break,
                    Output::Transmit(t) => {
                        let _ = self.socket.send_to(&t.contents, t.destination);
                    }
                    Output::Event(Event::ChannelOpen(id, _)) => self.open = Some(id),
                    Output::Event(Event::ChannelData(data)) => self.acks.push(data.data),
                    Output::Event(_) => {}
                }
            }
            let mut buf = [0u8; RECV_BUF_BYTES];
            let input = match self.socket.recv_from(&mut buf) {
                Ok((len, source)) => Input::Receive(
                    Instant::now(),
                    Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: self.socket.local_addr().expect("addr"),
                        contents: buf[..len].try_into().expect("a datagram"),
                    },
                ),
                Err(_) => Input::Timeout(Instant::now()),
            };
            self.rtc.handle_input(input).expect("handle_input");
        }
    }

    #[test]
    fn a_clip_split_over_three_lanes_arrives_whole_and_is_acknowledged() {
        let host = Lanes::open(IpAddr::from([127, 0, 0, 1]), None).expect("lanes");
        let mut page = Vec::new();
        let mut pending = Vec::new();
        for id in 0..3u32 {
            let (lane, offer, waiting) = PageLane::offer();
            assert!(host.offer(id, offer));
            page.push(lane);
            pending.push(Some(waiting));
        }
        let bytes = picture(9 * CHUNK_BYTES + 100);
        let mut unsent: Vec<Option<Vec<u8>>> = frames(1, &bytes).into_iter().map(Some).collect();
        let mut arrived = None;
        let deadline = Instant::now() + Duration::from_secs(20);
        while arrived.is_none() || page.iter().map(|lane| lane.acks.len()).sum::<usize>() < 10 {
            assert!(Instant::now() < deadline, "the clip never arrived");
            while let Some(event) = host.poll() {
                match event {
                    LaneEvent::Answer { lane, sdp } => {
                        let answer = SdpAnswer::from_sdp_string(&sdp).expect("an answer");
                        let waiting = pending[lane as usize].take().expect("one answer a lane");
                        page[lane as usize]
                            .rtc
                            .sdp_api()
                            .accept_answer(waiting, answer)
                            .expect("the answer applies");
                    }
                    LaneEvent::Clip { seq, clip } => arrived = Some((seq, clip)),
                }
            }
            for (at, lane) in page.iter_mut().enumerate() {
                lane.turn();
                let Some(id) = lane.open else { continue };
                // every third chunk each, so no lane alone has the clip
                for slot in unsent.iter_mut().skip(at).step_by(3) {
                    let Some(chunk) = slot.take() else { continue };
                    let mut channel = lane.rtc.channel(id).expect("open");
                    if !channel.write(true, &chunk).expect("write") {
                        *slot = Some(chunk);
                    }
                }
            }
        }
        assert_eq!(arrived, Some((1, Payload::png(bytes))));
    }

    #[test]
    fn the_first_answer_carries_the_address_the_stun_server_saw() {
        let server = UdpSocket::bind("127.0.0.1:0").expect("bind");
        let mapped: SocketAddr = "198.51.100.7:41000".parse().expect("an address");
        let addr = server.local_addr().expect("addr");
        let answering = std::thread::spawn(move || {
            let mut buf = [0u8; 256];
            let (len, from) = server.recv_from(&mut buf).expect("a request");
            let reply = crate::transport::stun::success_for(&buf[..len], mapped);
            server.send_to(&reply, from).expect("reply");
        });
        let host = Lanes::open(IpAddr::from([127, 0, 0, 1]), Some(addr)).expect("lanes");
        let (_page, offer, _pending) = PageLane::offer();
        assert!(host.offer(4, offer));
        let deadline = Instant::now() + Duration::from_secs(5);
        let (lane, sdp) = loop {
            assert!(Instant::now() < deadline, "never answered");
            if let Some(LaneEvent::Answer { lane, sdp }) = host.poll() {
                break (lane, sdp);
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        answering.join().expect("the server");
        assert_eq!(lane, 4);
        assert!(sdp.contains("198.51.100.7 41000 typ srflx"), "{sdp}");
        assert!(sdp.contains("127.0.0.1"), "{sdp}");
    }
}
