/**
 * Which checks a set of changed files needs, and how to read their output.
 *
 * web: tsc over the whole project whenever code it type-checks changed (a type
 * error can surface anywhere), and jest on the tests related to the change:
 * jest's own --findRelatedTests import graph, plus what that graph cannot see.
 * That is the tests that read files with fs (route scanners, docs and style
 * checks), every test that names a changed file outside web/ or a deleted
 * module, and the whole suite when jest's config, setup or dependencies change.
 *
 * agent: py_compile on the changed modules, and pytest on the tests that name
 * a changed module (or sit under a conftest that does); the whole suite when
 * pytest's config, a conftest or the requirements change, and on every push,
 * which is what catches a break that travels through another module.
 *
 * Everything here is pure, or reads the tree through the `git` it is given.
 */

import { posix } from 'node:path'

const WEB_FULL = [
  /^web\/(?:package\.json|package-lock\.json|jest\.config\.js|jest\.setup\.js|tsconfig\.json|next\.config\.ts|babel\.config\.\w+|\.babelrc)$/,
  /^web\/(?:.*\/)?__mocks__\//,
]
// what tsconfig excludes: tests, e2e specs and the jest config
const TSC_SKIP = /^web\/(?:__tests__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|^web\/jest[^/]*\.js$/
const CODE = /\.[cm]?[jt]sx?$|\.json$/
const AGENT_FULL = /^agent\/(?:pytest\.ini|requirements(?:-dev)?\.txt|tests\/(?:.*\/)?(?:conftest|__init__)\.py)$/
// a test that reads files itself is invisible to the import graph. POSIX ERE,
// as `git grep -E` reads it: no (?:...) groups
const FS_READ = "readFileSync|readdirSync|readFile\\(|statSync|existsSync|globSync|fs/promises|from ['\"](node:)?fs['\"]|require\\(['\"](node:)?fs['\"]\\)"
// past this many changed files the related set is most of the suite anyway
const RELATED_CAP = 300

/** a web file jest runs as a test: its testMatch less its testPathIgnorePatterns */
export function isWebTest(path) {
  if (!path.startsWith('web/')) return false
  const p = `/${path}`
  if (!/\/__tests__\/.*\.[jt]sx?$|\.(?:spec|test)\.[jt]sx?$/.test(p)) return false
  return !['/node_modules/', '/.next/', '__tests__/api/helpers/', '/e2e/', '/e2e-live/', '/__tests__/rules/'].some((x) => p.includes(x))
}

export const isAgentTest = (path) => /^agent\/tests\/(?:.*\/)?(?:test_[^/]*|[^/]*_test)\.py$/.test(path)

const webRel = (p) => p.slice('web/'.length)
const agentRel = (p) => p.slice('agent/'.length)

/** the importable name a test would use for an agent/src file: its module, or its top package */
export function agentModule(path) {
  const rel = path.slice('agent/src/'.length)
  const parts = rel.split('/')
  return parts.length === 1 ? parts[0].replace(/\.py$/, '') : parts[0]
}

const moduleName = (path) => {
  const name = posix.basename(path).replace(/\.[^.]+$/, '')
  return name === 'index' ? posix.basename(posix.dirname(path)) : name
}

// a package.json or lockfile without its own version, so a release bump reads as no dependency change
const withoutVersion = (text) => {
  const j = JSON.parse(text)
  delete j.version
  if (j.packages?.['']) delete j.packages[''].version
  return JSON.stringify(j)
}

/**
 * The tree's facts the plan needs, read lazily through `git`, a function that
 * runs git in the repo and returns stdout ('' when nothing matched). `base` is
 * the commit the change is measured from.
 */
export function treeFacts(git, tree, base) {
  const memo = new Map()
  const once = (key, fn) => (memo.has(key) ? memo.get(key) : memo.set(key, fn()).get(key))
  const strip = (l) => l.slice(tree.length + 1)
  const ls = (dir) => git(['ls-tree', '-r', '--name-only', tree, '--', dir]).split('\n').filter(Boolean)
  return {
    /** true when `path` differs from the base only in its own version field */
    versionOnly: (path) => {
      if (!base) return false
      try {
        return withoutVersion(git(['show', `${base}:${path}`])) === withoutVersion(git(['show', `${tree}:${path}`]))
      } catch {
        return false
      }
    },
    agentTests: () => once('agentTests', () => ls('agent/tests').filter(isAgentTest)),
    fsTests: () => once('fsTests', () => {
      const out = git(['grep', '-l', '-E', FS_READ, tree, '--', 'web'])
      const tests = new Set(out.split('\n').filter(Boolean).map(strip).filter(isWebTest))
      return [...tests]
    }),
    /** test files, among `paths`, that contain each needle: Map needle -> Set(file) */
    mentions: (needles, paths, { word = false } = {}) => {
      const found = new Map(needles.map((n) => [n, new Set()]))
      const list = [...needles]
      for (let i = 0; i < list.length; i += 100) {
        const chunk = list.slice(i, i + 100)
        const out = git(['grep', '-o', '-F', ...(word ? ['-w'] : []), ...chunk.flatMap((n) => ['-e', n]), tree, '--', ...paths])
        for (const l of out.split('\n').filter(Boolean)) {
          const rest = strip(l)
          const k = rest.lastIndexOf(':')
          found.get(rest.slice(k + 1))?.add(rest.slice(0, k))
        }
      }
      return found
    },
  }
}

const union = (map, keys) => [...new Set(keys.flatMap((k) => [...(map.get(k) ?? [])]))]

/**
 * The checks `files` ({ status, path }) need. `kinds` holds 'commit' and/or
 * 'push'; a push runs the whole agent suite. Each entry says why it is there.
 */
export function planChecks(files, kinds, facts) {
  const plan = { tsc: false, jest: null, compile: [], pytest: null, why: [] }
  const live = files.filter((f) => f.status !== 'D')
  const web = files.filter((f) => f.path.startsWith('web/'))
  const agent = files.filter((f) => f.path.startsWith('agent/'))
  const elsewhere = files.filter((f) => !f.path.startsWith('web/'))

  if (web.some((f) => (CODE.test(f.path) && !TSC_SKIP.test(f.path)) || WEB_FULL.some((re) => re.test(f.path)))) plan.tsc = true

  // a release's version bump in package.json and the lockfile changes no dependency
  const bumpOnly = (f) => f.status === 'M' && /^web\/package(?:-lock)?\.json$/.test(f.path) && facts.versionOnly(f.path)
  const webFull = web.find((f) => WEB_FULL.some((re) => re.test(f.path)) && !bumpOnly(f))
  if (webFull || web.length > RELATED_CAP) {
    plan.jest = { full: true }
    plan.why.push(webFull ? `${webFull.path} changes how every test runs` : `${web.length} web files changed`)
  } else {
    const inputs = live.filter((f) => f.path.startsWith('web/') && CODE.test(f.path)).map((f) => webRel(f.path))
    const tests = new Set()
    if (web.length) for (const t of facts.fsTests()) tests.add(webRel(t))
    const deleted = web.filter((f) => f.status === 'D' && CODE.test(f.path)).map((f) => moduleName(f.path))
    if (deleted.length) for (const t of union(facts.mentions(deleted, ['web'], { word: true }), deleted)) if (isWebTest(t)) tests.add(webRel(t))
    const names = [...new Set(elsewhere.map((f) => posix.basename(f.path)))]
    if (names.length) for (const t of union(facts.mentions(names, ['web']), names)) if (isWebTest(t)) tests.add(webRel(t))
    if (inputs.length || tests.size) plan.jest = { inputs, tests: [...tests].filter((t) => !inputs.includes(t)) }
  }

  plan.compile = live.filter((f) => f.path.startsWith('agent/') && f.path.endsWith('.py')).map((f) => agentRel(f.path))

  const agentFull = agent.find((f) => AGENT_FULL.test(f.path))
  const pushing = kinds.includes('push')
  if (agentFull || (pushing && agent.some((f) => f.path.endsWith('.py') || f.path.startsWith('agent/tests/')))) {
    plan.pytest = { full: true }
    plan.why.push(agentFull ? `${agentFull.path} changes how every agent test runs` : 'a push runs the whole agent suite')
  } else {
    const tests = new Set(live.filter((f) => isAgentTest(f.path)).map((f) => f.path))
    // a conftest that names it puts it under every test in its folder
    const hit = (p) => {
      if (isAgentTest(p)) tests.add(p)
      else if (posix.basename(p) === 'conftest.py') {
        const dir = `${posix.dirname(p)}/`
        for (const t of facts.agentTests()) if (t.startsWith(dir)) tests.add(t)
      }
    }
    // the tests that name a changed module; what reaches it only through
    // another module is the push's whole-suite run
    const changed = [...new Set(files.filter((f) => f.path.startsWith('agent/src/') && f.path.endsWith('.py')).map((f) => agentModule(f.path)))]
    if (changed.length) union(facts.mentions(changed, ['agent/tests'], { word: true }), changed).forEach(hit)
    const names = [...new Set(files.filter((f) => !(f.path.startsWith('agent/') && f.path.endsWith('.py'))).map((f) => posix.basename(f.path)))]
    if (names.length) union(facts.mentions(names, ['agent/tests']), names).forEach(hit)
    const all = tests.size ? facts.agentTests().length : 0
    if (tests.size && tests.size >= 0.6 * all) {
      plan.pytest = { full: true }
      plan.why.push(`${tests.size} of ${all} agent test files are related`)
    } else if (tests.size) {
      plan.pytest = { tests: [...tests].map(agentRel) }
    }
  }
  return plan
}

/** what a cached pass for this tree already covers is not run again */
export function subtractPassed(plan, rec) {
  if (!rec) return plan
  const left = { ...plan }
  if (rec.tsc) left.tsc = false
  if (plan.jest && rec.jestFull) left.jest = null
  else if (plan.jest && !plan.jest.full) {
    const done = new Set(rec.jest ?? [])
    const inputs = plan.jest.inputs.filter((f) => !done.has(f))
    const tests = plan.jest.tests.filter((f) => !done.has(f))
    left.jest = inputs.length || tests.length ? { inputs, tests } : null
  }
  left.compile = plan.compile.filter((f) => !(rec.compiled ?? []).includes(f))
  if (plan.pytest && rec.pytestFull) left.pytest = null
  else if (plan.pytest && !plan.pytest.full) {
    const tests = plan.pytest.tests.filter((t) => !(rec.pytest ?? []).includes(t))
    left.pytest = tests.length ? { tests } : null
  }
  return left
}

/**
 * What a pushed range already passed. Each commit's gate ran the tests related
 * to its own files on its own tree, and a later commit can only reach those
 * tests through files whose related tests ran on a later tree, so when every
 * commit in the range passed, their runs add up. tsc and the whole agent
 * suite count only for the tree being pushed.
 */
export function rangeRecord(passes, tree, rangeTrees) {
  if (!rangeTrees.length || !rangeTrees.every((t) => passes[t])) return passes[tree]
  const all = rangeTrees.map((t) => passes[t])
  const union = (key) => [...new Set(all.flatMap((r) => r[key] ?? []))]
  return { ...passes[tree], jestFull: all.some((r) => r.jestFull), jest: union('jest'), compiled: union('compiled'), pytest: union('pytest') }
}

/** the record a pass of `plan` adds to the cache */
export function recordPass(rec = {}, plan) {
  const out = { ...rec, at: Date.now() }
  if (plan.tsc) out.tsc = true
  if (plan.jest?.full) out.jestFull = true
  else if (plan.jest) out.jest = [...new Set([...(rec.jest ?? []), ...plan.jest.inputs, ...plan.jest.tests])]
  if (plan.compile.length) out.compiled = [...new Set([...(rec.compiled ?? []), ...plan.compile])]
  if (plan.pytest?.full) out.pytestFull = true
  else if (plan.pytest) out.pytest = [...new Set([...(rec.pytest ?? []), ...plan.pytest.tests])]
  return out
}

export const isEmpty = (plan) => !plan.tsc && !plan.jest && !plan.compile.length && !plan.pytest

/** the checks as runner steps: [name, ...args], in the order they run */
export function steps(plan) {
  const out = []
  if (plan.tsc) out.push(['tsc'])
  if (plan.jest) {
    out.push(plan.jest.full
      ? ['jest', '--ci', '--forceExit']
      : ['jest', '--ci', '--forceExit', '--passWithNoTests', '--findRelatedTests', ...plan.jest.inputs, ...plan.jest.tests])
  }
  if (plan.compile.length) out.push(['py_compile', ...plan.compile])
  if (plan.pytest) out.push(['pytest', '-q', '-p', 'no:cacheprovider', ...(plan.pytest.full ? [] : plan.pytest.tests)])
  return out
}

/** a short line for the check `name` of `plan`, for the messages */
export function describe(name, plan) {
  if (name === 'jest') return plan.jest.full ? 'jest, whole suite' : `jest on tests related to ${plan.jest.inputs.length + plan.jest.tests.length} file(s)`
  if (name === 'pytest') return plan.pytest.full ? 'pytest, whole agent suite' : `pytest on ${plan.pytest.tests.length} test file(s)`
  if (name === 'py_compile') return `py_compile of ${plan.compile.length} file(s)`
  return 'tsc --noEmit'
}

// ---- reading the output

// colour codes stripped, in case a runner forces them on
const linesOf = (text) => text.replace(/\r|\x1b\[[0-9;]*m/g, '').split('\n')

/** tsc errors, keyed without line numbers so a shifted error still matches the base */
export function tscErrors(text) {
  return linesOf(text).flatMap((l) => {
    const m = l.match(/^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/)
    if (m) return [{ key: `${m[1].replace(/\\/g, '/')}|${m[4]}|${m[5]}`, line: l.trim() }]
    return /^error TS\d+:/.test(l.trim()) ? [{ key: l.trim(), line: l.trim() }] : []
  })
}

/**
 * jest failures as `file › test`, each with the first lines of its error. A
 * FAIL file whose tests cannot be read (a mangled bullet) still counts, whole.
 */
export function jestFailures(text) {
  const out = new Map()
  const files = new Set()
  let file = null
  const all = linesOf(text)
  for (let i = 0; i < all.length; i++) {
    const l = all[i]
    const res = l.match(/^\s*(PASS|FAIL)\s+(\S+)/)
    if (res) {
      file = res[1] === 'FAIL' ? res[2].replace(/\\/g, '/') : null
      if (file) files.add(file)
      continue
    }
    // a b4a run sends the bullet as `*` (its ssh stream is not utf-8); a Console block is not a failure
    const m = file && l.match(/^ {2}[●*] (.+)$/)
    if (!m || m[1].trim() === 'Console') continue
    const key = `${file} › ${m[1].trim()}`
    if (out.has(key)) continue
    const next = all.slice(i + 1).findIndex((d) => /^\s*(?:[●*] |PASS\s|FAIL\s|Tests:|Test Suites:)/.test(d))
    const detail = all.slice(i + 1, next < 0 ? i + 12 : i + 1 + Math.min(next, 11)).map((d) => d.trim()).filter(Boolean).slice(0, 4)
    out.set(key, { key, line: key, detail })
  }
  const named = new Set([...out.values()].map((f) => f.key.split(' › ')[0]))
  for (const f of files) if (!named.has(f)) out.set(f, { key: f, line: `${f} failed`, detail: [] })
  return [...out.values()]
}

/** pytest's FAILED / ERROR summary lines, keyed by node id; a captured `ERROR    root:...` log line is not one */
export function pytestFailures(text) {
  const out = new Map()
  for (const l of linesOf(text)) {
    const m = l.match(/^(FAILED|ERROR) ([^\s:]+\.py(?:::\S+)?)(.*)$/)
    if (m && !out.has(m[2])) out.set(m[2], { key: m[2], line: l.trim() })
  }
  return [...out.values()]
}

/**
 * A test module whose imports blow up skips itself with allow_module_level, so
 * pytest still exits 0 and a broken source file would pass. agent/pytest.ini's
 * -ra prints those SKIPPED lines; the import-shaped reasons block.
 */
export function importSkips(text) {
  return linesOf(text).map((l) => l.trim()).filter((l) => /^SKIPPED \[\d+\]/.test(l) && /not importable|import failed/i.test(l))
}

const PARSE = { tsc: tscErrors, jest: jestFailures, pytest: pytestFailures }

/**
 * The verdict on one step from its run (and, when it failed, the same step at
 * the base): a failure the base has too is not this change's, and is listed
 * apart. Returns { ok, failures, preexisting, detail }.
 */
export function judge(name, run, baseRun) {
  if (run.timedOut) return { ok: false, failures: [], preexisting: [], detail: [`timed out after ${Math.round(run.secs)} s`] }
  const skips = name === 'pytest' ? importSkips(run.text) : []
  const failed = name === 'pytest' ? run.rc !== 0 && run.rc !== 5 : run.rc !== 0
  if (!failed && !skips.length) return { ok: true, failures: [], preexisting: [], detail: [] }
  const found = PARSE[name] ? PARSE[name](run.text) : []
  if (failed && !found.length) {
    const tail = linesOf(run.text).map((l) => l.trim()).filter(Boolean).slice(-8)
    return { ok: false, failures: [], preexisting: [], detail: [`exit ${run.rc}`, ...tail] }
  }
  const before = baseRun ? new Set((PARSE[name] ?? (() => []))(baseRun.text).map((f) => f.key)) : new Set()
  const failures = found.filter((f) => !before.has(f.key))
  const preexisting = found.filter((f) => before.has(f.key))
  const detail = skips.length ? [`${skips.length} test module(s) skipped on a failed import`, ...skips.slice(0, 5)] : []
  return { ok: !failures.length && !skips.length, failures, preexisting, detail }
}

/** the step blocks a b4a checks run prints: label -> { rc, secs, text } */
export function parseSteps(output) {
  const out = new Map()
  const all = linesOf(output)
  let open = null
  let buf = []
  for (const l of all) {
    const begin = l.match(/^b4a: step (\S+) begin$/)
    if (begin) { open = begin[1]; buf = []; continue }
    const end = l.match(/^b4a: step (\S+) exit (-?\d+) in ([\d.]+)s$/)
    if (end && end[1] === open) {
      out.set(open, { rc: Number(end[2]), secs: Number(end[3]), text: buf.join('\n') })
      open = null
      continue
    }
    if (open) buf.push(l)
  }
  return { steps: out, unfinished: open }
}
