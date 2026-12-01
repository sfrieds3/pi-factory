/**
 * Queue operations shared by the Pi extension and tests: enqueue with triage, edit, retry, cancel, clean, and a
 * drain that builds queued jobs a few at a time within the daily budget.
 */
import * as fs from "node:fs";
import type { FactoryConfig } from "./config.ts";
import { defaultBase, mainCheckout, removeWorktree, resolveCommit } from "./git.ts";
import { defaultDeps, runJob, type PipelineDeps } from "./pipeline.ts";
import { TERMINAL_STATUSES, triage, type Job, type JobSource, type JobSpec } from "./spec.ts";
import { claimJob, costToday, createJob, listJobs, recoverOrphans, releaseJob, saveJob, setStatus } from "./store.ts";

export async function enqueue(cwd: string, spec: JobSpec, source: JobSource = { type: "manual" }): Promise<Job> {
  const repo = await mainCheckout(cwd);
  const problems = triage(spec);
  const job = createJob({ repo, spec, source, status: problems.length ? "needs-spec" : "queued", problems });
  if (!problems.length) await pinBase(job);
  return job;
}

/** Resolve the base ref to a commit now, so the job builds against what the person saw when queuing it. */
async function pinBase(job: Job): Promise<void> {
  try {
    job.result.baseCommit = await resolveCommit(job.repo, job.spec.base ?? (await defaultBase(job.repo)));
    saveJob(job);
  } catch (error) {
    job.problems = [`Base ref "${job.spec.base}" does not resolve: ${(error as Error).message}`];
    setStatus(job, "needs-spec", job.problems[0]);
  }
}

export async function updateSpec(job: Job, spec: JobSpec): Promise<Job> {
  if (!["needs-spec", "queued", "failed", "cancelled"].includes(job.status)) throw new Error(`Job ${job.id} is ${job.status}; only queued, failed, cancelled, or needs-spec jobs can be edited.`);
  if (job.result.worktree) throw new Error(`Job ${job.id} already has a worktree; clean it first (/factory clean ${job.id}) or queue a new job.`);
  job.spec = spec;
  job.problems = triage(spec);
  job.result = { costUsd: job.result.costUsd, attempts: 0 };
  setStatus(job, job.problems.length ? "needs-spec" : "queued", "spec edited");
  if (!job.problems.length) await pinBase(job);
  return job;
}

/** Give a failed job more attempts; it keeps its worktree and previous findings. */
export function retry(job: Job): Job {
  if (job.status !== "failed" && job.status !== "cancelled") throw new Error(`Job ${job.id} is ${job.status}; only failed or cancelled jobs can be retried.`);
  if (job.problems.length) throw new Error(`Job ${job.id} still has spec problems; edit it instead.`);
  job.result.attempts = 0;
  delete job.result.failure;
  return setStatus(job, "queued", "retry requested");
}

export function cancel(job: Job): Job {
  if (TERMINAL_STATUSES.includes(job.status)) throw new Error(`Job ${job.id} is already ${job.status}.`);
  return setStatus(job, "cancelled", "cancelled by user");
}

/** Remove the worktree and, unless the job is ready and `keepBranch` is set, its branch. Keeps the job record. */
export async function clean(job: Job, options: { keepBranch?: boolean } = {}): Promise<Job> {
  if (job.result.worktree) await removeWorktree(job.repo, job.result.worktree, options.keepBranch ? undefined : job.result.branch);
  delete job.result.worktree;
  if (!options.keepBranch) delete job.result.branch;
  saveJob(job);
  return job;
}

export type DrainOptions = {
  repo: string;
  config: FactoryConfig;
  /** Stop after starting this many jobs. */
  limit?: number;
  signal?: AbortSignal;
  deps?: PipelineDeps;
  onJobDone?: (job: Job) => void;
  onNote?: (text: string) => void;
};

export type DrainSummary = { finished: Job[]; skipped: string[] };

export async function drain(options: DrainOptions): Promise<DrainSummary> {
  const { config, signal } = options;
  // Jobs store the realpath of the main checkout; match that whatever path the caller passed.
  const repo = await mainCheckout(options.repo);
  const deps = options.deps ?? defaultDeps;
  const finished: Job[] = [];
  const skipped: string[] = [];
  for (const job of recoverOrphans(repo)) options.onNote?.(`Recovered ${job.id} from an interrupted run.`);
  let started = 0;
  const startedIds = new Set<string>();

  const next = (): Job | undefined => {
    if (signal?.aborted) return undefined;
    if (options.limit !== undefined && started >= options.limit) return undefined;
    const spent = costToday();
    if (spent >= config.maxCostUsdPerDay) {
      const note = `Daily budget reached ($${spent.toFixed(2)} of $${config.maxCostUsdPerDay}); not starting more jobs.`;
      if (!skipped.includes(note)) skipped.push(note);
      return undefined;
    }
    for (const job of listJobs({ repo, statuses: ["queued"] })) {
      if (startedIds.has(job.id)) continue;
      if (!job.result.baseCommit || !fs.existsSync(job.repo)) {
        setStatus(job, "needs-spec", "no pinned base commit; edit the job");
        continue;
      }
      if (!claimJob(job.id)) continue;
      started++;
      startedIds.add(job.id);
      return job;
    }
    return undefined;
  };

  const worker = async () => {
    for (let job = next(); job; job = next()) {
      try {
        const done = await runJob(job, config, deps, signal);
        finished.push(done);
        options.onJobDone?.(done);
      } catch (error) {
        job.result.failure = `Factory error: ${(error as Error).stack ?? error}`;
        setStatus(job, "failed", `factory error: ${(error as Error).message}`);
        finished.push(job);
        options.onJobDone?.(job);
      } finally {
        releaseJob(job.id);
      }
    }
  };
  await Promise.all(Array.from({ length: config.maxConcurrent }, worker));
  return { finished, skipped };
}
