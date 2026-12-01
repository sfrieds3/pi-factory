import type { Worker } from "./definition.ts";

/**
 * CLI flags that give a child Pi exactly the worker's setup: its AGENTS.md appended to the system prompt, its
 * skills/ directory, its extensions, and only the parts of the user's global setup the worker opts into.
 *
 * By default a worker keeps context files (the repo's own AGENTS.md matters for coding) and extensions, but drops
 * the user's global skills and MCP servers, which are tuned for interactive work and cost tokens on every job.
 */
export function workerArgs(worker: Worker): string[] {
  const args: string[] = [];
  if (!worker.inherit.skills) args.push("--no-skills");
  if (!worker.inherit.contextFiles) args.push("--no-context-files");
  if (!worker.inherit.extensions) args.push("--no-extensions");
  if (!worker.inherit.mcp) args.push("--no-mcp");
  if (worker.skillsDir) args.push("--skill", worker.skillsDir);
  for (const extension of worker.extensions) args.push("--extension", extension);
  if (worker.agentsFile) args.push("--append-system-prompt", worker.agentsFile);
  return args;
}
