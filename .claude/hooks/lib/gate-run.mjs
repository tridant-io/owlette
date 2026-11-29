/**
 * Runs the commit gate's checks: on TEC-B4A through the owlette-b4a runner
 * when it can, else on this machine, capped. Also the pass cache, so a tree
 * the gate already passed is not checked again.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { agentPython } from './agent-python.mjs'
import { parseSteps } from './gate-checks.mjs'
import { tryGit } from './gate-scope.mjs'

export const RUNNER = process.env.OWLETTE_GATE_RUNNER || join(homedir(), 'tools', 'owlette-b4a', 'owlette-b4a.sh')
// cmd's own `bash` is the wsl launcher on the owner's machines, so git bash by full path
const BASH = process.env.OWLETTE_GATE_BASH || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash')
// a hook waits this long behind another gate run in b4a's checks lane (suites
// and e2e have a lane of their own), then checks here instead
export const LOCK_WAIT_S = 60
const LOCAL_JEST_WORKERS = 4

/** runs a process to completion or its timeout, then kills its whole tree */
export function runProcess(exe, args, { cwd, env, timeoutMs }) {
  return new Promise((done) => {
    const started = Date.now()
    let child
    try {
      child = spawn(exe, args, {
        cwd, windowsHide: true, detached: process.platform !== 'win32',
        env: env ? { ...process.env, ...env } : process.env,
      })
    } catch (err) {
      done({ rc: null, text: String(err.message), timedOut: false, secs: 0 })
      return
    }
    let text = ''
    child.stdout.on('data', (d) => { text += d })
    child.stderr.on('data', (d) => { text += d })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid) }, Math.max(1000, timeoutMs))
    const finish = (rc, extra = '') => {
      clearTimeout(timer)
      done({ rc, text: text + extra, timedOut, secs: (Date.now() - started) / 1000 })
    }
    child.on('error', (err) => finish(null, `\n${err.message}`))
    child.on('close', (rc) => finish(rc))
  })
}

function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  else {
    try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

export const runnerAvailable = () => existsSync(RUNNER) && (process.platform !== 'win32' || existsSync(BASH))

/**
 * One b4a checks run of `steps` against commit `tip`, waiting up to `waitS`
 * for the lock. Returns { ran: true, steps, base, secs } when every step
 * reported, else { ran: false, why } so the caller can check locally instead.
 */
export async function runOnB4a(top, tip, base, steps, timeoutMs, waitS = LOCK_WAIT_S, runProc = runProcess) {
  const args = [RUNNER, top, 'checks', ...steps.flatMap((s, i) => (i ? ['::', ...s] : s))]
  const r = await runProc(BASH, args, {
    cwd: top,
    timeoutMs,
    env: {
      OWLETTE_B4A_COMMIT: tip,
      OWLETTE_B4A_BASE: base ?? '',
      // one folder for every hook run: its node_modules, venv and tsbuildinfo stay warm across branches
      OWLETTE_B4A_SLUG: 'hook-gate',
      OWLETTE_B4A_WAIT_SECONDS: String(Math.round(waitS)),
    },
  })
  const { steps: done, unfinished } = parseSteps(r.text)
  const missing = steps.map((s) => s[0]).filter((n) => !done.has(n))
  if (r.timedOut && unfinished) {
    // a check that hangs on b4a would hang here too: that is a result, not an outage
    return { ran: true, steps: done, hung: { name: unfinished, secs: r.secs }, secs: r.secs }
  }
  if (!missing.length) {
    const baseRuns = new Map([...done].filter(([k]) => k.startsWith('base-')).map(([k, v]) => [k.slice(5), v]))
    return { ran: true, steps: done, base: baseRuns, secs: r.secs }
  }
  const why = r.timedOut ? `b4a gave no result within ${Math.round(r.secs)} s`
    : r.rc === 75 ? `another gate run held b4a's checks lane for ${Math.round(waitS)} s (${(r.text.match(/holds the b4a lock \((.*)\); gave up/) ?? [])[1] ?? 'unnamed'})`
      : r.rc === 69 ? 'b4a could not be reached'
        : r.rc === 70 ? `b4a could not set up the run: ${lastB4aLine(r.text)}`
          : `the b4a run stopped before ${missing.join(', ')} reported (exit ${r.rc}): ${lastB4aLine(r.text)}`
  return { ran: false, why }
}

const lastB4aLine = (text) => text.split('\n').map((l) => l.trim()).filter((l) => /^(b4a|owlette-b4a):/.test(l)).pop() ?? 'no output'

// ---- local

/** one local run at a time across every session on this machine */
async function localLock(deadline) {
  const path = join(tmpdir(), 'owlette-commit-gate-local.lock')
  for (;;) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx' })
      return () => { try { unlinkSync(path) } catch { /* someone took it over */ } }
    } catch {
      let holder
      try { holder = Number(readFileSync(path, 'utf8')) } catch { continue /* released meanwhile */ }
      let alive = !holder // a holder still writing its pid
      try { if (holder) { process.kill(holder, 0); alive = true } } catch (err) { alive = err.code === 'EPERM' }
      // a lock whose holder died is taken over
      if (!alive) { try { unlinkSync(path) } catch { /* raced */ } continue }
      if (Date.now() > deadline) return null
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}

/** what a local run needs that this worktree lacks, as an actionable sentence, or null */
export function localGaps(top, steps, projectRoot) {
  const web = steps.some((s) => s[0] === 'tsc' || s[0] === 'jest')
  const py = steps.some((s) => s[0] === 'pytest' || s[0] === 'py_compile')
  const gaps = []
  if (web && !existsSync(join(top, 'web', 'node_modules', 'jest', 'bin', 'jest.js'))) gaps.push(`${join(top, 'web')} has no node_modules (run \`cd web && npm ci\` there)`)
  if (py && !(agentPython(top) ?? agentPython(projectRoot))) gaps.push('there is no agent venv (run `powershell -File scripts\\bootstrap-windows.ps1 -InstallAgentDeps`)')
  return gaps.length ? gaps.join('; ') : null
}

/** runs `steps` in the worktree itself, jest capped at four workers; returns { ran, steps, why } */
export async function runLocally(top, steps, deadline, projectRoot, runProc = runProcess) {
  const release = await localLock(deadline - 60000)
  if (!release) return { ran: false, why: 'another session held the local check lock until the deadline' }
  try {
    const python = agentPython(top) ?? agentPython(projectRoot)
    const done = new Map()
    for (const [name, ...args] of steps) {
      const left = deadline - Date.now()
      if (left < 5000) { done.set(name, { rc: null, text: '', timedOut: true, secs: 0 }); break }
      const web = join(top, 'web')
      const call = {
        tsc: [process.execPath, [join(web, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], web],
        jest: [process.execPath, [join(web, 'node_modules', 'jest', 'bin', 'jest.js'), ...args, `--maxWorkers=${LOCAL_JEST_WORKERS}`], web],
        py_compile: [python, ['-m', 'py_compile', ...args], join(top, 'agent')],
        pytest: [python, ['-m', 'pytest', ...args], join(top, 'agent')],
      }[name]
      done.set(name, await runProc(call[0], call[1], { cwd: call[2], timeoutMs: left }))
    }
    return { ran: true, steps: done }
  } finally {
    release()
  }
}

/** the paths under web/ and agent/ where the worktree differs from `tree`; a local run sees the worktree */
export function worktreeDrift(top, tree) {
  const changed = tryGit(top, ['diff', '--name-only', tree, '--', 'web', 'agent']) ?? ''
  const untracked = tryGit(top, ['ls-files', '--others', '--exclude-standard', '--', 'web', 'agent']) ?? ''
  return [...new Set(`${changed}\n${untracked}`.split('\n').filter(Boolean))]
}

// ---- pass cache: per tree, what passed. a tree is content, so every worktree shares it

const CACHE_CAP = 400

const cachePath = (top) => {
  const common = tryGit(top, ['rev-parse', '--git-common-dir'])
  return common ? join(resolve(top, common), 'owlette-gate-passes.json') : null
}

export function loadPasses(top) {
  const path = cachePath(top)
  try {
    return path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  } catch {
    return {}
  }
}

export function savePass(top, tree, rec) {
  const path = cachePath(top)
  if (!path) return
  const all = { ...loadPasses(top), [tree]: rec }
  const kept = Object.fromEntries(Object.entries(all).sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0)).slice(0, CACHE_CAP))
  mkdirSync(resolve(path, '..'), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(kept))
  renameSync(tmp, path)
}
