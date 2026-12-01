/**
 * Job specs: the contract between the person queuing work and the factory. A spec is only buildable when it says
 * what done looks like (acceptance criteria) and how to check it (verify commands); triage rejects anything vaguer,
 * because a vague spec produces confident wrong work that costs more to review than it saves.
 */

export type JobStatus = "needs-spec" | "queued" | "building" | "verifying" | "reviewing" | "ready" | "failed" | "cancelled";

export const ACTIVE_STATUSES: readonly JobStatus[] = ["building", "verifying", "reviewing"];
export const TERMINAL_STATUSES: readonly JobStatus[] = ["ready", "failed", "cancelled"];

export type JobSpec = {
  title: string;
  goal: string;
  acceptance: string[];
  /** Shell commands run in the worktree after each build; all must exit 0. */
  verify: string[];
  /** Shell commands run once after the worktree is created (e.g. installing dependencies). */
  setup: string[];
  /** Repo-relative paths the change should stay inside; empty means unrestricted. */
  paths: string[];
  /** Git ref the branch starts from; resolved to a commit when the job is queued. */
  base?: string;
  model?: string;
  maxCostUsd?: number;
  timeoutMinutes?: number;
};

export type JobSource = { type: "manual" } | { type: "tool" } | { type: "tdo"; ref: string };

export type JobEvent = { at: string; status: JobStatus; note?: string };

export type JobResult = {
  branch?: string;
  worktree?: string;
  baseCommit?: string;
  commit?: string;
  diffstat?: string;
  costUsd: number;
  attempts: number;
  findings?: string[];
  failure?: string;
  briefPath?: string;
};

export type Job = {
  version: 1;
  id: string;
  /** Main checkout the job belongs to. */
  repo: string;
  spec: JobSpec;
  source: JobSource;
  status: JobStatus;
  problems: string[];
  createdAt: string;
  updatedAt: string;
  history: JobEvent[];
  result: JobResult;
};

const MIN_GOAL_CHARS = 20;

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
    model: optional("model"),
    maxCostUsd: positive(input.maxCostUsd),
    timeoutMinutes: positive(input.timeoutMinutes),
  };
}

/**
 * Deterministic triage: returns what is missing. An empty list means the spec is buildable. This deliberately
 * rejects freely; a person fixes the spec with `/factory edit`.
 */
export function triage(spec: JobSpec): string[] {
  const problems: string[] = [];
  if (spec.goal.length < MIN_GOAL_CHARS) problems.push(`Goal is missing or too short (${spec.goal.length} chars; need ${MIN_GOAL_CHARS}+ describing the change).`);
  if (!spec.acceptance.length) problems.push("No acceptance criteria: list what must be true when the job is done.");
  if (!spec.verify.length) problems.push("No verify commands: give at least one command that exits 0 only when the change works.");
  for (const entry of spec.paths) {
    if (entry.startsWith("/") || entry.split("/").includes("..")) problems.push(`Path scope "${entry}" must be repo-relative and stay inside the repo.`);
  }
  return problems;
}

const LIST_KEYS = new Set(["verify", "setup", "paths"]);
const SCALAR_KEYS = new Set(["title", "base", "model", "maxCostUsd", "timeoutMinutes"]);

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
    } else if (SCALAR_KEYS.has(key)) input[key] = value.trim();
    else throw new Error(`Unknown header key "${key}". Use: ${[...SCALAR_KEYS, ...LIST_KEYS].join(", ")}.`);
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
  if (spec.base) header.push(`base: ${spec.base}`);
  if (spec.model) header.push(`model: ${spec.model}`);
  if (spec.maxCostUsd) header.push(`maxCostUsd: ${spec.maxCostUsd}`);
  if (spec.timeoutMinutes) header.push(`timeoutMinutes: ${spec.timeoutMinutes}`);
  const acceptance = (spec.acceptance?.length ? spec.acceptance : [""]).map((line) => `- ${line}`);
  return [...header, "---", spec.goal ?? "", "", "## Acceptance", ...acceptance, ""].join("\n");
}

export function slugify(text: string, max = 32): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/g, "");
  return slug || "job";
}
