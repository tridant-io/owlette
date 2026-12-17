#!/usr/bin/env node
/**
 * Security port: Dependabot's security fixes, carried from `main` onto `dev`.
 *
 * GitHub raises every security pull request against the default branch (`main`)
 * and `target-branch` does not apply to them, while all work here lands on `dev`
 * first. Until this script a person carried each fix across by hand, so a fix
 * waited for someone to notice it. This does the carrying, one fix at a time:
 *
 *   1. pick     cherry-pick an open Dependabot pull request against `main` onto
 *               its own branch cut from `dev`, when it is Dependabot's own single
 *               signed commit, a minor or patch update, touches only manifests
 *               and lockfiles, and a suite below installs every file it touches
 *   2. test     start those suites on the branch and wait for them
 *   3. land     merge the branch into `dev` when they pass, then take the next
 *               fix from the top, on the `dev` that now has this one: every fix
 *               is tested on the tree it merges into
 *   4. deploy   start the dev deploy a bot merge does not start by itself, and
 *               wait for the dev deploys to report
 *   5. tell     open an issue assigned to the owner: `dev` is ready to promote,
 *               or a dev deploy failed after the merge
 *
 * It never touches `main`. Promotion stays a person's act, after they have
 * looked at dev.
 *
 * Why it starts the suites itself: a push or pull request made with the
 * workflow's own token starts no other workflow (GitHub's rule against
 * recursion); only `workflow_dispatch` gets through. So each suite in SUITES
 * carries a `workflow_dispatch` trigger, and a merge into `dev` is followed by
 * the one deploy that would otherwise have run on the push.
 *
 * Skips rather than guesses: a pull request it cannot prove safe to carry (a
 * major, edited by someone else, a conflict, a file no suite covers) is left
 * for a person and named in the notice. `security preflight` still goes red
 * while a vulnerable version is pinned on `dev`, so a skip is never silent.
 * One fix whose suites fail does not hold up the others, and is not tried
 * again until `dev` or the fix changes.
 *
 * Usage:
 *   node scripts/port-security-fixes.mjs            # in a checkout of `dev`
 *   node scripts/port-security-fixes.mjs --dry-run  # pick only: say what would be carried, push nothing
 *   node scripts/port-security-fixes.mjs --test     # self-test, no network
 *
 * Env: GH_TOKEN, GITHUB_REPOSITORY, NOTIFY (login to assign the notice to),
 *      GITHUB_EVENT_NAME (a manual run retries a fix whose suites failed before).
 * Exit: 0 = nothing to do, or landed and told; 1 = a suite, a merge or a deploy failed
 *       (a fix that did land is still told about first).
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const BRANCH_PREFIX = 'deps/security-port-';
const READY_TITLE = 'security fixes on dev are ready to promote';
const FAILED_TITLE = 'security fixes landed on dev, but a dev deploy failed';
/** e2e, the longest suite, stops itself at 60. */
const SUITE_WAIT_MIN = 70;
const DEPLOY_WAIT_MIN = 20;
/** no fix is started later than this into a run; the rest wait for the next one. */
const START_BY_MIN = 80;
/** the picks are committed as the workflow's bot; dependabot stays their author. */
const COMMITTER = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'];

/** what a dependency fix may touch. anything else in the commit and it is not a dependency fix. */
const MANIFEST = /(^|\/)(package(-lock)?\.json|Cargo\.(toml|lock)|requirements[^/]*\.txt|pyproject\.toml)$/;

/**
 * which suite installs and tests which manifest. exact files, not folders: a
 * suite that never installs a file proves nothing about it. keep in step with
 * each workflow's install steps. a file with no row (the root workspace,
 * sdks/python, agent/requirements-dev.txt) has no suite that runs before a
 * merge, so its fixes wait for a person.
 */
export const SUITES = [
  { workflow: 'e2e.yml', covers: /^(web|functions)\/package(-lock)?\.json$/ },
  { workflow: 'functions.yml', covers: /^functions\/package(-lock)?\.json$/ },
  { workflow: 'desktop.yml', covers: /^desktop\/package(-lock)?\.json$/ },
  // `none`: the worker suite alone. a dispatch of this workflow otherwise deploys.
  { workflow: 'swoop-signal-deploy.yml', covers: /^infra\/swoop-signal\/package(-lock)?\.json$/, inputs: { environment: 'none' } },
  { workflow: 'agent-tests.yml', covers: /^(agent|test\/infra\/agent-runner)\/requirements\.txt$/ },
  { workflow: 'rust-build.yml', covers: /^(agent\/(host|swoop)|desktop\/(src-tauri|viewer))\/Cargo\.(toml|lock)$/ },
];

/** the suites that cover `files`, and the files nothing covers. */
export function suitesFor(files) {
  const suites = SUITES.filter((s) => files.some((f) => s.covers.test(f)));
  const uncovered = files.filter((f) => !SUITES.some((s) => s.covers.test(f)));
  return { suites, uncovered };
}

/** every `from A to B` dependabot wrote in the pull request body. */
export function updates(body) {
  const found = [];
  const re = /^(?:Bumps|Updates) (?:\[([^\]]+)\]\([^)]*\)|`([^`]+)`) from (\S+) to (\S+?)\.?$/gm;
  for (const m of (body || '').replace(/\r/g, '').matchAll(re)) found.push({ name: m[1] || m[2], from: m[3], to: m[4] });
  return found;
}

/** a major, or under 1.0 a minor, which semver also lets break. a version that cannot be read is breaking. */
export function breaking(from, to) {
  const parse = (v) => /^v?(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
  const [a, b] = [parse(from), parse(to)];
  if (!a || !b) return true;
  return a[0] !== b[0] || (a[0] === 0 && a[1] !== b[1]);
}

/**
 * why a pull request cannot be carried, or null when it can.
 * @param {{user: {login: string}, body: string, head: {repo: {full_name: string} | null}}} pr
 * @param {{author: {login: string} | null, commit: {message: string, verification: {verified: boolean}}, parents: unknown[]}[]} commits
 * @param {string[]} files
 */
export function refusal(pr, commits, files, repo) {
  if (pr.user?.login !== 'dependabot[bot]') return 'not opened by dependabot';
  if (pr.head?.repo?.full_name !== repo) return 'its branch is not in this repository';
  if (commits.length !== 1) return `${commits.length} commits: someone pushed to it`;
  const [c] = commits;
  if (c.author?.login !== 'dependabot[bot]' || !c.commit?.verification?.verified || c.parents.length !== 1) {
    return 'its commit is not a signed dependabot commit';
  }
  // the commit names every dependency it moves; the body has to give a from and a to for each.
  const named = (c.commit.message.match(/^- dependency-name: /gm) || []).length;
  const moved = updates(pr.body);
  if (!named || moved.length !== named) return 'cannot tell how large every update in it is';
  const major = moved.find((u) => breaking(u.from, u.to));
  if (major) return `${major.name} ${major.from} to ${major.to} can break: majors wait for a person`;
  if (!files.length) return 'it changes nothing';
  const other = files.filter((f) => !MANIFEST.test(f));
  if (other.length) return `it changes more than manifests: ${other.join(', ')}`;
  const { uncovered } = suitesFor(files);
  if (uncovered.length) return `no suite covers ${uncovered.join(', ')}`;
  return null;
}

/** what a merge into `dev` does not put in front of a user by itself. */
export function byHand(files) {
  const notes = [];
  if (files.some((f) => f.startsWith('functions/'))) {
    notes.push('`functions/` changed: Cloud Functions deploy by hand (README, deploy), on dev and again on production.');
  }
  if (files.some((f) => /^(desktop|agent)\//.test(f))) {
    notes.push('`desktop/` or `agent/` changed: that reaches machines with the next installer build, not with a deploy.');
  }
  return notes;
}

/** one marker per attempt: the same fix on the same `dev` is not tried twice by the schedule. */
export const attemptMarker = (devSha, sourceSha) => `<!-- port: ${devSha} ${sourceSha} -->`;
export const landedMarker = (sha) => `<!-- security-port: ${sha} -->`;
export const landedSha = (body) => /<!-- security-port: ([0-9a-f]{40}) -->/.exec(body || '')?.[1] || null;

class PortError extends Error {}

function run(cmd, args, { allowFail = false } = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (err) {
    if (allowFail) return null;
    const detail = (err.stderr || err.stdout || err.message || '').toString().trim().split('\n').slice(-2).join(' ');
    throw new PortError(`${cmd} ${args.slice(0, 3).join(' ')} failed: ${detail.slice(0, 400)}`);
  }
}

const git = (...args) => run('git', args);
const api = (path, ...args) => JSON.parse(run('gh', ['api', path, ...args]) || 'null');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => process.stdout.write(`${line}\n`);

/** the open dependabot pull requests against `main`: those that may be carried, and why not the rest. */
function candidates(repo) {
  const open = api(`repos/${repo}/pulls?base=main&state=open&per_page=100`).filter((p) => p.user?.login === 'dependabot[bot]');
  const portable = [];
  const skipped = [];
  for (const pr of open.sort((a, b) => a.number - b.number)) {
    const commits = api(`repos/${repo}/pulls/${pr.number}/commits`);
    const files = api(`repos/${repo}/pulls/${pr.number}/files?per_page=100`).map((f) => f.filename);
    const why = refusal(pr, commits, files, repo);
    if (why) skipped.push({ number: pr.number, title: pr.title, why });
    else portable.push({ number: pr.number, title: pr.title, source: commits[0].sha, files, branch: `${BRANCH_PREFIX}${pr.number}` });
  }
  return { portable, skipped, openNumbers: open.map((p) => p.number) };
}

/** cherry-pick one fix onto `devSha`. gives the new commit, or the files it conflicts in, or neither when `dev` already has it. */
function carry(p, devSha) {
  git('fetch', '--quiet', '--depth=2', 'origin', p.source);
  git('checkout', '--quiet', '--detach', devSha);
  if (run('git', [...COMMITTER, 'cherry-pick', '-x', p.source], { allowFail: true }) !== null) return { sha: git('rev-parse', 'HEAD').trim() };
  // a pick that stops is either a conflict or an empty pick.
  const conflict = git('diff', '--name-only', '--diff-filter=U').trim();
  run('git', ['cherry-pick', '--abort'], { allowFail: true });
  return conflict ? { conflict: conflict.split('\n').join(', ') } : {};
}

/** start one fix's suites on its branch and wait until every one has finished. */
async function test(repo, branch, sha, suites) {
  for (const s of suites) {
    const inputs = Object.entries(s.inputs || {}).flatMap(([k, v]) => ['-f', `${k}=${v}`]);
    run('gh', ['workflow', 'run', s.workflow, '--repo', repo, '--ref', branch, ...inputs]);
    log(`started ${s.workflow} on ${branch}`);
  }
  // the branch's commit is new, so a dispatch run on it can only be one started here.
  const find = (s) => api(`repos/${repo}/actions/workflows/${s.workflow}/runs?event=workflow_dispatch&head_sha=${sha}&per_page=1`).workflow_runs[0];
  const deadline = Date.now() + SUITE_WAIT_MIN * 60_000;
  for (;;) {
    await sleep(60_000);
    const runs = suites.map((s) => ({ workflow: s.workflow, run: find(s) }));
    if (runs.every((r) => r.run?.status === 'completed')) {
      return runs.map((r) => ({ workflow: r.workflow, ok: r.run.conclusion === 'success', url: r.run.html_url }));
    }
    if (Date.now() > deadline) throw new PortError(`the suites on ${branch} did not finish in ${SUITE_WAIT_MIN} minutes`);
  }
}

/** what the dev deploys said about the merge: a line each, and whether any failed. a deploy that says nothing is reported as such. */
async function deploys(repo, sha, files) {
  const lines = [];
  let failed = false;
  const fail = (line) => {
    failed = true;
    lines.push(`FAILED: ${line}`);
  };
  if (files.some((f) => f.startsWith('infra/swoop-signal/'))) {
    const since = new Date().toISOString();
    run('gh', ['workflow', 'run', 'swoop-signal-deploy.yml', '--repo', repo, '--ref', 'dev', '-f', 'environment=dev']);
    const deadline = Date.now() + DEPLOY_WAIT_MIN * 60_000;
    let done = null;
    while (!done && Date.now() < deadline) {
      await sleep(30_000);
      const r = api(`repos/${repo}/actions/workflows/swoop-signal-deploy.yml/runs?event=workflow_dispatch&branch=dev&created=${encodeURIComponent(`>=${since}`)}&per_page=1`).workflow_runs[0];
      if (r?.status === 'completed') done = r;
    }
    if (!done) fail(`swoop signalling worker: the dev deploy did not finish in ${DEPLOY_WAIT_MIN} minutes`);
    else if (done.conclusion !== 'success') fail(`swoop signalling worker: the dev deploy failed (${done.html_url})`);
    else lines.push(`swoop signalling worker: deployed to dev (${done.html_url})`);
  }
  if (files.some((f) => f.startsWith('web/'))) {
    // railway reports a deploy of `dev` as a commit status whose name ends in the service's.
    const deadline = Date.now() + DEPLOY_WAIT_MIN * 60_000;
    let status = null;
    while (!status && Date.now() < deadline) {
      await sleep(30_000);
      status = api(`repos/${repo}/commits/${sha}/status`).statuses.find((s) => /owlette-dev$/.test(s.context) && s.state !== 'pending');
    }
    if (!status) lines.push(`dashboard (\`web/\`): railway reported no deploy of ${sha.slice(0, 8)} within ${DEPLOY_WAIT_MIN} minutes; check dev before promoting`);
    else if (status.state !== 'success') fail(`dashboard (\`web/\`): ${status.description} (${status.target_url})`);
    else lines.push(`dashboard (\`web/\`): ${status.description}`);
  }
  return { lines, failed };
}

/** close each notice whose fix has reached `main`, and each port whose dependabot pull request is gone. */
function closeDone(repo, ports, openNumbers) {
  const notices = api(`repos/${repo}/issues?state=open&per_page=100`).filter((i) => i.user?.login === 'github-actions[bot]' && !i.pull_request && landedSha(i.body));
  for (const n of notices) {
    const sha = landedSha(n.body);
    // `behind` or `identical`: main already contains the commit
    const { status } = api(`repos/${repo}/compare/main...${sha}`);
    if (status !== 'behind' && status !== 'identical') continue;
    run('gh', ['issue', 'close', String(n.number), '--repo', repo, '--comment', 'promoted: `main` has this fix.']);
    log(`closed notice #${n.number}`);
  }
  for (const p of ports) {
    if (openNumbers.includes(Number(p.head.ref.slice(BRANCH_PREFIX.length)))) continue;
    run('gh', ['pr', 'close', String(p.number), '--repo', repo, '--comment', 'closed: the dependabot pull request this carried is no longer open.']);
    log(`closed port #${p.number}`);
  }
}

export function noticeBody({ sha, landed, deployLines, deployFailed, skipped, files }) {
  const list = (items) => items.map((i) => `- ${i}`).join('\n');
  const parts = [
    deployFailed
      ? 'security fixes are merged into `dev`, but a dev deploy failed. **not ready to promote** until that is sorted out.'
      : 'security fixes are on `dev` and ready to promote to production.',
    `**landed** (dev is at ${sha.slice(0, 8)}):\n${list(landed.map((p) => `#${p.number} ${p.title} (port #${p.port})`))}`,
    `**tested** on its port branch, on the dev it merged into:\n${list(landed.flatMap((p) => p.runs.map((r) => `#${p.number} ${r.workflow}: passed (${r.url})`)))}`,
  ];
  if (deployLines.length) parts.push(`**on dev now:**\n${list(deployLines)}`);
  const hand = byHand(files);
  if (hand.length) parts.push(`**not deployed by this:**\n${list(hand)}`);
  if (skipped.length) parts.push(`**left for a person** (still open against \`main\`):\n${list(skipped.map((s) => `#${s.number} ${s.title}: ${s.why}`))}`);
  parts.push('check [dev.owlette.app](https://dev.owlette.app), then promote `dev` to `main` as usual. this issue closes itself once `main` has the fix.');
  parts.push(landedMarker(sha));
  return parts.join('\n\n');
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo || !process.env.GH_TOKEN) throw new PortError('GITHUB_REPOSITORY and GH_TOKEN are required');
  const dryRun = process.argv.includes('--dry-run');
  const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const startedAt = Date.now();

  const { portable, skipped, openNumbers } = candidates(repo);
  const ports = dryRun ? [] : api(`repos/${repo}/pulls?base=dev&state=open&per_page=100`).filter((p) => p.head.ref.startsWith(BRANCH_PREFIX) && p.head.repo?.full_name === repo);
  if (!dryRun) closeDone(repo, ports, openNumbers);

  const landed = [];
  const problems = [];
  let sha = null;
  for (const p of portable) {
    if (Date.now() - startedAt > START_BY_MIN * 60_000) {
      log(`#${p.number} waits for the next run: this one is ${START_BY_MIN} minutes in`);
      continue;
    }
    // from the top each time: the fix before this one may have just moved dev.
    git('fetch', '--quiet', '--depth=1', 'origin', 'dev');
    const devSha = git('rev-parse', 'FETCH_HEAD').trim();
    const picked = carry(p, devSha);
    if (picked.conflict) {
      skipped.push({ number: p.number, title: p.title, why: `it conflicts with dev in ${picked.conflict}` });
      continue;
    }
    if (!picked.sha) {
      log(`#${p.number} is already on dev`);
      continue;
    }
    const suites = suitesFor(p.files).suites;
    if (dryRun) {
      log(`would carry #${p.number} and run ${suites.map((s) => s.workflow).join(', ')}`);
      continue;
    }
    const marker = attemptMarker(devSha, p.source);
    const open = ports.find((o) => o.head.ref === p.branch);
    if (open?.body?.includes(marker) && !manual) {
      log(`#${p.number}: port #${open.number} already tried this on this dev and failed; it waits for a change on dev or a manual run`);
      continue;
    }

    git('push', '--quiet', '--force', 'origin', `${picked.sha}:refs/heads/${p.branch}`);
    const title = `fix: security fix from dependabot #${p.number}`;
    const body = `carries dependabot's #${p.number} (${p.title}) from \`main\` onto \`dev\` (scripts/port-security-fixes.mjs). its suites are started on this branch and it merges itself when they pass.\n\n${marker}`;
    const port = (open
      ? api(`repos/${repo}/pulls/${open.number}`, '-X', 'PATCH', '-f', `title=${title}`, '-f', `body=${body}`)
      : api(`repos/${repo}/pulls`, '-X', 'POST', '-f', `title=${title}`, '-f', `body=${body}`, '-f', `head=${p.branch}`, '-f', 'base=dev')).number;

    try {
      const runs = await test(repo, p.branch, picked.sha, suites);
      const failed = runs.filter((r) => !r.ok);
      if (failed.length) {
        const lines = failed.map((r) => `- ${r.workflow}: ${r.url}`).join('\n');
        run('gh', ['pr', 'comment', String(port), '--repo', repo, '--body', `not merged: a suite failed on ${picked.sha.slice(0, 8)}.\n${lines}`]);
        problems.push(`#${p.number}: ${failed.map((r) => r.workflow).join(', ')} failed`);
        continue;
      }
      // the sha makes github refuse the merge if the branch moved after the suites ran
      sha = api(`repos/${repo}/pulls/${port}/merge`, '-X', 'PUT', '-f', 'merge_method=merge', '-f', `sha=${picked.sha}`).sha;
      landed.push({ ...p, port, runs });
      log(`merged port #${port} into dev as ${sha}`);
    } catch (err) {
      // one fix that cannot be tested or merged must not stop the ones after it, or the notice for the ones before.
      problems.push(`#${p.number}: ${err.message}`);
    }
  }
  for (const s of skipped) log(`left #${s.number}: ${s.why}`);
  if (dryRun) return 0;

  if (landed.length) {
    const files = [...new Set(landed.flatMap((p) => p.files))];
    const { lines, failed } = await deploys(repo, sha, files);
    const notice = noticeBody({ sha, landed, deployLines: lines, deployFailed: failed, skipped, files });
    const assignee = process.env.NOTIFY ? ['--assignee', process.env.NOTIFY] : [];
    log(run('gh', ['issue', 'create', '--repo', repo, '--title', failed ? FAILED_TITLE : READY_TITLE, '--body', notice, ...assignee]).trim());
    if (failed) problems.push('a dev deploy failed after the merge');
  } else if (!problems.length) {
    log('nothing to carry to dev');
  }
  if (problems.length) throw new PortError(problems.join('; '));
  return 0;
}

function selfTest() {
  const failures = [];
  let assertions = 0;
  const check = (name, actual, expected) => {
    assertions += 1;
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) failures.push(`${name}: expected ${e}, got ${a}`);
  };
  const repo = 'tridant-io/owlette';
  const one = 'Bumps [vite](https://github.com/vitejs/vite/tree/HEAD/packages/vite) from 8.3.5 to 8.4.4.\n<details>';
  const two = 'Bumps [katex](https://x) to 0.18.10 and updates ancestor dependency [mermaid](https://y). These dependencies need to be updated together.\r\n\r\nUpdates `katex` from 0.16.47 to 0.18.10\r\nUpdates `mermaid` from 11.17.2 to 12.3.0\r\n';
  const message = (n) => `bump\n\n---\nupdated-dependencies:\n${'- dependency-name: x\n  dependency-type: indirect\n'.repeat(n)}...\n`;
  const pr = { user: { login: 'dependabot[bot]' }, body: one, head: { repo: { full_name: repo } } };
  const commit = { author: { login: 'dependabot[bot]' }, commit: { message: message(1), verification: { verified: true } }, parents: [{}] };
  const web = ['web/package-lock.json'];
  const names = (files) => suitesFor(files).suites.map((s) => s.workflow);

  // which suite proves which lockfile, both directions.
  check('web runs e2e', names(web), ['e2e.yml']);
  check('functions runs e2e and its own suite', names(['functions/package-lock.json']), ['e2e.yml', 'functions.yml']);
  check('desktop webview runs desktop', names(['desktop/package.json', 'desktop/package-lock.json']), ['desktop.yml']);
  check('desktop rust runs rust-build, not desktop', names(['desktop/src-tauri/Cargo.lock']), ['rust-build.yml']);
  check('the viewer crate runs rust-build', names(['desktop/viewer/Cargo.lock']), ['rust-build.yml']);
  check('the worker runs its suite', names(['infra/swoop-signal/package-lock.json']), ['swoop-signal-deploy.yml']);
  check('the python agent runs agent-tests', names(['agent/requirements.txt']), ['agent-tests.yml']);
  check('the agent runner runs agent-tests', names(['test/infra/agent-runner/requirements.txt']), ['agent-tests.yml']);
  check('the dev requirements, which no suite installs, have no suite', suitesFor(['agent/requirements-dev.txt']).uncovered, ['agent/requirements-dev.txt']);
  check('a manifest nested under a covered folder has no suite', suitesFor(['web/tools/package.json']).uncovered, ['web/tools/package.json']);
  check('a spike crate has no suite', suitesFor(['agent/swoop/spikes/x/Cargo.lock']).uncovered, ['agent/swoop/spikes/x/Cargo.lock']);
  check('the rust host runs rust-build, not agent-tests', names(['agent/host/Cargo.lock']), ['rust-build.yml']);
  check('the root workspace has no suite', suitesFor(['package-lock.json']).uncovered, ['package-lock.json']);
  check('sdks/python has no suite', suitesFor(['sdks/python/pyproject.toml']).uncovered, ['sdks/python/pyproject.toml']);
  check('the worker suite is asked not to deploy', SUITES.find((s) => s.workflow === 'swoop-signal-deploy.yml').inputs, { environment: 'none' });

  // how large an update is, read from dependabot's own words.
  check('a single bump is read', updates(one), [{ name: 'vite', from: '8.3.5', to: '8.4.4' }]);
  check('a paired bump is read from its Updates lines', updates(two).map((u) => `${u.name} ${u.from} ${u.to}`), ['katex 0.16.47 0.18.10', 'mermaid 11.17.2 12.3.0']);
  check('no body reads as no updates', updates(null), []);
  check('a patch does not break', breaking('8.3.5', '8.3.7'), false);
  check('a minor does not break', breaking('8.3.5', '8.4.4'), false);
  check('a major breaks', breaking('11.17.2', '12.3.0'), true);
  check('under 1.0 a minor breaks', breaking('0.16.47', '0.18.10'), true);
  check('under 1.0 a patch does not', breaking('0.35.3', '0.35.5'), false);
  check('an unreadable version breaks', breaking('latest', '8.4.4'), true);

  // what may be carried. every refusal is a negative control: none may read as "carry it".
  check('a plain dependabot fix is carried', refusal(pr, [commit], web, repo), null);
  check('a person\'s pull request is refused', refusal({ ...pr, user: { login: 'someone' } }, [commit], web, repo), 'not opened by dependabot');
  check('a fork is refused', refusal({ ...pr, head: { repo: { full_name: 'fork/owlette' } } }, [commit], web, repo), 'its branch is not in this repository');
  check('a deleted head repo is refused', refusal({ ...pr, head: { repo: null } }, [commit], web, repo), 'its branch is not in this repository');
  check('a second commit is refused', refusal(pr, [commit, commit], web, repo), '2 commits: someone pushed to it');
  check('an unsigned commit is refused', refusal(pr, [{ ...commit, commit: { ...commit.commit, verification: { verified: false } } }], web, repo), 'its commit is not a signed dependabot commit');
  check('a commit by someone else is refused', refusal(pr, [{ ...commit, author: { login: 'someone' } }], web, repo), 'its commit is not a signed dependabot commit');
  check('a commit with no github author is refused', refusal(pr, [{ ...commit, author: null }], web, repo), 'its commit is not a signed dependabot commit');
  check('a merge commit is refused', refusal(pr, [{ ...commit, parents: [{}, {}] }], web, repo), 'its commit is not a signed dependabot commit');
  check('a major is refused', refusal({ ...pr, body: two }, [{ ...commit, commit: { ...commit.commit, message: message(2) } }], web, repo), 'katex 0.16.47 to 0.18.10 can break: majors wait for a person');
  check('a dependency with no from and to is refused', refusal(pr, [{ ...commit, commit: { ...commit.commit, message: message(2) } }], web, repo), 'cannot tell how large every update in it is');
  check('a body with no versions is refused', refusal({ ...pr, body: 'Removes `x`' }, [commit], web, repo), 'cannot tell how large every update in it is');
  check('a commit that names no dependency is refused', refusal(pr, [{ ...commit, commit: { ...commit.commit, message: 'bump' } }], web, repo), 'cannot tell how large every update in it is');
  check('an empty change is refused', refusal(pr, [commit], [], repo), 'it changes nothing');
  check('a workflow edit is refused', refusal(pr, [commit], [...web, '.github/workflows/e2e.yml'], repo), 'it changes more than manifests: .github/workflows/e2e.yml');
  check('source is refused', refusal(pr, [commit], ['web/lib/x.ts'], repo), 'it changes more than manifests: web/lib/x.ts');
  check('a file named like a lockfile inside a name is refused', refusal(pr, [commit], ['web/notpackage.json'], repo), 'it changes more than manifests: web/notpackage.json');
  check('an uncovered lockfile is refused', refusal(pr, [commit], ['package-lock.json'], repo), 'no suite covers package-lock.json');
  check('one uncovered file refuses the whole pull request', refusal(pr, [commit], [...web, 'package-lock.json'], repo), 'no suite covers package-lock.json');

  // markers survive a round trip, and an attempt is told apart by dev and by the fix.
  const sha = 'a'.repeat(40);
  check('the landed sha is read back', landedSha(`text\n\n${landedMarker(sha)}`), sha);
  check('a body without a marker has no sha', landedSha('text'), null);
  check('no body has no sha', landedSha(null), null);
  check('a new dev is a new attempt', attemptMarker('d1', 's1') === attemptMarker('d2', 's1'), false);
  check('a rebased fix is a new attempt', attemptMarker('d1', 's1') === attemptMarker('d1', 's2'), false);

  // the notice says what a merge did not deploy, and only then.
  check('functions is called out as by hand', byHand(['functions/package-lock.json']).length, 1);
  check('web alone needs nothing by hand', byHand(web), []);
  const landed = [{ number: 7, title: 'bump vite', port: 9, runs: [{ workflow: 'e2e.yml', url: 'u' }] }];
  const left = [{ number: 8, title: 'bump x', why: 'no suite covers package-lock.json' }];
  const notice = noticeBody({ sha, landed, deployLines: [], deployFailed: false, skipped: left, files: web });
  check('the notice names what landed', notice.includes('#7 bump vite (port #9)'), true);
  check('the notice names what passed', notice.includes('#7 e2e.yml: passed (u)'), true);
  check('the notice names what was left', notice.includes('#8 bump x: no suite covers package-lock.json'), true);
  check('the notice carries its marker', landedSha(notice), sha);
  check('a notice with nothing by hand has no such section', notice.includes('not deployed by this'), false);
  check('a good notice says ready', notice.startsWith('security fixes are on `dev` and ready to promote'), true);
  const bad = noticeBody({ sha, landed, deployLines: ['FAILED: x'], deployFailed: true, skipped: [], files: web });
  check('a failed deploy never reads as ready', bad.includes('ready to promote to production'), false);
  check('a failed deploy says not ready', bad.includes('**not ready to promote**'), true);
  check('a failed deploy still carries its marker, so it closes on promotion', landedSha(bad), sha);

  if (failures.length) {
    log(`port-security-fixes self-test: ${failures.length} of ${assertions} failed`);
    for (const f of failures) log(`  ${f}`);
    return 1;
  }
  log(`port-security-fixes self-test: ${assertions} assertions passed`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const done = process.argv.includes('--test') ? Promise.resolve(selfTest()) : main();
  done.then(
    (code) => process.exit(code),
    (err) => {
      log(err instanceof PortError ? `security port: ${err.message}` : String(err?.stack || err));
      process.exit(1);
    },
  );
}
