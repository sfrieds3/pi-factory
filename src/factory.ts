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
import { TERMINAL_STATUSES, triage, type Job, type JobSource, type JobSpec, type SpecReview } from "./spec.ts";
import { claimJob, costToday, createJob, listJobs, loadJob, recoverOrphans, releaseJob, saveJob, setStatus } from "./store.ts";
import { isTrusted } from "./trust.ts";

export function specProblems(spec: JobSpec, definition: FactoryDefinition): string[] {
  const problems = triage(spec, definition.specRequire);
  if (!spec.title.trim()) problems.push("A job needs a title.");
  else if (definition.titlePattern && !definition.titlePattern.test(spec.title)) problems.push(`Title "${spec.title}" does not match spec.titlePattern ${definition.titlePattern} in factory.yaml.`);
  if (spec.pipeline && !Object.hasOwn(definition.pipelines, spec.pipeline)) problems.push(`Pipeline "${spec.pipeline}" is not defined (available: ${Object.keys(definition.pipelines).join(", ")}).`);
  return problems;
}

export async function assessSpec(repo: string, spec: JobSpec) {
  const definition = loadDefinition(repo);
  const problems = specProblems(spec, definition);
  const base = spec.base ?? await defaultBase(repo);
  let baseCommit: string | undefined;
  let baseProblem: string | undefined;
  try {
    baseCommit = await resolveCommit(repo, base);
  } catch {
    baseProblem = `Base ref "${base}" does not resolve to a commit.`;
    problems.push(baseProblem);
  }
  return { definition, problems, base, baseCommit, baseProblem, pipeline: spec.pipeline ?? definition.defaultPipeline };
}

export class SpecReviewChanged extends Error {}

export async function enqueue(cwd: string, spec: JobSpec, source: JobSource = { type: "manual" }, options: {
  review?: SpecReview;
  draftProblems?: string[];
  approved?: { base: string; baseCommit: string | undefined; definitionHash: string };
} = {}): Promise<Job> {
  const repo = await mainCheckout(cwd);
  const { definition, problems, base, baseCommit, pipeline } = await assessSpec(repo, spec);
  if (options.approved && (problems.length || options.approved.base !== base || options.approved.baseCommit !== baseCommit || options.approved.definitionHash !== definition.hash)) {
    throw new SpecReviewChanged("The base or factory rules changed. Review the spec again before queueing.");
  }
  const allProblems = [...new Set([...problems, ...(options.draftProblems ?? [])])];
  const needsSpec = allProblems.length > 0;
  return createJob({ repo, spec, source, review: options.review, status: needsSpec ? "needs-spec" : "queued", problems: allProblems, pipeline, baseCommit: needsSpec ? undefined : baseCommit });
}

export async function updateSpec(job: Job, spec: JobSpec): Promise<Job> {
  const { problems, pipeline, baseCommit } = await assessSpec(job.repo, spec);
  if (!claimJob(job.id)) throw new Error(`Job ${job.id} is in use; try editing it again later.`);
  try {
    const current = loadJob(job.id);
    if (!current || current.history.length !== job.history.length) throw new Error(`Job ${job.id} changed while editing; reopen it to try again.`);
    if (!["needs-spec", "queued", "failed", "cancelled"].includes(current.status)) throw new Error(`Job ${job.id} is ${current.status}; only queued, failed, cancelled, or needs-spec jobs can be edited.`);
    if (current.result.worktree) throw new Error(`Job ${job.id} already has a worktree; clean it first (/factory clean ${job.id}) or queue a new job.`);
    current.spec = spec;
    current.problems = problems;
    current.progress = { pipeline, stepRuns: {}, totalRuns: 0 };
    current.result = { costUsd: current.result.costUsd, baseCommit: problems.length ? undefined : baseCommit };
    return setStatus(current, problems.length ? "needs-spec" : "queued", "spec edited");
  } finally {
    releaseJob(job.id);
  }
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
  /** Queue entries authorized by the caller, including their exact queue generation. */
  authorized?: ReadonlyMap<string, number>;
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

/** Recover abandoned jobs before capturing the authorized queue. */
export function authorizeDrain(repo: string, onNote?: DrainOptions["onNote"]): ReadonlyMap<string, number> {
  const recovered = recoverOrphans(repo);
  // Every status change, including an edit of a queued spec, appends a history event.
  const authorized = new Map(listJobs({ repo, statuses: ["queued"] }).map((job) => [job.id, job.history.length]));
  for (const job of recovered) onNote?.(`Recovered ${job.id} from an interrupted run.`);
  return authorized;
}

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
  const authorized = options.authorized ?? authorizeDrain(repo, options.onNote);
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
    for (const [id, generation] of authorized) {
      if (startedIds.has(id) || !claimJob(id)) continue;
      const job = loadJob(id);
      if (!job || job.repo !== repo || job.status !== "queued" || job.history.length !== generation) {
        releaseJob(id);
        continue;
      }
      if (!job.result.baseCommit) {
        setStatus(job, "needs-spec", "no pinned base commit; edit the job");
        releaseJob(id);
        continue;
      }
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
