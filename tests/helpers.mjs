import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const FAKE_PI = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
export const PASS = '```json\n{"pass": true, "criteria": [{"criterion": "greets", "met": true}], "issues": []}\n```';
export const FAIL = '```json\n{"pass": false, "criteria": [{"criterion": "greets", "met": false, "evidence": "wrong text"}], "issues": []}\n```';

const { runChild } = await import("../src/child.ts");

/** A throwaway git repo (demo-app), factory state dir, and fake-pi script. */
export function sandbox(script = {}, { factory } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "factory-test-")));
  process.env.PI_FACTORY_DIR = path.join(dir, "state");
  process.env.PI_AGENT_DIR = path.join(dir, "agent");
  const repo = path.join(dir, "demo-app");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "demo@example.com");
  git("config", "user.name", "demo");
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  if (factory) writeTree(path.join(repo, ".factory"), factory);
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const scriptPath = path.join(dir, "script.json");
  fs.writeFileSync(scriptPath, JSON.stringify(script));
  process.env.FAKE_PI_SCRIPT = scriptPath;
  const calls = () => (fs.existsSync(`${scriptPath}.log`) ? fs.readFileSync(`${scriptPath}.log`, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const deps = { runChild: (options) => runChild({ ...options, piCommand: FAKE_PI }) };
  return { dir, repo, git, calls, deps };
}

/** Write { "a/b.txt": "content" } under root. */
export function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}
