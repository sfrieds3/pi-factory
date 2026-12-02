/**
 * Tiny prompt templating for .factory/ prompts:
 *
 *   {{name}}                 a value; lists render as "- item" lines, empty values as ""
 *   {{#name}} … {{/name}}    included only when name is non-empty
 *   {{^name}} … {{/name}}    included only when name is empty
 *
 * Variables are a closed set (TEMPLATE_VARS) so a typo is caught when the definition loads, not when a prompt
 * silently renders a blank. Values are resolved lazily, so a prompt that never mentions {{diff}} never pays for it.
 */

export const TEMPLATE_VARS = [
  "spec.title",
  "spec.goal",
  "spec.acceptance",
  "spec.verify",
  "spec.setup",
  "spec.paths",
  "findings",
  "lastOutput",
  "diff",
  "diffstat",
  "changedFiles",
  "run",
  "step",
  "pipeline",
  "job.id",
  "branch",
  "worktree",
  "base",
  "prUrl",
] as const;
export type TemplateVar = (typeof TEMPLATE_VARS)[number];
export type TemplateValue = string | string[] | number | undefined;
export type TemplateResolver = (name: TemplateVar) => TemplateValue | Promise<TemplateValue>;

const TAG = /\{\{\s*([#^/]?)\s*([A-Za-z][A-Za-z0-9_.]*)\s*\}\}/g;

/** Unknown variables and unbalanced sections, as human-readable problems. */
export function checkTemplate(text: string): string[] {
  const problems: string[] = [];
  const open: string[] = [];
  for (const match of text.matchAll(TAG)) {
    const [, sigil, name] = match;
    if (!(TEMPLATE_VARS as readonly string[]).includes(name)) problems.push(`unknown variable {{${sigil}${name}}} (known: ${TEMPLATE_VARS.join(", ")})`);
    if (sigil === "#" || sigil === "^") open.push(name);
    else if (sigil === "/") {
      const top = open.pop();
      if (top !== name) problems.push(`{{/${name}}} closes ${top ? `{{#${top}}}` : "nothing"}`);
    }
  }
  for (const name of open) problems.push(`{{#${name}}} is never closed`);
  return problems;
}

function render(value: TemplateValue): string {
  if (value === undefined) return "";
  if (Array.isArray(value)) return value.map((item) => `- ${item}`).join("\n");
  return String(value);
}

function isEmpty(value: TemplateValue): boolean {
  return value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
}

export async function renderTemplate(text: string, resolve: TemplateResolver): Promise<string> {
  const cache = new Map<string, TemplateValue>();
  const get = async (name: string) => {
    if (!cache.has(name)) cache.set(name, await resolve(name as TemplateVar));
    return cache.get(name);
  };
  // Sections first (innermost-out via repeated passes), then plain variables.
  const section = /\{\{\s*([#^])\s*([A-Za-z][A-Za-z0-9_.]*)\s*\}\}([\s\S]*?)\{\{\s*\/\s*\2\s*\}\}/;
  let out = text;
  for (let guard = 0; guard < 100; guard++) {
    const match = section.exec(out);
    if (!match) break;
    const [whole, sigil, name, body] = match;
    const empty = isEmpty(await get(name));
    const keep = sigil === "#" ? !empty : empty;
    out = out.slice(0, match.index) + (keep ? body : "") + out.slice(match.index + whole.length);
  }
  const names = [...new Set([...out.matchAll(TAG)].filter((match) => !match[1]).map((match) => match[2]))];
  for (const name of names) await get(name);
  return out.replace(TAG, (whole, sigil, name) => (sigil ? whole : render(cache.get(name)))).replace(/\n{3,}/g, "\n\n").trim() + "\n";
}
