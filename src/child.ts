/**
 * Runs one headless child Pi (`pi --mode json`) in a worktree and watches its event stream: it sums model cost as
 * assistant messages finish, stops the child when the job's budget or time limit is hit, and returns the final
 * assistant text. Children run with pushes disabled (see noPushEnv) and with PI_FACTORY_CHILD set, which keeps this
 * extension from loading inside them.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { noPushEnv } from "./git.ts";

export type ChildOptions = {
  cwd: string;
  prompt: string;
  sessionPath: string;
  logPath: string;
  model?: string;
  thinking?: string;
  /** Tool allowlist; omitted means Pi's defaults. */
  tools?: string[];
  /** Further CLI flags, e.g. the worker's skills and instructions (see workerArgs). */
  extraArgs?: string[];
  /** Stop the child once this much has been spent (USD). */
  maxCostUsd?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
  /** Override for tests. */
  piCommand?: string;
};

export type ChildResult = {
  ok: boolean;
  text: string;
  costUsd: number;
  turns: number;
  /** Why the child stopped early, when it did. */
  stopped?: "budget" | "timeout" | "aborted" | "error";
  error?: string;
  /** provider/model of the assistant messages actually produced, in order of first use. */
  models: string[];
};

export function buildChildArgs(options: Pick<ChildOptions, "sessionPath" | "model" | "thinking" | "tools" | "prompt" | "extraArgs">): string[] {
  const args = ["--mode", "json", "--session", options.sessionPath, "--no-approve"];
  if (options.model) args.push("--model", options.model);
  if (options.thinking) args.push("--thinking", options.thinking);
  if (options.tools?.length) args.push("--tools", options.tools.join(","));
  args.push(...(options.extraArgs ?? []));
  args.push("--", options.prompt);
  return args;
}

type Message = { role?: string; content?: unknown; usage?: { cost?: { total?: number } }; stopReason?: string; errorMessage?: string };

function messageText(message: Message | undefined): string {
  if (!message || !Array.isArray(message.content)) return typeof message?.content === "string" ? message.content : "";
  return message.content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("");
}

function describeTool(record: Record<string, any>): string {
  const args = record.args ?? {};
  const detail = typeof args.command === "string" ? args.command : typeof args.path === "string" ? args.path : "";
  return `${record.toolName}${detail ? ` ${detail.replace(/\s+/g, " ").slice(0, 80)}` : ""}`;
}

export function runChild(options: ChildOptions): Promise<ChildResult> {
  fs.mkdirSync(path.dirname(options.sessionPath), { recursive: true });
  fs.mkdirSync(path.dirname(options.logPath), { recursive: true });
  const log = fs.createWriteStream(options.logPath, { flags: "a", mode: 0o600 });
  return new Promise((resolve) => {
    const child = spawn(options.piCommand ?? "pi", buildChildArgs(options), { cwd: options.cwd, env: noPushEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let costUsd = 0;
    let turns = 0;
    let lastText = "";
    const models: string[] = [];
    let lastError: string | undefined;
    let stopped: ChildResult["stopped"];
    let buffer = Buffer.alloc(0);
    let stderrTail = "";
    let settled = false;

    const stop = (reason: NonNullable<ChildResult["stopped"]>) => {
      if (stopped) return;
      stopped = reason;
      child.kill("SIGTERM");
      setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 5000).unref();
    };
    const timer = options.timeoutMs ? setTimeout(() => stop("timeout"), options.timeoutMs) : undefined;
    timer?.unref();
    const onAbort = () => stop("aborted");
    if (options.signal?.aborted) onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const handle = (record: Record<string, any>) => {
      if (record.type === "message_end" && record.message?.role === "assistant") {
        const message = record.message as Message;
        turns++;
        const cost = message.usage?.cost?.total;
        if (typeof cost === "number" && Number.isFinite(cost)) costUsd += cost;
        const text = messageText(message);
        if (text.trim()) lastText = text;
        const used = typeof (message as any).provider === "string" && typeof (message as any).model === "string" ? `${(message as any).provider}/${(message as any).model}` : undefined;
        if (used && !models.includes(used)) models.push(used);
        if (message.stopReason === "error") lastError = message.errorMessage || "model error";
        if (options.maxCostUsd && costUsd >= options.maxCostUsd) stop("budget");
      } else if (record.type === "tool_execution_start") {
        options.onProgress?.(describeTool(record));
      }
    };

    // JSONL framed on LF only (Pi's JSON mode allows U+2028 inside strings, so readline is unsuitable).
    child.stdout.on("data", (chunk: Buffer) => {
      log.write(chunk);
      buffer = Buffer.concat([buffer, chunk]);
      let index: number;
      while ((index = buffer.indexOf(0x0a)) !== -1) {
        const line = buffer.subarray(0, index).toString("utf8").replace(/\r$/, "");
        buffer = buffer.subarray(index + 1);
        if (!line.trim()) continue;
        try {
          handle(JSON.parse(line));
        } catch {
          // non-JSON noise; it is still in the log
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
    });

    const finish = (code: number | null, spawnError?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      log.end();
      const error = spawnError?.message ?? (stopped ? undefined : code !== 0 ? `pi exited with code ${code}: ${stderrTail.trim().slice(-800)}` : lastError);
      resolve({ ok: !stopped && !error, text: lastText, costUsd, turns, models, ...(stopped ? { stopped } : error ? { stopped: "error" as const } : {}), ...(error ? { error } : {}) });
    };
    child.on("error", (error) => finish(null, error));
    child.on("close", (code) => finish(code));
  });
}

/** Pull the last fenced ```json block (or a bare trailing object) out of a reply. */
export function extractJson(text: string): unknown {
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  const candidates = fences.map((match) => match[1]).reverse();
  const brace = text.lastIndexOf("{");
  if (brace !== -1) candidates.push(text.slice(brace));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate.trim());
    } catch {
      // try the next one
    }
  }
  return undefined;
}
