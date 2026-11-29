/**
 * Where a Bash or PowerShell call's git work landed, for the hooks that care
 * which repo it hit. pre-commit-check gates only commits and pushes that land
 * in this project (gitCalls, projectOf); the post-push hooks react only to a
 * push or `gh pr merge` that reached this project's dev/main (pushTarget).
 */

import { execSync } from 'child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

const BRANCHES = ['dev', 'main']

// what may stand before the command: a subshell or group, a loop or if body,
// env / VAR=value, command / exec, sh -c " (or -lc), powershell's &
const LEAD = `^\\s*[({&!]*\\s*(?:(?:do|then|else|if|while|until|time|command|exec|nohup)\\s+)*(?:env\\s+)?(?:\\w+=(?:"[^"]*"|'[^']*'|\\S*)\\s+)*(?:(?:ba)?sh\\s+-\\w*c\\s+["']?)?`
const PATH_ARG = `(?:"[^"]+"|'[^']+'|\\S+)`
// git's global options sit between `git` and the subcommand: -C dir, -c k=v, --git-dir dir, --no-pager
const OPTS = `(?:(?:-C|-c|--git-dir|--work-tree|--namespace)\\s+${PATH_ARG}\\s+|--[\\w-]+(?:=\\S+)?\\s+)*`
const git = (sub) => new RegExp(`${LEAD}git(?:\\.exe)?\\s+${OPTS}${sub}\\b`)
const PUSH = git('push')
export const COMMIT_OR_PUSH = git('(?:commit|push)')
const MERGE = new RegExp(`${LEAD}gh\\s+pr\\s+merge\\b`)
const REPO_FLAG = /(?:\s-R|\s--repo)[\s=]+(?:[\w.-]+\/)?([\w.-]+\/[\w.-]+)(?=\s|$)/
const PR_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/

// heredoc bodies and powershell here-strings are data written to a file, not commands
const withoutHeredocs = (command) =>
  command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, '')
    .replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, "''")

/**
 * where the command substitution that starts at s[i] ends: $(...) in either
 * shell, or a bash `...`; -1 when none starts there. what is inside is the
 * substitution's own command, never a separator or a word break of this one.
 */
function substitutionEnd(s, i, shell) {
  if (s[i] === '$' && s[i + 1] === '(') {
    let depth = 0
    let quote = null
    for (let j = i + 1; j < s.length; j++) {
      const c = s[j]
      if (quote) { if (c === quote) quote = null; continue }
      if (c === "'" || c === '"') quote = c
      else if (c === '(') depth++
      else if (c === ')' && --depth === 0) return j
    }
    return s.length - 1
  }
  if (shell === 'bash' && s[i] === '`') {
    const j = s.indexOf('`', i + 1)
    return j < 0 ? s.length - 1 : j
  }
  return -1
}

/**
 * one shell command per segment, split at the && || ; | & and newlines that sit
 * outside quotes and command substitutions, and in powershell at its { }
 * blocks; a `sh -c "..."` body is split the same way, a line continuation
 * joins its lines, and a # comment is dropped (its apostrophes open no quote).
 * a segment counts only when it starts with the command.
 */
export function segments(command, shell = 'bash') {
  const esc = escapeChar(shell)
  const s = withoutHeredocs(command).replace(/\r\n/g, '\n')
  const out = []
  let cur = ''
  let quote = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    const sub = quote === "'" ? -1 : substitutionEnd(s, i, shell)
    if (sub >= 0) {
      cur += s.slice(i, sub + 1)
      i = sub
    } else if (quote) {
      cur += c
      if (c === quote) quote = null
      else if (c === esc && quote === '"' && i + 1 < s.length) cur += s[++i]
    } else if (c === "'" || c === '"') {
      quote = c
      cur += c
    } else if (c === esc && s[i + 1] === '\n') {
      cur += ' '
      i++
    } else if (c === esc && i + 1 < s.length) {
      cur += c + s[++i]
    } else if (shell === 'powershell' && (c === '{' || c === '}') && !/[$@]$/.test(cur)) {
      out.push(cur)
      cur = ''
    } else if (c === '#' && /(?:^|\s)$/.test(cur)) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++
    } else if (c === '&' && (s[i - 1] === '>' || s[i - 1] === '<' || s[i + 1] === '>')) {
      // 2>&1, >&2, &>file are redirections, not separators
      cur += c
    } else if ('\n;|&'.includes(c)) {
      out.push(cur)
      cur = ''
      if ((c === '&' || c === '|') && s[i + 1] === c) i++
    } else {
      cur += c
    }
  }
  out.push(cur)
  return out.flatMap((seg) => {
    const body = shBody(words(seg, shell))
    return body === null ? [seg] : segments(body, shell)
  })
}

const segment = (command, re) => segments(command).find((s) => re.test(s)) ?? null

const escapeChar = (shell) => (shell === 'powershell' ? '`' : '\\')

/**
 * the words of one segment, quotes removed. bash reads a backslash as an
 * escape; powershell reads it as a path separator and escapes with a backtick.
 * unquoted ( ) are dropped, so `(git push origin dev)` reads as the push. a
 * redirection (2>&1, >file, > file, 2>/dev/null, &>log, <in, <<<"s", powershell's
 * 2>$null and *> log) is the shell's, so it and its target are no word at all.
 * a command substitution stays one word, as written.
 */
export function words(seg, shell = 'bash') {
  const esc = escapeChar(shell)
  const out = []
  let cur = null
  let quote = null
  // the word now being read is a redirection's target
  let target = false
  const add = (c) => { cur = (cur ?? '') + c }
  const end = () => {
    if (cur !== null && !target) out.push(cur)
    if (cur !== null) target = false
    cur = null
  }
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]
    const sub = quote === "'" ? -1 : substitutionEnd(seg, i, shell)
    if (sub >= 0) {
      add(seg.slice(i, sub + 1))
      i = sub
    } else if (quote === "'") {
      if (c === "'") quote = null
      else add(c)
    } else if (quote === null && (c === '>' || c === '<')) {
      // a digit, & (bash) or * (powershell) right before it names the stream, and goes with it
      const fd = cur !== null && (/^\d+$/.test(cur) || cur === '&' || (shell === 'powershell' && cur === '*'))
      if (fd) cur = null
      end()
      while (/[<>|&]/.test(seg[i + 1] ?? '')) i++
      // >&2 and 2>&1 name a stream, not a file
      if (seg[i] === '&' && /[\d-]/.test(seg[i + 1] ?? '')) while (/[\d-]/.test(seg[i + 1] ?? '')) i++
      else target = true
    } else if (c === esc && seg[i + 1] === '\n') {
      // a line continuation, in or out of double quotes
      i++
    } else if (quote === '"') {
      if (c === '"') quote = null
      else if (c === esc && i + 1 < seg.length && (shell === 'powershell' || '"\\$`'.includes(seg[i + 1]))) add(seg[++i])
      else add(c)
    } else if (c === "'" || c === '"') {
      quote = c
      add('')
    } else if (c === esc && i + 1 < seg.length) {
      add(seg[++i])
    } else if (/\s/.test(c) || c === '(' || c === ')') {
      end()
    } else {
      add(c)
    }
  }
  end()
  return out
}

const LEAD_WORDS = new Set(['{', '}', '&', '!', 'env', 'do', 'then', 'else', 'if', 'while', 'until', 'time', 'command', 'exec', 'nohup'])

/** the words with what may stand before the command removed: { } & ! env VAR=value command, a loop or if body */
const leadless = (w) => {
  let i = 0
  while (i < w.length && (LEAD_WORDS.has(w[i]) || /^\w+=/.test(w[i]))) i++
  return w.slice(i)
}

/** a word the shell would expand ($VAR, $(...), a backtick), so its value is not in the text */
export const expands = (word) => /[$`]/.test(word)
const cmdWords = (text, shell) => leadless(words(text, shell))

/** the body of `sh -c "..."` / `bash -lc '...'`, or null */
function shBody(w) {
  const c = leadless(w)
  return /^(?:ba)?sh$/.test(c[0] ?? '') && /^-\w*c$/.test(c[1] ?? '') && c[2] !== undefined ? c[2] : null
}

/** git bash writes /c/Users/...; node on windows resolves c:/Users/... */
export function nativePath(p) {
  const home = p.replace(/^~(?=[/\\]|$)/, homedir())
  return process.platform === 'win32' ? home.replace(/^\/([a-z])(?=\/|$)/i, '$1:') : home
}

const CD = /^(?:cd|pushd|chdir|set-location|push-location|sl)$/i
// git global options that take the next word as their value
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path'])

/** a segment that only sets shell variables (`W=/x`, powershell's `$w = 'x'`): [name, value] pairs, or null */
function assignments(w, shell) {
  if (shell === 'powershell') return w.length === 3 && /^\$\w+$/.test(w[0]) && w[1] === '=' ? [[w[0].slice(1).toLowerCase(), w[2]]] : null
  return w.length && w.every((a) => /^\w+=/.test(a)) ? w.map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]) : null
}

/** $NAME and ${NAME} replaced by what the call itself set them to; anything else is left to expand */
const substitute = (word, vars, shell) =>
  word.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => vars.get(shell === 'powershell' ? (a ?? b).toLowerCase() : a ?? b) ?? m)

/**
 * each segment with the folder it ran in: the cwd, moved by a cd/pushd (or
 * Set-Location) before it. the reported cwd can already be past an in-project
 * cd, so a cd target that does not exist from there leaves the folder alone.
 * A variable the call set to a literal earlier is read as that value; a cd to
 * any other variable makes the folder unknown (null) until a literal absolute cd.
 */
function walk(command, cwd, shell, exists) {
  let dir = cwd
  const out = []
  const vars = new Map()
  for (const text of segments(command, shell)) {
    const all = words(text, shell)
    const set = assignments(all, shell)
    if (set) {
      for (const [name, value] of set) vars.set(name, substitute(value, vars, shell))
      continue
    }
    const w = leadless(all).map((a) => substitute(a, vars, shell))
    out.push({ text, words: w, dir })
    if (!CD.test(w[0] ?? '')) continue
    const target = w.slice(1).find((a) => !a.startsWith('-') && a !== '/d')
    if (!target) continue
    const next = moveTo(dir, target)
    if (next === null || exists(next)) dir = next
  }
  return out
}

/** `to` from `dir`; null when a variable names it, or it is relative to a folder already unknown */
function moveTo(dir, to) {
  if (expands(to)) return null
  const p = nativePath(to)
  return isAbsolute(p) ? resolve(p) : dir === null ? null : resolve(dir, p)
}

/** a git segment's subcommand, its arguments and the folder its -C options name */
function gitCall(w, dir) {
  if (!/^git(?:\.exe)?$/i.test(w[0] ?? '')) return null
  let i = 1
  while (i < w.length && w[i].startsWith('-')) {
    if (w[i] === '-C' && i + 1 < w.length) dir = moveTo(dir, w[++i])
    else if (GIT_VALUE_OPTS.has(w[i])) i++
    i++
  }
  return i < w.length ? { sub: w[i], args: w.slice(i + 1), dir } : null
}

/** every git call in the command, in order, with the folder it ran in */
export function gitCalls(command, cwd, { shell = 'bash', exists = existsSync } = {}) {
  return walk(command, cwd, shell, exists).flatMap(({ words: w, dir }) => {
    const call = gitCall(w, dir)
    return call ? [call] : []
  })
}

/** the folder each segment matching `re` ran in: the cwd, moved by `cd`/`pushd` before it, or its own `git -C` */
export function runDirs(command, cwd, re, exists = existsSync) {
  return walk(command, cwd, 'bash', exists)
    .filter(({ text }) => re.test(text))
    .map(({ words: w, dir }) => (gitCall(w, dir) ?? { dir }).dir)
    .filter((d) => d !== null)
}

/** owner/repo from a git remote url, lowercased */
export const repoSlug = (url) => url.trim().match(/[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1]?.toLowerCase() ?? null

/** the repo a merge names by `-R [host/]owner/repo` or by pr url, or null */
export function mergeRepo(command) {
  const merge = segment(command, MERGE)
  return (merge?.match(REPO_FLAG)?.[1] ?? merge?.match(PR_URL)?.[1])?.toLowerCase() ?? null
}

/** the merged pr's number ('' merges the current branch's pr), or null when nothing merges */
export function mergedPrRef(command) {
  const merge = segment(command, MERGE)
  if (merge === null) return null
  const args = merge.replace(MERGE, '')
  return args.match(/\/pull\/(\d+)/)?.[1] ?? args.match(/(?:^|\s)#?(\d+)(?=\s|$)/)?.[1] ?? ''
}

const pushArgs = (command) => {
  const s = segment(command, PUSH)
  return s === null ? null : gitCall(cmdWords(s, 'bash'), '.')?.args ?? []
}

/** the remote a push names (`git push mba dev` is not origin), or null when it names none */
export function pushRemote(command) {
  const args = pushArgs(command) ?? []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-o' || args[i] === '--push-option') i++
    else if (!args[i].startsWith('-')) return args[i]
  }
  return null
}

export const namedBranch = (command) =>
  pushArgs(command)?.find((a) => /^(?:.*:)?(?:refs\/heads\/)?(dev|main)$/.test(a))?.match(/(dev|main)$/)[1] ?? null

const run = (cmd, cwd) =>
  execSync(cmd, { cwd, encoding: 'utf-8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'] }).trim()

export const slugAt = (dir) => {
  try {
    return repoSlug(run('git remote get-url origin', dir))
  } catch {
    return null
  }
}

/** owner/repo of the project this session works on */
export const projectOf = (data) => slugAt(process.env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd())

/** @returns {{ branch: string, sha: string, files: string[], known: boolean } | null} */
export function pushTarget(data) {
  const command = data.tool_input?.command || ''
  const res = data.tool_response ?? {}
  const output = typeof res === 'string' ? res : `${res.stdout || ''}\n${res.stderr || ''}`
  if (/\[rejected\]|failed to push|^fatal:/m.test(output)) return null

  // most Bash calls stop here, before any git process starts
  const ref = mergedPrRef(command)
  if (ref === null && segment(command, PUSH) === null) return null

  const project = projectOf(data)
  if (!project) return null
  const cwd = data.cwd || process.cwd()

  if (ref !== null) {
    const dir = runDirs(command, cwd, MERGE)[0]
    if ((mergeRepo(command) ?? slugAt(dir)) !== project) return null
    // a bare `gh pr merge` names its pr only in gh's own output
    return mergedPr(ref || output.match(/erged pull request (?:[\w.-]+\/[\w.-]+)?#(\d+)/)?.[1] || '', project, dir)
  }

  const dir = runDirs(command, cwd, PUSH).find((d) => slugAt(d) === project)
  if (!dir) return null
  const remote = pushRemote(command)
  if (remote && remote !== 'origin') return null
  if (/--dry-run\b|--delete\b|\s:\S/.test(segment(command, PUSH))) return null

  let branch = namedBranch(command)
  try {
    branch ??= run('git rev-parse --abbrev-ref HEAD', dir)
  } catch {
    return null
  }
  if (!BRANCHES.includes(branch)) return null

  // origin/<branch>@{1} is the remote-tracking ref before this push.
  let sha = ''
  try {
    sha = run(`git rev-parse "origin/${branch}"`, dir)
    const files = run(`git diff --name-only "origin/${branch}@{1}..origin/${branch}"`, dir)
    return { branch, sha, files: files.split('\n').filter(Boolean), known: true }
  } catch {
    return { branch, sha, files: [], known: false }
  }
}

function mergedPr(ref, repo, dir) {
  try {
    // gh needs a pr when given --repo; without one it resolves the branch's pr in dir
    const target = ref ? `${ref} --repo ${repo}` : ''
    const pr = JSON.parse(run(`gh pr view ${target} --json state,baseRefName,mergeCommit,files`, dir))
    if (pr.state !== 'MERGED' || !BRANCHES.includes(pr.baseRefName)) return null
    return {
      branch: pr.baseRefName,
      sha: pr.mergeCommit?.oid || '',
      files: (pr.files || []).map((f) => f.path),
      known: Boolean(pr.files),
    }
  } catch {
    return null
  }
}
