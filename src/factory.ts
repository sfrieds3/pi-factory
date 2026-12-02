/**
 * Queue operations shared by the Pi extension and tests: enqueue with triage, edit, retry, cancel, clean, gates,
 * and a drain that runs queued jobs through their pipelines a few at a time within the daily budget.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULTS_DIR, FACTORY_DIRNAME, loadDefinition, type FactoryDefinition } from "./definition.ts";
import { defaultBase, mainCheckout, removeWorktree, resolveCommit } from "./git.ts";
import { effectiveLimits, type EffectiveLimits } from "./limits.ts";
import { defaultDeps, resolveGate, runJob, type PipelineDeps } from "./pipeline.ts";
import { TERMINAL_STATUSES, triage, type Job, type JobSource, type JobSpec } from "./spec.ts";
import { claimJob, costToday, createJob, listJobs, loadJob, recoverOrphans, releaseJob, saveJob, setStatus } from "./store.ts";
import { isTrusted } from "./trust.ts";

function specProblems(spec: JobSpec, definition: FactoryDefinition): string[] {
  const problems = triage(spec, definition.specRequire);
  if (definition.titlePattern && !definition.titlePattern.test(spec.title)) problems.push(`Title "${spec.title}" does not match spec.titlePattern ${definition.titlePattern} in factory.yaml.`);
  if (spec.pipeline && !definition.pipelines[spec.pipeline]) problems.push(`Pipeline "${spec.pipeline}" is not defined (available: ${Object.keys(definition.pipelines).join(", ")}).`);
  return problems;
}

export async function enqueue(cwd: string, spec: JobSpec, source: JobSource = { type: "manual" }): Promise<Job> {
  const repo = await mainCheckout(cwd);
  const definition = loadDefinition(repo);
  const problems = specProblems(spec, definition);
  const job = createJob({ repo, spec, source, status: problems.length ? "needs-spec" : "queued", problems, pipeline: spec.pipeline ?? definition.defaultPipeline });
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
  const definition = loadDefinition(job.repo);
  job.spec = spec;
  job.problems = specProblems(spec, definition);
  job.progress = { pipeline: spec.pipeline ?? definition.defaultPipeline, stepRuns: {}, totalRuns: 0 };
  job.result = { costUsd: job.result.costUsd };
  setStatus(job, job.problems.length ? "needs-spec" : "queued", "spec edited");
  if (!job.problems.length) await pinBase(job);
  return job;
}

/**
 * Requeue a failed job where it stopped, with fresh step-run counters. It keeps its worktree, findings, and the
 * step it failed at; pass `fromStart` to restart the pipeline on the same worktree.
 */
export function retry(job: Job, options: { fromStart?: boolean } = {}): Job {
  if (job.status !== "failed" && job.status !== "cancelled") throw new Error(`Job ${job.id} is ${job.status}; only failed or cancelled jobs can be retried.`);
  if (job.problems.length) throw new Error(`Job ${job.id} still has spec problems; edit it instead.`);
  job.progress.stepRuns = {};
  job.progress.totalRuns = 0;
  if (options.fromStart) delete job.progress.step;
  delete job.result.failure;
  return setStatus(job, "queued", options.fromStart ? "retry from the start" : `retry at ${job.progress.step ?? "the start"}`);
}

export function cancel(job: Job): Job {
  Object.assign(job, loadJob(job.id));
  if (TERMINAL_STATUSES.includes(job.status)) throw new Error(`Job ${job.id} is already ${job.status}.`);
  return setStatus(job, "cancelled", "cancelled by user");
}

export function approve(job: Job, approved: boolean, note?: string): Job {
  return resolveGate(job, loadDefinition(job.repo), approved, note);
}

/** Remove the worktree and, unless `keepBranch` is set, its branch. Keeps the job record. */
export async function clean(job: Job, options: { keepBranch?: boolean } = {}): Promise<Job> {
  if (job.result.worktree) await removeWorktree(job.repo, job.result.worktree, options.keepBranch ? undefined : job.result.branch);
  delete job.result.worktree;
  if (!options.keepBranch) delete job.result.branch;
  saveJob(job);
  return job;
}

/** Copy the bundled default definition into <repo>/.factory/ as a starting point. */
export async function initFactoryDir(cwd: string): Promise<string> {
  const repo = await mainCheckout(cwd);
  const target = path.join(repo, FACTORY_DIRNAME);
  if (fs.existsSync(target)) throw new Error(`${target} already exists.`);
  fs.cpSync(DEFAULTS_DIR, target, { recursive: true });
  return target;
}

export type DrainOptions = {
  repo: string;
  /** Stop after starting this many jobs. */
  limit?: number;
  signal?: AbortSignal;
  deps?: PipelineDeps;
  /** Overrides for tests; normally from the definition and the user's settings. */
  definition?: FactoryDefinition;
  limits?: EffectiveLimits;
  onJobDone?: (job: Job) => void;
  onNote?: (text: string) => void;
};

export type DrainSummary = { finished: Job[]; skipped: string[] };

export async function drain(options: DrainOptions): Promise<DrainSummary> {
  const { signal } = options;
  // Jobs store the realpath of the main checkout; match that whatever path the caller passed.
  const repo = await mainCheckout(options.repo);
  const definition = options.definition ?? loadDefinition(repo);
  if (!isTrusted(definition)) throw new Error(`${definition.root} has changed or was never approved. Review it, then run /factory trust.`);
  const limits = options.limits ?? effectiveLimits(definition);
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
    if (spent >= limits.maxCostUsdPerDay) {
      const note = `Daily budget reached ($${spent.toFixed(2)} of $${limits.maxCostUsdPerDay}); not starting more jobs.`;
      if (!skipped.includes(note)) skipped.push(note);
      return undefined;
    }
    for (const job of listJobs({ repo, statuses: ["queued"] })) {
      if (startedIds.has(job.id)) continue;
      if (!job.result.baseCommit) {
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
        const done = await runJob(job, definition, limits, deps, signal);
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
  await Promise.all(Array.from({ length: limits.maxConcurrent }, worker));
  return { finished, skipped };
}
