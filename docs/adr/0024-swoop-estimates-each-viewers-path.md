# swoop estimates each viewer's path, with str0m's estimator

Until now the swoop streamer sent at the preset's rate and cut it 20% when the picture arrived late. It never measured what the network could carry, and sent on into heavy loss. On 2026-12-30 a phone on the same wifi as the Mac it watched froze every few seconds. In a rig that plays sixteen networks (`agent/swoop/tests/media_bad_path.rs`) the released rule stood still on most of them. We turned on the estimator that str0m already has, which is GoogCC, the one Chrome and Meet use, and let the encoder follow it. An earlier spike had rejected it for settling at 8.9 Mbps with a second of queue on loopback; that was our loop waking str0m's pacer once a turn, when it lets one packet go per wake. Driven properly it holds 80 Mbps on loopback with 4 ms of queue. We chose it over tuning our own rule, which has no way to know what a path carries, over writing an estimator, and over moving to libwebrtc, which is a C++ build on three platforms for the same algorithm.

## Consequences

- `transport/estimate.rs` counts the viewer's reports beside str0m, because str0m remembers only the last 1,000 packets it sent and stands still on a path that suddenly slows. It restarts the estimate from what arrived, and says when a path is full; a frame is then not encoded at all, which costs nothing, where one that is lost costs a keyframe.
- A str0m bump has to keep those two properties or change that file. The rig fails if they moved.
- A lost packet still costs a round trip, so a far-away path that drops packets still stutters: 7% of the time at 160 ms and 1% loss in the rig, 19% at 300 ms. Only sending spare data ahead (FEC) would change that, and str0m has none.
- The page can switch it off without a release, by leaving `transport-cc` out of its offer. That viewer gets the old rule, which stays until the estimator has carried a release in the field.
