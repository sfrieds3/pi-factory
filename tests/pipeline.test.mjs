import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { FAIL, PASS, sandbox } from "./helpers.mjs";

const { enqueue, authorizeDrain, drain, retry, clean, approve, cancel, updateSpec } = await import("../src/factory.ts");
const { DEFAULT_LIMITS } = await import("../src/limits.ts");
const store = await import("../src/store.ts");
const { normalizeSpec } = await import("../src/spec.ts");

const spec = (extra = {}) => normalizeSpec({
  title: "Add greeting",
  goal: "Create greet.txt containing a friendly greeting for the demo app.",
  acceptance: ["greet.txt says hello"],
  verify: ["grep -q hello greet.txt"],
  ...extra,
});

const limits = { ...DEFAULT_LIMITS, maxConcurrent: 1 };
const go = (s, extra = {}) => drain({ repo: s.repo, limits, deps: s.deps, ...extra });

test("default pipeline: build → scope → verify → review → ready on a local branch", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" }, costs: [0.02, 0.03] }], review: [{ text: PASS }] });
  const job = await enqueue(s.repo, spec());
  assert.equal(job.status, "queued");
  assert.equal(job.progress.pipeline, "default");
  const [done] = (await go(s)).finished;
  assert.equal(done.status, "ready", done.result.failure);
  assert.ok(Math.abs(done.result.costUsd - 0.06) < 1e-9);
  assert.deepEqual(done.progress.stepRuns, { build: 1, scope: 1, verify: 1, review: 1 });
  assert.match(done.result.branch, /^factory\/add-greeting-/);
  assert.ok(done.result.worktree.startsWith(path.join(s.repo, ".worktrees", "factory-")));
  assert.equal(s.git("show", `${done.result.branch}:greet.txt`), "hello");
  assert.equal(s.git("rev-parse", "--abbrev-ref", "HEAD"), "main", "the main checkout is untouched");
  assert.match(fs.readFileSync(done.result.briefPath, "utf8"), /not pushed/);
  const [build, review] = s.calls();
  assert.equal(build.cwd, done.result.worktree);
  assert.match(build.push, /pushInsteadOf/);
  assert.match(build.prompt, /# Job: Add greeting/);
  assert.match(build.prompt, /- greet\.txt says hello/);
  assert.doesNotMatch(build.prompt, /\{\{/);
  // Built-in workers: builder drops global skills/MCP and gets its AGENTS.md and skills dir.
  assert.ok(build.args.includes("--no-skills") && build.args.includes("--no-mcp"));
  assert.match(build.args[build.args.indexOf("--append-system-prompt") + 1], /workers\/builder\/AGENTS\.md$/);
  assert.match(build.args[build.args.indexOf("--skill") + 1], /workers\/builder\/skills$/);
  assert.equal(review.args[review.args.indexOf("--tools") + 1], "read,grep,find,ls");
  assert.ok(review.args.includes("--no-extensions"));
  assert.match(review.prompt, /```diff\n[\s\S]*\+hello/);
  assert.match(review.prompt, /## Verdict format/);
});

test("a failing review routes to fix with findings, and fix loops back through scope and verify", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: FAIL }, { text: PASS }], fix: [{ write: { "greet.txt": "hello there\n" } }] });
  await enqueue(s.repo, spec());
  const [done] = (await go(s)).finished;
  assert.equal(done.status, "ready", done.result.failure);
  assert.deepEqual(done.progress.stepRuns, { build: 1, scope: 2, verify: 2, review: 2, fix: 1 });
  const fix = s.calls().find((call) => call.role === "fix");
  assert.match(fix.prompt, /Acceptance criterion not met: greets \(wrong text\)/);
});

test("verify failures feed the fix step, and maxRuns ends a loop that never converges", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "nope\n" } }], fix: [{ write: { "greet.txt": "still nope\n" } }] });
  await enqueue(s.repo, spec());
  const [done] = (await go(s)).finished;
  assert.equal(done.status, "failed");
  assert.match(done.result.failure, /maxRuns/);
  assert.match(s.calls().find((call) => call.role === "fix").prompt, /Step verify failed: `grep -q hello greet.txt` exit 1/);
});

test("out-of-scope edits fail the scope step", async () => {
  const s = sandbox({ build: [{ write: { "README.md": "changed\n", "greet.txt": "hello\n" } }], fix: [{}] });
  await enqueue(s.repo, spec({ paths: ["greet.txt"] }));
  const [done] = (await go(s)).finished;
  assert.equal(done.status, "failed");
  assert.match(done.result.failure, /outside the allowed scope/);
});

test("the job budget stops a child", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" }, costs: [0.4, 0.4, 0.4], slow: 300 }], fix: [{}] });
  await enqueue(s.repo, spec({ maxCostUsd: 0.5 }));
  const [done] = (await go(s)).finished;
  assert.equal(done.status, "failed");
  assert.match(done.result.failure, /budget|cost cap/);
  assert.ok(done.result.costUsd >= 0.5 && done.result.costUsd < 1.3);
});

test("a reviewer with no verdict hands the job to a person (on.error: done)", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: "looks fine" }] });
  await enqueue(s.repo, spec());
  const [done] = (await go(s)).finished;
  assert.equal(done.status, "ready");
  assert.match(done.result.findings[0], /no usable verdict/);
});

test("vague specs are parked as needs-spec and never drained", async () => {
  const s = sandbox({});
  const job = await enqueue(s.repo, normalizeSpec({ title: "make it better" }));
  assert.equal(job.status, "needs-spec");
  assert.equal((await go(s)).finished.length, 0);
  assert.equal(s.calls().length, 0);
});

test("a drain never runs jobs queued or requeued after its authorization", async () => {
  const s = sandbox({ build: Array.from({ length: 3 }, () => ({ write: { "greet.txt": "hello\n" } })), review: Array.from({ length: 3 }, () => ({ text: PASS })) });
  const first = await enqueue(s.repo, spec());
  // Independent markers so either command running early is observable on its own.
  const markers = (title) => spec({ title, setup: ["touch setup-ran"], verify: ["grep -q hello greet.txt && touch verify-ran"] });
  const requeued = await enqueue(s.repo, markers("Requeued job"));
  // Queued before authorization with harmless commands, then edited in place while the drain runs.
  const edited = await enqueue(s.repo, spec({ title: "Edited job" }));
  const authorized = authorizeDrain(s.repo);
  const { promise: paused, resolve: pause } = Promise.withResolvers();
  const { promise: resume, resolve } = Promise.withResolvers();
  const running = go(s, { authorized, deps: { async runChild(options) { pause(); await resume; return s.deps.runChild(options); } } });
  await paused;
  let late;
  try {
    late = await enqueue(s.repo, markers("Late job"));
    retry(cancel(requeued));
    assert.equal((await updateSpec(store.loadJob(edited.id), markers("Edited job"))).status, "queued");
  } finally {
    resolve();
  }
  assert.deepEqual((await running).finished.map((job) => job.id), [first.id]);
  for (const job of [requeued, late, edited]) {
    assert.equal(store.loadJob(job.id).status, "queued");
    assert.equal(store.loadJob(job.id).result.worktree, undefined);
    assert.equal(fs.existsSync(store.runsDir(job.id)), false);
  }
  const second = await go(s);
  assert.deepEqual(second.finished.map((job) => job.id).sort(), [requeued.id, late.id, edited.id].sort());
  for (const job of second.finished) {
    assert.equal(job.status, "ready", job.result.failure);
    for (const marker of ["setup-ran", "verify-ran"]) assert.ok(fs.existsSync(path.join(job.result.worktree, marker)));
  }
});

test("the daily budget stops a drain before it starts jobs", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  const spent = await enqueue(s.repo, spec({ title: "Earlier job" }));
  spent.result.costUsd = 1;
  store.setStatus(spent, "failed");
  await enqueue(s.repo, spec());
  const summary = await go(s, { limits: { ...limits, maxCostUsdPerDay: 0.5 } });
  assert.equal(summary.finished.length, 0);
  assert.equal(s.calls().length, 0);
  assert.match(summary.skipped[0], /Daily budget/);
});

test("cancelling a running job survives child completion and retains spend", async () => {
  const s = sandbox();
  const job = await enqueue(s.repo, spec());
  const started = Promise.withResolvers();
  const child = Promise.withResolvers();
  const draining = go(s, {
    deps: {
      runChild: () => {
        started.resolve();
        return child.promise;
      },
    },
  });
  await started.promise;
  try {
    const running = store.loadJob(job.id);
    assert.equal(running.status, "running");
    assert.equal(cancel(running).status, "cancelled");
    assert.equal(store.loadJob(job.id).status, "cancelled");
  } finally {
    child.resolve({ ok: true, text: "done", costUsd: 0.25, turns: 1, models: [] });
  }
  const [done] = (await draining).finished;
  assert.equal(done.status, "cancelled");
  assert.deepEqual(done, store.loadJob(job.id));
  assert.equal(done.result.costUsd, 0.25);
  assert.deepEqual(done.progress.stepRuns, { build: 1 });
  assert.equal(done.history.at(-1).note, "cancelled by user");
});

test("orphaned jobs from a dead process are requeued and resume", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  const job = await enqueue(s.repo, spec());
  store.setStatus(job, "running");
  const [done] = (await go(s)).finished;
  assert.equal(done.status, "ready");
  assert.ok(done.history.some((event) => /recovered/.test(event.note ?? "")));
});

test("drain finds jobs when given a symlinked path to the repo", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  const link = path.join(s.dir, "demo-link");
  fs.symlinkSync(s.repo, link);
  await enqueue(link, spec());
  assert.equal((await go(s, { repo: link })).finished[0]?.status, "ready");
});

test("claims are exclusive while the holder lives", () => {
  sandbox();
  assert.equal(store.claimJob("demo-job"), true);
  assert.equal(store.claimJob("demo-job"), false);
  store.releaseJob("demo-job");
  fs.writeFileSync(path.join(process.env.PI_FACTORY_DIR, "locks", "demo-job.lock"), "999999");
  assert.equal(store.claimJob("demo-job"), true, "a dead holder's lock is stale");
});

test("retry resumes at the failed step on the same worktree; clean keeps a ready branch", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "nope\n" } }], fix: [{ write: { "greet.txt": "nope\n" } }, { write: { "greet.txt": "nope\n" } }, { write: { "greet.txt": "nope\n" } }, { write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec());
  let [done] = (await go(s)).finished;
  assert.equal(done.status, "failed");
  const failedAt = done.progress.step;
  const firstLog = store.eventLogPath(done, failedAt, 1);
  assert.equal(path.basename(firstLog), `${failedAt}-1.events.jsonl`);
  const firstLogContent = fs.readFileSync(firstLog, "utf8");
  retry(done);
  assert.equal(done.progress.step, failedAt);
  const retryLog = store.eventLogPath(done, failedAt, 1);
  assert.notEqual(retryLog, firstLog);
  [done] = (await go(s)).finished;
  assert.equal(done.status, "ready", done.result.failure);
  assert.ok(fs.statSync(retryLog).size > 0);
  assert.equal(fs.readFileSync(firstLog, "utf8"), firstLogContent);
  assert.equal(s.calls().filter((call) => call.role === "build").length, 1, "retry does not rebuild from scratch");
  const { worktree, branch } = done.result;
  await clean(done, { keepBranch: true });
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(s.git("branch", "--list", branch).replace(/^[*+ ]+/, ""), branch);
});

test("the careful pipeline parks at its gate until approved, then finishes", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec({ pipeline: "careful" }));
  let [job] = (await go(s)).finished;
  assert.equal(job.status, "waiting");
  assert.equal(job.progress.step, "approve");
  assert.match(fs.readFileSync(job.result.briefPath, "utf8"), /Waiting for you/);
  assert.equal(s.calls().filter((call) => call.role === "review").length, 0);
  job = approve(job, true);
  assert.equal(job.status, "queued");
  [job] = (await go(s)).finished;
  assert.equal(job.status, "ready", job.result.failure);
  assert.equal(s.calls().filter((call) => call.role === "review").length, 1);
});

test("rejecting a gate follows its on.fail", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }] });
  await enqueue(s.repo, spec({ pipeline: "careful" }));
  const [job] = (await go(s)).finished;
  const rejected = approve(job, false, "wrong approach");
  assert.equal(rejected.status, "failed");
  assert.match(rejected.result.failure, /wrong approach/);
});

test("an unknown pipeline in the spec is a spec problem", async () => {
  const s = sandbox({});
  const job = await enqueue(s.repo, spec({ pipeline: "nope" }));
  assert.equal(job.status, "needs-spec");
  assert.match(job.problems.join("\n"), /Pipeline "nope" is not defined/);
});
