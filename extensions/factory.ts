/**
 * Pi front-end for the factory: `/factory` to queue, drain, and inspect jobs, a `factory_enqueue` tool so an agent
 * can turn a conversation into a well-specified job, and a footer status while a drain runs.
 *
 * Drains run in the background inside this Pi process; each job's build and review are separate headless child Pi
 * processes in their own worktree. Nothing is pushed or merged: finished jobs are local branches plus a brief.
 */
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, wrapTextWithAnsi, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runChild } from "../src/child.ts";
import { completeSpec, type CompletionDisclosure } from "../src/completion.ts";
import { DefinitionError, describeDefinition, loadDefinition, repoFactoryDir } from "../src/definition.ts";
import { approve, assessSpec, authorizeDrain, cancel, clean, drain, enqueue, initFactoryDir, retry, SpecReviewChanged, specProblems, updateSpec } from "../src/factory.ts";
import { effectiveLimits, type EffectiveLimits } from "../src/limits.ts";
import { isTrusted, trust } from "../src/trust.ts";
import { mainCheckout } from "../src/git.ts";
import { formatSpecText, normalizeSpec, parseSpecText, type Job, type JobSource, type JobStatus } from "../src/spec.ts";
import { costToday, findJob, listJobs } from "../src/store.ts";
import { createMonitor, STATUS_ORDER } from "./monitor.ts";

const STATUS_KEY = "factory";
const MESSAGE_TYPE = "factory";

function line(job: Job): string {
  const cost = job.result.costUsd ? ` $${job.result.costUsd.toFixed(2)}` : "";
  const branch = job.result.prUrl ? ` → ${job.result.prUrl}` : job.result.branch && job.status === "ready" ? ` → ${job.result.branch}` : "";
  const where = job.status === "running" || job.status === "waiting" ? ` @${job.progress.step}` : "";
  return `${job.status.padEnd(10)} ${job.id}  ${job.spec.title} [${job.progress.pipeline}${where}]${cost}${branch}`;
}

export function formatList(jobs: Job[]): string {
  if (!jobs.length) return "No factory jobs for this repo. Queue one with /factory add.";
  return [...jobs].sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.createdAt.localeCompare(b.createdAt)).map(line).join("\n");
}

export function formatJob(job: Job): string {
  const lines = [`${job.spec.title}`, `id: ${job.id}`, `status: ${job.status}`, `repo: ${job.repo}`, `pipeline: ${job.progress.pipeline}${job.progress.step ? ` (step ${job.progress.step})` : ""}`];
  if (job.progress.waitingMessage) lines.push(`waiting: ${job.progress.waitingMessage} — /factory approve ${job.id} or /factory reject ${job.id} <why>`);
  if (job.source.type === "tdo") lines.push(`source: tdo ${job.source.ref}${job.source.fileRef ? ` (${job.source.fileRef})` : ""}`);
  if (job.review?.assumptions.length) lines.push("", "Spec review assumptions:", ...job.review.assumptions.map((item) => `- ${item}`));
  if (job.result.branch) lines.push(`branch: ${job.result.branch}`);
  if (job.result.prUrl) lines.push(`pr: ${job.result.prUrl}`);
  if (job.result.worktree) lines.push(`worktree: ${job.result.worktree}`);
  const runs = Object.entries(job.progress.stepRuns).map(([step, count]) => `${step}×${count}`).join(" ");
  lines.push(`step runs: ${runs || "none"}, cost: $${job.result.costUsd.toFixed(2)}`);
  if (job.problems.length) lines.push("", "Spec problems:", ...job.problems.map((problem) => `- ${problem}`));
  if (job.result.findings?.length) lines.push("", "Findings:", ...job.result.findings.map((finding) => `- ${finding}`));
  if (job.result.failure) lines.push("", "Failure:", job.result.failure);
  if (job.result.diffstat) lines.push("", job.result.diffstat);
  if (job.result.briefPath) lines.push("", `brief: ${job.result.briefPath}`);
  lines.push("", "History:", ...job.history.slice(-8).map((event) => `  ${event.at.slice(5, 16).replace("T", " ")} ${event.status}${event.note ? ` — ${event.note}` : ""}`));
  return lines.join("\n");
}

/**
 * A bounded, scrollable review: the spec scrolls inside a window sized to the terminal while the actions stay
 * visible below it, so a long spec can't push the choices (or the parts being approved) off screen.
 */
export class ReviewPane implements Component {
  private scroll = 0;
  private selected = 0;
  private cache?: { width: number; height: number; lines: string[] };
  private readonly text: string;
  private readonly actions: string[];
  private readonly tui: Pick<TUI, "requestRender"> & { terminal: { rows: number } };
  private readonly theme: Pick<Theme, "fg">;
  private readonly keybindings: Pick<KeybindingsManager, "matches">;
  private readonly done: (choice: string | undefined) => void;
  constructor(text: string, actions: string[], tui: ReviewPane["tui"], theme: ReviewPane["theme"], keybindings: ReviewPane["keybindings"], done: ReviewPane["done"]) {
    this.text = text;
    this.actions = actions;
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
  }

  /** Rows for the scrolling body: the pane uses at most ~85% of the terminal and always keeps the actions. */
  private bodyRows(total: number): number {
    const budget = Math.max(this.actions.length + 6, Math.floor(this.tui.terminal.rows * 0.85));
    return Math.max(3, Math.min(total, budget - this.actions.length - 3));
  }

  private move(lines: number): void {
    this.scroll += lines;
    this.cache = undefined;
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const height = this.tui.terminal.rows;
    if (this.cache?.width === width && this.cache.height === height) return this.cache.lines;
    const body = this.text.split("\n").flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(10, width - 2)) : [""]));
    const rows = this.bodyRows(body.length);
    this.scroll = Math.max(0, Math.min(this.scroll, body.length - rows));
    const end = Math.min(body.length, this.scroll + rows);
    const position = body.length > rows ? `lines ${this.scroll + 1}-${end} of ${body.length} · ↑/↓ choose · PgUp/PgDn or wheel scroll` : "↑/↓ choose";
    const lines = [
      ...body.slice(this.scroll, end).map((line) => ` ${line}`),
      ...Array.from({ length: rows - (end - this.scroll) }, () => ""),
      this.theme.fg("dim", `─ ${position} · enter selects · esc cancels`),
      ...this.actions.map((action, index) => (index === this.selected ? this.theme.fg("accent", `> ${action}`) : `  ${action}`)),
    ].map((line) => truncateToWidth(line, width));
    this.cache = { width, height, lines };
    return lines;
  }

  handleInput(data: string): void {
    const page = Math.max(1, this.bodyRows(Number.MAX_SAFE_INTEGER) - 1);
    if (this.keybindings.matches(data, "tui.select.up")) this.selected = (this.selected - 1 + this.actions.length) % this.actions.length;
    else if (this.keybindings.matches(data, "tui.select.down")) this.selected = (this.selected + 1) % this.actions.length;
    else if (this.keybindings.matches(data, "tui.select.pageUp")) return this.move(-page);
    else if (this.keybindings.matches(data, "tui.select.pageDown")) return this.move(page);
    else if (this.keybindings.matches(data, "tui.select.confirm")) return this.done(this.actions[this.selected]);
    else if (this.keybindings.matches(data, "tui.select.cancel")) return this.done(undefined);
    else return;
    this.move(0);
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    this.move(event.wheelDelta);
    return { handled: true };
  }

  invalidate(): void {
    this.cache = undefined;
  }
}

/** What a model completion request would send, phrased for the consent prompt. */
export function describeDisclosure(model: string, disclosure: CompletionDisclosure, imported = false): string {
  return [
    `Ask ${model} to suggest missing spec details (${disclosure.repair.join(", ") || "re-check open questions"})?`,
    "",
    "This sends to the active model provider:",
    `- the draft's ${disclosure.fields.join(", ")}${imported ? " (the goal includes the tdo item's body and notes as imported into the draft)" : ""}`,
    ...(disclosure.files.length ? [`- tracked text from the resolved base: ${disclosure.files.join(", ")}`] : []),
    ...(disclosure.checks.length ? [`- check commands found on that base: ${disclosure.checks.join(", ")}`] : []),
    ...(disclosure.questions.length ? [`- ${disclosure.questions.length} open question(s) from the last review`] : []),
    "",
    `It does not send setup commands, paths, base, pipeline, budget${imported ? ", or the raw tdo item beyond your edited draft" : ""}. The model has no tools and runs nothing. Decline to continue manually.`,
  ].join("\n");
}

function chooseReviewAction(ctx: ExtensionContext, summary: string, actions: string[], blocked: { kind: "question" | "permission"; message: string }): Promise<string | undefined> {
  if (ctx.mode !== "tui") return ctx.ui.select(summary, actions);
  // An inline custom component still renders in Pi's height-limited fullscreen editor dock.
  return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => new ReviewPane(summary, actions, tui, theme, keybindings, done), {
    overlay: true,
    overlayOptions: { width: "95%" },
    blocked,
  });
}

async function consentToCompletion(ctx: ExtensionContext, disclosure: CompletionDisclosure, imported: boolean): Promise<boolean> {
  const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "the active model";
  const summary = describeDisclosure(model, disclosure, imported);
  const title = "Use model completion?";
  if (ctx.mode !== "tui") return ctx.ui.confirm(title, summary);
  const useModel = "Use model completion";
  return await chooseReviewAction(ctx, summary, ["Continue manually", useModel], { kind: "permission", message: title }) === useModel;
}

const SUBCOMMANDS = ["add", "list", "show", "monitor", "edit", "drain", "stop", "approve", "reject", "retry", "cancel", "clean", "from-tdo", "init", "check", "trust", "help"];

const HELP = [
  "/factory add [title]        draft and review a job spec before queueing",
  "/factory from-tdo [ref]     draft and review a job spec from a tdo item",
  "/factory list               jobs for this repo",
  "/factory show <id>          details, findings, brief",
  "/factory monitor           live queue, step logs, budgets, and actions",
  "/factory edit <id>          fix a needs-spec, failed, or queued job",
  "/factory drain [n]          build queued jobs in the background (optionally only n)",
  "/factory stop               stop the running drain; in-flight jobs go back to the queue",
  "/factory approve <id>       pass a job waiting at a gate step",
  "/factory reject <id> [why]  fail a job's gate step (follows its on.fail)",
  "/factory retry <id> [--from-start]  requeue a failed job at the step it failed (or from the start)",
  "/factory cancel <id>        cancel a job",
  "/factory clean <id|ready|failed>  remove worktrees (ready jobs keep their branch)",
  "/factory init               copy the default .factory/ definition into this repo",
  "/factory check              validate and summarize this repo's .factory/",
  "/factory trust              approve the current .factory/ so drains may run it",
].join("\n");

export default function factoryExtension(pi: ExtensionAPI) {
  // Factory children are plain Pi sessions; never let them start factories of their own.
  if (process.env.PI_FACTORY_CHILD === "1") return;

  let draining: { controller: AbortController; repo: string; progress: Map<string, string>; limits: EffectiveLimits } | undefined;

  function renderStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    if (!draining) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const entries = [...draining.progress.entries()];
    const current = entries.length ? entries.map(([id, text]) => `${id.split("-").slice(1, -1).join("-").slice(0, 16)}: ${text.slice(0, 40)}`).join(" · ") : "starting";
    ctx.ui.setStatus(STATUS_KEY, `🏭 ${current}`);
  }

  function report(job: Job): void {
    const verdict = job.status === "ready" ? (job.result.findings?.length ? "ready (needs a manual look)" : "ready") : job.status === "waiting" ? `waiting for you at ${job.progress.step}: ${job.progress.waitingMessage} (/factory approve|reject ${job.id})` : job.status;
    const text = [`Factory job ${verdict}: ${job.spec.title}`, `id: ${job.id}`, ...(job.result.prUrl ? [`pr: ${job.result.prUrl}`] : job.result.branch && job.status === "ready" ? [`branch: ${job.result.branch} (local, not pushed)`] : []), ...(job.result.briefPath ? [`brief: ${job.result.briefPath}`] : []), ...(job.result.failure ? [`why: ${job.result.failure.split("\n")[0]}`] : []), `cost: $${job.result.costUsd.toFixed(2)}`].join("\n");
    // Displayed, but not a turn trigger: the person decides what to do with the result.
    pi.sendMessage({ customType: MESSAGE_TYPE, content: text, display: true, details: { jobId: job.id, status: job.status } }, { triggerTurn: false });
  }

  async function repoFor(ctx: ExtensionContext): Promise<string> {
    return mainCheckout(ctx.cwd);
  }

  async function startDrain(ctx: ExtensionContext, limit?: number): Promise<string> {
    const repo = await repoFor(ctx);
    if (draining) return `A drain is already running for ${draining.repo}. /factory stop first.`;
    const definition = loadDefinition(repo);
    if (!isTrusted(definition)) {
      if (!ctx.hasUI) return `${definition.root} is not approved; run /factory trust after reviewing it.`;
      const ok = await ctx.ui.confirm("Trust this factory definition?", `${describeDefinition(definition)}\n\nIts commands and prompts run unattended in job worktrees. Approve this exact content (hash ${definition.hash})?`);
      if (!ok) return "Not approved; nothing drained.";
      trust(definition);
    }
    if (draining) return "A drain is already running. /factory stop first.";
    const limits = effectiveLimits(definition);
    const authorized = authorizeDrain(repo, (text) => ctx.hasUI && ctx.ui.notify(text, "info"));
    const queued = authorized.size;
    if (!queued) return "Nothing queued.";
    const controller = new AbortController();
    const state = { controller, repo, progress: new Map<string, string>(), limits };
    draining = state;
    renderStatus(ctx);
    void drain({
      repo,
      definition,
      authorized,
      limits,
      limit,
      signal: controller.signal,
      deps: {
        runChild,
        onProgress: (job, text) => {
          state.progress.set(job.id, text);
          renderStatus(ctx);
        },
      },
      onJobDone: (job) => {
        state.progress.delete(job.id);
        renderStatus(ctx);
        report(job);
      },
    })
      .then((summary) => {
        if (ctx.hasUI) {
          const count = (status: JobStatus) => summary.finished.filter((job) => job.status === status).length;
          const failed = count("failed");
          ctx.ui.notify([`Factory drain finished: ${count("ready")} ready, ${count("waiting")} waiting for you, ${failed} failed, $${costToday().toFixed(2)} spent today.`, ...summary.skipped].join("\n"), failed ? "warning" : "info");
        }
      })
      .catch((error) => ctx.hasUI && ctx.ui.notify(`Factory drain crashed: ${(error as Error).message}`, "error"))
      .finally(() => {
        if (draining === state) draining = undefined;
        renderStatus(ctx);
      });
    return `Draining ${limit ? `up to ${limit} of ` : ""}${queued} queued job(s) with ${definition.builtin ? "the built-in default pipeline" : definition.root}, ${limits.maxConcurrent} at a time; budget $${limits.maxCostUsdPerJob}/job, $${limits.maxCostUsdPerDay}/day ($${costToday().toFixed(2)} spent today). Results arrive here as jobs finish.`;
  }

  async function editSpec(ctx: ExtensionContext, title: string, initial: string): Promise<ReturnType<typeof parseSpecText> | undefined> {
    let text = initial;
    for (;;) {
      const edited = await ctx.ui.editor(title, text);
      if (edited === undefined || !edited.trim()) return undefined;
      try {
        return parseSpecText(edited);
      } catch (error) {
        ctx.ui.notify(`${(error as Error).message}`, "error");
        text = edited;
      }
    }
  }

  function describeQueued(job: Job): string {
    return job.status === "needs-spec" ? `Saved ${job.id} as needs-spec:\n${job.problems.map((problem) => `- ${problem}`).join("\n")}\nFix it with /factory edit ${job.id}.` : `Queued ${job.id}. Run /factory drain to build it.`;
  }

  async function reviewSpec(ctx: ExtensionContext, repo: string, title: string, text: string, source: JobSource): Promise<string> {
    const original = await editSpec(ctx, title, text);
    if (!original) return "Cancelled.";
    const imported = source.type === "tdo" ? text : undefined;
    let draft = original;
    let generated: { baseCommit: string | undefined; checks: string[] } | undefined;
    let assumptions: string[] = [];
    // Open questions from a model review stay blocking across edits until a fresh review clears them or the person
    // explicitly marks them resolved.
    let questions: string[] = [];
    const complete = ctx.model && ctx.modelRegistry?.streamSimple ? async (systemPrompt: string, content: string) => {
      const response = await ctx.modelRegistry.streamSimple(ctx.model!, { systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }] }, { maxTokens: 2500, signal: AbortSignal.timeout(60_000), cacheRetention: "none" }).result();
      if (response.stopReason !== "stop" || response.content.some((block) => block.type === "toolCall")) throw new Error("Incomplete model response.");
      return response.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
    } : undefined;
    for (;;) {
      const assessed = await assessSpec(repo, draft);
      const { definition, base, baseCommit, baseProblem, pipeline } = assessed;
      if (generated && generated.baseCommit !== baseCommit) {
        const checks = generated.checks;
        draft = { ...draft, verify: draft.verify.filter((command) => !checks.includes(command)) };
        generated = undefined;
        ctx.ui.notify("The base changed; any suggested checks must be grounded on the new base.", "info");
      }
      const proposal = await completeSpec(repo, draft, assessed, { fileRef: source.type === "tdo" ? source.fileRef : undefined }, {
        questions,
        complete,
        consent: (disclosure) => consentToCompletion(ctx, disclosure, source.type === "tdo"),
      });
      questions = proposal.questions;
      const spec = proposal.spec;
      const reviewAssumptions = [...new Set([...assumptions, ...proposal.assumptions])];
      const problems = [...new Set([...specProblems(spec, definition), ...(baseProblem ? [baseProblem] : []), ...questions, ...proposal.blockers])];
      const summary = ["Review factory spec (queue only; does not build)",
        ...(source.type === "tdo" ? [`Source: tdo #${source.ref}${source.fileRef ? ` — ${source.fileRef}` : ""}`] : []),
        `Resolved base: ${base}${baseCommit ? ` (${baseCommit})` : " (unresolved)"} · Pipeline: ${pipeline}${spec.paths.length ? "" : " · Scope: unrestricted"}${spec.maxCostUsd ? "" : " · Budget: factory default"}`,
        ...(definition.setup.length ? ["Repository setup:", ...definition.setup.map((command) => `- ${command}`)] : []),
        "", formatSpecText(spec), "Assumptions:", ...(reviewAssumptions.length ? reviewAssumptions.map((item) => `- ${item}`) : ["- None stated."]),
        ...(problems.length ? ["", "Unresolved:", ...problems.map((problem) => `- ${problem}`)] : []),
      ].join("\n");
      const edit = "Edit and review again";
      const approve = "Approve and queue";
      const resolve = "Mark open questions resolved";
      const save = "Save as needs-spec";
      const decline = "Decline completion (save original as needs-spec)";
      const actions = [edit, ...(!problems.length ? [approve] : []), ...(questions.length ? [resolve] : []), save, ...(spec !== draft ? [decline] : []), "Discard"];
      const choice = await chooseReviewAction(ctx, summary, actions, { kind: "question", message: "Review factory spec" });
      const suggested = new Set([...(generated?.checks ?? []), ...spec.verify.filter((command) => !draft.verify.includes(command))]);
      if (choice === edit) {
        const edited = await editSpec(ctx, title, formatSpecText(spec));
        if (!edited) return "Cancelled.";
        const checks = edited.verify.filter((command) => suggested.has(command));
        generated = checks.length ? { baseCommit, checks } : undefined;
        assumptions = reviewAssumptions;
        draft = edited;
      } else if (choice === resolve) {
        assumptions = [...new Set([...reviewAssumptions, ...questions.map((question) => `Resolved by the requester: ${question}`)])];
        questions = [];
        generated = suggested.size ? { baseCommit, checks: [...suggested] } : undefined;
        draft = spec;
      } else if (choice === save || choice === decline) {
        return describeQueued(await enqueue(repo, choice === decline ? original : spec, source, {
          review: { original, imported, assumptions: choice === decline ? [] : reviewAssumptions },
          draftProblems: choice === decline ? ["Spec completion was declined."] : problems.length ? problems : ["Draft saved without approval."],
        }));
      } else if (choice === approve && !problems.length) {
        try {
          return describeQueued(await enqueue(repo, spec, source, { review: { original, imported, assumptions: reviewAssumptions }, approved: { base, baseCommit, definitionHash: definition.hash } }));
        } catch (error) {
          if (!(error instanceof SpecReviewChanged)) throw error;
          ctx.ui.notify(error.message, "warning");
          // Re-complete from the input, not a proposal based on stale rules or evidence.
        }
      } else {
        return "Cancelled.";
      }
    }
  }

  async function tdoSpec(ctx: ExtensionContext, ref: string | undefined): Promise<{ text: string; ref: string; fileRef?: string } | undefined> {
    let chosen = ref?.trim();
    if (!chosen) {
      const listed = await pi.exec("tdo", ["ls", "--json", "-n", "50"], { cwd: ctx.cwd });
      if (listed.code !== 0) throw new Error(`tdo ls failed: ${listed.stderr.trim() || "is tdo installed?"}`);
      const items = JSON.parse(listed.stdout) as { id: number; title: string; status: string }[];
      const open = items.filter((item) => item.status === "open");
      if (!open.length) throw new Error("No open tdo items for this project.");
      const labels = open.map((item) => `#${item.id} ${item.title}`);
      const picked = await ctx.ui.select("Turn which tdo item into a factory job?", labels);
      if (!picked) return undefined;
      chosen = String(open[labels.indexOf(picked)].id);
    }
    const shown = await pi.exec("tdo", ["show", chosen, "--json"], { cwd: ctx.cwd });
    if (shown.code !== 0) throw new Error(`tdo show ${chosen} failed: ${shown.stderr.trim()}`);
    const item = JSON.parse(shown.stdout) as { id: number; title: string; body: string | null; fileRef: string | null; notes?: { text?: string }[] };
    const goal = [item.body ?? "", item.fileRef ? `Relevant location: ${item.fileRef}` : "", ...(item.notes ?? []).map((note) => (note.text ? `Note: ${note.text}` : ""))].filter(Boolean).join("\n\n");
    return { text: formatSpecText({ title: item.title.replace(/\s+/g, " "), goal }), ref: chosen.replace(/^#/, ""), fileRef: item.fileRef ?? undefined };
  }

  pi.on("session_shutdown", async () => {
    draining?.controller.abort();
  });

  pi.registerCommand("factory", {
    description: "Local AI factory: queue specs, build them in worktrees with child Pi agents, get back reviewed branches",
    getArgumentCompletions: (prefix) => {
      if (prefix.includes(" ")) return null;
      return SUBCOMMANDS.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const [sub = "list", ...restParts] = args.trim().split(/\s+/).filter(Boolean);
      const rest = restParts.join(" ");
      const notify = (text: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(text, level);
      try {
        if (sub === "monitor" && (!ctx.hasUI || ctx.mode !== "tui")) return notify("/factory monitor requires an interactive Pi UI.", "warning");
        const repo = await repoFor(ctx);
        const needJob = () => {
          if (!rest) throw new Error(`Usage: /factory ${sub} <id>`);
          const job = findJob(rest, repo);
          if (!job) throw new Error(`No job matching "${rest}" in this repo.`);
          return job;
        };
        switch (sub) {
          case "help":
            return notify(HELP);
          case "list":
          case "ls":
            return notify(formatList(listJobs({ repo })));
          case "show":
            return notify(formatJob(needJob()));
          case "monitor":
            return await ctx.ui.custom<void>((tui, _theme, _keys, done) => createMonitor({
              repo, tui, done,
              drainLimits: () => draining?.repo === repo ? draining.limits : undefined,
              openTarget: async (target) => {
                const program = process.platform === "darwin" ? "open" : "xdg-open";
                const result = await pi.exec(program, [target], { cwd: repo, timeout: 10_000, maxBuffer: 4096 });
                if (result.code !== 0) throw new Error(result.stderr.trim() || `${program} exited with code ${result.code}`);
              },
            }), { overlay: true, overlayOptions: { width: "96%", margin: 1 } });
          case "add": {
            return notify(await reviewSpec(ctx, repo, "Factory job spec", formatSpecText({ title: rest }), { type: "manual" }));
          }
          case "from-tdo": {
            const draft = await tdoSpec(ctx, rest || undefined);
            if (!draft) return notify("Cancelled.");
            return notify(await reviewSpec(ctx, repo, `Factory job from tdo #${draft.ref}`, draft.text, { type: "tdo", ref: draft.ref, fileRef: draft.fileRef }));
          }
          case "edit": {
            const job = needJob();
            const spec = await editSpec(ctx, `Edit ${job.id}`, formatSpecText(job.spec));
            if (!spec) return notify("Cancelled.");
            return notify(describeQueued(await updateSpec(job, spec)));
          }
          case "drain": {
            const limit = rest ? Number.parseInt(rest, 10) : undefined;
            if (rest && !(limit! > 0)) throw new Error("Usage: /factory drain [n]");
            return notify(await startDrain(ctx, limit));
          }
          case "stop":
            if (!draining) return notify("No drain is running.");
            draining.controller.abort();
            return notify("Stopping the drain; in-flight jobs go back to the queue.");
          case "retry": {
            const fromStart = restParts.includes("--from-start");
            const query = restParts.filter((part) => part !== "--from-start").join(" ");
            const job = query ? findJob(query, repo) : undefined;
            if (!job) throw new Error("Usage: /factory retry <id> [--from-start]");
            return notify(`Requeued ${retry(job, { fromStart }).id}. Run /factory drain.`);
          }
          case "approve": {
            const job = needJob();
            return notify(`${job.id}: ${approve(job, true).status}. ${job.status === "queued" ? "Run /factory drain to continue." : ""}`.trim());
          }
          case "reject": {
            const [query, ...why] = restParts;
            const job = query ? findJob(query, repo) : undefined;
            if (!job) throw new Error("Usage: /factory reject <id> [why]");
            return notify(`${job.id}: ${approve(job, false, why.join(" ") || undefined).status}.`);
          }
          case "init": {
            const dir = await initFactoryDir(ctx.cwd);
            return notify(`Created ${dir}. Edit factory.yaml, prompts/, and workers/, then /factory check and /factory trust.`);
          }
          case "check": {
            const definition = loadDefinition(repo);
            const limits = effectiveLimits(definition);
            return notify(`${describeDefinition(definition)}\n\nlimits: ${limits.maxConcurrent} concurrent, ${limits.maxSteps} step runs/job, $${limits.maxCostUsdPerJob}/job, $${limits.maxCostUsdPerDay}/day\ntrusted: ${isTrusted(definition) ? "yes" : "no — /factory trust"}`);
          }
          case "trust": {
            const definition = loadDefinition(repo);
            if (definition.builtin) return notify("This repo uses the built-in default; nothing to trust.");
            if (!(await ctx.ui.confirm("Trust this factory definition?", `${describeDefinition(definition)}\n\nApprove hash ${definition.hash}?`))) return notify("Not approved.");
            trust(definition);
            return notify(`Trusted ${definition.root} (${definition.hash}).`);
          }
          case "cancel":
            return notify(`Cancelled ${cancel(needJob()).id}.`);
          case "clean": {
            const targets = rest === "ready" || rest === "failed" ? listJobs({ repo, statuses: [rest] }).filter((job) => job.result.worktree) : [needJob()];
            if (!targets.length) return notify("Nothing to clean.");
            if (!(await ctx.ui.confirm("Remove factory worktrees", `${targets.map((job) => `${job.id} (${job.status})`).join("\n")}\n\nReady jobs keep their branch; others lose branch and worktree.`))) return notify("Cancelled.");
            for (const job of targets) await clean(job, { keepBranch: job.status === "ready" });
            return notify(`Cleaned ${targets.length} job(s).`);
          }
          default:
            return notify(`Unknown subcommand "${sub}".\n${HELP}`, "warning");
        }
      } catch (error) {
        notify(error instanceof DefinitionError ? error.message : (error as Error).message, "error");
      }
    },
  });

  pi.registerTool({
    name: "factory_enqueue",
    label: "Factory enqueue",
    description: "Queue a well-specified coding job for the local factory. The factory later runs it unattended through the repo's pipeline (.factory/factory.yaml, or the built-in build/verify/review pipeline) in its own git worktree with child Pi agents, and leaves a branch or PR for the user. Specs missing what the repo requires (by default a goal, acceptance criteria, and verify commands) are saved as needs-spec instead of queued.",
    promptSnippet: "Queue a concrete, verifiable coding job for the unattended local factory (/factory).",
    promptGuidelines: [
      "Use factory_enqueue only when the user asks to queue, park for the factory, or batch work for unattended building; it does not build anything immediately.",
      "Write a spec someone with no access to this conversation could build: the goal with file paths and context, checkable acceptance criteria, and verify commands that exit 0 only when the change works.",
      "After queuing, tell the user the job id and that /factory drain builds it; do not start a drain yourself unless asked.",
    ],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    parameters: Type.Object({
      title: Type.String({ description: "Short imperative title; becomes the commit/PR title, so follow the repo's spec.titlePattern if it has one." }),
      goal: Type.String({ description: "What to change and why, with the relevant files and context. Self-contained." }),
      acceptance: Type.Array(Type.String(), { description: "Checkable statements that must be true when done." }),
      verify: Type.Optional(Type.Array(Type.String(), { description: "Shell commands run in the worktree; all must exit 0. Required unless the repo's spec rules say otherwise." })),
      setup: Type.Optional(Type.Array(Type.String(), { description: "Commands run once in a fresh worktree, e.g. installing dependencies." })),
      paths: Type.Optional(Type.Array(Type.String(), { description: "Repo-relative paths the change must stay inside." })),
      base: Type.Optional(Type.String({ description: "Git ref to branch from; defaults to origin's default branch." })),
      pipeline: Type.Optional(Type.String({ description: "Pipeline from the repo's .factory/factory.yaml; defaults to its defaultPipeline." })),
      maxCostUsd: Type.Optional(Type.Number({ description: "Spend cap for this job in USD; defaults to the factory config." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const job = await enqueue(ctx.cwd, normalizeSpec(params as Record<string, unknown>), { type: "tool" });
      const text = describeQueued(job);
      return { content: [{ type: "text" as const, text }], details: { jobId: job.id, status: job.status, problems: job.problems } };
    },
    renderCall(args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("factory_enqueue ")) + theme.fg("muted", String(args.title ?? "")), 0, 0);
    },
  });

  // When this repo has its own .factory/, tell the main agent so it routes suitable work through the factory
  // instead of doing it inline. Cached per cwd; the check is a stat, so it stays cheap on every turn.
  const factoryHint = new Map<string, string | undefined>();
  pi.on("before_agent_start", async (event, ctx) => {
    if (!factoryHint.has(ctx.cwd)) {
      let hint: string | undefined;
      try {
        const repo = await mainCheckout(ctx.cwd);
        const dir = repoFactoryDir(repo);
        if (dir) {
          const definition = loadDefinition(repo);
          const pipelines = Object.values(definition.pipelines).map((pipeline) => `${pipeline.name}${pipeline.description ? ` (${pipeline.description})` : ""}`).join("; ");
          hint = [
            `This repo has a pi-factory definition at ${dir}. Pipelines: ${pipelines}.`,
            "When the user asks for a well-scoped change, fix, or backlog item to be built (especially \"have the factory do it\", \"queue it\", or a batch of tdo items), offer to queue it with factory_enqueue instead of implementing it inline: write a self-contained spec with a goal, checkable acceptance criteria, and verify commands, following the repo's spec rules.",
            "Implement directly when the user wants it done now in this session, or the work is exploratory, tiny, or needs back-and-forth. Never start /factory drain unless asked; tell the user the job id and that /factory drain builds it.",
          ].join("\n");
        }
      } catch {
        // not a git repo, or an invalid definition: /factory check reports that
      }
      factoryHint.set(ctx.cwd, hint);
    }
    const hint = factoryHint.get(ctx.cwd);
    if (hint) event.systemPromptOptions.sections.pi_factory = hint;
  });

  pi.on("session_start", async (_event, ctx) => {
    factoryHint.clear();
    if (!ctx.hasUI) return;
    try {
      const repo = await mainCheckout(ctx.cwd);
      if (!fs.existsSync(repo)) return;
      const count = (status: JobStatus) => listJobs({ repo, statuses: [status] }).length;
      const parts = [[count("ready"), "ready"], [count("waiting"), "waiting"], [count("queued"), "queued"]].filter(([n]) => n).map(([n, label]) => `${n} ${label}`);
      if (parts.length) ctx.ui.setStatus(STATUS_KEY, `🏭 ${parts.join(" · ")}`);
    } catch {
      // not a git repo
    }
  });
}
