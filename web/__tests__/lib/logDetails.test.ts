/**
 * The logs page's details column for the rows it knows: plain words instead of
 * the agent's `key=value` line, and the raw line for anything it cannot read.
 */

import { formatLogDetails } from '@/lib/logDetails';

const SID = 'ed98b96f2c4a4f0e9d1b7a3c5e6f8a90';

const DRIVER_TOO_OLD =
  'nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer); mf-hw: no hardware h264 encoder takes 5120x1440 (largest 4096x4096); display \\\\.\\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 472.12';
const WRONG_VERSION =
  'nvenc: nvEncOpenEncodeSessionEx failed: NV_ENC_ERR_INVALID_VERSION; mf-hw: no hardware encoder mft found; mf-sw: h264 tops out at 1280x720 here; asked for 5120x1440; display \\\\.\\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 552.44';
const ENCODER_BUSY =
  'nvenc: another encode session holds the encoder (0x887A0001); display \\\\.\\DISPLAY1 1920x1080@60 on NVIDIA GeForce RTX 3060, driver 566.36';
const NO_CAPTURE =
  'capture: could not duplicate \\\\.\\DISPLAY2: 0x887A0004; display \\\\.\\DISPLAY2 3840x2160@30 on Intel(R) UHD Graphics 770, driver 31.0.101.4502';

describe('formatLogDetails: swoop_session_end', () => {
  const end = (details: string) => formatLogDetails('swoop_session_end', details);

  it('says the cause the detail names, and keeps the whole detail for the expanded row', () => {
    expect(end(`sid=${SID} reason=no_encoder exit=13 ${DRIVER_TOO_OLD}`)).toEqual({
      summary: "ended: no video encoder: nvidia driver 472.12 is too old for swoop's encoder; it needs 531.61 or newer",
      sid: SID,
      hostDetail: DRIVER_TOO_OLD,
    });
    expect(end(`sid=${SID} reason=no_encoder exit=13 ${ENCODER_BUSY}`)).toEqual({
      summary: 'ended: no video encoder: another program is using the nvidia encoder',
      sid: SID,
      hostDetail: ENCODER_BUSY,
    });
  });

  it("says the machine's own words when it names no cause it knows", () => {
    expect(end(`sid=${SID} reason=no_encoder exit=13 ${WRONG_VERSION}`)).toEqual({
      summary: `ended: no video encoder: ${WRONG_VERSION}`,
      sid: SID,
    });
    expect(end(`sid=${SID} reason=no_capture_source exit=12 ${NO_CAPTURE}`)).toEqual({
      summary: `ended: could not capture the screen: ${NO_CAPTURE}`,
      sid: SID,
    });
  });

  it.each([
    ['normal', '0', 'ended'],
    ['idle', '0', 'ended: nobody watching'],
    ['kill', '0', 'ended: stopped'],
    ['swoop_kill sid=ed98b96f', '0', 'ended: stopped'],
    ['swoop_kill any', 'None', 'ended: stopped'],
    ['local_tray', '0', 'ended: stopped on the machine'],
    ['service_stop', '0', 'ended: agent stopped'],
    ['session_change', '0', 'ended: replaced by a new session'],
    ['session_cap', '0', 'ended: time limit reached'],
    ['signal_lost', '0', 'ended: lost the connection to the server'],
    ['error', '0', 'ended: streamer error'],
    ['something_new', '0', 'ended: something new'],
  ])('reason=%s exit=%s reads %p', (reason, exit, summary) => {
    expect(end(`sid=${SID} reason=${reason} exit=${exit}`)).toEqual({ summary, sid: SID });
  });

  it.each([
    ['no_encoder', '13', 'ended: no video encoder (no detail recorded)'],
    ['no_capture_source', '12', 'ended: could not capture the screen (no detail recorded)'],
    ['signaling_unreachable', '14', 'ended: could not reach the server (no detail recorded)'],
    ['version_mismatch', '11', 'ended: streamer version does not match the agent (no detail recorded)'],
    ['bundle_invalid', '10', 'ended: rejected the session the server sent (no detail recorded)'],
    ['internal_error', '20', 'ended: streamer internal error (no detail recorded)'],
    ['unknown', '3', 'ended: streamer exited unexpectedly (no detail recorded)'],
  ])('a failure from an agent that sent no detail, reason=%s, reads %p', (reason, exit, summary) => {
    expect(end(`sid=${SID} reason=${reason} exit=${exit}`)).toEqual({ summary, sid: SID });
  });

  it('falls back to the raw line when it cannot read it', () => {
    expect(end('sid= reason=idle')).toBeNull();
    expect(end('the streamer stopped')).toBeNull();
  });
});

describe('formatLogDetails: the other swoop rows', () => {
  it('a start says started, and drops the pid', () => {
    expect(formatLogDetails('swoop_session_start', `sid=${SID} pid=9580`)).toEqual({ summary: 'started', sid: SID });
  });

  it('a token refresh', () => {
    expect(formatLogDetails('swoop_token_refreshed', `sid=${SID}`)).toEqual({
      summary: 'session token refreshed',
      sid: SID,
    });
    expect(formatLogDetails('swoop_token_refresh_failed', `sid=${SID} error=ConnectionError`)).toEqual({
      summary: 'session token refresh failed (ConnectionError)',
      sid: SID,
    });
  });

  it.each([
    ['reason=spawn_rate_ceiling', 'refused to start: too many starts in a short time'],
    ['reason=backoff', 'refused to start: waiting after a failed start'],
    ['reason=not_installed', 'refused to start: swoop is not installed'],
    ['reason=install_unverified', 'refused to start: the swoop install failed its integrity check'],
    ['reason=no_console_session', 'refused to start: nobody is signed in on the machine'],
    ['reason=desktop_not_running', 'refused to start: the owlette desktop app is not running'],
    [
      'reason=bundle_unavailable detail=bundle fetch failed: HTTPError 503',
      'refused to start: could not fetch the session from the server: bundle fetch failed: HTTPError 503',
    ],
    ['reason=spawn_failed detail=spawn failed: [WinError 5] Access is denied', 'refused to start: the streamer would not start: spawn failed: [WinError 5] Access is denied'],
  ])('a refusal, %s, reads %p', (details, summary) => {
    expect(formatLogDetails('swoop_spawn_refused', details)).toEqual({ summary });
  });

  it('an ignored request or stop names the session it was for', () => {
    expect(formatLogDetails('swoop_session_ignored', `sid=${SID} reason=served running=None`)).toEqual({
      summary: 'ignored: that session already ran',
      sid: SID,
    });
    expect(formatLogDetails('swoop_kill_ignored', `sid=${SID} running=abc123`)).toEqual({
      summary: 'stop ignored: that session is no longer running',
      sid: SID,
    });
  });

  it('leaves every other action, and a swoop row it cannot read, to the raw line', () => {
    expect(formatLogDetails('process_crash', 'TouchDesigner crashed with exit code 1')).toBeNull();
    expect(formatLogDetails('swoop_side_effects_applied', 'firewall_rule power_policy')).toBeNull();
    expect(formatLogDetails('swoop_session_start', `sid=${SID}`)).toBeNull();
    expect(formatLogDetails('swoop_spawn_refused', 'refused')).toBeNull();
  });
});
