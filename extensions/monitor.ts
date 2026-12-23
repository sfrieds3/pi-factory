import * as fs from "node:fs";
import type { TUI } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { loadDefinition, type FactoryDefinition } from "../src/definition.ts";
import { approve, cancel, retry } from "../src/factory.ts";
import { effectiveLimits, type EffectiveLimits } from "../src/limits.ts";
import { TERMINAL_STATUSES, type Job, type JobStatus } from "../src/spec.ts";
import { costToday, eventLogPath, listJobs, loadJob } from "../src/store.ts";

export const STATUS_ORDER: readonly JobStatus[] = ["running", "waiting", "queued", "needs-spec", "ready", "failed", "cancelled"];
const TAIL_BYTES = 64 * 1024;
const TAIL_LINES = 12;
type Run = { step: string; number: number };
type Tail = { lines: string[]; latestTool?: string };

/** Read one bounded snapshot, ignoring incomplete records at either end of it. */
function readTail(file: string): Tail | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return undefined;
    // Keep the byte before the window to tell whether its first record is truncated.
    const start = Math.max(0, stat.size - TAIL_BYTES - 1);
    const buffer = Buffer.alloc(stat.size - start);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    const offset = start && buffer[0] === 0x0a ? 1 : 0;
    const records = buffer.subarray(offset, bytes).toString("utf8").split("\n");
    if (start && !offset) records.shift();
    records.pop();
    const tail: Tail = { lines: [] };
    for (const line of records) {
      try {
        const event = JSON.parse(line);
        if (typeof event?.type !== "string") continue;
        if (event.type === "tool_execution_start" && typeof event.toolName === "string") tail.latestTool = event.toolName;
        tail.lines.push(line.slice(0, 500));
      } catch {
        // Non-JSON stdout or an incomplete event; keep the rest of the log visible.
      }
    }
    tail.lines = tail.lines.slice(-TAIL_LINES);
    return tail;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function exists(target: string | undefined, kind: "file" | "directory"): target is string {
  if (!target) return false;
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  return kind === "file" ? stat?.isFile() === true : stat?.isDirectory() === true;
}

function targetFor(key: string, job: Job): string | undefined {
  const { briefPath, worktree, prUrl } = job.result;
  try {
    if (key === "b") return exists(briefPath, "file") ? briefPath : undefined;
    if (key === "w") return exists(worktree, "directory") ? worktree : undefined;
    if (key === "p" && prUrl && ["http:", "https:"].includes(new URL(prUrl).protocol)) return prUrl;
  } catch {
    // A target may disappear or be inaccessible between refreshes.
  }
  return undefined;
}

function disabled(key: string, job: Job, definition: FactoryDefinition | undefined): string | undefined {
  if (key === "a" || key === "r") {
    if (job.status !== "waiting") return "not waiting";
    if (definition?.pipelines[job.progress.pipeline]?.steps[job.progress.step ?? ""]?.type !== "gate") return "no matching gate";
  }
  if (key === "t") {
    if (job.status !== "failed" && job.status !== "cancelled") return "not failed/cancelled";
    if (job.problems.length) return "spec needs editing";
  }
  if (key === "c" && TERMINAL_STATUSES.includes(job.status)) return `already ${job.status}`;
  return undefined;
}

const money = (value: number) => `$${value.toFixed(2)}`;

function elapsed(job: Job, now: Date): string {
  const end = TERMINAL_STATUSES.includes(job.status) ? Date.parse(job.history.findLast((event) => event.status === job.status)?.at ?? job.updatedAt) : now.getTime();
  const seconds = Math.max(0, Math.floor((end - Date.parse(job.createdAt)) / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

type MonitorOptions = {
  repo: string;
  tui: TUI;
  done: () => void;
  drainLimits: () => EffectiveLimits | undefined;
  openTarget: (target: string) => Promise<void>;
};

export function createMonitor({ repo, tui, done, drainLimits, openTarget }: MonitorOptions) {
  let definition: FactoryDefinition | undefined;
  try { definition = loadDefinition(repo); } catch { /* Jobs are still inspectable with an invalid definition. */ }
  let jobs: Job[] = [];
  let job: Job | undefined;
  let runs: Run[] = [];
  let selectedRun: Run | undefined;
  let activeTool: string | undefined;
  let logAvailable = false;
  let tail: Tail | undefined;
  let tailing = false;
  let historyOffset = 0;
  let confirmId: string | undefined;
  let message = "";
  let closed = false;
  let now: Date;
  let spent = 0;
  let limits: EffectiveLimits | undefined;
  let targets: Record<string, string | undefined> = {};

  function refresh(jobId = job?.id) {
    now = new Date();
    jobs = listJobs({ repo }).sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status));
    spent = costToday(now);
    limits = drainLimits() ?? (definition && effectiveLimits(definition));
    const nextJob = jobs.find((entry) => entry.id === jobId) ?? jobs[0];
    if (nextJob?.id !== job?.id) {
      selectedRun = undefined;
      historyOffset = 0;
    }
    job = nextJob;
    runs = Object.entries(job?.progress.stepRuns ?? {}).flatMap(([step, count]) => Array.from({ length: count }, (_, i) => ({ step, number: i + 1 })));
    const current = runs.find((run) => run.step === job?.progress.step && run.number === job?.progress.stepRuns[run.step]);
    selectedRun = runs.find((run) => run.step === selectedRun?.step && run.number === selectedRun?.number) ?? current ?? runs.at(-1);
    activeTool = undefined;
    logAvailable = false;
    tail = undefined;
    targets = {};
    if (!job) return;
    // The last step can still be marked running while the pipeline writes its brief.
    const finishing = /: (pass|fail|error) → done(?: |$)/.test(job.history.at(-1)?.note ?? "");
    const activePath = job.status === "running" && current && !finishing
      ? eventLogPath(job, current.step, current.number) : undefined;
    const active = activePath ? readTail(activePath) : undefined;
    activeTool = active?.latestTool;
    if (selectedRun) {
      const file = eventLogPath(job, selectedRun.step, selectedRun.number);
      if (file === activePath) {
        logAvailable = !!active;
        if (tailing) tail = active;
      } else if (tailing) {
        tail = readTail(file);
        logAvailable = !!tail;
      } else {
        try { logAvailable = exists(file, "file"); } catch { /* unavailable */ }
      }
    }
    targets = Object.fromEntries(["b", "w", "p"].map((key) => [key, targetFor(key, job!)]));
  }

  refresh();
  const timer = setInterval(() => { refresh(); tui.requestRender(); }, 1000);
  timer.unref();

  function dispose() {
    closed = true;
    clearInterval(timer);
  }

  function dispatch(key: string, id: string, confirmed = false) {
    const fresh = loadJob(id);
    if (!fresh || fresh.repo !== repo) throw new Error("Job is no longer in this repo.");
    if (["a", "r", "t", "c"].includes(key)) {
      const reason = disabled(key, fresh, definition);
      if (reason) throw new Error(`Action unavailable: ${reason}.`);
      if (key === "c" && !confirmed) {
        confirmId = id;
        return;
      }
      const updated = key === "c" ? cancel(fresh) : key === "t" ? retry(fresh) : approve(fresh, key === "a");
      message = `${updated.id}: ${updated.status}.`;
      return;
    }
    const target = targetFor(key, fresh);
    if (!target) throw new Error("Target unavailable.");
    void openTarget(target).catch((error: Error) => {
      if (!closed) {
        message = `Could not open target: ${error.message}`;
        tui.requestRender();
      }
    });
  }

  return {
    capturesViewportInput: true,
    dispose,
    invalidate() {},
    handleInput(data: string) {
      if (closed) return;
      const index = job ? jobs.indexOf(job) : -1;
      let id = job?.id;
      message = "";
      try {
        if (confirmId) {
          // The confirmation is tied to its original job, even if the list changes.
          const yes = matchesKey(data, "y");
          if (!yes && !matchesKey(data, "n") && !matchesKey(data, "escape")) return;
          const idToCancel = confirmId;
          confirmId = undefined;
          if (yes) dispatch("c", idToCancel, true);
          else message = "Cancellation declined.";
        } else if (matchesKey(data, "escape") || matchesKey(data, "q")) {
          dispose();
          done();
          return;
        } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
          id = jobs[Math.max(0, Math.min(jobs.length - 1, index + (matchesKey(data, "up") ? -1 : 1)))]?.id;
        } else if (matchesKey(data, "left") || matchesKey(data, "right")) {
          selectedRun = runs[Math.max(0, Math.min(runs.length - 1, runs.indexOf(selectedRun!) + (matchesKey(data, "left") ? -1 : 1)))];
        } else if (matchesKey(data, "pageUp")) historyOffset++;
        else if (matchesKey(data, "pageDown")) historyOffset = Math.max(0, historyOffset - 1);
        else if (matchesKey(data, "l")) tailing = !tailing;
        else if (job && !tailing) {
          const key = (["a", "r", "t", "c", "b", "w", "p"] as const).find((key) => matchesKey(data, key));
          if (key) dispatch(key, job.id);
          else return;
        } else return;
      } catch (error) {
        message = (error as Error).message;
      }
      refresh(id);
      tui.requestRender();
    },
    render(width: number) {
      const height = Math.max(1, tui.terminal.rows - 2);
      const lines = ["Factory monitor", `Daily spend (all repos): ${money(spent)} / ${limits ? money(limits.maxCostUsdPerDay) : "cap unavailable"}`];
      const nav = "↑/↓ job  ←/→ run  l log/details  PgUp/PgDn history  Esc/q close";
      const footer = [confirmId ? `Cancel ${confirmId}? [y] yes / [n] no` : message, nav].filter(Boolean);
      if (!job) {
        lines.push("No factory jobs for this repo. Queue one with /factory add.");
      } else {
        const runLabel = selectedRun ? `${selectedRun.step} #${selectedRun.number} (${runs.indexOf(selectedRun) + 1}/${runs.length})` : "none";
        const logLabel = `Event log: ${logAvailable ? "available" : "unavailable"}`;
        if (tailing) {
          lines.push(`${job.id} [${job.status}]`, `Run: ${runLabel} · ${logLabel}`);
          if (!tail?.lines.length) lines.push(logAvailable ? "No complete events in the recent log." : "Event log unavailable for this run.");
          else lines.push(...tail.lines.slice(-Math.max(1, height - lines.length - footer.length)));
        } else {
          const queue: string[] = [];
          let selectedRow = 0;
          jobs.forEach((entry, i) => {
            if (entry.status !== jobs[i - 1]?.status) queue.push(`[${entry.status}]`);
            if (entry === job) selectedRow = queue.length;
            queue.push(`${entry === job ? ">" : " "} ${entry.spec.title} (${entry.id})`);
          });
          const queueRows = Math.min(6, Math.max(2, height - 14));
          const start = Math.min(Math.max(0, queue.length - queueRows), Math.max(0, selectedRow - 1));
          lines.push(...queue.slice(start, start + queueRows));
          const cap = limits && Math.min(limits.maxCostUsdPerJob, job.spec.maxCostUsd ?? Infinity);
          lines.push(
            `${job.id} [${job.status}] · step: ${job.progress.step ?? "—"} (${job.progress.pipeline})`,
            `Elapsed: ${elapsed(job, now)} · Job spend: ${money(job.result.costUsd)} / ${cap === undefined ? "cap unavailable" : money(cap)}`,
            `Latest tool: ${activeTool ?? "—"}${job.progress.waitingMessage && job.status === "waiting" ? ` · Gate: ${job.progress.waitingMessage}` : ""}`,
            `Step runs: ${Object.entries(job.progress.stepRuns).map(([step, count]) => `${step}×${count}`).join("  ") || "none"}`,
            `Run: ${runLabel} · [l] ${logLabel}`,
          );
          const actions = (labels: Record<string, string>, reasonFor: (key: string) => string | undefined) => Object.entries(labels).map(([key, title]) => {
            const reason = reasonFor(key);
            return `[${key}] ${title}${reason ? ` (${reason})` : ""}`;
          }).join("  ");
          lines.push(actions({ a: "Approve", r: "Reject" }, (key) => disabled(key, job!, definition)));
          lines.push(actions({ t: "Retry", c: "Cancel" }, (key) => disabled(key, job!, definition)));
          lines.push(actions({ b: "Brief", w: "Worktree", p: "PR" }, (key) => targets[key] ? undefined : "unavailable"));
          const outcomes = job.history.filter((event) => /: (pass|fail|error) → /.test(event.note ?? ""));
          historyOffset = Math.min(historyOffset, Math.max(0, outcomes.length - 1));
          const end = outcomes.length - historyOffset;
          const rows = Math.max(1, height - lines.length - footer.length - 1);
          lines.push(`Step outcomes (${outcomes.length}):${outcomes.length ? "" : " none recorded"}`, ...outcomes.slice(Math.max(0, end - rows), end).map((event) => `  ${event.note}`));
        }
      }
      return [...lines.slice(0, Math.max(0, height - footer.length)), ...footer].slice(-height)
        .map((line) => truncateToWidth(line.replace(/[\x00-\x1f\x7f-\x9f]/g, " "), width));
    },
  };
}
