/**
 * PostToolUse hook (Bash): after a push or PR merge lands on this project's
 * dev/main, one process says what follows from it.
 *
 * - inside the e2e.yml path filter: watch the triggered "playwright e2e" run
 *   and, on failure, diagnose and PROPOSE a fix (never auto-repush: dev
 *   auto-deploys, main is protected). It detects only; it does NOT poll CI,
 *   because a 6-30 min `gh run watch` would hang the harness.
 * - agent/src/*.py or the installer script: the fleet only gets the change
 *   through an installer release, which stays with Claude (version bump,
 *   changelog entry, admin elevation and the upload flow).
 */

import { addContext } from './lib/hook-output.mjs'
import { pushTarget } from './lib/push-target.mjs'

// Keep in sync with .github/workflows/e2e.yml.
const PATH_FILTER = [
  (f) => f.startsWith('web/'),
  (f) => f === 'firestore.rules',
  (f) => f === 'firebase.json',
  (f) => f === '.github/workflows/e2e.yml',
]

const matchesFilter = (file) => PATH_FILTER.some((m) => m(file))

const isInstallerInput = (f) =>
  (f.startsWith('agent/src/') && f.endsWith('.py')) || f === 'agent/owlette_installer.iss'

function e2eReminder({ branch, sha, files, known }) {
  // fail open when the diff is unknowable: over-verifying beats missing a red run
  if (known && !files.some(matchesFilter)) return null
  return [
    `Landed on ${branch} (${sha.slice(0, 8) || 'sha unknown'}) inside the playwright e2e path filter, so the "playwright e2e" workflow (.github/workflows/e2e.yml) should run. Verify it succeeded:`,
    '',
    `1. Find the run: gh run list --workflow="playwright e2e" --branch ${branch}${sha ? ` --commit ${sha}` : ''} --limit 5 --json databaseId,status,conclusion`,
    `   GitHub can lag a few seconds; if none has appeared, wait ~15s and retry once.`,
    `2. Watch it in the BACKGROUND (cold CI can take ~30 min, target <6): gh run watch <databaseId> --exit-status --interval 60`,
    `3. On success: report green and stop.`,
    `4. On failure: gh run view <databaseId> --log-failed (and if needed gh run download <databaseId> -n playwright-report), diagnose the root cause, then PROPOSE a fix and wait for review. Do NOT auto-fix-and-repush.`,
    '',
    known
      ? `Changed files in e2e scope: ${files.filter(matchesFilter).join(', ')}`
      : `(Could not determine the landed diff — check whether a run was actually triggered.)`,
  ].join('\n')
}

function installerReminder({ branch, files }) {
  const agentFiles = files.filter(isInstallerInput)
  if (!agentFiles.length) return null
  const env = branch === 'main' ? 'prod' : 'dev'
  return [
    `Agent files landed on ${branch}: ${agentFiles.join(', ')}.`,
    `Machines only get them through an installer release. If this change should reach the ${env} fleet, follow the build-system skill's "Agent Installer Release" recipe (version bump and changelog entry come before the build).`,
  ].join('\n')
}

let input = ''
for await (const chunk of process.stdin) {
  input += chunk
}

try {
  const target = pushTarget(JSON.parse(input))
  const said = target ? [installerReminder(target), e2eReminder(target)].filter(Boolean) : []
  if (said.length) addContext('PostToolUse', said.join('\n\n'))
} catch (err) {
  process.stderr.write(`[post-push] Error: ${err.message}\n`)
}

process.exit(0)
