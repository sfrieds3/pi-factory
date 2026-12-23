/**
 * File-backed job store: one JSON file per job under the factory directory, so jobs survive restarts and several
 * Pi sessions can share a queue. A job is claimed with an exclusive lock file holding the claimant's pid; a lock
 * whose process is gone is stale and can be reclaimed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { ACTIVE_STATUSES, slugify, type Job, type JobSource, type JobSpec, type JobStatus } from "./spec.ts";

export function factoryDir(): string {
  if (process.env.PI_FACTORY_DIR) return process.env.PI_FACTORY_DIR;
  const state = process.env.PI_STATE_DIR || path.join(os.homedir(), ".pi", "state");
  return path.join(state, "factory");
}

function jobsDir(): string {
  return path.join(factoryDir(), "jobs");
}

function locksDir(): string {
  return path.join(factoryDir(), "locks");
}

export function runsDir(jobId: string): string {
  return path.join(factoryDir(), "runs", jobId);
}

export function eventLogPath(job: Job, step: string, run: number): string {
  const retries = job.history.filter((event) => event.status === "queued" && event.note?.startsWith("retry ")).length;
  return path.join(runsDir(job.id), retries ? `retry-${retries}` : "", `${step}-${run}.events.jsonl`);
}

function jobPath(id: string): string {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid job id ${JSON.stringify(id)}.`);
  return path.join(jobsDir(), `${id}.json`);
}

function writeAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, data, { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function newJobId(title: string, now = new Date()): string {
  const stamp = now.toISOString().slice(2, 10).replace(/-/g, "");
  return `${stamp}-${slugify(title, 28)}-${randomBytes(2).toString("hex")}`;
}

export function createJob(input: { repo: string; spec: JobSpec; source: JobSource; status: JobStatus; problems: string[]; pipeline: string; baseCommit?: string; review?: Job["review"] }, now = new Date()): Job {
  const at = now.toISOString();
  const job: Job = {
    version: 1,
    id: newJobId(input.spec.title, now),
    repo: input.repo,
    spec: input.spec,
    source: input.source,
    review: input.review,
    status: input.status,
    problems: input.problems,
    createdAt: at,
    updatedAt: at,
    history: [{ at, status: input.status }],
    progress: { pipeline: input.pipeline, stepRuns: {}, totalRuns: 0 },
    result: { costUsd: 0, baseCommit: input.baseCommit },
  };
  saveJob(job);
  return job;
}

export function saveJob(job: Job): void {
  writeAtomic(jobPath(job.id), `${JSON.stringify(job, null, 2)}\n`);
}

export function loadJob(id: string): Job | undefined {
  try {
    const job = JSON.parse(fs.readFileSync(jobPath(id), "utf8")) as Job;
    return job?.version === 1 ? job : undefined;
  } catch {
    return undefined;
  }
}

export function listJobs(filter: { repo?: string; statuses?: readonly JobStatus[] } = {}): Job[] {
  let names: string[];
  try {
    names = fs.readdirSync(jobsDir()).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((name) => loadJob(name.slice(0, -5)))
    .filter((job): job is Job => !!job)
    .filter((job) => !filter.repo || job.repo === filter.repo)
    .filter((job) => !filter.statuses || filter.statuses.includes(job.status))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Resolve a full id, a unique id prefix, or a unique slug fragment. */
export function findJob(query: string, repo?: string): Job | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  const jobs = listJobs({ repo });
  const exact = jobs.find((job) => job.id === needle);
  if (exact) return exact;
  const matches = jobs.filter((job) => job.id.startsWith(needle) || job.id.includes(needle));
  if (matches.length > 1) throw new Error(`"${query}" matches ${matches.length} jobs: ${matches.map((job) => job.id).join(", ")}`);
  return matches[0];
}

export function setStatus(job: Job, status: JobStatus, note?: string, now = new Date()): Job {
  job.status = status;
  job.updatedAt = now.toISOString();
  job.history.push({ at: job.updatedAt, status, ...(note ? { note } : {}) });
  saveJob(job);
  return job;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Claim a job for this process. Returns false when another live process holds it. */
export function claimJob(id: string): boolean {
  fs.mkdirSync(locksDir(), { recursive: true });
  const lock = path.join(locksDir(), `${id}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number.parseInt(fs.readFileSync(lock, "utf8"), 10);
      if (Number.isInteger(holder) && holder !== process.pid && pidAlive(holder)) return false;
      if (holder === process.pid) return false;
      fs.rmSync(lock, { force: true });
    }
  }
  return false;
}

export function releaseJob(id: string): void {
  const lock = path.join(locksDir(), `${id}.lock`);
  try {
    if (Number.parseInt(fs.readFileSync(lock, "utf8"), 10) === process.pid) fs.rmSync(lock, { force: true });
  } catch {
    // already gone
  }
}

/** Jobs left mid-pipeline by a process that died go back to the queue so the next drain retries them. */
export function recoverOrphans(repo?: string): Job[] {
  const recovered: Job[] = [];
  for (const { id } of listJobs({ repo, statuses: ACTIVE_STATUSES })) {
    if (!claimJob(id)) continue;
    try {
      const job = loadJob(id);
      if (!job || !ACTIVE_STATUSES.includes(job.status)) continue;
      recovered.push(setStatus(job, "queued", "recovered after the previous run stopped mid-pipeline"));
    } finally {
      releaseJob(id);
    }
  }
  return recovered;
}

/** Cost spent by jobs updated since local midnight, for the daily budget. */
export function costToday(now = new Date()): number {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return listJobs()
    .filter((job) => new Date(job.updatedAt) >= midnight)
    .reduce((sum, job) => sum + (job.result.costUsd || 0), 0);
}
