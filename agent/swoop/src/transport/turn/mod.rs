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

/// The wait before every address is asked again after a round in which none
/// answered, doubling up to [`RETRY_CAP`]: an outage passes, a peer can
/// outlive it, and a round costs a handful of packets.
pub const FIRST_RETRY: Duration = Duration::from_secs(15);
pub const RETRY_CAP: Duration = Duration::from_secs(5 * 60);

/// Which of a server's addresses a peer allocates on: every one is sent the
/// first, unauthenticated Allocate at once, and the first to answer it is
/// where the allocation goes on alone.
///
/// A UDP flow to Cloudflare's relay is answered on its first request or not
/// at all: on 2026-12-06 about one fresh flow in three to 141.101.90.1 on
/// 3478 or 443 got no answer through every retransmit, from TEC-A4D and from
/// TEC-B4A (3478 23/40, 443 26/40), a dead flow was still dead 12 s later,
/// and no answered flow needed a retransmit. Asking one address after
/// another costs a wait on each dead one; asking all at once costs a few
/// datagrams, and the addresses that lose hold nothing on the server, since
/// a request without credentials allocates nothing.
///
/// Sans-IO: the caller sends what [`poll`](Self::poll) hands out and feeds
/// back what comes from [`contains`](Self::contains) addresses. Its work ends
/// at the first relayed address; an allocation lost after that is not
/// replaced, because the dead relayed address has to stay known for what
/// str0m still sends from it.
#[derive(Debug)]
pub struct Race {
    server: TurnServer,
    /// One allocation per address while a round is on, each still waiting
    /// for its first answer; empty between rounds and after the race.
    racers: Vec<Allocation>,
    /// When the round on was started.
    started: Instant,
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
    /// No address answered; every one is asked again after this long.
    Unanswered { retry_in: Duration },
}

/// What a winner's failure leads to, before it held a relayed address.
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
            started: now,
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

    /// The requests due at `now`: a new round once its wait is over, and
    /// the racers' first requests and retransmits. A round no address
    /// answered through every retransmit is said once, with its wait.
    pub fn poll(&mut self, now: Instant) -> Vec<Round> {
        if self.retry_at.is_some_and(|at| at <= now) {
            self.retry_at = None;
            self.ask_all(now);
        }
        let racing = !self.racers.is_empty();
        let mut out = Vec::new();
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
        if racing && self.racers.is_empty() {
            out.push(Round::Unanswered {
                retry_in: self.back_off(now),
            });
        }
        out
    }

    /// One datagram from `source`. The first racer the server answers wins:
    /// its allocation, with every queued permission, and how long the round
    /// had run. `Err` when the server refused on every address. `None` for
    /// anything else — silence from a racer (a datagram that is no answer to
    /// its request, such as a DNS reply on 53), a refusal while another
    /// address may still answer, and a loser's late answer once the race is
    /// over.
    pub fn on_datagram(
        &mut self,
        source: SocketAddr,
        datagram: &[u8],
        now: Instant,
    ) -> Option<Result<(Allocation, Duration), Failure>> {
        let index = self.racers.iter().position(|racer| racer.server() == source)?;
        let refused = match self.racers[index].on_datagram(datagram) {
            Event::Failed(failure) => Some(failure),
            _ => None,
        };
        if let Some(failure) = refused {
            self.racers.remove(index);
            return self.racers.is_empty().then_some(Err(failure));
        }
        if !self.racers[index].heard() {
            return None;
        }
        let mut winner = self.racers.swap_remove(index);
        self.racers.clear();
        for peer in &self.permits {
            winner.permit(*peer);
        }
        Some(Ok((winner, now.saturating_duration_since(self.started))))
    }

    /// The winner failed before it held a relayed address: unanswered, it is
    /// every address again later; refused, nothing more.
    pub fn on_failed(&mut self, now: Instant, failure: Failure) -> Outcome {
        self.racers.clear();
        if matches!(failure, Failure::Unanswered(_)) {
            Outcome::RetryIn(self.back_off(now))
        } else {
            self.retry_at = None;
            Outcome::GiveUp
        }
    }

    /// When [`poll`](Self::poll) next has something to do.
    pub fn deadline(&self) -> Option<Instant> {
        self.racers
            .iter()
            .filter_map(Allocation::deadline)
            .chain(self.retry_at)
            .min()
    }

    fn ask_all(&mut self, now: Instant) {
        self.started = now;
        let TurnServer {
            addrs,
            username,
            password,
        } = &self.server;
        self.racers = addrs
            .iter()
            .map(|addr| Allocation::new(*addr, username.clone(), password.expose(), now))
            .collect();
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
        self, Builder, Class, Message, ERROR_CODE, NONCE, REALM, XOR_PEER_ADDRESS,
        XOR_RELAYED_ADDRESS,
    };
    use super::*;

    const USER: &str = "1700000000:owlette";
    const PASS: &str = "not-a-real-credential";
    const PRIMARY: &str = "141.101.90.1:3478";
    const ALTERNATE: &str = "141.101.90.1:443";

    fn addr(text: &str) -> SocketAddr {
        text.parse().expect("an address")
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
                Round::Unanswered { .. } => None,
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

        let (mut winner, after) = race
            .on_datagram(addr(ALTERNATE), &challenge_to(&request_to(&first, ALTERNATE)), answered)
            .expect("an answer")
            .expect("a win");
        assert_eq!(winner.server(), addr(ALTERNATE));
        assert_eq!(after, Duration::from_millis(30));
        assert_eq!(race.deadline(), None, "nothing left to ask");

        let late = challenge_to(&request_to(&first, PRIMARY));
        assert!(race.on_datagram(addr(PRIMARY), &late, answered).is_none());
        assert!(race.contains(addr(PRIMARY)), "still routed to the race, to be dropped");
        assert!(race.poll(answered + RETRY_CAP).is_empty());

        // the winner carries on alone: its signed allocate is due at once
        let signed = winner.poll(answered);
        assert_eq!(signed.len(), 1, "{signed:?}");
    }

    #[test]
    fn what_is_no_answer_from_a_racing_address_is_silence() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY, "141.101.90.1:53"]), t0).expect("an address");
        let first = race.poll(t0);
        let request = request_to(&first, "141.101.90.1:53");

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
        assert!(race
            .on_datagram(addr("141.101.90.1:53"), &challenge_to(&request), t0)
            .is_some_and(|won| won.is_ok()));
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
            .expect("an answer");
        assert_eq!(
            refused.err(),
            Some(Failure::Refused {
                method: Method::Allocate,
                code: 400
            })
        );
        assert_eq!(race.deadline(), None);
        assert!(race.poll(t0 + RETRY_CAP * 2).is_empty());
    }

    #[test]
    fn a_winner_that_goes_unanswered_starts_the_rounds_and_a_refused_one_ends_them() {
        let t0 = Instant::now();
        let mut race = Race::start(server(&[PRIMARY]), t0).expect("an address");
        let first = race.poll(t0);
        race.on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), t0)
            .expect("an answer")
            .expect("a win");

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
        let (mut winner, _) = race
            .on_datagram(addr(PRIMARY), &challenge_to(&request_to(&first, PRIMARY)), t0)
            .expect("an answer")
            .expect("a win");

        let signed = match winner.poll(t0).as_slice() {
            [Step::Send(signed)] => signed.clone(),
            steps => panic!("{steps:?}"),
        };
        let signed = Message::parse(&signed).expect("the signed allocate");
        let key = wire::long_term_key(USER.as_bytes(), b"owlette.test", PASS.as_bytes());
        let success = Builder::new(Method::Allocate, Class::Success, &signed.transaction())
            .address(XOR_RELAYED_ADDRESS, "203.0.113.5:40000".parse().expect("an address"))
            .integrity(&key)
            .fingerprint()
            .build();
        assert!(matches!(winner.on_datagram(&success), Event::Allocated { .. }));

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
