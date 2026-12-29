//! A large clip that crosses the signaling room (§5): the session's own
//! connection shares one congestion window between everything it carries, and
//! over an ocean that is slow. The room is a tcp connection each side already
//! holds to somewhere near it.
//!
//! The room must not be able to read a clipboard, so each chunk is sealed with
//! AES-256-GCM under a key that crosses on `swoop-control`, between two peers
//! that have verified each other. A key seals one clip and the nonce is the
//! chunk's number, so no nonce ever seals two different chunks.
//!
//! [`RoomClip`] is a viewer's paste on its way in, [`RoomCopy`] what was copied
//! at the machine on its way out.

use std::time::{Duration, Instant};

use base64::prelude::{Engine as _, BASE64_STANDARD};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};

use super::formats::{cap_for, Payload};
use crate::signal::messages::channel::{ClipFormat, Control};
use crate::signal::messages::{Message, Refusal};

/// What one frame carries before it is sealed: 45 KiB is 60 KiB in base64,
/// which leaves room under §2's 64 KiB for the frame around it.
const CHUNK_BYTES: usize = 45 * 1024;

/// How many chunks of a copy may be on their way at once: 360 KB, so that it does
/// not crowd the picture off the uplink the two of them share.
const WINDOW: u32 = 8;

/// A viewer that has taken nothing more of a copy in this long gets it the other
/// way. The page gives a paste as long.
const STALL: Duration = Duration::from_secs(6);

fn nonce(chunk: u32) -> Nonce {
    let mut nonce = [0u8; NONCE_LEN];
    nonce[NONCE_LEN - 4..].copy_from_slice(&chunk.to_be_bytes());
    Nonce::assume_unique_for_key(nonce)
}

/// One clip on its way in. The tcp connection keeps its chunks in order, so one
/// that is not the next is a clip with a hole in it.
pub struct RoomClip {
    seq: u32,
    fmt: ClipFormat,
    total_bytes: usize,
    key: LessSafeKey,
    next: u32,
    bytes: Vec<u8>,
}

impl RoomClip {
    /// Sized before anything is buffered, as every clip is.
    pub fn open(seq: u32, fmt: ClipFormat, total_bytes: u64, key: &str) -> Result<Self, Refusal> {
        if total_bytes > cap_for(fmt) {
            return Err(Refusal::ClipboardTooLarge);
        }
        let key = BASE64_STANDARD
            .decode(key)
            .ok()
            .and_then(|key| UnboundKey::new(&AES_256_GCM, &key).ok())
            .filter(|_| total_bytes > 0)
            .ok_or(Refusal::MalformedMessage)?;
        Ok(Self {
            seq,
            fmt,
            total_bytes: total_bytes as usize,
            key: LessSafeKey::new(key),
            next: 0,
            bytes: Vec::new(),
        })
    }

    /// How much of it is here, for the viewer's progress.
    pub fn received(&self) -> u64 {
        self.bytes.len() as u64
    }

    /// `Ok(Some)` completed the clip and `Err` refused the whole of it.
    pub fn accept(&mut self, seq: u32, chunk: u32, data: &str) -> Result<Option<Payload>, Refusal> {
        // the rest of a clip the viewer has given up on, or a chunk it sent
        // again on a new socket because it had not yet heard this one arrived
        if seq != self.seq || chunk < self.next {
            return Ok(None);
        }
        let want = CHUNK_BYTES.min(self.total_bytes - self.bytes.len());
        let mut sealed = BASE64_STANDARD.decode(data).map_err(|_| Refusal::MalformedMessage)?;
        let opened = self
            .key
            .open_in_place(nonce(chunk), Aad::empty(), &mut sealed)
            .map_err(|_| Refusal::MalformedMessage)?;
        if chunk != self.next || opened.len() != want {
            return Err(Refusal::MalformedMessage);
        }
        self.bytes.extend_from_slice(opened);
        self.next += 1;
        if self.bytes.len() < self.total_bytes {
            return Ok(None);
        }
        Ok(Some(Payload { fmt: self.fmt, bytes: std::mem::take(&mut self.bytes) }))
    }
}

/// A key for one copy.
pub fn fresh_key() -> Option<[u8; 32]> {
    let mut key = [0u8; 32];
    SystemRandom::new().fill(&mut key).ok()?;
    Some(key)
}

/// One copy on its way out, to every viewer that was here when it was made. They
/// all get the same chunks, at the pace of the slowest.
pub struct RoomCopy {
    pub seq: u32,
    pub copy: Payload,
    /// Who did not get it this way.
    pub missed: Vec<String>,
    key: LessSafeKey,
    next: u32,
    /// How many chunks have gone out, not counting any twice.
    sent: u32,
    waiting: Vec<Waiting>,
}

struct Waiting {
    viewer: String,
    /// How much of it is there. `None` until the viewer is ready for any.
    held: Option<u64>,
    /// When it last took some, or was first sent some it has yet to take.
    heard: Instant,
}

impl RoomCopy {
    /// The copy, and the `clip-key` each of `viewers` needs first.
    pub fn new(seq: u32, copy: Payload, key: &[u8; 32], viewers: &[String], now: Instant) -> (Self, Control) {
        let announce = Control::ClipKey {
            seq,
            fmt: copy.fmt,
            total_bytes: copy.bytes.len() as u64,
            key: BASE64_STANDARD.encode(key),
        };
        let waiting = viewers
            .iter()
            .map(|viewer| Waiting { viewer: viewer.clone(), held: None, heard: now })
            .collect();
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).expect("32 bytes are a key"));
        (Self { seq, copy, missed: Vec::new(), key, next: 0, sent: 0, waiting }, announce)
    }

    /// The next chunk, once everybody is ready and there is room for it.
    pub fn chunk(&mut self, now: Instant) -> Option<Message> {
        // `None` is the least of all, so one viewer that is not ready holds it
        let held = self.waiting.iter().map(|waiting| waiting.held).min()??;
        let at = self.next as usize * CHUNK_BYTES;
        if at >= self.copy.bytes.len() || self.next.saturating_sub(chunks_in(held)) >= WINDOW {
            return None;
        }
        let mut data = self.copy.bytes[at..self.copy.bytes.len().min(at + CHUNK_BYTES)].to_vec();
        self.key.seal_in_place_append_tag(nonce(self.next), Aad::empty(), &mut data).ok()?;
        let message = Message::Clip {
            seq: self.seq,
            chunk: self.next,
            data: BASE64_STANDARD.encode(data),
            from: None,
            from_role: None,
            server_time_ms: None,
        };
        if self.next == self.sent {
            self.sent += 1;
            for waiting in &mut self.waiting {
                if waiting.held.is_some_and(|held| chunks_in(held) >= self.next) {
                    waiting.heard = now;
                }
            }
        }
        self.next += 1;
        Some(message)
    }

    /// A viewer's `clip-got`. One that says no more than its last has a new
    /// socket, and lost what was on its way to the old: it goes again from there.
    pub fn got(&mut self, viewer: &str, seq: u32, bytes: u64, now: Instant) {
        let Some(at) = self.find(viewer, seq) else {
            return;
        };
        let bytes = bytes.min(self.copy.bytes.len() as u64);
        let waiting = &mut self.waiting[at];
        if waiting.held.is_some_and(|held| bytes <= held) {
            self.next = self.next.min(chunks_in(bytes));
        } else {
            waiting.held = Some(bytes);
            waiting.heard = now;
        }
    }

    /// A viewer's `clip-done`.
    pub fn done(&mut self, viewer: &str, seq: u32, ok: bool) {
        let Some(at) = self.find(viewer, seq) else {
            return;
        };
        self.waiting.swap_remove(at);
        if ok {
            ::log::info!(
                "swoop: a copy of {} bytes reached viewer {viewer} through the room",
                self.copy.bytes.len()
            );
        } else {
            self.miss(viewer.to_owned());
        }
    }

    pub fn leave(&mut self, viewer: &str) {
        self.waiting.retain(|waiting| waiting.viewer != viewer);
        self.missed.retain(|missed| missed != viewer);
    }

    /// The host has a new socket, and what waited in the old one is gone.
    pub fn resume(&mut self) {
        let held = self.waiting.iter().filter_map(|waiting| waiting.held).min();
        self.next = self.next.min(chunks_in(held.unwrap_or(0)));
    }

    /// True once nobody waits on it, whether they have it or have missed it.
    pub fn over(&mut self, now: Instant) -> bool {
        // only the ones furthest behind can have gone quiet: the rest have
        // nothing new to answer while the chunks wait for those
        let least = self.waiting.iter().map(|waiting| waiting.held).min();
        let (quiet, rest): (Vec<_>, Vec<_>) =
            std::mem::take(&mut self.waiting).into_iter().partition(|waiting| {
                Some(waiting.held) == least && now.saturating_duration_since(waiting.heard) >= STALL
            });
        self.waiting = rest;
        for waiting in quiet {
            self.miss(waiting.viewer);
        }
        self.waiting.is_empty()
    }

    fn miss(&mut self, viewer: String) {
        ::log::warn!("swoop: a copy did not reach viewer {viewer} through the room, sending it on the session");
        self.missed.push(viewer);
    }

    fn find(&self, viewer: &str, seq: u32) -> Option<usize> {
        self.waiting.iter().position(|waiting| waiting.viewer == viewer && seq == self.seq)
    }
}

fn chunks_in(bytes: u64) -> u32 {
    (bytes / CHUNK_BYTES as u64) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [7; 32];

    fn sealed(chunk: u32, bytes: &[u8]) -> String {
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &KEY).expect("a key"));
        let mut data = bytes.to_vec();
        key.seal_in_place_append_tag(nonce(chunk), Aad::empty(), &mut data).expect("sealed");
        BASE64_STANDARD.encode(data)
    }

    fn open(total: usize) -> RoomClip {
        RoomClip::open(1, ClipFormat::Png, total as u64, &BASE64_STANDARD.encode(KEY)).expect("a clip")
    }

    #[test]
    fn a_clip_comes_out_as_it_went_in() {
        let image: Vec<u8> = (0..CHUNK_BYTES * 2 + 9).map(|at| at as u8).collect();
        let mut clip = open(image.len());
        let mut chunks = image.chunks(CHUNK_BYTES).enumerate().peekable();
        while let Some((at, bytes)) = chunks.next() {
            let got = clip.accept(1, at as u32, &sealed(at as u32, bytes)).expect("a chunk");
            assert_eq!(got, chunks.peek().is_none().then(|| Payload::png(image.clone())));
        }
    }

    /// The page seals and opens the same bytes in `clipRoom.test.ts`.
    #[test]
    fn the_golden_clip_opens_and_seals() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/protocol/signaling/signal-clip.json");
        let vector: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("the vector")).expect("json");
        let text = |value: &serde_json::Value| value.as_str().expect("a string").to_owned();
        let plain = BASE64_STANDARD.decode(text(&vector["plain"])).expect("base64");
        let key = text(&vector["key"]);
        let mut clip = RoomClip::open(7, ClipFormat::Png, plain.len() as u64, &key).expect("a clip");
        assert_eq!(
            clip.accept(7, 0, &text(&vector["message"]["data"])),
            Ok(Some(Payload::png(plain.clone())))
        );

        let raw: [u8; 32] = BASE64_STANDARD.decode(&key).expect("base64").try_into().expect("32 bytes");
        let now = Instant::now();
        let (mut copy, announce) = RoomCopy::new(7, Payload::png(plain.clone()), &raw, &ids(&["v1"]), now);
        assert_eq!(
            announce,
            Control::ClipKey { seq: 7, fmt: ClipFormat::Png, total_bytes: plain.len() as u64, key }
        );
        copy.got("v1", 7, 0, now);
        let Some(Message::Clip { seq: 7, chunk: 0, data, .. }) = copy.chunk(now) else {
            panic!("the one chunk");
        };
        assert_eq!(data, text(&vector["message"]["data"]));
    }

    #[test]
    fn a_clip_with_a_hole_a_wrong_length_or_another_key_is_refused() {
        let whole = vec![1u8; CHUNK_BYTES];
        let refused = Err(Refusal::MalformedMessage);
        assert_eq!(open(CHUNK_BYTES * 2).accept(1, 1, &sealed(1, &whole)), refused, "a hole");
        assert_eq!(open(CHUNK_BYTES * 2).accept(1, 0, &sealed(0, &whole[1..])), refused, "short");
        assert_eq!(open(5).accept(1, 0, &sealed(0, &whole)), refused, "more than it said");
        assert_eq!(open(CHUNK_BYTES).accept(1, 0, &sealed(3, &whole)), refused, "moved");
        let mut other = RoomClip::open(1, ClipFormat::Png, 1, &BASE64_STANDARD.encode([8; 32])).expect("a clip");
        assert_eq!(other.accept(1, 0, &sealed(0, &[1])), refused, "another key");
    }

    #[test]
    fn the_rest_of_an_older_clip_is_passed_over() {
        let mut clip = open(1);
        assert_eq!(clip.accept(0, 4, "anything"), Ok(None));
        assert_eq!(clip.accept(1, 0, &sealed(0, &[9])), Ok(Some(Payload::png(vec![9]))));
    }

    #[test]
    fn a_chunk_sent_again_is_passed_over() {
        let whole = vec![1u8; CHUNK_BYTES];
        let mut clip = open(CHUNK_BYTES + 1);
        assert_eq!(clip.accept(1, 0, &sealed(0, &whole)), Ok(None));
        assert_eq!(clip.accept(1, 0, &sealed(0, &whole)), Ok(None));
        assert_eq!(clip.received(), CHUNK_BYTES as u64);
        assert!(clip.accept(1, 1, &sealed(1, &[2])).expect("a chunk").is_some());
    }

    #[test]
    fn a_clip_over_the_cap_or_without_a_key_never_opens() {
        let key = BASE64_STANDARD.encode(KEY);
        let refusal = |fmt, total, key: &str| RoomClip::open(1, fmt, total, key).err();
        assert_eq!(refusal(ClipFormat::Text, 256 * 1024 + 1, &key), Some(Refusal::ClipboardTooLarge));
        assert_eq!(refusal(ClipFormat::Png, 15 * 1024 * 1024 + 1, &key), Some(Refusal::ClipboardTooLarge));
        assert_eq!(refusal(ClipFormat::Png, 0, &key), Some(Refusal::MalformedMessage));
        assert_eq!(refusal(ClipFormat::Png, 1, "c2hvcnQ="), Some(Refusal::MalformedMessage));
    }

    // ------------------------------------------------------------- copies ---

    fn ids(viewers: &[&str]) -> Vec<String> {
        viewers.iter().map(|viewer| (*viewer).to_owned()).collect()
    }

    fn copy_to(viewers: &[&str], chunks: usize, now: Instant) -> RoomCopy {
        let image: Vec<u8> = (0..CHUNK_BYTES * chunks).map(|at| (at / 7) as u8).collect();
        RoomCopy::new(3, Payload::png(image), &KEY, &ids(viewers), now).0
    }

    /// The numbers of the chunks it sends before it waits.
    fn sent(copy: &mut RoomCopy) -> Vec<u32> {
        sent_at(copy, Instant::now())
    }

    fn sent_at(copy: &mut RoomCopy, now: Instant) -> Vec<u32> {
        std::iter::from_fn(|| copy.chunk(now))
            .map(|message| match message {
                Message::Clip { chunk, .. } => chunk,
                other => panic!("{} is not a chunk", other.type_name()),
            })
            .collect()
    }

    #[test]
    fn a_copy_arrives_as_it_was_made() {
        let now = Instant::now();
        let image: Vec<u8> = (0..CHUNK_BYTES * 20 + 9).map(|at| (at / 3) as u8).collect();
        let (mut copy, announce) =
            RoomCopy::new(3, Payload::png(image.clone()), &KEY, &ids(&["v1"]), now);
        let Control::ClipKey { seq, fmt, total_bytes, key } = announce else {
            panic!("the key comes first");
        };
        let mut there = RoomClip::open(seq, fmt, total_bytes, &key).expect("a clip");
        copy.got("v1", 3, 0, now);
        let whole = loop {
            let Some(Message::Clip { seq, chunk, data, .. }) = copy.chunk(now) else {
                panic!("the next chunk");
            };
            if let Some(whole) = there.accept(seq, chunk, &data).expect("a chunk") {
                break whole;
            }
            copy.got("v1", 3, there.received(), now);
        };
        assert_eq!(whole, Payload::png(image));
        assert!(copy.chunk(now).is_none());
        assert!(!copy.over(now), "until the viewer says so");
        copy.done("v1", 3, true);
        assert!(copy.over(now));
        assert!(copy.missed.is_empty());
    }

    #[test]
    fn a_copy_waits_for_every_viewer_and_goes_at_the_pace_of_the_slowest() {
        let now = Instant::now();
        let held = |chunks: usize| (chunks * CHUNK_BYTES) as u64;
        let mut copy = copy_to(&["v1", "v2"], 20, now);
        copy.got("v1", 3, 0, now);
        assert!(sent(&mut copy).is_empty(), "v2 has no key yet");
        copy.got("v2", 3, 0, now);
        assert_eq!(sent(&mut copy), [0, 1, 2, 3, 4, 5, 6, 7]);
        copy.got("v1", 3, held(8), now);
        assert!(sent(&mut copy).is_empty(), "v2 is behind");
        copy.got("v2", 3, held(2), now);
        assert_eq!(sent(&mut copy), [8, 9]);
        copy.leave("v2");
        assert_eq!(sent(&mut copy), [10, 11, 12, 13, 14, 15]);
    }

    #[test]
    fn a_copy_goes_again_from_what_a_viewer_with_a_new_socket_holds() {
        let now = Instant::now();
        let mut copy = copy_to(&["v1"], 6, now);
        copy.got("v1", 3, 0, now);
        assert_eq!(sent(&mut copy).len(), 6);
        copy.got("v1", 3, 2 * CHUNK_BYTES as u64, now);
        copy.got("v1", 3, 2 * CHUNK_BYTES as u64, now);
        assert_eq!(sent(&mut copy), [2, 3, 4, 5]);
        copy.resume();
        assert_eq!(sent(&mut copy), [2, 3, 4, 5], "and when the new socket is the host's");
    }

    #[test]
    fn a_viewer_that_refuses_a_copy_or_goes_quiet_has_missed_it_and_the_rest_go_on() {
        let start = Instant::now();
        let mut copy = copy_to(&["v1", "v2", "v3"], 9, start);
        for viewer in ["v1", "v2", "v3"] {
            copy.got(viewer, 3, 0, start);
        }
        copy.done("v1", 2, false);
        assert!(copy.missed.is_empty(), "that was another copy");
        copy.done("v1", 3, false);
        assert_eq!(copy.missed, ["v1"]);

        let later = start + STALL - Duration::from_millis(1);
        copy.got("v2", 3, CHUNK_BYTES as u64, later);
        // saying the same again is not progress
        copy.got("v3", 3, 0, later);
        assert!(!copy.over(later));
        assert!(!copy.over(start + STALL));
        assert_eq!(copy.missed, ["v1", "v3"]);
        copy.done("v2", 3, true);
        assert!(copy.over(start + STALL));
        assert_eq!(copy.missed, ["v1", "v3"]);
    }

    #[test]
    fn a_viewer_kept_waiting_by_one_that_went_quiet_has_not_missed_it() {
        let start = Instant::now();
        let mut copy = copy_to(&["v1", "v2"], 9, start);
        copy.got("v1", 3, 0, start);
        assert!(!copy.over(start + STALL));
        assert_eq!(copy.missed, ["v2"]);

        assert_eq!(sent_at(&mut copy, start + STALL).len(), 8);
        assert!(!copy.over(start + STALL * 2 - Duration::from_millis(1)), "v1 has as long again");
        assert!(copy.over(start + STALL * 2));
        assert_eq!(copy.missed, ["v2", "v1"]);
    }

    #[test]
    fn a_viewer_has_its_time_from_when_there_is_something_to_answer() {
        let start = Instant::now();
        let ready = start + STALL - Duration::from_millis(1);
        let mut copy = copy_to(&["v1", "v2"], 9, start);
        copy.got("v1", 3, 0, start);
        copy.got("v2", 3, 0, ready);
        assert_eq!(sent_at(&mut copy, ready).len(), 8);
        assert!(!copy.over(start + STALL));
        assert!(copy.missed.is_empty(), "v1 was only waiting for v2");

        // but a chunk that goes again, to a new socket, is no fresh start
        copy.got("v1", 3, 0, ready + STALL);
        copy.got("v2", 3, 0, ready + STALL);
        assert_eq!(sent_at(&mut copy, ready + STALL).len(), 8);
        assert!(copy.over(ready + STALL));
    }

    #[test]
    fn a_viewer_that_missed_a_copy_and_left_needs_it_no_other_way() {
        let now = Instant::now();
        let mut copy = copy_to(&["v1", "v2"], 2, now);
        copy.done("v1", 3, false);
        copy.leave("v1");
        copy.done("v2", 3, true);
        assert!(copy.over(now));
        assert!(copy.missed.is_empty());
    }

    #[test]
    fn a_viewer_says_nothing_that_breaks_a_copy() {
        let now = Instant::now();
        let mut copy = copy_to(&["v1"], 2, now);
        copy.got("nobody", 3, 0, now);
        copy.got("v1", 3, u64::MAX, now);
        assert_eq!(sent(&mut copy), [0, 1]);
        copy.got("v1", 3, u64::MAX, now);
        copy.done("nobody", 3, false);
        assert!(copy.missed.is_empty());
    }
}
