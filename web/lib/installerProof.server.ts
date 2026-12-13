import 'server-only';
import { problem, ProblemType } from '@/lib/apiErrors';
import { releaseDigests } from '@/lib/installerProvenance';
import { installerFileName, INSTALLER_PLATFORMS, normalizeInstallerFiles } from '@/lib/installerPlatform';

// Only the local Playwright fixture has synthetic installers and no GitHub release.
export async function installerProof(version: string) {
  if (process.env.OWLETTE_E2E === '1' && /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) {
    return () => true;
  }
  const digests = await releaseDigests(version);
  return (record: Record<string, unknown>) => {
    const files = normalizeInstallerFiles({ ...record, version });
    if (!Object.keys(files).length) return false;
    // Older clients also consume the top-level Windows alias.
    if (record.download_url != null && (
      record.download_url !== files.windows_x64?.download_url ||
      record.checksum_sha256 !== files.windows_x64?.checksum_sha256
    )) return false;
    return INSTALLER_PLATFORMS.every((platform) => {
      const file = files[platform];
      if (!file) return true;
      const name = installerFileName(version, platform);
      return !!file.checksum_sha256 && file.checksum_sha256 === digests.get(name);
    });
  };
}

export function proofFailure(instance: string, unavailable = false) {
  return problem({
    type: ProblemType.PreconditionFailed,
    title: 'installer verification failed',
    status: 412,
    detail: unavailable
      ? 'Could not verify the signed GitHub release for this version. Check the tag and retry.'
      : 'The installer does not match the signed release. Use the exact files from GitHub Releases.',
    instance,
    code: unavailable ? 'provenance_unavailable' : 'provenance_mismatch',
  });
}
