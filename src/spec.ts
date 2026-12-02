/**
 * Job specs: the contract between the person queuing work and the factory. A spec is only buildable when it says
 * what done looks like (acceptance criteria) and how to check it (verify commands); triage rejects anything vaguer,
 * because a vague spec produces confident wrong work that costs more to review than it saves.
 */

import type { SpecField } from "./definition.ts";

/** running: a drain is executing its steps; waiting: parked at a gate step until /factory approve or reject. */
export type JobStatus = "needs-spec" | "queued" | "running" | "waiting" | "ready" | "failed" | "cancelled";

export const ACTIVE_STATUSES: readonly JobStatus[] = ["running"];
export const TERMINAL_STATUSES: readonly JobStatus[] = ["ready", "failed", "cancelled"];

export type JobSpec = {
  title: string;
  goal: string;
  acceptance: string[];
  /** Job-specific check commands; command steps expand "{{spec.verify}}" to these. */
  verify: string[];
  /** Job-specific commands run once in the fresh worktree, after the factory.yaml setup. */
  setup: string[];
  /** Repo-relative paths the change should stay inside; empty means unrestricted. */
  paths: string[];
  /** Git ref the branch starts from; resolved to a commit when the job is queued. */
  base?: string;
  /** Pipeline from .factory/factory.yaml; defaults to its defaultPipeline. */
  pipeline?: string;
  maxCostUsd?: number;
};

export type JobSource = { type: "manual" } | { type: "tool" } | { type: "tdo"; ref: string; fileRef?: string };

export type SpecReview = { original: JobSpec; imported?: string; assumptions: string[] };

export type JobEvent = { at: string; status: JobStatus; note?: string };

export type JobResult = {
  branch?: string;
  worktree?: string;
  baseCommit?: string;
  commit?: string;
  diffstat?: string;
  costUsd: number;
  /** Findings from the last failing step, handed to the next step through {{findings}}. */
  findings?: string[];
  /** Final reply of the last agent step, available as {{lastOutput}}. */
  lastOutput?: string;
  failure?: string;
  briefPath?: string;
  /** Set by a pr step. */
  prUrl?: string;
};

export type JobProgress = {
  /** Pipeline name, fixed when the job is queued. */
  pipeline: string;
  /** Step to run next (or the gate being waited on); undefined before the worktree exists. */
  step?: string;
  stepRuns: Record<string, number>;
  totalRuns: number;
  waitingMessage?: string;
};

export type Job = {
  version: 1;
  id: string;
  /** Main checkout the job belongs to. */
  repo: string;
  spec: JobSpec;
  source: JobSource;
  review?: SpecReview;
  status: JobStatus;
  problems: string[];
  createdAt: string;
  updatedAt: string;
  history: JobEvent[];
  progress: JobProgress;
  result: JobResult;
};

const MIN_GOAL_CHARS = 20;

function vague(text: string): boolean {
  const normalized = text.trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "");
  if (/^(?:tbd|todo|n\/?a|placeholder|none|works?(?: correctly| as expected)?|done)$/i.test(normalized)) return true;
  return /^(?:(?:just )?(?:make|ensure) )?(?:(?:the |all )?(?:app|code|feature|change|tests?|build)|it|this|everything) (?:should )?(?:works?(?: correctly| as expected)?|better|passes?)$|^(?:fix|improve) (?:it|everything|(?:the )?(?:app|code|issue|bug|problem))$/i.test(normalized);
}

export const isVagueCriterion = (criterion: string): boolean => criterion.trim().length < 3 || vague(criterion);

/** Reject clear placeholders and shell constructs that explicitly mask failures, not arbitrary shell syntax. */
export function isNoopCheck(command: string): boolean {
  const noop = /^(?:(?:command|builtin)\s+)?(?:true|:)(?:\s|$)|^exit(?:\s+0)?\s*$|^(?:echo|printf)(?:\s+[^|;&]*)?$|^(?:(?:ba)?sh -c ['"]?(?:true|:|exit 0)['"]?|node -e ['"]process\.exit\(0\);?['"])$/;
  const text = command.trim();
  return noop.test(text)
    || /^(?:node|npm|pnpm|yarn|bun|python3?|cargo)\s+--(?:version|help)$/.test(text)
    || /^(?:true|:)\s*\|\|/.test(text)
    || /\|\|\s*(?:true|:|exit\s+0)(?:\s|$|[;&|])/.test(command)
    || /\|\|\s*(?:echo|printf)(?:\s+[^|;&]*)?$/.test(text)
    || /[;\n]\s*(?:true|:|exit\s+0)\s*(?:[#;].*)?$/.test(command)
    || command.split(/&&|;|\n/).every((part) => noop.test(part.trim()) || !part.trim() || part.trim().startsWith("#"))
    || /^(?:tbd|todo|n\/?a|placeholder|false)[.!?]*$/i.test(text);
}

function cleanList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.map((value) => (typeof value === "string" ? value.trim() : "")).filter(Boolean);
}

function positive(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : undefined;
}

/** Normalize loosely typed input (tool params, parsed text) into a spec. Throws only when there is no title. */
export function normalizeSpec(input: Record<string, unknown>): JobSpec {
  const title = typeof input.title === "string" ? input.title.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  if (!title) throw new Error("A job needs a title.");
  const optional = (key: string) => (typeof input[key] === "string" && (input[key] as string).trim() ? (input[key] as string).trim() : undefined);
  return {
    title,
    goal: typeof input.goal === "string" ? input.goal.trim() : "",
    acceptance: cleanList(input.acceptance),
    verify: cleanList(input.verify),
    setup: cleanList(input.setup),
    paths: cleanList(input.paths),
    base: optional("base"),
    pipeline: optional("pipeline"),
    maxCostUsd: positive(input.maxCostUsd),
  };
}

/**
 * Deterministic triage: returns what is missing. An empty list means the spec is buildable. This deliberately
 * rejects freely; a person fixes the spec with `/factory edit`.
 */
export function contentProblems(spec: JobSpec, require: readonly SpecField[]): Partial<Record<SpecField, string>> {
  const problems: Partial<Record<SpecField, string>> = {};
  const goal = spec.goal.replace(/^Relevant location: .*$/gm, "").trim();
  if (require.includes("goal") && goal.length < MIN_GOAL_CHARS) problems.goal = `Goal is missing or too short (${goal.length} chars; need ${MIN_GOAL_CHARS}+ describing the change).`;
  else if (goal && vague(goal)) problems.goal = "Goal is too vague: describe the requested change.";
  if (require.includes("acceptance") && !spec.acceptance.length) problems.acceptance = "No acceptance criteria: list what must be true when the job is done.";
  else if (spec.acceptance.some(isVagueCriterion)) problems.acceptance = "Acceptance criteria are too vague: describe observable outcomes.";
  if (require.includes("verify") && !spec.verify.length) problems.verify = "No verify commands: give at least one command that exits 0 only when the change works.";
  else if (spec.verify.some(isNoopCheck)) problems.verify = "Verify commands contain an obvious no-op or mask failures; use a real check.";
  return problems;
}

export function triage(spec: JobSpec, require: readonly SpecField[] = ["goal", "acceptance", "verify"]): string[] {
  const problems = Object.values(contentProblems(spec, require));
  for (const entry of spec.paths) {
    if (entry.startsWith("/") || entry.split("/").includes("..")) problems.push(`Path scope "${entry}" must be repo-relative and stay inside the repo.`);
  }
  return problems;
}

const LIST_KEYS = new Set(["verify", "setup", "paths"]);
const SCALAR_KEYS = new Set(["title", "pipeline", "base", "maxCostUsd"]);

/**
 * Editor format, so a spec can be written by hand:
 *
 *   title: Fix the flaky parser test
 *   verify: pnpm test
 *   paths: src/parser
 *   ---
 *   Goal prose...
 *
 *   ## Acceptance
 *   - criterion one
 *
 * Header keys `verify`, `setup`, and `paths` may repeat. Everything after `---` is the goal, except a trailing
 * `## Acceptance` section whose bullets become the acceptance criteria.
 */
export function parseSpecText(text: string): JobSpec {
  const lines = text.replace(/\r\n/g, "\n").split("\n").filter((line) => !line.startsWith("#!"));
  const divider = lines.findIndex((line) => line.trim() === "---");
  const header = divider === -1 ? lines : lines.slice(0, divider);
  const body = divider === -1 ? [] : lines.slice(divider + 1);
  const input: Record<string, unknown> = { verify: [], setup: [], paths: [] };
  for (const line of header) {
    if (!line.trim() || line.trim().startsWith("//")) continue;
    const match = /^\s*([A-Za-z]+)\s*:\s*(.*)$/.exec(line);
    if (!match) throw new Error(`Cannot parse header line: ${line}`);
    const [, key, value] = match;
    if (LIST_KEYS.has(key)) {
      if (value.trim()) (input[key] as string[]).push(value.trim());
    } else if (SCALAR_KEYS.has(key)) {
      if (key === "maxCostUsd" && value.trim() && positive(value) === undefined) throw new Error("maxCostUsd must be a positive number.");
      input[key] = value.trim();
    } else throw new Error(`Unknown header key "${key}". Use: ${[...SCALAR_KEYS, ...LIST_KEYS].join(", ")}.`);
  }
  const heading = body.findIndex((line) => /^#{1,6}\s*acceptance\b/i.test(line.trim()));
  const goalLines = heading === -1 ? body : body.slice(0, heading);
  const acceptance = heading === -1 ? [] : body.slice(heading + 1).map((line) => /^\s*(?:[-*]|\d+[.)])\s*(?:\[[ xX]\]\s*)?(.*)$/.exec(line)?.[1]?.trim() ?? "").filter(Boolean);
  input.goal = goalLines.join("\n").trim();
  input.acceptance = acceptance;
  return normalizeSpec(input);
}

export function formatSpecText(spec: Partial<JobSpec> & { title?: string }): string {
  const header = [`title: ${spec.title ?? ""}`];
  for (const command of spec.verify?.length ? spec.verify : [""]) header.push(`verify: ${command}`);
  for (const command of spec.setup ?? []) header.push(`setup: ${command}`);
  for (const entry of spec.paths ?? []) header.push(`paths: ${entry}`);
  if (spec.pipeline) header.push(`pipeline: ${spec.pipeline}`);
  if (spec.base) header.push(`base: ${spec.base}`);
  if (spec.maxCostUsd) header.push(`maxCostUsd: ${spec.maxCostUsd}`);
  const acceptance = (spec.acceptance?.length ? spec.acceptance : [""]).map((line) => `- ${line}`);
  return [...header, "---", spec.goal ?? "", "", "## Acceptance", ...acceptance, ""].join("\n");
}

export function slugify(text: string, max = 32): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/g, "");
  return slug || "job";
}
