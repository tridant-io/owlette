//! ICE policy: peer-to-peer first, relay fallback, and relay to direct
//! promotion by ICE restart.
//!
//! The host answers (plan.md D8), so it is the ICE *controlled* agent: it never
//! nominates and it cannot move the session onto a better pair by itself. Every
//! lever it does have is here — what it gathers, what it accepts from the
//! viewer, and when it asks for a restart.
//!
//! # What this module decides
//!
//! 1. **Trickle everything, on one bundled transport with rtcp-mux.** Both are
//!    the browser's side of the negotiation (`web/lib/swoop/peer.ts` sets
//!    `bundlePolicy: "max-bundle"` and `rtcpMuxPolicy: "require"`); the host's
//!    side is that a candidate goes out the moment it exists rather than at
//!    end-of-gathering, which is what [`crate::transport::rtc::RtcPeer::add_local_candidate`]
//!    already does.
//! 2. **Never an ICE-TCP host candidate** ([`LOCAL_TRANSPORT`]). RFC 6544
//!    exists, but Chrome and Firefox gather no *direct* TCP candidates at all —
//!    their only TCP candidates are `tcptype active` toward a TURN-TCP server.
//!    A passive listener here is therefore unreachable from every browser we
//!    serve, and a candidate nobody can connect to is a pair every check has to
//!    walk through first.
//! 3. **Resolve the viewer's `.local` mDNS candidates.** Chrome and Firefox
//!    replace private IPv4 host candidates with random `*.local` names, and a
//!    peer that does not resolve them has no same-LAN direct path at all. On a
//!    NAT that does not hairpin, srflx↔srflx fails too, so a session between an
//!    operator and a signage player on the *same LAN* falls all the way to
//!    relay — the worst outcome on the most favourable network (research 04
//!    §2.6/§2.7).
//! 4. **One deliberate promotion attempt, and recovery restarts.** See below.
//!
//! # This module does not classify the path
//!
//! [`crate::transport::budget`] (Task 7.6) is what turns the selected candidate
//! pair into a `PathProfile` and a rate budget. The only thing asked here is the
//! yes/no in [`IceEvent::Connected`] — *is the pair we are on a relayed one* —
//! because that is the promotion timer's whole input. The two are deliberately
//! not merged: one answers "how fast may we send", this one answers "should we
//! renegotiate", and a module that did both would have to be called from both
//! places.
//!
//! # Promotion, and why it is capped at one
//!
//! RFC 8445 has no in-band way to move to a better pair once ICE has concluded
//! (§8.1.2 stops the checks; §2.4 says restart instead), and
//! `draft-thatcher-ice-renomination` expired in 2016 with no standing. So a
//! session that came up on relay because the direct pair gathered late stays on
//! relay forever unless somebody restarts ICE. One restart, [`PROMOTION_PROBE`]
//! after the pair was selected, is worth its renegotiation. A second one is
//! not: on a network that genuinely cannot do peer-to-peer every attempt costs
//! a renegotiation and lands back on relay, which is a reconnect every three
//! seconds for as long as the session lasts.
//!
//! # `disconnected` is acted on, `failed` is too late
//!
//! Consent freshness (RFC 7675) stops transmission on a 5-tuple 30 s after the
//! last valid response, and a lid close or a Wi-Fi roam produces exactly that
//! silence. Waiting for `failed` spends those 30 s with no picture, so a link
//! that is still down [`DISCONNECTED_GRACE`] after it went quiet is restarted.
//! [`RESTART_COOLDOWN`] is what keeps that from becoming a loop when the
//! network is flapping — `NotifyIpInterfaceChange` in particular fires once per
//! interface, so a VPN coming up is a burst and not an event.
//!
//! A link that is still down [`DISCONNECTED_LIMIT`] after it went is given up
//! on, and the session ends that viewer. Until then the viewer is held,
//! because a lid, a roam or a page re-dialing the room comes back.
//!
//! # `checking` is bounded too
//!
//! A restart flushes str0m's pairs and remote candidates, and a browser's
//! restart offer carries none: its candidates trickle after it. str0m counts
//! an ICE agent with no remote candidate as still possible, so if they never
//! come it stays in `checking` for good and never says `disconnected`
//! (TEC-A4D, 2026-11-10: a viewer whose page went away mid-restart sat on the
//! roster for hours, its records overflowing the queue). Checking is not a
//! lost path, so no frame waits on it; but checking that has found no pair
//! [`DISCONNECTED_LIMIT`] after it began is given up on the same way, the
//! first negotiation included.
//!
//! # Logging
//!
//! Nothing here logs. Every decision is returned to the caller, which is the
//! layer that knows the session id and owns the sink — and it keeps the rule
//! that a candidate's address never appears in a record beside a credential
//! trivially true of this file.
//!
//! # The interface watcher's hardware test
//!
//! Off Windows the watcher walks `getifaddrs`, and one `#[ignore]`d test prints
//! what a walk sees. From the working directory `agent/swoop`, on a Mac:
//!
//! ```text
//! CMAKE_POLICY_VERSION_MINIMUM=3.5 cargo test --locked --no-default-features \
//!     --features encode-videotoolbox,audio-opus --lib -- --ignored --nocapture ice_policy
//! ```
//!
//! It reads the interface list and changes nothing on the machine.

use std::net::IpAddr;
use std::time::{Duration, Instant};

/// How long a relayed pair may stand before the one promotion restart.
pub const PROMOTION_PROBE: Duration = Duration::from_secs(3);

/// How long `disconnected` may stand before a restart. Consent freshness kills
/// media at 30 s, so this is early on purpose.
pub const DISCONNECTED_GRACE: Duration = Duration::from_secs(2);

/// How long `disconnected` may stand before the viewer is given up on. The
/// clock starts at str0m's `Disconnected` edge, which comes 15–25 s after the
/// last packet, so the viewer goes 75–85 s after its path fell silent. The
/// page bounds its own restart at 10 s, counted only while its signalling
/// socket is open, so a viewer whose whole network dropped can come back
/// through a re-dial and still find its peer; a path gone for longer is a
/// new session. ICE checking that finds no pair is given up on this long
/// after it began.
pub const DISCONNECTED_LIMIT: Duration = Duration::from_secs(60);

/// The floor between two recovery restarts. An ICE restart is a renegotiation
/// and a fresh gathering; issuing them faster than they can complete is how a
/// flapping adapter turns into a restart loop.
pub const RESTART_COOLDOWN: Duration = Duration::from_secs(5);

/// The only transport the host gathers a local candidate on. See §2 of the
/// module doc — an ICE-TCP host candidate is unreachable from a browser.
pub const LOCAL_TRANSPORT: &str = "udp";

/// The mDNS suffix Chrome and Firefox obfuscate host candidates with.
const MDNS_SUFFIX: &str = ".local";

// ------------------------------------------------------------ candidates ---

/// A candidate's `typ`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CandidateKind {
    Host,
    Srflx,
    Prflx,
    Relay,
}

impl CandidateKind {
    fn parse(token: &str) -> Option<Self> {
        match token {
            "host" => Some(Self::Host),
            "srflx" => Some(Self::Srflx),
            "prflx" => Some(Self::Prflx),
            "relay" => Some(Self::Relay),
            _ => None,
        }
    }

    /// Whether a pair built on this candidate goes through a TURN server.
    pub fn is_relayed(self) -> bool {
        self == Self::Relay
    }
}

/// The parts of an SDP `candidate:` attribute this module acts on.
///
/// Borrowed rather than owned: every caller has the line in hand and the only
/// thing built from it is the rewritten form in [`Admission::Resolved`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedCandidate<'a> {
    /// The ICE component: 1 is RTP, and with rtcp-mux the only one there is.
    pub component: u16,
    /// `udp`, `tcp`, `ssltcp`, lowercased by the sender or not.
    pub transport: &'a str,
    /// The connection address, which is an IP literal or an mDNS name.
    pub address: &'a str,
    pub port: u16,
    pub kind: CandidateKind,
}

impl<'a> ParsedCandidate<'a> {
    /// Is the connection address one of the browser's `*.local` names?
    pub fn is_mdns(&self) -> bool {
        // `.local.` with the root dot is legal and Chrome does not send it;
        // accept it anyway rather than dropping the candidate over a dot.
        let name = self.address.trim_end_matches('.');
        name.len() > MDNS_SUFFIX.len() && name.to_ascii_lowercase().ends_with(MDNS_SUFFIX)
    }

    fn is_udp(&self) -> bool {
        self.transport.eq_ignore_ascii_case(LOCAL_TRANSPORT)
    }
}

/// Parse an SDP candidate attribute value, with or without the `candidate:`
/// prefix.
///
/// `foundation component transport priority address port typ kind [...]` —
/// everything past `kind` (`raddr`, `rport`, `tcptype`, `generation`, …) is
/// somebody else's business and is left alone.
pub fn parse_candidate(sdp: &str) -> Option<ParsedCandidate<'_>> {
    let body = sdp.trim();
    let body = body.strip_prefix("candidate:").unwrap_or(body);
    let mut fields = body.split_ascii_whitespace();

    let _foundation = fields.next()?;
    let component = fields.next()?.parse().ok()?;
    let transport = fields.next()?;
    let _priority = fields.next()?;
    let address = fields.next()?;
    let port = fields.next()?.parse().ok()?;
    if fields.next()? != "typ" {
        return None;
    }
    let kind = CandidateKind::parse(fields.next()?)?;

    Some(ParsedCandidate {
        component,
        transport,
        address,
        port,
        kind,
    })
}

/// Why a viewer's candidate was not handed to the ICE agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DropReason {
    /// Not a candidate attribute this parser understands.
    Malformed,
    /// A `tcptype active` candidate toward a TURN-TCP server. The host's
    /// transport is one UDP socket, so there is nothing to pair it with.
    Tcp,
    /// A `.local` name the resolver could not answer — mDNS does not cross
    /// subnets and plenty of switches suppress multicast.
    UnresolvedMdns,
    /// A component other than RTP's. str0m is rtcp-mux only and refuses it
    /// anyway; refused here, its number reaches the log, which str0m's own
    /// refusal never said (TEC-B4A, 2026-12-06: eight refused host
    /// candidates from a headless Chromium, the number unknown).
    NotRtp(u16),
}

/// What to do with one candidate the viewer trickled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Admission {
    /// Hand it to the ICE agent as it arrived.
    Accept,
    /// Hand it to the ICE agent with the mDNS name replaced by the address it
    /// resolved to — str0m parses candidates into `SocketAddr` and has no
    /// resolver of its own.
    Resolved(String),
    Drop(DropReason),
}

/// The seam the `.local` lookup goes through, so the admission rules above are
/// testable without a LAN.
pub trait MdnsResolver {
    /// `None` when the name does not resolve. Blocking; see [`SystemResolver`].
    fn resolve(&self, name: &str) -> Option<IpAddr>;
}

/// The machine's own resolver.
///
/// One call on every system: `getaddrinfo`, behind `to_socket_addrs`, reaches
/// whatever answers `*.local` there. On Windows that is the DNS Client, which
/// resolves it by mDNS; `GetAddrInfoExW` and `DnsQueryEx` reach it too, and
/// their `Ex` forms buy cancellation and an explicit timeout, which cost a
/// manifest entry and buy nothing a worker thread does not already give. On
/// macOS it is mDNSResponder. On Linux it is nss-mdns where that is installed,
/// and a name nothing answers is `None`, which costs same-LAN direct paths and
/// nothing else. It **blocks**, for as long as the resolver takes to give up,
/// so it is called off the session loop or not at all.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemResolver;

impl MdnsResolver for SystemResolver {
    fn resolve(&self, name: &str) -> Option<IpAddr> {
        use std::net::ToSocketAddrs;

        // Port 0: the answer wanted is the address, and `to_socket_addrs`
        // needs a port to build one at all.
        (name, 0u16)
            .to_socket_addrs()
            .ok()?
            .map(|addr| addr.ip())
            .next()
    }
}

/// A resolver that never looks anything up, for the session thread, which
/// must not block: it admits addresses, and [`needs_lookup`] keeps names away.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoLookup;

impl MdnsResolver for NoLookup {
    fn resolve(&self, _name: &str) -> Option<IpAddr> {
        None
    }
}

/// Whether admitting this candidate needs the system resolver: only a
/// `.local` name does. Everything else is decided without a lookup.
pub fn needs_lookup(sdp: &str) -> bool {
    parse_candidate(sdp).is_some_and(|parsed| parsed.is_mdns())
}

/// Whether the host may gather a local candidate on this transport.
pub fn gathers_local_transport(transport: &str) -> bool {
    transport.eq_ignore_ascii_case(LOCAL_TRANSPORT)
}

/// Decide what to do with a candidate the viewer trickled.
pub fn admit_remote<R: MdnsResolver + ?Sized>(sdp: &str, resolver: &R) -> Admission {
    let Some(parsed) = parse_candidate(sdp) else {
        return Admission::Drop(DropReason::Malformed);
    };
    if !parsed.is_udp() {
        return Admission::Drop(DropReason::Tcp);
    }
    if parsed.component != 1 {
        return Admission::Drop(DropReason::NotRtp(parsed.component));
    }
    if !parsed.is_mdns() {
        return Admission::Accept;
    }
    match resolver.resolve(parsed.address) {
        Some(addr) => Admission::Resolved(rewrite_address(sdp, parsed.address, addr)),
        None => Admission::Drop(DropReason::UnresolvedMdns),
    }
}

/// Replace the connection-address field, and only that one, leaving every other
/// field of the attribute byte-identical.
fn rewrite_address(sdp: &str, address: &str, resolved: IpAddr) -> String {
    let mut out = String::with_capacity(sdp.len() + 16);
    let mut replaced = false;
    for (i, field) in sdp.trim().split_ascii_whitespace().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        // Field 4 is the connection address, counting the `candidate:`-prefixed
        // foundation as field 0. The equality check is belt and braces: an
        // mDNS name cannot appear anywhere else in the attribute.
        if i == 4 && !replaced && field == address {
            out.push_str(&resolved.to_string());
            replaced = true;
        } else {
            out.push_str(field);
        }
    }
    out
}

// --------------------------------------------------------- the decisions ---

/// What the transport tells the policy. Edges only: there is no periodic tick
/// to report, and [`IcePolicy::poll`] is what runs the timers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IceEvent {
    /// ICE selected a pair and media can flow. `relayed` comes from that pair's
    /// own candidate type — see the module doc on why the classification proper
    /// lives in [`crate::transport::budget`].
    Connected { relayed: bool },
    /// The selected pair changed under a live session.
    PairChanged { relayed: bool },
    /// No pair yet, and checks are running: the first negotiation, or a
    /// restart until its new pair is nominated.
    Checking,
    /// Checks are failing but the pair has not been given up on yet. str0m's
    /// agent has no `failed` state: this is the last word it gives.
    Disconnected,
    /// A network interface came up, went down or changed address.
    InterfaceChanged,
}

/// Why the policy is asking for an ICE restart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestartReason {
    /// The one promotion attempt: still on relay [`PROMOTION_PROBE`] after the
    /// pair was selected.
    RelayPromotion,
    /// `disconnected` outlasted [`DISCONNECTED_GRACE`].
    LinkDown,
    /// The machine's interfaces changed under a live session.
    InterfaceChanged,
}

/// What the caller is asked to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IceAction {
    /// Restart ICE with refreshed candidates. On this crate's side that is a
    /// fresh `accept_offer` once the browser re-offers, which is why the host
    /// asks for it rather than doing it.
    RestartIce(RestartReason),
    /// The link has been down, or ICE checking without a pair, for
    /// [`DISCONNECTED_LIMIT`] in a row: end this viewer. Asked once per episode.
    GiveUp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Promotion {
    /// No relayed pair standing.
    Idle,
    /// A relayed pair has been selected since this instant.
    Armed(Instant),
    /// The one attempt is gone.
    Spent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Link {
    /// Before the first `Connected`, and after one.
    Up,
    /// Quiet since this instant.
    Down(Instant),
    /// A restart has been asked for; the next `Connected` clears it.
    Restarting,
}

/// The host's ICE state machine.
///
/// Sans-IO and driven by exactly one thread: [`observe`](Self::observe) for
/// every edge, [`poll`](Self::poll) once per turn for the timers. It owns no
/// socket, no clock and no thread — `now` is the caller's, so a test runs the
/// three-second promotion window without waiting three seconds.
#[derive(Debug)]
pub struct IcePolicy {
    promotion: Promotion,
    link: Link,
    /// When the link went down, kept through the restart `link` moves on to,
    /// so the give-up clock runs from the loss and not from the ask.
    down_since: Option<Instant>,
    /// When ICE last started checking with no pair, until one is nominated.
    /// Not a lost path, so no frame waits on it; it has its own give-up clock
    /// because str0m never reports `disconnected` for an ICE agent that has no
    /// remote candidate to check.
    checking_since: Option<Instant>,
    last_restart: Option<Instant>,
    restarts: u32,
}

impl Default for IcePolicy {
    fn default() -> Self {
        Self::new()
    }
}

impl IcePolicy {
    pub fn new() -> Self {
        Self {
            promotion: Promotion::Idle,
            link: Link::Up,
            down_since: None,
            checking_since: None,
            last_restart: None,
            restarts: 0,
        }
    }

    /// How long the link has been down, while it is.
    pub fn down_for(&self, now: Instant) -> Option<Duration> {
        self.down_since
            .map(|since| now.saturating_duration_since(since))
    }

    /// Restarts this policy has asked for, over the life of the session.
    pub fn restarts(&self) -> u32 {
        self.restarts
    }

    /// True once the single promotion attempt has been used.
    pub fn promotion_spent(&self) -> bool {
        self.promotion == Promotion::Spent
    }

    /// Feed one edge. Returns the action it caused, if any.
    pub fn observe(&mut self, now: Instant, event: IceEvent) -> Option<IceAction> {
        match event {
            IceEvent::Connected { relayed } | IceEvent::PairChanged { relayed } => {
                self.link = Link::Up;
                self.down_since = None;
                self.checking_since = None;
                self.arm_promotion(now, relayed);
                None
            }
            IceEvent::Disconnected => {
                // Already down, or already restarting: keep the first instant,
                // or the grace window restarts with every repeat of the event.
                if self.link == Link::Up {
                    self.link = Link::Down(now);
                }
                self.down_since.get_or_insert(now);
                None
            }
            IceEvent::Checking => {
                self.checking_since.get_or_insert(now);
                None
            }
            IceEvent::InterfaceChanged => self.restart(now, RestartReason::InterfaceChanged),
        }
    }

    /// Run the timers. Cheap enough for the session's own loop.
    pub fn poll(&mut self, now: Instant) -> Option<IceAction> {
        let past_limit = |since: Option<Instant>| {
            since.is_some_and(|at| now.saturating_duration_since(at) >= DISCONNECTED_LIMIT)
        };
        if past_limit(self.down_since) || past_limit(self.checking_since) {
            self.down_since = None;
            self.checking_since = None;
            return Some(IceAction::GiveUp);
        }
        if let Link::Down(since) = self.link {
            if now.duration_since(since) >= DISCONNECTED_GRACE {
                if let Some(action) = self.restart(now, RestartReason::LinkDown) {
                    return Some(action);
                }
            }
        }
        if let Promotion::Armed(since) = self.promotion {
            if now.duration_since(since) >= PROMOTION_PROBE {
                // Spent whether or not the cooldown lets it out: the attempt
                // was owed to a pair that has since been restarted anyway, and
                // holding it armed is how one attempt becomes several.
                self.promotion = Promotion::Spent;
                return self.restart(now, RestartReason::RelayPromotion);
            }
        }
        None
    }

    fn arm_promotion(&mut self, now: Instant, relayed: bool) {
        self.promotion = match (self.promotion, relayed) {
            (Promotion::Spent, _) => Promotion::Spent,
            (Promotion::Armed(since), true) => Promotion::Armed(since),
            (_, true) => Promotion::Armed(now),
            // A direct pair needs no promotion, and disarming rather than
            // spending leaves the attempt for a later fall back to relay.
            (_, false) => Promotion::Idle,
        };
    }

    fn restart(&mut self, now: Instant, reason: RestartReason) -> Option<IceAction> {
        if let Some(last) = self.last_restart {
            if now.duration_since(last) < RESTART_COOLDOWN {
                return None;
            }
        }
        self.last_restart = Some(now);
        self.restarts += 1;
        if reason != RestartReason::RelayPromotion {
            self.link = Link::Restarting;
        }
        Some(IceAction::RestartIce(reason))
    }
}

// -------------------------------------------------------- interface watch ---

/// Windows interface-change notifications, as a flag the session loop reads.
///
/// `NotifyIpInterfaceChange` calls back on an OS thread pool thread, so the
/// callback does the least it can: set a flag. The session turns that into one
/// [`IceEvent::InterfaceChanged`], and [`RESTART_COOLDOWN`] is what makes a
/// burst — one callback per interface, which is what a VPN coming up looks like
/// — into a single restart.
#[cfg(windows)]
pub mod ifwatch {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    /// `MIB_NOTIFICATION_TYPE` is an `int`; the row pointer is optional and
    /// this callback does not read it.
    type ChangeCallback =
        unsafe extern "system" fn(context: *const c_void, row: *const c_void, kind: i32);

    // iphlpapi, declared here rather than through the `windows` crate: the
    // manifest names one feature list for the whole crate and this wave does
    // not edit it. Two entry points, both documented stable since Vista.
    #[link(name = "iphlpapi")]
    unsafe extern "system" {
        fn NotifyIpInterfaceChange(
            family: u16,
            callback: ChangeCallback,
            context: *const c_void,
            initial_notification: u8,
            handle: *mut *mut c_void,
        ) -> u32;
        fn CancelMibChangeNotify2(handle: *mut c_void) -> u32;
    }

    /// `AF_UNSPEC` — IPv4 and IPv6 both, because either one changing can move
    /// which candidates are reachable.
    const AF_UNSPEC: u16 = 0;
    const NO_ERROR: u32 = 0;

    unsafe extern "system" fn on_change(context: *const c_void, _row: *const c_void, _kind: i32) {
        if context.is_null() {
            return;
        }
        // The registration holds an `Arc` to the same flag for as long as the
        // notification is live, and `CancelMibChangeNotify2` does not return
        // until no callback is running — so this pointer is valid here.
        unsafe { &*context.cast::<AtomicBool>() }.store(true, Ordering::Relaxed);
    }

    /// A live registration. Cancelled on drop.
    #[derive(Debug)]
    pub struct InterfaceWatcher {
        handle: *mut c_void,
        changed: Arc<AtomicBool>,
    }

    // The handle is only ever used by this struct, on whichever thread owns it;
    // the flag behind it is atomic. The raw pointer is what stops the compiler
    // seeing that for itself.
    unsafe impl Send for InterfaceWatcher {}

    impl InterfaceWatcher {
        /// Register for interface changes. `Err` is the Win32 error code, and a
        /// caller that cannot register carries on without the restart trigger
        /// rather than failing the session.
        pub fn start() -> Result<Self, u32> {
            let changed = Arc::new(AtomicBool::new(false));
            let context = Arc::as_ptr(&changed).cast::<c_void>();
            let mut handle: *mut c_void = std::ptr::null_mut();
            // No initial notification: the flag means "something changed since
            // we started", and an unconditional callback at registration would
            // make it mean "we started".
            let rc = unsafe {
                NotifyIpInterfaceChange(AF_UNSPEC, on_change, context, 0, &raw mut handle)
            };
            if rc != NO_ERROR {
                return Err(rc);
            }
            Ok(Self { handle, changed })
        }

        /// Take the flag: true once per burst of changes, then false again.
        pub fn take_changed(&self) -> bool {
            self.changed.swap(false, Ordering::Relaxed)
        }
    }

    impl Drop for InterfaceWatcher {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                // Returns only once every in-flight callback has finished, so
                // the `Arc` below it is safe to drop after this.
                unsafe { CancelMibChangeNotify2(self.handle) };
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

/// The interface set as one number: every (interface name, address) pair,
/// collected into a sorted set first, so the order the system lists them in
/// never reads as a change.
#[cfg(any(unix, test))]
fn interface_set_hash(entries: &[(String, IpAddr)]) -> u64 {
    use std::collections::BTreeSet;
    use std::hash::{DefaultHasher, Hash, Hasher};

    let set: BTreeSet<&(String, IpAddr)> = entries.iter().collect();
    let mut hasher = DefaultHasher::new();
    set.hash(&mut hasher);
    hasher.finish()
}

/// Interface changes off Windows, as the same flag the session loop reads.
///
/// There is no portable change notification: macOS has `SCDynamicStore` and
/// the routing socket, Linux has netlink, and each wants a run loop or a
/// protocol of its own. A walk of `getifaddrs` is the same few lines on both
/// and cheap, so a thread of its own walks it every two seconds and sets the
/// flag when the hash of the interface set moves. The session loop never
/// waits on a walk. A burst (a VPN bringing up a tunnel, a roam dropping one
/// lease and taking another) lands in one or two walks, and
/// [`RESTART_COOLDOWN`] folds those into one restart, as it does on Windows.
#[cfg(unix)]
pub mod ifwatch {
    use std::ffi::{c_int, CStr};
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{self, RecvTimeoutError};
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::Duration;

    use super::interface_set_hash;

    /// A roam is seen about as soon as a quiet link would be
    /// ([`super::DISCONNECTED_GRACE`]).
    const WALK_INTERVAL: Duration = Duration::from_secs(2);

    /// A live walking thread. Stopped and joined on drop.
    #[derive(Debug)]
    pub struct InterfaceWatcher {
        changed: Arc<AtomicBool>,
        stop: mpsc::Sender<()>,
        thread: Option<JoinHandle<()>>,
    }

    impl InterfaceWatcher {
        /// Start the walking thread. `Err` is the errno of a thread that could
        /// not be spawned, and the caller carries on without the restart
        /// trigger, as it does on Windows.
        pub fn start() -> Result<Self, u32> {
            let changed = Arc::new(AtomicBool::new(false));
            let (stop, stopped) = mpsc::channel();
            let flag = Arc::clone(&changed);
            let thread = std::thread::Builder::new()
                .name("swoop-ifwatch".to_owned())
                .spawn(move || watch(&flag, &stopped))
                .map_err(|e| {
                    e.raw_os_error()
                        .and_then(|code| u32::try_from(code).ok())
                        .unwrap_or(0)
                })?;
            Ok(Self {
                changed,
                stop,
                thread: Some(thread),
            })
        }

        /// Take the flag: true once per change of the interface set, then
        /// false again.
        pub fn take_changed(&self) -> bool {
            self.changed.swap(false, Ordering::Relaxed)
        }
    }

    impl Drop for InterfaceWatcher {
        fn drop(&mut self) {
            // Ends the thread's wait at once, so the join costs at most a walk
            // already in progress. A thread that is already gone makes the
            // send fail, and there is nothing to wake.
            let _ = self.stop.send(());
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    /// The thread: a baseline walk, then one walk per interval until the
    /// watcher is dropped. The flag means "changed since we started", so the
    /// baseline sets nothing. A failed walk is no news, and the next one is
    /// compared with the last set actually seen.
    fn watch(changed: &AtomicBool, stop: &mpsc::Receiver<()>) {
        let mut last = walk().map(|set| interface_set_hash(&set));
        loop {
            match stop.recv_timeout(WALK_INTERVAL) {
                Err(RecvTimeoutError::Timeout) => {}
                Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
            }
            let Some(now) = walk().map(|set| interface_set_hash(&set)) else {
                continue;
            };
            if last.is_some_and(|seen| seen != now) {
                changed.store(true, Ordering::Relaxed);
            }
            last = Some(now);
        }
    }

    /// Every (interface name, address) pair that carries an IPv4 or IPv6
    /// address, or `None` when `getifaddrs` fails. Both families, as on
    /// Windows: either one changing can move which candidates are reachable.
    /// Link-layer entries (`AF_LINK` on macOS, `AF_PACKET` on Linux) carry no
    /// address ICE could use and are skipped.
    pub(super) fn walk() -> Option<Vec<(String, IpAddr)>> {
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        // SAFETY: on success `head` is a list the system allocated; it is
        // only read below and handed back to `freeifaddrs` exactly once.
        if unsafe { libc::getifaddrs(&raw mut head) } != 0 {
            return None;
        }
        let mut set = Vec::new();
        let mut entry = head;
        while !entry.is_null() {
            // SAFETY: a node of the list above, alive until `freeifaddrs`.
            let node = unsafe { &*entry };
            if !node.ifa_name.is_null() {
                // SAFETY: `ifa_addr` is null or a sockaddr sized by its family,
                // and `ifa_name` a NUL-terminated name, both alive with the node.
                if let Some(address) = unsafe { address_of(node.ifa_addr) } {
                    let name = unsafe { CStr::from_ptr(node.ifa_name) };
                    set.push((name.to_string_lossy().into_owned(), address));
                }
            }
            entry = node.ifa_next;
        }
        // SAFETY: the list `getifaddrs` returned, freed once, not read after.
        unsafe { libc::freeifaddrs(head) };
        Some(set)
    }

    /// The IP address in one `sockaddr`, when it holds one.
    ///
    /// `addr` must be null or point at a `sockaddr` as long as its family says.
    /// Only `sa_family` is read before the family is known: it follows `sa_len`
    /// on macOS and comes first on Linux, and `libc` spells the struct for
    /// each, so the one field access is right on both.
    unsafe fn address_of(addr: *const libc::sockaddr) -> Option<IpAddr> {
        if addr.is_null() {
            return None;
        }
        // SAFETY: non-null, and the caller vouches for the rest.
        match c_int::from(unsafe { (*addr).sa_family }) {
            libc::AF_INET => {
                // SAFETY: an AF_INET sockaddr is a sockaddr_in.
                let v4 = unsafe { addr.cast::<libc::sockaddr_in>().read_unaligned() };
                Some(IpAddr::V4(Ipv4Addr::from(u32::from_be(v4.sin_addr.s_addr))))
            }
            libc::AF_INET6 => {
                // SAFETY: an AF_INET6 sockaddr is a sockaddr_in6.
                let v6 = unsafe { addr.cast::<libc::sockaddr_in6>().read_unaligned() };
                Some(IpAddr::V6(Ipv6Addr::from(v6.sin6_addr.s6_addr)))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::net::Ipv4Addr;

    /// A resolver with a fixed table, so `.local` handling is testable off a
    /// LAN and without multicast.
    struct FakeResolver(HashMap<String, IpAddr>);

    impl FakeResolver {
        fn with(name: &str, addr: [u8; 4]) -> Self {
            let mut table = HashMap::new();
            table.insert(name.to_string(), IpAddr::V4(Ipv4Addr::from(addr)));
            Self(table)
        }

        fn empty() -> Self {
            Self(HashMap::new())
        }
    }

    impl MdnsResolver for FakeResolver {
        fn resolve(&self, name: &str) -> Option<IpAddr> {
            self.0.get(name).copied()
        }
    }

    const MDNS_NAME: &str = "5d2e0a1b-3c4d-4e5f-8a9b-0c1d2e3f4a5b.local";

    fn mdns_line() -> String {
        format!("candidate:1 1 udp 2122260223 {MDNS_NAME} 51234 typ host generation 0")
    }

    // ---------------------------------------------------------- parsing ---

    #[test]
    fn parses_with_and_without_the_prefix() {
        let with = parse_candidate("candidate:1 1 udp 2122260223 192.168.1.9 51234 typ host")
            .expect("prefixed");
        let without =
            parse_candidate("1 1 udp 2122260223 192.168.1.9 51234 typ host").expect("bare");
        assert_eq!(with, without);
        assert_eq!(with.address, "192.168.1.9");
        assert_eq!(with.port, 51234);
        assert_eq!(with.kind, CandidateKind::Host);
        assert!(!with.is_mdns());
    }

    #[test]
    fn reads_every_candidate_type() {
        for (token, kind) in [
            ("host", CandidateKind::Host),
            ("srflx", CandidateKind::Srflx),
            ("prflx", CandidateKind::Prflx),
            ("relay", CandidateKind::Relay),
        ] {
            let line = format!("candidate:1 1 udp 1 1.2.3.4 1 typ {token}");
            let parsed = parse_candidate(&line).expect("parses");
            assert_eq!(parsed.kind, kind);
            assert_eq!(parsed.kind.is_relayed(), kind == CandidateKind::Relay);
        }
    }

    /// Only a name waits on the resolver thread: a viewer's srflx and relay
    /// candidates queued behind its `.local` one waited a second each time
    /// (TEC-B4A, 2026-12-06 13:56:59: the srflx admitted 1.15 s after the
    /// offer, the moment the name's lookup came back).
    #[test]
    fn only_a_name_needs_a_lookup_and_an_address_is_admitted_without_one() {
        assert!(needs_lookup(&mdns_line()));
        for line in [
            "candidate:1 1 udp 2122260223 192.168.1.9 51234 typ host",
            "candidate:2 1 udp 1677729535 47.146.118.47 54519 typ srflx raddr 0.0.0.0 rport 0",
            "candidate:3 1 udp 41885439 104.30.148.138 17158 typ relay raddr 47.146.118.47 rport 54519",
            "candidate:4 1 tcp 1518280447 192.168.1.9 9 typ host tcptype active",
            "not a candidate",
        ] {
            assert!(!needs_lookup(line), "{line}");
        }
        assert_eq!(
            admit_remote("candidate:2 1 udp 1677729535 47.146.118.47 54519 typ srflx", &NoLookup),
            Admission::Accept
        );
    }

    #[test]
    fn a_component_other_than_rtps_is_refused_with_its_number() {
        assert_eq!(
            admit_remote("candidate:1 2 udp 2113937150 192.168.1.9 51235 typ host", &NoLookup),
            Admission::Drop(DropReason::NotRtp(2))
        );
        assert_eq!(
            admit_remote("candidate:1 0 udp 2113937152 192.168.1.9 51235 typ host", &NoLookup),
            Admission::Drop(DropReason::NotRtp(0))
        );
        assert_eq!(
            admit_remote("candidate:1 rtp udp 2113937151 192.168.1.9 51235 typ host", &NoLookup),
            Admission::Drop(DropReason::Malformed)
        );
    }

    #[test]
    fn a_truncated_or_mistyped_attribute_is_malformed() {
        for line in [
            "candidate:1 1 udp 2122260223 192.168.1.9",
            "candidate:1 1 udp 2122260223 192.168.1.9 51234 host",
            "candidate:1 1 udp 2122260223 192.168.1.9 notaport typ host",
            "candidate:1 1 udp 2122260223 192.168.1.9 51234 typ moon",
            "",
        ] {
            assert_eq!(
                admit_remote(line, &FakeResolver::empty()),
                Admission::Drop(DropReason::Malformed),
                "{line}"
            );
        }
    }

    #[test]
    fn recognises_an_mdns_name_and_not_a_literal() {
        let line = mdns_line();
        assert!(parse_candidate(&line).expect("parses").is_mdns());
        // A trailing root dot is legal spelling of the same name.
        assert!(parse_candidate("candidate:1 1 udp 1 host.local. 1 typ host")
            .expect("parses")
            .is_mdns());
        assert!(!parse_candidate("candidate:1 1 udp 1 10.0.0.4 1 typ host")
            .expect("parses")
            .is_mdns());
        // `.local` alone is a suffix and not a name.
        assert!(!parse_candidate("candidate:1 1 udp 1 .local 1 typ host")
            .expect("parses")
            .is_mdns());
    }

    // -------------------------------------------------------- admission ---

    #[test]
    fn an_mdns_candidate_is_forwarded_with_its_resolved_address() {
        let resolver = FakeResolver::with(MDNS_NAME, [192, 168, 1, 41]);
        let Admission::Resolved(line) = admit_remote(&mdns_line(), &resolver) else {
            panic!("expected the name to resolve");
        };
        assert_eq!(
            line,
            "candidate:1 1 udp 2122260223 192.168.1.41 51234 typ host generation 0"
        );
        // And the rewritten line is still a candidate the parser accepts.
        let parsed = parse_candidate(&line).expect("parses");
        assert_eq!(parsed.address, "192.168.1.41");
        assert!(!parsed.is_mdns());
    }

    #[test]
    fn an_unresolvable_mdns_candidate_is_dropped_rather_than_forwarded() {
        // Multicast suppressed on the switch, or a different subnet: str0m
        // cannot parse the name into a SocketAddr, so forwarding it is an
        // error rather than a pair that fails a check.
        assert_eq!(
            admit_remote(&mdns_line(), &FakeResolver::empty()),
            Admission::Drop(DropReason::UnresolvedMdns)
        );
    }

    #[test]
    fn a_literal_candidate_passes_through_untouched() {
        assert_eq!(
            admit_remote(
                "candidate:2 1 UDP 1686052607 203.0.113.7 51234 typ srflx raddr 10.0.0.4 rport 51234",
                &FakeResolver::empty()
            ),
            Admission::Accept
        );
    }

    #[test]
    fn tcp_candidates_are_refused_in_both_directions() {
        // The browser's only TCP candidates are `tcptype active` toward
        // TURN-TCP; there is nothing here for them to pair with.
        assert_eq!(
            admit_remote(
                "candidate:3 1 tcp 1518214911 203.0.113.7 9 typ host tcptype active",
                &FakeResolver::empty()
            ),
            Admission::Drop(DropReason::Tcp)
        );
        assert!(gathers_local_transport("udp"));
        assert!(gathers_local_transport("UDP"));
        assert!(!gathers_local_transport("tcp"));
        assert!(!gathers_local_transport("ssltcp"));
    }

    // -------------------------------------------------------- promotion ---

    fn at(base: Instant, ms: u64) -> Instant {
        base + Duration::from_millis(ms)
    }

    #[test]
    fn a_relayed_pair_earns_exactly_one_restart() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();

        assert_eq!(
            policy.observe(base, IceEvent::Connected { relayed: true }),
            None
        );
        // Nothing before the window is up.
        assert_eq!(policy.poll(at(base, 2_999)), None);
        assert_eq!(
            policy.poll(at(base, 3_000)),
            Some(IceAction::RestartIce(RestartReason::RelayPromotion))
        );
        assert!(policy.promotion_spent());

        // Still relayed after the restart: no second attempt, ever.
        assert_eq!(
            policy.observe(at(base, 4_000), IceEvent::Connected { relayed: true }),
            None
        );
        for ms in [7_000, 10_000, 60_000] {
            assert_eq!(policy.poll(at(base, ms)), None, "at {ms} ms");
        }
        assert_eq!(policy.restarts(), 1);
    }

    #[test]
    fn a_direct_pair_is_left_alone() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();

        policy.observe(base, IceEvent::Connected { relayed: false });
        assert_eq!(policy.poll(at(base, 30_000)), None);
        assert_eq!(policy.restarts(), 0);
        assert!(!policy.promotion_spent());
    }

    #[test]
    fn a_pair_that_goes_direct_inside_the_window_never_promotes() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();

        policy.observe(base, IceEvent::Connected { relayed: true });
        policy.observe(at(base, 1_500), IceEvent::PairChanged { relayed: false });
        assert_eq!(policy.poll(at(base, 3_000)), None);

        // And the unspent attempt is still there if it falls back to relay.
        policy.observe(at(base, 4_000), IceEvent::PairChanged { relayed: true });
        assert_eq!(policy.poll(at(base, 6_999)), None);
        assert_eq!(
            policy.poll(at(base, 7_000)),
            Some(IceAction::RestartIce(RestartReason::RelayPromotion))
        );
    }

    #[test]
    fn a_repeated_relay_observation_does_not_reset_the_window() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();

        policy.observe(base, IceEvent::Connected { relayed: true });
        policy.observe(at(base, 1_000), IceEvent::PairChanged { relayed: true });
        policy.observe(at(base, 2_000), IceEvent::PairChanged { relayed: true });
        assert_eq!(
            policy.poll(at(base, 3_000)),
            Some(IceAction::RestartIce(RestartReason::RelayPromotion))
        );
    }

    // --------------------------------------------------------- recovery ---

    #[test]
    fn disconnected_restarts_after_the_grace_window_and_not_before() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: false });

        policy.observe(at(base, 1_000), IceEvent::Disconnected);
        assert_eq!(policy.poll(at(base, 2_500)), None);
        assert_eq!(
            policy.poll(at(base, 3_000)),
            Some(IceAction::RestartIce(RestartReason::LinkDown))
        );
        // One restart for the episode: the timer does not re-arm itself.
        assert_eq!(policy.poll(at(base, 20_000)), None);
        assert_eq!(policy.restarts(), 1);
    }

    #[test]
    fn a_repeated_disconnected_keeps_the_first_instant() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: false });

        for ms in [1_000, 1_500, 2_500] {
            assert_eq!(policy.observe(at(base, ms), IceEvent::Disconnected), None);
        }
        // 2 s after the *first* one, not after the last.
        assert_eq!(
            policy.poll(at(base, 3_000)),
            Some(IceAction::RestartIce(RestartReason::LinkDown))
        );
    }

    #[test]
    fn a_link_that_comes_back_inside_the_grace_window_is_not_restarted() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: false });

        policy.observe(at(base, 1_000), IceEvent::Disconnected);
        policy.observe(at(base, 2_000), IceEvent::Connected { relayed: false });
        assert_eq!(policy.poll(at(base, 10_000)), None);
        assert_eq!(policy.restarts(), 0);
    }

    /// A path down for half the limit keeps its viewer, and one down for
    /// longer than the limit does not.
    #[test]
    fn a_link_down_for_the_limit_gives_the_viewer_up_and_not_before() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: false });
        policy.observe(at(base, 1_000), IceEvent::Disconnected);

        assert_eq!(
            policy.poll(at(base, 3_000)),
            Some(IceAction::RestartIce(RestartReason::LinkDown))
        );
        assert_eq!(policy.poll(at(base, 31_000)), None, "30 s down is held");
        assert_eq!(
            policy.down_for(at(base, 31_000)),
            Some(Duration::from_secs(30))
        );
        assert_eq!(policy.poll(at(base, 62_000)), Some(IceAction::GiveUp));
        assert_eq!(policy.poll(at(base, 90_000)), None, "asked once");
    }

    #[test]
    fn a_link_that_comes_back_re_arms_the_give_up_clock() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: false });
        policy.observe(at(base, 1_000), IceEvent::Disconnected);
        policy.observe(at(base, 50_000), IceEvent::Connected { relayed: false });
        assert_eq!(policy.down_for(at(base, 50_000)), None);

        policy.observe(at(base, 55_000), IceEvent::Disconnected);
        assert_eq!(
            policy.poll(at(base, 57_000)),
            Some(IceAction::RestartIce(RestartReason::LinkDown))
        );
        assert_eq!(
            policy.poll(at(base, 100_000)),
            None,
            "45 s into the second loss, not 99 s into the first"
        );
        assert_eq!(policy.poll(at(base, 115_000)), Some(IceAction::GiveUp));
    }

    /// TEC-A4D, 2026-11-10: a restart whose candidates never came. str0m sits
    /// in `checking` for good and never says `disconnected`, so the checking
    /// itself is what gives the viewer up, on the same limit a down link has.
    #[test]
    fn a_restart_that_never_finds_a_pair_gives_the_viewer_up_at_the_limit() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: true });
        assert_eq!(
            policy.poll(at(base, 3_000)),
            Some(IceAction::RestartIce(RestartReason::RelayPromotion))
        );

        assert_eq!(policy.observe(at(base, 3_500), IceEvent::Checking), None);
        assert_eq!(policy.poll(at(base, 63_499)), None, "held until the limit");
        assert_eq!(policy.poll(at(base, 63_500)), Some(IceAction::GiveUp));
        assert_eq!(policy.poll(at(base, 90_000)), None, "asked once");
    }

    /// A restart that finds its pair is the promotion working, and checking
    /// is no loss: the picture keeps going out and nothing is asked for.
    #[test]
    fn checking_holds_no_frames_and_a_pair_ends_it() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: true });
        policy.poll(at(base, 3_000));

        policy.observe(at(base, 3_500), IceEvent::Checking);
        assert_eq!(policy.down_for(at(base, 30_000)), None, "not a lost path");
        assert_eq!(policy.poll(at(base, 30_000)), None);
        policy.observe(at(base, 40_000), IceEvent::Connected { relayed: false });
        assert_eq!(policy.poll(at(base, 120_000)), None);
        assert_eq!(policy.restarts(), 1, "only the promotion");
    }

    /// The first negotiation is checking too: an offer whose candidates
    /// never arrive is a viewer that never connects, and it goes the same way.
    #[test]
    fn a_first_negotiation_that_never_connects_is_given_up() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Checking);
        assert_eq!(policy.poll(at(base, 59_999)), None);
        assert_eq!(policy.poll(at(base, 60_000)), Some(IceAction::GiveUp));
    }

    #[test]
    fn an_interface_burst_is_one_restart() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: false });

        assert_eq!(
            policy.observe(at(base, 1_000), IceEvent::InterfaceChanged),
            Some(IceAction::RestartIce(RestartReason::InterfaceChanged))
        );
        // A VPN coming up is one callback per interface.
        for ms in [1_010, 1_050, 2_000, 5_500] {
            assert_eq!(
                policy.observe(at(base, ms), IceEvent::InterfaceChanged),
                None,
                "at {ms} ms"
            );
        }
        // Past the cooldown it is a real event again.
        assert_eq!(
            policy.observe(at(base, 6_500), IceEvent::InterfaceChanged),
            Some(IceAction::RestartIce(RestartReason::InterfaceChanged))
        );
        assert_eq!(policy.restarts(), 2);
    }

    #[test]
    fn the_cooldown_does_not_hand_the_promotion_attempt_back() {
        let base = Instant::now();
        let mut policy = IcePolicy::new();
        policy.observe(base, IceEvent::Connected { relayed: true });
        // An interface change inside the promotion window takes the restart.
        policy.observe(at(base, 500), IceEvent::InterfaceChanged);

        // The promotion falls due inside the cooldown, so it is refused — and
        // it is spent rather than held, or one attempt becomes two.
        assert_eq!(policy.poll(at(base, 3_000)), None);
        assert!(policy.promotion_spent());
        assert_eq!(policy.restarts(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn the_interface_watcher_registers_and_cancels() {
        // The FFI itself: a real interface change cannot be forced from a unit
        // test, but a bad signature or a missing import library fails here.
        let watcher = ifwatch::InterfaceWatcher::start().expect("NotifyIpInterfaceChange");
        assert!(!watcher.take_changed());
        drop(watcher);
    }

    // -------------------------------------------------- the interface set ---

    fn interfaces(pairs: &[(&str, &str)]) -> Vec<(String, IpAddr)> {
        pairs
            .iter()
            .map(|(name, addr)| ((*name).to_owned(), addr.parse().expect("an address")))
            .collect()
    }

    #[test]
    fn the_interface_set_moves_on_an_added_or_removed_address_and_not_on_order() {
        let listed = interfaces(&[
            ("lo0", "127.0.0.1"),
            ("en0", "192.168.1.20"),
            ("en0", "fe80::1c2b:3d4e:5f60:7182"),
        ]);
        let reordered = interfaces(&[
            ("en0", "fe80::1c2b:3d4e:5f60:7182"),
            ("lo0", "127.0.0.1"),
            ("en0", "192.168.1.20"),
        ]);
        assert_eq!(
            interface_set_hash(&listed),
            interface_set_hash(&reordered),
            "the same set in another order"
        );

        let mut added = listed.clone();
        added.push(("utun4".to_owned(), "10.8.0.2".parse().expect("an address")));
        assert_ne!(
            interface_set_hash(&listed),
            interface_set_hash(&added),
            "a tunnel came up"
        );

        let removed = interfaces(&[("lo0", "127.0.0.1"), ("en0", "fe80::1c2b:3d4e:5f60:7182")]);
        assert_ne!(
            interface_set_hash(&listed),
            interface_set_hash(&removed),
            "the wi-fi lost its lease"
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_interface_watcher_walks_and_stops() {
        // The walk on this system, and a drop that ends the thread at once
        // rather than after its interval.
        assert!(ifwatch::walk().is_some(), "getifaddrs");
        let watcher = ifwatch::InterfaceWatcher::start().expect("the walking thread");
        assert!(!watcher.take_changed());
        let dropped = Instant::now();
        drop(watcher);
        assert!(
            dropped.elapsed() < Duration::from_secs(1),
            "drop waited out the interval"
        );
    }

    /// Prints the interface set as the unix watcher sees it; the invocation is
    /// in the module doc.
    #[cfg(unix)]
    #[test]
    #[ignore = "prints this machine's interface set; cargo test ... -- --ignored --nocapture ice_policy"]
    fn prints_the_interface_set() {
        let started = Instant::now();
        let set = ifwatch::walk().expect("getifaddrs");
        let took = started.elapsed();
        for (name, address) in &set {
            println!("{name:<10} {address}");
        }
        println!(
            "{} entries, hash {:016x}, walked in {took:?}",
            set.len(),
            interface_set_hash(&set)
        );
    }
}
