/**
 * `failureCause` names a cause only when the machine's own detail names it;
 * anything else is null, and the page shows the detail as the machine said it.
 */

import { failureCause, machineFailureCopy, machineFailureStops } from '@/lib/swoop/machineFailure';

const DRIVER_TOO_OLD =
  'nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer); mf-hw: no hardware h264 encoder takes 5120x1440 (largest 4096x4096); display \\\\.\\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 472.12';
const WRONG_VERSION =
  'nvenc: nvEncOpenEncodeSessionEx failed: NV_ENC_ERR_INVALID_VERSION; mf-hw: no hardware encoder mft found; mf-sw: h264 tops out at 1280x720 here; asked for 5120x1440; display \\\\.\\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 552.44';
const ENCODER_BUSY =
  'nvenc: another encode session holds the encoder (0x887A0001); display \\\\.\\DISPLAY1 1920x1080@60 on NVIDIA GeForce RTX 3060, driver 566.36';
const NO_CAPTURE =
  'capture: could not duplicate \\\\.\\DISPLAY2: 0x887A0004; display \\\\.\\DISPLAY2 3840x2160@30 on Intel(R) UHD Graphics 770, driver 31.0.101.4502';

describe('failureCause', () => {
  it('keeps a generic capture failure retryable even with the same Windows error code', () => {
    const detail = String.raw`capture: capture of \\.\DISPLAY1 failed: device unavailable (0x887A0002)`;
    expect(machineFailureStops('no_capture_source', null, detail)).toBe(false);
    expect(machineFailureCopy('no_capture_source', detail)).toMatch(/can't capture its screen/);
    expect(failureCause(detail)).toBeNull();
  });

  it("names the nvidia driver and the version swoop's encoder needs", () => {
    expect(failureCause(DRIVER_TOO_OLD)).toBe(
      "nvidia driver 472.12 is too old for swoop's encoder; it needs 531.61 or newer.",
    );
  });

  it('leaves an encoder error it has no plain words for to the raw detail', () => {
    expect(failureCause(WRONG_VERSION)).toBeNull();
  });

  it('says another program holds the encoder when nvenc is the only rung that failed', () => {
    expect(failureCause(ENCODER_BUSY)).toBe('another program is using the nvidia encoder.');
  });

  it('claims no busy encoder when a fallback failed for its own reason too', () => {
    expect(
      failureCause(
        'nvenc: another encode session holds the encoder (0x887A0001); mf-hw: no hardware encoder mft found; display \\\\.\\DISPLAY1 1920x1080@60 on NVIDIA GeForce RTX 3060, driver 566.36',
      ),
    ).toBeNull();
  });

  // the shapes below are the streamer's own (agent/swoop/src/failure.rs and the notes it is fed)
  it('says the encoder is busy when nvenc refused its first frame and the chain then ran out', () => {
    expect(
      failureCause(
        'nvenc: first frame failed: another encode session holds the encoder (0x887A0001); encoder: no compiled encoder does H264 at 1920x1080; display \\\\.\\DISPLAY1 1920x1080@60 on NVIDIA GeForce RTX 3060, driver 566.36',
      ),
    ).toBe('another program is using the nvidia encoder.');
  });

  it('names no cause for an encoder that was refused and a chain that ran out of codecs', () => {
    expect(
      failureCause(
        'nvenc: first frame failed: nvEncOpenEncodeSessionEx failed: NV_ENC_ERR_NO_ENCODE_DEVICE; encoder: no compiled encoder does H265 at 5120x1440; display \\\\.\\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 552.44',
      ),
    ).toBeNull();
  });

  it('names no cause for a capture failure', () => {
    expect(failureCause(NO_CAPTURE)).toBeNull();
  });

  it.each([undefined, null, '', 42])('is null for %p', (detail) => {
    expect(failureCause(detail)).toBeNull();
  });

  it('quotes no driver version when the display clause names none', () => {
    expect(failureCause('nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer)')).toBe(
      "this machine's nvidia driver is too old for swoop's encoder; it needs 531.61 or newer.",
    );
  });

  it('quotes no driver version that belongs to an adapter other than nvidia', () => {
    expect(
      failureCause(
        'nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer); display \\\\.\\DISPLAY1 1920x1080@60 on Intel(R) UHD Graphics 770, driver 31.0.101.4502',
      ),
    ).toBe("this machine's nvidia driver is too old for swoop's encoder; it needs 531.61 or newer.");
  });

  it('quotes no driver version the truncation cut short', () => {
    expect(
      failureCause(
        'nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer); display \\\\.\\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 472.1…',
      ),
    ).toBe("this machine's nvidia driver is too old for swoop's encoder; it needs 531.61 or newer.");
  });

  it('names no cause from an nvenc clause the truncation cut short', () => {
    expect(failureCause('nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 53…')).toBeNull();
  });
});
