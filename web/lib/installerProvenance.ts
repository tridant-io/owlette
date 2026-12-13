// The upload CLI and the API independently verify the public release. Neither
// accepts a digest or a provenance URL supplied by the uploader as evidence.
const REPOSITORY = 'https://github.com/tridant-io/owlette';
const WORKFLOW = '.github/workflows/build-installer.yml';
const BUILDER = 'https://github.com/slsa-framework/slsa-github-generator/.github/workflows/generator_generic_slsa3.yml@refs/tags/v2.1.0';

export async function releaseDigests(version: string): Promise<Map<string, string>> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid installer version');
  const ref = `refs/tags/v${version}`;
  const response = await fetch(`${REPOSITORY}/releases/download/v${version}/owlette-installer.intoto.jsonl`, {
    signal: AbortSignal.timeout(15000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`Cannot retrieve installer attestation (HTTP ${response.status})`);
  const bundle = await response.json();
  const envelope = bundle?.dsseEnvelope;
  if (envelope?.payloadType !== 'application/vnd.in-toto+json' || bundle.messageSignature != null) {
    throw new Error('Expected a signed in-toto statement');
  }
  const { verify } = await import('sigstore');
  // The certificate names the reusable builder. Its Fulcio extensions bind the
  // calling workflow, repository ID and tag to this exact release.
  await verify(bundle, {
    certificateIssuer: 'https://token.actions.githubusercontent.com',
    certificateIdentityURI: '^' + BUILDER.replaceAll('.', '\\.') + '$',
    certificateOIDs: {
      '1.3.6.1.4.1.57264.1.15': '690196860',
      '1.3.6.1.4.1.57264.1.18': `${REPOSITORY}/${WORKFLOW}@${ref}`,
      '1.3.6.1.4.1.57264.1.20': 'push',
    },
    tlogThreshold: 1,
    ctLogThreshold: 1,
  });

  const statement = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
  const source = statement.predicate?.invocation?.configSource;
  if (
    statement._type !== 'https://in-toto.io/Statement/v0.1' ||
    statement.predicateType !== 'https://slsa.dev/provenance/v0.2' ||
    statement.predicate?.builder?.id !== BUILDER ||
    source?.uri !== `git+${REPOSITORY}@${ref}` ||
    source.entryPoint !== WORKFLOW ||
    !Array.isArray(statement.subject)
  ) throw new Error('Unexpected installer build origin');

  const digests = new Map<string, string>();
  for (const { name, digest } of statement.subject) {
    if (typeof name !== 'string' || digests.has(name) || !/^[a-f0-9]{64}$/.test(digest?.sha256 ?? '')) {
      throw new Error('Invalid installer subjects');
    }
    digests.set(name, digest.sha256);
  }
  return digests;
}
