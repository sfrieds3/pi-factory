/**
 * The step engine. A job walks its pipeline from .factory/factory.yaml: each step runs, yields pass / fail / error,
 * and the step's `on` map names the next step or a terminal (done → ready, failed). Findings from a failing step are
 * handed to whatever runs next through {{findings}}, which is how fix loops are expressed in YAML.
 *
 * Loops are bounded twice: per step (maxRuns) and per job (limits.maxSteps), plus the per-job cost cap.
 * Nothing is pushed or merged; a finished job is a local branch and a brief.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { extractJson, runChild, type ChildOptions, type ChildResult } from "./child.ts";
import { SPEC_COMMAND_LISTS, type AgentStep, type CommandStep, type FactoryDefinition, type Outcome, type Pipeline, type PrStep, type Step } from "./definition.ts";
import { changedFiles, commitAll, createWorktree, diffstat, diffText, noPushEnv, outOfScope, run } from "./git.ts";
import type { EffectiveLimits } from "./limits.ts";
import { slugify, type Job } from "./spec.ts";
import { eventLogPath, loadJob, runsDir, saveJob, setStatus } from "./store.ts";
import { renderTemplate, type TemplateVar } from "./template.ts";
import { workerArgs } from "./workers.ts";

export type PipelineDeps = {
  runChild: (options: ChildOptions) => Promise<ChildResult>;
  onProgress?: (job: Job, text: string) => void;
  /** Command runner for PR steps; tests substitute publishing calls without pushing. */
  runPrCommand?: typeof run;
};

export const defaultDeps: PipelineDeps = { runChild };

export type StepResult = { outcome: Outcome; findings: string[]; output?: string; note?: string };

type Context = { job: Job; definition: FactoryDefinition; pipeline: Pipeline; limits: EffectiveLimits; deps: PipelineDeps; signal?: AbortSignal; dir: string };

const DEFAULT_AGENT_TIMEOUT_MINUTES = 30;

/** Appended to every verdict step so the engine can parse the result whatever the prompt says. */
export const VERDICT_CONTRACT = [
  "",
  "## Verdict format",
  "End your reply with exactly one fenced json block:",
  "```json",
  '{"pass": true, "criteria": [{"criterion": "...", "met": true, "evidence": "file:line or reason"}], "issues": ["blocking problem, if any"]}',
  "```",
  "`pass` is true only when every criterion is met and there are no blocking issues.",
].join("\n");

export const UNATTENDED_RULES = [
  "",
  "## Factory rules",
  "- You are running unattended in a dedicated git worktree created for this job. Nobody will answer questions; make reasonable decisions and note them.",
  "- Do not push, open pull requests, create other worktrees, or switch branches. Pushes are disabled.",
  "- The factory commits what you leave in the worktree.",
].join("\n");

export type Verdict = { pass: boolean; criteria: { criterion: string; met: boolean; evidence?: string }[]; issues: string[] };

export function parseVerdict(value: unknown): Verdict | undefined {
  const raw = value as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object" || typeof raw.pass !== "boolean") return undefined;
  const criteria = Array.isArray(raw.criteria)
    ? raw.criteria.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object").map((entry) => ({ criterion: String(entry.criterion ?? ""), met: entry.met === true, evidence: typeof entry.evidence === "string" ? entry.evidence : undefined }))
    : [];
  const issues = Array.isArray(raw.issues) ? raw.issues.filter((issue): issue is string => typeof issue === "string" && !!issue.trim()) : [];
  // Never trust a pass that contradicts its own details.
  return { pass: raw.pass && criteria.every((entry) => entry.met) && !issues.length, criteria, issues };
}

export function verdictFindings(verdict: Verdict): string[] {
  return [...verdict.criteria.filter((entry) => !entry.met).map((entry) => `Acceptance criterion not met: ${entry.criterion}${entry.evidence ? ` (${entry.evidence})` : ""}`), ...verdict.issues.map((issue) => `Review issue: ${issue}`)];
}

export function worktreePaths(job: Job, branchPrefix: string): { branch: string; worktree: string } {
  const slug = `${slugify(job.spec.title, 32)}-${job.id.slice(-4)}`;
  return { branch: `${branchPrefix}${slug}`, worktree: path.join(job.repo, ".worktrees", `factory-${slug}`) };
}

function remainingBudget(ctx: Context): number {
  return Math.min(ctx.job.spec.maxCostUsd ?? Infinity, ctx.limits.maxCostUsdPerJob) - ctx.job.result.costUsd;
}

function fail(job: Job, reason: string): Job {
  job.result.failure = reason;
  return setStatus(job, "failed", reason.split("\n")[0].slice(0, 200));
}

async function runCommands(commands: string[], cwd: string, timeoutMs: number, logFile: string, signal?: AbortSignal): Promise<{ ok: boolean; log: string; failed?: string }> {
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

/** Expand whole-item "{{spec.verify}}" / "{{spec.setup}}" entries into the job's own commands. */
export function expandCommands(commands: string[], job: Job): string[] {
  return commands.flatMap((command) => (command === SPEC_COMMAND_LISTS[0] ? job.spec.verify : command === SPEC_COMMAND_LISTS[1] ? job.spec.setup : [command]));
}

function resolver(ctx: Context, stepName: string) {
  const { job } = ctx;
  return async (name: TemplateVar) => {
    const worktree = job.result.worktree!;
    const base = job.result.baseCommit!;
    switch (name) {
      case "spec.title": return job.spec.title;
      case "spec.goal": return job.spec.goal;
      case "spec.acceptance": return job.spec.acceptance;
      case "spec.verify": return job.spec.verify.map((command) => `\`${command}\``);
      case "spec.setup": return job.spec.setup.map((command) => `\`${command}\``);
      case "spec.paths": return job.spec.paths;
      case "findings": return job.result.findings ?? [];
      case "lastOutput": return job.result.lastOutput ?? "";
      case "diff": return diffText(worktree, base);
      case "diffstat": return diffstat(worktree, base);
      case "changedFiles": return changedFiles(worktree, base);
      case "run": return job.progress.stepRuns[stepName] ?? 0;
      case "step": return stepName;
      case "pipeline": return ctx.pipeline.name;
      case "job.id": return job.id;
      case "branch": return job.result.branch;
      case "worktree": return worktree;
      case "base": return base;
      case "prUrl": return job.result.prUrl;
    }
  };
}

async function runAgentStep(ctx: Context, step: AgentStep): Promise<StepResult> {
  const { job, definition, deps, dir } = ctx;
  const worker = definition.workers[step.worker];
  const worktree = job.result.worktree!;
  const runNo = job.progress.stepRuns[step.name];
  const budget = Math.min(remainingBudget(ctx), worker.maxCostUsd ?? Infinity);
  const prompt = (await renderTemplate(step.prompt, resolver(ctx, step.name))) + UNATTENDED_RULES + (step.outcome === "verdict" ? `\n${VERDICT_CONTRACT}` : "");
  ensureNotCancelled(job);
  fs.writeFileSync(path.join(dir, `${step.name}-${runNo}.prompt.md`), prompt, { mode: 0o600 });
  const result = await deps.runChild({
    cwd: worktree,
    prompt,
    sessionPath: path.join(dir, `${step.name}-${runNo}.jsonl`),
    logPath: eventLogPath(job, step.name, runNo),
    model: step.model ?? worker.model,
    thinking: step.thinking ?? worker.thinking,
    tools: worker.tools,
    extraArgs: workerArgs(worker),
    maxCostUsd: Math.max(budget, 0.01),
    timeoutMs: (worker.timeoutMinutes ?? DEFAULT_AGENT_TIMEOUT_MINUTES) * 60_000,
    signal: ctx.signal,
    onProgress: (text) => deps.onProgress?.(job, `${step.name}: ${text}`),
  });
  job.result.costUsd += result.costUsd;
  if (result.text) job.result.lastOutput = result.text;
  ensureNotCancelled(job);
  saveJob(job);
  if (result.stopped === "aborted") throw new AbortedError();
  if (worker.requireModel) {
    const wrong = result.models.filter((used) => !modelMatches(worker.requireModel!, used));
    if (wrong.length || !result.models.length) return { outcome: "error", findings: [`Step ${step.name}: worker ${worker.name} requires ${worker.requireModel} but ran on ${result.models.join(", ") || "no model (no reply)"}. Check that the provider's extension is loaded (worker inherit.extensions or extensions:) and the model id is right.`] };
  }
  if (result.stopped === "budget") return { outcome: "error", findings: [`Step ${step.name} stopped at the cost cap ($${job.result.costUsd.toFixed(2)} spent).`] };
  if (!result.ok) return { outcome: "error", findings: [`Step ${step.name}: the agent stopped early (${result.stopped ?? "error"}): ${result.error ?? ""}`.trim()] };

  if (step.commit) job.result.commit = await commitAll(worktree, `factory(${step.name}): ${job.spec.title}\n\nRun ${runNo} of step ${step.name}, factory job ${job.id}.`);
  if (step.requireChanges && !(await changedFiles(worktree, job.result.baseCommit!)).length) return { outcome: "fail", findings: [`Step ${step.name} made no changes. Implement the goal.`] };
  if (step.outcome === "completion") return { outcome: "pass", findings: [], output: result.text };
  const verdict = parseVerdict(extractJson(result.text));
  if (!verdict) return { outcome: "error", findings: [`Step ${step.name} gave no usable verdict. Review manually.`], output: result.text };
  return verdict.pass ? { outcome: "pass", findings: [], output: result.text } : { outcome: "fail", findings: verdictFindings(verdict), output: result.text };
}

async function runCommandStep(ctx: Context, step: CommandStep): Promise<StepResult> {
  const commands = expandCommands(step.run, ctx.job);
  if (!commands.length) return { outcome: "pass", findings: [], note: "no commands after expansion" };
  const timeout = (step.timeoutMinutes ?? ctx.limits.commandTimeoutMinutes) * 60_000;
  const result = await runCommands(commands, ctx.job.result.worktree!, timeout, path.join(ctx.dir, `${step.name}-${ctx.job.progress.stepRuns[step.name]}.log`), ctx.signal);
  if (ctx.signal?.aborted) throw new AbortedError();
  return result.ok ? { outcome: "pass", findings: [], output: result.log } : { outcome: "fail", findings: [`Step ${step.name} failed: ${result.failed}`], output: result.log };
}

async function runScopeStep(ctx: Context, step: Step): Promise<StepResult> {
  const files = await changedFiles(ctx.job.result.worktree!, ctx.job.result.baseCommit!);
  const strays = outOfScope(files, ctx.job.spec.paths);
  return strays.length ? { outcome: "fail", findings: [`Step ${step.name}: changed files outside the allowed scope (${ctx.job.spec.paths.join(", ")}): ${strays.join(", ")}. Revert them.`] } : { outcome: "pass", findings: [] };
}

class AbortedError extends Error {}

class CancelledError extends Error {
  readonly job: Job;

  constructor(job: Job) {
    super(`Job ${job.id} was cancelled.`);
    this.job = job;
  }
}

function cancelledJob(job: Job, createdWorktree?: { branch: string; worktree: string }): Job | undefined {
  const current = loadJob(job.id);
  // Look for a new cancel event, including when a retry has already requeued the job.
  if (!current || !(job.status === "cancelled" || current.history.slice(job.history.length).some((event) => event.status === "cancelled"))) return;
  const costUsd = Math.max(job.result.costUsd, current.result.costUsd);
  if (costUsd !== current.result.costUsd || createdWorktree) {
    Object.assign(current.result, createdWorktree, { costUsd });
    saveJob(current);
  }
  return current;
}

function ensureNotCancelled(job: Job, createdWorktree?: { branch: string; worktree: string }): void {
  const current = cancelledJob(job, createdWorktree);
  if (current) throw new CancelledError(current);
}

/** "provider/*" matches any model from that provider. */
export function modelMatches(required: string, used: string): boolean {
  return required.endsWith("/*") ? used.startsWith(required.slice(0, -1)) : used === required;
}

/**
 * Push the job branch and open (or find) its PR. Runs in the factory process with the user's own git and gh
 * credentials; child agents never get push access. Pushing again after a fix updates the open PR.
 */
async function runPrStep(ctx: Context, step: PrStep): Promise<StepResult> {
  const { job } = ctx;
  const worktree = job.result.worktree!;
  const branch = job.result.branch!;
  const runPrCommand = ctx.deps.runPrCommand ?? run;
  const render = async (template: string) => (await renderTemplate(template, resolver(ctx, step.name))).trim();
  if (!(await changedFiles(worktree, job.result.baseCommit!)).length) return { outcome: "fail", findings: [`Step ${step.name}: nothing to open a PR for; the branch has no changes.`] };

  ensureNotCancelled(job);
  const push = await runPrCommand("git", ["push", "--force-with-lease", "-u", step.remote, `HEAD:refs/heads/${branch}`], { cwd: worktree, timeoutMs: 120_000 });
  if (push.code !== 0) return { outcome: "error", findings: [`Step ${step.name}: git push to ${step.remote} failed: ${(push.stderr || push.stdout).trim().slice(-800)}`] };

  const existing = await runPrCommand("gh", ["pr", "view", branch, "--json", "url,state", "--jq", "select(.state==\"OPEN\") | .url"], { cwd: worktree, timeoutMs: 60_000 });
  let url = existing.code === 0 ? existing.stdout.trim() : "";
  if (!url) {
    const args = ["pr", "create", "--head", branch, "--title", await render(step.title), "--body", await render(step.body)];
    if (step.base) args.push("--base", step.base);
    if (step.draft) args.push("--draft");
    for (const label of step.labels) args.push("--label", label);
    const created = await runPrCommand("gh", args, { cwd: worktree, timeoutMs: 120_000 });
    if (created.code !== 0) return { outcome: "error", findings: [`Step ${step.name}: gh pr create failed: ${(created.stderr || created.stdout).trim().slice(-800)}`] };
    url = created.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
  }
  ensureNotCancelled(job);
  job.result.prUrl = url;
  saveJob(job);
  return { outcome: "pass", findings: [], output: url, note: url };
}

async function prepareWorktree(ctx: Context): Promise<Job | undefined> {
  const { job, definition, limits, dir } = ctx;
  if (job.result.worktree && fs.existsSync(job.result.worktree)) return undefined;
  const paths = worktreePaths(job, limits.branchPrefix);
  try {
    await createWorktree(job.repo, paths.branch, paths.worktree, job.result.baseCommit!);
  } catch (error) {
    ensureNotCancelled(job);
    return fail(job, `Could not create the worktree: ${(error as Error).message}`);
  }
  ensureNotCancelled(job, paths);
  Object.assign(job.result, paths);
  saveJob(job);
  const setup = [...definition.setup, ...job.spec.setup];
  if (setup.length) {
    ctx.deps.onProgress?.(job, "setup");
    const result = await runCommands(setup, paths.worktree, limits.commandTimeoutMinutes * 60_000, path.join(dir, "setup.log"), ctx.signal);
    ensureNotCancelled(job);
    if (ctx.signal?.aborted) throw new AbortedError();
    if (!result.ok) return fail(job, `Setup failed: ${result.failed}`);
  }
  return undefined;
}

export async function runJob(job: Job, definition: FactoryDefinition, limits: EffectiveLimits, deps: PipelineDeps = defaultDeps, signal?: AbortSignal): Promise<Job> {
  try {
    ensureNotCancelled(job);
    const pipeline = definition.pipelines[job.progress.pipeline];
    if (!pipeline) return fail(job, `Pipeline "${job.progress.pipeline}" is not defined in ${definition.root}.`);
    const dir = runsDir(job.id);
    fs.mkdirSync(dir, { recursive: true });
    const ctx: Context = { job, definition, pipeline, limits, deps, signal, dir };
    const failed = await prepareWorktree(ctx);
    if (failed) return failed;
    ensureNotCancelled(job);
    job.progress.step ??= pipeline.start;
    setStatus(job, "running", `step ${job.progress.step}`);

    for (;;) {
      if (signal?.aborted) throw new AbortedError();
      const stepName = job.progress.step!;
      const step = pipeline.steps[stepName];
      if (!step) return fail(job, `Step "${stepName}" is not in pipeline ${pipeline.name} (did .factory/ change?).`);
      if (job.progress.totalRuns >= limits.maxSteps) return fail(job, `Hit limits.maxSteps (${limits.maxSteps}) at step ${stepName}.\n${(job.result.findings ?? []).map((finding) => `- ${finding}`).join("\n")}`);
      if ((job.progress.stepRuns[stepName] ?? 0) >= step.maxRuns) return fail(job, `Step ${stepName} reached maxRuns (${step.maxRuns}).\n${(job.result.findings ?? []).map((finding) => `- ${finding}`).join("\n")}`);
      if (remainingBudget(ctx) <= 0) return fail(job, `Spent the job budget ($${job.result.costUsd.toFixed(2)}).`);

      if (step.type === "gate") {
        // Park here until a person approves or rejects; the drain moves on to other jobs.
        job.progress.waitingMessage = step.message;
        await writeBrief(job, pipeline);
        ensureNotCancelled(job);
        return setStatus(job, "waiting", `gate ${stepName}: ${step.message}`);
      }

      job.progress.stepRuns[stepName] = (job.progress.stepRuns[stepName] ?? 0) + 1;
      job.progress.totalRuns++;
      saveJob(job);
      deps.onProgress?.(job, stepName);
      ensureNotCancelled(job);
      const result = step.type === "agent" ? await runAgentStep(ctx, step) : step.type === "command" ? await runCommandStep(ctx, step) : step.type === "pr" ? await runPrStep(ctx, step) : await runScopeStep(ctx, step);
      ensureNotCancelled(job);
      const next = advance(job, step, result);
      if (next === "done") {
        await writeBrief(job, pipeline);
        ensureNotCancelled(job);
        return setStatus(job, "ready", job.result.findings?.length ? "ready; needs a manual look" : "ready for review");
      }
      if (next === "failed") return fail(job, `Step ${stepName} → failed (${result.outcome}).\n${result.findings.map((finding) => `- ${finding}`).join("\n")}`);
    }
  } catch (error) {
    const cancelled = error instanceof CancelledError ? error.job : cancelledJob(job);
    if (cancelled) return cancelled;
    if (error instanceof AbortedError || signal?.aborted) return setStatus(job, "queued", "drain stopped; will resume at this step");
    throw error;
  }
}

/** Record a step's result and move the job to the step its `on` map names. Returns the target. */
export function advance(job: Job, step: Step, result: StepResult): string {
  const target = step.on[result.outcome];
  // Findings persist until a later step passes, so a fix step reading {{findings}} sees what failed. A non-pass
  // outcome routed to done (e.g. a reviewer with no verdict) keeps them, so the job lands as "needs a manual look".
  job.result.findings = result.outcome === "pass" ? [] : result.findings;
  job.progress.step = target === "done" || target === "failed" ? job.progress.step : target;
  job.history.push({ at: new Date().toISOString(), status: job.status, note: `${step.name}: ${result.outcome} → ${target}${result.note ? ` (${result.note})` : ""}` });
  saveJob(job);
  return target;
}

/** Resume a job parked at a gate. */
export function resolveGate(job: Job, definition: FactoryDefinition, approve: boolean, note?: string): Job {
  if (job.status !== "waiting") throw new Error(`Job ${job.id} is ${job.status}, not waiting at a gate.`);
  const pipeline = definition.pipelines[job.progress.pipeline];
  const step = pipeline?.steps[job.progress.step ?? ""];
  if (!step || step.type !== "gate") throw new Error(`Job ${job.id} is not at a gate step in the current definition.`);
  job.progress.stepRuns[step.name] = (job.progress.stepRuns[step.name] ?? 0) + 1;
  delete job.progress.waitingMessage;
  const target = advance(job, step, approve ? { outcome: "pass", findings: [] } : { outcome: "fail", findings: [note ? `Rejected at ${step.name}: ${note}` : `Rejected at ${step.name}.`] });
  if (target === "done") return setStatus(job, "ready", `approved at ${step.name}`);
  if (target === "failed") return fail(job, `Rejected at gate ${step.name}${note ? `: ${note}` : ""}.`);
  return setStatus(job, "queued", `${approve ? "approved" : "rejected"} at ${step.name}; next ${target}`);
}

async function writeBrief(job: Job, pipeline: Pipeline): Promise<void> {
  const worktree = job.result.worktree!;
  job.result.diffstat = await diffstat(worktree, job.result.baseCommit!).catch(() => "");
  const steps = job.history.filter((event) => /: (pass|fail|error) → /.test(event.note ?? "")).map((event) => `- ${event.note}`);
  const brief = [
    `# ${job.spec.title}`,
    "",
    `- **Job:** ${job.id} (pipeline \`${pipeline.name}\`)`,
    job.result.prUrl ? `- **PR:** ${job.result.prUrl}` : `- **Branch:** \`${job.result.branch}\` (local only, not pushed)`,
    `- **Worktree:** ${worktree}`,
    `- **Cost:** $${job.result.costUsd.toFixed(2)}`,
    "",
    "## Goal",
    job.spec.goal,
    "",
    ...(job.spec.acceptance.length ? ["## Acceptance criteria", ...job.spec.acceptance.map((line) => `- ${line}`), ""] : []),
    ...(job.progress.waitingMessage ? ["## Waiting for you", job.progress.waitingMessage, "", `Run \`/factory approve ${job.id}\` or \`/factory reject ${job.id} <why>\`.`, ""] : []),
    ...(job.result.findings?.length ? ["## Needs attention", ...job.result.findings.map((line) => `- ${line}`), ""] : []),
    "## Steps",
    ...steps,
    "",
    "## Diffstat",
    "```",
    job.result.diffstat,
    "```",
    "",
    "## Last agent output",
    (job.result.lastOutput ?? "(none)").trim(),
    "",
  ].join("\n");
  job.result.briefPath = path.join(runsDir(job.id), "brief.md");
  fs.writeFileSync(job.result.briefPath, brief, { mode: 0o600 });
}
