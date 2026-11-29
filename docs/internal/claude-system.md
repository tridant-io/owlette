# the .claude/ agent harness

How Claude Code is set up for this repo: what loads when, and how it is checked. Rewritten 2026-10-08; the 2025 version described TypeScript hooks and a keyword-matching activation hook that no longer exist.

## what loads when

| piece | where | loads |
|---|---|---|
| project instructions | `.claude/CLAUDE.md` | every session |
| subfolder instructions | `web/CLAUDE.md` | when a file under `web/` is read |
| vocabulary | `GLOSSARY.md` | read on demand; CLAUDE.md points at it |
| decisions | `docs/adr/NNNN-*.md` | read on demand for the area being touched |
| skills | `.claude/skills/<name>/SKILL.md` | the description every session (or, with `paths:`, once a matching file is touched); the body when the model or a person invokes it |
| commands | `.claude/commands/*.md` | the description every session; the body on `/name` or when the model invokes it |
| subagents | `.claude/agents/*.md` | listed every session; each needs `name:` and `description:` frontmatter or Claude Code ignores the file |
| hooks | `.claude/settings.json` | on their events |

`agent/CLAUDE.md` is not coding guidance: it is hoot's constitution, shipped to machines by the installer. `claudeMdExcludes` in `.claude/settings.json` keeps it out of coding sessions.

Skills are folders, never flat files: Claude Code silently skips `.claude/skills/<name>.md`. Write descriptions in the words people actually use when asking (release, failover, env vars), because the description is what makes the model reach for the skill.

## the workflow

`/plan` (codebase-researcher agents) → `/execute` (one task-executor per task in a wave) or `/next` → `tridant:verify` (the checks for the areas the diff touches, then a standards reviewer and a spec reviewer in parallel, plus evidence from where the owner looks). `tridant:debug` for bugs, `/preflight` before pushing web changes, `/save` and `/resume` across sessions. Plans live in `dev/` (see `dev/README.md`).

`tridant:verify`, `tridant:debug` and the two reviewers come from the tridant plugin (`tridant-io/skills`, private to the team), one copy for every tridant repo; this repo keeps only what is its own. The checks `tridant:verify` runs are the table in the testing-guidelines skill, and the standards reviewer reads the dev-guidelines skill for the area because `.claude/CLAUDE.md` points it there.

## hooks

| hook | event | does |
|---|---|---|
| `deploy-agent.mjs` | PostToolUse Edit/Write | mirrors an edited `agent/src/*.py` into `C:\ProgramData\Owlette\agent\src` and restarts the service |
| `pre-commit-check.mjs` | PreToolUse Bash, PowerShell | the commit gate: on a `git commit`/`push` that lands in this repo, from any worktree, reads from git what the call carries and runs the checks those files need, on TEC-B4A or, when it is busy or unreachable, here; denies the call on a new failure. `.claude/CLAUDE.md` (Git Workflow) has the rules |
| `post-push.mjs` | PostToolUse Bash | when a push or `gh pr merge` lands on this repo's dev/main (not another repo or remote): web changes, tells Claude to watch the playwright e2e run; agent files, reminds it that machines only get them through an installer release |

The commit gate's parts live in `lib/`: `push-target.mjs` splits a call into its git commands and the folder each runs in, `gate-scope.mjs` builds what a commit or push carries (a commit's would-be tree comes from a temporary index, so the real index, HEAD and stash are never touched), `gate-checks.mjs` picks the checks and reads their output, `gate-run.mjs` runs them on b4a or here and keeps the pass cache (`owlette-gate-passes.json` in the repo's git dir), and `commit-gate.mjs` ties them together. Its settings entry has a 900 s timeout and `"onFailure": "block"`, so a gate that crashes or overruns blocks the call instead of letting it through.

Hooks fail silently: a hook that does not parse, or writes a field Claude Code ignores, still exits 0. So every hook writes stdout only through `lib/hook-output.mjs`, and `node scripts/check-claude-hooks.mjs` (CI: `.github/workflows/claude-hooks.yml`) proves each one parses, links and emits valid hook JSON. It also fails on frontmatter Claude Code would silently drop: a flat skill file, a missing description, a name that does not match, or an unquoted `:` in a value. Run it after any change under `.claude/`; `npm run test:scripts` runs the gate's own tests.
