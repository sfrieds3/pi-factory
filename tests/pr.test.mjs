import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PASS, sandbox } from "./helpers.mjs";

const FAKE_GH = fileURLToPath(new URL("./fixtures/fake-gh.mjs", import.meta.url));
const { enqueue, drain } = await import("../src/factory.ts");
const { DEFAULT_LIMITS } = await import("../src/limits.ts");
const { loadDefinition } = await import("../src/definition.ts");
const { trust } = await import("../src/trust.ts");
const { modelMatches } = await import("../src/pipeline.ts");
const { normalizeSpec } = await import("../src/spec.ts");

const FACTORY = {
  "factory.yaml": `
version: 1
spec:
  titlePattern: "^(feat|fix|docs)(\\\\([a-z-]+\\\\))?: .+"
pipelines:
  ship:
    steps:
      build: { type: agent, worker: builder, prompt: "ROLE: build\\n{{spec.goal}}" }
      verify: { type: command, run: ["{{spec.verify}}"] }
      review: { type: agent, worker: reviewer, prompt: "{{diff}}", outcome: verdict, commit: false }
      pr: { type: pr, draft: true, labels: [factory], title: "{{spec.title}}" }
`,
  "workers/builder/worker.yaml": "model: demo/model\nrequireModel: demo/*\n",
  "workers/reviewer/worker.yaml": "model: demo/model\nrequireModel: demo/model\ntools: [read]\n",
};

function prSandbox(script) {
  const s = sandbox(script, { factory: FACTORY });
  const ghLog = path.join(s.dir, "gh.log");
  process.env.FAKE_GH_LOG = ghLog;
  delete process.env.FAKE_GH_FAIL;
  trust(loadDefinition(s.repo));
  const ghCalls = () => (fs.existsSync(ghLog) ? fs.readFileSync(ghLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const pushes = [];
  const runPrGit = async (command, args, { cwd }) => {
    pushes.push({ command, args, cwd });
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  const go = () => drain({ repo: s.repo, limits: DEFAULT_LIMITS, deps: { ...s.deps, ghCommand: FAKE_GH, runPrGit } });
  return { ...s, pushes, ghCalls, go };
}

const spec = (title = "feat(greet): add greeting") => normalizeSpec({ title, goal: "Create greet.txt containing a friendly greeting.", acceptance: ["greet.txt says hello"], verify: ["grep -q hello greet.txt"] });

test("a pr step requests a factory-owned push of the job branch and opens a draft PR", async () => {
  const s = prSandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec());
  const [done] = (await s.go()).finished;
  assert.equal(done.status, "ready", done.result.failure);
  assert.equal(done.result.prUrl, "https://example.com/demo/demo-app/pull/7");
  assert.deepEqual(s.pushes, [{
    command: "git",
    args: ["push", "--force-with-lease", "-u", "origin", `HEAD:refs/heads/${done.result.branch}`],
    cwd: done.result.worktree,
  }]);
  assert.equal(s.git("show", `${done.result.branch}:greet.txt`), "hello");
  const create = s.ghCalls().find((args) => args[1] === "create");
  assert.deepEqual(create.slice(create.indexOf("--title"), create.indexOf("--title") + 2), ["--title", "feat(greet): add greeting"]);
  assert.ok(create.includes("--draft"));
  assert.deepEqual(create.slice(create.indexOf("--label"), create.indexOf("--label") + 2), ["--label", "factory"]);
  assert.match(create[create.indexOf("--body") + 1], /Built by pi-factory/);
  assert.match(fs.readFileSync(done.result.briefPath, "utf8"), /\*\*PR:\*\* https:\/\/example\.com/);
});

test("child agents still cannot push, even in a pipeline with a pr step", async () => {
  const s = prSandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec());
  await s.go();
  const build = s.calls().find((call) => call.role === "build");
  assert.match(build.push, /pushInsteadOf/);
});

test("a failing gh is an error with the reason, not a silent pass", async () => {
  const s = prSandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  process.env.FAKE_GH_FAIL = "1";
  await enqueue(s.repo, spec());
  const [done] = (await s.go()).finished;
  assert.equal(done.status, "failed");
  assert.match(done.result.failure, /gh pr create failed: GraphQL: denied/);
});

test("requireModel fails a step that ran on a different model", async () => {
  const s = prSandbox({ build: [{ write: { "greet.txt": "hello\n" }, model: "other/fallback" }] });
  await enqueue(s.repo, spec());
  const [done] = (await s.go()).finished;
  assert.equal(done.status, "failed");
  assert.match(done.result.failure, /requires demo\/\* but ran on other\/fallback/);
  assert.equal(s.ghCalls().length, 0);
});

test("modelMatches", () => {
  assert.ok(modelMatches("claude-code/*", "claude-code/claude-sonnet-5-5"));
  assert.ok(modelMatches("claude-code/claude-sonnet-5-5", "claude-code/claude-sonnet-5-5"));
  assert.ok(!modelMatches("claude-code/claude-sonnet-5-5", "claude-code/claude-haiku-5-5"));
  assert.ok(!modelMatches("claude-code/*", "claude-codex/x"));
});

test("spec.titlePattern rejects titles that would make bad commit and PR titles", async () => {
  const s = prSandbox({});
  const job = await enqueue(s.repo, spec("add greeting"));
  assert.equal(job.status, "needs-spec");
  assert.match(job.problems.join("\n"), /does not match spec\.titlePattern/);
});
