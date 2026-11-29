// deploy-agent's guard (.claude/hooks/lib/agent-mirror.mjs). run with
// `npm run test:scripts`; ci: .github/workflows/claude-hooks.yml
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mirrorSkip } from '../../.claude/hooks/lib/agent-mirror.mjs';

// a worktree at 1.0.0 and an installed agent's VERSION beside it; left in tmp, never deleted
const run = mkdtempSync(join(tmpdir(), 'agent-mirror-'));
const wt = join(run, 'wt');
const sh = (...args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
mkdirSync(join(wt, 'agent', 'src'), { recursive: true });
writeFileSync(join(wt, 'agent', 'VERSION'), '1.0.0\n');
writeFileSync(join(wt, 'agent', 'src', 'foo.py'), 'X = 1\n');
sh('init', '-q', '-b', 'dev');
const installed = join(run, 'VERSION');
const file = join(wt, 'agent', 'src', 'foo.py');

test('a worktree at the installed version mirrors; another version does not', () => {
  writeFileSync(installed, '1.0.0\r\n');
  assert.equal(mirrorSkip(file, installed), null);
  writeFileSync(installed, '0.9.9\n');
  assert.match(mirrorSkip(file, installed), /is at 1\.0\.0, the installed agent at 0\.9\.9/);
});

test('a release or private branch never mirrors, whatever its version', () => {
  writeFileSync(installed, '1.0.0\n');
  for (const branch of ['release/1.0.1', 'local/sec01', 'chore/security-hardening-plan']) {
    sh('checkout', '-q', '-B', branch);
    assert.match(mirrorSkip(file, installed), new RegExp(`is on ${branch.replace('/', '\\/')}`));
  }
  sh('checkout', '-q', '-B', 'dev');
});

test('when a version cannot be read, the mirror works as it always did', () => {
  assert.equal(mirrorSkip(file, join(run, 'no-such-VERSION')), null);
  assert.equal(mirrorSkip(join(run, 'not-a-repo', 'agent', 'src', 'x.py'), installed), null);
});
