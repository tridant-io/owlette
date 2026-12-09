//! Host-side TURN client (plan.md D13): str0m has no TURN client, and
//! Cloudflare bills only server to client egress, so holding the allocation
//! here leaves the video direction unbilled.
//!
//! Sans-IO like [`super::stun`]: an [`Allocation`] is driven with the
//! caller's datagrams and `now` and hands back the bytes to send, so the whole
//! exchange — the 401 challenge, refreshes, permissions, channels and the
//! retransmit schedule — is tested against a scripted server without a socket
//! or a wait. `wire` is the STUN/TURN codec under it and `md5` the long-term
//! credential's hash. [`super::rtc`] holds one allocation per peer, on the
//! peer's own socket, on whichever of the server's addresses wins a [`Race`],
//! and trickles the relayed address as a candidate.

use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use crate::bundle::Secret;

mod alloc;
#[cfg(test)]
pub(crate) mod fake;
mod md5;
mod wire;

pub use alloc::{Allocation, Event, Failure, State, Step};
pub use wire::Method;

/// One TURN server a peer may allocate on, resolved, with the credentials the
/// bundle carried for it. The password is a [`Secret`], so `Debug` prints
/// `<redacted>` for it.
#[derive(Debug, Clone)]
pub struct TurnServer {
    /// Every UDP address the server is asked on, never empty: the ones the
    /// bundle names, in its order (Cloudflare's names its relay on 3478 and
    /// 443), then port 53 on each of their IPs ([`with_port_53`]).
    pub addrs: Vec<SocketAddr>,
    pub username: String,
    pub password: Secret,
}

/// Whether a relay can reach `ip` at all: public IPv4, and nothing private,
/// shared or reserved, which is what a permission is asked for.
pub fn reaches(ip: IpAddr) -> bool {
    alloc::public_ipv4(ip).is_some()
}

/// `addrs`, then port 53 on each distinct IP among them that is not already
/// asked there. The bundle never names 53: it is derived. Cloudflare's relay
/// answers on it, and on 2026-12-06 a fresh flow from TEC-B4A to
/// 141.101.90.1 got its Allocate answered 40 times in 40 on 53, against 23 on
/// 3478 and 26 on 443.
pub fn with_port_53(addrs: &[SocketAddr]) -> Vec<SocketAddr> {
    let mut all = addrs.to_vec();
    for addr in addrs {
        let dns = SocketAddr::new(addr.ip(), 53);
        if !all.contains(&dns) {
            all.push(dns);
        }
    }
    all
}

/// Whether a [`Race`] ranks `addr` after the bundle's addresses.
fn on_port_53(addr: SocketAddr) -> bool {
    addr.port() == 53
}

/// The wait before every address is asked again after a round in which none
/// answered, doubling up to [`RETRY_CAP`]: an outage passes, a peer can
/// outlive it, and a round costs a handful of packets.
pub const FIRST_RETRY: Duration = Duration::from_secs(15);
pub const RETRY_CAP: Duration = Duration::from_secs(5 * 60);

/// How long the signed Allocate may go unheard before the next address that
/// answered its challenge is asked instead: the request and one retransmit.
/// An answered flow answers within a round trip, so a second of silence is a
/// flow that let the challenge through and nothing after it.
pub const SIGNED_WAIT: Duration = Duration::from_secs(1);

/// How long a challenge from port 53 waits for one from a bundle address
/// still racing. 53 is derived, not the bundle's, and the port a site's
/// firewall or dns proxy is likeliest to let through once and then mishandle.
const PORT_53_GRACE: Duration = Duration::from_millis(150);

/// How long after a round starts port 53 is asked, and only if no bundle
/// address has answered its challenge by then. Every machine asking 53 on
/// every session would put STUN on UDP 53 across the fleet, which a
/// customer's network can read as dns tunnelling, so 53 is asked only where
/// the bundle's ports look dead. On 2026-12-06 every answered flow to
/// Cloudflare's relay was answered on its first request, before the 500 ms
/// retransmit, so a bundle address silent for 300 ms is likely a dead flow;
/// the round trip itself was not measured, and a path slower than 300 ms
/// only asks 53 as well.
const PORT_53_AFTER: Duration = Duration::from_millis(300);

/// Which of a server's addresses a peer allocates on: every bundle address is
/// sent the first, unauthenticated Allocate at once, port 53 only after
/// [`PORT_53_AFTER`] without a challenge or once every bundle address that
/// answered has gone quiet or been refused, and every address that answers its
/// challenge is kept, ranked: bundle addresses in the order they answered,
/// then port 53. The best signs its Allocate alone, and one that stays
/// unheard for [`SIGNED_WAIT`] or is refused gives way to the next; a round
/// is over when no address is left that answered.
///
/// A UDP flow to Cloudflare's relay is answered on its first request or not
/// at all: on 2026-12-06 about one fresh flow in three to 141.101.90.1 on
/// 3478 or 443 got no answer through every retransmit, from TEC-A4D and from
/// TEC-B4A (3478 23/40, 443 26/40), a dead flow was still dead 12 s later,
/// and no answered flow needed a retransmit. Asking one address after
/// another costs a wait on each dead one; asking all at once costs a few
/// datagrams, and the addresses that lose hold nothing on the server, since
/// a request without credentials allocates nothing. One given up on after
/// its signed Allocate may have been granted, its answer only late: that
/// grant is the peer's relay if it has none yet, and is given back if it has.
/// A grant lost outright leaves the server an allocation for this socket
/// that it answers 437 to asking there again, so that address is dropped.
///
/// Sans-IO: the caller sends what [`poll`](Self::poll) hands out and feeds
/// back what comes from [`contains`](Self::contains) addresses. Its work ends
/// at the first relayed address, which it hands over; an allocation lost
/// after that is not replaced, because the dead relayed address has to stay
/// known for what str0m still sends from it.
#[derive(Debug)]
pub struct Race {
    server: TurnServer,
    /// One allocation per address still waiting for its challenge while a
    /// round is on; empty between rounds and after the race.
    racers: Vec<Allocation>,
    /// The addresses that answered their challenge and wait their turn to
    /// sign, best first. Never polled, since what each would send is its
    /// signed Allocate, and only one address is asked that at a time.
    answered: Vec<Allocation>,
    /// The address asking with its signed Allocate, and when it is given up
    /// on unless it is heard before.
    signing: Option<(Allocation, Instant)>,
    /// The addresses given up on after their signed Allocate, one each and
    /// never polled, for a grant that comes late.
    abandoned: Vec<Allocation>,
    /// The addresses the server answered 437 on, never asked again.
    mismatched: Vec<SocketAddr>,
    /// A round was started and has not yet been said to come to nothing.
    round_on: bool,
    /// When port 53 is asked in the round on, unless a bundle address
    /// answers its challenge first.
    ask_53_at: Option<Instant>,
    /// Port 53 was asked in the round on.
    asked_53: bool,
    /// An allocation was handed over: the peer has its relay.
    granted: bool,
    /// When the round on was started.
    started: Instant,
    /// When the round's first challenge came.
    first_answer: Option<Instant>,
    /// A new round's start, once the last one went unanswered.
    retry_at: Option<Instant>,
    rounds: u32,
    /// The peers every winner is asked to permit: what the viewer offered
    /// before there was an allocation to ask.
    permits: Vec<IpAddr>,
}

/// What a round hands the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Round {
    /// Put `request` on the socket, to `to`.
    Send { to: SocketAddr, request: Vec<u8> },
    /// This address answered its challenge and then not its signed Allocate,
    /// and is given up on.
    Quiet(SocketAddr),
    /// No address answered; every one is asked again after this long.
    Unanswered { retry_in: Duration },
}

/// What a datagram from a raced address leads to.
#[derive(Debug)]
pub enum Answer {
    /// The peer's relay: an allocation granted, with every queued
    /// permission, and how long since the round began.
    Allocated(Box<Allocation>, Duration),
    /// An allocation granted after the peer had its relay, given back: put
    /// this Refresh on the socket, to the address the grant came from.
    Release(Vec<u8>),
    /// The server already holds an allocation for this socket on this
    /// address (437), which asking again only meets again: it is not asked
    /// again, and the race goes on without it.
    Mismatch(SocketAddr),
    /// The server refused, and no address is left to ask.
    Refused(Failure),
}

/// What an allocation's failure leads to, before it held a relayed address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Every address is asked again after this long.
    RetryIn(Duration),
    /// The server refused, which asking again will not change.
    GiveUp,
}

impl Race {
    /// The first round, every address asked at `now`; `None` without one.
    pub fn start(server: TurnServer, now: Instant) -> Option<Self> {
        if server.addrs.is_empty() {
            return None;
        }
        let mut race = Self {
            server,
            racers: Vec::new(),
            answered: Vec::new(),
            signing: None,
            abandoned: Vec::new(),
            mismatched: Vec::new(),
            round_on: false,
            ask_53_at: None,
            asked_53: false,
            granted: false,
            started: now,
            first_answer: None,
            retry_at: None,
            rounds: 0,
            permits: Vec::new(),
        };
        race.ask_all(now);
        Some(race)
    }

    /// Whether `source` is one of the addresses raced: what comes from it is
    /// the race's, or a loser's late answer, and never the viewer's.
    pub fn contains(&self, source: SocketAddr) -> bool {
        self.server.addrs.contains(&source)
    }

    /// Ask every winner to come for a permission for `peer`, if a relay can
    /// reach it at all.
    pub fn permit(&mut self, peer: IpAddr) {
        if reaches(peer) && !self.permits.contains(&peer) {
            self.permits.push(peer);
        }
    }

    /// The requests due at `now`: a new round once its wait is over, the
    /// racers' first requests and retransmits, and the signed Allocate of
    /// the address whose turn it is. An address that went quiet after its
    /// challenge is said, and a round that came to nothing is said once,
    /// with its wait.
    pub fn poll(&mut self, now: Instant) -> Vec<Round> {
        if self.retry_at.is_some_and(|at| at <= now) {
            self.retry_at = None;
            self.ask_all(now);
        }
        if self.ask_53_at.is_some_and(|at| at <= now) {
            self.ask_53_at = None;
            self.ask_53(now);
        }
        let mut out = Vec::new();
        // before the racers are polled, so 53 asked in its place goes now
        if let Some((quiet, _)) = self.signing.take_if(|(_, quiet_at)| *quiet_at <= now) {
            out.push(Round::Quiet(quiet.server()));
            self.abandon(quiet);
            self.out_of_turn(now);
        }
        self.racers.retain_mut(|racer| {
            let to = racer.server();
            let mut unanswered = false;
            for step in racer.poll(now) {
                match step {
                    Step::Send(request) => out.push(Round::Send { to, request }),
                    Step::Failed(_) => unanswered = true,
                    // a racer holds no permission or channel to lose
                    Step::Dropped { .. } => {}
                }
            }
            !unanswered
        });
        self.take_turn(now);
        if let Some((signer, _)) = self.signing.as_mut() {
            let to = signer.server();
            // it fails only after its last retransmit, long after its wait
            for step in signer.poll(now) {
                if let Step::Send(request) = step {
                    out.push(Round::Send { to, request });
                }
            }
        }
        if self.round_on && !self.is_on() {
            self.round_on = false;
            out.push(Round::Unanswered {
                retry_in: self.back_off(now),
            });
        }
        out
    }

    /// One datagram from `source`, and what it leads to: see [`Answer`].
    /// `None` for anything else — a challenge, which ranks its address;
    /// silence from a racer (a datagram that is no answer to its request,
    /// such as a DNS reply on 53); a refusal while another address is left;
    /// and a late answer from an address the race is done with.
    pub fn on_datagram(
        &mut self,
        source: SocketAddr,
        datagram: &[u8],
        now: Instant,
    ) -> Option<Answer> {
        if let Some(index) = self
            .abandoned
            .iter()
            .position(|abandoned| abandoned.server() == source)
        {
            if matches!(self.abandoned[index].on_datagram(datagram), Event::Allocated { .. }) {
                let mut late = self.abandoned.swap_remove(index);
                return if self.granted {
                    late.release().map(Answer::Release)
                } else {
                    Some(self.grant(late, now))
                };
            }
        }
        if let Some((signer, quiet_at)) = self
            .signing
            .as_mut()
            .filter(|(signer, _)| signer.server() == source)
        {
            let answers = signer.answers();
            match signer.on_datagram(datagram) {
                Event::Allocated { .. } => {
                    let (allocation, _) = self.signing.take()?;
                    return Some(self.grant(allocation, now));
                }
                Event::Failed(failure) => {
                    self.signing = None;
                    self.out_of_turn(now);
                    return self.refused(source, failure, now);
                }
                // an answer that moved it along, a stale nonce's that it
                // signs again for: the new request gets its own wait
                _ if signer.answers() > answers => *quiet_at = now + SIGNED_WAIT,
                _ => {}
            }
            return None;
        }
        let index = self.racers.iter().position(|racer| racer.server() == source)?;
        if let Event::Failed(failure) = self.racers[index].on_datagram(datagram) {
            self.racers.remove(index);
            return self.refused(source, failure, now);
        }
        if self.racers[index].heard() {
            let racer = self.racers.remove(index);
            let rank = if on_port_53(racer.server()) {
                self.answered.len()
            } else {
                self.answered
                    .iter()
                    .position(|answered| on_port_53(answered.server()))
                    .unwrap_or(self.answered.len())
            };
            if !on_port_53(racer.server()) {
                // a bundle address answered: 53 is not asked in this round
                self.ask_53_at = None;
            }
            self.answered.insert(rank, racer);
            self.first_answer.get_or_insert(now);
        }
        self.take_turn(now);
        None
    }

    /// An allocation failed before it held a relayed address: unanswered, it
    /// is every address again later; refused, nothing more.
    pub fn on_failed(&mut self, now: Instant, failure: Failure) -> Outcome {
        self.end();
        if matches!(failure, Failure::Unanswered(_)) {
            Outcome::RetryIn(self.back_off(now))
        } else {
            Outcome::GiveUp
        }
    }

    /// When [`poll`](Self::poll) next has something to do.
    pub fn deadline(&self) -> Option<Instant> {
        let signing = self.signing.as_ref();
        self.racers
            .iter()
            .filter_map(Allocation::deadline)
            .chain(signing.and_then(|(signer, _)| signer.deadline()))
            .chain(signing.map(|(_, quiet_at)| *quiet_at))
            .chain(self.turn_at())
            .chain(self.ask_53_at)
            .chain(self.retry_at)
            // a round a refusal left empty is said at once
            .chain((self.round_on && !self.is_on()).then_some(self.started))
            .min()
    }

    /// Whether a round is on: an address still to be asked or to answer its
    /// challenge, or one that answered still to be asked or being asked.
    fn is_on(&self) -> bool {
        !self.racers.is_empty()
            || self.ask_53_at.is_some()
            || !self.answered.is_empty()
            || self.signing.is_some()
    }

    /// When the best answered address may sign, while none is: at once,
    /// unless it is port 53 and a bundle address may still answer within the
    /// grace from the round's first challenge.
    fn turn_at(&self) -> Option<Instant> {
        let best = self.answered.first().filter(|_| self.signing.is_none())?;
        let first = self.first_answer?;
        let bundle_racing = self.racers.iter().any(|racer| !on_port_53(racer.server()));
        Some(if on_port_53(best.server()) && bundle_racing {
            first + PORT_53_GRACE
        } else {
            first
        })
    }

    /// The best answered address signs, if its turn has come.
    fn take_turn(&mut self, now: Instant) {
        if self.turn_at().is_some_and(|at| at <= now) {
            let signer = self.answered.remove(0);
            self.signing = Some((signer, now + SIGNED_WAIT));
        }
    }

    /// Keep `signer`, given up on, for a grant that comes late: the latest
    /// one per address, since a server holding one would refuse the next.
    fn abandon(&mut self, signer: Allocation) {
        self.abandoned
            .retain(|abandoned| abandoned.server() != signer.server());
        self.abandoned.push(signer);
    }

    /// The address signing is out, quiet or refused. An address still to
    /// answer its challenge by then is a dead flow, so with none that
    /// answered left the round is over, unless port 53 was kept out of it by
    /// a bundle address's answer: 53 is asked now instead.
    fn out_of_turn(&mut self, now: Instant) {
        if self.answered.is_empty() {
            self.racers.clear();
            self.ask_53_at = None;
            if !self.asked_53 {
                self.ask_53(now);
            }
        }
    }

    /// Port 53 joins the round.
    fn ask_53(&mut self, now: Instant) {
        self.asked_53 = true;
        self.ask(now, on_port_53);
    }

    /// `source` refused an Allocate. A 437 drops the address for good and
    /// ends the race only with no address left to ask in any round; any
    /// other refusal ends it with none left in this one.
    fn refused(&mut self, source: SocketAddr, failure: Failure, now: Instant) -> Option<Answer> {
        let mismatch = matches!(failure, Failure::Refused { code: 437, .. });
        if mismatch && !self.mismatched.contains(&source) {
            self.mismatched.push(source);
        }
        self.take_turn(now);
        let left = if mismatch {
            self.server.addrs.iter().any(|addr| !self.mismatched.contains(addr))
        } else {
            self.is_on()
        };
        if !left {
            self.end();
            return Some(Answer::Refused(failure));
        }
        mismatch.then_some(Answer::Mismatch(source))
    }

    /// `allocation` is the peer's relay, and the race is over. A signed
    /// Allocate still out may be granted as well, and is given back then.
    fn grant(&mut self, mut allocation: Allocation, now: Instant) -> Answer {
        if let Some((signer, _)) = self.signing.take() {
            self.abandon(signer);
        }
        self.end();
        self.granted = true;
        for peer in &self.permits {
            allocation.permit(*peer);
        }
        Answer::Allocated(Box::new(allocation), now.saturating_duration_since(self.started))
    }

    /// The race is over: nothing is asked any more, and nothing again.
    fn end(&mut self) {
        self.racers.clear();
        self.answered.clear();
        self.signing = None;
        self.retry_at = None;
        self.round_on = false;
        self.ask_53_at = None;
    }

    /// A new round: the bundle's addresses at once, and port 53 later, or
    /// at once with no bundle address to ask.
    fn ask_all(&mut self, now: Instant) {
        self.started = now;
        self.first_answer = None;
        self.round_on = true;
        self.asked_53 = false;
        self.racers.clear();
        self.ask(now, |addr| !on_port_53(addr));
        let mut port_53 = self.server.addrs.iter().filter(|addr| on_port_53(**addr));
        if port_53.any(|addr| !self.mismatched.contains(addr)) {
            if self.racers.is_empty() {
                self.ask_53(now);
            } else {
                self.ask_53_at = Some(now + PORT_53_AFTER);
            }
        }
    }

    /// Every address `which` picks and no 437 ruled out joins the round.
    fn ask(&mut self, now: Instant, which: fn(SocketAddr) -> bool) {
        let TurnServer {
            addrs,
            username,
            password,
        } = &self.server;
        let mismatched = &self.mismatched;
        self.racers.extend(
            addrs
                .iter()
                .filter(|addr| which(**addr) && !mismatched.contains(addr))
                .map(|addr| Allocation::new(*addr, username.clone(), password.expose(), now)),
        );
    }

    /// The wait before the next round, from `now`.
    fn back_off(&mut self, now: Instant) -> Duration {
        let wait = FIRST_RETRY
            .saturating_mul(1 << self.rounds.min(8))
            .min(RETRY_CAP);
        self.rounds += 1;
        self.retry_at = Some(now + wait);
        wait
    }
}

/// The host and port of a `turn:` URL over UDP (RFC 7065), for the caller to
/// resolve; the port defaults as a `stun:` URL's does.
///
/// `None` for `turns:` and for `?transport=tcp`, because the allocation goes
/// out over the peer's own UDP socket, and for a URL with no host, a port that
/// is not one, or an IPv6 literal, which a peer that binds IPv4 cannot reach.
pub fn server_host_port(url: &str) -> Option<(&str, u16)> {
    if !url.get(..5)?.eq_ignore_ascii_case("turn:") {
        return None;
    }
    let rest = &url[5..];
    let (rest, query) = rest
        .split_once('?')
        .map_or((rest, ""), |(before, query)| (before, query));
    let udp = query.split('&').all(|pair| {
        let transport = pair.get(..10).is_some_and(|k| k.eq_ignore_ascii_case("transport="));
        !transport || pair.eq_ignore_ascii_case("transport=udp")
    });
    udp.then(|| super::stun::host_port(rest)).flatten()
}

#[cfg(test)]
mod race_tests {
    use super::wire::{
        self, Builder, Class, Message, ERROR_CODE, NONCE, REALM, USERNAME, XOR_PEER_ADDRESS,
        XOR_RELAYED_ADDRESS,
    };
    use super::*;

    const USER: &str = "1700000000:owlette";
    const PASS: &str = "not-a-real-credential";
    const PRIMARY: &str = "141.101.90.1:3478";
    const ALTERNATE: &str = "141.101.90.1:443";
    const DNS: &str = "141.101.90.1:53";

    fn addr(text: &str) -> SocketAddr {
        text.parse().expect("an address")
    }

    /// What a datagram was expected to lead to.
    trait Expect {
        fn granted(self) -> (Allocation, Duration);
        fn refused(self) -> Failure;
        fn released(self) -> Vec<u8>;
    }

    impl Expect for Option<Answer> {
        fn granted(self) -> (Allocation, Duration) {
            match self {
                Some(Answer::Allocated(allocation, after)) => (*allocation, after),
                other => panic!("no allocation: {other:?}"),
            }
        }

        fn refused(self) -> Failure {
            match self {
                Some(Answer::Refused(failure)) => failure,
                other => panic!("no refusal: {other:?}"),
            }
        }

        fn released(self) -> Vec<u8> {
            match self {
                Some(Answer::Release(release)) => release,
                other => panic!("no release: {other:?}"),
            }
        }
    }

    fn server(addrs: &[&str]) -> TurnServer {
        TurnServer {
            addrs: addrs.iter().map(|a| addr(a)).collect(),
            username: USER.to_owned(),
            password: Secret::for_tests(PASS),
        }
    }

    /// The request each address was sent, in the order sent.
    fn sent(rounds: &[Round]) -> Vec<(SocketAddr, Vec<u8>)> {
        rounds
            .iter()
            .filter_map(|round| match round {
                Round::Send { to, request } => Some((*to, request.clone())),
                Round::Quiet(_) | Round::Unanswered { .. } => None,
            })
            .collect()
    }

    fn request_to(rounds: &[Round], to: &str) -> Vec<u8> {
        sent(rounds)
            .into_iter()
            .find(|(sent_to, _)| *sent_to == addr(to))
            .map(|(_, request)| request)
            .expect("a request to the address")
    }

    /// The server's 401 to `request`, with the realm and nonce of a challenge.
    fn challenge_to(request: &[u8]) -> Vec<u8> {
        challenge(&Message::parse(request).expect("a request").transaction())
    }

    fn challenge(transaction: &wire::TransactionId) -> Vec<u8> {
        Builder::new(Method::Allocate, Class::Error, transaction)
            .attribute(ERROR_CODE, &[0, 0, 4, 1])
            .attribute(REALM, b"owlette.test")
            .attribute(NONCE, b"nonce")
            .fingerprint()
            .build()
    }

    /// The server's success to the signed Allocate `request`.
    fn success_to(request: &[u8]) -> Vec<u8> {
        let request = Message::parse(request).expect("a request");
        let key = wire::long_term_key(USER.as_bytes(), b"owlette.test", PASS.as_bytes());
        Builder::new(Method::Allocate, Class::Success, &request.transaction())
            .address(XOR_RELAYED_ADDRESS, "203.0.113.5:40000".parse().expect("an address"))
            .integrity(&key)
            .fingerprint()
            .build()
    }

    /// The server's error `code` to the signed `request`, which carries no
    /// integrity, as a 438 never does.
    fn error_to(request: &[u8], code: u16) -> Vec<u8> {
        let transaction = Message::parse(request).expect("a request").transaction();
        Builder::new(Method::Allocate, Class::Error, &transaction)
            .attribute(ERROR_CODE, &[0, 0, (code / 100) as u8, (code % 100) as u8])
            .attribute(NONCE, b"nonce-two")
            .fingerprint()
            .build()
    }

    /// The signed request sent to `to`, if one was.
    fn signed_to(rounds: &[Round], to: &str) -> Option<Vec<u8>> {
        sent(rounds)
            .into_iter()
            .filter(|(sent_to, _)| *sent_to == addr(to))
            .map(|(_, request)| request)
            .find(|request| {
                Message::parse(request).is_some_and(|message| message.attribute(USERNAME).is_some())
            })
    }

    /// Polls every deadline up to `until` for the first signed request to
    /// `to`: when it went out, and its bytes.
    fn signed_at(race: &mut Race, to: &str, until: Instant) -> Option<(Instant, Vec<u8>)> {
        while let Some(at) = race.deadline().filter(|at| *at <= until) {
            if let Some(signed) = signed_to(&race.poll(at), to) {
                return Some((at, signed));
            }
        }
        None
    }

    /// Polls every deadline until a round goes unanswered, and its wait.
    fn wait_out_the_round(race: &mut Race) -> (Instant, Duration) {
        while let Some(at) = race.deadline() {
            for round in race.poll(at) {
                if let Round::Unanswered { retry_in } = round {
                    return (at, retry_in);
                }
            }
        }
        panic!("the round never ended");
    }

    #[test]
    fn every_address_is_asked_at_once() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        assert_eq!(race.deadline(), Some(t0));
        let first = race.poll(t0);
        let to: Vec<_> = sent(&first).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(PRIMARY), addr(ALTERNATE)]);
        for (_, request) in sent(&first) {
            let request = Message::parse(&request).expect("a request");
            assert_eq!(request.method(), Some(Method::Allocate));
            assert_eq!(request.class(), Class::Request);
        }
        assert!(race.contains(addr(ALTERNATE)));
        assert!(!race.contains(addr("141.101.90.1:3479")));
    }

    #[test]
    fn the_first_address_to_answer_wins_and_a_late_losers_answer_is_ignored() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        let answered = t0 + Duration::from_millis(30);

        let challenge = challenge_to(&request_to(&first, ALTERNATE));
        assert!(race.on_datagram(addr(ALTERNATE), &challenge, answered).is_none());
        // a bundle address signs alone and at once
        let signing = race.poll(answered);
        assert_eq!(sent(&signing).len(), 1, "{signing:?}");
        let signed = signed_to(&signing, ALTERNATE).expect("the signed allocate");
        let granted = answered + Duration::from_millis(30);
        let (winner, after) = race
            .on_datagram(addr(ALTERNATE), &success_to(&signed), granted)
            .granted();
        assert_eq!(winner.server(), addr(ALTERNATE));
        assert_eq!(after, Duration::from_millis(60));
        assert_eq!(race.deadline(), None, "nothing left to ask");

        let late = challenge_to(&request_to(&first, PRIMARY));
        assert!(race.on_datagram(addr(PRIMARY), &late, granted).is_none());
        assert!(race.contains(addr(PRIMARY)), "still routed to the race, to be dropped");
        assert!(race.poll(granted + RETRY_CAP).is_empty());
    }

    #[test]
    fn what_is_no_answer_from_a_racing_address_is_silence() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, "141.101.90.1:53"]), t0).expect("an address");
        race.poll(t0);
        let t0 = t0 + PORT_53_AFTER;
        let request = request_to(&race.poll(t0), "141.101.90.1:53");

        // a dns proxy on 53 answering what it took for a query
        let dns = [0x00, 0x03, 0x81, 0x80, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
        assert!(race.on_datagram(addr("141.101.90.1:53"), &dns, t0).is_none());
        // a 401 to a transaction that was never ours
        assert!(race
            .on_datagram(addr("141.101.90.1:53"), &challenge(&[7; 12]), t0)
            .is_none());
        // an answer from an address that is not raced
        assert!(race
            .on_datagram(addr("141.101.90.1:3479"), &challenge_to(&request), t0)
            .is_none());

        let retransmits = sent(&race.poll(t0 + Duration::from_millis(500)));
        assert_eq!(retransmits.len(), 2, "both still racing: {retransmits:?}");
        let answered = t0 + Duration::from_millis(500);
        assert!(race
            .on_datagram(addr("141.101.90.1:53"), &challenge_to(&request), answered)
            .is_none());
        assert_eq!(race.deadline(), Some(answered + PORT_53_GRACE), "the challenge counted");
    }

    #[test]
    fn a_round_with_no_answer_is_asked_again_later_and_later() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let (ended, wait) = wait_out_the_round(&mut race);
        assert_eq!(ended, t0 + Duration::from_millis(39_500), "the stun schedule");
        assert_eq!(wait, FIRST_RETRY);
        assert_eq!(race.deadline(), Some(ended + FIRST_RETRY));
        assert!(race.poll(ended + FIRST_RETRY - Duration::from_millis(1)).is_empty());

        let again = race.poll(ended + FIRST_RETRY);
        let to: Vec<_> = sent(&again).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(PRIMARY), addr(ALTERNATE)], "every address again");
        let (_, wait) = wait_out_the_round(&mut race);
        assert_eq!(wait, FIRST_RETRY * 2);

        for _ in 0..10 {
            wait_out_the_round(&mut race);
        }
        assert_eq!(wait_out_the_round(&mut race).1, RETRY_CAP);
    }

    #[test]
    fn a_refusal_on_every_address_is_not_asked_again() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        let refusal = |request: &[u8]| {
            let request = Message::parse(request).expect("a request");
            Builder::new(Method::Allocate, Class::Error, &request.transaction())
                .attribute(ERROR_CODE, &[0, 0, 4, 0])
                .fingerprint()
                .build()
        };
        assert!(
            race.on_datagram(addr(PRIMARY), &refusal(&request_to(&first, PRIMARY)), t0)
                .is_none(),
            "the other address may still answer"
        );
        let refused = race
            .on_datagram(addr(ALTERNATE), &refusal(&request_to(&first, ALTERNATE)), t0)
            .refused();
        assert_eq!(
            Some(refused),
            Some(Failure::Refused {
                method: Method::Allocate,
                code: 400
            })
        );
        assert_eq!(race.deadline(), None);
        assert!(race.poll(t0 + RETRY_CAP * 2).is_empty());
    }

    /// The server refusing the signed Allocate gives way to the next address
    /// that answered, and ends the race only with no address left.
    #[test]
    fn a_refused_signed_allocate_ends_the_race_only_with_no_address_left() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        for to in [PRIMARY, ALTERNATE] {
            assert!(race.on_datagram(addr(to), &challenge_to(&request_to(&first, to)), t0).is_none());
        }
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("signed");
        assert!(race.on_datagram(addr(PRIMARY), &error_to(&signed, 401), t0).is_none());
        let signed = signed_to(&race.poll(t0), ALTERNATE).expect("the next address signs");
        let refused = race.on_datagram(addr(ALTERNATE), &error_to(&signed, 401), t0).refused();
        assert_eq!(
            refused,
            Failure::Refused {
                method: Method::Allocate,
                code: 401
            }
        );
        assert_eq!(race.deadline(), None);
        assert!(race.poll(t0 + RETRY_CAP * 2).is_empty());
    }

    /// What the peer reports of an allocation lost before it held a relayed
    /// address: unanswered starts the rounds, refused ends them.
    #[test]
    fn a_failure_reported_back_starts_the_rounds_or_ends_them() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY]), t0).expect("an address");
        race.poll(t0);

        let unanswered = Failure::Unanswered(Method::Allocate);
        assert_eq!(race.on_failed(t0, unanswered), Outcome::RetryIn(FIRST_RETRY));
        assert_eq!(race.deadline(), Some(t0 + FIRST_RETRY));
        assert_eq!(sent(&race.poll(t0 + FIRST_RETRY)).len(), 1);

        let refused = Failure::Refused {
            method: Method::Allocate,
            code: 401,
        };
        assert_eq!(race.on_failed(t0 + FIRST_RETRY, refused), Outcome::GiveUp);
        assert_eq!(race.deadline(), None);
        assert!(race.poll(t0 + RETRY_CAP * 2).is_empty());
    }

    /// What the viewer offered before any address answered is asked of the
    /// winner as soon as it holds its allocation.
    #[test]
    fn permissions_queued_before_the_win_are_asked_of_the_winner() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let viewer: IpAddr = "198.51.100.7".parse().expect("an ip");
        race.permit(viewer);
        race.permit("192.168.1.20".parse().expect("an ip"));
        let first = race.poll(t0);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), t0)
            .is_none());
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("the signed allocate");
        let (mut winner, _) = race
            .on_datagram(addr(PRIMARY), &success_to(&signed), t0)
            .granted();

        let asked: Vec<_> = winner
            .poll(t0)
            .into_iter()
            .filter_map(|step| match step {
                Step::Send(request) => Message::parse(&request)
                    .filter(|message| message.method() == Some(Method::CreatePermission))
                    .and_then(|message| message.address(XOR_PEER_ADDRESS))
                    .map(|peer| peer.ip()),
                _ => None,
            })
            .collect();
        assert_eq!(asked, [viewer], "the private address is no permission");
    }

    /// The winner's signed Allocate goes unanswered, as a flow a firewall
    /// lets through once and then drops does: a second on, the next address
    /// that answered its challenge is asked, and allocates.
    #[test]
    fn a_winner_quiet_after_its_challenge_gives_way_to_the_next_answered_address() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        let won = t0 + Duration::from_millis(30);
        let challenged = race.on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), won);
        assert!(challenged.is_none(), "a challenge is no allocation yet");
        assert!(signed_to(&race.poll(won), PRIMARY).is_some(), "the winner signs at once");

        let later = won + Duration::from_millis(10);
        let fallback = challenge_to(&request_to(&first, ALTERNATE));
        assert!(race.on_datagram(addr(ALTERNATE), &fallback, later).is_none());
        assert!(signed_to(&race.poll(later), ALTERNATE).is_none(), "it waits its turn");

        let retransmit = won + Duration::from_millis(500);
        assert_eq!(race.deadline(), Some(retransmit));
        assert!(signed_to(&race.poll(retransmit), PRIMARY).is_some(), "the winner's retransmit");
        let at = won + SIGNED_WAIT;
        assert_eq!(race.deadline(), Some(at));
        let rounds = race.poll(at);
        assert!(rounds.contains(&Round::Quiet(addr(PRIMARY))), "{rounds:?}");
        let signed = signed_to(&rounds, ALTERNATE).expect("the next address asked");
        let (allocation, after) = race
            .on_datagram(addr(ALTERNATE), &success_to(&signed), at)
            .granted();
        assert_eq!(allocation.server(), addr(ALTERNATE));
        assert!(allocation.relayed_addr().is_some());
        assert_eq!(after, at - t0);
        assert_eq!(race.deadline(), None, "the race is over");
    }

    /// The only address that answered its challenge goes quiet and the other
    /// never answered at all, the likeliest bundle with one fresh flow in
    /// three dead: the rounds start a second on, not after 39.5 s.
    #[test]
    fn with_no_answered_address_left_a_quiet_winner_starts_the_rounds() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        let won = t0 + Duration::from_millis(30);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), won)
            .is_none());

        let (ended, wait) = wait_out_the_round(&mut race);
        assert_eq!(ended, won + SIGNED_WAIT);
        assert_eq!(wait, FIRST_RETRY);
        let again = race.poll(ended + FIRST_RETRY);
        let to: Vec<_> = sent(&again).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(PRIMARY), addr(ALTERNATE)], "every address again");
        assert!(signed_to(&again, PRIMARY).is_none(), "and unsigned, for a new challenge");
    }

    /// Port 53 is not asked at the start: only the bundle's addresses are,
    /// and 53 300 ms on, once none of them has answered its challenge.
    #[test]
    fn port_53_is_asked_only_after_the_bundle_is_silent_for_a_while() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE, DNS]), t0).expect("an address");
        let to: Vec<_> = sent(&race.poll(t0)).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(PRIMARY), addr(ALTERNATE)], "not 53");
        assert_eq!(race.deadline(), Some(t0 + PORT_53_AFTER));
        assert!(sent(&race.poll(t0 + PORT_53_AFTER - Duration::from_millis(1))).is_empty());
        let to: Vec<_> = sent(&race.poll(t0 + PORT_53_AFTER)).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(DNS)]);
    }

    /// A bundle address that answers its challenge in time keeps 53 out of
    /// the round altogether.
    #[test]
    fn port_53_is_not_asked_once_a_bundle_address_answers() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE, DNS]), t0).expect("an address");
        let first = race.poll(t0);
        let answered = t0 + Duration::from_millis(30);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), answered)
            .is_none());
        race.poll(answered);
        let mut asked = Vec::new();
        while let Some(at) = race.deadline().filter(|at| *at < t0 + SIGNED_WAIT) {
            asked.extend(sent(&race.poll(at)).into_iter().map(|(to, _)| to));
        }
        assert!(!asked.contains(&addr(DNS)), "{asked:?}");
    }

    /// The only bundle address to answer its challenge goes quiet, and 53
    /// was kept out of the round by that answer: 53 is asked then, and the
    /// rounds wait only once it too comes to nothing.
    #[test]
    fn port_53_is_asked_when_the_answered_bundle_goes_quiet() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, DNS]), t0).expect("an address");
        let first = race.poll(t0);
        let answered = t0 + Duration::from_millis(30);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), answered)
            .is_none());
        race.poll(answered);
        race.poll(answered + Duration::from_millis(500));

        let quiet = race.poll(answered + SIGNED_WAIT);
        assert!(quiet.contains(&Round::Quiet(addr(PRIMARY))), "{quiet:?}");
        assert!(
            !quiet.iter().any(|round| matches!(round, Round::Unanswered { .. })),
            "{quiet:?}"
        );
        let asked_53 = request_to(&quiet, DNS);
        assert!(signed_to(&quiet, DNS).is_none(), "unsigned, for its challenge");

        let dns = answered + SIGNED_WAIT + Duration::from_millis(20);
        assert!(race.on_datagram(addr(DNS), &challenge_to(&asked_53), dns).is_none());
        assert!(signed_to(&race.poll(dns), DNS).is_some(), "53 signs at once");
    }

    /// A 437 on the only answered bundle address asks 53 too.
    #[test]
    fn port_53_is_asked_when_the_answered_bundle_is_mismatched() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, DNS]), t0).expect("an address");
        let first = race.poll(t0);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), t0)
            .is_none());
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("signed");
        let mismatch = race.on_datagram(addr(PRIMARY), &error_to(&signed, 437), t0);
        assert!(matches!(mismatch, Some(Answer::Mismatch(_))), "{mismatch:?}");
        let to: Vec<_> = sent(&race.poll(t0)).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(DNS)]);
    }

    /// With 53 asked late and silent as well, the round ends as any other.
    #[test]
    fn a_late_53_that_never_answers_ends_the_round() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, DNS]), t0).expect("an address");
        let first = race.poll(t0);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), t0)
            .is_none());
        let (ended, wait) = wait_out_the_round(&mut race);
        assert_eq!(ended, t0 + SIGNED_WAIT + Duration::from_millis(39_500), "53's own schedule");
        assert_eq!(wait, FIRST_RETRY);
    }

    /// A back-off round asks as the first did: the bundle first, 53 later.
    #[test]
    fn a_back_off_round_asks_53_late_too() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, DNS]), t0).expect("an address");
        let (ended, wait) = wait_out_the_round(&mut race);
        let again = ended + wait;
        let to: Vec<_> = sent(&race.poll(again)).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(PRIMARY)]);
        let to: Vec<_> = sent(&race.poll(again + PORT_53_AFTER)).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(DNS)]);
    }

    /// Port 53 answers first, and a bundle address within 150 ms of it: the
    /// bundle address signs, and 53 is only its fallback.
    #[test]
    fn a_bundle_address_answering_soon_after_53_is_preferred() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, DNS]), t0).expect("an address");
        let first = race.poll(t0);
        let asked_53 = race.poll(t0 + PORT_53_AFTER);
        let dns = t0 + PORT_53_AFTER + Duration::from_millis(20);
        assert!(race
            .on_datagram(addr(DNS), &challenge_to(&request_to(&asked_53, DNS)), dns)
            .is_none());
        assert!(signed_to(&race.poll(dns), DNS).is_none(), "53 waits for the bundle");

        let bundle = dns + Duration::from_millis(100);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), bundle)
            .is_none());
        let rounds = race.poll(bundle);
        assert!(signed_to(&rounds, PRIMARY).is_some(), "{rounds:?}");
        assert!(signed_to(&rounds, DNS).is_none());

        let (at, _) = signed_at(&mut race, DNS, t0 + RETRY_CAP).expect("53 as the fallback");
        assert_eq!(at, bundle + SIGNED_WAIT);
    }

    /// Port 53 answers and no bundle address does within 150 ms: 53 signs
    /// then, and a bundle address answering after that is only its fallback.
    #[test]
    fn port_53_alone_in_its_window_wins() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, DNS]), t0).expect("an address");
        let first = race.poll(t0);
        let asked_53 = race.poll(t0 + PORT_53_AFTER);
        let dns = t0 + PORT_53_AFTER + Duration::from_millis(20);
        assert!(race
            .on_datagram(addr(DNS), &challenge_to(&request_to(&asked_53, DNS)), dns)
            .is_none());

        let (at, signed) = signed_at(&mut race, DNS, t0 + RETRY_CAP).expect("53 signs");
        assert_eq!(at, dns + Duration::from_millis(150));
        let bundle = at + Duration::from_millis(100);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), bundle)
            .is_none());
        assert!(signed_to(&race.poll(bundle), PRIMARY).is_none(), "53 is signing");

        let (allocation, _) = race
            .on_datagram(addr(DNS), &success_to(&signed), bundle)
            .granted();
        assert_eq!(allocation.server(), addr(DNS));
    }

    /// With no bundle address left racing there is nothing to wait for.
    #[test]
    fn port_53_waits_for_no_bundle_address_that_is_not_racing() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[DNS]), t0).expect("an address");
        let first = race.poll(t0);
        assert!(race
            .on_datagram(addr(DNS), &challenge_to(&request_to(&first, DNS)), t0)
            .is_none());
        assert!(signed_to(&race.poll(t0), DNS).is_some());
    }

    /// A stale nonce on the signed Allocate is an answer: the re-signed
    /// request gets its own second, not what was left of the first's.
    #[test]
    fn a_stale_nonce_answer_restarts_the_winners_wait() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        for to in [PRIMARY, ALTERNATE] {
            assert!(race.on_datagram(addr(to), &challenge_to(&request_to(&first, to)), t0).is_none());
        }
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("signed");
        let stale_at = t0 + Duration::from_millis(900);
        let stale = Builder::new(
            Method::Allocate,
            Class::Error,
            &Message::parse(&signed).expect("a request").transaction(),
        )
        .attribute(ERROR_CODE, &[0, 0, 4, 38])
        .attribute(NONCE, b"nonce-two")
        .fingerprint()
        .build();
        assert!(race.on_datagram(addr(PRIMARY), &stale, stale_at).is_none());
        let resigned = signed_to(&race.poll(stale_at), PRIMARY).expect("re-signed");
        assert!(signed_to(&race.poll(t0 + SIGNED_WAIT), ALTERNATE).is_none(), "still the winner's turn");
        let (allocation, _) = race
            .on_datagram(addr(PRIMARY), &success_to(&resigned), stale_at + SIGNED_WAIT / 2)
            .granted();
        assert_eq!(allocation.server(), addr(PRIMARY));
    }

    /// Both addresses answer their challenge, and PRIMARY's signed Allocate
    /// goes unanswered for its second: what PRIMARY was sent, and what
    /// ALTERNATE was sent when its turn came, at `t0` + 1 s.
    fn primary_goes_quiet(race: &mut Race, t0: Instant) -> (Vec<u8>, Vec<u8>) {
        let first = race.poll(t0);
        for to in [PRIMARY, ALTERNATE] {
            assert!(race.on_datagram(addr(to), &challenge_to(&request_to(&first, to)), t0).is_none());
        }
        let primary = signed_to(&race.poll(t0), PRIMARY).expect("PRIMARY signs");
        race.poll(t0 + Duration::from_millis(500));
        let rounds = race.poll(t0 + SIGNED_WAIT);
        assert!(rounds.contains(&Round::Quiet(addr(PRIMARY))), "{rounds:?}");
        let alternate = signed_to(&rounds, ALTERNATE).expect("ALTERNATE signs");
        (primary, alternate)
    }

    /// The Refresh `release` is: lifetime 0, signed with the challenge's key.
    fn assert_gives_back(release: &[u8]) {
        let release = Message::parse(release).expect("a request");
        assert_eq!(release.method(), Some(Method::Refresh));
        assert_eq!(release.lifetime(), Some(0));
        assert!(release.attribute(USERNAME).is_some());
        let key = wire::long_term_key(USER.as_bytes(), b"owlette.test", PASS.as_bytes());
        assert_eq!(release.integrity_matches(&key), Some(true));
    }

    /// The address given up on was granted after all, its answer only late:
    /// with no relay yet, that allocation is the peer's. The address signing
    /// meanwhile is given up on in turn, and its own late grant given back.
    #[test]
    fn a_late_grant_from_an_address_given_up_on_is_adopted() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let (primary, alternate) = primary_goes_quiet(&mut race, t0);

        let late = t0 + SIGNED_WAIT + Duration::from_millis(100);
        let (allocation, _) = race.on_datagram(addr(PRIMARY), &success_to(&primary), late).granted();
        assert_eq!(allocation.server(), addr(PRIMARY));
        assert_eq!(race.deadline(), None, "the race is over");

        let release = race.on_datagram(addr(ALTERNATE), &success_to(&alternate), late).released();
        assert_gives_back(&release);
    }

    /// A late grant while the rounds wait is adopted too: it is no less the
    /// peer's relay for the round having ended.
    #[test]
    fn a_late_grant_during_the_back_off_is_adopted() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY]), t0).expect("an address");
        let first = race.poll(t0);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), t0)
            .is_none());
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("signed");
        let (ended, _) = wait_out_the_round(&mut race);
        assert_eq!(ended, t0 + SIGNED_WAIT);

        let late = ended + Duration::from_millis(200);
        let (allocation, _) = race.on_datagram(addr(PRIMARY), &success_to(&signed), late).granted();
        assert_eq!(allocation.server(), addr(PRIMARY));
        assert_eq!(race.deadline(), None, "no round is waited for");
    }

    /// A grant that comes after the peer has its relay holds an allocation
    /// no one will use: it is given back at once rather than left to lapse.
    #[test]
    fn a_late_grant_after_the_relay_is_held_is_given_back() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let (primary, alternate) = primary_goes_quiet(&mut race, t0);
        let granted = t0 + SIGNED_WAIT + Duration::from_millis(30);
        let (relay, _) = race.on_datagram(addr(ALTERNATE), &success_to(&alternate), granted).granted();
        assert_eq!(relay.server(), addr(ALTERNATE));

        let release = race.on_datagram(addr(PRIMARY), &success_to(&primary), granted).released();
        assert_gives_back(&release);
        assert!(race.on_datagram(addr(PRIMARY), &success_to(&primary), granted).is_none(), "once");
    }

    /// A 437 says the server holds an allocation for this socket there
    /// already, one the race does not know: the next address that answered
    /// signs, and no later round asks there again.
    #[test]
    fn a_mismatch_drops_only_its_address() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        for to in [PRIMARY, ALTERNATE] {
            assert!(race.on_datagram(addr(to), &challenge_to(&request_to(&first, to)), t0).is_none());
        }
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("signed");
        let mismatch = race.on_datagram(addr(PRIMARY), &error_to(&signed, 437), t0);
        assert!(matches!(mismatch, Some(Answer::Mismatch(at)) if at == addr(PRIMARY)), "{mismatch:?}");
        assert!(signed_to(&race.poll(t0), ALTERNATE).is_some(), "the next address signs");

        let (ended, wait) = wait_out_the_round(&mut race);
        let again = race.poll(ended + wait);
        let to: Vec<_> = sent(&again).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(ALTERNATE)], "never PRIMARY again");
    }

    /// A 437 with no other address answered ends only the round: the rounds
    /// go on, on the addresses left.
    #[test]
    fn a_mismatch_with_no_address_answered_goes_on_to_the_rounds() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), t0)
            .is_none());
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("signed");
        let mismatch = race.on_datagram(addr(PRIMARY), &error_to(&signed, 437), t0);
        assert!(matches!(mismatch, Some(Answer::Mismatch(_))), "{mismatch:?}");

        let (ended, wait) = wait_out_the_round(&mut race);
        assert_eq!((ended, wait), (t0, FIRST_RETRY));
        let to: Vec<_> = sent(&race.poll(ended + wait)).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, [addr(ALTERNATE)]);
    }

    /// With every address mismatched there is nowhere left to ask.
    #[test]
    fn a_mismatch_on_the_last_address_ends_the_race() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY]), t0).expect("an address");
        let first = race.poll(t0);
        assert!(race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), t0)
            .is_none());
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("signed");
        let refused = race.on_datagram(addr(PRIMARY), &error_to(&signed, 437), t0).refused();
        assert_eq!(
            refused,
            Failure::Refused {
                method: Method::Allocate,
                code: 437
            }
        );
        assert_eq!(race.deadline(), None);
    }

    /// Only an answer to the signed Allocate restarts its wait: a duplicate
    /// of the challenge and an answer that fails its integrity check do not.
    #[test]
    fn a_duplicate_or_forged_answer_does_not_restart_the_winners_wait() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let first = race.poll(t0);
        for to in [PRIMARY, ALTERNATE] {
            assert!(race.on_datagram(addr(to), &challenge_to(&request_to(&first, to)), t0).is_none());
        }
        let signed = signed_to(&race.poll(t0), PRIMARY).expect("signed");
        race.poll(t0 + Duration::from_millis(500));

        let late = t0 + Duration::from_millis(900);
        let duplicate = challenge_to(&request_to(&first, PRIMARY));
        assert!(race.on_datagram(addr(PRIMARY), &duplicate, late).is_none());
        let wrong_key = wire::long_term_key(USER.as_bytes(), b"owlette.test", b"not the password");
        let forged = Builder::new(
            Method::Allocate,
            Class::Success,
            &Message::parse(&signed).expect("a request").transaction(),
        )
        .address(XOR_RELAYED_ADDRESS, "203.0.113.9:40000".parse().expect("an address"))
        .integrity(&wrong_key)
        .fingerprint()
        .build();
        assert!(race.on_datagram(addr(PRIMARY), &forged, late).is_none());

        let rounds = race.poll(t0 + SIGNED_WAIT);
        assert!(rounds.contains(&Round::Quiet(addr(PRIMARY))), "{rounds:?}");
        assert!(signed_to(&rounds, ALTERNATE).is_some(), "{rounds:?}");
    }

    #[test]
    fn port_53_is_added_once_per_relay_ip() {
        let bundle = [
            addr("141.101.90.1:3478"),
            addr("141.101.90.1:443"),
            addr("141.101.90.2:3478"),
        ];
        assert_eq!(
            with_port_53(&bundle),
            [
                addr("141.101.90.1:3478"),
                addr("141.101.90.1:443"),
                addr("141.101.90.2:3478"),
                addr("141.101.90.1:53"),
                addr("141.101.90.2:53"),
            ]
        );
        let names_53 = [addr("141.101.90.1:53"), addr("141.101.90.1:3478")];
        assert_eq!(with_port_53(&names_53), names_53, "not asked twice");
        assert!(with_port_53(&[]).is_empty());
    }
}

#[cfg(test)]
mod tests {
    use super::server_host_port;

    #[test]
    fn a_udp_turn_url_names_its_host_and_port() {
        assert_eq!(
            server_host_port("turn:turn.cloudflare.com:3478?transport=udp"),
            Some(("turn.cloudflare.com", 3478))
        );
        assert_eq!(
            server_host_port("TURN:turn.example.org"),
            Some(("turn.example.org", 3478))
        );
        assert_eq!(
            server_host_port("turn:turn.cloudflare.com:443?transport=udp"),
            Some(("turn.cloudflare.com", 443))
        );
    }

    #[test]
    fn anything_but_udp_turn_is_refused() {
        for url in [
            "turn:turn.cloudflare.com:3478?transport=tcp",
            "turns:turn.cloudflare.com:5349?transport=tcp",
            "turns:turn.cloudflare.com:443",
            "stun:stun.cloudflare.com:3478",
            "turn:",
            "turn:host:port",
            "turn:[2001:db8::1]:3478",
        ] {
            assert_eq!(server_host_port(url), None, "{url}");
        }
    }
}
