import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** `"factory": { ... }` in ~/.pi/agent/settings.json, overridden per project by <repo>/.pi/settings.json. */
export type FactoryConfig = {
  /** Jobs built at the same time by one drain. */
  maxConcurrent: number;
  /** Build + fix + review attempts per job before it fails. */
  maxAttempts: number;
  /** Default per-job spend cap (USD), overridable by the spec. */
  maxCostUsdPerJob: number;
  /** Drains stop starting jobs once today's spend reaches this (USD). */
  maxCostUsdPerDay: number;
  /** Default per-attempt wall time for the build child, overridable by the spec. */
  timeoutMinutes: number;
  /** Wall time for each setup or verify command. */
  commandTimeoutMinutes: number;
  /** Optional model selectors (provider/model); omitted means the child uses Pi's default. */
  buildModel?: string;
  reviewModel?: string;
  buildThinking?: string;
  reviewThinking?: string;
  branchPrefix: string;
};

export const DEFAULT_CONFIG: FactoryConfig = {
  maxConcurrent: 2,
  maxAttempts: 2,
  maxCostUsdPerJob: 5,
  maxCostUsdPerDay: 25,
  timeoutMinutes: 30,
  commandTimeoutMinutes: 10,
  branchPrefix: "factory/",
};

function readFactorySection(file: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const section = parsed?.factory;
    return section && typeof section === "object" && !Array.isArray(section) ? section : {};
  } catch {
    return {};
  }
}

function agentDir(): string {
  return process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function loadConfig(repo?: string): FactoryConfig {
  const merged: Record<string, unknown> = { ...readFactorySection(path.join(agentDir(), "settings.json")), ...(repo ? readFactorySection(path.join(repo, ".pi", "settings.json")) : {}) };
  const config: FactoryConfig = { ...DEFAULT_CONFIG };
  const num = (key: keyof FactoryConfig, min: number, max: number, integer = false) => {
    const value = merged[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value))) (config as Record<string, unknown>)[key] = value;
  };
  num("maxConcurrent", 1, 8, true);
  num("maxAttempts", 1, 5, true);
  num("maxCostUsdPerJob", 0.01, 1000);
  num("maxCostUsdPerDay", 0.01, 10000);
  num("timeoutMinutes", 1, 600);
  num("commandTimeoutMinutes", 1, 600);
  for (const key of ["buildModel", "reviewModel", "buildThinking", "reviewThinking", "branchPrefix"] as const) {
    if (typeof merged[key] === "string" && (merged[key] as string).trim()) config[key] = (merged[key] as string).trim();
  }
  return config;
}
