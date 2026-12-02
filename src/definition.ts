/**
 * Loads a repo's `.factory/` directory: `factory.yaml` (pipelines, steps, transitions, limits, setup, spec rules)
 * and `workers/<name>/` (worker.yaml, AGENTS.md, skills/). A repo without `.factory/` gets the bundled default in
 * `defaults/factory/`, which `/factory init` copies into the repo as a starting point.
 *
 * Validation is strict and names the exact YAML path of each problem, because a typo in a transition otherwise
 * shows up hours later as a job that went somewhere unexpected.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { checkTemplate } from "./template.ts";

export const FACTORY_DIRNAME = ".factory";
export const DEFAULTS_DIR = fileURLToPath(new URL("../defaults/factory/", import.meta.url));

/** Targets that end a job instead of naming a step. */
export const TERMINALS = ["done", "failed"] as const;
export type Terminal = (typeof TERMINALS)[number];
export const OUTCOMES = ["pass", "fail", "error"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export const SPEC_FIELDS = ["goal", "acceptance", "verify"] as const;
export type SpecField = (typeof SPEC_FIELDS)[number];

type StepBase = {
  name: string;
  /** Next step (or terminal) per outcome. Defaults: pass → next step in order (or done), fail/error → failed. */
  on: Record<Outcome, string>;
  /** Runs of this step per job before the job fails; stops fix loops from spinning. */
  maxRuns: number;
};

export type AgentStep = StepBase & {
  type: "agent";
  worker: string;
  /** Prompt template text (inline or loaded from a file under .factory/). */
  prompt: string;
  /** completion: pass when the agent finishes; verdict: the agent's JSON verdict decides. */
  outcome: "completion" | "verdict";
  /** Commit the worktree after the agent runs. */
  commit: boolean;
  /** Fail when the branch has no changes against the base after this step. */
  requireChanges: boolean;
  model?: string;
  thinking?: string;
};

export type CommandStep = StepBase & {
  type: "command";
  /** Shell commands; the item "{{spec.verify}}" or "{{spec.setup}}" expands to the job's commands. */
  run: string[];
  timeoutMinutes?: number;
};

export type ScopeStep = StepBase & { type: "scope" };

/** Pauses the job until a person runs /factory approve (pass) or /factory reject (fail). */
export type GateStep = StepBase & { type: "gate"; message: string };

/**
 * Pushes the job branch and opens a pull request with `gh`. The factory runs this itself, outside any child agent,
 * so agents still cannot push; only a step the repo's definition names (and the user trusted) publishes anything.
 */
export type PrStep = StepBase & {
  type: "pr";
  remote: string;
  /** Base branch for the PR; defaults to the remote's default branch. */
  base?: string;
  draft: boolean;
  /** Templates; the title defaults to the spec title, the body to a summary of the job. */
  title: string;
  body: string;
  labels: string[];
};

export type Step = AgentStep | CommandStep | ScopeStep | GateStep | PrStep;

export type Pipeline = { name: string; description?: string; start: string; steps: Record<string, Step>; order: string[] };

export type Worker = {
  name: string;
  dir?: string;
  description?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  maxCostUsd?: number;
  timeoutMinutes?: number;
  inherit: { skills: boolean; contextFiles: boolean; extensions: boolean; mcp: boolean };
  /** Absolute paths: worker AGENTS.md, skills/ dir, extra extensions. */
  agentsFile?: string;
  skillsDir?: string;
  extensions: string[];
  /**
   * The child's assistant messages must come from this provider/model (or provider/*). Pi falls back to its default
   * model in some cases; with this set, a run on any other model is an error instead of silently "working".
   */
  requireModel?: string;
};

export type Limits = {
  maxConcurrent?: number;
  maxCostUsdPerJob?: number;
  maxCostUsdPerDay?: number;
  /** Total step runs per job across all steps. */
  maxSteps: number;
  commandTimeoutMinutes?: number;
  branchPrefix?: string;
};

export type FactoryDefinition = {
  /** The directory the definition came from (repo .factory/ or the bundled default). */
  root: string;
  builtin: boolean;
  defaultPipeline: string;
  pipelines: Record<string, Pipeline>;
  workers: Record<string, Worker>;
  setup: string[];
  specRequire: SpecField[];
  /** Spec titles must match this (e.g. Conventional Commits, since titles become commit and PR titles). */
  titlePattern?: RegExp;
  limits: Limits;
  /** Content hash of every file under root, for trust approval. */
  hash: string;
};

export class DefinitionError extends Error {
  readonly root: string;
  readonly problems: string[];
  constructor(root: string, problems: string[]) {
    super(`Invalid factory definition in ${root}:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.root = root;
    this.problems = problems;
  }
}

const STEP_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
/** The only templating allowed in command steps: a whole list item replaced by the spec's own commands. */
export const SPEC_COMMAND_LISTS = ["{{spec.verify}}", "{{spec.setup}}"];

export const DEFAULT_PR_BODY = [
  "{{spec.goal}}",
  "",
  "{{#spec.acceptance}}",
  "## Acceptance criteria",
  "{{spec.acceptance}}",
  "{{/spec.acceptance}}",
  "",
  "## Changes",
  "```",
  "{{diffstat}}",
  "```",
  "",
  "---",
  "Built by pi-factory, job `{{job.id}}`, pipeline `{{pipeline}}`.",
].join("\n");
const RESERVED = new Set<string>(TERMINALS);
const PIPELINE_KEYS = new Set(["description", "start", "steps"]);
const STEP_KEYS: Record<Step["type"], Set<string>> = {
  agent: new Set(["type", "on", "maxRuns", "worker", "prompt", "outcome", "commit", "requireChanges", "model", "thinking"]),
  command: new Set(["type", "on", "maxRuns", "run", "timeoutMinutes"]),
  scope: new Set(["type", "on", "maxRuns"]),
  gate: new Set(["type", "on", "maxRuns", "message"]),
  pr: new Set(["type", "on", "maxRuns", "remote", "base", "draft", "title", "body", "labels"]),
};
const TOP_KEYS = new Set(["version", "defaultPipeline", "pipelines", "setup", "spec", "limits"]);
const WORKER_KEYS = new Set(["description", "model", "requireModel", "thinking", "tools", "maxCostUsd", "timeoutMinutes", "inherit", "extensions"]);
const INHERIT_KEYS = ["skills", "contextFiles", "extensions", "mcp"] as const;
const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => !!value && typeof value === "object" && !Array.isArray(value);

/** Where a repo's definition lives, or undefined when it has none. */
export function repoFactoryDir(repo: string): string | undefined {
  const dir = path.join(repo, FACTORY_DIRNAME);
  return fs.existsSync(path.join(dir, "factory.yaml")) ? dir : undefined;
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out;
}

export function hashDir(root: string): string {
  const hash = createHash("sha256");
  for (const file of listFiles(root)) {
    hash.update(path.relative(root, file)).update("\0").update(fs.readFileSync(file)).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** Load the repo's definition, falling back to the bundled default. Throws DefinitionError with every problem. */
export function loadDefinition(repo: string): FactoryDefinition {
  const dir = repoFactoryDir(repo);
  return loadDefinitionFrom(dir ?? DEFAULTS_DIR, !dir);
}

export function loadDefinitionFrom(root: string, builtin = false): FactoryDefinition {
  // Trust is keyed by root, so resolve symlinks (e.g. macOS /var → /private/var) to one canonical path.
  root = fs.existsSync(root) ? fs.realpathSync(root) : root;
  const problems: string[] = [];
  let raw: unknown;
  try {
    raw = parseYaml(fs.readFileSync(path.join(root, "factory.yaml"), "utf8"));
  } catch (error) {
    throw new DefinitionError(root, [`factory.yaml: ${(error as Error).message}`]);
  }
  if (!isObj(raw)) throw new DefinitionError(root, ["factory.yaml must be a mapping."]);
  for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key)) problems.push(`${key}: unknown key (expected one of ${[...TOP_KEYS].join(", ")}).`);
  if (raw.version !== undefined && raw.version !== 1) problems.push(`version: only version 1 is supported.`);

  const workers = loadWorkers(root, problems);
  const pipelines: Record<string, Pipeline> = {};
  if (!isObj(raw.pipelines) || !Object.keys(raw.pipelines).length) problems.push("pipelines: define at least one pipeline.");
  else for (const [name, value] of Object.entries(raw.pipelines)) {
    const pipeline = parsePipeline(root, name, value, workers, problems);
    if (pipeline) pipelines[name] = pipeline;
  }
  const defaultPipeline = typeof raw.defaultPipeline === "string" ? raw.defaultPipeline : Object.keys(pipelines)[0] ?? "default";
  if (isObj(raw.pipelines) && !(defaultPipeline in (raw.pipelines as Obj))) problems.push(`defaultPipeline: no pipeline named "${defaultPipeline}".`);

  const setup = stringList(raw.setup, "setup", problems);
  let specRequire: SpecField[] = [...SPEC_FIELDS];
  let titlePattern: RegExp | undefined;
  if (raw.spec !== undefined) {
    if (!isObj(raw.spec)) problems.push("spec: must be a mapping.");
    else {
      for (const key of Object.keys(raw.spec)) if (key !== "require" && key !== "titlePattern") problems.push(`spec.${key}: unknown key (expected require, titlePattern).`);
      if (raw.spec.titlePattern !== undefined) {
        try {
          if (typeof raw.spec.titlePattern !== "string") throw new Error("must be a string");
          titlePattern = new RegExp(raw.spec.titlePattern);
        } catch (error) {
          problems.push(`spec.titlePattern: ${(error as Error).message}`);
        }
      }
      if (raw.spec.require !== undefined) {
        const list = stringList(raw.spec.require, "spec.require", problems);
        const bad = list.filter((field) => !(SPEC_FIELDS as readonly string[]).includes(field));
        if (bad.length) problems.push(`spec.require: unknown field(s) ${bad.join(", ")} (expected ${SPEC_FIELDS.join(", ")}).`);
        specRequire = list.filter((field): field is SpecField => (SPEC_FIELDS as readonly string[]).includes(field));
      }
    }
  }
  const limits = parseLimits(raw.limits, problems);
  if (problems.length) throw new DefinitionError(root, problems);
  return { root, builtin, defaultPipeline, pipelines, workers, setup, specRequire, titlePattern, limits, hash: hashDir(root) };
}

function stringList(value: unknown, where: string, problems: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    problems.push(`${where}: must be a list of non-empty strings.`);
    return [];
  }
  return value.map((item) => (item as string).trim());
}

function positiveNumber(value: unknown, where: string, problems: string[], integer = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    problems.push(`${where}: must be a positive ${integer ? "integer" : "number"}.`);
    return undefined;
  }
  return value;
}

function parseLimits(value: unknown, problems: string[]): Limits {
  const limits: Limits = { maxSteps: 20 };
  if (value === undefined) return limits;
  if (!isObj(value)) {
    problems.push("limits: must be a mapping.");
    return limits;
  }
  const known = new Set(["maxConcurrent", "maxCostUsdPerJob", "maxCostUsdPerDay", "maxSteps", "commandTimeoutMinutes", "branchPrefix"]);
  for (const key of Object.keys(value)) if (!known.has(key)) problems.push(`limits.${key}: unknown key.`);
  limits.maxConcurrent = positiveNumber(value.maxConcurrent, "limits.maxConcurrent", problems, true);
  limits.maxCostUsdPerJob = positiveNumber(value.maxCostUsdPerJob, "limits.maxCostUsdPerJob", problems);
  limits.maxCostUsdPerDay = positiveNumber(value.maxCostUsdPerDay, "limits.maxCostUsdPerDay", problems);
  limits.maxSteps = positiveNumber(value.maxSteps, "limits.maxSteps", problems, true) ?? 20;
  limits.commandTimeoutMinutes = positiveNumber(value.commandTimeoutMinutes, "limits.commandTimeoutMinutes", problems);
  if (value.branchPrefix !== undefined) {
    if (typeof value.branchPrefix !== "string" || !/^[A-Za-z0-9._/-]*$/.test(value.branchPrefix)) problems.push("limits.branchPrefix: must be a string of branch-safe characters.");
    else limits.branchPrefix = value.branchPrefix;
  }
  return limits;
}

function loadWorkers(root: string, problems: string[]): Record<string, Worker> {
  const workers: Record<string, Worker> = {};
  const dir = path.join(root, "workers");
  if (!fs.existsSync(dir)) return workers;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const where = `workers/${name}`;
    if (!STEP_NAME.test(name)) {
      problems.push(`${where}: worker names must be lowercase letters, digits, - or _.`);
      continue;
    }
    const workerDir = path.join(dir, name);
    let raw: unknown = {};
    const yamlPath = path.join(workerDir, "worker.yaml");
    if (fs.existsSync(yamlPath)) {
      try {
        raw = parseYaml(fs.readFileSync(yamlPath, "utf8")) ?? {};
      } catch (error) {
        problems.push(`${where}/worker.yaml: ${(error as Error).message}`);
        continue;
      }
    }
    if (!isObj(raw)) {
      problems.push(`${where}/worker.yaml: must be a mapping.`);
      continue;
    }
    for (const key of Object.keys(raw)) if (!WORKER_KEYS.has(key)) problems.push(`${where}/worker.yaml: unknown key "${key}" (expected one of ${[...WORKER_KEYS].join(", ")}).`);
    const inherit = { skills: false, contextFiles: true, extensions: true, mcp: false };
    if (raw.inherit !== undefined) {
      if (!isObj(raw.inherit)) problems.push(`${where}/worker.yaml: inherit must be a mapping.`);
      else for (const [key, value] of Object.entries(raw.inherit)) {
        if (!(INHERIT_KEYS as readonly string[]).includes(key)) problems.push(`${where}/worker.yaml: inherit.${key} is unknown (expected ${INHERIT_KEYS.join(", ")}).`);
        else if (typeof value !== "boolean") problems.push(`${where}/worker.yaml: inherit.${key} must be true or false.`);
        else inherit[key as (typeof INHERIT_KEYS)[number]] = value;
      }
    }
    const str = (key: string) => (typeof raw[key as keyof typeof raw] === "string" && (raw as Obj)[key] !== "" ? ((raw as Obj)[key] as string).trim() : undefined);
    const thinking = str("thinking");
    const requireModel = str("requireModel");
    if (requireModel && !/^[^/\s]+\/[^\s]+$/.test(requireModel)) problems.push(`${where}/worker.yaml: requireModel must be provider/model or provider/*.`);
    if (thinking && !THINKING.has(thinking)) problems.push(`${where}/worker.yaml: thinking must be one of ${[...THINKING].join(", ")}.`);
    const extensions = stringList(raw.extensions, `${where}/worker.yaml: extensions`, problems).map((entry) => path.resolve(workerDir, entry));
    for (const extension of extensions) if (!fs.existsSync(extension)) problems.push(`${where}/worker.yaml: extension ${extension} does not exist.`);
    const tools = raw.tools === undefined ? undefined : stringList(raw.tools, `${where}/worker.yaml: tools`, problems);
    if (tools && !tools.length) problems.push(`${where}/worker.yaml: tools must not be empty; omit it for Pi's defaults.`);
    const agentsFile = path.join(workerDir, "AGENTS.md");
    const skillsDir = path.join(workerDir, "skills");
    workers[name] = {
      name,
      dir: workerDir,
      description: str("description"),
      model: str("model"),
      thinking,
      tools,
      maxCostUsd: positiveNumber(raw.maxCostUsd, `${where}/worker.yaml: maxCostUsd`, problems),
      timeoutMinutes: positiveNumber(raw.timeoutMinutes, `${where}/worker.yaml: timeoutMinutes`, problems),
      inherit,
      agentsFile: fs.existsSync(agentsFile) ? agentsFile : undefined,
      skillsDir: fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory() ? skillsDir : undefined,
      extensions,
      requireModel,
    };
  }
  return workers;
}

/** A prompt value naming an existing file under .factory/ loads that file; anything else is inline text. */
function resolvePrompt(root: string, value: string, where: string, problems: string[]): string {
  const trimmed = value.trim();
  if (!trimmed.includes("\n") && /\.(md|txt)$/i.test(trimmed)) {
    const file = path.resolve(root, trimmed);
    if (path.relative(root, file).startsWith("..")) {
      problems.push(`${where}: prompt file must be inside .factory/.`);
      return "";
    }
    if (!fs.existsSync(file)) {
      problems.push(`${where}: prompt file ${trimmed} does not exist.`);
      return "";
    }
    return fs.readFileSync(file, "utf8");
  }
  return value;
}

function parsePipeline(root: string, name: string, value: unknown, workers: Record<string, Worker>, problems: string[]): Pipeline | undefined {
  const where = `pipelines.${name}`;
  if (!STEP_NAME.test(name)) problems.push(`${where}: pipeline names must be lowercase letters, digits, - or _.`);
  if (!isObj(value)) {
    problems.push(`${where}: must be a mapping with steps.`);
    return undefined;
  }
  for (const key of Object.keys(value)) if (!PIPELINE_KEYS.has(key)) problems.push(`${where}.${key}: unknown key (expected ${[...PIPELINE_KEYS].join(", ")}).`);
  if (!isObj(value.steps) || !Object.keys(value.steps).length) {
    problems.push(`${where}.steps: define at least one step (a mapping of step name to step).`);
    return undefined;
  }
  const order = Object.keys(value.steps);
  const steps: Record<string, Step> = {};
  for (const [index, stepName] of order.entries()) {
    const stepWhere = `${where}.steps.${stepName}`;
    if (!STEP_NAME.test(stepName) || RESERVED.has(stepName)) {
      problems.push(`${stepWhere}: step names must be lowercase letters, digits, - or _, and not ${TERMINALS.join(" or ")}.`);
      continue;
    }
    const step = parseStep(root, stepName, (value.steps as Obj)[stepName], order[index + 1], stepWhere, workers, problems);
    if (step) steps[stepName] = step;
  }
  const start = typeof value.start === "string" ? value.start : order[0];
  if (!(start in steps) && order.includes(start) === false) problems.push(`${where}.start: no step named "${start}".`);
  for (const step of Object.values(steps)) {
    for (const outcome of OUTCOMES) {
      const target = step.on[outcome];
      if (!RESERVED.has(target) && !(target in (value.steps as Obj))) problems.push(`${where}.steps.${step.name}.on.${outcome}: "${target}" is not a step or one of ${TERMINALS.join(", ")}.`);
    }
  }
  return { name, description: typeof value.description === "string" ? value.description : undefined, start, steps, order };
}

function parseStep(root: string, name: string, value: unknown, nextName: string | undefined, where: string, workers: Record<string, Worker>, problems: string[]): Step | undefined {
  if (!isObj(value)) {
    problems.push(`${where}: must be a mapping with a type.`);
    return undefined;
  }
  const type = value.type;
  if (type !== "agent" && type !== "command" && type !== "scope" && type !== "gate" && type !== "pr") {
    problems.push(`${where}.type: must be agent, command, scope, gate, or pr.`);
    return undefined;
  }
  for (const key of Object.keys(value)) if (!STEP_KEYS[type].has(key)) problems.push(`${where}.${key}: not valid for a ${type} step (expected ${[...STEP_KEYS[type]].join(", ")}).`);
  const on: Record<Outcome, string> = { pass: nextName ?? "done", fail: "failed", error: "failed" };
  if (value.on !== undefined) {
    if (!isObj(value.on)) problems.push(`${where}.on: must map pass/fail/error to a step name or ${TERMINALS.join("/")}.`);
    else for (const [outcome, target] of Object.entries(value.on)) {
      if (!(OUTCOMES as readonly string[]).includes(outcome)) problems.push(`${where}.on.${outcome}: unknown outcome (expected ${OUTCOMES.join(", ")}).`);
      else if (typeof target !== "string") problems.push(`${where}.on.${outcome}: must be a step name or ${TERMINALS.join("/")}.`);
      else on[outcome as Outcome] = target;
    }
  }
  const maxRuns = positiveNumber(value.maxRuns, `${where}.maxRuns`, problems, true) ?? 3;
  const base = { name, on, maxRuns };
  if (type === "scope") return { ...base, type };
  if (type === "gate") return { ...base, type, message: typeof value.message === "string" ? value.message : `Approve step "${name}" to continue.` };
  if (type === "pr") {
    const text = (key: string, fallback: string) => {
      if (value[key] === undefined) return fallback;
      if (typeof value[key] !== "string" || !(value[key] as string).trim()) {
        problems.push(`${where}.${key}: must be a non-empty string.`);
        return fallback;
      }
      return value[key] as string;
    };
    const title = text("title", "{{spec.title}}");
    const body = text("body", DEFAULT_PR_BODY);
    for (const [key, template] of [["title", title], ["body", body]] as const) for (const problem of checkTemplate(template)) problems.push(`${where}.${key}: ${problem}`);
    if (value.draft !== undefined && typeof value.draft !== "boolean") problems.push(`${where}.draft: must be true or false.`);
    const remote = text("remote", "origin");
    if (!/^[A-Za-z0-9._-]+$/.test(remote)) problems.push(`${where}.remote: must be a git remote name.`);
    const prBase = value.base === undefined ? undefined : text("base", "main");
    if (prBase && !/^[A-Za-z0-9._/-]+$/.test(prBase)) problems.push(`${where}.base: must be a branch name.`);
    return { ...base, maxRuns: positiveNumber(value.maxRuns, `${where}.maxRuns`, problems, true) ?? 1, type, remote, base: prBase, draft: value.draft === true, title, body, labels: stringList(value.labels, `${where}.labels`, problems) };
  }
  if (type === "command") {
    const run = stringList(value.run, `${where}.run`, problems);
    if (!run.length) problems.push(`${where}.run: list at least one command.`);
    for (const command of run) if (/\{\{/.test(command) && !SPEC_COMMAND_LISTS.includes(command)) problems.push(`${where}.run: "${command}" — only a whole item of ${SPEC_COMMAND_LISTS.join(" or ")} is expanded in commands.`);
    return { ...base, type, run, timeoutMinutes: positiveNumber(value.timeoutMinutes, `${where}.timeoutMinutes`, problems) };
  }
  const worker = typeof value.worker === "string" ? value.worker : "";
  if (!worker) problems.push(`${where}.worker: name a worker from .factory/workers/.`);
  else if (!workers[worker]) problems.push(`${where}.worker: no worker "${worker}" (found: ${Object.keys(workers).join(", ") || "none"}).`);
  if (typeof value.prompt !== "string" || !value.prompt.trim()) problems.push(`${where}.prompt: give inline prompt text or a .md file under .factory/.`);
  const outcome = value.outcome ?? "completion";
  if (outcome !== "completion" && outcome !== "verdict") problems.push(`${where}.outcome: must be completion or verdict.`);
  const bool = (key: string, fallback: boolean) => {
    if (value[key] === undefined) return fallback;
    if (typeof value[key] !== "boolean") problems.push(`${where}.${key}: must be true or false.`);
    return value[key] === true;
  };
  const thinking = typeof value.thinking === "string" ? value.thinking : undefined;
  if (thinking && !THINKING.has(thinking)) problems.push(`${where}.thinking: must be one of ${[...THINKING].join(", ")}.`);
  const prompt = typeof value.prompt === "string" ? resolvePrompt(root, value.prompt, `${where}.prompt`, problems) : "";
  for (const problem of checkTemplate(prompt)) problems.push(`${where}.prompt: ${problem}`);
  return {
    ...base,
    type,
    worker,
    prompt,
    outcome: outcome === "verdict" ? "verdict" : "completion",
    commit: bool("commit", true),
    requireChanges: bool("requireChanges", false),
    model: typeof value.model === "string" ? value.model : undefined,
    thinking,
  };
}

/** One-line-per-step summary for /factory check. */
export function describeDefinition(definition: FactoryDefinition): string {
  const lines = [`Factory definition: ${definition.builtin ? "built-in default (no .factory/ in this repo; /factory init to customize)" : definition.root}`, `hash: ${definition.hash}`];
  for (const pipeline of Object.values(definition.pipelines)) {
    lines.push("", `pipeline ${pipeline.name}${pipeline.name === definition.defaultPipeline ? " (default)" : ""}${pipeline.description ? ` — ${pipeline.description}` : ""}`);
    for (const stepName of pipeline.order) {
      const step = pipeline.steps[stepName];
      if (!step) continue;
      const what = step.type === "agent" ? `agent ${step.worker}${step.outcome === "verdict" ? " (verdict)" : ""}` : step.type === "command" ? `command ×${step.run.length}` : step.type === "pr" ? `pr → ${step.remote}${step.base ? `/${step.base}` : ""}${step.draft ? " (draft)" : ""}` : step.type;
      lines.push(`  ${stepName === pipeline.start ? "▶" : " "} ${stepName}: ${what}  pass→${step.on.pass} fail→${step.on.fail} error→${step.on.error}  max ${step.maxRuns}`);
    }
  }
  lines.push("", "workers:");
  for (const worker of Object.values(definition.workers)) {
    const parts = [worker.model ?? "default model", worker.requireModel ? `requires ${worker.requireModel}` : "", worker.tools ? `tools ${worker.tools.join(",")}` : "default tools", worker.agentsFile ? "AGENTS.md" : "", worker.skillsDir ? "skills/" : ""].filter(Boolean);
    lines.push(`  ${worker.name}: ${parts.join(", ")}`);
  }
  return lines.join("\n");
}
