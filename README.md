# pi-factory

A local AI factory for [Pi](https://github.com/earendil-works/pi). Queue well-specified coding jobs, let child Pi agents build them unattended in their own git worktrees, verify and review each one, and come back to a stack of local branches ready for a person to review.

Nothing is pushed or merged. The factory produces branches and briefs; you decide what lands.

## The conveyor belt

```
spec → triage → worktree → setup → build → commit → scope check → verify → review → ready
                                     ↑                                         │
                                     └──── findings (up to maxAttempts) ───────┘
```

1. **Triage.** A job needs a concrete goal, acceptance criteria, and verify commands. Anything vaguer is saved as `needs-spec` and never built: vague specs produce confident wrong work.
2. **Worktree.** Each job gets `<repo>/.worktrees/factory-<slug>` on branch `factory/<slug>`, from the base commit pinned when the job was queued.
3. **Build.** A headless child `pi --mode json` works in the worktree. Its spend is summed from the event stream and it is stopped at the job budget or time limit.
4. **Gate.** The factory commits the result, fails changes outside the spec's `paths`, and runs the `verify` commands.
5. **Review.** A second, read-only child (`read,grep,find,ls`) judges the diff against each acceptance criterion and must end with a JSON verdict. A pass that contradicts its own details is not a pass.
6. **Retry or finish.** Failures become findings for the next attempt in the same worktree. A passing job gets a brief at `~/.pi/state/factory/runs/<id>/brief.md`.

### Safety rails

- Children run with `PI_FACTORY_CHILD=1` (this extension stays off inside them) and a `pushInsteadOf` rewrite in the environment, so any `git push` fails. Fetches still work.
- Per-job and per-day cost caps; drains stop starting jobs once the day's spend reaches the cap.
- The main checkout is never touched; all work happens in worktrees.
- Jobs are claimed with pid lock files, so several Pi sessions can share a queue; jobs orphaned by a dead process are requeued on the next drain.
- If the reviewer cannot produce a verdict, the job is marked ready with a "needs a manual look" finding rather than looping.

## Install

```sh
git clone <this repo> ~/code/pi-factory
cd ~/code/pi-factory && pnpm install   # dev only; Pi supplies the peers at runtime
pi install ~/code/pi-factory
```

## Usage

| Command | What it does |
|---|---|
| `/factory add [title]` | Write a spec in the editor and queue it |
| `/factory from-tdo [ref]` | Draft a spec from a [tdo](https://github.com/sfrieds3/tdo) item, then edit and queue it |
| `/factory list` | Jobs for this repo |
| `/factory show <id>` | Details, findings, failure, brief path |
| `/factory edit <id>` | Fix a `needs-spec`, `failed`, or `queued` job |
| `/factory drain [n]` | Build queued jobs in the background, optionally only `n` |
| `/factory stop` | Stop the drain; in-flight jobs return to the queue |
| `/factory retry <id>` | More attempts for a failed job, building on its worktree |
| `/factory cancel <id>` | Cancel a job |
| `/factory clean <id\|ready\|failed>` | Remove worktrees; ready jobs keep their branch |

Ids accept any unique fragment. Agents can queue jobs with the `factory_enqueue` tool when you ask them to ("queue this for the factory").

### Spec format

```
title: Add a greeting helper
verify: pnpm test
verify: pnpm lint
setup: pnpm install --frozen-lockfile
paths: src/greet
maxCostUsd: 2
---
Add greet(name) in src/greet/index.ts returning "hello, <name>", and export it from src/index.ts.

## Acceptance
- greet("demo") returns "hello, demo"
- there is a unit test for it
```

Header keys: `title`, `verify`*, `setup`*, `paths`*, `base`, `model`, `maxCostUsd`, `timeoutMinutes` (*repeatable). Everything after `---` is the goal, except the `## Acceptance` bullets.

### Reviewing results

```sh
git log -p main..factory/add-a-greeting-helper-1a2b
git merge --ff-only factory/add-a-greeting-helper-1a2b   # or cherry-pick, or push and open a PR yourself
```

## Configuration

`"factory"` in `~/.pi/agent/settings.json`, overridden per project in `<repo>/.pi/settings.json`:

```json
{
  "factory": {
    "maxConcurrent": 2,
    "maxAttempts": 2,
    "maxCostUsdPerJob": 5,
    "maxCostUsdPerDay": 25,
    "timeoutMinutes": 30,
    "commandTimeoutMinutes": 10,
    "buildModel": "provider/model",
    "reviewModel": "provider/model",
    "buildThinking": "medium",
    "reviewThinking": "high",
    "branchPrefix": "factory/"
  }
}
```

Models default to Pi's default model. Using a different model for review than for build makes the review more independent. State lives in `~/.pi/state/factory` (`PI_FACTORY_DIR` overrides it): `jobs/*.json`, `runs/<id>/` with child sessions, event logs, verify logs, and the brief.

## Development

```sh
just check    # typecheck + tests
```

Tests drive the full pipeline against a fake `pi` (`tests/fixtures/fake-pi.mjs`) in throwaway git repos, so they make no model calls.
