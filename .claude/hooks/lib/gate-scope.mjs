/**
 * What a commit or push will actually carry, worked out from git before the
 * call runs: the tree, the commit it would make, the base it is measured
 * against and the files that differ. Nothing here touches the real index,
 * HEAD, a branch or the stash list. A commit's would-be tree is built in a
 * temporary index (GIT_INDEX_FILE) by replaying the call's own `git add`s, and
 * becomes an unreferenced commit object, so it can be shipped and checked out
 * elsewhere exactly as it will land.
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { expands, gitCalls, repoSlug } from './push-target.mjs'

// a fixed identity, so commit-tree works where user.name is unset; the object is never a branch tip
const GATE_IDENTITY = {
  GIT_AUTHOR_NAME: 'owlette commit gate', GIT_AUTHOR_EMAIL: 'gate@owlette.invalid',
  GIT_COMMITTER_NAME: 'owlette commit gate', GIT_COMMITTER_EMAIL: 'gate@owlette.invalid',
}

// subcommands that change HEAD or the index in ways the gate cannot replay
// without touching the worktree; a commit or push after one in the same call
// cannot be predicted, so the call is refused with a way forward
const MOVES_HEAD = new Set(['merge', 'rebase', 'cherry-pick', 'revert', 'pull', 'am', 'reset', 'commit-tree'])
const CHANGES_INDEX = new Set(['mv', 'stash', 'apply', 'read-tree', 'update-index', 'checkout-index'])

export function git(cwd, args, { env, input } = {}) {
  return execFileSync('git', args, {
    cwd, input, encoding: 'utf8', timeout: 30000, maxBuffer: 64 << 20, windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).replace(/\s+$/, '')
}

export function tryGit(cwd, args, opts) {
  try {
    return git(cwd, args, opts)
  } catch {
    return null
  }
}

/** git's stdout, '' when it found nothing (a grep's exit 1); a real error throws, so nothing narrows silently */
export function gitRead(cwd, args) {
  try {
    return git(cwd, args)
  } catch (err) {
    if (err.status === 1 && !String(err.stderr || '').trim()) return ''
    throw new Error(`git ${args.slice(0, 3).join(' ')} failed in ${cwd}: ${String(err.stderr || err.message).trim().split('\n')[0]}`)
  }
}

const lines = (s) => (s ? s.split('\n').filter(Boolean) : [])

/** commit's options: which take a value, and what the flags mean for the tree */
const COMMIT_VALUE = new Set(['-m', '-F', '-C', '-c', '-t', '--message', '--file', '--reuse-message', '--reedit-message',
  '--fixup', '--squash', '--template', '--author', '--date', '--cleanup', '--trailer'])
const COMMIT_SHORT_VALUE = 'mFCct'

export function parseCommitArgs(args) {
  const o = { all: false, amend: false, include: false, dryRun: false, allowEmpty: false, unreplayable: null, paths: [], pathspecFile: null, nul: false }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') { o.paths.push(...args.slice(i + 1)); break }
    if (a.startsWith('--')) {
      const name = a.split('=')[0]
      if (name === '--pathspec-from-file') o.pathspecFile = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i]
      else if (COMMIT_VALUE.has(name) && !a.includes('=')) i++
      else if (name === '--all') o.all = true
      else if (name === '--amend') o.amend = true
      else if (name === '--include') o.include = true
      else if (name === '--dry-run') o.dryRun = true
      else if (name === '--allow-empty') o.allowEmpty = true
      else if (name === '--pathspec-file-nul') o.nul = true
      else if (name === '--interactive' || name === '--patch') o.unreplayable = name
      continue
    }
    if (a.startsWith('-') && a.length > 1) {
      // a bundle of short flags; a value-taking letter takes the rest, or the next word
      for (let j = 1; j < a.length; j++) {
        const f = a[j]
        if (COMMIT_SHORT_VALUE.includes(f)) { if (j === a.length - 1) i++; break }
        if (f === 'a') o.all = true
        else if (f === 'i') o.include = true
        else if (f === 'p') o.unreplayable = '--patch'
      }
      continue
    }
    o.paths.push(a)
  }
  return o
}

const PUSH_VALUE = new Set(['--repo', '-o', '--push-option', '--receive-pack', '--exec'])

export function parsePushArgs(args) {
  const o = { remote: null, refspecs: [], dryRun: false, delete: false, everything: null, tags: false }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') { continue }
    if (PUSH_VALUE.has(a)) { i++; continue }
    if (a.startsWith('-')) {
      if (a === '--dry-run' || a === '-n') o.dryRun = true
      else if (a === '--delete' || a === '-d') o.delete = true
      else if (a === '--all' || a === '--mirror' || a === '--branches') o.everything = a
      else if (a === '--tags') o.tags = true
      continue
    }
    if (o.remote === null) o.remote = a
    else o.refspecs.push(a)
  }
  return o
}

/** branches whose work stays on this machine: release, local and private work is checked here, not on b4a */
export const PRIVATE_BRANCH = /^(?:release|local|private)\/|security/i

/**
 * Every commit and push in a Bash or PowerShell call that lands in `project`,
 * with what it carries. Returns { targets, refusals }: a refusal is a call the
 * gate cannot predict, with the reason and the way forward.
 */
export function gateTargets({ command, cwd, shell = 'bash', project, exists = existsSync }) {
  const calls = gitCalls(command, cwd, { shell, exists })
  const targets = []
  const refusals = []
  const repos = new Map()
  const tops = new Map()
  const tempFiles = []

  const repoOf = (dir) => {
    if (!tops.has(dir)) tops.set(dir, tryGit(dir, ['rev-parse', '--show-toplevel']))
    const top = tops.get(dir)
    if (!top) return null
    const key = resolve(top)
    if (!repos.has(key)) {
      const url = tryGit(key, ['remote', 'get-url', 'origin'])
      repos.set(key, { top: key, inProject: Boolean(url) && repoSlug(url) === project, index: null, head: undefined, pending: [], blocker: null })
    }
    return repos.get(key)
  }

  // a git call in a folder a variable names may be any repo, this one included
  let unknown = null
  try {
    for (const call of calls) {
      const { sub } = call
      if (!['add', 'rm', 'restore', 'commit', 'push', 'checkout', 'switch'].includes(sub) && !MOVES_HEAD.has(sub) && !CHANGES_INDEX.has(sub)) continue
      const shown = `git ${sub}${call.args.length ? ' ' + call.args.join(' ') : ''}`
      if (call.dir === null || !exists(call.dir)) {
        const where = call.dir === null
          ? 'a folder a shell variable names, so the gate cannot tell which repo or tree it checks. Write the path literally (no $VAR, no loop variable).'
          : `${call.dir}, which does not exist yet, so the gate cannot check it. Create it in a call before this one.`
        if (sub === 'commit' || sub === 'push') refusals.push(`\`${shown}\` runs in ${where}`)
        else unknown = shown
        continue
      }
      const repo = repoOf(call.dir)
      if (!repo?.inProject) continue
      const named = sub === 'push' ? parsePushArgs(call.args).refspecs : sub === 'commit' ? [...parseCommitArgs(call.args).paths, parseCommitArgs(call.args).pathspecFile ?? ''] : []
      const vars = named.filter(expands)
      if (vars.length) { refusals.push(`${repo.top}: \`${shown}\` names ${vars.join(', ')} through a shell variable, which the gate cannot read. Write it literally.`); continue }
      if (sub === 'commit') {
        if (unknown) { refusals.push(refusal(repo, { shown: unknown }, 'commit')); continue }
        if (repo.blocker) { refusals.push(refusal(repo, repo.blocker, 'commit')); continue }
        const t = commitTarget(repo, call, tempFiles)
        if (t.refusal) refusals.push(t.refusal)
        else if (t.target) targets.push(t.target)
      } else if (sub === 'push') {
        if (repo.blocker?.movesHead) { refusals.push(refusal(repo, repo.blocker, 'push')); continue }
        const r = pushTargets(repo, call)
        targets.push(...r.targets)
        refusals.push(...r.refusals)
      } else if (sub === 'add' || sub === 'rm' || (sub === 'restore' && staysInIndex(call.args))) {
        repo.pending.push(call)
      } else if ((sub === 'checkout' || sub === 'switch') && createdBranch(call.args)) {
        // a new branch at HEAD changes neither HEAD's commit nor the index, only the name later commits and pushes go under
        repo.branch = createdBranch(call.args)
      } else {
        repo.blocker = { shown, movesHead: MOVES_HEAD.has(sub) || sub === 'checkout' || sub === 'switch' }
      }
    }
  } finally {
    for (const f of tempFiles) for (const p of [f, `${f}.lock`]) if (existsSync(p)) unlinkSync(p)
  }
  return { targets: mergeSameTree(targets), refusals }
}

const refusal = (repo, blocker, what) =>
  `${repo.top}: this call runs \`${blocker.shown}\` before its ${what}, so the gate cannot tell what the ${what} will carry. Run that in its own call first, then the ${what}.`

const staysInIndex = (args) =>
  (args.includes('--staged') || args.includes('-S')) && !args.includes('--worktree') && !args.includes('-W')
/** the branch `git switch -c x` / `git checkout -b x` makes at HEAD, or null (a start point moves HEAD) */
function createdBranch(args) {
  const i = args.findIndex((a) => ['-b', '-B', '-c', '-C', '--create', '--force-create'].includes(a))
  const positional = args.filter((a) => !a.startsWith('-'))
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('-') && positional.length === 1 ? args[i + 1] : null
}

function tempIndex(tempFiles) {
  const path = join(tmpdir(), `owlette-gate-${process.pid}-${tempFiles.length}.index`)
  tempFiles.push(path)
  return path
}

/** the real index as it stands, copied to a temp file the gate may change */
function startIndex(repo, tempFiles) {
  if (repo.index) return repo.index
  const path = tempIndex(tempFiles)
  const real = resolve(repo.top, git(repo.top, ['rev-parse', '--git-path', 'index']))
  if (existsSync(real)) copyFileSync(real, path)
  repo.index = path
  return path
}

/** replays the call's own `git add`/`git rm`/`git restore --staged` into the temp index */
function replay(repo, call, index) {
  const env = { GIT_INDEX_FILE: index }
  let args = call.args
  if (call.sub === 'add' && args.some((a) => ['-p', '--patch', '-i', '--interactive', '-e', '--edit'].includes(a))) {
    return `\`git add ${args.join(' ')}\` is interactive`
  }
  // `git rm` would delete from the worktree too; --cached leaves it alone and gives the same index
  if (call.sub === 'rm' && !args.includes('--cached')) args = ['--cached', ...args]
  try {
    git(call.dir, [call.sub, ...args], { env })
    return null
  } catch (err) {
    // a path a later segment creates (cat > f && git add f) is not there yet
    const missing = args.filter((a) => !a.startsWith('-') && !existsSync(resolve(call.dir, a)))
    const kept = args.filter((a) => !missing.includes(a))
    if (call.sub === 'add' && missing.length && kept.some((a) => !a.startsWith('-'))) {
      try { git(call.dir, ['add', ...kept], { env }) } catch { /* reported below */ }
    }
    const gated = missing.filter((a) => /^(?:web|agent)\//.test(relative(repo.top, resolve(call.dir, a)).replace(/\\/g, '/')))
    if (gated.length) return `\`git ${call.sub} ${call.args.join(' ')}\` names ${gated.join(', ')}, which does not exist yet`
    if (!missing.length) return `\`git ${call.sub} ${call.args.join(' ')}\` failed: ${String(err.stderr || err.message).trim().split('\n')[0]}`
    return null
  }
}

let emptyTree = null
const EMPTY = (top) => (emptyTree ??= git(top, ['hash-object', '-t', 'tree', '--stdin'], { input: '' }))

function commitTarget(repo, call, tempFiles) {
  const o = parseCommitArgs(call.args)
  if (o.dryRun) return {}
  if (o.unreplayable) return { refusal: `${repo.top}: the gate cannot predict \`git commit ${o.unreplayable}\`. Stage what you want first, then commit without it.` }
  if (o.pathspecFile) {
    const file = resolve(call.dir, o.pathspecFile)
    if (!existsSync(file)) return { refusal: `${repo.top}: \`--pathspec-from-file=${o.pathspecFile}\` does not exist yet, so the gate cannot read what the commit takes. Write the file in a call before the commit.` }
    o.paths.push(...readFileSync(file, 'utf8').split(o.nul ? '\0' : /\r?\n/).filter(Boolean))
  }
  const head = repo.head !== undefined ? repo.head : tryGit(repo.top, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  const index = startIndex(repo, tempFiles)
  for (const p of repo.pending) {
    const problem = replay(repo, p, index)
    if (problem) return { refusal: `${repo.top}: ${problem}, so the gate cannot build the commit. Create or stage the files in a call before the commit.` }
  }
  repo.pending = []
  const env = { GIT_INDEX_FILE: index }
  if (o.all) git(repo.top, ['add', '-u'], { env })
  let commitIndex = index
  if (o.paths.length) {
    // --only (the default with paths): HEAD plus those paths; the real index also takes them
    git(call.dir, ['add', '-A', '--', ...o.paths], { env })
    if (!o.include) {
      commitIndex = tempIndex(tempFiles)
      const only = { GIT_INDEX_FILE: commitIndex }
      git(repo.top, head ? ['read-tree', head] : ['read-tree', '--empty'], { env: only })
      git(call.dir, ['add', '-A', '--', ...o.paths], { env: only })
    }
  }
  const tree = tryGit(repo.top, ['write-tree'], { env: { GIT_INDEX_FILE: commitIndex } })
  // unmerged entries: git refuses this commit itself
  if (!tree) return {}
  const parents = o.amend && head ? lines(git(repo.top, ['rev-list', '--parents', '-n', '1', head])).join(' ').split(' ').slice(1) : head ? [head] : []
  const base = parents[0] ?? null
  const baseTree = base ? git(repo.top, ['rev-parse', `${base}^{tree}`]) : EMPTY(repo.top)
  if (!o.amend && !o.allowEmpty && head && tree === git(repo.top, ['rev-parse', `${head}^{tree}`])) return {}
  const tip = git(repo.top, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'owlette commit gate'], { env: GATE_IDENTITY })
  repo.head = tip
  return {
    target: {
      kinds: ['commit'], top: repo.top, branch: branchOf(repo), tip, tree, base,
      files: diffFiles(repo.top, baseTree, tree),
    },
  }
}

/** the branch the repo is on at this point of the call: one the call made, else the one checked out */
const branchOf = (repo) => (repo.branch !== undefined ? repo.branch : tryGit(repo.top, ['symbolic-ref', '--quiet', '--short', 'HEAD']))

/** changed files as { status, path }, renames split into a delete and an add */
export function diffFiles(top, from, to) {
  return lines(git(top, ['diff', '--name-status', '--no-renames', from, to])).map((l) => {
    const [status, ...rest] = l.split('\t')
    return { status: status[0], path: rest.join('\t') }
  })
}

function pushTargets(repo, call) {
  const o = parsePushArgs(call.args)
  if (o.dryRun || o.delete) return { targets: [], refusals: [] }
  if (o.everything) return { targets: [], refusals: [`${repo.top}: the gate cannot scope \`git push ${o.everything}\`. Push the branches by name.`] }
  const top = repo.top
  const remote = o.remote ?? 'origin'
  const current = branchOf(repo)
  let refspecs = o.refspecs
  if (!refspecs.length) {
    if (o.tags || !current) return { targets: [], refusals: [] }
    refspecs = ['HEAD']
  }
  const targets = []
  const refusals = []
  for (const spec of refspecs) {
    const [src, rawDst] = spec.replace(/^\+/, '').split(':')
    let dst = rawDst ?? src
    // :branch deletes it
    if (!src) continue
    const full = tryGit(top, ['rev-parse', '--symbolic-full-name', src])
    if (full?.startsWith('refs/tags/') || dst.startsWith('refs/tags/') || tryGit(top, ['cat-file', '-t', src]) === 'tag') continue
    // the checked-out branch by any name; one this call made has no ref yet
    const headLike = src === 'HEAD' || src === '@' || (current && (src === current || full === `refs/heads/${current}`))
    const tip = headLike
      ? repo.head ?? tryGit(top, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      : tryGit(top, ['rev-parse', '--verify', '--quiet', `${src}^{commit}`])
    if (!tip) { refusals.push(`${top}: the gate cannot find \`${src}\`, which \`git push ${call.args.join(' ')}\` pushes.`); continue }
    if (dst === 'HEAD' || dst === '@') dst = current ?? ''
    if (headLike && rawDst === undefined) dst = current ?? ''
    dst = dst.replace(/^refs\/heads\//, '')
    const tracking = dst && tryGit(top, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${dst}^{commit}`])
    let base
    if (tracking) {
      if (tryGit(top, ['merge-base', '--is-ancestor', tip, tracking]) !== null) continue
      base = tryGit(top, ['merge-base', tip, tracking])
    } else {
      base = tryGit(top, ['merge-base', tip, 'origin/dev']) ?? tryGit(top, ['merge-base', tip, 'origin/main'])
    }
    if (!base) { refusals.push(`${top}: the gate cannot find where \`${src}\` leaves ${remote}/${dst || 'dev'}, so it cannot tell what the push carries.`); continue }
    const tree = git(top, ['rev-parse', `${tip}^{tree}`])
    targets.push({
      kinds: ['push'], top, branch: headLike ? current : src.replace(/^refs\/heads\//, ''), tip, tree, base,
      files: diffFiles(top, base, tip),
    })
  }
  return { targets, refusals }
}

/** a commit and the push of it in one call are one check of one tree */
function mergeSameTree(targets) {
  const out = []
  for (const t of targets) {
    const same = out.find((o) => o.top === t.top && o.tree === t.tree)
    if (!same) { out.push({ ...t }); continue }
    same.kinds = [...new Set([...same.kinds, ...t.kinds])]
    if (t.kinds.includes('push')) { same.base = t.base; same.tip = t.tip }
    const seen = new Set(same.files.map((f) => f.path))
    same.files.push(...t.files.filter((f) => !seen.has(f.path)))
  }
  return out.filter((t) => t.files.length)
}

/** a worktree may keep the gate local: a private branch name, or the marker file in its git dir */
export function mustStayLocal(target) {
  if (target.branch && PRIVATE_BRANCH.test(target.branch)) return `branch ${target.branch} is private`
  const marker = tryGit(target.top, ['rev-parse', '--git-path', 'owlette-gate-local'])
  if (marker && existsSync(resolve(target.top, marker))) return 'this worktree has an owlette-gate-local marker'
  return null
}
