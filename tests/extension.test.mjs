import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const requireFromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { createJiti } = requireFromPi("jiti");
const extension = await createJiti(import.meta.url).import("../extensions/factory.ts");

function harness({ editorText, child = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "factory-ext-")));
  process.env.PI_FACTORY_DIR = path.join(dir, "state");
  process.env.PI_AGENT_DIR = path.join(dir, "agent");
  const repo = path.join(dir, "demo-app");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.email=demo@example.com", "-c", "user.name=demo", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  const tools = [];
  const commands = new Map();
  const notifications = [];
  const handlers = new Map();
  const pi = {
    on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool(definition) { tools.push(definition); },
    registerCommand(name, definition) { commands.set(name, definition); },
    sendMessage() {},
  };
  const ctx = {
    cwd: repo,
    hasUI: true,
    ui: {
      notify(message, level) { notifications.push({ message, level }); },
      setStatus() {},
      async editor() { return editorText; },
      async confirm() { return true; },
      async select() { return undefined; },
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
  return { repo, tools, commands, notifications, ctx, emit };
}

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

test("/factory add queues an editor spec and /factory list shows it", async () => {
  const h = harness({ editorText: "title: Add greeting\nverify: true\n---\nCreate greet.txt with a friendly greeting for the demo app.\n\n## Acceptance\n- greet.txt exists\n" });
  const command = h.commands.get("factory");
  await command.handler("add", h.ctx);
  assert.match(h.notifications.at(-1).message, /^Queued /);
  await command.handler("list", h.ctx);
  assert.match(h.notifications.at(-1).message, /queued\s+\S+\s+Add greeting/);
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
