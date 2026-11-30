// the commit gate (.claude/hooks/pre-commit-check.mjs and its lib). run with
// `npm run test:scripts`; ci: .github/workflows/claude-hooks.yml. no b4a and no
// test runner is ever started: the runner and the local run are fakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gitCalls, segments, words } from '../../.claude/hooks/lib/push-target.mjs';
import { gateTargets, gitRead, parseCommitArgs, parsePushArgs } from '../../.claude/hooks/lib/gate-scope.mjs';
import { judge, parseSteps, planChecks, rangeRecord, recordPass, steps, subtractPassed, treeFacts } from '../../.claude/hooks/lib/gate-checks.mjs';
import { runOnB4a } from '../../.claude/hooks/lib/gate-run.mjs';
import { gate } from '../../.claude/hooks/lib/commit-gate.mjs';

const PROJECT = 'tridant-io/owlette';

// ---- where each git call runs

test('every git call is found with the folder it runs in', () => {
  const cwd = resolve('/work/owlette');
  const exists = () => true;
  const calls = (c, shell) => gitCalls(c, cwd, { shell, exists }).map((g) => [g.sub, g.dir]);
  assert.deepEqual(calls('git -C ../wt commit -F msg.txt'), [['commit', resolve(cwd, '../wt')]]);
  assert.deepEqual(calls('cd ../wt && git add -A && git commit -m x'), [['add', resolve(cwd, '../wt')], ['commit', resolve(cwd, '../wt')]]);
  assert.deepEqual(calls('cd ../wt; git push origin a:a'), [['push', resolve(cwd, '../wt')]]);
  // five pushes in one call, each its own worktree
  const five = [1, 2, 3, 4, 5].map((n) => `git -C ../wt${n} push origin b${n}:b${n}`).join('\n');
  assert.deepEqual(calls(five).map(([, d]) => d), [1, 2, 3, 4, 5].map((n) => resolve(cwd, `../wt${n}`)));
  // a separator inside a quoted message does not split the command
  assert.deepEqual(calls('git commit -m "fix: a; b && c" && git push').map(([s]) => s), ['commit', 'push']);
  assert.deepEqual(calls('bash -c "cd ../wt && git commit -m x"'), [['commit', resolve(cwd, '../wt')]]);
  assert.deepEqual(calls('Set-Location C:\\work\\wt; git commit -m x', 'powershell').map(([s]) => s), ['commit']);
});

test('words follow each shell\'s quoting', () => {
  assert.deepEqual(words('git commit -m "a b" -- \'c d\''), ['git', 'commit', '-m', 'a b', '--', 'c d']);
  assert.deepEqual(words('cd C:\\x\\y', 'powershell'), ['cd', 'C:\\x\\y']);
  assert.deepEqual(words('echo "a\\"b"'), ['echo', 'a"b']);
  assert.equal(segments('git push 2>&1 | tail').length, 2);
});

test('commit and push options are read the way git reads them', () => {
  assert.deepEqual(parseCommitArgs(['-am', 'msg']), { ...parseCommitArgs([]), all: true });
  assert.deepEqual(parseCommitArgs(['-m', 'x', '--', 'web/a.ts']).paths, ['web/a.ts']);
  assert.equal(parseCommitArgs(['--amend', '--no-edit']).amend, true);
  assert.equal(parseCommitArgs(['-p']).unreplayable, '--patch');
  assert.deepEqual(parsePushArgs(['-u', 'origin', 'HEAD:feat/x']), { ...parsePushArgs([]), remote: 'origin', refspecs: ['HEAD:feat/x'] });
  assert.equal(parsePushArgs(['origin', '--delete', 'x']).delete, true);
});

// ---- what a commit or push carries, from a real repo

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

// one folder per run holds every test repo; left in tmp, never deleted
const RUN = mkdtempSync(join(tmpdir(), 'commit-gate-'));
let repos = 0;

/** a repo whose origin is the project, with dev pushed */
function repo() {
  const dir = join(RUN, String(++repos));
  mkdirSync(dir);
  sh(dir, 'init', '-q', '-b', 'dev');
  sh(dir, 'config', 'user.email', 't@example.com');
  sh(dir, 'config', 'user.name', 't');
  sh(dir, 'config', 'core.autocrlf', 'false');
  sh(dir, 'remote', 'add', 'origin', 'https://github.com/tridant-io/owlette.git');
  const put = (p, s) => { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), s); };
  put('web/lib/a.ts', 'export const a = 1\n');
  put('web/__tests__/a.test.ts', "import { a } from '@/lib/a'\n");
  put('agent/src/foo.py', 'X = 1\n');
  put('docs/x.md', 'x\n');
  put('.gitignore', 'node_modules/\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  sh(dir, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
  return { dir, put };
}

const targetsOf = (dir, command) => gateTargets({ command, cwd: dir, project: PROJECT });
const paths = (t) => t.files.map((f) => f.path).sort();

test('a commit carries what is staged plus what its own git add stages, and the real index is untouched', () => {
  const { dir, put } = repo();
  put('web/lib/a.ts', 'export const a = 2\n');
  put('web/lib/new.ts', 'export const n = 1\n');
  put('docs/x.md', 'y\n');
  sh(dir, 'add', 'docs/x.md');
  const before = sh(dir, 'diff', '--cached', '--name-only');
  assert.deepEqual(paths(targetsOf(dir, 'git commit -m x').targets[0]), ['docs/x.md']);
  assert.deepEqual(paths(targetsOf(dir, 'git add -A && git commit -m x').targets[0]), ['docs/x.md', 'web/lib/a.ts', 'web/lib/new.ts']);
  // -a takes tracked changes, not new files
  assert.deepEqual(paths(targetsOf(dir, 'git commit -am x').targets[0]), ['docs/x.md', 'web/lib/a.ts']);
  // a path commits only that path
  assert.deepEqual(paths(targetsOf(dir, 'git commit -m x -- web/lib/a.ts').targets[0]), ['web/lib/a.ts']);
  assert.equal(sh(dir, 'diff', '--cached', '--name-only'), before);
  assert.equal(sh(dir, 'stash', 'list'), '');
});

test('the would-be commit is a real commit object on HEAD, so it can be shipped', () => {
  const { dir, put } = repo();
  put('web/lib/a.ts', 'export const a = 3\n');
  const [t] = targetsOf(dir, `git -C "${dir}" add web && git -C "${dir}" commit -m x`).targets;
  assert.equal(sh(dir, 'rev-parse', `${t.tip}^`), sh(dir, 'rev-parse', 'HEAD'));
  assert.equal(sh(dir, 'rev-parse', `${t.tip}^{tree}`), t.tree);
  assert.equal(t.base, sh(dir, 'rev-parse', 'HEAD'));
  // no branch or ref names it
  assert.ok(!sh(dir, 'for-each-ref', '--format=%(objectname)').includes(t.tip));
});

test('a push carries its commits against the remote branch, or a new branch against origin/dev', () => {
  const { dir, put } = repo();
  sh(dir, 'switch', '-q', '-c', 'feat/x');
  put('web/lib/a.ts', 'export const a = 4\n');
  sh(dir, 'commit', '-qam', 'one');
  put('agent/src/foo.py', 'X = 2\n');
  sh(dir, 'commit', '-qam', 'two');
  const [fresh] = targetsOf(dir, 'git push -u origin feat/x:feat/x').targets;
  assert.deepEqual(paths(fresh), ['agent/src/foo.py', 'web/lib/a.ts']);
  assert.equal(fresh.base, sh(dir, 'rev-parse', 'origin/dev'));
  sh(dir, 'update-ref', 'refs/remotes/origin/feat/x', 'HEAD~1');
  assert.deepEqual(paths(targetsOf(dir, 'git push').targets[0]), ['agent/src/foo.py']);
  sh(dir, 'update-ref', 'refs/remotes/origin/feat/x', 'HEAD');
  assert.equal(targetsOf(dir, 'git push origin feat/x').targets.length, 0);
  // deletes and dry runs carry nothing
  assert.equal(targetsOf(dir, 'git push origin --delete feat/x').targets.length, 0);
  assert.equal(targetsOf(dir, 'git push origin :feat/x').targets.length, 0);
  assert.equal(targetsOf(dir, 'git push --dry-run origin feat/x:other').targets.length, 0);
});

test('a commit and its push in one call are one check of the would-be tree', () => {
  const { dir, put } = repo();
  sh(dir, 'switch', '-q', '-c', 'feat/y');
  put('web/lib/a.ts', 'export const a = 5\n');
  const { targets } = targetsOf(dir, 'git commit -am x && git push -u origin feat/y:feat/y');
  assert.equal(targets.length, 1);
  assert.deepEqual(targets[0].kinds.sort(), ['commit', 'push']);
  assert.deepEqual(paths(targets[0]), ['web/lib/a.ts']);
});

test('a call the gate cannot predict is refused with a way forward, and other repos are not gated', () => {
  const { dir } = repo();
  const { refusals } = targetsOf(dir, 'git mv docs/x.md docs/y.md && git commit -m x');
  assert.match(refusals[0], /git mv docs\/x\.md docs\/y\.md.*own call/);
  assert.match(targetsOf(dir, 'git push --all').refusals[0], /by name/);
  const other = join(RUN, 'other');
  mkdirSync(other);
  sh(other, 'init', '-q');
  sh(other, 'remote', 'add', 'origin', 'https://github.com/tridant-io/skills.git');
  assert.deepEqual(targetsOf(dir, `git -C "${other}" commit -m x`), { targets: [], refusals: [] });
  assert.deepEqual(targetsOf(dir, `cd "${other}" && git commit -m x`), { targets: [], refusals: [] });
});

test('a folder or refspec a shell variable names is refused, never guessed', () => {
  const { dir, put } = repo();
  put('web/lib/a.ts', 'export const a = 10\n');
  sh(dir, 'add', 'web/lib/a.ts');
  const refused = (command) => targetsOf(dir, command).refusals[0] ?? '';
  assert.match(refused('git -C "$W" commit -m x'), /shell variable.*literally/);
  assert.match(refused('cd "$W" && git commit -m x'), /shell variable.*literally/);
  assert.match(refused('for w in a b; do git -C "../$w" push origin x:x; done'), /shell variable.*literally/);
  assert.match(refused('git push origin "$B"'), /names \$B through a shell variable/);
  assert.match(refused('git commit -m x -- $(git diff --name-only) 2>&1 | tail'), /names \$\(git diff --name-only\) through a shell variable or \$\(\.\.\.\)/);
  assert.match(refused('git -C "$W" add -A && git commit -m x'), /git add -A.*own call/);
  // a message from a variable is fine: it does not change the tree
  assert.equal(targetsOf(dir, 'git commit -m "$MSG"').targets.length, 1);
});

test('a variable the call itself sets to a literal is read as that value', () => {
  const { dir, put } = repo();
  put('web/lib/a.ts', 'export const a = 14\n');
  sh(dir, 'add', 'web/lib/a.ts');
  const from = (command, shell) => paths(gateTargets({ command, cwd: RUN, shell, project: PROJECT }).targets[0]);
  assert.deepEqual(from(`W="${dir}"; git -C "$W" commit -m x`), ['web/lib/a.ts']);
  assert.deepEqual(from(`W="${dir}" && cd "\${W}" && git commit -m x`), ['web/lib/a.ts']);
  assert.deepEqual(from(`$wt = '${dir}'; git -C $wt commit -m x`, 'powershell'), ['web/lib/a.ts']);
});

test('a comment hides nothing after it, even with an apostrophe in it', () => {
  const cwd = resolve('/work/owlette');
  const subs = (c) => gitCalls(c, cwd, { exists: () => true }).map((g) => g.sub);
  assert.deepEqual(subs("# don't forget the push\ngit push origin x:x"), ['push']);
  assert.deepEqual(subs('git commit -m x # it\'s done\ngit push'), ['commit', 'push']);
  assert.deepEqual(subs('if git push origin x:x; then echo ok; fi'), ['push']);
});

test('a line continuation joins its lines, and powershell blocks are split', () => {
  const cwd = resolve('/work/owlette');
  const calls = (c, shell) => gitCalls(c, cwd, { shell, exists: () => true }).map((g) => [g.sub, g.args]);
  assert.deepEqual(calls('git add -A && \\\ngit commit -m x'), [['add', ['-A']], ['commit', ['-m', 'x']]]);
  assert.deepEqual(calls('git add -A \\\n  && git commit -am x \\\n  -m second'), [['add', ['-A']], ['commit', ['-am', 'x', '-m', 'second']]]);
  assert.deepEqual(calls('git commit -m x `\n  -a', 'powershell'), [['commit', ['-m', 'x', '-a']]]);
  const ps = (c) => calls(c, 'powershell').map(([s]) => s);
  assert.deepEqual(ps('git commit -m x; if ($LASTEXITCODE -eq 0) { git push origin dev }'), ['commit', 'push']);
  assert.deepEqual(ps('foreach ($w in $ws) { git -C $w push }'), ['push']);
  // a hashtable or ${var} is not a block
  assert.deepEqual(ps('$h = @{ a = 1 }; git commit -m x'), ['commit']);
});

test('a branch made earlier in the call is the one its commit and push go under', () => {
  const { dir, put } = repo();
  put('web/lib/a.ts', 'export const a = 11\n');
  sh(dir, 'add', 'web/lib/a.ts');
  const [t] = targetsOf(dir, 'git switch -c release/9.9.9 && git commit -m x').targets;
  assert.equal(t.branch, 'release/9.9.9');
  const pushed = targetsOf(dir, 'git switch -c feat/n && git commit -m x && git push -u origin feat/n');
  assert.deepEqual(pushed.refusals, []);
  assert.deepEqual(pushed.targets[0].kinds.sort(), ['commit', 'push']);
  assert.equal(pushed.targets[0].branch, 'feat/n');
});

test('a commit reads its paths from --pathspec-from-file', () => {
  const { dir, put } = repo();
  put('web/lib/a.ts', 'export const a = 13\n');
  put('docs/x.md', 'z\n');
  put('paths.txt', 'web/lib/a.ts\n');
  assert.deepEqual(paths(targetsOf(dir, 'git commit -q --only --pathspec-from-file=paths.txt -F msg.txt').targets[0]), ['web/lib/a.ts']);
  assert.match(targetsOf(dir, 'git commit --pathspec-from-file=later.txt -m x').refusals[0], /does not exist yet/);
});

test('a release\'s version bump is not a dependency change; a dependency change is', () => {
  const { dir, put } = repo();
  const pkg = (version, dep) => JSON.stringify({ name: 'web', version, dependencies: { a: dep } });
  put('web/package.json', pkg('1.0.0', '1'));
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'pkg');
  const plan = () => {
    const [t] = targetsOf(dir, 'git commit -am x').targets;
    return planChecks(t.files, t.kinds, treeFacts((a) => gitRead(dir, a), t.tree, t.base)).jest;
  };
  put('web/package.json', pkg('1.0.1', '1'));
  assert.notDeepEqual(plan(), { full: true });
  put('web/package.json', pkg('1.0.1', '2'));
  assert.deepEqual(plan(), { full: true });
});

test('a same-size edit from the second the index was written is seen, as git sees it', () => {
  // git rereads a file only when its stat is no older than the index: pin both to one past instant,
  // so the stat alone cannot show the edit (ctime is off, as utimes moves it). late in its second, so
  // a copy stamped a hair later, rounded up to the next second, misses the edit too
  const { dir, put } = repo();
  sh(dir, 'config', 'core.trustctime', 'false');
  const past = Math.floor(Date.now() / 1000) - 60 + 0.9996;
  const edit = (s) => { put('web/lib/a.ts', s); utimesSync(join(dir, 'web/lib/a.ts'), past, past); };
  edit('export const a = 4\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'a');
  utimesSync(join(dir, '.git', 'index'), past, past);
  edit('export const a = 5\n');
  assert.equal(sh(dir, 'diff-files', '--name-only'), 'web/lib/a.ts');
  assert.deepEqual(paths(targetsOf(dir, 'git commit -am x').targets[0]), ['web/lib/a.ts']);
});

test('a commit in a folder that does not exist yet is refused', () => {
  const { dir } = repo();
  assert.match(targetsOf(dir, 'git worktree add ../new-wt && git -C ../new-wt commit -m x').refusals[0], /does not exist yet/);
});

// ---- what is not a git argument

const argsOf = (command, shell) => gitCalls(command, resolve('/work/owlette'), { shell, exists: () => true }).map((g) => [g.sub, g.args]);

test('a redirection or a pipe is not a git argument, in bash', () => {
  for (const c of [
    'git commit -F msg.txt 2>&1 | tail -5',
    'git commit -F msg.txt 2>&1',
    'git commit -F msg.txt >log.txt',
    'git commit -F msg.txt > log.txt',
    'git commit -F msg.txt >> "my log.txt"',
    'git commit -F msg.txt 2>/dev/null',
    'git commit -F msg.txt &>log.txt',
    'git commit -F msg.txt >&2',
    'git commit -F msg.txt </dev/null',
    'git commit -F msg.txt <<<"input"',
    'git commit -F msg.txt 2>&1 |& tee log.txt',
  ]) assert.deepEqual(argsOf(c), [['commit', ['-F', 'msg.txt']]], c);
  assert.deepEqual(argsOf("git commit -F - <<'EOF'\nfix: a > b\nEOF"), [['commit', ['-F', '-']]]);
  assert.deepEqual(argsOf('git push origin x:x 2>&1 | grep -v remote'), [['push', ['origin', 'x:x']]]);
});

test('a redirection or a pipe is not a git argument, in powershell', () => {
  for (const c of [
    'git commit -F msg.txt 2>$null',
    'git commit -F msg.txt *> log.txt',
    'git commit -F msg.txt 2>&1 | Select-Object -Last 5',
    'git commit -F msg.txt > $env:TEMP\\log.txt',
  ]) assert.deepEqual(argsOf(c, 'powershell'), [['commit', ['-F', 'msg.txt']]], c);
});

test('a committed tree is unchanged by the redirections and pipes on its command', () => {
  const { dir, put } = repo();
  put('web/lib/a.ts', 'export const a = 15\n');
  put('msg.txt', 'fix: x\n');
  sh(dir, 'add', 'web/lib/a.ts');
  const { targets, refusals } = targetsOf(dir, 'git commit -F msg.txt 2>&1 | tail -5');
  assert.deepEqual(refusals, []);
  assert.deepEqual(paths(targets[0]), ['web/lib/a.ts']);
});

test('separators and command substitutions inside a command do not split it', () => {
  assert.deepEqual(argsOf('git commit -m "fix: a; b && c || d | e & f" && git push'), [['commit', ['-m', 'fix: a; b && c || d | e & f']], ['push', []]]);
  assert.deepEqual(argsOf("git commit -m 'add the push; then pull' && git push origin x:x"), [['commit', ['-m', 'add the push; then pull']], ['push', ['origin', 'x:x']]]);
  assert.deepEqual(argsOf('git commit -m "$(cat msg.txt; echo)" && git push'), [['commit', ['-m', '$(cat msg.txt; echo)']], ['push', []]]);
  assert.deepEqual(argsOf('git commit -m $(printf "a b") -q'), [['commit', ['-m', '$(printf "a b")', '-q']]]);
  assert.deepEqual(argsOf('git commit -m `cat msg.txt` -q'), [['commit', ['-m', '`cat msg.txt`', '-q']]]);
  assert.deepEqual(argsOf('git push origin x:x & git push origin y:y'), [['push', ['origin', 'x:x']], ['push', ['origin', 'y:y']]]);
  assert.deepEqual(argsOf('git commit -F m.txt || git commit -F m2.txt'), [['commit', ['-F', 'm.txt']], ['commit', ['-F', 'm2.txt']]]);
  // a message that names git commands is a message
  assert.deepEqual(argsOf('git commit -m "git add and git push"').map(([s]) => s), ['commit']);
  assert.deepEqual(argsOf('git commit -m "x" -- web/a.ts 2>&1'), [['commit', ['-m', 'x', '--', 'web/a.ts']]]);
  assert.deepEqual(argsOf('git commit -m "$(cat m.txt)" -q', 'powershell'), [['commit', ['-m', '$(cat m.txt)', '-q']]]);
});

// ---- which checks the files need

const facts = ({ fsTests = [], agentTests = [], mentions = {} } = {}) => ({
  fsTests: () => fsTests,
  agentTests: () => agentTests,
  versionOnly: () => false,
  mentions: (needles) => new Map(needles.map((n) => [n, new Set(mentions[n] ?? [])])),
});
const M = (path, status = 'M') => ({ status, path });

test('a web change runs tsc, jest on its related tests and on the tests that read files', () => {
  const plan = planChecks([M('web/lib/a.ts')], ['commit'], facts({ fsTests: ['web/__tests__/scan.test.ts'] }));
  assert.equal(plan.tsc, true);
  assert.deepEqual(plan.jest, { inputs: ['lib/a.ts'], tests: ['__tests__/scan.test.ts'] });
  assert.equal(plan.pytest, null);
});

test('a test-only change skips tsc, which does not check tests; config changes run the whole suite', () => {
  assert.equal(planChecks([M('web/__tests__/a.test.ts')], ['commit'], facts()).tsc, false);
  assert.deepEqual(planChecks([M('web/jest.setup.js')], ['commit'], facts()).jest, { full: true });
  assert.deepEqual(planChecks([M('web/package-lock.json')], ['commit'], facts()).jest, { full: true });
  assert.equal(planChecks([M('docs/x.md')], ['commit'], facts()).jest, null);
});

test('a file outside web/ that a web test names runs that test', () => {
  const plan = planChecks([M('agent/src/mcp_tools.py')], ['commit'], facts({ mentions: { 'mcp_tools.py': ['web/__tests__/lib/toolParamValidation.test.ts'] } }));
  assert.deepEqual(plan.jest, { inputs: [], tests: ['__tests__/lib/toolParamValidation.test.ts'] });
});

test('an agent change runs the tests that name it, or sit under a conftest that does; a push runs the whole suite', () => {
  const f = facts({
    agentTests: [
      ...Array.from({ length: 10 }, (_, i) => `agent/tests/unit/test_${i}.py`),
      'agent/tests/lifecycle/test_a.py', 'agent/tests/lifecycle/test_b.py',
    ],
    mentions: { foo: ['agent/tests/unit/test_foo.py', 'agent/tests/lifecycle/conftest.py'], 'registry.json': ['agent/tests/unit/test_3.py'] },
  });
  const commit = planChecks([M('agent/src/foo.py')], ['commit'], f);
  assert.deepEqual(commit.compile, ['src/foo.py']);
  assert.deepEqual(commit.pytest, { tests: ['tests/unit/test_foo.py', 'tests/lifecycle/test_a.py', 'tests/lifecycle/test_b.py'] });
  // a fixture or any other file is found by its name
  assert.deepEqual(planChecks([M('agent/tests/fixtures/registry.json')], ['commit'], f).pytest, { tests: ['tests/unit/test_3.py'] });
  assert.deepEqual(planChecks([M('agent/src/foo.py')], ['push'], f).pytest, { full: true });
  assert.deepEqual(planChecks([M('agent/tests/unit/conftest.py')], ['commit'], f).pytest, { full: true });
});

test('the pass cache skips what already passed for the tree, and only that', () => {
  const plan = { tsc: true, jest: { inputs: ['lib/a.ts'], tests: [] }, compile: ['src/foo.py'], pytest: { full: true }, why: [] };
  const rec = recordPass(undefined, plan);
  const again = subtractPassed(plan, rec);
  assert.deepEqual([again.tsc, again.jest, again.compile, again.pytest], [false, null, [], null]);
  // a push of the same tree that changed one more file runs jest for that file only
  const wider = subtractPassed({ ...plan, jest: { inputs: ['lib/a.ts', 'lib/b.ts'], tests: [] } }, rec);
  assert.deepEqual(wider.jest, { inputs: ['lib/b.ts'], tests: [] });
  assert.deepEqual(steps(wider), [['jest', '--ci', '--forceExit', '--passWithNoTests', '--findRelatedTests', 'lib/b.ts']]);
});

test('a push of commits that each passed adds their runs up; one unchecked commit voids that', () => {
  const passes = {
    A: { at: 1, tsc: true, jest: ['lib/a.ts'] },
    B: { at: 2, tsc: true, jest: ['lib/b.ts'], pytestFull: true },
  };
  const push = { tsc: true, jest: { inputs: ['lib/a.ts', 'lib/b.ts'], tests: [] }, compile: [], pytest: { full: true }, why: [] };
  const left = subtractPassed(push, rangeRecord(passes, 'B', ['B', 'A']));
  assert.deepEqual([left.tsc, left.jest, left.pytest], [false, null, null]);
  // a commit the gate never saw (a merge from dev, a commit from a terminal) leaves only the pushed tree's own record
  assert.deepEqual(subtractPassed(push, rangeRecord(passes, 'B', ['B', 'X', 'A'])).jest, { inputs: ['lib/a.ts'], tests: [] });
  // the whole agent suite counts only for the pushed tree
  assert.deepEqual(subtractPassed(push, rangeRecord({ ...passes, B: { ...passes.B, pytestFull: false } }, 'B', ['B', 'A'])).pytest, { full: true });
});

// ---- reading results

const JEST_RED = [
  'FAIL __tests__/hooks/useSwoopSession.test.tsx',
  '  ● useSwoopSession › a lapsed login asks to sign in',
  '    thrown: "Exceeded timeout of 5000 ms for a test.',
  'FAIL __tests__/lib/a.test.ts',
  '  ● a › adds',
  '    expect(received).toBe(expected)',
  'Tests:       2 failed, 10 passed, 12 total',
].join('\n');

test('a failure the base has too does not block; a new one does, with its error lines', () => {
  const base = { rc: 1, text: 'FAIL __tests__/hooks/useSwoopSession.test.tsx\n  ● useSwoopSession › a lapsed login asks to sign in\n' };
  const v = judge('jest', { rc: 1, text: JEST_RED, secs: 3 }, base);
  assert.equal(v.ok, false);
  assert.deepEqual(v.failures.map((f) => f.key), ['__tests__/lib/a.test.ts › a › adds']);
  assert.deepEqual(v.failures[0].detail, ['expect(received).toBe(expected)']);
  assert.equal(v.preexisting.length, 1);
  const onlyOld = judge('jest', { rc: 1, text: base.text, secs: 3 }, base);
  assert.equal(onlyOld.ok, true);
});

test('b4a\'s ascii bullets parse, a Console block is not a failure, and an unreadable FAIL still counts', () => {
  const b4a = 'FAIL __tests__\\lib\\x.test.ts\n  * x > keeps a path\n    Expected: "a"\nPASS __tests__/y.test.ts\n  * Console\n';
  assert.deepEqual(judge('jest', { rc: 1, text: b4a, secs: 1 }).failures.map((f) => f.key), ['__tests__/lib/x.test.ts › x > keeps a path']);
  const mangled = 'FAIL __tests__/lib/x.test.ts\n  ? x ? keeps a path\n';
  assert.deepEqual(judge('jest', { rc: 1, text: mangled, secs: 1 }).failures.map((f) => f.line), ['__tests__/lib/x.test.ts failed']);
});

test('tsc errors match the base without line numbers; a timeout says so', () => {
  const run = { rc: 2, text: 'lib/a.ts(3,7): error TS2322: Type \'string\' is not assignable to type \'number\'.', secs: 9 };
  assert.equal(judge('tsc', run).ok, false);
  assert.equal(judge('tsc', run, { rc: 2, text: run.text.replace('(3,7)', '(9,1)') }).ok, true);
  assert.deepEqual(judge('tsc', { rc: null, text: '', secs: 61.2, timedOut: true }).detail, ['timed out after 61 s']);
});

test('pytest failures are its summary lines, not captured log lines, and the base\'s do not block', () => {
  const text = [
    'ERROR    root:owlette_service.py:4810 Launch returned no PID for Start Char',
    'FAILED tests/lifecycle/test_process_lifecycle.py::test_start - AssertionError: no PID',
    'ERROR tests/unit/test_new.py - ImportError: boom',
  ].join('\n');
  const v = judge('pytest', { rc: 1, text, secs: 9 }, { rc: 1, text: 'FAILED tests/lifecycle/test_process_lifecycle.py::test_start - AssertionError' });
  assert.deepEqual(v.failures.map((f) => f.key), ['tests/unit/test_new.py']);
  assert.deepEqual(v.preexisting.map((f) => f.key), ['tests/lifecycle/test_process_lifecycle.py::test_start']);
});

test('pytest blocks on a module skipped for a failed import, even when it exits 0', () => {
  const v = judge('pytest', { rc: 0, text: 'SKIPPED [1] tests/unit/test_x.py:5: foo not importable: boom\n', secs: 2 });
  assert.equal(v.ok, false);
  assert.match(v.detail[0], /skipped on a failed import/);
});

// ---- b4a or here

const out = (lines) => ({ rc: 1, text: lines.join('\n'), timedOut: false, secs: 20 });
const fakeRun = (r) => async () => r;

test('a b4a run that reports every step is a result; a busy, unreachable or broken one is not', async () => {
  const s = [['tsc'], ['jest', '--ci']];
  const full = await runOnB4a('/x', 'a'.repeat(40), null, s, 1000, 60, fakeRun(out([
    'b4a: step tsc begin', 'ok', 'b4a: step tsc exit 0 in 4.2s',
    'b4a: step jest begin', JEST_RED, 'b4a: step jest exit 1 in 9.0s',
    'b4a: step base-jest begin', 'FAIL __tests__/lib/a.test.ts', '  ● a › adds', 'b4a: step base-jest exit 1 in 3.0s',
  ])));
  assert.equal(full.ran, true);
  assert.equal(full.steps.get('tsc').secs, 4.2);
  assert.ok(full.base.has('jest'));
  const busy = await runOnB4a('/x', 'a'.repeat(40), null, s, 1000, 60, fakeRun({ rc: 75, text: 'b4a: another owlette suite holds the b4a lock (x 1234 e2e since now); gave up after 60 s', secs: 61 }));
  assert.equal(busy.ran, false);
  assert.match(busy.why, /another gate run held b4a's checks lane for 60 s \(x 1234 e2e since now\)/);
  assert.match((await runOnB4a('/x', 'a', null, s, 1000, 60, fakeRun({ rc: 69, text: '', secs: 15 }))).why, /could not be reached/);
  assert.match((await runOnB4a('/x', 'a', null, s, 1000, 60, fakeRun({ rc: 70, text: 'b4a: npm ci failed (exit 1)', secs: 15 }))).why, /npm ci failed/);
  const hung = await runOnB4a('/x', 'a', null, s, 1000, 60, fakeRun({ rc: null, text: 'b4a: step tsc begin\n', secs: 600, timedOut: true }));
  assert.deepEqual(hung.hung, { name: 'tsc', secs: 600 });
});

test('the gate runs on b4a, falls back here when b4a is busy, and skips a tree that passed', async () => {
  const { dir, put } = repo();
  // what a local run needs to exist, so the fallback can run (the fake does the work)
  put('web/node_modules/jest/bin/jest.js', '');
  put('web/lib/a.ts', 'export const a = 6\n');
  sh(dir, 'add', 'web/lib/a.ts');
  const saved = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = dir;
  const green = new Map([['tsc', { rc: 0, text: '', secs: 3 }], ['jest', { rc: 0, text: '', secs: 5 }]]);
  const calls = [];
  const data = { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: dir };
  try {
    const viaB4a = await gate(data, {
      available: () => true,
      b4a: async (top, tip, base, s) => { calls.push(['b4a', s.map((x) => x[0])]); return { ran: true, steps: green, secs: 9 }; },
      local: async () => { calls.push(['local']); return { ran: true, steps: green }; },
    });
    assert.match(viaB4a.note, /ran on TEC-B4A in 9\.0 s: tsc --noEmit passed in 3\.0 s; jest on tests related to 1 file\(s\) passed/);
    assert.deepEqual(calls, [['b4a', ['tsc', 'jest']]]);

    const cached = await gate(data, { available: () => true, b4a: async () => assert.fail('b4a ran again'), local: async () => assert.fail('ran again') });
    assert.match(cached.note, /already passed/);

    put('web/lib/a.ts', 'export const a = 7\n');
    sh(dir, 'add', 'web/lib/a.ts');
    const busy = await gate(data, {
      available: () => true,
      b4a: async () => ({ ran: false, why: 'b4a was busy for 60 s (x)' }),
      local: async () => ({ ran: true, steps: new Map([['tsc', { rc: 2, text: 'lib/a.ts(1,1): error TS1005: x', secs: 2 }], ['jest', { rc: 0, text: '', secs: 1 }]]) }),
    });
    assert.match(busy.deny, /not on b4a: b4a was busy for 60 s/);
    assert.match(busy.deny, /ran on this machine \(jest at 4 workers\)/);
    assert.match(busy.deny, /not compared against the base/);
    assert.match(busy.deny, /tsc: 1 new failure\(s\)\n {2}lib\/a\.ts\(1,1\): error TS1005: x/);

    // a check that hangs on b4a is reported as a timeout, and the checks after it as not run
    put('web/lib/a.ts', 'export const a = 12\n');
    sh(dir, 'add', 'web/lib/a.ts');
    const hung = await gate(data, {
      available: () => true,
      b4a: async () => ({ ran: true, steps: new Map(), hung: { name: 'tsc', secs: 718 }, secs: 718 }),
      local: async () => assert.fail('a hang is a result, not an outage'),
    });
    assert.match(hung.deny, /tsc --noEmit FAILED in 718 s/);
    assert.match(hung.deny, /tsc: failed\n {2}timed out after 718 s/);
    assert.match(hung.deny, /jest: failed\n {2}did not run: an earlier check timed out/);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = saved;
  }
});

test('with neither b4a nor what a local run needs, the gate blocks and says what to do', async () => {
  const { dir, put } = repo();
  put('web/lib/a.ts', 'export const a = 8\n');
  sh(dir, 'add', 'web/lib/a.ts');
  const saved = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = dir;
  try {
    const r = await gate({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: dir }, {
      available: () => false, b4a: async () => assert.fail('no runner'), local: async () => assert.fail('cannot run'),
    });
    assert.match(r.deny, /owlette-b4a runner is not installed/);
    assert.match(r.deny, /has no node_modules \(run `cd web && npm ci` there\)/);
    // with no local fallback, b4a gets most of the budget to wait, not one minute
    let waited = 0;
    const busy = await gate({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: dir }, {
      available: () => true,
      b4a: async (top, tip, base, s, timeoutMs, waitS) => { waited = waitS; return { ran: false, why: `b4a was busy for ${waitS} s (x)` }; },
      local: async () => assert.fail('cannot run'),
    });
    assert.ok(waited > 400, `waited ${waited}`);
    assert.match(busy.deny, /not on b4a: b4a was busy[\s\S]*and the checks cannot run here: .*no node_modules/);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = saved;
  }
});

test('a release or private branch runs on b4a like any other', async () => {
  const { dir, put } = repo();
  sh(dir, 'switch', '-q', '-c', 'release/9.9.9');
  put('web/node_modules/jest/bin/jest.js', '');
  put('web/lib/a.ts', 'export const a = 9\n');
  sh(dir, 'add', 'web/lib/a.ts');
  const saved = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = dir;
  try {
    const green = new Map([['tsc', { rc: 0, text: '', secs: 1 }], ['jest', { rc: 0, text: '', secs: 1 }]]);
    const r = await gate({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: dir }, {
      available: () => true,
      b4a: async () => ({ ran: true, steps: green, secs: 3 }),
      local: async () => assert.fail('a release branch was kept off b4a'),
    });
    assert.match(r.note, /\(release\/9\.9\.9\)[\s\S]*ran on TEC-B4A/);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = saved;
  }
});

test('step markers from a b4a run parse into results', () => {
  const { steps: s, unfinished } = parseSteps('noise\nb4a: step tsc begin\nline\nb4a: step tsc exit 2 in 1.5s\nb4a: step jest begin\nx');
  assert.deepEqual(s.get('tsc'), { rc: 2, secs: 1.5, text: 'line' });
  assert.equal(unfinished, 'jest');
});
