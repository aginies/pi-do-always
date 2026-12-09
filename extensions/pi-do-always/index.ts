/**
 * do-always — Pi extension
 *
 * Registers /do-always: shows a numbered list of common tasks
 * ("review code and double-check changes", "update the README", ...).
 * Pick one by number (press 1-9), or navigate with arrows + Enter.
 * The selected task's prompt is filled into the input editor — review,
 * tweak, then press Enter to run it.
 *
 * Config (JSON array of tasks, or {"tasks": [...], "shortcut": "f4" | null};
 * project file overrides global by name):
 *   ~/.pi/agent/do-always.json   (global)
 *   <cwd>/.pi/do-always.json     (project)
 *
 *   [
 *     {
 *       "name": "review",
 *       "description": "Review code and double-check changes",
 *       "prompt": "Review the recent changes..."
 *     }
 *   ]
 *
 * The object form also accepts "shortcut": a key id (e.g. "f4",
 * "ctrl+shift+p") or null to disable the keyboard shortcut. Default: F4.
 *
 * Usage:
 *   /do-always         → numbered selector (or press the configured shortcut, default F4)
 *   /do-always 2       → fill prompt for task #2
 *   /do-always review  → fill prompt for task named "review"
 *   /do-always list    → print the task list
 *   /do-always list-details → show the full prompt text each task injects
 *   /do-always mode [task] [plan|run|fill|default] → show or set how a task
 *       runs in this session (the command-line twin of the selector's ctrl+p)
 *   /do-always chain [name]  → list the saved chains, or run one
 *   /do-always task <name>   → run a task whose name collides with a keyword
 *   /do-always testplan [ok|malformed|stray|last] → dry-run the plan questionnaire
 *       on a sample reply (or the last assistant reply): shows what the
 *       parser concluded and offers the questionnaire; confirming prints
 *       the execution prompt instead of sending it
 *
 * If no config file exists, built-in default tasks are used.
 *
 * Module layout (this file is the thin pi glue):
 *   state.ts   — the shared mutable state (config, chain, plan bookkeeping)
 *   tasks.ts   — pure config/task/plan/report logic (no pi imports)
 *   config.ts  — config file loading + apply-to-state
 *   context.ts — git context building + the two context caches
 *   plan.ts    — plan capture/strip/offer state machine
 *   run-mode.ts — a task's effective run mode (session override → config → default)
 *   chain.ts   — chain runner, report writer, status widget
 *   ui/        — the four TUI pickers + shared helpers
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import {
	DEFAULT_SHORTCUT,
	TEST_PLAN_SAMPLE_MALFORMED,
	TEST_PLAN_SAMPLE_OK,
	TEST_PLAN_SAMPLE_STRAY_BRACE,
	UNICODE_MARKERS,
	evaluateGuards,
	evaluateWhen,
	findTaskByName,
	formatList,
	formatNamedChains,
	formatRunModes,
	formatSelectedCommits,
	isValidKeyId,
	parseRunMode,
	planBlockDiagnostics,
	resolveNamedChain,
	runModeGlyph,
	runModeLabel,
	runModeMarker,
	resolveTask,
	splitArgs,
	toPromptContext,
	type DoAlwaysTask,
	type SelectedCommit,
	type TaskContext,
} from "./tasks";
import { applyConfig, loadConfig, refreshVisible } from "./config";
import { createSnapshotCache, createTtlContextCache, fetchCommitsPage, type SnapshotCache } from "./context";
import { createInitialState, type DoAlwaysState } from "./state";
import { cycleRunMode, runModeFor, runModeSourceFor, setRunMode } from "./run-mode";
import {
	armPendingSummary,
	clearStripOnly,
	offerPlanProposal,
	planAgentEnd,
	planAgentSettled,
	planAgentStart,
	planMessageEnd,
	renderTaskPrompt,
	resetPendingSummary,
} from "./plan";
import { chainAgentEnd, chainAgentStart, clearChainWidget, runChain as runChainSteps, settleChainWaiter } from "./chain";
import { browseCommits } from "./ui/commit-browser";
import { pickPlanTaskForCommits } from "./ui/plan-picker";
import { showSelector } from "./ui/selector";

export default function doAlways(pi: ExtensionAPI): void {
	// All mutable state in one place (see state.ts); the plan.ts and chain.ts
	// factories close over it, so the event handlers below stay thin.
	const state: DoAlwaysState = createInitialState();

	// Extension-level git context cache, keyed by cwd with a short TTL:
	// buildContext spawns git, and the repo rarely changes between actions,
	// so the session_start precompute feeds the first /do-always and
	// repeated invocations within the window reuse the same context.
	// Invalidated on agent_end (the agent may have changed the repo); a
	// running chain keeps its own per-action snapshot (createSnapshotCache),
	// so its steps reuse one context across the run.
	const contextCache = createTtlContextCache();

	// Run a chain: each step is sent as its own turn, awaited in order, so
	// the steps run strictly one after another. Aborting (or erroring) a
	// step stops the chain.
	async function runChain(names: string[], ctx: ExtensionContext, cache: SnapshotCache): Promise<void> {
		await runChainSteps(state, pi, ctx, names, cache, (cwd) => contextCache.get(cwd));
	}

	/** Put the task prompt into the editor (TUI) or send it as a user message (other modes). */
	async function fillPrompt(task: DoAlwaysTask, ctx: ExtensionContext, context: TaskContext): Promise<void> {
		// Commit browser: any task with `browser: "commits"` opens the
		// date-grouped browser first (the legacy name-based trigger for
		// "Review commits" is gone — loadConfig warns old configs to adopt
		// the field). After the selection: a task whose prompt
		// references {{selected_commits}} runs itself on the selection; a
		// generic entry (e.g. "Browse commits") proposes the Plan tasks to
		// run on it — hidden tasks included, since they exist to be picked
		// here (non-TUI: the first one whose guards pass).
		if (task.browser === "commits") {
			let selected: SelectedCommit[] = [];
			if (ctx.mode !== "tui") {
				const initialData = await fetchCommitsPage(ctx.cwd, 0, 1);
				if (initialData.commits.length === 0) {
					ctx.ui.notify("do-always: no commits found", "info");
					return;
				}
				selected = [{ ...initialData.commits[0], selectionOrder: 1 }];
			} else {
				const initialData = await fetchCommitsPage(ctx.cwd, 0);
				if (initialData.commits.length === 0) {
					ctx.ui.notify("do-always: no commits found", "info");
					return;
				}
				const result = await browseCommits(ctx, initialData);
				if (!result) {
					ctx.ui.notify("do-always: commit browser cancelled", "info");
					return;
				}
				if (result.length === 0) {
					ctx.ui.notify("do-always: no commits selected", "info");
					return;
				}
				selected = result;
			}

			// Which task runs on the selection: the originating task when its
			// prompt consumes {{selected_commits}}; otherwise a Plan task
			// picked by the user (TUI) or the first whose guards pass (non-TUI).
			const planTasks = state.tasks.filter(
				(t) =>
					!t.notForCommits &&
					evaluateWhen(t, context) &&
					(t.category ?? "").trim().toLowerCase() === "plan",
			);
			if (planTasks.length === 0) {
				ctx.ui.notify("do-always: no Plan task available to run on the selected commits", "info");
				return;
			}
			let chosen: DoAlwaysTask | undefined;
			if (/\{\{\s*selected_commits\s*\}\}/.test(task.prompt)) {
				chosen = task;
			} else if (ctx.mode === "tui") {
				const picked = await pickPlanTaskForCommits(
					ctx,
					planTasks,
					selected.length,
					state.markers,
					(t) => runModeMarker(runModeFor(state, t), state.markers),
				);
				if (!picked) {
					ctx.ui.notify("do-always: no task chosen — commits not used", "info");
					return;
				}
				chosen = picked;
			} else {
				// Non-TUI: no picker — the first Plan task whose guards pass.
				chosen = planTasks.find((t) => evaluateGuards(t, context) === null);
			}
			if (!chosen) {
				ctx.ui.notify("do-always: no Plan task available to run on the selected commits (guards unmet)", "info");
				return;
			}

			// Guards apply to the commit run too: a picked (or originating)
			// task blocked for the current tree is not sent — same as the
			// non-browser path below.
			const blocked = evaluateGuards(chosen, context);
			if (blocked !== null) {
				ctx.ui.notify(`do-always: ${blocked}`, "info");
				return;
			}

			// Inject the selection: substitute {{selected_commits}} when the
			// prompt references it, otherwise append the detail block. The run
			// is a single turn (not a chain): sendUserMessage + summary.
			const details = formatSelectedCommits(selected);
			const strings = toPromptContext(context);
			const prompt = /\{\{\s*selected_commits\s*\}\}/.test(chosen.prompt)
				? renderTaskPrompt(state, chosen, { ...strings, selected_commits: details })
				: `${renderTaskPrompt(state, chosen, strings)}\n\nSelected commits:\n${details}`;

			armPendingSummary(state, chosen.name);
			pi.sendUserMessage(prompt, { deliverAs: 'followUp' });
			ctx.ui.notify(
				`do-always: ${selected.length} commit${selected.length !== 1 ? "s" : ""} → ${chosen.name}`,
				"info",
			);
			return;
		}
		const blocked = evaluateGuards(task, context);
		if (blocked !== null) {
			ctx.ui.notify(`do-always: ${blocked}`, "info");
			return;
		}
		// Render with the same context the selector/preview used, so what the
		// user saw is exactly what gets injected.
		const prompt = renderTaskPrompt(state, task, toPromptContext(context));
		// `plan` and `run` both send immediately; only `plan` asked for the plan
		// block (renderTaskPrompt), so the summary path differs by itself.
		if (runModeFor(state, task) !== "fill") {
			// Fire-and-forget: sendUserMessage returns void; the run proceeds
			// independently (see the chain control notes for why).
			// Track the task so we can post a summary after agent_end.
			armPendingSummary(state, task.name);
			pi.sendUserMessage(prompt, { deliverAs: 'followUp' });
			ctx.ui.notify(`do-always: auto-ran "${task.name}"`, "info");
			return;
		}
		if (ctx.mode === "tui") {
			ctx.ui.setEditorText(prompt);
			ctx.ui.notify(`do-always: prompt for "${task.name}" filled — press Enter to run`, "info");
		} else {
			pi.sendUserMessage(prompt, { deliverAs: 'followUp' });
		}
	}

	pi.on("agent_start", () => {
		chainAgentStart(state);
		planAgentStart(state);
	});

	pi.on("agent_end", (event) => {
		// The agent may have changed the repo — drop the TTL context cache so
		// the next action sees the new tree (a running chain keeps its own
		// per-action snapshot and is unaffected).
		contextCache.invalidate();
		chainAgentEnd(state, event);
		planAgentEnd(state, event, () => state.chainWaiter !== null);
	});

	// The settle that follows a chain run's agent_end (or the
	// failed-to-start grace timer): settle the waiter there, not in
	// agent_end, because agent_end can fire while a queued follow-up is
	// still pending — the settle is the point where the session is
	// truly idle. A settle with no waiter is a plain user turn (or the
	// settle of a completed auto-run, which offers its captured reply).
	pi.on("agent_settled", () => {
		// The session is fully idle — every message_end of the finished run
		// has fired, so the execution follow-up's strip-only flag is done.
		clearStripOnly(state);
		if (state.chainWaiter) {
			settleChainWaiter(state, state.chainWaiter.started ? (state.chainWaiter.outcome ?? "completed") : "failed-to-start");
			return;
		}
		planAgentSettled(state, pi, () => state.chainActive);
	});

	pi.on("message_end", (event) => {
		return planMessageEnd(state, event.message, () => state.chainWaiter !== null || state.chainActive);
	});

	pi.on("session_start", async (_event, ctx) => {
		state.lastCtx = ctx;
		// Surface config validation problems (the README promises warnings);
		// in non-TUI modes there is no UI, so fall back to the console.
		const onError = (m: string) => {
			if (ctx.mode === "tui") ctx.ui.notify(m, "warning");
			else console.warn(m);
		};
		// A failed chain's status widget is a trace of the previous session;
		// start each session clean.
		clearChainWidget(state, ctx);
		// Likewise a stale auto-run summary flag (e.g., a send that never
		// started) must not post a spurious summary for this session's turns.
		resetPendingSummary(state);
		state.loadedCwd = ctx.cwd;
		const config = loadConfig(ctx.cwd, onError);
		applyConfig(state, config);
		refreshVisible(state, ctx.cwd, await contextCache.get(ctx.cwd));
		registerShortcut(config.shortcut, onError);
	});

	/**
	 * Register the selector shortcut from a resolved config value (null
	 * disables it). Called from session_start so it reads the session's cwd,
	 * not the process cwd; re-registering the same key is idempotent.
	 */
	function registerShortcut(shortcut: string | null, onError: (message: string) => void): void {
		if (shortcut === null) return;
		const shortcutKey = isValidKeyId(shortcut) ? shortcut : DEFAULT_SHORTCUT;
		if (shortcutKey !== shortcut) {
			onError(`do-always: invalid shortcut "${shortcut}" in do-always.json — using ${DEFAULT_SHORTCUT}`);
		}
		pi.registerShortcut(shortcutKey as KeyId, {
			description: "do-always: pick a common task",
			handler: async (ctx) => {
				await runDoAlways("", ctx);
			},
		});
	}

	pi.registerCommand("do-always", {
		description: "Pick a common task (review, readme, ...) by number — fills the prompt",
		getArgumentCompletions: (prefix) => {
			const p = prefix.trim().toLowerCase();
			// Number tasks by position in the VISIBLE (when-filtered) list — the
			// same list the selector and `/do-always <n>` use. The cache is
			// refreshed on session start and every command run; when it is
			// stale, fall back to the full list rather than guessing.
			const visible = state.visibleCache?.cwd === state.loadedCwd ? state.visibleCache.visible : state.tasks;
			const matches = [
				{ value: "list", label: "list" },
				{ value: "list-details", label: "list-details" },
				{ value: "replan", label: "replan" },
				{ value: "questionnaire", label: "questionnaire (toggle)" },
				{ value: "mode", label: "mode (show or set how a task runs)" },
				{ value: "chain", label: "chain (list the saved chains)" },
				{ value: "task", label: "task <name> (run a task, bypassing the subcommand keywords)" },
				...Object.entries(state.namedChains).map(([name, steps]) => ({
					value: `chain ${name}`,
					label: `chain ${name} — ${steps.join(" → ")}`,
				})),
				{ value: "testplan", label: "testplan (dry-run the plan questionnaire)" },
				...visible.map((t, i) => ({ value: t.name, label: `${i + 1}. ${t.name}` })),
				// Config-level aliases (key → task name), resolved by `/do-always <key>`.
				...Object.entries(state.aliases).map(([alias, name]) => ({ value: alias, label: `${alias} → ${name}` })),
			].filter((c) => c.value.toLowerCase().includes(p));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			await runDoAlways(args, ctx);
		},
	});

	async function runDoAlways(args: string, ctx: ExtensionContext): Promise<void> {
		state.lastCtx = ctx;
		// Reload when the active directory changes, so switching projects
		// mid-session serves the right config instead of stale tasks.
		if (ctx.cwd !== state.loadedCwd) {
			state.loadedCwd = ctx.cwd;
			const onError = (m: string) => {
				if (ctx.mode === "tui") ctx.ui.notify(m, "warning");
				else console.warn(m);
			};
			applyConfig(state, loadConfig(ctx.cwd, onError));
		}

		// One context per command run: shared by visibility filtering, rendering,
		// and the completion cache (never inside a render loop).
		const cache = createSnapshotCache((cwd) => contextCache.get(cwd));
		const context = await cache.get(ctx.cwd);
		const visible = refreshVisible(state, ctx.cwd, context);

		const arg = args.trim();

		// `/do-always task <name|n>` is the escape hatch for a task whose name (or
		// alias) collides with a subcommand keyword: the keywords below are matched
		// against `cmdArg`, which is empty when a task was forced, while the task
		// tail resolves `taskArg`. Double quotes keep a multi-word name in one
		// piece, so a name ending in a mode word stays addressable.
		const forced = /^task(?:\s|$)/i.test(arg);
		const cmdArg = forced ? "" : arg;
		const taskArg = forced ? splitArgs(arg.replace(/^task\s*/i, "")).join(" ") : arg;
		if (forced && taskArg === "") {
			ctx.ui.notify(
				"do-always: /do-always task <name|number> — run a task by name, bypassing the subcommand keywords",
				"info",
			);
			return;
		}

		if (!arg) {
			if (ctx.mode === "tui") {
				await showSelector(state, ctx, context, cache, { fillPrompt, runChain });
			} else {
				ctx.ui.notify(`do-always tasks (use /do-always <number|name>):\n${formatList(visible)}`, "info");
			}
			return;
		}

		if (cmdArg.toLowerCase() === "list") {
			ctx.ui.notify(formatList(visible), "info");
			return;
		}

		// Per-task run mode: how a task runs when it is selected — `plan` (send +
		// plan questionnaire), `run` (send as-is, plain summary) or `fill` (put the
		// prompt in the editor). This is the command-line twin of the selector's
		// ctrl+p; a task's config `mode` field is the permanent knob, an override
		// here lasts for the session.
		if (cmdArg.split(/\s+/)[0].toLowerCase() === "mode") {
			const rest = splitArgs(cmdArg.trim().slice("mode".length));
			if (rest.length === 0) {
				const head = "do-always run modes — ctrl+p in the selector, or /do-always mode <task> [plan|run|fill|default]:";
				ctx.ui.notify(`${head}\n${formatRunModes(visible, (t) => runModeFor(state, t), (t) => runModeSourceFor(state, t), state.markers)}`, "info");
				return;
			}
			// The trailing token may be the mode; what precedes it is the task name
			// (names contain spaces: "mode review changes fill").
			const maybeMode = rest.length > 1 ? parseRunMode(rest[rest.length - 1]) : null;
			const nameArg = (maybeMode === null ? rest : rest.slice(0, -1)).join(" ");
			const target = resolveTask(/^\d+$/.test(nameArg) ? visible : state.tasks, nameArg, state.aliases);
			if (!target) {
				const available = visible.map((t, i) => `${i + 1}=${t.name}`).join(", ");
				ctx.ui.notify(`do-always: unknown task "${nameArg}". Available: ${available}`, "error");
				return;
			}
			if (maybeMode === null) {
				const next = cycleRunMode(state, target);
				ctx.ui.notify(`do-always: "${target.name}" → ${runModeLabel(next)} — this session only`, "info");
				return;
			}
			if (maybeMode === "default") {
				setRunMode(state, target.name, null);
				const from = runModeSourceFor(state, target) === "config" ? "its config `mode`" : "its default";
				ctx.ui.notify(`do-always: "${target.name}" → ${runModeLabel(runModeFor(state, target))} (${from})`, "info");
				return;
			}
			setRunMode(state, target.name, maybeMode);
			ctx.ui.notify(`do-always: "${target.name}" → ${runModeLabel(maybeMode)} — this session only`, "info");
			return;
		}

		// Re-open the questionnaire for the last offered plan proposal (e.g.
		// after an accidental esc). Re-offers the same captured reply, so the
		// confirm/withdraw behavior is exactly as before.
		if (cmdArg.toLowerCase() === "replan") {
			if (!state.lastProposal) {
				ctx.ui.notify(`do-always: no plan proposal to re-open — run a Plan task (${state.markers.plan}) first`, "info");
				return;
			}
			void offerPlanProposal(state, pi, state.lastProposal, ctx);
			return;
		}

		// Toggle the questionnaire on/off for the rest of this session.
		if (cmdArg.toLowerCase() === "questionnaire") {
			state.questionnaireEnabled = !state.questionnaireEnabled;
			ctx.ui.notify(
				state.questionnaireEnabled
					? "do-always: questionnaire enabled (plan proposals will be offered)"
					: "do-always: questionnaire disabled (plan proposals will not be offered)",
				"info",
			);
			return;
		}

		// Saved chains (the config's `chains` object): list them, or run one
		// through the same runner the selector's chain row uses — guards, the
		// report file, the status widget and the one-chain-at-a-time rule all
		// apply unchanged, and it works in non-TUI modes too (where the
		// selector's ORDER column is not available at all).
		if (cmdArg.toLowerCase() === "chain" || cmdArg.toLowerCase().startsWith("chain ")) {
			const name = cmdArg.trim().slice("chain".length).trim();
			if (name === "") {
				if (Object.keys(state.namedChains).length === 0) {
					ctx.ui.notify('do-always: no saved chains — add a "chains" object to do-always.json', "info");
					return;
				}
				ctx.ui.notify(
					`do-always saved chains (run one with /do-always chain <name>):\n${formatNamedChains(
						state.namedChains,
						state.tasks,
						(t) => runModeGlyph(runModeFor(state, t), state.markers),
						state.markers,
					)}`,
					"info",
				);
				return;
			}
			const found = resolveNamedChain(state.namedChains, name);
			if (!found) {
				const available = Object.keys(state.namedChains).join(", ");
				ctx.ui.notify(
					available === ""
						? `do-always: unknown chain "${name}" — no saved chains are configured`
						: `do-always: unknown chain "${name}". Available: ${available}`,
					"error",
				);
				return;
			}
			// Resolve every step to its canonical task name (by name or alias):
			// the runner matches names exactly and skips what it cannot find, so
			// a renamed task would silently shorten the chain. Report it instead.
			const steps = found.steps.map((s) => findTaskByName(state.tasks, s));
			const missing = found.steps.filter((s, i) => steps[i] === undefined);
			if (missing.length > 0) {
				ctx.ui.notify(
					`do-always: chain "${found.name}" refers to unknown task${missing.length !== 1 ? "s" : ""}: ${missing.join(", ")}`,
					"error",
				);
				return;
			}
			await runChain(
				steps.map((t) => (t as DoAlwaysTask).name),
				ctx,
				cache,
			);
			return;
		}

		// Test mode: dry-run the post-plan questionnaire flow (parse →
		// diagnostics → questionnaire → execution prompt) without a real Plan
		// run. Samples: "ok" (default) is a well-formed reply with a closed
		// plan block; "malformed" is the failure mode observed in the wild
		// (unclosed fence, JSON cut off before the root brace, trailing
		// tool-call XML tags); "stray" is the other one (complete JSON, but a
		// tier closed with an extra brace — exercises the closer repair);
		// "last" uses the last assistant reply of this session — the way to
		// check why the questionnaire was or wasn't offered after a real Plan
		// run. Confirming never sends anything: the execution prompt is
		// printed instead.
		if (cmdArg.toLowerCase().startsWith("testplan")) {
			const [, sub = "ok"] = cmdArg.toLowerCase().split(/\s+/);
			let text: string;
			let label: string;
			if (sub === "last") {
				if (!state.lastAssistantText) {
					ctx.ui.notify("do-always: testplan — no assistant reply captured yet in this session — run something first", "info");
					return;
				}
				text = state.lastAssistantText;
				label = "the last assistant reply";
			} else if (sub === "malformed") {
				text = TEST_PLAN_SAMPLE_MALFORMED;
				label = "the malformed sample (unclosed fence, truncated JSON, trailing tool tags)";
			} else if (sub === "stray") {
				text = TEST_PLAN_SAMPLE_STRAY_BRACE;
				label = "the stray-brace sample (complete JSON, one tier closed with an extra brace)";
			} else if (sub === "ok") {
				text = TEST_PLAN_SAMPLE_OK;
				label = "the well-formed sample";
			} else {
				ctx.ui.notify("do-always: testplan [ok|malformed|stray|last] — unknown sample (use ok, malformed, stray, or last)", "info");
				return;
			}
			// Always say what the parser concluded — that is the point of the
			// test mode (it mirrors offerPlanProposal's decision exactly).
			const diag = planBlockDiagnostics(text);
			if (diag.kind === "none") {
				ctx.ui.notify(`do-always: testplan — no plan block found in ${label}`, "warning");
				return;
			}
			if (diag.kind === "malformed") {
				ctx.ui.notify(`do-always: testplan — the plan block in ${label} is not valid JSON (${diag.detail})`, "warning");
				return;
			}
			if (diag.kind === "empty") {
				ctx.ui.notify(`do-always: testplan — the plan block in ${label} parsed but has no action items`, "warning");
				return;
			}
			ctx.ui.notify(
				`do-always: testplan — ${diag.itemCount} item(s) parsed from ${label}; the questionnaire follows (dry-run: confirming prints the execution prompt instead of sending it)`,
				"info",
			);
			void offerPlanProposal(state, pi, { taskName: "Test plan", text }, ctx, { dryRun: true });
			return;
		}

		if (cmdArg.toLowerCase() === "list-details") {
			// Display only — the description is metadata; selecting a task injects just its prompt.
			// Render with the current context so what is shown is what gets injected.
			const strings = toPromptContext(context);
			const details = visible
				.map((t, i) => {
					const lines = [`${i + 1}. ${t.name}`];
					if (t.description) lines.push(`   description: ${t.description}`);
					lines.push("   prompt (this is what gets injected on select):");
					for (const line of renderTaskPrompt(state, t, strings).split("\n")) lines.push(`   ${line}`);
					return lines.join("\n");
				})
				.join("\n\n");
			if (ctx.mode === "tui") {
				await ctx.ui.editor("do-always — task details (only the prompt is injected; esc to close)", details);
			} else {
				ctx.ui.notify(details, "info");
			}
			return;
		}

		// Numbers index the VISIBLE list (what the user sees in the selector and
		// `list`); names resolve against the full set so picking a hidden task by
		// name gets an explanatory message below instead of "unknown task".
		const task = resolveTask(/^\d+$/.test(taskArg) ? visible : state.tasks, taskArg, state.aliases);
		if (!task) {
			const available = visible.map((t, i) => `${i + 1}=${t.name}`).join(", ");
			ctx.ui.notify(`do-always: unknown task "${taskArg}". Available: ${available}`, "error");
			return;
		}
		// Respect the task's `when` condition: never inject a task hidden for the
		// current environment (the selector and lists already hide it).
		if (!evaluateWhen(task, context)) {
			ctx.ui.notify(`do-always: "${task.name}" is hidden by its "when" condition`, "info");
			return;
		}
		await fillPrompt(task, ctx, context);
	}
}
