/**
 * The conveyor belt for one job: worktree → setup → build → commit → scope check → verify → review, retrying the
 * build with the findings up to maxAttempts, then writing a brief and leaving a local branch for a person to review.
 * Nothing is pushed or merged.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { runChild, extractJson, type ChildOptions, type ChildResult } from "./child.ts";
import type { FactoryConfig } from "./config.ts";
import { changedFiles, commitAll, createWorktree, diffstat, diffText, outOfScope, run, noPushEnv } from "./git.ts";
import { buildPrompt, fixPrompt, parseVerdict, reviewPrompt, verdictFindings, REVIEW_TOOLS } from "./prompts.ts";
import { slugify, type Job } from "./spec.ts";
import { runsDir, saveJob, setStatus } from "./store.ts";

export type PipelineDeps = {
  runChild: (options: ChildOptions) => Promise<ChildResult>;
  onProgress?: (job: Job, text: string) => void;
  piCommand?: string;
};

export const defaultDeps: PipelineDeps = { runChild };

type CommandOutcome = { ok: boolean; log: string; failed?: string };

async function runCommands(commands: string[], cwd: string, timeoutMs: number, logFile: string, signal?: AbortSignal): Promise<CommandOutcome> {
  let log = "";
  for (const command of commands) {
    const result = await run("/bin/sh", ["-c", command], { cwd, timeoutMs, env: noPushEnv(), signal });
    const status = result.timedOut ? `timed out after ${Math.round(timeoutMs / 60000)}m` : `exit ${result.code}`;
    const entry = `$ ${command}\n${result.stdout}${result.stderr}\n[${status}]\n\n`;
    log += entry;
    fs.appendFileSync(logFile, entry);
    if (result.code !== 0) return { ok: false, log, failed: `\`${command}\` ${status}:\n${(result.stderr || result.stdout).trim().slice(-2000)}` };
  }
  return { ok: true, log };
}

export function worktreePaths(job: Job, config: FactoryConfig): { branch: string; worktree: string } {
  const suffix = job.id.slice(-4);
  const slug = `${slugify(job.spec.title, 32)}-${suffix}`;
  return { branch: `${config.branchPrefix}${slug}`, worktree: path.join(job.repo, ".worktrees", `factory-${slug}`) };
}

function remainingBudget(job: Job, config: FactoryConfig): number {
  return (job.spec.maxCostUsd ?? config.maxCostUsdPerJob) - job.result.costUsd;
}

function fail(job: Job, reason: string): Job {
  job.result.failure = reason;
  return setStatus(job, "failed", reason.split("\n")[0].slice(0, 200));
}

export async function runJob(job: Job, config: FactoryConfig, deps: PipelineDeps = defaultDeps, signal?: AbortSignal): Promise<Job> {
  const dir = runsDir(job.id);
  fs.mkdirSync(dir, { recursive: true });
  const progress = (text: string) => deps.onProgress?.(job, text);
  const commandTimeout = config.commandTimeoutMinutes * 60_000;
  const buildTimeout = (job.spec.timeoutMinutes ?? config.timeoutMinutes) * 60_000;

  // Worktree: created once; a retry after a crash reuses it.
  if (!job.result.worktree || !fs.existsSync(job.result.worktree)) {
    const { branch, worktree } = worktreePaths(job, config);
    try {
      await createWorktree(job.repo, branch, worktree, job.result.baseCommit!);
    } catch (error) {
      return fail(job, `Could not create the worktree: ${(error as Error).message}`);
    }
    Object.assign(job.result, { branch, worktree });
    saveJob(job);
    if (job.spec.setup.length) {
      progress("setup");
      const setup = await runCommands(job.spec.setup, worktree, commandTimeout, path.join(dir, "setup.log"), signal);
      if (!setup.ok) return fail(job, `Setup failed: ${setup.failed}`);
    }
  }
  const worktree = job.result.worktree!;
  const base = job.result.baseCommit!;
  let findings = job.result.findings ?? [];

  while (job.result.attempts < config.maxAttempts) {
    if (signal?.aborted) return setStatus(job, "queued", "drain stopped; will resume");
    const budget = remainingBudget(job, config);
    if (budget <= 0) return fail(job, `Spent the job budget ($${job.result.costUsd.toFixed(2)}).`);
    job.result.attempts++;
    const attempt = job.result.attempts;
    setStatus(job, "building", `attempt ${attempt}`);
    progress(`build attempt ${attempt}`);

    const build = await deps.runChild({
      cwd: worktree,
      prompt: attempt === 1 || !findings.length ? buildPrompt(job.spec) : fixPrompt(job.spec, attempt, findings),
      sessionPath: path.join(dir, `build-${attempt}.jsonl`),
      logPath: path.join(dir, `build-${attempt}.events.jsonl`),
      model: job.spec.model ?? config.buildModel,
      thinking: config.buildThinking,
      maxCostUsd: budget,
      timeoutMs: buildTimeout,
      signal,
      piCommand: deps.piCommand,
      onProgress: (text) => progress(`build: ${text}`),
    });
    job.result.costUsd += build.costUsd;
    saveJob(job);
    if (build.stopped === "aborted") return setStatus(job, "queued", "drain stopped; will resume");
    if (build.stopped === "budget") return fail(job, `Stopped at the job budget ($${job.result.costUsd.toFixed(2)}).`);
    if (!build.ok) {
      findings = [`The build agent stopped early (${build.stopped ?? "error"}): ${build.error ?? ""}`.trim()];
      job.result.findings = findings;
      saveJob(job);
      continue;
    }

    job.result.commit = await commitAll(worktree, `factory: ${job.spec.title}\n\nAttempt ${attempt} of factory job ${job.id}.`);
    const files = await changedFiles(worktree, base);
    if (!files.length) {
      findings = ["The attempt made no changes. Implement the goal."];
      job.result.findings = findings;
      saveJob(job);
      continue;
    }
    const strays = outOfScope(files, job.spec.paths);
    if (strays.length) {
      findings = [`Changed files outside the allowed scope (${job.spec.paths.join(", ")}): ${strays.join(", ")}. Revert them.`];
      job.result.findings = findings;
      saveJob(job);
      continue;
    }

    setStatus(job, "verifying", `attempt ${attempt}`);
    progress("verify");
    const verify = await runCommands(job.spec.verify, worktree, commandTimeout, path.join(dir, `verify-${attempt}.log`), signal);
    if (!verify.ok) {
      findings = [`Verification failed: ${verify.failed}`];
      job.result.findings = findings;
      saveJob(job);
      continue;
    }

    setStatus(job, "reviewing", `attempt ${attempt}`);
    progress("review");
    const review = await deps.runChild({
      cwd: worktree,
      prompt: reviewPrompt(job.spec, await diffText(worktree, base), verify.log),
      sessionPath: path.join(dir, `review-${attempt}.jsonl`),
      logPath: path.join(dir, `review-${attempt}.events.jsonl`),
      model: config.reviewModel,
      thinking: config.reviewThinking,
      tools: REVIEW_TOOLS,
      // The review always gets to run; a nearly spent budget still buys one look at the diff.
      maxCostUsd: Math.max(remainingBudget(job, config), 0.05),
      timeoutMs: buildTimeout,
      signal,
      piCommand: deps.piCommand,
      onProgress: (text) => progress(`review: ${text}`),
    });
    job.result.costUsd += review.costUsd;
    saveJob(job);
    if (review.stopped === "aborted") return setStatus(job, "queued", "drain stopped; will resume");
    const verdict = review.ok ? parseVerdict(extractJson(review.text)) : undefined;
    if (!verdict) {
      // A broken reviewer is not evidence against the change; hand it to a person rather than looping.
      job.result.findings = [`The review agent gave no usable verdict${review.error ? `: ${review.error}` : ""}. Review manually.`];
      return finishReady(job, dir, verify.log, review.text);
    }
    if (verdict.pass) {
      job.result.findings = [];
      return finishReady(job, dir, verify.log, review.text);
    }
    findings = verdictFindings(verdict);
    job.result.findings = findings;
    saveJob(job);
  }
  return fail(job, `Did not pass after ${job.result.attempts} attempt(s):\n${findings.map((finding) => `- ${finding}`).join("\n")}`);
}

async function finishReady(job: Job, dir: string, verifyLog: string, reviewText: string): Promise<Job> {
  const worktree = job.result.worktree!;
  job.result.diffstat = await diffstat(worktree, job.result.baseCommit!);
  const brief = [
    `# ${job.spec.title}`,
    "",
    `- **Job:** ${job.id}`,
    `- **Branch:** \`${job.result.branch}\` (local only, not pushed)`,
    `- **Worktree:** ${worktree}`,
    `- **Attempts:** ${job.result.attempts}, **cost:** $${job.result.costUsd.toFixed(2)}`,
    "",
    "## Goal",
    job.spec.goal,
    "",
    "## Acceptance criteria",
    ...job.spec.acceptance.map((line) => `- ${line}`),
    "",
    ...(job.result.findings?.length ? ["## Needs attention", ...job.result.findings.map((line) => `- ${line}`), ""] : []),
    "## Diffstat",
    "```",
    job.result.diffstat,
    "```",
    "",
    "## Review",
    reviewText.trim() || "(none)",
    "",
    "## Verification",
    "```",
    verifyLog.trim().slice(-4000),
    "```",
    "",
  ].join("\n");
  job.result.briefPath = path.join(dir, "brief.md");
  fs.writeFileSync(job.result.briefPath, brief, { mode: 0o600 });
  return setStatus(job, "ready", job.result.findings?.length ? "ready; needs a manual review" : "ready for review");
}
