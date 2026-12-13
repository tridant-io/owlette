# agent installer release runbook

This runbook is for maintainers shipping the Owlette agent installers: one version carries up to three files, keyed by the fleet's own platform key.

- Windows (`windows_x64`): `Owlette-Installer-vX.Y.Z.exe`
- macOS, Apple silicon on macOS 15+ (`macos_arm64`): `Owlette-Installer-vX.Y.Z.pkg`
- Linux, Ubuntu 24.04 (`linux_x64`): `Owlette-Installer-vX.Y.Z.deb`

Use the signed GitHub Release for all uploads. Local builds are for development and testing.

It also covers the 3-step API upload that rolls a version out to agents, plus operational concerns around `setAsLatest`, demotion, smoke testing, and Windows signing.

This document is only for the installer surface. For non-installer deploys, use `/docs/runbooks/production-deploy.md`.

## prerequisites

- Windows machine with admin rights, for the `.exe`.
- Inno Setup 6.x installed, or `%ISCC%` set to the compiler path.
- The signing setup in "code signing context" below. TEC-A4D and TEC-B4A have it.
- Node.js 22 + npm, and the Rust toolchain (rustup) with the MSVC C++ build tools — the full build compiles the desktop app.
- CMake, on `PATH` or the copy inside the Visual Studio install: the swoop build compiles the vendored opus with it, and the full build stops without it.
- The `.pkg` and `.deb`: `agent/build/macos/build.sh` on a Mac that holds the Developer ID identities and a notarytool profile, and `agent/build/linux/build.sh` on Ubuntu 24.04. The tag's CI build (path b) runs after the upload (step 8), so it cannot supply the files that roll out.
- `/.claude/.env.local` containing `OWLETTE_API_KEY`.
- API key scope: `installer=*:write`, plus `installer=*:admin` to set latest (`--set-latest`, `setAsLatest: true`).
- Installer upload keys must be minted by a superadmin.
- Push access to `dev` or the appropriate release branch.
- Firebase admin access for `installer_metadata` visibility, if needed.
- Access to the target base URL: `https://dev.owlette.app` or `https://owlette.app`.
- Test machines for post-release smoke testing: a Windows box, plus an Apple silicon Mac and an Ubuntu 24.04 box for the platforms the release ships.

Accepted auth headers:

```bash
x-api-key: "$OWLETTE_API_KEY"
```

```bash
Authorization: "Bearer owk_..."
```

The upload API requires a unique `Idempotency-Key` on both the `POST` and the finalize `PUT`.

## publishing a signed release

Merge the release changes, push the version tag on the intended commit and wait for the installer workflow to finish. Use Node 22.22.2 or later in the Node 22 line with the locked web dependencies installed. From the repository root, run the verification step first.

```bash
node scripts/upload-installer.mjs --env dev --version X.Y.Z --verify-only
```

Without file arguments the tool downloads the Windows, macOS and Linux installers from the tagged release and removes its temporary copies on exit. The tool and API each verify Sigstore provenance from the pinned SLSA builder, the Owlette workflow, release tag and SHA-256 of each file. The publisher checks all files before the first upload. The API repeats the checks against the stored bytes and verifies the whole version on promotion. To update the pinned builder, update both the release workflow and the verifier, then test a tagged build.

Local rebuilds normally differ from CI. Leave existing published versions alone. If a version has different bytes, use a fresh version and tag.

## local packaging checks

Use these steps to check a build before tagging.

1. Pick `X.Y.Z`.

Default bump granularity is patch unless a minor or major bump is explicit.

2. Update `/docs/changelog.md` **and** `/web/content/docs/changelog.mdx` — both, same entry.

Add the release section before running the installer build:

```markdown
## [X.Y.Z] - YYYY-MM-DD
```

This is mandatory because every installer bakes the version into its filename.

In the same commit, bring `/demo` up to date with what the release changed on the dashboard, `git diff "$(git describe --tags --abbrev=0)"..HEAD -- web/app/dashboard web/components web/hooks web/contexts`: sample data in `web/lib/demo-data.ts`, props in `web/app/demo/page.tsx`. The build-system skill has the details.

3. Sync version files.

```bash
node scripts/sync-versions.js X.Y.Z
```

This sets every version surface the script knows, the list in [version-management.md](../internal/version-management.md): the `VERSION` files, the web and desktop packages, both Tauri configs, the four crates' `Cargo.toml` and the version strings in `README.md` and `.claude/CLAUDE.md`. `firestore.rules` keeps its own version.

4. Commit, and do not push.

Commit the changelog and version changes as `release: X.Y.Z` on a `release/X.Y.Z` branch. Nothing goes to GitHub (no push, PR merge or tag) until every installer is built, uploaded to dev and its download verified: a pushed bump with no installer behind it is a release that does not exist yet. Step 8 is the push.

5. Build the installer.

`build_installer_full.bat` ends with `pause` and pauses on every error branch, so run it with stdin redirected from `NUL` and invoke it by full path, or it hangs a non-interactive shell:

```powershell
$env:OWLETTE_SIGN = '1'; cmd /c "<repo>\agent\build_installer_full.bat < NUL > %TEMP%\installer-build.log 2>&1"
```

Exit code 0 means the `.exe` was built; read the log on failure. Do not use `powershell -Command "& './build_installer_full.bat'"`, which hangs on the trailing `pause`.

`OWLETTE_SIGN=1` is what signs a release. Without it the build still exits 0 and the installer is unsigned; `upload-installer.mjs` then refuses the file unless you pass `--allow-unsigned`. The quick build never signs. See "code signing context" below.

Expected runtime is about 5 minutes.

Expected output, and where the other two files come from:

```text
agent/build/installer_output/Owlette-Installer-vX.Y.Z.exe   this build
agent/build/macos/Owlette-Installer-vX.Y.Z.pkg              agent/build/macos/build.sh on a Mac
agent/build/linux/Owlette-Installer-vX.Y.Z.deb              agent/build/linux/build.sh on Ubuntu 24.04
```

Tool discovery:

- Inno Setup respects `%ISCC%`, checks `PATH`, then falls back to the default install path.
- No system Python is used: the build downloads the Python 3.11.8 embeddable zip into `agent/downloads/` and verifies its SHA-256 before extracting it.
- Cargo is found through `%USERPROFILE%\.cargo\bin`, which the build prepends to `PATH`.

## upload the verified release

After the tag workflow succeeds, publish the release to dev and smoke-test it. Use the same version and the production target only when a production rollout is approved.

```bash
node scripts/upload-installer.mjs --env dev --version X.Y.Z --set-latest
```

- The platform is the extension: `.exe` → `windows_x64`, `.pkg` → `macos_arm64`, `.deb` → `linux_x64`. One file per platform, one to three files.
- `--env dev` reads `OWLETTE_API_KEY` and `OWLETTE_DEV_API_URL`; `--env prod` reads `OWLETTE_API_KEY_PROD` and `OWLETTE_PROD_API_URL`, all from `/.claude/.env.local`.
- The release notes are the version's `## [X.Y.Z]` section of `docs/changelog.md`; the run stops if there is none. `--notes "…"` overrides them. They are what tridant id shows for the release.
- Notes that went out stale are corrected with `--notes-only` and no files: it sends the section (or `--notes`) through `PATCH /api/installer/{version}`, which changes only the notes, on the latest pointer too when it is that version. Never re-upload to change them.
- Where the files land is the server's choice: with `INSTALLER_R2_ACCESS_KEY_ID` and `INSTALLER_R2_SECRET_ACCESS_KEY` set, R2 behind `https://download.tridant.io/owlette/` (prod) or `https://download-staging.tridant.io/owlette/` (dev); without them, Firebase Storage. A file on the download host is immutable: a version already published there is refused (`409 installer_published`), so bump the version.
- `--set-latest` promotes the version once the last file has finalized and registers it with tridant id; the run prints a `tridant id:` line (`registered`, `failed (<error>)`, `skipped` or `not_configured`). A failed registration never fails the promote; retry it with **register again** on `/admin/installers`. Leave `--set-latest` off until you are ready to roll out.
- It prints each file's sha256 and finalize response, then the `files` keys on `GET /api/installer/latest`. A failure stops the run and names the files not published.
- Idempotency keys are deterministic (`installer-<step>-<version>-<platform>`), so a re-run within 24 hours replays the first result for an unchanged request. `--key-tag <tag>` appends to them, to publish a version again within that window.
- To move a version that is still on Firebase Storage to the download host, run the same command with its exact files and `--key-tag r2`. The server refuses different bytes (`409 installer_differs`).

The manual curl form is under "the 3-step api upload (in detail)" below.

Run the post-release smoke checks below after promotion.

## CI build and provenance

The CI build is `.github/workflows/build-installer.yml`.

Triggers:

- tag push matching `v[0-9]+.[0-9]+.[0-9]+`, for example `v2.11.0`
- `workflow_dispatch`

Jobs:

- `security-gate`: runs `.github/workflows/security-gate.yml` first; every build job waits on it, so a live advisory stops the release before anything is built.
- `build-windows`: `windows-latest`; pins Python 3.11 with `setup-python`; runs `build_installer_full.bat payload`, which stops before the Inno compile; uploads the payload as artifact `windows-payload` for a day. It holds no credential.
- `package-windows`: `windows-latest`; the only job with an Azure token; uses the runner's preinstalled Inno Setup 6 and fails if it is missing; runs `build_installer_full.bat compile` on the payload, signed on a `v*` tag through the `release` GitHub environment and unsigned on a branch dispatch; uploads artifact `installer-windows`; retains it for 7 days.
- `build-macos`: `macos-26` (for its SDK; the pkg still targets macOS 15), in the tag-restricted `release` GitHub environment that holds the eight `APPLE_*` secrets; imports the Developer ID certificates into a temporary keychain, runs `agent/build/macos/build.sh` to sign, notarize and staple the pkg, validates the staple, then removes the keychain and notary key; uploads artifact `installer-macos`. A dispatch run without the secrets stops here and nothing is attested.
- `build-linux`: `ubuntu-24.04`; runs `agent/build/linux/build.sh`; uploads artifact `installer-linux`.
- `digest`: one `sha256sum` line per file, base64-encoded as the SLSA subject list.
- `provenance`: uses `slsa-framework/slsa-github-generator`; creates one in-toto attestation over the three files; signs with Sigstore keyless signing; uploads the attestation as a GitHub Release asset on tag pushes.
- `release`, tag-only: uses `softprops/action-gh-release@v3` and attaches the `.exe`, `.pkg` and `.deb` to the GitHub Release.
- `verify`, tag-only: downloads the three installers and the provenance, then runs `slsa-verifier verify-artifact` over all of them.

CI does not push the installers to storage, write `installer_metadata`, update the app's `latest` installer pointer, or replace the manual 3-step API upload.

To publish the verified artifacts, use the upload command above with no file arguments. Providing explicit file paths also works when the files exactly match the release.

## the 3-step api upload (in detail)

`scripts/upload-installer.mjs` runs these three steps for every file it is given. Use the manual form below only when the script cannot run. The platform (`windows_x64`, `macos_arm64`, `linux_x64`) is derived from the file's extension (`.exe`, `.pkg`, `.deb`); `platform` may also be sent explicitly on step 1 and must then match the extension. Each platform's file is its own three steps under the same version; finalize merges it into the version's `files` map and, for a `.exe`, refreshes the top-level `download_url` alias.

Canonical endpoint:

```text
POST /api/installer/upload
PUT /api/installer/upload
```

Removed endpoint:

```text
/api/admin/installer/upload
```

Use the canonical endpoint only.

The route wraps `withIdempotency(..., { requireKey: true })`, so missing keys hard-fail.

Use a different unique idempotency key for step 1 and step 3.

Do not send an idempotency key to the signed upload URL in step 2.

### step 1: post /api/installer/upload

Purpose:

- create an upload intent
- validate auth and metadata
- return a signed upload URL: R2 behind the download host when the server has installer R2 configured, else GCS
- record whether finalize should set this version as latest

```bash
API_KEY=$(grep '^OWLETTE_API_KEY=' .claude/.env.local | cut -d= -f2)   # prod: '^OWLETTE_API_KEY_PROD='
BASE_URL="https://dev.owlette.app"
VERSION="X.Y.Z"
FILE_NAME="Owlette-Installer-vX.Y.Z.exe"   # or the .pkg / .deb: the three steps run once per file

curl -s -X POST "$BASE_URL/api/installer/upload" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -H "Idempotency-Key: installer-upload-$VERSION-$(date +%s)" \
  -d "{\"version\":\"$VERSION\",\"fileName\":\"$FILE_NAME\",\"releaseNotes\":\"Release $VERSION\",\"setAsLatest\":true}"
```

Use this base URL for production:

```bash
BASE_URL="https://owlette.app"
```

Return shape:

```json
{
  "uploadUrl": "https://<account-id>.r2.cloudflarestorage.com/owlette-downloads-staging/uploads/<uploadId>?X-Amz-...",
  "uploadId": "...",
  "platform": "windows_x64",
  "storagePath": "uploads/<uploadId>",
  "expiresAt": "..."
}
```

The signed URL has a 15-minute window. If it expires, request a new one. On R2 it points at a private staging key: the file reaches its public `download.tridant.io` name only when step 3 has checked it.

### step 2: put to the signed url

Purpose:

- upload the exact installer bytes to the signed destination

```bash
INSTALLER="agent/build/installer_output/Owlette-Installer-vX.Y.Z.exe"   # or the .pkg / .deb this run is for

curl -X PUT "$UPLOAD_URL" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @"$INSTALLER"
```

Rules:

- use `Content-Type: application/octet-stream`
- use `--data-binary`
- upload the same bytes whose sha256 will be finalized
- do not send `Idempotency-Key`
- do not send the Owlette API key to the storage host

### step 3: put /api/installer/upload (finalize)

Purpose:

- finalize the uploaded object
- compute or verify sha256
- write installer metadata
- update `latest` when the upload was created with `setAsLatest:true`

```bash
UPLOAD_ID="<uploadId from step 1>"
SHA256="<hex sha256>"

curl -s -X PUT "$BASE_URL/api/installer/upload" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -H "Idempotency-Key: installer-finalize-$VERSION-$(date +%s)" \
  -d "{\"uploadId\":\"$UPLOAD_ID\",\"checksum_sha256\":\"$SHA256\"}"
```

`checksum_sha256` is optional, but supplying it is preferred.

If supplied and bytes differ, finalize returns `412 checksum_mismatch`.

If omitted, the server computes the checksum.

### common errors

- `400` missing idempotency key: add `Idempotency-Key` to step 1 or step 3.
- `403` wrong scope: confirm `installer=*:write`, `installer=*:admin` when `setAsLatest` is true or left out (the upload defaults it to true), and a superadmin-minted key.
- `412 checksum_mismatch`: recompute sha256 for the exact uploaded file and retry with a new key.
- `409 installer_published` (step 1 or 3): the version's file for this platform is already on the download host, which caches it as immutable. Bump the version.
- A `500` from step 3 on R2 can leave the record pointing at a file that never reached the download host (the copy failed). Finalize the same `uploadId` again (an R2 upload does not expire at finalize), or re-run the script with the same files and a new `--key-tag`.
- `409 installer_differs` (step 3): the version is already published with a different file for this platform. Upload the same bytes, or bump the version.
- Expired upload URL: signed URLs last 15 minutes; restart from step 1.
- Wrong route: use `/api/installer/upload`, not `/api/admin/installer/upload`.
- Missing remote checksum: current agents reject installers without `sha256_checksum`.

## preflight checklist

- [ ] Release version `X.Y.Z` is chosen.
- [ ] Bump granularity is patch by default, or minor/major by explicit choice.
- [ ] `/docs/changelog.md` has `## [X.Y.Z] - YYYY-MM-DD`.
- [ ] `/web/content/docs/changelog.mdx` has the SAME entry — this is the one customers read.
- [ ] `/demo` shows what this release changed on the dashboard, and `e2e/specs/public/demo.spec.ts` passes.
- [ ] Agent docs screenshots recaptured against THIS build: `node scripts/refresh-docs-screens.mjs`, and `node scripts/refresh-docs-screens.mjs --check` exits 0. NOT the bare `npm run screenshots:desktop` — that photographs whatever version is already installed.
- [ ] Changelog is updated before `build_installer_full.bat`.
- [ ] The build ran with `OWLETTE_SIGN=1`.
- [ ] `node scripts/sync-versions.js X.Y.Z` has been run.
- [ ] `/VERSION` is bumped.
- [ ] `/agent/VERSION` is bumped.
- [ ] `/web/package.json` is bumped.
- [ ] Version and changelog changes are committed on `release/X.Y.Z` and not pushed yet.
- [ ] Inno Setup 6.x is installed, `%ISCC%` is set, or `PATH` can find `ISCC`.
- [ ] Node.js 22 + npm and the Rust toolchain are available (the build compiles `desktop/`).
- [ ] Every file the release ships is built, one per platform:
  - `agent/build/installer_output/Owlette-Installer-vX.Y.Z.exe`
  - `agent/build/macos/Owlette-Installer-vX.Y.Z.pkg` (when the release ships macOS)
  - `agent/build/linux/Owlette-Installer-vX.Y.Z.deb` (when the release ships Linux)
- [ ] `--env` names the intended environment.
- [ ] `OWLETTE_API_KEY` (dev) or `OWLETTE_API_KEY_PROD` (prod) is loaded from `/.claude/.env.local`.
- [ ] API key scope is `installer=*:write`, plus `installer=*:admin` when passing `--set-latest`.
- [ ] `node scripts/upload-installer.mjs` is given one file per platform, with `--set-latest` only when ready to roll out.
- [ ] The run ends with a `latest:` line naming every platform uploaded.
- [ ] With `--set-latest`, the `tridant id:` line says `registered`, or the failure is retried from `/admin/installers`.
- [ ] Manual curl fallback only: unique `Idempotency-Key` on the POST and the finalize PUT, none on the storage PUT; `--data-binary` with `Content-Type: application/octet-stream`; `checksum_sha256` supplied on finalize.
- [ ] Any new `self.*` attribute is set in `OwletteService._init_state()`.
- [ ] `agent/tests/unit/test_service_shutdown.py::test_the_hosted_instance_carries_every_shutdown_attribute` passes.
- [ ] `service.log` will be tailed for at least 30 seconds after restart.
- [ ] No blocking IO was added to the 5-second main service loop (`SLEEP_INTERVAL` in `agent/src/owlette_service.py`).
- [ ] ConnectionManager backoff remains `BACKOFF_BASE=30s`.
- [ ] ConnectionManager backoff remains `BACKOFF_MAX=3600s`.
- [ ] ConnectionManager still never gives up.
- [ ] `firebase_admin` is not imported.
- [ ] `agent/src/firebase_client.py` remains the only Firestore REST client path.
- [ ] Token values are not interpolated in log lines.
- [ ] `scripts/check-no-token-logs.mjs` has not been bypassed.
- [ ] Remote installer metadata includes `sha256_checksum`.
- [ ] Maintainer understands `9dccd12`: agents now require `sha256_checksum`.
- [ ] If using CI artifact, it was downloaded from the GitHub Release.
- [ ] The verification-only run passed for the exact tag and each selected file.
- [ ] A test machine per platform the release ships is ready for smoke testing (Windows; Apple silicon Mac; Ubuntu 24.04).
- [ ] The hoot CLI pin the shipped agent actually reads exists in the target environment and pins the CLI version the shipped SDK expects (`claude_agent_sdk/_cli_version.py`). A 3.4+ agent reads `installer_metadata/cortex_cli_<osFamily>_<arch>` — `cortex_cli_windows_x64` for a Windows installer — and never the unsuffixed `installer_metadata/cortex_cli`, which every pre-3.4 agent in the field still reads and which must stay current alongside it until the fleet floor is 3.4. Since 3.0.0 the Windows installer no longer bundles `claude.exe`; a missing or stale pin leaves local hoot dead on every fresh install. See `/docs/internal/cortex-cli-provisioning.md`.

## post-release smoke

1. Verify each file is downloadable from `https://owlette.app/download?os=windows`, `?os=macos` and `?os=linux` (or the environment equivalent); a platform the version has no file for answers `404 no <os> build in vX.Y.Z`.
2. Confirm the downloaded filenames and version.
3. Pair a controlled test machine per platform the release ships (Windows; Apple silicon Mac; Ubuntu 24.04) using the new installer.
4. Watch `service.log` for at least 30 seconds after restart.
5. Look for `AttributeError`, crash-loop entries in `logs\service_host.log` (Windows), startup failures, connection failures, and update loop failures.
6. Treat log stability as a release gate because missing service state has caused repeated crash loops before.
7. Confirm the dashboard shows the agent online.
8. Confirm the dashboard shows the released version.
9. Confirm normal service traffic works.
10. Confirm no token values appear in visible logs.
11. With Firebase admin visibility, confirm the version exists in `installer_metadata`.
12. Confirm `sha256_checksum` is present.
13. Confirm `latest` points at the intended version and its `files` map names every platform uploaded (`owlette installer latest` prints one line per file).
14. Confirm active versions still satisfy the deletion floor.

## demote / rollback

Every upload requires the signed GitHub build. **Set as latest** also checks the destination's attestation, with one exception for six files published before that requirement.

- From a newer version, you can roll back to **4.2.15** or **4.2.16**. After rolling back to 4.2.15, you can restore **4.2.16**. The exception cannot initialize an empty release list.
- For these two versions, the server streams all three original files from this environment's download bucket and checks the SHA-256 hashes and sizes recorded in [setLatestProof.ts](../../web/app/api/installer/[version]/set-latest/setLatestProof.ts). Dev and production served identical files when those hashes were recorded. These files differ from the GitHub builds for the same tags.
- The transaction checks the current version, all three platform records, their exact filenames and URLs, and the Windows fields older clients use. HTTP 412 with `rollback_unverified` leaves `latest` unchanged. Check the target, bucket availability and file records. Never edit a hash to make a file pass.
- A successful `set_latest` audit entry records `verification` as `historical` or `github`. For any other local build, publish a signed forward fix.

Demote by pointing `latest` back at the previous good version, which must still be in `installer_metadata` and not soft-deleted. Any one of:

- **set as latest** on that version's row in `/admin/installers`
- `owlette installer set-latest <version>`
- the API, with an `installer=*:admin` key (superadmin-minted) or a superadmin session:

```bash
curl -s -X POST "$BASE_URL/api/installer/<version>/set-latest" \
  -H "x-api-key: <key with installer=*:admin>" \
  -H "Idempotency-Key: installer-set-latest-<version>-$(date +%s)"
```

An `installer=*:write` key alone cannot move the pointer. After the transaction, Owlette registers the target with tridant id and yanks newer registered versions. Check the sync result. Never re-upload an old version to demote.

Soft-delete is gated by `min-active-versions >= 2`; the system should not delete the only active version.

Rollback caveat:

- customers already auto-updated to a broken version continue running it
- demoting `latest` prevents additional agents from selecting that version
- a higher-version forward fix is the only certain way to reach already-updated agents

Practical sequence:

1. Demote `latest` to stop further rollout.
2. Confirm download metadata points to the previous good version.
3. Smoke test a fresh install against the demoted version.
4. Prepare and ship a higher-version forward fix.

## code signing context

A local Windows build signs when `OWLETTE_SIGN=1` is set; without it the installer is unsigned. CI's Windows build signs on a `v*` tag and stays unsigned on a branch dispatch. The macOS pkg is Developer ID signed, notarized and stapled by `agent/build/macos/build.sh` when it runs with `APPLE_SIGNING_IDENTITY`, `--installer-identity` and `--notarize <notarytool profile>` (or the three `--notary-*` flags): on the Mac that builds the release, and again in CI's `build-macos` job on the tag. A run without the signing identities produces an unsigned pkg.

`scripts/sign.ps1` does the signing, with Azure Artifact Signing and the metadata in `agent/artifact-signing.json`. The publisher is `Tridant, Inc.`. A local build checks it can sign before the slow steps (in CI, `package-windows` checks after the payload is built), signs `owlette-host`, `owlette-swoop`, `owlette-desktop` and `owlette-swoop-viewer` before Inno packs them, and Inno signs setup and its uninstaller. Upload the file the build produced: the sha256 agents check is of the signed bytes, so signing anything after the upload breaks self-update.

The machine needs SignTool 10.0.22621.755 or newer (Windows SDK), the NuGet package `Microsoft.ArtifactSigning.Client` under `%USERPROFILE%\.nuget\packages`, the .NET 8 runtime, and `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` as user variables. TEC-A4D and TEC-B4A have them. The account's 5,000 signatures a month are shared with Moonshine; a build uses six.

Check a signed file:

```powershell
signtool verify /pa /v Owlette-Installer-vX.Y.Z.exe
```

The certificate behind a signature lasts three days. The timestamp `sign.ps1` adds is what keeps the signature valid after that.

CI holds no signing secret. The `package-windows` job gets a GitHub OIDC token, and `sign.ps1` uses it to sign in to Azure as the Entra app `owlette-ci-signing`, which holds only the signer role and trusts only this repo's `release` environment. `scripts/setup-ci-signing.sh` creates all of that, needs an owner's Azure sign-in, and is safe to re-run.

The token never reaches the job that runs pip, npm and cargo dependencies. One certificate profile signs every Tridant product, so a token in a compromised dependency's hands could sign anything as Tridant, and a revoked profile would stop every product's signing. `build-windows` builds the payload with no credential; `package-windows` runs only our scripts, SignTool and the runner's own Inno on it, and fails rather than install Inno itself. So a compromised dependency can no longer use the token or sign arbitrary files. It can still replace any of the four executables in the payload, and on a tag run that replacement is signed as Tridant and published; nothing short of building without third-party code closes that.

One accepted risk remains: the `release` environment admits `v*` tags, so anyone with write access who pushes such a tag gets a build signed as Tridant.

CI-built installers ship with SLSA L3 provenance through a Sigstore-keyless in-toto attestation in `build-installer.yml`. SLSA provenance is not Windows publisher signing.

Signing shows a verified publisher, not day-one trust: SmartScreen can still warn until the publisher has built reputation. An unsigned installer shows `Unknown publisher`, and enterprise environments may treat it differently.

## known caveats

- CI does not push to Firebase Storage.
- CI does not write `installer_metadata`.
- CI does not update `latest`.
- Manual API upload is still required after CI to roll out to agents.
- A local rebuild cannot replace a signed release whose checksums differ.
- If using CI artifacts for rollout, download them from the GitHub Release.
- CI signs and notarizes the pkg only on a tag: the Apple secrets live in the tag-restricted `release` environment, and a run without them stops at `build-macos` with nothing attested. The pkg that rolls out is the one built and notarized on a Mac before the push (step 5).
- The fleet update sends each machine the file for its own platform; a machine whose platform the version has no file for is skipped and named. A version missing a platform's file leaves that platform's machines on their current version.
- The silent install (`/ADD=`) is Windows only; macOS and Linux spend a generated phrase through a `config/pairing.json` preseed, which the dashboard's generate-code tab renders.
- Demoting to an older version is `POST /api/installer/{version}/set-latest` (see "demote / rollback"), never a re-upload.
- Soft-delete is gated by a minimum of 2 active versions.
- Agents already on a bad version need a higher-version forward fix.
- Since `9dccd12`, agents reject installers without `sha256_checksum`.
- `/api/admin/installer/upload` was removed; use `/api/installer/upload`.

## further reading

- `/docs/runbooks/production-deploy.md`
- `/docs/runbooks/hotfix-rollback.md`
- `/docs/internal/version-management.md`
- `/docs/internal/cortex-cli-provisioning.md`
- `/agent/BUILD.md`
- `/.claude/CLAUDE.md`
