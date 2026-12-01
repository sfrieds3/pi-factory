import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FactoryDefinition } from "./definition.ts";

export type EffectiveLimits = {
  maxConcurrent: number;
  maxCostUsdPerJob: number;
  maxCostUsdPerDay: number;
  maxSteps: number;
  commandTimeoutMinutes: number;
  branchPrefix: string;
};

export const DEFAULT_LIMITS: EffectiveLimits = {
  maxConcurrent: 2,
  maxCostUsdPerJob: 5,
  maxCostUsdPerDay: 25,
  maxSteps: 20,
  commandTimeoutMinutes: 10,
  branchPrefix: "factory/",
};

function agentDir(): string {
  return process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

/** The user's own caps: `"factory": { ... }` in ~/.pi/agent/settings.json. */
export function userLimits(): Partial<EffectiveLimits> {
  try {
    const section = JSON.parse(fs.readFileSync(path.join(agentDir(), "settings.json"), "utf8"))?.factory;
    if (!section || typeof section !== "object") return {};
    const out: Partial<EffectiveLimits> = {};
    for (const key of ["maxConcurrent", "maxCostUsdPerJob", "maxCostUsdPerDay", "maxSteps", "commandTimeoutMinutes"] as const) {
      const value = section[key];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = value;
    }
    if (typeof section.branchPrefix === "string") out.branchPrefix = section.branchPrefix;
    return out;
  } catch {
    return {};
  }
}

/**
 * defaults ← user settings ← repo factory.yaml, except money: a repo can lower the user's cost caps but never raise
 * them, since the repo's definition is code someone else may have written.
 */
export function effectiveLimits(definition: FactoryDefinition, user: Partial<EffectiveLimits> = userLimits()): EffectiveLimits {
  const base = { ...DEFAULT_LIMITS, ...user };
  const repo = definition.limits;
  return {
    maxConcurrent: repo.maxConcurrent ?? base.maxConcurrent,
    maxSteps: repo.maxSteps ?? base.maxSteps,
    commandTimeoutMinutes: repo.commandTimeoutMinutes ?? base.commandTimeoutMinutes,
    branchPrefix: repo.branchPrefix ?? base.branchPrefix,
    maxCostUsdPerJob: Math.min(base.maxCostUsdPerJob, repo.maxCostUsdPerJob ?? Infinity),
    maxCostUsdPerDay: Math.min(base.maxCostUsdPerDay, repo.maxCostUsdPerDay ?? Infinity),
  };
}
