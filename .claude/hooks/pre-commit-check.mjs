/**
 * PreToolUse hook (Bash, PowerShell): the commit gate.
 *
 * On a `git commit` or `git push` that lands in this project, from any
 * worktree, it works out from git what the commit or push will carry (the
 * would-be tree, built in a temporary index, or the pushed commits against
 * their remote branch or their merge-base with origin/dev) and runs only the
 * checks those files need: tsc, jest on the related tests, py_compile and the
 * related agent tests on a commit, the whole agent suite on a push. They run
 * on TEC-B4A through ~/tools/owlette-b4a (jest at four workers), in a lane of
 * their own that no suite or e2e run holds; when another gate run holds it for
 * a minute, or b4a is unreachable or not set up, they run here, capped. A tree
 * that passed is cached in the repo's git dir, so pushing it again is free.
 * On b4a, a failure the base commit has too is reported apart and does not
 * block; a local run cannot compare, so it blocks.
 *
 * The whole jest suite (unless jest's config, setup or dependencies change)
 * and the e2e suite are not this hook's: CI runs them, and /preflight before
 * a web push. lib/commit-gate.mjs has the flow.
 *
 * Once a call is known to commit or push, it does not pass unchecked: an error
 * in the gate itself, or a call it cannot predict (a folder named by a loop
 * or other unset variable, a `git mv` before the commit), blocks it and says why.
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addContext, deny } from './lib/hook-output.mjs'
import { COMMIT_OR_PUSH, segments } from './lib/push-target.mjs'

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

let input = ''
for await (const chunk of process.stdin) {
  input += chunk
}

let data
let gated = false
try {
  data = JSON.parse(input)
  const shell = data.tool_name === 'PowerShell' ? 'powershell' : 'bash'
  // most calls stop here, before any git process starts
  gated = segments(data.tool_input?.command || '', shell).some((s) => COMMIT_OR_PUSH.test(s))
} catch {
  gated = false
}

if (gated) {
  try {
    const { gate } = await import('./lib/commit-gate.mjs')
    const result = await gate(data, { projectRoot: PROJECT_ROOT })
    // no output on a pass with nothing to say: an "allow" here would skip the
    // permission prompt for every matching call in the repo
    if (result.deny) deny(result.deny)
    else if (result.note) addContext('PreToolUse', result.note)
  } catch (err) {
    deny([
      'COMMIT GATE ERROR: the gate itself failed, so nothing was checked and the call is blocked.',
      String(err?.stack || err),
      'If the gate is wrong, say so to the owner; a person can still commit from a terminal outside Claude Code.',
    ].join('\n'))
  }
}

process.exit(0)
