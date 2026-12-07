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
//! peer's own socket, and trickles the relayed address as a candidate.

use std::net::SocketAddr;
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
    /// Every UDP address the bundle names for the server, in its order and
    /// never empty: Cloudflare's bundle names its relay on 3478 and 443.
    pub addrs: Vec<SocketAddr>,
    pub username: String,
    pub password: Secret,
}

/// Whether a relay can reach `ip` at all: public IPv4, and nothing private,
/// shared or reserved, which is what a permission is asked for.
pub fn reaches(ip: std::net::IpAddr) -> bool {
    alloc::public_ipv4(ip).is_some()
}

/// How long an Allocate may go without a word from the server before the next
/// address is asked. A UDP flow to Cloudflare's relay is answered on its first
/// request or not at all: on 2026-12-06 about one fresh flow in three to
/// 141.101.90.1 on 3478 or 443 got no answer through every retransmit, from
/// TEC-A4D and from TEC-B4A (3478 23/40, 443 26/40), and a dead flow was still
/// dead 12 s later, while Cloudflare's STUN server answered every flow on the
/// same ports and no answered flow needed a retransmit. Waiting out RFC 8489's
/// 39.5 s on a dead flow is a session with no relay.
pub const SILENCE_BEFORE_FAILOVER: Duration = Duration::from_secs(2);

/// The wait before every address is asked again after a round in which none
/// answered, doubling up to [`RETRY_CAP`]: an outage passes, a peer can
/// outlive it, and a round costs a handful of packets.
pub const FIRST_RETRY: Duration = Duration::from_secs(15);
pub const RETRY_CAP: Duration = Duration::from_secs(5 * 60);

/// Which of a server's addresses a peer allocates on, and when it asks again.
///
/// Sans-IO: it hands out [`Allocation`]s and the caller drives them. Its work
/// ends at the first relayed address; an allocation lost after that is not
/// replaced, because the dead relayed address has to stay known for what
/// str0m still sends from it.
#[derive(Debug)]
pub struct Failover {
    server: TurnServer,
    /// The address the allocation out is on.
    at: usize,
    /// When the allocation out was started.
    started: Instant,
    /// A new round's start, once the last one failed.
    retry_at: Option<Instant>,
    rounds: u32,
}

/// What an allocation that failed before it held a relayed address leads to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// The next address is being asked now.
    Next(SocketAddr),
    /// Every address failed; all are asked again after this long.
    RetryIn(Duration),
    /// The server refused, which asking again will not change.
    GiveUp,
}

impl Failover {
    /// The first allocation, on the first address.
    pub fn start(server: TurnServer, now: Instant) -> Option<(Self, Allocation)> {
        let failover = Self {
            server,
            at: 0,
            started: now,
            retry_at: None,
            rounds: 0,
        };
        let allocation = failover.allocate(now)?;
        Some((failover, allocation))
    }

    /// The next address's allocation when the one out has heard nothing from
    /// its server for [`SILENCE_BEFORE_FAILOVER`] and the round has another.
    /// The last address keeps its whole retransmit schedule.
    pub fn on_silence(&mut self, now: Instant, current: &Allocation) -> Option<Allocation> {
        if current.heard()
            || now.saturating_duration_since(self.started) < SILENCE_BEFORE_FAILOVER
            || self.at + 1 >= self.server.addrs.len()
        {
            return None;
        }
        self.advance(now)
    }

    /// The allocation out failed before it held a relayed address.
    pub fn on_failed(&mut self, now: Instant, failure: Failure) -> (Outcome, Option<Allocation>) {
        if !matches!(failure, Failure::Unanswered(_)) {
            // past the last address, with no round to come: nothing is due
            self.at = self.server.addrs.len();
            return (Outcome::GiveUp, None);
        }
        if self.at + 1 < self.server.addrs.len() {
            if let Some(allocation) = self.advance(now) {
                return (Outcome::Next(allocation.server()), Some(allocation));
            }
        }
        let wait = FIRST_RETRY
            .saturating_mul(1 << self.rounds.min(8))
            .min(RETRY_CAP);
        self.rounds += 1;
        self.retry_at = Some(now + wait);
        (Outcome::RetryIn(wait), None)
    }

    /// A new round's first allocation, once its wait is over.
    pub fn poll(&mut self, now: Instant) -> Option<Allocation> {
        if self.retry_at.is_none_or(|at| now < at) {
            return None;
        }
        self.retry_at = None;
        self.at = 0;
        self.started = now;
        self.allocate(now)
    }

    /// When [`poll`](Self::poll) or [`on_silence`](Self::on_silence) may next
    /// have something to do.
    pub fn deadline(&self) -> Option<Instant> {
        self.retry_at.or_else(|| {
            (self.at + 1 < self.server.addrs.len()).then(|| self.started + SILENCE_BEFORE_FAILOVER)
        })
    }

    fn advance(&mut self, now: Instant) -> Option<Allocation> {
        self.at += 1;
        self.started = now;
        self.allocate(now)
    }

    fn allocate(&self, now: Instant) -> Option<Allocation> {
        let addr = *self.server.addrs.get(self.at)?;
        Some(Allocation::new(
            addr,
            self.server.username.clone(),
            self.server.password.expose(),
            now,
        ))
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
mod failover_tests {
    use super::*;

    fn server(addrs: &[&str]) -> TurnServer {
        TurnServer {
            addrs: addrs.iter().map(|a| a.parse().expect("an address")).collect(),
            username: "1700000000:owlette".to_owned(),
            password: Secret::for_tests("not-a-real-credential"),
        }
    }

    const PRIMARY: &str = "141.101.90.1:3478";
    const ALTERNATE: &str = "141.101.90.1:443";

    #[test]
    fn a_silent_address_gives_way_to_the_next_after_two_seconds() {
        let t0 = Instant::now();
        let (mut failover, first) =
            Failover::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        assert_eq!(first.server(), PRIMARY.parse().expect("an address"));
        assert_eq!(failover.deadline(), Some(t0 + SILENCE_BEFORE_FAILOVER));

        let early = t0 + SILENCE_BEFORE_FAILOVER - Duration::from_millis(1);
        assert!(failover.on_silence(early, &first).is_none());
        let second = failover
            .on_silence(t0 + SILENCE_BEFORE_FAILOVER, &first)
            .expect("the next address");
        assert_eq!(second.server(), ALTERNATE.parse().expect("an address"));

        // the last address keeps its whole retransmit schedule
        assert!(failover
            .on_silence(t0 + SILENCE_BEFORE_FAILOVER * 10, &second)
            .is_none());
        assert_eq!(failover.deadline(), None);
    }

    #[test]
    fn a_round_with_no_answer_is_asked_again_later_and_later() {
        let t0 = Instant::now();
        let unanswered = Failure::Unanswered(Method::Allocate);
        let (mut failover, _) = Failover::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");

        let (outcome, next) = failover.on_failed(t0, unanswered);
        assert_eq!(outcome, Outcome::Next(ALTERNATE.parse().expect("an address")));
        assert!(next.is_some());

        let (outcome, next) = failover.on_failed(t0, unanswered);
        assert_eq!(outcome, Outcome::RetryIn(FIRST_RETRY));
        assert!(next.is_none());
        assert_eq!(failover.deadline(), Some(t0 + FIRST_RETRY));
        assert!(failover.poll(t0 + FIRST_RETRY - Duration::from_millis(1)).is_none());
        let again = failover.poll(t0 + FIRST_RETRY).expect("a new round");
        assert_eq!(again.server(), PRIMARY.parse().expect("an address"));
        assert!(failover.poll(t0 + FIRST_RETRY * 2).is_none(), "one round at a time");

        let t1 = t0 + FIRST_RETRY;
        failover.on_failed(t1, unanswered);
        let (outcome, _) = failover.on_failed(t1, unanswered);
        assert_eq!(outcome, Outcome::RetryIn(FIRST_RETRY * 2));
        for _ in 0..10 {
            failover.poll(Instant::now() + RETRY_CAP * 100);
            failover.on_failed(t1, unanswered);
            failover.on_failed(t1, unanswered);
        }
        failover.poll(Instant::now() + RETRY_CAP * 100);
        failover.on_failed(t1, unanswered);
        assert_eq!(failover.on_failed(t1, unanswered).0, Outcome::RetryIn(RETRY_CAP));
    }

    #[test]
    fn a_refusal_is_not_asked_again() {
        let t0 = Instant::now();
        let (mut failover, _) = Failover::start(server(&[PRIMARY, ALTERNATE]), t0).expect("an address");
        let refused = Failure::Refused {
            method: Method::Allocate,
            code: 401,
        };
        let (outcome, next) = failover.on_failed(t0, refused);
        assert_eq!(outcome, Outcome::GiveUp);
        assert!(next.is_none());
        assert_eq!(failover.deadline(), None);
        assert!(failover.poll(t0 + RETRY_CAP * 2).is_none());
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
