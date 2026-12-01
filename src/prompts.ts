import type { JobSpec } from "./spec.ts";

function bullets(items: string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

function specBlock(spec: JobSpec): string {
  const lines = [`# Job: ${spec.title}`, "", "## Goal", spec.goal, "", "## Acceptance criteria", bullets(spec.acceptance), "", "## Verification (run by the factory after you finish; all must exit 0)", bullets(spec.verify.map((command) => `\`${command}\``))];
  if (spec.paths.length) lines.push("", "## Scope", `Change files only under: ${spec.paths.map((entry) => `\`${entry}\``).join(", ")}. Changes elsewhere fail the job.`);
  return lines.join("\n");
}

const RULES = [
  "You are running unattended inside a dedicated git worktree created for this job. Nobody will answer questions; make reasonable decisions and note them.",
  "Make the smallest change that meets every acceptance criterion. Do not refactor unrelated code.",
  "Run the verification commands yourself before finishing and fix what fails.",
  "Do not push, open pull requests, or contact external services; pushes are disabled. Do not create other worktrees or switch branches.",
  "You may commit, but you do not have to: the factory commits whatever is left in the worktree.",
  "Finish with a short summary: what you changed, decisions you made, and anything a reviewer should check.",
];

export function buildPrompt(spec: JobSpec): string {
  return [specBlock(spec), "", "## Rules", bullets(RULES)].join("\n");
}

export function fixPrompt(spec: JobSpec, attempt: number, findings: string[]): string {
  return [
    specBlock(spec),
    "",
    `## Attempt ${attempt}: the previous attempt did not pass`,
    "The worktree already contains the previous attempt's commits. Fix these findings without starting over:",
    bullets(findings),
    "",
    "## Rules",
    bullets(RULES),
  ].join("\n");
}

export const REVIEW_TOOLS = ["read", "grep", "find", "ls"];

export function reviewPrompt(spec: JobSpec, diff: string, verifyLog: string): string {
  return [
    "You are a strict code reviewer. Decide whether this change meets the job's acceptance criteria. You can read files in the worktree; you cannot edit or run anything.",
    "",
    specBlock(spec),
    "",
    "## Verification output (already passed)",
    "```",
    verifyLog.slice(-6000),
    "```",
    "",
    "## Diff against the base commit",
    "```diff",
    diff,
    "```",
    "",
    "Judge each acceptance criterion from the diff and files, not from the author's claims. Also flag real defects: bugs, missing edge cases, unrelated changes, leaked secrets or debugging code. Ignore style nits.",
    "End your reply with exactly one fenced json block of this shape:",
    "```json",
    '{"pass": true, "criteria": [{"criterion": "...", "met": true, "evidence": "file:line or reason"}], "issues": ["blocking problem, if any"]}',
    "```",
    "`pass` is true only when every criterion is met and there are no blocking issues.",
  ].join("\n");
}

export type ReviewVerdict = { pass: boolean; criteria: { criterion: string; met: boolean; evidence?: string }[]; issues: string[] };

export function parseVerdict(value: unknown): ReviewVerdict | undefined {
  const raw = value as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object" || typeof raw.pass !== "boolean") return undefined;
  const criteria = Array.isArray(raw.criteria)
    ? raw.criteria.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object").map((entry) => ({ criterion: String(entry.criterion ?? ""), met: entry.met === true, evidence: typeof entry.evidence === "string" ? entry.evidence : undefined }))
    : [];
  const issues = Array.isArray(raw.issues) ? raw.issues.filter((issue): issue is string => typeof issue === "string" && !!issue.trim()) : [];
  // Never trust a pass that contradicts its own details.
  const pass = raw.pass && criteria.every((entry) => entry.met) && !issues.length;
  return { pass, criteria, issues };
}

export function verdictFindings(verdict: ReviewVerdict): string[] {
  return [...verdict.criteria.filter((entry) => !entry.met).map((entry) => `Acceptance criterion not met: ${entry.criterion}${entry.evidence ? ` (${entry.evidence})` : ""}`), ...verdict.issues.map((issue) => `Review issue: ${issue}`)];
}
