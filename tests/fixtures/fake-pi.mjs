#!/usr/bin/env node
// Stand-in for `pi --mode json`: behavior comes from FAKE_PI_SCRIPT (a JSON file of steps keyed by role).
import * as fs from "node:fs";
const args = process.argv.slice(2);
const prompt = args[args.indexOf("--") + 1] ?? "";
// Role: an explicit "ROLE: name" marker in the prompt, else review/fix/build from the default prompts.
const marker = /ROLE: (\w+)/.exec(prompt)?.[1];
const role = marker ?? (prompt.includes("## Verdict format") ? "review" : /fix run \d/.test(prompt) ? "fix" : "build");
const script = JSON.parse(fs.readFileSync(process.env.FAKE_PI_SCRIPT, "utf8"));
const counterFile = `${process.env.FAKE_PI_SCRIPT}.${role}.count`;
const n = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) : 0;
fs.writeFileSync(counterFile, String(n + 1));
const steps = script[role] ?? script.build;
const step = steps[Math.min(n, steps.length - 1)];
// The child guard is appended after inherited Git config, which may already include a push guard.
const push = process.env[`GIT_CONFIG_KEY_${Number(process.env.GIT_CONFIG_COUNT ?? 0) - 1}`];
fs.appendFileSync(`${process.env.FAKE_PI_SCRIPT}.log`, JSON.stringify({ role, args, prompt, cwd: process.cwd(), push }) + "\n");
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\n");
emit({ type: "session", version: 3 });
for (const [file, content] of Object.entries(step.write ?? {})) fs.writeFileSync(file, content);
if (step.toolCall) emit({ type: "tool_execution_start", toolName: "bash", args: { command: step.toolCall } });
for (const cost of step.costs ?? [0.01]) {
  const [provider, model] = (step.model ?? "demo/model").split("/");
  emit({ type: "message_end", message: { role: "assistant", provider, model, content: [{ type: "text", text: step.text ?? "done" }], usage: { cost: { total: cost } }, stopReason: "stop" } });
  if (step.slow) await new Promise((r) => setTimeout(r, step.slow));
}
process.exit(step.exit ?? 0);
