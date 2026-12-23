import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { DEFAULT_LIMITS } from "../src/limits.ts";
import { normalizeSpec } from "../src/spec.ts";
import { createJob, eventLogPath, loadJob, runsDir, saveJob, setStatus } from "../src/store.ts";

const requireFromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { createJiti } = requireFromPi("jiti");
const jiti = createJiti(import.meta.url);
const { default: extension } = await jiti.import("../extensions/factory.ts");
const { createMonitor } = await jiti.import("../extensions/monitor.ts");
const UP = "\x1b[A", DOWN = "\x1b[B", LEFT = "\x1b[D", ESC = "\x1b";
const NOW = new Date(2025, 5, 5, 12);
const BEFORE = new Date(NOW.getTime() - 125_000);
const toolEvent = (name) => JSON.stringify({ type: "tool_execution_start", toolName: name });

function harness(t) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "factory-monitor-")));
  const env = { PI_FACTORY_DIR: path.join(dir, "state"), PI_AGENT_DIR: path.join(dir, "agent"), PI_FACTORY_CHILD: undefined };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  function applyEnv(values) {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  applyEnv(env);
  const repo = path.join(dir, "demo-app");
  const cwd = path.join(repo, "box");
  fs.mkdirSync(cwd, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.email=demo@example.com", "-c", "user.name=demo", "commit", "-q", "--allow-empty", "-m", "init"]);
  let command, view, opening, renders = 0, statuses = 0;
  const notifications = [], opened = [];
  const tui = { terminal: { rows: 35 }, requestRender() { renders++; } };
  const ctx = {
    cwd, mode: "tui", hasUI: true,
    ui: {
      notify(message, level) { notifications.push({ message, level }); },
      setStatus() { statuses++; },
      confirm() { assert.fail("Monitor must not prompt for trust"); },
      custom(factory) { return new Promise((resolve) => { view = factory(tui, {}, {}, resolve); opening?.(); }); },
    },
  };
  extension({
    on() {}, registerTool() {}, registerCommand(name, definition) { assert.equal(name, "factory"); command = definition; },
    async exec(program, args) { opened.push({ program, args }); return { code: 0 }; },
  });
  t.after(() => { view?.dispose(); applyEnv(previous); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    repo, ctx, command, notifications, opened, renders: () => renders, statuses: () => statuses,
    job(title, status, overrides = {}) {
      const { maxCostUsd, repo: jobRepo = repo, ...fields } = overrides;
      const job = createJob({ repo: jobRepo, spec: normalizeSpec({ title, maxCostUsd }), source: { type: "manual" }, status, pipeline: "default", problems: [] }, BEFORE);
      Object.assign(job, fields);
      saveJob(job);
      return job;
    },
    async open() {
      const ready = new Promise((resolve) => { opening = resolve; });
      const close = command.handler("monitor", ctx);
      await Promise.race([ready, close.then(() => assert.fail("Monitor did not open a view"))]);
      return { close, text: () => view.render(130).join("\n"), key: (key) => view.handleInput(key), dispose: () => view.dispose() };
    },
    direct(drainLimits) {
      view = createMonitor({ repo, tui, done() {}, drainLimits, openTarget: async () => {} });
      return { text: () => view.render(130).join("\n"), dispose: () => view.dispose() };
    },
  };
}

function writeLog(job, step, run, data) {
  const file = eventLogPath(job, step, run);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

const progress = (step, stepRuns) => ({ pipeline: "default", step, stepRuns, totalRuns: Object.values(stepRuns).reduce((sum, count) => sum + count, 0) });

test("/factory monitor registers for Pi UI, scopes jobs to the canonical repo, and doesn't start a drain", async (t) => {
  const h = harness(t);
  assert.deepEqual(h.command.getArgumentCompletions("mon").map((item) => item.value), ["monitor"]);
  await h.command.handler("help", h.ctx);
  assert.match(h.notifications.at(-1).message, /\/factory monitor/);
  for (const mode of ["print", "rpc"]) {
    await h.command.handler("monitor", { ...h.ctx, mode, hasUI: mode === "rpc" });
    assert.match(h.notifications.at(-1).message, /interactive Pi UI/);
  }
  const other = h.job("Other job", "running", { repo: path.join(h.repo, "elsewhere"), result: { costUsd: 1.5 } });
  const v = await h.open();
  assert.match(v.text(), /No factory jobs for this repo/);
  assert.match(v.text(), /Daily spend \(all repos\): \$1.50 \/ \$25.00/);
  assert.doesNotMatch(v.text(), /Other job/);
  const queued = h.job("Next job", "queued", { result: { baseCommit: "demo", costUsd: 0 } });
  const running = h.job("Current job", "running");
  t.mock.timers.tick(1000);
  assert.match(v.text(), /\[running\][\s\S]*Current job[\s\S]*\[queued\][\s\S]*Next job/);
  v.key(ESC);
  await v.close;
  assert.equal(h.statuses(), 0);
  assert.equal(loadJob(queued.id).status, "queued");
  assert.equal(loadJob(running.id).status, "running");
  assert.equal(loadJob(other.id).status, "running");
  await h.command.handler("stop", h.ctx);
  assert.equal(h.notifications.at(-1).message, "No drain is running.");
  const renders = h.renders();
  t.mock.timers.tick(3000);
  assert.equal(h.renders(), renders);
});

test("refresh maintains selection while showing recorded step progress, elapsed time and budgets", async (t) => {
  const h = harness(t);
  fs.mkdirSync(process.env.PI_AGENT_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.PI_AGENT_DIR, "settings.json"), JSON.stringify({ factory: { maxCostUsdPerDay: 8, maxCostUsdPerJob: 3 } }));
  const job = h.job("Build demo", "running", { maxCostUsd: 2, progress: progress("build", { scope: 1, build: 2 }), result: { costUsd: 0.75 } });
  job.history.push({ at: BEFORE.toISOString(), status: "running", note: "scope: pass → build" });
  saveJob(job);
  const ended = h.job("Ready demo", "ready", { result: { costUsd: 0.25 } });
  h.job("Other repo", "ready", { repo: path.join(h.repo, "other"), result: { costUsd: 2.25 } });
  const v = await h.open();
  assert.match(v.text(), /step: build \(default\)/);
  assert.match(v.text(), /Elapsed: 2m 5s · Job spend: \$0.75 \/ \$2.00/);
  assert.match(v.text(), /Daily spend \(all repos\): \$3.25 \/ \$8.00/);
  assert.match(v.text(), /scope×1  build×2/);
  assert.match(v.text(), /scope: pass → build/);
  assert.match(v.text(), /Run: build #2/);
  v.key(LEFT);
  assert.match(v.text(), /Run: build #1/);
  setStatus(job, "waiting", undefined, NOW);
  h.job("New running job", "running");
  t.mock.timers.tick(1000);
  assert.match(v.text(), /\[waiting\] · step: build/);
  assert.match(v.text(), /Run: build #1/);
  assert.match(v.text(), /Elapsed: 2m 6s/);
  v.key(DOWN);
  assert.match(v.text(), new RegExp(`${ended.id} \\[ready\\] · step:`));
  assert.match(v.text(), /Elapsed: 0m 0s · Job spend: \$0.25 \/ \$3.00/);
  v.key("q");
  await v.close;
});

test("uses the same-repo drain limits when present, and stops refresh on disposal", (t) => {
  const h = harness(t);
  h.job("Demo", "running");
  let captured = { ...DEFAULT_LIMITS, maxCostUsdPerJob: 1, maxCostUsdPerDay: 4 };
  const v = h.direct(() => captured);
  assert.match(v.text(), /Daily spend .*\/ \$4.00/);
  assert.match(v.text(), /Job spend: \$0.00 \/ \$1.00/);
  captured = undefined;
  t.mock.timers.tick(1000);
  assert.match(v.text(), /Daily spend .*\/ \$25.00/);
  v.dispose();
  const renders = h.renders();
  t.mock.timers.tick(3000);
  assert.equal(h.renders(), renders);
});

test("gate, retry and confirmed cancel dispatch shared queue operations; ineligible actions stay disabled", async (t) => {
  const h = harness(t);
  fs.mkdirSync(path.join(h.repo, ".factory"));
  fs.writeFileSync(path.join(h.repo, ".factory", "factory.yaml"), `pipelines:\n  default:\n    steps:\n      review:\n        type: gate\n        message: Review demo\n`);
  const yes = h.job("Approve demo", "waiting", { progress: progress("review", {}) });
  const no = h.job("Reject demo", "waiting", { progress: progress("review", {}) });
  // Store order is by creation time; give the two jobs a deterministic order.
  no.createdAt = new Date(BEFORE.getTime() + 1).toISOString();
  saveJob(no);
  const blocked = h.job("Fix spec", "failed", { problems: ["missing goal"] });
  const v = await h.open();
  assert.match(v.text(), /\[a\] Approve  \[r\] Reject/);
  assert.match(v.text(), /Retry \(not failed\/cancelled\)/);
  v.key("t");
  assert.equal(loadJob(yes.id).status, "waiting");
  v.key("a");
  assert.equal(loadJob(yes.id).status, "ready");
  v.key(UP);
  v.key("r");
  assert.equal(loadJob(no.id).status, "failed");
  v.key("t");
  assert.equal(loadJob(no.id).status, "queued");
  assert.deepEqual(loadJob(no.id).progress.stepRuns, {});
  v.key("c");
  assert.match(v.text(), /\[y\] yes \/ \[n\] no/);
  v.key("n");
  assert.match(v.text(), /Cancellation declined/);
  assert.equal(loadJob(no.id).status, "queued");
  v.key("c");
  assert.equal(loadJob(no.id).status, "queued");
  v.key("y");
  assert.equal(loadJob(no.id).status, "cancelled");
  assert.match(v.text(), /Cancel \(already cancelled\)/);
  v.key(UP);
  assert.match(v.text(), /Retry \(spec needs editing\)/);
  v.key("t");
  assert.equal(loadJob(blocked.id).status, "failed");
  blocked.repo = path.join(h.repo, "other");
  saveJob(blocked);
  v.key("t");
  assert.match(v.text(), /Job is no longer in this repo/);
  v.key("q");
  await v.close;
});

test("opens existing targets through argv and shows missing targets as unavailable", async (t) => {
  const h = harness(t);
  const brief = path.join(h.repo, "demo brief.md");
  const worktree = path.join(h.repo, "demo worktree");
  const url = "https://example.com/demo/pull/1";
  const job = h.job("Review demo", "ready", { result: { costUsd: 0, briefPath: brief, worktree, prUrl: "file:///demo" } });
  const v = await h.open();
  assert.match(v.text(), /Brief \(unavailable\).*Worktree \(unavailable\).*PR \(unavailable\)/);
  v.key("w");
  assert.equal(h.opened.length, 0);
  fs.writeFileSync(brief, "# Demo\n");
  fs.mkdirSync(worktree);
  job.result.prUrl = url;
  saveJob(job);
  t.mock.timers.tick(1000);
  assert.match(v.text(), /\[b\] Brief  \[w\] Worktree  \[p\] PR/);
  for (const key of ["b", "w", "p"]) v.key(key);
  assert.deepEqual(h.opened.map(({ args }) => args.at(-1)), [brief, worktree, url]);
  v.key("q");
  await v.close;
});

test("tails bounded complete records, handles missing/partial logs and doesn't report a previous retry's tool", async (t) => {
  const h = harness(t);
  const job = h.job("Build demo", "running", { progress: progress("build", { build: 2 }) });
  const v = await h.open();
  assert.match(v.text(), /Latest tool: —/);
  v.key("l");
  assert.match(v.text(), /Event log unavailable for this run/);
  writeLog(job, "build", 2, toolEvent("unfinished"));
  t.mock.timers.tick(1000);
  assert.match(v.text(), /No complete events in the recent log/);
  const hugePrefix = toolEvent("outside-window") + "\n" + '{"type":"demo","data":"' + "x".repeat(128 * 1024) + toolEvent("fragment");
  writeLog(job, "build", 1, toolEvent("older") + "\n");
  const log = writeLog(job, "build", 2, hugePrefix + "\nnot json\n" + toolEvent("read") + "\n" + toolEvent("edit"));
  t.mock.timers.tick(1000);
  assert.match(v.text(), /"toolName":"read"/);
  assert.doesNotMatch(v.text(), /outside-window|fragment|not json|"toolName":"edit"/);
  fs.appendFileSync(log, "\n");
  t.mock.timers.tick(1000);
  assert.match(v.text(), /"toolName":"edit"/);
  v.key(LEFT);
  assert.match(v.text(), /Run: build #1[\s\S]*"toolName":"older"/);
  v.key("l");
  assert.match(v.text(), /Latest tool: edit/);
  // Retry starts with fresh counters; the old filename must not be treated as current activity.
  setStatus(job, "failed", "demo failure");
  v.key("t");
  const retried = loadJob(job.id);
  retried.progress = progress("build", { build: 1 });
  setStatus(retried, "running");
  assert.notEqual(eventLogPath(retried, "build", 1), path.join(runsDir(job.id), "build-1.events.jsonl"));
  t.mock.timers.tick(1000);
  assert.match(v.text(), /Latest tool: —/);
  writeLog(retried, "build", 1, toolEvent("write") + "\n");
  t.mock.timers.tick(1000);
  assert.match(v.text(), /Latest tool: write/);
  v.key("l");
  assert.match(v.text(), /"toolName":"write"/);
  v.key("q");
  await v.close;
  const renders = h.renders();
  t.mock.timers.tick(3000);
  assert.equal(h.renders(), renders);
});
