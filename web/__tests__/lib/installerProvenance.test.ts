/** @jest-environment node */
import { releaseDigests } from '@/lib/installerProvenance';

const mockVerify = jest.fn();
jest.mock('sigstore', () => ({ verify: (...args: unknown[]) => mockVerify(...args) }));
const origin = 'https://github.com/tridant-io/owlette';
const builder = 'https://github.com/slsa-framework/slsa-github-generator/.github/workflows/generator_generic_slsa3.yml@refs/tags/v2.1.0';
const name = 'Owlette-Installer-v4.2.16.exe';
const digest = { sha256: '1'.repeat(64) };

function proof(version = '4.2.16', subjects = [{ name, digest }]) {
  const payload = Buffer.from(JSON.stringify({
    _type: 'https://in-toto.io/Statement/v0.1',
    predicateType: 'https://slsa.dev/provenance/v0.2',
    predicate: {
      builder: { id: builder },
      invocation: { configSource: {
        uri: `git+${origin}@refs/tags/v${version}`,
        entryPoint: '.github/workflows/build-installer.yml',
      } },
    },
    subject: subjects,
  })).toString('base64');
  return Response.json({ dsseEnvelope: { payload, payloadType: 'application/vnd.in-toto+json' } });
}

describe('installer build attestation', () => {
  const original = global.fetch;
  beforeEach(() => {
    global.fetch = jest.fn(async () => proof());
    mockVerify.mockReset().mockResolvedValue({ identity: { subjectAlternativeName: builder } });
  });
  afterEach(() => { global.fetch = original; });

  it('pins the issuer, builder and calling repo, tag and workflow', async () => {
    expect((await releaseDigests('4.2.16')).get(name)).toBe(digest.sha256);
    expect(global.fetch).toHaveBeenCalledWith(`${origin}/releases/download/v4.2.16/owlette-installer.intoto.jsonl`, expect.anything());
    expect(mockVerify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      certificateIssuer: 'https://token.actions.githubusercontent.com',
      certificateOIDs: expect.objectContaining({
        '1.3.6.1.4.1.57264.1.18': `${origin}/.github/workflows/build-installer.yml@refs/tags/v4.2.16`,
      }),
      tlogThreshold: 1,
    }));
  });

  it('requires a verified signature', async () => {
    mockVerify.mockRejectedValueOnce(new Error('verification failed'));
    await expect(releaseDigests('4.2.16')).rejects.toThrow('verification failed');
  });

  it('requires the expected tag and unambiguous subjects', async () => {
    await expect(releaseDigests('4.2.15')).rejects.toThrow('build origin');
    global.fetch = jest.fn(async () => proof('4.2.16', [{ name, digest }, { name, digest }]));
    await expect(releaseDigests('4.2.16')).rejects.toThrow('subjects');
  });
});
