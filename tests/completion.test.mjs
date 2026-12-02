import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { sandbox, writeTree } from "./helpers.mjs";

const { completeSpec } = await import("../src/completion.ts");
const { assessSpec } = await import("../src/factory.ts");
const { normalizeSpec } = await import("../src/spec.ts");

const GOAL = "Create greet.txt with a friendly greeting for the demo app.";

/** A demo repo with the given tracked files, and a completion that records what it was offered. */
async function propose(files, draft, output = {}) {
  const s = sandbox({});
  writeTree(s.repo, files);
  s.git("add", "-A");
  s.git("commit", "-q", "--allow-empty", "-m", "demo");
  const spec = normalizeSpec({ title: "Add greeting", goal: GOAL, acceptance: ["greet.txt contains hello"], ...draft });
  const requests = [];
  const result = await completeSpec(s.repo, spec, await assessSpec(s.repo, spec), {}, {
    consent: async () => true,
    complete: async (_system, input) => {
      const request = JSON.parse(input);
      requests.push(request);
      return JSON.stringify({ title: spec.title, goal: spec.goal, acceptance: spec.acceptance, verify: [], assumptions: [], missing: [], ...output(request) });
    },
  });
  return { result, requests };
}

const manifest = (extra) => JSON.stringify({ scripts: { test: "vitest run", lint: "eslint .", check: "npm lint" }, ...extra });

test("Bun projects get `bun run test` for a manifest script, never Bun's built-in runner", async () => {
  const { result, requests } = await propose({ "package.json": manifest({ packageManager: "bun@1.2.0" }), "README.md": "Run `bun test` before pushing.\n" }, {}, ({ allowedChecks }) => ({ verify: allowedChecks.slice(0, 1) }));
  assert.ok(requests[0].allowedChecks.includes("bun run test"), requests[0].allowedChecks.join(", "));
  assert.ok(!requests[0].allowedChecks.includes("bun test"));
  assert.deepEqual(result.blockers, []);
});

test("a check script that runs a custom script without `npm run` is not offered", async () => {
  const { requests } = await propose({ "package.json": manifest({ packageManager: "npm@10.0.0" }), "README.md": "`npm run check`\n" }, {}, ({ allowedChecks }) => ({ verify: allowedChecks.slice(0, 1) }));
  const checks = requests[0].allowedChecks;
  assert.ok(checks.includes("npm test") && checks.includes("npm run lint"), checks.join(", "));
  assert.ok(!checks.includes("npm run check"), "npm lint does not dispatch the lint script");
});

test("removing a placeholder keeps a meaningful existing check without a blocker when the repo suggests none", async () => {
  const { result, requests } = await propose({}, { verify: ["grep -q hello greet.txt", "true"] }, () => ({ verify: [] }));
  assert.equal(requests.length, 0, "dropping a placeholder needs no model request");
  assert.deepEqual(result.spec.verify, ["grep -q hello greet.txt"]);
  assert.deepEqual(result.blockers, []);
});

test("without any meaningful check or repo suggestion, completion still blocks", async () => {
  const { result } = await propose({ "README.md": "demo\n" }, { verify: ["true"] }, () => ({ verify: [] }));
  assert.match(result.blockers.join("\n"), /No tracked verification command/);
});

test("the request carries only the requested work, never setup or job settings", async () => {
  const { requests } = await propose({ "README.md": "demo\n", "AGENTS.md": "demo rules\n", "package.json": manifest({}) }, { setup: ["touch demo-setup"], paths: ["greet.txt"], maxCostUsd: 2, verify: ["true"] }, () => ({}));
  const [request] = requests;
  assert.deepEqual(Object.keys(request.draft).sort(), ["acceptance", "goal", "title", "verify"]);
  assert.doesNotMatch(JSON.stringify(request), /demo-setup|maxCostUsd|"paths"/);
  // Only verification needs repair, so no tracked prose is sent.
  assert.equal(request.evidence, undefined);
});

test("declined consent sends nothing", async () => {
  const s = sandbox({});
  fs.writeFileSync(path.join(s.repo, "package.json"), manifest({}));
  s.git("add", "-A");
  s.git("commit", "-q", "--allow-empty", "-m", "demo");
  const spec = normalizeSpec({ title: "Add greeting", goal: GOAL, acceptance: [] });
  const result = await completeSpec(s.repo, spec, await assessSpec(s.repo, spec), {}, { consent: async () => false, complete: async () => assert.fail("no request without consent") });
  assert.equal(result.requested, false);
  assert.match(result.blockers.join("\n"), /not used/);
});
