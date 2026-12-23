# pi-factory

A local AI factory for [Pi](https://github.com/earendil-works/pi). Queue well-specified coding jobs; child Pi agents carry each one through a pipeline you define in YAML (build, check, review, fix, wait for you) in its own git worktree; you come back to a stack of local branches ready for review.

By default the factory produces local branches and briefs. A trusted pipeline can also push a job branch and open a PR; the factory never merges it.

## The repo's `.factory/`

A repo describes its factory in `.factory/`. Without one, the bundled default in [`defaults/factory/`](defaults/factory) is used; `/factory init` copies it into the repo to customize.

```
.factory/
├── factory.yaml          # pipelines, steps, transitions, setup, spec rules, limits
├── prompts/              # step prompt templates (optional; prompts can be inline)
│   ├── build.md
│   ├── fix.md
│   └── review.md
└── workers/              # one directory per worker type
    ├── builder/
    │   ├── worker.yaml   # model, thinking, tools, budget, what to inherit
    │   ├── AGENTS.md     # appended to the worker's system prompt
    │   └── skills/       # skills only this worker loads
    └── reviewer/
        ├── worker.yaml
        └── AGENTS.md
```

### `factory.yaml`

```yaml
version: 1
defaultPipeline: default
setup:                       # run once in each fresh worktree, before the spec's own setup
  - pnpm install --frozen-lockfile
spec:
  require: [goal, acceptance, verify]   # what a job must specify to be queued
  titlePattern: "^(feat|fix|docs)(\\(.+\\))?: .+"   # titles become commit/PR titles
limits:
  maxConcurrent: 2
  maxSteps: 12               # step runs per job, across all steps
  maxCostUsdPerJob: 3        # can only lower the caps in your Pi settings

pipelines:
  default:
    steps:                   # run in the order written
      build:
        type: agent
        worker: builder
        prompt: prompts/build.md
        requireChanges: true
        maxRuns: 1
        on: { fail: fix, error: fix }
      scope:
        type: scope
        on: { fail: fix }
      verify:
        type: command
        run: ["{{spec.verify}}", "pnpm lint"]
        on: { fail: fix }
      review:
        type: agent
        worker: reviewer
        prompt: prompts/review.md
        outcome: verdict
        commit: false
        on: { pass: done, fail: fix, error: done }
      fix:
        type: agent
        worker: builder
        prompt: prompts/fix.md
        maxRuns: 3
        on: { pass: scope, fail: failed, error: failed }
```

**Transitions.** Every step ends `pass`, `fail`, or `error`. `on` maps each outcome to the next step or a terminal: `done` (job is ready for you) or `failed`. Unset outcomes default to `pass` → the next step in order (`done` after the last) and `fail`/`error` → `failed`. Loops (like fix → scope → verify → review → fix) are bounded by each step's `maxRuns` (default 3), `limits.maxSteps`, and the cost caps. When a step fails, its findings are handed to whatever runs next as `{{findings}}`.

**Step types.**

| type | does | pass / fail / error |
|---|---|---|
| `agent` | runs a child Pi with a `worker` and a `prompt` | `outcome: completion` (default): pass when it finishes. `outcome: verdict`: its JSON verdict decides. error: crashed, timed out, over budget, or no usable verdict |
| `command` | runs shell commands in the worktree; the item `"{{spec.verify}}"` or `"{{spec.setup}}"` expands to the job's own commands | pass when all exit 0 |
| `scope` | checks changed files against the spec's `paths` | fail on files outside them |
| `gate` | parks the job until you run `/factory approve` or `/factory reject` | approve → pass, reject → fail |
| `pr` | pushes the job branch and opens a PR with `gh` (`remote`, `base`, `draft`, `title`, `body`, `labels`; title/body are templates) | pass with the PR URL; reuses an open PR for the branch on later runs |

Agent step options: `commit` (default true: commit the worktree afterwards), `requireChanges` (fail if the branch has no changes yet), `model` and `thinking` (override the worker's).

**Prompt templates.** `prompt:` is inline text or a `.md` path under `.factory/`. Variables: `{{spec.title}}`, `{{spec.goal}}`, `{{spec.acceptance}}`, `{{spec.verify}}`, `{{spec.setup}}`, `{{spec.paths}}`, `{{findings}}`, `{{lastOutput}}`, `{{diff}}`, `{{diffstat}}`, `{{changedFiles}}`, `{{run}}`, `{{step}}`, `{{pipeline}}`, `{{job.id}}`, `{{branch}}`, `{{worktree}}`, `{{base}}`, `{{prUrl}}`. Lists render as `- item` lines. `{{#name}}…{{/name}}` renders only when `name` is non-empty, `{{^name}}…{{/name}}` only when it is empty. Unknown variables fail validation. The factory appends its unattended rules to every agent prompt, and the verdict JSON format to `verdict` steps.

### Workers

A worker is a reusable agent type. `worker.yaml` (all keys optional):

```yaml
description: Implements job specs.
model: provider/model     # omit for Pi's default
thinking: medium
tools: [read, bash, edit, write, grep, find, ls]   # omit for Pi's defaults
maxCostUsd: 3             # cap per run
timeoutMinutes: 30
inherit:                  # what to take from your global Pi setup
  contextFiles: true      # AGENTS.md/CLAUDE.md from the repo and agent dir (default true)
  extensions: true        # your installed extensions (default true; keep true for extension-provided models such as claude-code)
  skills: false           # your global skills (default false)
  mcp: false              # your MCP servers (default false)
extensions: [./extensions/demo.ts]   # extra extensions, relative to the worker directory
requireModel: provider/*  # fail the step if the child ran on any other model (e.g. a missing provider fell back)
```

`AGENTS.md` next to it is appended to the worker's system prompt, and `skills/` is loaded as the worker's own skills. By default workers drop your global skills and MCP servers: they are tuned for interactive work and cost tokens on every job.

### Trust

`.factory/` runs commands and steers agents, so it is code. The first drain, and the first after any change to any file in it, asks you to approve the exact content (`/factory trust` does it up front). The built-in default needs no approval. Repo `limits` can lower your cost caps but never raise them.

## Safety rails

- Children run with a `pushInsteadOf` rewrite in their environment, so any `git push` fails (fetches still work), and with `PI_FACTORY_CHILD=1`, which keeps this extension off inside them. Only a `pr` step, run by the factory itself with your `git`/`gh` credentials, publishes anything, and only when the trusted definition contains one.
- Per-job and per-day cost caps from your settings; drains stop starting jobs once the day's spend hits the cap.
- The main checkout is never touched; all work happens in `<repo>/.worktrees/factory-<slug>` on `factory/<slug>`.
- Jobs are claimed with pid lock files, so several Pi sessions can share a queue; jobs orphaned by a dead process resume at their step on the next drain.

## Install

```sh
git clone <this repo> ~/code/pi-factory
cd ~/code/pi-factory && pnpm install
pi install ~/code/pi-factory
```

## Usage

| Command | What it does |
|---|---|
| `/factory add [title]` | Draft and review a job spec before queueing |
| `/factory from-tdo [ref]` | Draft and review a spec from a [tdo](https://github.com/sfrieds3/tdo) item |
| `/factory list` / `show <id>` | Jobs for this repo / details, step runs, findings, brief |
| `/factory monitor` | Open the live queue and job details in Pi |
| `/factory edit <id>` | Fix a `needs-spec`, `failed`, or `queued` job |
| `/factory drain [n]` / `stop` | Run queued jobs in the background / stop; in-flight jobs requeue at their step |
| `/factory approve <id>` / `reject <id> [why]` | Resolve a job waiting at a gate |
| `/factory retry <id> [--from-start]` | Requeue a failed job at the step it failed (or from the start), same worktree |
| `/factory cancel <id>` | Cancel a job |
| `/factory clean <id\|ready\|failed>` | Remove worktrees; ready jobs keep their branch |
| `/factory init` / `check` / `trust` | Create, validate and summarize, approve the repo's `.factory/` |

Agents can queue jobs with the `factory_enqueue` tool when you ask them to. In a repo with its own `.factory/`, the extension also adds a short system-prompt section naming its pipelines, so the agent offers to queue well-scoped work there instead of implementing it inline (it never starts a drain on its own).

`add` and `from-tdo` open an editor, then show the full proposed spec, including commands, assumptions, and anything still unresolved. For incomplete specs, the current Pi model can suggest changes using the repo's spec rules and a bounded selection of tracked files from the resolved base. Before anything is sent, Pi asks whether to use the model or continue manually, and lists what goes to the active provider: the draft's title, goal, acceptance criteria, and verify commands (for tdo imports, the goal includes the item's text), plus only the tracked files and check commands that the requested repair needs. Setup commands, paths, base, pipeline, and budget are never sent. The model has no tools and cannot run any of the commands. Questions the model leaves open stay blocking across edits until a fresh review confirms they are answered or you mark them resolved. In the TUI the review scrolls (PgUp/PgDn or the mouse wheel) while the actions stay visible. You can approve a complete spec, edit and review again, save a non-buildable `needs-spec` draft, or discard it. Declining a completion saves the original as `needs-spec`; cancelling writes nothing. Use `/factory edit` to recover saved drafts.

**Spec approval queues a job; it does not authorize execution.** Only a subsequent explicit `/factory drain` authorizes creating worktrees and running setup, build, or verification. Jobs queued or requeued after a drain was authorized wait for another drain, even if the current drain is still running.

### Live monitor

Open `/factory monitor` in interactive Pi. Use **↑/↓** to select a job in the current repo's status groups, **←/→** to select a step run, **PgUp/PgDn** to browse recorded step outcomes, and **l** to toggle the live tail of that run's event log. The tail shows only recent complete events; details show the latest tool reported by the current child step when available.

From details, **a** approves a waiting gate, **r** rejects it, and **t** retries an eligible job at its current step. **c** asks for confirmation before cancelling (**y** to confirm, **n** to decline). A cancelled job's active step may finish and record its cost, but the pipeline won't advance. **b** opens the brief, **w** opens the worktree, and **p** opens the PR using the system opener (`open` on macOS or `xdg-open` on Linux). Unavailable targets and disabled actions are marked in the view.

Spend is recorded spend, not a live estimate. The job cap is the lower of its spec cap (if set) and the effective job cap. Daily spend uses the drain's accounting across all repos: the accumulated cost of jobs updated since local midnight. Caps come from the active drain for this repo when one exists, otherwise from the effective settings. **Esc** or **q** closes the view and stops polling without starting, restarting, or stopping a drain. Opening the monitor does not require trust.

### Job spec format

```
title: Add a greeting helper
pipeline: default
verify: pnpm test
setup: pnpm build
paths: src/greet
maxCostUsd: 2
---
Add greet(name) in src/greet/index.ts returning "hello, <name>".

## Acceptance
- greet("demo") returns "hello, demo"
- there is a unit test for it
```

Header keys: `title`, `pipeline`, `base`, `maxCostUsd`, and repeatable `verify`, `setup`, `paths`. Everything after `---` is the goal, except the `## Acceptance` bullets.

## User settings

Your caps live in `"factory"` in `~/.pi/agent/settings.json`: `maxConcurrent`, `maxCostUsdPerJob` (default 5), `maxCostUsdPerDay` (default 25), `maxSteps`, `commandTimeoutMinutes`, `branchPrefix`. State lives in `~/.pi/state/factory` (`PI_FACTORY_DIR` overrides it): `jobs/*.json`, `trust.json`, and `runs/<id>/` with each step's rendered prompt, child session, event log, command logs, and the brief.

## Development

This repo's `draft-pr` pipeline uses a read-only planner, passes its plan to the builder, checks the job's path scope and verification commands, and runs `pnpm check` before opening a draft PR. Job titles must use Conventional Commits format to match CI. Run `/factory check` to inspect the pipeline and `/factory trust` to approve it before draining jobs.

```sh
just check    # typecheck + tests
```

Tests drive real pipelines against a fake `pi` (`tests/fixtures/fake-pi.mjs`) in throwaway git repos, so they make no model calls.
