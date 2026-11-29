/**
 * The commit gate: for each commit or push a call makes in this project, the
 * checks its changed files need, run against the exact tree it will carry.
 * Returns { deny } to block the call, { note } to let it through with a word
 * for the model, or {} when there was nothing to check.
 */

import { describe, isEmpty, judge, planChecks, rangeRecord, recordPass, steps as toSteps, subtractPassed, treeFacts } from './gate-checks.mjs'
import { LOCK_WAIT_S, localGaps, loadPasses, runLocally, runnerAvailable, runOnB4a, savePass, worktreeDrift } from './gate-run.mjs'
import { gateTargets, gitRead, mustStayLocal, tryGit } from './gate-scope.mjs'
import { projectOf } from './push-target.mjs'

// the hook's settings.json timeout is 900 s; everything here finishes, or is
// killed and reported as a timeout, inside this budget
const BUDGET_MS = 840000

const fmt = (s) => `${s < 10 ? s.toFixed(1) : Math.round(s)} s`

function filesLine(files) {
  const shown = files.slice(0, 6).map((f) => f.path)
  return `${files.length} file(s): ${shown.join(', ')}${files.length > shown.length ? `, +${files.length - shown.length} more` : ''}`
}

export async function gate(data, { projectRoot, now = Date.now, b4a = runOnB4a, local = runLocally, available = runnerAvailable } = {}) {
  const deadline = now() + BUDGET_MS
  const command = data.tool_input?.command || ''
  const shell = data.tool_name === 'PowerShell' ? 'powershell' : 'bash'
  const project = projectOf(data)
  if (!project) return {}
  const { targets, refusals } = gateTargets({ command, cwd: data.cwd || process.cwd(), shell, project })
  if (refusals.length) return { deny: ['COMMIT GATE: nothing was checked.', ...refusals].join('\n') }

  const blocked = []
  const passed = []
  for (const t of targets) {
    const label = `${t.top} (${t.branch ?? 'detached'}), ${t.kinds.join(' and ')} of ${filesLine(t.files)}`
    const git = (args) => gitRead(t.top, args)
    const plan = planChecks(t.files, t.kinds, treeFacts(git, t.tree, t.base))
    const passes = loadPasses(t.top)
    // a commit with nothing to check still passed, so a push of a range that holds it can add up the rest
    if (isEmpty(plan)) { if (t.kinds.includes('commit') && !passes[t.tree]) savePass(t.top, t.tree, recordPass(undefined, plan)); continue }
    const rangeTrees = t.kinds.includes('push') ? git(['log', '--format=%T', `${t.base}..${t.tip}`]).split('\n').filter(Boolean) : []
    const todo = subtractPassed(plan, rangeRecord(passes, t.tree, rangeTrees))
    if (isEmpty(todo)) { passed.push(`${label}: already passed`); continue }
    const steps = toSteps(todo)

    const notes = [...plan.why]
    let where = 'b4a'
    let result = null
    // what stops a local run, known before b4a is asked: with no fallback, b4a gets the whole wait
    const pushedElsewhere = !t.kinds.includes('commit') && tryGit(t.top, ['rev-parse', 'HEAD^{tree}']) !== t.tree
    const noLocal = pushedElsewhere ? `the pushed commit is not checked out in ${t.top}` : localGaps(t.top, steps, projectRoot)
    const stayLocal = process.env.OWLETTE_GATE_LOCAL === '1' ? 'OWLETTE_GATE_LOCAL=1' : mustStayLocal(t)
    if (stayLocal) notes.push(`kept off b4a: ${stayLocal}`)
    else if (!available()) notes.push('not on b4a: the owlette-b4a runner is not installed on this machine')
    else {
      // with a local fallback, two minutes stay in hand for it; without one, b4a may wait out most of the budget
      const left = (deadline - now()) / 1000
      const waitS = noLocal ? Math.max(LOCK_WAIT_S, left - 360) : LOCK_WAIT_S
      const r = await b4a(t.top, t.tip, t.base, steps, (noLocal ? left - 10 : left - 120) * 1000, waitS)
      if (r.ran) result = r
      else notes.push(`not on b4a: ${r.why}`)
    }
    if (!result) {
      where = 'here'
      if (noLocal) {
        blocked.push(`${label}\n${notes.join('\n')}\nand the checks cannot run here: ${noLocal}. Run the same command again once b4a is free${pushedElsewhere ? '' : ', or fix that'}.`)
        continue
      }
      const drift = worktreeDrift(t.top, t.tree)
      if (drift.length) notes.push(`the local run saw the working tree, which differs from the commit in ${drift.slice(0, 5).join(', ')}${drift.length > 5 ? ` and ${drift.length - 5} more` : ''}`)
      result = await local(t.top, steps, deadline, projectRoot)
      if (!result.ran) { blocked.push(`${label}\n${notes.join('\n')}\nnothing was checked: ${result.why}. Run the same command again.`); continue }
      result.exact = !drift.length
      result.secs = [...result.steps.values()].reduce((n, r) => n + r.secs, 0)
    }

    const verdicts = steps.map(([name]) => {
      // the check b4a was in when the deadline came has no exit marker
      const run = result.hung?.name === name ? { rc: null, text: '', secs: result.hung.secs, timedOut: true } : result.steps.get(name)
      if (!run) return { name, v: { ok: false, failures: [], preexisting: [], detail: [result.hung ? 'did not run: an earlier check timed out' : 'did not run'] } }
      return { name, run, v: judge(name, run, result.base?.get(name)) }
    })
    const timing = verdicts.map(({ name, run, v }) => `${describe(name, todo)} ${v.ok ? 'passed' : 'FAILED'}${run ? ` in ${fmt(run.secs)}` : ''}`).join('; ')
    const head = `${label}\nran on ${where === 'b4a' ? 'TEC-B4A' : 'this machine (jest at 4 workers)'}${result.secs ? ` in ${fmt(result.secs)}` : ''}: ${timing}`
    if (where === 'here' && verdicts.some(({ v }) => !v.ok)) notes.push('failures were not compared against the base, which only a b4a run does')
    const pre = verdicts.flatMap(({ name, v }) => v.preexisting.map((f) => `${name}: ${f.line}`))
    if (pre.length) notes.push(`${pre.length} failure(s) the base has too, not this change's: ${pre.slice(0, 3).join('; ')}${pre.length > 3 ? '; …' : ''}`)

    if (verdicts.every(({ v }) => v.ok)) {
      if (where === 'b4a' || result.exact) savePass(t.top, t.tree, recordPass(loadPasses(t.top)[t.tree], todo))
      passed.push([head, ...notes].join('\n'))
      continue
    }
    const errors = verdicts.filter(({ v }) => !v.ok).flatMap(({ name, v }) => {
      const shown = v.failures.slice(0, 6)
      return [
        `${name}: ${v.failures.length ? `${v.failures.length} new failure(s)` : 'failed'}`,
        ...v.detail.map((d) => `  ${d}`),
        ...shown.flatMap((f) => [`  ${f.line}`, ...(f.detail ?? []).map((d) => `      ${d}`)]),
        ...(v.failures.length > shown.length ? [`  … and ${v.failures.length - shown.length} more`] : []),
      ]
    })
    blocked.push([head, ...notes, ...errors].join('\n'))
  }

  if (blocked.length) {
    return { deny: ['COMMIT GATE FAILED: fix these, then run the same command again.', ...blocked, ...passed].join('\n\n') }
  }
  return passed.length ? { note: ['commit gate passed.', ...passed].join('\n\n') } : {}
}
