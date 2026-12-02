import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export type RunResult = { code: number; stdout: string; stderr: string; timedOut: boolean };

/** Run a program without a shell. Never throws on a nonzero exit; check `code`. */
export function run(command: string, args: string[], options: { cwd: string; timeoutMs?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal } ): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd: options.cwd, env: options.env ?? process.env, timeout: options.timeoutMs ?? 0, maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024, signal: options.signal, killSignal: "SIGTERM" }, (error, stdout, stderr) => {
      const err = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
      const code = !err ? 0 : typeof err.code === "number" ? err.code : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && typeof err.code !== "number" ? err.message : "")), timedOut: !!err?.killed && !!options.timeoutMs });
    });
  });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await run("git", args, { cwd });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

/** The main checkout for any path inside a repo or one of its worktrees. */
export async function mainCheckout(cwd: string): Promise<string> {
  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return fs.realpathSync(path.dirname(common));
}

export async function resolveCommit(repo: string, ref: string): Promise<string> {
  return git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
}

/** origin's default branch when known, otherwise the current HEAD. */
export async function defaultBase(repo: string): Promise<string> {
  const head = await run("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: repo });
  return head.code === 0 && head.stdout.trim() ? head.stdout.trim() : "HEAD";
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo })).code === 0;
}

export async function createWorktree(repo: string, branch: string, dir: string, baseCommit: string): Promise<void> {
  if (fs.existsSync(dir)) throw new Error(`Worktree directory already exists: ${dir}`);
  if (await branchExists(repo, branch)) throw new Error(`Branch already exists: ${branch}`);
  await git(repo, ["worktree", "add", "-b", branch, dir, baseCommit]);
}

export async function removeWorktree(repo: string, dir: string, branch?: string): Promise<void> {
  if (fs.existsSync(dir)) await git(repo, ["worktree", "remove", "--force", dir]);
  if (branch && (await branchExists(repo, branch))) await git(repo, ["branch", "-D", branch]);
}

/** Stage everything and commit when the tree is dirty. Returns the HEAD commit afterwards. */
export async function commitAll(worktree: string, message: string): Promise<string> {
  await git(worktree, ["add", "-A"]);
  const staged = await run("git", ["diff", "--cached", "--quiet"], { cwd: worktree });
  if (staged.code !== 0) await git(worktree, ["commit", "--no-verify", "-q", "-m", message]);
  return git(worktree, ["rev-parse", "HEAD"]);
}

export async function changedFiles(worktree: string, baseCommit: string): Promise<string[]> {
  const out = await git(worktree, ["diff", "--name-only", `${baseCommit}..HEAD`]);
  return out ? out.split("\n") : [];
}

export async function diffstat(worktree: string, baseCommit: string): Promise<string> {
  return git(worktree, ["diff", "--stat", `${baseCommit}..HEAD`]);
}

export async function diffText(worktree: string, baseCommit: string, maxBytes = 200_000): Promise<string> {
  const out = await git(worktree, ["diff", `${baseCommit}..HEAD`]);
  return out.length > maxBytes ? `${out.slice(0, maxBytes)}\n… diff truncated at ${maxBytes} bytes; read the files for the rest.` : out;
}

/** Files outside every scope entry; an empty scope allows everything. */
export function outOfScope(files: string[], scope: string[]): string[] {
  if (!scope.length) return [];
  const prefixes = scope.map((entry) => entry.replace(/^\.\//, "").replace(/\/+$/, ""));
  return files.filter((file) => !prefixes.some((prefix) => prefix === "" || prefix === "." || file === prefix || file.startsWith(`${prefix}/`)));
}

/**
 * Environment for factory children: pushes to any remote fail, because `pushInsteadOf` rewrites every push URL to a
 * transport git does not have. Fetches still work. Nothing a child does can leave the machine through git.
 */
export function noPushEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const count = Number.parseInt(base.GIT_CONFIG_COUNT || "0", 10) || 0;
  return {
    ...base,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: "url.factory-push-disabled://.pushInsteadOf",
    [`GIT_CONFIG_VALUE_${count}`]: "",
    PI_FACTORY_CHILD: "1",
  };
}
