import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { PASS, sandbox, writeTree } from "./helpers.mjs";

const { loadDefinition, loadDefinitionFrom, DEFAULTS_DIR, DefinitionError } = await import("../src/definition.ts");
const { enqueue, drain, initFactoryDir } = await import("../src/factory.ts");
const { DEFAULT_LIMITS, effectiveLimits } = await import("../src/limits.ts");
const { isTrusted, trust } = await import("../src/trust.ts");
const { normalizeSpec } = await import("../src/spec.ts");
const { workerArgs } = await import("../src/workers.ts");
const { renderTemplate, checkTemplate } = await import("../src/template.ts");

const problemsOf = (root) => {
  try {
    loadDefinitionFrom(root);
    return [];
  } catch (error) {
    assert.ok(error instanceof DefinitionError, error.stack);
    return error.problems;
  }
};

test("the bundled default definition is valid", () => {
  const definition = loadDefinitionFrom(DEFAULTS_DIR, true);
  assert.deepEqual(Object.keys(definition.pipelines).sort(), ["careful", "default"]);
  assert.deepEqual(Object.keys(definition.workers).sort(), ["builder", "reviewer"]);
  const review = definition.pipelines.default.steps.review;
  assert.equal(review.outcome, "verdict");
  assert.deepEqual(review.on, { pass: "done", fail: "fix", error: "done" });
  assert.match(review.prompt, /\{\{diff\}\}/, "prompt files are loaded");
  assert.ok(definition.workers.builder.agentsFile && definition.workers.builder.skillsDir);
});

test("a repo without .factory/ uses the built-in default, which needs no trust", () => {
  const s = sandbox();
  const definition = loadDefinition(s.repo);
  assert.equal(definition.builtin, true);
  assert.equal(isTrusted(definition), true);
});

test("validation reports every problem with its YAML path", () => {
  const s = sandbox();
  const root = path.join(s.dir, "bad");
  writeTree(root, {
    "factory.yaml": `
version: 1
bogus: 1
pipelines:
  main:
    steps:
      build: { type: agent, worker: ghost, prompt: "Do {{spec.goaal}}" }
      check: { type: command, run: ["make {{spec.verify}}"], on: { pass: nowhere, maybe: done } }
      done: { type: scope }
      wait: { type: gate, worker: builder }
limits: { maxSteps: -1 }
`,
  });
  const problems = problemsOf(root).join("\n");
  assert.match(problems, /bogus: unknown key/);
  assert.match(problems, /pipelines\.main\.steps\.build\.worker: no worker "ghost"/);
  assert.match(problems, /pipelines\.main\.steps\.build\.prompt: unknown variable \{\{spec\.goaal\}\}/);
  assert.match(problems, /steps\.check\.run: "make \{\{spec\.verify\}\}"/);
  assert.match(problems, /steps\.check\.on\.pass: "nowhere" is not a step/);
  assert.match(problems, /steps\.check\.on\.maybe: unknown outcome/);
  assert.match(problems, /steps\.done: step names must/);
  assert.match(problems, /steps\.wait\.worker: not valid for a gate step/);
  assert.match(problems, /limits\.maxSteps: must be a positive integer/);
});

test("YAML syntax errors and bad worker.yaml are reported", () => {
  const s = sandbox();
  const root = path.join(s.dir, "bad");
  writeTree(root, { "factory.yaml": "pipelines: [unclosed" });
  assert.match(problemsOf(root).join("\n"), /factory\.yaml:/);
  writeTree(root, {
    "factory.yaml": "pipelines:\n  p:\n    steps:\n      a: { type: agent, worker: w, prompt: hi }\n",
    "workers/w/worker.yaml": "modle: x\nthinking: loud\ninherit: { skils: true }\n",
  });
  const problems = problemsOf(root).join("\n");
  assert.match(problems, /workers\/w\/worker\.yaml: unknown key "modle"/);
  assert.match(problems, /thinking must be one of/);
  assert.match(problems, /inherit\.skils is unknown/);
});

test("worker args: AGENTS.md, skills, extensions, and inherit switches", () => {
  const worker = { name: "w", inherit: { skills: true, contextFiles: false, extensions: false, mcp: true }, agentsFile: "/x/AGENTS.md", skillsDir: "/x/skills", extensions: ["/x/e.ts"] };
  assert.deepEqual(workerArgs(worker), ["--no-context-files", "--no-extensions", "--skill", "/x/skills", "--extension", "/x/e.ts", "--append-system-prompt", "/x/AGENTS.md"]);
});

test("templates: variables, lists, sections, and unknown names", async () => {
  const values = { "spec.title": "Demo", "spec.acceptance": ["a", "b"], findings: [], "spec.paths": [] };
  const out = await renderTemplate("# {{spec.title}}\n{{spec.acceptance}}\n{{#findings}}F: {{findings}}{{/findings}}{{^findings}}no findings{{/findings}}\n{{#spec.paths}}scoped{{/spec.paths}}", (name) => values[name]);
  assert.equal(out, "# Demo\n- a\n- b\nno findings\n");
  assert.deepEqual(checkTemplate("{{#diff}}x{{/diff}} {{run}}"), []);
  assert.equal(checkTemplate("{{nope}} {{#run}}").length, 2);
});

test("repo limits may lower but never raise the user's cost caps", () => {
  const definition = { limits: { maxSteps: 5, maxCostUsdPerJob: 100, maxCostUsdPerDay: 1 } };
  const limits = effectiveLimits(definition, { maxCostUsdPerJob: 3, maxCostUsdPerDay: 10 });
  assert.equal(limits.maxCostUsdPerJob, 3);
  assert.equal(limits.maxCostUsdPerDay, 1);
  assert.equal(limits.maxSteps, 5);
});

const CUSTOM = {
  "factory.yaml": `
version: 1
setup: ["echo setup-ran > .setup-marker"]
spec: { require: [goal] }
pipelines:
  docs:
    steps:
      write:
        type: agent
        worker: writer
        prompt: "ROLE: writer\\nWrite docs for: {{spec.goal}}"
      lint:
        type: command
        run: ["test -f docs.md", "test -f .setup-marker"]
        on: { fail: write }
`,
  "workers/writer/worker.yaml": "model: demo/model-a\ntools: [read, write]\ninherit: { skills: true }\n",
  "workers/writer/AGENTS.md": "Write clearly.\n",
  "workers/writer/skills/style/SKILL.md": "---\nname: style\ndescription: Docs style. Use when writing docs.\n---\nBe brief.\n",
};

test("a repo .factory/ drives the pipeline, its workers, setup, and spec rules; changes need trust", async () => {
  const s = sandbox({ writer: [{ write: { "docs.md": "# docs\n" } }] }, { factory: CUSTOM });
  const job = await enqueue(s.repo, normalizeSpec({ title: "Write docs", goal: "Document the demo app for new users." }));
  assert.equal(job.status, "queued", job.problems.join("\n"));
  assert.equal(job.progress.pipeline, "docs");

  await assert.rejects(drain({ repo: s.repo, limits: DEFAULT_LIMITS, deps: s.deps }), /never approved/);
  const definition = loadDefinition(s.repo);
  trust(definition);
  const [done] = (await drain({ repo: s.repo, limits: DEFAULT_LIMITS, deps: s.deps })).finished;
  assert.equal(done.status, "ready", done.result.failure);
  const [call] = s.calls();
  assert.equal(call.role, "writer");
  assert.equal(call.args[call.args.indexOf("--model") + 1], "demo/model-a");
  assert.equal(call.args[call.args.indexOf("--tools") + 1], "read,write");
  assert.ok(!call.args.includes("--no-skills"), "inherit.skills: true keeps global skills");
  assert.match(call.args[call.args.indexOf("--skill") + 1], /\.factory\/workers\/writer\/skills$/);
  assert.match(call.prompt, /Write docs for: Document the demo app/);

  fs.appendFileSync(path.join(s.repo, ".factory", "factory.yaml"), "# edited\n");
  assert.equal(isTrusted(loadDefinition(s.repo)), false, "any edit invalidates trust");
});

test("trust survives a symlinked path to the repo", async () => {
  const s = sandbox({}, { factory: CUSTOM });
  const link = path.join(s.dir, "demo-link");
  fs.symlinkSync(s.repo, link);
  trust(loadDefinition(link));
  assert.equal(isTrusted(loadDefinition(s.repo)), true);
});

test("/factory init copies the default into the repo", async () => {
  const s = sandbox();
  const dir = await initFactoryDir(s.repo);
  assert.ok(fs.existsSync(path.join(dir, "factory.yaml")));
  assert.ok(fs.existsSync(path.join(dir, "workers", "builder", "AGENTS.md")));
  assert.equal(loadDefinition(s.repo).builtin, false);
  await assert.rejects(initFactoryDir(s.repo), /already exists/);
});

test("drain refuses a definition that does not validate", async () => {
  const s = sandbox({}, { factory: { "factory.yaml": "pipelines: {}\n" } });
  await assert.rejects(drain({ repo: s.repo, deps: s.deps }), /define at least one pipeline/);
});

void PASS;
