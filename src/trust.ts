/**
 * A repo's .factory/ runs shell commands and steers agents, so it is code. Before the first drain (and after any
 * change to it) the user approves the exact content hash, the same way Pi gates project-local resources.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { FactoryDefinition } from "./definition.ts";
import { factoryDir } from "./store.ts";

function trustFile(): string {
  return path.join(factoryDir(), "trust.json");
}

function readTrust(): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(trustFile(), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function isTrusted(definition: FactoryDefinition): boolean {
  return definition.builtin || readTrust()[definition.root] === definition.hash;
}

export function trust(definition: FactoryDefinition): void {
  const all = readTrust();
  all[definition.root] = definition.hash;
  fs.mkdirSync(path.dirname(trustFile()), { recursive: true });
  fs.writeFileSync(trustFile(), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
}
