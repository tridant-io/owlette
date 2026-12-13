/** @jest-environment node */

/**
 * /api/installer/* — the per-platform `files` map reads back from every
 * endpoint, a legacy doc synthesises `windows_x64`, and set-latest carries
 * `files` into `installer_metadata/latest`.
 */

import { createMockRequest } from './helpers/utils';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@/lib/installerStorage.server', () => ({
  ...jest.requireActual('@/lib/installerStorage.server'),
  readInstaller: jest.fn(),
}));

jest.mock('@/lib/installerProvenance', () => ({
  releaseDigests: jest.fn(async (version: string) => new Map([
    [`Owlette-Installer-v${version}.exe`, (version === '3.3.0' ? 'c' : 'a').repeat(64)],
    [`Owlette-Installer-v${version}.pkg`, 'b'.repeat(64)],
  ])),
}));

jest.mock('@/lib/auditLogClient', () => ({
  emitApiKeyUsed: jest.fn(),
  emitMutation: jest.fn(),
  scopeFingerprint: jest.fn(() => 'fp'),
}));

const mockResolveAuth = jest.fn();
jest.mock('@/lib/apiAuth.server', () => {
  const actual = jest.requireActual('@/lib/apiAuth.server');
  return {
    ...actual,
    resolveAuth: (...a: unknown[]) => mockResolveAuth(...a),
  };
});

// Firestore mock — keyed by document path; a collection query returns the
// docs seeded under it, sorted by the requested field.

const docStore: Record<string, Record<string, unknown> | null> = {};
const collectionDocs: Record<string, Array<{ id: string; data: Record<string, unknown> }>> = {};

function makeDocRef(parts: string[]): unknown {
  const path = parts.join('/');
  return {
    id: parts[parts.length - 1],
    get: jest.fn(async () => {
      const data = docStore[path];
      return {
        exists: data !== null && data !== undefined,
        id: parts[parts.length - 1],
        data: () => data ?? undefined,
      };
    }),
    set: jest.fn(async (data: Record<string, unknown>) => {
      docStore[path] = data;
    }),
    collection: (sub: string) => makeCollectionRef([...parts, sub]),
  };
}

function makeCollectionRef(parts: string[]): unknown {
  const path = parts.join('/');
  let orderField: string | null = null;
  let limit = 1000;

  const ref: Record<string, unknown> = {
    doc: (id: string) => makeDocRef([...parts, id]),
    orderBy: (field: string) => {
      orderField = field;
      return ref;
    },
    limit: (n: number) => {
      limit = n;
      return ref;
    },
    startAfter: () => ref,
    get: jest.fn(async () => {
      const docs = (collectionDocs[path] ?? []).slice();
      if (orderField) {
        const field = orderField;
        docs.sort((a, b) => (b.data[field] as number) - (a.data[field] as number));
      }
      return {
        docs: docs.slice(0, limit).map((d) => ({
          id: d.id,
          exists: true,
          data: () => d.data,
          ref: makeDocRef([...parts, d.id]),
        })),
      };
    }),
  };
  return ref;
}

jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({
    collection: (name: string) => makeCollectionRef([name]),
    runTransaction: async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        get: async (ref: { get: () => Promise<unknown> }) => ref.get(),
        set: (ref: { set: (data: Record<string, unknown>) => Promise<void> }, data: Record<string, unknown>) =>
          ref.set(data),
      }),
  }),
  getAdminAuth: () => ({
    verifyIdToken: jest.fn().mockRejectedValue(new Error('n/a')),
  }),
}));

// Imports come AFTER mocks

import { emitMutation } from '@/lib/auditLogClient';
import { INSTALLER_PLATFORMS, PLATFORM_EXT, installerFileName } from '@/lib/installerPlatform';
import { releaseDigests } from '@/lib/installerProvenance';
import { installerPublicUrl, readInstaller } from '@/lib/installerStorage.server';

import { GET as listGET } from '@/app/api/installer/route';
import { GET as latestGET } from '@/app/api/installer/latest/route';
import { POST as setLatestPOST } from '@/app/api/installer/[version]/set-latest/route';

// Fixtures

const WINDOWS_FILE = {
  download_url: 'https://storage.example.com/3.4.0/Owlette-Installer-v3.4.0.exe',
  checksum_sha256: 'a'.repeat(64),
  file_size: 1024,
  file_name: 'Owlette-Installer-v3.4.0.exe',
  uploaded_at: 1700000000000,
};

const MAC_FILE = {
  download_url: 'https://storage.example.com/3.4.0/Owlette-Installer-v3.4.0.pkg',
  checksum_sha256: 'b'.repeat(64),
  file_size: 2048,
  file_name: 'Owlette-Installer-v3.4.0.pkg',
  uploaded_at: 1700000001000,
};

function authedAsSuperadmin(perm: 'read' | 'admin'): void {
  mockResolveAuth.mockResolvedValue({
    userId: 'user-superadmin',
    keyContext: {
      keyId: 'key_test',
      environment: 'live',
      isLegacy: false,
      scopes: [{ resource: 'installer', id: '*', permissions: [perm] }],
      expiresAt: null,
    },
  });
  docStore['users/user-superadmin'] = { role: 'superadmin' };
}

// a doc written before `files` existed: the windows installer in the flat fields only
function seedLegacyVersion(version: string): void {
  seedVersionDoc(version, {
    version,
    download_url: `https://storage.example.com/${version}.exe`,
    checksum_sha256: 'c'.repeat(64),
    file_size: 4096,
    uploaded_at: 1600000000000,
    uploaded_by: 'admin',
    release_notes: null,
  });
}

function seedTwoFileVersion(version: string): void {
  seedVersionDoc(version, {
    version,
    download_url: WINDOWS_FILE.download_url,
    checksum_sha256: WINDOWS_FILE.checksum_sha256,
    file_size: WINDOWS_FILE.file_size,
    uploaded_at: WINDOWS_FILE.uploaded_at,
    uploaded_by: 'admin',
    release_notes: 'two platforms',
    files: { windows_x64: WINDOWS_FILE, macos_arm64: MAC_FILE },
  });
}

function seedVersionDoc(version: string, data: Record<string, unknown>): void {
  docStore[`installer_metadata/data/versions/${version}`] = data;
  collectionDocs['installer_metadata/data/versions'] = [
    ...(collectionDocs['installer_metadata/data/versions'] ?? []),
    { id: version, data },
  ];
}

function seedLatest(version: string): void {
  docStore['installer_metadata/latest'] = {
    version,
    release_date: '2026-04-28T00:00:00.000Z',
    promoted_at: 1700000002000,
    promoted_by: 'admin',
  };
}

function setLatestRequest(version: string) {
  return setLatestPOST(
    createMockRequest(`http://localhost/api/installer/${version}/set-latest`, {
      method: 'POST',
      headers: { 'Idempotency-Key': `installer-files-set-latest-${version}` },
      body: {},
    }),
    { params: Promise.resolve({ version }) },
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(docStore)) delete docStore[k];
  for (const k of Object.keys(collectionDocs)) delete collectionDocs[k];
});

describe('GET /api/installer', () => {
  it('returns files for every version, synthesising windows_x64 on a legacy doc', async () => {
    authedAsSuperadmin('read');
    seedLegacyVersion('3.3.0');
    seedTwoFileVersion('3.4.0');

    const res = await listGET(createMockRequest('http://localhost/api/installer'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.versions).toHaveLength(2);
    const [twoFile, legacy] = body.versions;
    expect(twoFile.version).toBe('3.4.0');
    expect(twoFile.files).toEqual({ windows_x64: WINDOWS_FILE, macos_arm64: MAC_FILE });
    expect(legacy.version).toBe('3.3.0');
    expect(legacy.files).toEqual({
      windows_x64: {
        download_url: 'https://storage.example.com/3.3.0.exe',
        checksum_sha256: 'c'.repeat(64),
        file_size: 4096,
        file_name: 'Owlette-Installer-v3.3.0.exe',
        uploaded_at: 1600000000000,
      },
    });
    // the flat alias is untouched
    expect(legacy.download_url).toBe('https://storage.example.com/3.3.0.exe');
  });
});

describe('GET /api/installer/latest', () => {
  it('returns both files of a two-platform version', async () => {
    authedAsSuperadmin('read');
    seedTwoFileVersion('3.4.0');
    seedLatest('3.4.0');

    const res = await latestGET(createMockRequest('http://localhost/api/installer/latest'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.version).toBe('3.4.0');
    expect(body.download_url).toBe(WINDOWS_FILE.download_url);
    expect(body.files).toEqual({ windows_x64: WINDOWS_FILE, macos_arm64: MAC_FILE });
  });

  it('synthesises files.windows_x64 for a legacy latest version', async () => {
    authedAsSuperadmin('read');
    seedLegacyVersion('3.3.0');
    seedLatest('3.3.0');

    const res = await latestGET(createMockRequest('http://localhost/api/installer/latest'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.files.windows_x64.file_name).toBe('Owlette-Installer-v3.3.0.exe');
    expect(body.files.windows_x64.download_url).toBe(body.download_url);
    expect(Object.keys(body.files)).toEqual(['windows_x64']);
  });
});

describe('POST /api/installer/{version}/set-latest', () => {
  it('keeps the old pointer when a second platform does not match its signed digest', async () => {
    authedAsSuperadmin('admin');
    seedTwoFileVersion('3.4.0');
    seedLatest('3.3.0');
    const { releaseDigests } = await import('@/lib/installerProvenance');
    jest.mocked(releaseDigests).mockResolvedValueOnce(new Map([
      ['Owlette-Installer-v3.4.0.exe', 'a'.repeat(64)],
      ['Owlette-Installer-v3.4.0.pkg', 'f'.repeat(64)],
    ]));
    const res = await setLatestRequest('3.4.0');
    expect(res.status).toBe(412);
    expect((await res.json()).code).toBe('provenance_mismatch');
    expect(docStore['installer_metadata/latest']?.version).toBe('3.3.0');
  });

  it('does not promote when signature verification is unavailable', async () => {
    authedAsSuperadmin('admin');
    seedTwoFileVersion('3.4.0');
    const { releaseDigests } = await import('@/lib/installerProvenance');
    jest.mocked(releaseDigests).mockRejectedValueOnce(new Error('cannot verify'));
    expect((await setLatestRequest('3.4.0')).status).toBe(412);
    expect(docStore['installer_metadata/latest']).toBeUndefined();
  });

  it('writes files into installer_metadata/latest and returns them', async () => {
    authedAsSuperadmin('admin');
    seedTwoFileVersion('3.4.0');

    const res = await setLatestRequest('3.4.0');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.latest.files).toEqual({ windows_x64: WINDOWS_FILE, macos_arm64: MAC_FILE });

    const written = docStore['installer_metadata/latest'];
    expect(written).toMatchObject({
      version: '3.4.0',
      download_url: WINDOWS_FILE.download_url,
      checksum_sha256: WINDOWS_FILE.checksum_sha256,
      file_size: WINDOWS_FILE.file_size,
      files: { windows_x64: WINDOWS_FILE, macos_arm64: MAC_FILE },
      promoted_by: 'user-superadmin',
    });
    expect(typeof written?.promoted_at).toBe('number');
  });

  it('promotes a legacy version with a synthesised windows_x64 entry', async () => {
    authedAsSuperadmin('admin');
    seedLegacyVersion('3.3.0');

    const res = await setLatestRequest('3.3.0');

    expect(res.status).toBe(200);
    expect(docStore['installer_metadata/latest']?.files).toEqual({
      windows_x64: {
        download_url: 'https://storage.example.com/3.3.0.exe',
        checksum_sha256: 'c'.repeat(64),
        file_size: 4096,
        file_name: 'Owlette-Installer-v3.3.0.exe',
        uploaded_at: 1600000000000,
      },
    });
  });
});

describe('historical installer rollback', () => {
  const records = {
    '4.2.15': {
      exe: [47388048, '930ecbb0cecf5dcdb8657238d6b80cabe70d03595821f0d92a55dd22c4693f74'],
      pkg: [154888905, 'b82bcc1f8a0e2549cad144ff094b09e189efe318d48720e254e1908c015dc9a7'],
      deb: [144862032, 'a281fe4a49a1f0c3ad13f868ed9dc6be6f7e0222d0ae6ce9b7a41735eaef56e7'],
    },
    '4.2.16': {
      exe: [47386560, '6b339dbe366d468cebcee0a9fc77de63822582bfce42baf0ed564262cc3e1d35'],
      pkg: [154892593, '7d2c29a8df17175ea8a8f497186d48d706aedefcf0ec5d8c760ba63776db3ff7'],
      deb: [144844874, 'bf7c838e1dba9e3402ab2cd0dde2b8cd955166fa20bc91f79e3f6e305fb09298'],
    },
  } as const;

  function seedPublished(version: keyof typeof records) {
    const files = INSTALLER_PLATFORMS.map(platform => {
      const name = installerFileName(version, platform);
      const [file_size, checksum_sha256] = records[version][PLATFORM_EXT[platform]];
      return [platform, { file_name: name, download_url: installerPublicUrl(name), file_size, checksum_sha256 }];
    });
    const entries = Object.fromEntries(files);
    const record = { ...entries.windows_x64, files: entries, version };
    seedVersionDoc(version, record);
    return record;
  }

  beforeEach(() => {
    authedAsSuperadmin('admin');
    seedLatest('4.2.16');
    jest.mocked(readInstaller).mockImplementation(async name => {
      const match = /^Owlette-Installer-v(4\.2\.1[56])\.(exe|pkg|deb)$/.exec(name);
      if (!match) return null;
      const [size, sha256] = records[match[1] as keyof typeof records][match[2] as 'exe' | 'pkg' | 'deb'];
      return { size, sha256, etag: 'published', contentType: 'application/octet-stream' };
    });
  });

  it('can roll back and restore both complete releases, recording the proof used', async () => {
    const older = seedPublished('4.2.15');
    const newer = seedPublished('4.2.16');
    for (const target of [older, newer]) {
      const response = await setLatestRequest(target.version);
      expect(response.status).toBe(200);
      expect(docStore['installer_metadata/latest']).toMatchObject({ version: target.version, files: target.files });
      expect(emitMutation).toHaveBeenCalledWith(expect.objectContaining({
        targetId: target.version,
        attributes: expect.objectContaining({ verification: 'historical' }),
      }));
    }
    expect(readInstaller).toHaveBeenCalledTimes(6);
    expect(releaseDigests).not.toHaveBeenCalled();
  });

  it('can return to 4.2.16 after a later release', async () => {
    seedPublished('4.2.16');
    seedLatest('4.3.0');
    expect((await setLatestRequest('4.2.16')).status).toBe(200);
  });

  it.each(['4.2.14', '4.2.15', 'invalid', undefined])('refuses to install 4.2.15 over %s', async latest => {
    seedPublished('4.2.15');
    if (latest) seedLatest(latest);
    else delete docStore['installer_metadata/latest'];
    expect((await setLatestRequest('4.2.15')).status).toBe(412);
    expect(docStore['installer_metadata/latest']?.version).toBe(latest);
  });

  it.each(['missing', 'extra', 'alias', 'hash', 'size', 'url', 'name', 'version'])(
    'does not move latest with a changed record (%s)', async field => {
      const record = seedPublished('4.2.15');
      const mac = record.files.macos_arm64;
      if (field === 'missing') delete record.files.windows_x64;
      if (field === 'extra') record.files.other = mac;
      if (field === 'alias') record.checksum_sha256 = 'b'.repeat(64);
      if (field === 'hash') mac.checksum_sha256 = 'b'.repeat(64);
      if (field === 'size') mac.file_size++;
      if (field === 'url') mac.download_url += '?different';
      if (field === 'name') mac.file_name = 'another.pkg';
      if (field === 'version') record.version = '4.2.16';
      const res = await setLatestRequest('4.2.15');
      expect(res.status).toBe(412);
      expect((await res.json()).code).toBe('rollback_unverified');
      expect(docStore['installer_metadata/latest']?.version).toBe('4.2.16');
      expect(emitMutation).not.toHaveBeenCalled();
    },
  );

  it.each(['missing', 'wrong bytes', 'unavailable'])('fails closed when storage is %s', async problem => {
    seedPublished('4.2.15');
    if (problem === 'unavailable') jest.mocked(readInstaller).mockRejectedValueOnce(new Error('offline'));
    else jest.mocked(readInstaller).mockResolvedValueOnce(problem === 'missing' ? null : {
      size: records['4.2.15'].exe[0], sha256: '0'.repeat(64), etag: 'changed', contentType: 'application/octet-stream',
    });
    expect((await setLatestRequest('4.2.15')).status).toBe(412);
    expect(docStore['installer_metadata/latest']?.version).toBe('4.2.16');
  });

  it('still requires signed builds when uploading these same files', async () => {
    const { installerProof } = await import('@/lib/installerProof.server');
    for (const version of ['4.2.15', '4.2.16'] as const) {
      const matches = await installerProof(version);
      const record = seedPublished(version);
      expect(matches(record)).toBe(false);
      for (const platform of INSTALLER_PLATFORMS) {
        expect(matches({ files: { [platform]: record.files[platform] } })).toBe(false);
      }
    }
    expect(releaseDigests).toHaveBeenCalledTimes(2);
    expect(readInstaller).not.toHaveBeenCalled();
  });
});
