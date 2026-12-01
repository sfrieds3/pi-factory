import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const FAKE_PI = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const { DEFAULT_CONFIG } = await import("../src/config.ts");
const { enqueue, drain, retry, clean } = await import("../src/factory.ts");
const { runChild } = await import("../src/child.ts");
const store = await import("../src/store.ts");
const { normalizeSpec } = await import("../src/spec.ts");

const PASS = '```json\n{"pass": true, "criteria": [{"criterion": "greets", "met": true}], "issues": []}\n```';
const FAIL = '```json\n{"pass": false, "criteria": [{"criterion": "greets", "met": false, "evidence": "wrong text"}], "issues": []}\n```';

function sandbox(script) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "factory-test-")));
  process.env.PI_FACTORY_DIR = path.join(dir, "state");
  const repo = path.join(dir, "demo-app");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "demo@example.com");
  git("config", "user.name", "demo");
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const scriptPath = path.join(dir, "script.json");
  fs.writeFileSync(scriptPath, JSON.stringify(script));
  process.env.FAKE_PI_SCRIPT = scriptPath;
  const calls = () => fs.existsSync(`${scriptPath}.log`) ? fs.readFileSync(`${scriptPath}.log`, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const deps = { runChild: (options) => runChild({ ...options, piCommand: FAKE_PI }) };
  return { dir, repo, git, calls, deps };
}

const spec = (extra = {}) => normalizeSpec({
  title: "Add greeting",
  goal: "Create greet.txt containing a friendly greeting for the demo app.",
  acceptance: ["greet.txt says hello"],
  verify: ["grep -q hello greet.txt"],
  ...extra,
});

const config = { ...DEFAULT_CONFIG, maxConcurrent: 1 };

test("a passing job ends ready on a local branch with a brief", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" }, costs: [0.02, 0.03] }], review: [{ text: PASS }] });
  const job = await enqueue(s.repo, spec());
  assert.equal(job.status, "queued");
  assert.ok(job.result.baseCommit);
  const summary = await drain({ repo: s.repo, config, deps: s.deps });
  const done = summary.finished[0];
  assert.equal(done.status, "ready", done.result.failure);
  assert.equal(done.result.attempts, 1);
  assert.ok(Math.abs(done.result.costUsd - 0.06) < 1e-9);
  assert.match(done.result.branch, /^factory\/add-greeting-/);
  assert.ok(done.result.worktree.startsWith(path.join(s.repo, ".worktrees", "factory-")));
  assert.equal(s.git("show", `${done.result.branch}:greet.txt`), "hello");
  assert.equal(s.git("rev-parse", "--abbrev-ref", "HEAD"), "main", "the main checkout is untouched");
  assert.match(fs.readFileSync(done.result.briefPath, "utf8"), /not pushed/);
  // The reviewer is read-only and every child runs with pushes disabled.
  const [build, review] = s.calls();
  assert.equal(build.cwd, done.result.worktree);
  assert.match(build.push, /pushInsteadOf/);
  assert.equal(review.args[review.args.indexOf("--tools") + 1], "read,grep,find,ls");
});

test("a failing review retries with the findings, then fails after maxAttempts", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }, { write: { "greet.txt": "hello again\n" } }], review: [{ text: FAIL }] });
  await enqueue(s.repo, spec());
  const [done] = (await drain({ repo: s.repo, config, deps: s.deps })).finished;
  assert.equal(done.status, "failed");
  assert.equal(done.result.attempts, 2);
  const second = s.calls().filter((call) => call.role === "build")[1];
  const prompt = second.args[second.args.indexOf("--") + 1];
  assert.match(prompt, /Attempt 2/);
  assert.match(prompt, /Acceptance criterion not met: greets \(wrong text\)/);
  assert.match(done.result.failure, /Did not pass after 2/);
});

test("verify failure and out-of-scope edits become findings for the next attempt", async () => {
  const s = sandbox({ build: [{ write: { "README.md": "changed\n" } }, { write: { "greet.txt": "nope\n" } }, { write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec({ paths: ["greet.txt"] }));
  const [done] = (await drain({ repo: s.repo, config: { ...config, maxAttempts: 3 }, deps: s.deps })).finished;
  assert.equal(done.status, "failed", "README.md stays changed on the branch, so scope keeps failing");
  assert.match(done.result.failure, /outside the allowed scope/);
});

test("verify failure is fed back and a later attempt can pass", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "nope\n" } }, { write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec());
  const [done] = (await drain({ repo: s.repo, config, deps: s.deps })).finished;
  assert.equal(done.status, "ready", done.result.failure);
  assert.equal(done.result.attempts, 2);
  const second = s.calls().filter((call) => call.role === "build")[1];
  assert.match(second.args[second.args.indexOf("--") + 1], /Verification failed: `grep -q hello greet.txt` exit 1/);
});

test("the job budget stops the build child", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" }, costs: [0.4, 0.4, 0.4], slow: 300 }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec({ maxCostUsd: 0.5 }));
  const [done] = (await drain({ repo: s.repo, config, deps: s.deps })).finished;
  assert.equal(done.status, "failed");
  assert.match(done.result.failure, /budget/);
  assert.ok(done.result.costUsd >= 0.5 && done.result.costUsd < 1.2);
});

test("a reviewer with no verdict hands the job to a person instead of looping", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: "looks fine" }] });
  await enqueue(s.repo, spec());
  const [done] = (await drain({ repo: s.repo, config, deps: s.deps })).finished;
  assert.equal(done.status, "ready");
  assert.match(done.result.findings[0], /no usable verdict/);
});

test("drain finds jobs when given a symlinked path to the repo", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  const link = path.join(s.dir, "demo-link");
  fs.symlinkSync(s.repo, link);
  await enqueue(link, spec());
  const summary = await drain({ repo: link, config, deps: s.deps });
  assert.equal(summary.finished[0]?.status, "ready");
});

test("vague specs are parked as needs-spec and never drained", async () => {
  const s = sandbox({ build: [{}], review: [{ text: PASS }] });
  const job = await enqueue(s.repo, normalizeSpec({ title: "make it better" }));
  assert.equal(job.status, "needs-spec");
  const summary = await drain({ repo: s.repo, config, deps: s.deps });
  assert.equal(summary.finished.length, 0);
  assert.equal(s.calls().length, 0);
});

test("the daily budget stops a drain before it starts jobs", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  const spent = await enqueue(s.repo, spec({ title: "Earlier job" }));
  spent.result.costUsd = 1;
  store.setStatus(spent, "failed");
  await enqueue(s.repo, spec());
  const summary = await drain({ repo: s.repo, config: { ...config, maxCostUsdPerDay: 0.5 }, deps: s.deps });
  assert.equal(summary.finished.length, 0);
  assert.equal(s.calls().length, 0);
  assert.match(summary.skipped[0], /Daily budget/);
});

test("orphaned jobs from a dead process are requeued", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  const job = await enqueue(s.repo, spec());
  store.setStatus(job, "building");
  const [done] = (await drain({ repo: s.repo, config, deps: s.deps })).finished;
  assert.equal(done.status, "ready");
  assert.ok(done.history.some((event) => /recovered/.test(event.note ?? "")));
});

test("claims are exclusive while the holder lives", async () => {
  sandbox({ build: [{}], review: [{}] });
  assert.equal(store.claimJob("demo-job"), true);
  assert.equal(store.claimJob("demo-job"), false);
  store.releaseJob("demo-job");
  fs.writeFileSync(path.join(process.env.PI_FACTORY_DIR, "locks", "demo-job.lock"), "999999");
  assert.equal(store.claimJob("demo-job"), true, "a dead holder's lock is stale");
});

test("retry and clean", async () => {
  const s = sandbox({ build: [{ write: { "greet.txt": "nope\n" } }, { write: { "greet.txt": "nope\n" } }, { write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec());
  let [done] = (await drain({ repo: s.repo, config, deps: s.deps })).finished;
  assert.equal(done.status, "failed");
  retry(done);
  [done] = (await drain({ repo: s.repo, config, deps: s.deps })).finished;
  assert.equal(done.status, "ready", "the retry keeps the worktree and builds on it");
  const { worktree, branch } = done.result;
  await clean(done, { keepBranch: true });
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(s.git("branch", "--list", branch).replace(/^[*+ ]+/, ""), branch);
});
