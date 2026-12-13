import 'server-only';
import { INSTALLER_PLATFORMS, installerFileName, type InstallerFiles, type InstallerPlatform } from '@/lib/installerPlatform';
import { installerProof } from '@/lib/installerProof.server';
import { installerPublicUrl, readInstaller } from '@/lib/installerStorage.server';
import type { InstallerVersionRecord } from '@/lib/installerVersionResponse.server';
import { compareVersions } from '@/lib/versionUtils';

// These two releases were already published when signed uploads became mandatory.
// Verified against both download hosts and their release records. Never add new
// releases here or use this list to authorize an upload.
type PublishedFiles = Record<InstallerPlatform, { size: number; sha256: string }>;
const historical = new Map<string, PublishedFiles>([
  ['4.2.15', {
    windows_x64: { size: 47388048, sha256: '930ecbb0cecf5dcdb8657238d6b80cabe70d03595821f0d92a55dd22c4693f74' },
    macos_arm64: { size: 154888905, sha256: 'b82bcc1f8a0e2549cad144ff094b09e189efe318d48720e254e1908c015dc9a7' },
    linux_x64: { size: 144862032, sha256: 'a281fe4a49a1f0c3ad13f868ed9dc6be6f7e0222d0ae6ce9b7a41735eaef56e7' },
  }],
  ['4.2.16', {
    windows_x64: { size: 47386560, sha256: '6b339dbe366d468cebcee0a9fc77de63822582bfce42baf0ed564262cc3e1d35' },
    macos_arm64: { size: 154892593, sha256: '7d2c29a8df17175ea8a8f497186d48d706aedefcf0ec5d8c760ba63776db3ff7' },
    linux_x64: { size: 144844874, sha256: 'bf7c838e1dba9e3402ab2cd0dde2b8cd955166fa20bc91f79e3f6e305fb09298' },
  }],
]);

// Only the explicit set-latest route can restore a historical release. Upload
// finalization always uses installerProof, including when it also moves latest.
export async function setLatestProof(version: string) {
  const pins = historical.get(version);
  if (!pins) {
    return { source: 'github' as const, matches: await installerProof(version).catch(() => null) };
  }

  // Rehash the immutable objects once, outside Firestore's retryable transaction.
  // Derive keys from the release, never from a request or a stored download URL.
  const files = INSTALLER_PLATFORMS.map(platform => ({
    platform, name: installerFileName(version, platform), ...pins[platform],
  }));
  const stored = await Promise.all(files.map(async ({ name, size, sha256 }) => {
    const object = await readInstaller(name);
    return object?.size === size && object.sha256 === sha256;
  })).catch(() => null);

  function matches(record: InstallerVersionRecord, current: unknown) {
    if (typeof current !== 'string' || !/^\d+\.\d+\.\d+$/.test(current)) return false;
    const recovering = current === '4.2.15' && version === '4.2.16';
    if (!recovering && compareVersions(current, version) !== 1) return false;

    // Require all three original entries, including the flat Windows fields.
    // The normal display helper fills in missing fields on older documents.
    const raw = record.files as InstallerFiles | undefined;
    if (record.version !== version || !raw || Object.keys(raw).length !== files.length) return false;
    const windows = raw.windows_x64;
    if (!windows || record.download_url !== windows.download_url ||
        record.checksum_sha256 !== windows.checksum_sha256 || record.file_size !== windows.file_size) return false;
    return files.every(({ platform, name, size, sha256 }) => {
      const file = raw[platform];
      return file?.file_name === name && file.download_url === installerPublicUrl(name) &&
        file.file_size === size && file.checksum_sha256 === sha256;
    });
  }

  return { source: 'historical' as const, matches: stored?.every(Boolean) ? matches : null };
}
