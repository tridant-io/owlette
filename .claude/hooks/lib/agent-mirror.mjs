/**
 * Whether deploy-agent may mirror an edited agent/src file into the installed
 * agent. It copies by file name, so a worktree at another version, or on a
 * release or private branch, would mix its modules into the running service.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tryGit } from './gate-scope.mjs'

// release and private work, which the installed agent never runs
const PRIVATE_BRANCH = /^(?:release|local|private)\/|security/i

const version = (path) => {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return null
  }
}

/** why the mirror is skipped, or null to copy as before (also when a version cannot be read) */
export function mirrorSkip(filePath, installedVersionFile) {
  const top = tryGit(dirname(filePath), ['rev-parse', '--show-toplevel'])
  if (!top) return null
  const branch = tryGit(top, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (branch && PRIVATE_BRANCH.test(branch)) return `${top} is on ${branch}`
  const mine = version(join(top, 'agent', 'VERSION'))
  const installed = version(installedVersionFile)
  if (mine && installed && mine !== installed) return `${top} is at ${mine}, the installed agent at ${installed}`
  return null
}
