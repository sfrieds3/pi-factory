import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PASS, sandbox } from "./helpers.mjs";

const FAKE_GH = fileURLToPath(new URL("./fixtures/fake-gh.mjs", import.meta.url));
const { enqueue, drain } = await import("../src/factory.ts");
const { run } = await import("../src/git.ts");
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
  const prCalls = [];
  const runPrCommand = async (command, args, options) => {
    prCalls.push({ command, args, cwd: options.cwd, env: options.env });
    if (command === "gh") return run(FAKE_GH, args, options);
    assert.equal(command, "git");
    assert.equal(args[0], "push");
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  const go = () => drain({ repo: s.repo, limits: DEFAULT_LIMITS, deps: { ...s.deps, runPrCommand } });
  return { ...s, prCalls, ghCalls, go };
}

const spec = (title = "feat(greet): add greeting") => normalizeSpec({ title, goal: "Create greet.txt containing a friendly greeting.", acceptance: ["greet.txt says hello"], verify: ["grep -q hello greet.txt"] });

test("a pr step requests a push of the committed branch and opens a draft PR", async () => {
  const s = prSandbox({ build: [{ write: { "greet.txt": "hello\n" } }], review: [{ text: PASS }] });
  await enqueue(s.repo, spec());
  const [done] = (await s.go()).finished;
  assert.equal(done.status, "ready", done.result.failure);
  assert.equal(done.result.prUrl, "https://example.com/demo/demo-app/pull/7");
  assert.deepEqual(s.prCalls.map(({ command, args }) => [command, ...args.slice(0, command === "git" ? 1 : 2)]), [["git", "push"], ["gh", "pr", "view"], ["gh", "pr", "create"]]);
  const [push] = s.prCalls;
  assert.deepEqual(push.args, ["push", "--force-with-lease", "-u", "origin", `HEAD:refs/heads/${done.result.branch}`]);
  assert.equal(push.cwd, done.result.worktree);
  assert.equal(push.env, undefined); // The factory command inherits its environment.
  assert.equal(execFileSync("git", ["show", "HEAD:greet.txt"], { cwd: push.cwd, encoding: "utf8" }), "hello\n");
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
  assert.equal(build.gitConfigCount, Number(process.env.GIT_CONFIG_COUNT ?? 0) + 1);
  assert.equal(build.push, "url.factory-push-disabled://.pushInsteadOf");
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

test("this repo's draft-pr pipeline rejects an out-of-scope repair before pushing or opening a PR", async () => {
  // The repository's own .factory/ definition, with local stand-ins for pi, gh, git push, and pnpm.
  const root = fileURLToPath(new URL("../.factory/", import.meta.url));
  const files = Object.fromEntries(fs.readdirSync(root, { recursive: true }).filter((rel) => fs.statSync(path.join(root, rel)).isFile()).map((rel) => [rel, fs.readFileSync(path.join(root, rel), "utf8")]));
  // plan, build and fix all run as the fake's default role, in that order.
  const s = sandbox({ build: [{}, { write: { "greet.txt": "nope\n" } }, { write: { "greet.txt": "hello\n", "README.md": "changed by the repair\n" } }] }, { factory: files });
  const bin = path.join(s.dir, "bin");
  const pnpmLog = path.join(s.dir, "pnpm.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\necho "$*" >> '${pnpmLog}'\nexit 0\n`, { mode: 0o755 });
  const ghLog = path.join(s.dir, "gh.log");
  process.env.FAKE_GH_LOG = ghLog;
  const definition = loadDefinition(s.repo);
  assert.equal(definition.defaultPipeline, "draft-pr");
  trust(definition);
  const pushes = [];
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  let done;
  try {
    await enqueue(s.repo, { ...spec("feat(greet): add greeting"), paths: ["greet.txt"] });
    [done] = (await drain({ repo: s.repo, limits: DEFAULT_LIMITS, deps: { ...s.deps, runPrCommand: async (command, args, options) => { pushes.push([command, ...args]); return command === "gh" ? run(FAKE_GH, args, options) : { code: 0, stdout: "", stderr: "", timedOut: false }; } } })).finished;
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(done.status, "failed");
  assert.equal(done.progress.step, "scope");
  assert.deepEqual(done.progress.stepRuns, { plan: 1, build: 1, scope: 2, check: 1, fix: 1 });
  assert.match(done.result.failure, /outside the allowed scope \(greet\.txt\): README\.md/);
  assert.deepEqual(pushes, []);
  assert.equal(fs.existsSync(ghLog), false, "gh was never invoked");
  assert.match(fs.readFileSync(pnpmLog, "utf8"), /install --frozen-lockfile/);
});
