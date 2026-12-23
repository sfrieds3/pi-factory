import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { listJobs } from "../src/store.ts";

const requireFromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { createJiti } = requireFromPi("jiti");
const extension = await createJiti(import.meta.url).import("../extensions/factory.ts");
delete process.env.PI_FACTORY_CHILD;

function harness({ edits = [], choices = [], complete, backlog, consent = [], child = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "factory-ext-")));
  process.env.PI_FACTORY_DIR = path.join(dir, "state");
  process.env.PI_AGENT_DIR = path.join(dir, "agent");
  const repo = path.join(dir, "demo-app");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.email=demo@example.com", "-c", "user.name=demo", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), data);
  };
  const commit = () => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", "demo"); return git("rev-parse", "HEAD"); };
  const requireTitlePattern = () => {
    const config = path.join(repo, ".factory/factory.yaml");
    write(".factory/factory.yaml", fs.readFileSync(config, "utf8").replace("spec:\n", "spec:\n  titlePattern: '^feat: '\n"));
  };
  git("init", "-q", "-b", "main");
  const manifest = (name) => write("package.json", JSON.stringify({ packageManager: "pnpm@12.0.0", scripts: { "test:noop": "echo done", "test:alias": "pnpm test:noop", [name]: "node --test tests/greet.test.mjs" } }));
  manifest("test:greeting");
  write("tests/greet.test.mjs", "// demo tests\n");
  commit();
  const tools = [];
  const commands = new Map();
  const notifications = [];
  const handlers = new Map();
  const reviews = [];
  const confirms = [];
  const modelCalls = [];
  const jobs = () => listJobs({ repo });
  const pi = {
    on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool(definition) { tools.push(definition); },
    registerCommand(name, definition) { commands.set(name, definition); },
    sendMessage(_message, options) { assert.equal(options.triggerTurn, false); },
    async exec(command, args, options) {
      assert.equal(command, "tdo");
      assert.equal(options.cwd, repo);
      assert.ok(backlog, "no real backlog access");
      return { code: 0, stderr: "", stdout: JSON.stringify(backlog(args)) };
    },
  };
  const ctx = {
    cwd: repo,
    hasUI: true,
    // Request properties are recorded here and asserted after the command returns, outside completeSpec's error handling.
    ...(complete ? { model: { provider: "demo", id: "demo-model" }, modelRegistry: { streamSimple(_model, context, options) {
      const input = JSON.parse(context.messages[0].content);
      modelCalls.push({ context, options, input });
      return { async result() {
        const output = await complete(input);
        return { stopReason: "stop", content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }] };
      } };
    } } } : {}),
    ui: {
      notify(message, level) { notifications.push({ message, level }); },
      setStatus() {},
      async editor(_title, prefill) {
        const edit = edits.shift();
        return typeof edit === "function" ? edit(prefill) : edit;
      },
      async confirm(title, message) {
        confirms.push({ title, message });
        if (title !== "Use model completion?") return true;
        const answer = consent.shift();
        return typeof answer === "function" ? answer(message) : answer ?? true;
      },
      async select(text, options) {
        reviews.push({ text, options });
        const choice = choices.shift();
        return typeof choice === "function" ? choice({ text, options, jobs }) : choice;
      },
    },
  };
  const inheritedChild = process.env.PI_FACTORY_CHILD;
  if (child) process.env.PI_FACTORY_CHILD = "1";
  else delete process.env.PI_FACTORY_CHILD;
  try {
    extension.default(pi);
  } finally {
    if (inheritedChild === undefined) delete process.env.PI_FACTORY_CHILD;
    else process.env.PI_FACTORY_CHILD = inheritedChild;
  }
  const emit = async (name, event) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); return event; };
  /** Every model request must be tool-free and uncached; returns the recorded requests. */
  const requests = (count) => {
    assert.equal(modelCalls.length, count, `expected ${count} model request(s)`);
    for (const { context, options } of modelCalls) {
      assert.equal(context.tools, undefined);
      assert.equal(options.cacheRetention, "none");
      assert.match(context.systemPrompt, /observable acceptance/);
    }
    return modelCalls.map((call) => call.input);
  };
  return { repo, tools, commands, notifications, ctx, emit, reviews, confirms, requests, jobs, git, commit, write, manifest, requireTitlePattern, run: (args) => commands.get("factory").handler(args, ctx) };
}

const APPROVE = "Approve and queue";
const EDIT = "Edit and review again";
const SAVE = "Save as needs-spec";
const DECLINE = "Decline completion (save original as needs-spec)";
const GOAL = "Create greet.txt with a friendly greeting for the demo app.";
const READY = `title: Add greeting\nverify: grep -q hello greet.txt\n---\n${GOAL}\n\n## Acceptance\n- greet.txt contains hello\n`;
const completion = (overrides = {}) => ({ title: "feat: Add greeting", goal: GOAL, acceptance: ["greet.txt contains hello"], verify: ["pnpm test:greeting"], assumptions: ["Use hello as the greeting text."], missing: [], ...overrides });

test("registers /factory and the factory_enqueue tool", () => {
  const h = harness();
  assert.ok(h.commands.has("factory"));
  assert.deepEqual(h.tools.map((tool) => tool.name), ["factory_enqueue"]);
});

test("does nothing inside a factory child", () => {
  const h = harness({ child: true });
  assert.equal(h.commands.size, 0);
  assert.equal(h.tools.length, 0);
});

test("/factory add reviews a complete editor spec before queueing; it does not execute", async () => {
  // Independent markers: either command running on its own during review is observable.
  const h = harness({ edits: [READY.replace("---", "setup: touch setup-ran\n---").replace("grep -q hello greet.txt", "touch verify-ran")], choices: [({ text, jobs }) => {
    assert.deepEqual(jobs(), []);
    assert.match(text, /verify: touch verify-ran\nsetup: touch setup-ran[\s\S]*greet.txt contains hello/);
    return APPROVE;
  }], complete: () => assert.fail("a complete spec does not use the model") });
  const command = h.commands.get("factory");
  await command.handler("add", h.ctx);
  assert.match(h.notifications.at(-1).message, /^Queued /);
  await command.handler("list", h.ctx);
  assert.match(h.notifications.at(-1).message, /queued\s+\S+\s+Add greeting/);
  assert.equal(h.jobs()[0].result.baseCommit, h.git("rev-parse", "HEAD"));
  for (const file of ["setup-ran", "verify-ran", ".worktrees"]) assert.ok(!fs.existsSync(path.join(h.repo, file)), file);
  h.requests(0);
  assert.deepEqual(h.confirms, [], "a complete spec does not ask to use the model");
});

test("tdo import completes against the selected base, preserves provenance and allows edits", async () => {
  const h = harness({
    edits: [(text) => text.replace("---", "base: demo-base\npipeline: careful\npaths: greet.txt\nsetup: touch demo-setup\nmaxCostUsd: 2\n---"), (text) => text.replace("greet.txt contains hello", "greet.txt contains hello on its first line")],
    choices: ["#42 Add greeting", EDIT, APPROVE],
    backlog: (args) => {
      if (args[0] === "ls") return [{ id: 42, title: "Add greeting", status: "open" }];
      assert.deepEqual(args, ["show", "42", "--json"]);
      return { id: 42, title: "Add greeting", body: GOAL, fileRef: "tests/greet.test.mjs:1", notes: [{ text: "Keep existing greetings unchanged." }] };
    },
    complete: (input) => {
      assert.equal(input.titlePattern, "^feat: ");
      assert.deepEqual(input.required, ["goal", "acceptance", "verify"]);
      assert.deepEqual(input.repair, ["title", "acceptance", "verify"]);
      assert.deepEqual(input.allowedChecks, ["pnpm test:greeting"]);
      assert.match(input.evidence["tests/greet.test.mjs"], /base test context/);
      return completion();
    },
  });
  h.write("tests/greet.test.mjs", "// base test context\n");
  const base = h.commit();
  h.git("branch", "demo-base", base);
  h.manifest("test:main-only");
  h.write("tests/greet.test.mjs", "// main test context\n");
  h.commit();
  h.manifest("test:untracked-change");
  await h.run("init");
  h.requireTitlePattern();
  await h.run("from-tdo");
  const [job] = h.jobs();
  assert.ok(job, JSON.stringify(h.notifications));
  assert.equal(job.status, "queued");
  assert.deepEqual(job.source, { type: "tdo", ref: "42", fileRef: "tests/greet.test.mjs:1" });
  assert.match(job.review.original.goal, /Keep existing greetings unchanged/);
  assert.equal(job.review.original.title, "Add greeting");
  assert.equal(job.result.baseCommit, base);
  assert.deepEqual(job.spec, { ...job.review.original, title: "feat: Add greeting", acceptance: ["greet.txt contains hello on its first line"], verify: ["pnpm test:greeting"] });
  assert.match(h.reviews.at(-1).text, /Assumptions:\n- Use hello as the greeting text/);
  assert.match(h.reviews.at(-1).text, /setup: touch demo-setup/);
  const [input] = h.requests(1);
  // Only the requested work and approved bounded evidence go to the provider.
  assert.deepEqual(Object.keys(input.draft).sort(), ["acceptance", "goal", "title", "verify"]);
  assert.equal(input.source, undefined);
  assert.equal(input.baseCommit, undefined);
  assert.doesNotMatch(JSON.stringify(input), /demo-setup|demo-base|careful|maxCostUsd/);
  assert.deepEqual(Object.keys(input.evidence), ["tests/greet.test.mjs"]);
  assert.equal(h.confirms.filter((item) => item.title === "Use model completion?").length, 1);
  assert.match(h.confirms[0].message, /demo\/demo-model[\s\S]*active model provider[\s\S]*tdo item's body[\s\S]*tests\/greet\.test\.mjs[\s\S]*does not send setup commands/);
});

test("declining completion saves the original; /factory edit can recover it", async () => {
  const h = harness({ edits: ["title: Add greeting", READY], choices: [DECLINE], complete: () => completion() });
  await h.run("add");
  const [job] = h.jobs();
  assert.equal(job.status, "needs-spec");
  assert.deepEqual(job.spec, job.review.original);
  assert.deepEqual(job.spec.verify, []);
  assert.match(job.problems.join("\n"), /declined/);
  await h.run(`edit ${job.id}`);
  assert.equal(h.jobs()[0].status, "queued");
});

for (const [name, edits, choices] of [
  ["editor cancellation", [], []], ["review cancellation", [READY], []], ["discard", [READY], ["Discard"]], ["edit cancellation", [READY], [EDIT]],
]) test(`${name} does not save or queue a job`, async () => {
  const h = harness({ edits, choices });
  await h.run("add");
  assert.deepEqual(h.jobs(), []);
  assert.equal(h.notifications.at(-1).message, "Cancelled.");
});

for (const [name, complete, blocker, calls] of [
  ["no active model", undefined, /unavailable/, 0],
  ["malformed output", () => "not json", /invalid output/, 1],
  ["unauthorized field", () => ({ ...completion(), base: "elsewhere" }), /invalid output/, 1],
  ["invented check", () => completion({ verify: ["pnpm test:invented"] }), /not found on this base/, 1],
  ["no-op check", () => completion({ verify: ["true"] }), /not found on this base/, 1],
  ["missing information", () => completion({ missing: ["Which file should change?"] }), /Which file should change/, 1],
]) test(`${name} permits saving but not approval`, async () => {
  const h = harness({ edits: ["title: Add greeting"], choices: [SAVE], complete });
  await h.run("add");
  assert.ok(!h.reviews[0].options.includes(APPROVE));
  assert.match(h.reviews[0].text, blocker);
  assert.equal(h.jobs()[0].status, "needs-spec");
  assert.equal(h.jobs()[0].result.baseCommit, undefined);
  h.requests(calls);
});

test("declining model use sends nothing and continues with manual review", async () => {
  const h = harness({ edits: ["title: Add greeting", READY], choices: [EDIT, APPROVE], consent: [false], complete: () => assert.fail("declined consent must not reach the model") });
  await h.run("add");
  h.requests(0);
  assert.match(h.reviews[0].text, /Model completion was not used/);
  assert.ok(!h.reviews[0].options.includes(APPROVE));
  assert.equal(h.jobs()[0].status, "queued");
});

test("open questions stay blocking across unrelated edits until a fresh review or explicit resolution", async () => {
  const outputs = [completion({ missing: ["Which file should change?"] }), completion({ missing: ["Which file should change?"] }), completion({ missing: [] })];
  const h = harness({
    edits: ["title: Add greeting", (text) => text.replace("verify: pnpm test:greeting", "verify: pnpm test:greeting\nverify: grep -q hello greet.txt"), (text) => text.replace(GOAL, `${GOAL} Change greet.txt only.`)],
    choices: [EDIT, EDIT, APPROVE],
    consent: [true, true, true],
    complete: () => outputs.shift(),
  });
  await h.run("add");
  const [, recheck, fresh] = h.requests(3);
  // Unrelated edit: the question is re-sent and the model still lists it, so approval stays unavailable.
  assert.deepEqual(recheck.openQuestions, ["Which file should change?"]);
  assert.deepEqual(recheck.repair, []);
  assert.ok(!h.reviews[1].options.includes(APPROVE));
  assert.match(h.reviews[1].text, /Which file should change/);
  // A fresh review confirms the answer, and only then can the spec be approved.
  assert.deepEqual(fresh.openQuestions, ["Which file should change?"]);
  assert.ok(h.reviews[2].options.includes(APPROVE));
  assert.equal(h.jobs()[0].status, "queued");
});

test("declining a re-check keeps open questions blocking; marking them resolved records the decision", async () => {
  const h = harness({
    edits: ["title: Add greeting", (text) => text.replace("verify: pnpm test:greeting", "verify: grep -q hello greet.txt")],
    choices: [EDIT, (review) => { assert.ok(!review.options.includes(APPROVE)); assert.match(review.text, /Which file should change/); return "Mark open questions resolved"; }, APPROVE],
    consent: [true, false],
    complete: () => completion({ missing: ["Which file should change?"] }),
  });
  await h.run("add");
  h.requests(1);
  const [job] = h.jobs();
  assert.equal(job.status, "queued");
  assert.match(job.review.assumptions.join("\n"), /Resolved by the requester: Which file should change/);
});

test("a failed completion can be repaired manually; final edits are validated", async () => {
  const invalid = READY.replace("---", "paths: ../outside\npipeline: constructor\nbase: missing\n---");
  const h = harness({ edits: ["title: Add greeting", invalid, READY], choices: [EDIT, EDIT, APPROVE], complete: () => { throw new Error("offline"); } });
  await h.run("add");
  assert.ok(!h.reviews[1].options.includes(APPROVE));
  assert.match(h.reviews[1].text, /repo-relative[\s\S]*Pipeline "constructor" is not defined[\s\S]*Base ref "missing"/);
  assert.equal(h.jobs()[0].status, "queued");
});

test("no tracked context allows manual review but skips the model", async () => {
  const h = harness({ edits: ["title: Add greeting", READY], choices: [EDIT, APPROVE], complete: () => assert.fail("missing context must skip the model") });
  h.git("rm", "package.json");
  h.commit();
  await h.run("add");
  assert.match(h.reviews[0].text, /No bounded project context/);
  assert.ok(!h.reviews[0].options.includes(APPROVE));
  assert.equal(h.jobs()[0].status, "queued");
});

test("changing base in the editor replaces a generated check with one from the new base", async () => {
  const h = harness({
    edits: ["title: Add greeting", (text) => text.replace("---", "base: demo-base\n---")],
    choices: [EDIT, APPROVE],
    complete: ({ allowedChecks }) => completion({ verify: allowedChecks }),
  });
  h.git("branch", "demo-base");
  h.manifest("test:main-only");
  h.write(".github/workflows/ci.yml", "jobs:\n  test:\n    steps:\n      - run: pnpm test:main-only\n      - run: pnpm test:invented\n");
  h.commit();
  await h.run("add");
  assert.match(h.reviews[0].text, /verify: pnpm test:main-only/);
  assert.doesNotMatch(h.reviews[0].text, /test:invented/);
  assert.doesNotMatch(h.reviews[1].text, /test:main-only/);
  assert.deepEqual(h.jobs()[0].spec.verify, ["pnpm test:greeting"]);
});

test("a changed base or changed title rule requires new approval", async () => {
  const h = harness({ edits: [READY, READY.replace("Add greeting", "feat: Add greeting")], choices: [() => {
    h.commit();
    return APPROVE;
  }, () => {
    h.requireTitlePattern();
    return APPROVE;
  }, EDIT, APPROVE] });
  await h.run("init");
  await h.run("add");
  assert.equal(h.reviews.length, 4);
  assert.notEqual(h.reviews[0].text, h.reviews[1].text);
  assert.ok(!h.reviews[2].options.includes(APPROVE));
  assert.equal(h.jobs()[0].spec.title, "feat: Add greeting");
});

test("the tool parks a vague spec as needs-spec", async () => {
  const h = harness();
  const result = await h.tools[0].execute("call-1", { title: "make it better", goal: "", acceptance: [], verify: [] }, undefined, undefined, h.ctx);
  assert.equal(result.details.status, "needs-spec");
  assert.match(result.content[0].text, /needs-spec/);
});

test("/factory check describes the built-in default and /factory init creates .factory/", async () => {
  const h = harness();
  const command = h.commands.get("factory");
  await command.handler("check", h.ctx);
  assert.match(h.notifications.at(-1).message, /built-in default[\s\S]*pipeline default \(default\)[\s\S]*review: agent reviewer \(verdict\)/);
  await command.handler("init", h.ctx);
  assert.ok(fs.existsSync(path.join(h.repo, ".factory", "factory.yaml")));
  await command.handler("check", h.ctx);
  assert.match(h.notifications.at(-1).message, /trusted: no/);
});

test("completions list subcommands", () => {
  const h = harness();
  assert.deepEqual(h.commands.get("factory").getArgumentCompletions("dr").map((item) => item.value), ["drain"]);
});

test("the prompt hint appears only when the repo has its own .factory/", async () => {
  const h = harness();
  const prompt = () => h.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
  assert.equal((await prompt()).systemPromptOptions.sections.pi_factory, undefined);
  await h.commands.get("factory").handler("init", h.ctx);
  await h.emit("session_start", {});
  const hint = (await prompt()).systemPromptOptions.sections.pi_factory;
  assert.match(hint, /pi-factory definition at .*\.factory/);
  assert.match(hint, /factory_enqueue/);
  assert.match(hint, /default \(Build, check scope/);
});

test("the TUI review is a bounded, scrollable pane whose actions stay visible", async () => {
  const h = harness({ edits: [READY], choices: [] });
  let pane;
  h.ctx.mode = "tui";
  h.ctx.ui.custom = async (factory, options) => {
    assert.equal(options.blocked.kind, "question");
    assert.equal(options.overlay, true, "fullscreen clips custom components rendered inside the editor dock");
    const keys = { up: "U", down: "D", pageUp: "PU", pageDown: "PD", confirm: "C", cancel: "X" };
    const keybindings = { matches: (data, id) => keys[id.split(".").at(-1)] === data };
    return new Promise((resolve) => {
      pane = factory({ terminal: { rows: 20 }, requestRender() {} }, { fg: (_color, text) => text }, keybindings, resolve);
      const actions = [EDIT, APPROVE, SAVE, "Discard"];
      const first = pane.render(60);
      assert.ok(first.length <= 17, `pane height ${first.length}`);
      assert.deepEqual(first.slice(-actions.length).map((line) => line.trim().replace(/^> /, "")), actions);
      assert.match(first.join("\n"), /lines 1-\d+ of \d+/);
      pane.handleInput("PD");
      const scrolled = pane.render(60);
      assert.notDeepEqual(scrolled.slice(0, 3), first.slice(0, 3));
      assert.deepEqual(scrolled.slice(-actions.length), first.slice(-actions.length));
      for (let i = 0; i < 50; i++) pane.handleMouse({ type: "wheel", wheelDelta: 3 });
      assert.match(pane.render(60).join("\n"), /Unresolved|Assumptions/);
      pane.handleInput("D");
      pane.handleInput("C");
    });
  };
  h.ctx.ui.notify = (message) => h.notifications.push({ message });
  // A long goal forces scrolling.
  h.ctx.ui.editor = async () => READY.replace(GOAL, Array.from({ length: 40 }, (_, i) => `${GOAL} Detail ${i}.`).join("\n"));
  await h.run("add");
  assert.ok(pane);
  assert.match(h.notifications.at(-1).message, /^Queued /);
});

test("TUI consent stays visible and Enter defaults to no model request", async () => {
  const h = harness({ edits: [READY.replace(/^verify:.*\n/m, "")], complete: () => assert.fail("manual choice must not call the model") });
  h.ctx.mode = "tui";
  const dialogs = [];
  h.ctx.ui.custom = (factory, options) => new Promise((resolve) => {
    dialogs.push(options.blocked.kind);
    assert.equal(options.overlay, true);
    const pane = factory({ terminal: { rows: 10 }, requestRender() {} }, { fg: (_color, text) => text }, { matches: (data, id) => id === data }, resolve);
    if (options.blocked.kind === "permission") {
      assert.deepEqual(pane.render(60).slice(-2), ["> Continue manually", "  Use model completion"]);
      pane.handleInput("tui.select.confirm");
    } else {
      pane.handleInput("tui.select.cancel");
    }
  });
  await h.run("add");
  assert.deepEqual(dialogs, ["permission", "question"]);
  h.requests(0);
});
