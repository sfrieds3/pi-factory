import assert from "node:assert/strict";
import test from "node:test";
import { formatSpecText, normalizeSpec, parseSpecText, slugify, triage } from "../src/spec.ts";
import { outOfScope } from "../src/git.ts";
import { parseVerdict, verdictFindings, expandCommands } from "../src/pipeline.ts";
import { extractJson, buildChildArgs } from "../src/child.ts";

const TEXT = `title: Add a greeting helper
verify: node --test
verify: pnpm lint
paths: src/greet
pipeline: careful
maxCostUsd: 2
---
Add a greet(name) helper in src/greet/index.js that returns "hello, <name>".

## Acceptance
- greet("demo") returns "hello, demo"
- [ ] has a unit test
`;

test("parses the editor format", () => {
  const spec = parseSpecText(TEXT);
  assert.equal(spec.title, "Add a greeting helper");
  assert.deepEqual(spec.verify, ["node --test", "pnpm lint"]);
  assert.deepEqual(spec.paths, ["src/greet"]);
  assert.equal(spec.maxCostUsd, 2);
  assert.equal(spec.pipeline, "careful");
  assert.match(spec.goal, /^Add a greet/);
  assert.deepEqual(spec.acceptance, ['greet("demo") returns "hello, demo"', "has a unit test"]);
  assert.deepEqual(triage(spec), []);
});

test("format and parse round-trip", () => {
  const spec = parseSpecText(TEXT);
  assert.deepEqual(parseSpecText(formatSpecText(spec)), spec);
});

test("the empty template parses but fails triage on every missing part", () => {
  const spec = parseSpecText(formatSpecText({ title: "demo" }));
  const problems = triage(spec);
  assert.equal(problems.length, 3);
  assert.match(problems.join("\n"), /Goal/);
  assert.match(problems.join("\n"), /acceptance/);
  assert.match(problems.join("\n"), /verify/);
});

test("rejects unknown header keys and missing titles", () => {
  assert.throws(() => parseSpecText("title: x\nbogus: y\n---\n"), /Unknown header key "bogus"/);
  assert.throws(() => normalizeSpec({ goal: "x" }), /title/);
  assert.throws(() => parseSpecText("title: demo\nmaxCostUsd: 0\n---\n"), /positive number/);
});

test("triage rejects scope paths that escape the repo", () => {
  const spec = parseSpecText(TEXT.replace("paths: src/greet", "paths: ../other\npaths: /etc"));
  assert.equal(triage(spec).length, 2);
});

test("scope check", () => {
  assert.deepEqual(outOfScope(["src/a.ts", "src/b/c.ts", "README.md"], ["src/", "docs"]), ["README.md"]);
  assert.deepEqual(outOfScope(["anything"], []), []);
  assert.deepEqual(outOfScope(["srcx/a.ts"], ["src"]), ["srcx/a.ts"]);
});

test("triage honors spec.require", () => {
  const spec = normalizeSpec({ title: "x", goal: "a goal that is long enough to pass" });
  assert.deepEqual(triage(spec, ["goal"]), []);
  assert.equal(triage(spec).length, 2);
});

test("triage rejects supplied placeholders even when the fields are optional", () => {
  const spec = normalizeSpec({ title: "demo", goal: "Make everything work correctly.", acceptance: ["Works as expected", "TBD"], verify: ["echo done"] });
  assert.deepEqual(triage(normalizeSpec({ title: "demo" }), []), []);
  assert.match(triage(spec, []).join("\n"), /Goal is too vague[\s\S]*Acceptance criteria are too vague[\s\S]*no-op/);
  for (const command of ["true", ":", "exit 0", "npm test || true", "true || npm test", "npm test || echo failed", "npm test; exit 0", "echo done && true", "node --version", "sh -c 'true'", "npm test || exit 0", "exit 0; npm test", "npm test\n:", "npm test && false || true"]) {
    assert.match(triage({ ...parseSpecText(TEXT), verify: [command] }).join("\n"), /no-op/, command);
  }
  assert.deepEqual(triage({ ...parseSpecText(TEXT), verify: ["grep -q hello greet.txt && echo passed"] }), []);
});

test("triage accepts harmless setup or cleanup that leaves the check's status intact", () => {
  for (const command of [
    "test ! -d coverage || rm -r coverage || true; pnpm test",
    ": > demo.log && pnpm test",
    "rm -r coverage || true && pnpm test",
    "true || ignored && pnpm test",
    "pnpm test && exit 0",
    "pnpm test # || true",
    "echo 'a || true' | grep -q a",
  ]) {
    assert.deepEqual(triage({ ...parseSpecText(TEXT), verify: [command] }), [], command);
  }
});

test("command steps expand the spec's verify and setup lists", () => {
  const job = { spec: { verify: ["a", "b"], setup: [] } };
  assert.deepEqual(expandCommands(["pre", "{{spec.verify}}", "{{spec.setup}}", "post"], job), ["pre", "a", "b", "post"]);
});

test("slugify", () => {
  assert.equal(slugify("Fix the Flaky  parser!"), "fix-the-flaky-parser");
  assert.equal(slugify("!!!"), "job");
});

test("a pass verdict that contradicts its details is not a pass", () => {
  assert.equal(parseVerdict({ pass: true, criteria: [{ criterion: "a", met: false }], issues: [] }).pass, false);
  assert.equal(parseVerdict({ pass: true, criteria: [{ criterion: "a", met: true }], issues: ["bug"] }).pass, false);
  assert.equal(parseVerdict({ pass: true, criteria: [{ criterion: "a", met: true }], issues: [] }).pass, true);
  assert.equal(parseVerdict({ criteria: [] }), undefined);
  const findings = verdictFindings(parseVerdict({ pass: false, criteria: [{ criterion: "has a test", met: false, evidence: "none" }], issues: ["off by one"] }));
  assert.deepEqual(findings, ["Acceptance criterion not met: has a test (none)", "Review issue: off by one"]);
});

test("extractJson takes the last fenced block", () => {
  const text = 'blah ```json\n{"pass": false}\n``` more\n```json\n{"pass": true, "issues": []}\n```';
  assert.deepEqual(extractJson(text), { pass: true, issues: [] });
  assert.deepEqual(extractJson('verdict: {"pass": false}'), { pass: false });
  assert.equal(extractJson("no json here"), undefined);
});

test("child args put the prompt after -- and pass model and tools", () => {
  const args = buildChildArgs({ sessionPath: "/tmp/s.jsonl", model: "demo/model", tools: ["read", "grep"], prompt: "--looks-like-a-flag" });
  assert.deepEqual(args.slice(-2), ["--", "--looks-like-a-flag"]);
  assert.ok(args.includes("--no-approve"));
  assert.deepEqual(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2), ["--tools", "read,grep"]);
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), ["--model", "demo/model"]);
});
