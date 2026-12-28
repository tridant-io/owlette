//! A large clip that crosses the signaling room (§5): the session's own
//! connection shares one congestion window between everything it carries, and
//! over an ocean that is slow. The room is a tcp connection each side already
//! holds to somewhere near it.
//!
//! The room must not be able to read a clipboard, so each chunk is sealed with
//! AES-256-GCM under a key that crosses on `swoop-control`, between two peers
//! that have verified each other. A key seals one clip and the nonce is the
//! chunk's number, so no nonce is ever used twice.

use base64::prelude::{Engine as _, BASE64_STANDARD};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};

use super::formats::{cap_for, Payload};
use crate::signal::messages::channel::ClipFormat;
use crate::signal::messages::Refusal;

/// What one frame carries before it is sealed: 45 KiB is 60 KiB in base64,
/// which leaves room under §2's 64 KiB for the frame around it.
const CHUNK_BYTES: usize = 45 * 1024;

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
        let mut nonce = [0u8; NONCE_LEN];
        nonce[NONCE_LEN - 4..].copy_from_slice(&chunk.to_be_bytes());
        let opened = self
            .key
            .open_in_place(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut sealed)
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

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [7; 32];

    fn sealed(chunk: u32, bytes: &[u8]) -> String {
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &KEY).expect("a key"));
        let mut nonce = [0u8; NONCE_LEN];
        nonce[NONCE_LEN - 4..].copy_from_slice(&chunk.to_be_bytes());
        let mut data = bytes.to_vec();
        key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut data)
            .expect("sealed");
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

    /// The page seals the same bytes in `clipRoom.test.ts`.
    #[test]
    fn the_golden_clip_opens() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/protocol/signaling/signal-clip.json");
        let vector: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("the vector")).expect("json");
        let text = |value: &serde_json::Value| value.as_str().expect("a string").to_owned();
        let plain = BASE64_STANDARD.decode(text(&vector["plain"])).expect("base64");
        let mut clip =
            RoomClip::open(7, ClipFormat::Png, plain.len() as u64, &text(&vector["key"])).expect("a clip");
        assert_eq!(clip.accept(7, 0, &text(&vector["message"]["data"])), Ok(Some(Payload::png(plain))));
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
}
