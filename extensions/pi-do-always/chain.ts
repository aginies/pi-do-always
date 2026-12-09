/**
 * The chain runner for the do-always extension: runs a sequence of tasks one
 * after another, each as its own turn, awaiting each step's run to fully
 * settle before sending the next. Aborting (or erroring) a step stops the
 * chain.
 *
 * `pi.sendUserMessage` is fire-and-forget (returns void), so the runner
 * sequences steps on session events:
 *   agent_start   — the run actually began. A send that fails before the
 *                   run starts (no API key, compaction collision) never
 *                   emits agent events and its error is swallowed by the
 *                   runtime; the grace timer in sendAndWait turns that
 *                   into "failed-to-start".
 *   agent_end     — carries the run's messages; the last assistant
 *                   message's stopReason gives completed/aborted/error.
 *   agent_settled — the session is fully idle (the busy flag is cleared
 *                   before this fires), so the next step can be sent
 *                   safely; auto-retry, compaction, and queued
 *                   continuations have all had their chance.
 *
 * Results are appended to a Markdown report file (one per run, in the
 * project root) as each step finishes, so earlier steps' results survive
 * later steps' output scrolling them off screen; the report formatting
 * itself is pure and lives in tasks.ts.
 */
import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import type {
	AgentEndEvent,
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
	UNICODE_MARKERS,
	assistantText,
	chainSummary,
	evaluateGuards,
	reportAbandonedFooter,
	reportFooter,
	reportHeader,
	reportStepSection,
	reportWorthKeeping,
	renderPrompt,
	resolveReportPath,
	stepSummary,
	toPromptContext,
	validateChain,
	type ChainStepOutcome,
	type DoAlwaysTask,
	type Markers,
	type TaskContext,
} from "./tasks";
import type { ChainStepStatus, ChainStepView, DoAlwaysState } from "./state";
import { changedFileCount, type SnapshotCache } from "./context";
import { lastAssistantMessage, outcomeFromStopReason } from "./plan";
import { runModeFor } from "./run-mode";

/** The below-prompt status widget's key (one widget per extension instance). */
const CHAIN_WIDGET_KEY = "do-always-chain";

/**
 * How many step sections are kept in memory for the inline report view
 * (the file on disk has all of them).
 */
const MAX_INLINE_SECTIONS = 3;

// ── Waiter ───────────────────────────────────────────────────────────────

/**
 * Settle the armed chain waiter with `outcome`: forget it, clear its grace
 * timer, record the step's duration, and resolve the runner's await.
 */
export function settleChainWaiter(state: DoAlwaysState, outcome: ChainStepOutcome): void {
	if (!state.chainWaiter) return;
	const waiter = state.chainWaiter;
	state.chainWaiter = null;
	if (waiter.timer) clearTimeout(waiter.timer);
	if (waiter.startTime !== undefined) {
		state.chainDurations[waiter.stepIndex] = performance.now() - waiter.startTime;
	}
	waiter.resolve(outcome);
}

/**
 * Arm the chain waiter and resolve when the next run has fully settled
 * (agent_settled), reporting that run's outcome. With `graceMs`, resolves
 * "failed-to-start" if no agent_start arrives in time — a send that throws
 * before the run begins emits no agent events and its error is swallowed by
 * the runtime. `stepIndex` tags the waiter so the report knows which chain
 * step the run belongs to.
 */
export function armWaiter(state: DoAlwaysState, graceMs?: number, stepIndex = 0): Promise<ChainStepOutcome> {
	return new Promise((resolve) => {
		const timer = graceMs
			? setTimeout(() => {
					if (state.chainWaiter && !state.chainWaiter.started) settleChainWaiter(state, "failed-to-start");
				}, graceMs)
			: null;
		state.chainWaiter = { started: false, outcome: null, timer, resolve, stepIndex };
	});
}

/**
 * Send a prompt and resolve when the run it starts has fully settled,
 * reporting the run's outcome (see armWaiter).
 */
function sendAndWait(
	state: DoAlwaysState,
	pi: ExtensionAPI,
	prompt: string,
	graceMs = 10_000,
	stepIndex = 0,
): Promise<ChainStepOutcome> {
	const done = armWaiter(state, graceMs, stepIndex);
	pi.sendUserMessage(prompt, { deliverAs: "followUp" });
	return done;
}

// ── Status widget ────────────────────────────────────────────────────────

/** Status marker glyph (all one column wide) with its color. */
function stepMarker(status: ChainStepStatus, theme: Theme, m: Markers = UNICODE_MARKERS): string {
	switch (status) {
		case "completed":
			return theme.fg("success", m.stepDone);
		case "running":
			return theme.fg("accent", theme.bold(m.stepRunning));
		case "waiting":
			return theme.fg("warning", m.stepRunning);
		case "aborted":
			return theme.fg("warning", m.stepAborted);
		case "error":
		case "failed-to-start":
			return theme.fg("error", m.stepError);
		case "skipped":
			return theme.fg("muted", m.stepSkipped);
		default:
			return theme.fg("dim", m.stepPending);
	}
}

/** Replace the chain status and refresh the widget. */
function showChainStatus(state: DoAlwaysState, ctx: ExtensionContext, steps: ChainStepView[], note?: string): void {
	state.chainStatus = { steps, note };
	updateChainWidget(state, ctx);
}

/** Update one step's status (and optionally the note) and refresh. */
function setChainStep(
	state: DoAlwaysState,
	ctx: ExtensionContext,
	index: number,
	status: ChainStepStatus,
	note?: string,
): void {
	if (!state.chainStatus) return;
	const s = state.chainStatus.steps[index];
	if (s) s.status = status;
	if (note !== undefined) state.chainStatus.note = note;
	updateChainWidget(state, ctx);
}

/**
 * Mark the chain as stopped at `index` with `status`, keeping the widget
 * visible as a trace of where it stopped.
 */
function markChainStopped(
	state: DoAlwaysState,
	ctx: ExtensionContext,
	index: number,
	status: ChainStepStatus,
	detail?: string,
): void {
	const name = state.chainStatus?.steps[index]?.name;
	setChainStep(
		state,
		ctx,
		index,
		status,
		`stopped at step ${index + 1}${name ? ` (${name})` : ""}${detail ? `: ${detail}` : ""}`,
	);
}

/**
 * Remove the widget and forget the status (and any in-flight report).
 * When the report never reached a terminal path (e.g., the session ended
 * mid-chain), it is closed by `closeAbandonedReport`.
 */
export function clearChainWidget(state: DoAlwaysState, ctx: ExtensionContext): void {
	if (!state.chainStatus) return;
	const statuses = state.chainStatus.steps.map((s) => s.status);
	state.chainStatus = null;
	closeAbandonedReport(state, statuses);
	state.chainReport = null;
	if (ctx.mode === "tui") ctx.ui.setWidget(CHAIN_WIDGET_KEY, undefined);
}

/**
 * Render the status widget from `chainStatus` (TUI only): the chain's steps
 * with per-step markers, a (n/N) progress line, and the note, below the
 * editor. Refreshed on every step change; removed by `clearChainWidget`
 * when the chain completes or a new prompt starts.
 */
function updateChainWidget(state: DoAlwaysState, ctx: ExtensionContext): void {
	if (ctx.mode !== "tui" || !state.chainStatus) return;
	const { steps, note } = state.chainStatus;

	// Chain status widget: stays below the editor.
	ctx.ui.setWidget(
		CHAIN_WIDGET_KEY,
		(tui, theme) => {
			const lines: string[] = [];
			// (n/N): the step the chain is currently at (N when it is done).
			let at = 0;
			steps.forEach((s, i) => {
				if (s.status !== "pending") at = i + 1;
			});
			lines.push(theme.fg("accent", theme.bold(`${state.markers.chainHeader} do-always (${at}/${steps.length})`)));
			for (const s of steps) {
				lines.push(`  ${stepMarker(s.status, theme, state.markers)} ${s.name}`);
			}
			if (note) lines.push(theme.fg("muted", truncateToWidth(`  ${note}`, tui.terminal.columns - 2, "…")));
			const container = new Container();
			for (const line of lines) container.addChild(new Text(line, 1, 0));
			return container;
		},
		{ placement: "belowEditor" },
	);
}

// ── Report file ──────────────────────────────────────────────────────────

/**
 * Write the deferred report header so the file exists before the first
 * section/footer append. Returns false when there is no report or the write
 * failed (a warning was shown); the chain runs on without a file.
 */
function ensureReportFile(state: DoAlwaysState, ctx: ExtensionContext | null): boolean {
	const report = state.chainReport;
	if (!report || report.written) return report !== null;
	try {
		writeFileSync(report.path, report.header);
		report.written = true;
		return true;
	} catch (err) {
		ctx?.ui.notify(`do-always: could not create the report file: ${err}`, "warning");
		return false;
	}
}

/**
 * Finish the report file: append the summary footer. Called on every
 * terminal path (complete, stopped, skipped); a no-op when no report was
 * created (disabled or write failure). A run that produced nothing worth
 * keeping (no completed step, no result text) leaves no file behind — see
 * `reportWorthKeeping`. When the chain completed fully (all steps done),
 * removes the status widget so nothing lingers below the prompt; otherwise
 * keeps it as a trace with the report path in the note.
 */
async function finishReport(state: DoAlwaysState, ctx: ExtensionContext): Promise<void> {
	if (!state.chainReport || !state.chainStatus) return;
	const statuses = state.chainStatus.steps.map((s) => s.status);
	// Nothing worth keeping — remove the (mostly) empty file so a quick
	// same-minute retry doesn't get a -N sibling next to it.
	if (!reportWorthKeeping(statuses, state.chainReport.hasContent)) {
		closeAbandonedReport(state, statuses);
		state.chainReport = null;
		return;
	}
	if (ensureReportFile(state, ctx)) {
		try {
			appendFileSync(state.chainReport.path, reportFooter(statuses, new Date()));
			state.chainReport.footerWritten = true;
		} catch (err) {
			ctx.ui.notify(`do-always: could not update the report file: ${err}`, "warning");
		}
	}
	const prev = state.chainStatus.note ? `${state.chainStatus.note} ${state.markers.bullet} ` : "";
	state.chainStatus.note = `${prev}${state.markers.reportNote} ${state.chainReport.display}`;
	// Chain fully done → show the inline report, then clear the
	// trace widget. Chain stopped early → keep the trace widget.
	const allDone = statuses.every((s) => s === "completed");
	if (allDone) {
		await showInlineReport(state, ctx);
		clearChainWidget(state, ctx);
	} else {
		updateChainWidget(state, ctx);
	}
}

/**
 * Show the full chain report in an ephemeral editor view when a chain
 * completes (TUI only). Built from in-memory section data (no file read
 * needed). Nothing is persisted to the session — the view closes with Esc
 * and the report file on disk is the permanent artifact. In non-TUI modes
 * the editor is a no-op; the final notification carries the file path.
 */
async function showInlineReport(state: DoAlwaysState, ctx: ExtensionContext): Promise<void> {
	if (ctx.mode !== "tui") return;
	if (!state.chainReport || !state.chainStatus || state.chainReport.sections.length === 0) return;
	// Reconstruct the report from in-memory sections. Only the last
	// MAX_INLINE_SECTIONS are kept (the file on disk has all of them), so
	// flag the omission when a step has no section in the window.
	const shownSteps = new Set(state.chainReport.sections.map((s) => s.index));
	const omitted = state.chainStatus.steps.length - shownSteps.size;
	const lines: string[] = [];
	lines.push(`# do-always chain report — ${new Date().toISOString().slice(0, 10)}`);
	lines.push("");
	lines.push(`- Project: ${ctx.cwd}`);
	lines.push(`- Steps: ${state.chainStatus.steps.map((s) => s.name).join(" → ")}`);
	lines.push("");
	if (omitted > 0) {
		lines.push(`> … ${omitted} earlier step${omitted === 1 ? "" : "s"} omitted — see ${state.chainReport.display}`);
		lines.push("");
	}
	for (const sec of state.chainReport.sections) {
		lines.push(sec.markdown);
	}
	// Footer.
	const statuses = state.chainStatus.steps.map((s) => s.status);
	lines.push(reportFooter(statuses, new Date()));

	// Ephemeral editor view: read the report, Esc to dismiss. Unlike
	// pi.sendMessage this persists nothing to the session.
	await ctx.ui.editor("do-always — chain report", lines.join("\n"));
}

/**
 * Close an in-flight report that never reached a terminal path (e.g., the
 * session ended mid-chain): delete the file when the run produced nothing
 * worth keeping (a no-op when the deferred header was never written),
 * otherwise append an "abandoned" footer so it does not stay header-only on
 * disk.
 */
function closeAbandonedReport(state: DoAlwaysState, statuses: string[]): void {
	if (!state.chainReport || state.chainReport.footerWritten) return;
	if (!reportWorthKeeping(statuses, state.chainReport.hasContent)) {
		// Nothing worth keeping — remove the file if it was written.
		if (state.chainReport.written) {
			try {
				unlinkSync(state.chainReport.path);
			} catch {
				// Best effort — the file stays on disk.
			}
		}
		return;
	}
	try {
		if (state.chainReport.written) {
			appendFileSync(state.chainReport.path, reportAbandonedFooter(statuses, new Date()));
		} else {
			writeFileSync(state.chainReport.path, state.chainReport.header + reportAbandonedFooter(statuses, new Date()));
		}
	} catch {
		// Best effort — the report file stays as-is on disk.
	}
}

// ── Event transitions (wired in index.ts) ────────────────────────────────

/**
 * A run started: the armed waiter's run really began (start its timer and
 * the report's step clock), and the fill-first / trace widget is refreshed.
 */
export function chainAgentStart(state: DoAlwaysState): void {
	if (state.chainWaiter) {
		state.chainWaiter.started = true;
		state.chainWaiter.startTime = performance.now();
	}
	// The run actually began — time the step for the report.
	if (state.chainReport) state.chainReport.stepStartedAt = new Date();
	// Fill-first: step 1 left the editor and is running — update the widget
	// (and drop the "press Enter" note) as soon as the run starts.
	if (state.lastCtx && state.chainStatus?.steps[0]?.status === "waiting") {
		setChainStep(state, state.lastCtx, 0, "running", "");
	}
	// User entered a new prompt and the old chain is no longer active —
	// clear the trace widget so nothing lingers below the prompt.
	if (!state.chainActive && state.chainStatus && state.lastCtx) {
		clearChainWidget(state, state.lastCtx);
	}
}

/**
 * A run ended: record the armed waiter's outcome and append the step's
 * result to the report while the transcript is fresh (the step's final
 * assistant message is its result).
 */
export function chainAgentEnd(state: DoAlwaysState, event: AgentEndEvent): void {
	if (!state.chainWaiter) return;
	const lastAssistant = lastAssistantMessage(event.messages);
	if (lastAssistant) {
		const outcome = outcomeFromStopReason(lastAssistant.stopReason);
		state.chainWaiter.outcome = outcome;
		// Append this step's result to the report while the transcript is
		// fresh (the step's final assistant message is its result).
		if (state.chainReport && state.chainStatus) {
			const idx = state.chainWaiter.stepIndex;
			// A retried/continued run emits a second agent_end for the same
			// step before agent_settled — mark the repeat so the report
			// shows both attempts without a duplicate heading.
			const isRetry = state.chainReport.lastStepSection === idx;
			const name = state.chainStatus.steps[idx]?.name ?? `step ${idx + 1}`;
			const displayName = isRetry ? `${name} (retry)` : name;
			const text = assistantText(lastAssistant.content);
			const section = reportStepSection(
				idx,
				displayName,
				outcome,
				state.chainReport.stepStartedAt,
				new Date(),
				text,
			);
			if (ensureReportFile(state, state.lastCtx)) {
				try {
					appendFileSync(state.chainReport.path, section);
					state.chainReport.lastStepSection = idx;
					if (text.trim() !== "") state.chainReport.hasContent = true;
					// Keep in-memory section data for inline display (bounded);
					// index lets it number sections like the file.
					state.chainReport.sections.push({ index: idx, markdown: section });
					if (state.chainReport.sections.length > MAX_INLINE_SECTIONS) {
						state.chainReport.sections.splice(0, state.chainReport.sections.length - MAX_INLINE_SECTIONS);
					}
				} catch (err) {
					state.lastCtx?.ui.notify(`do-always: could not update the report file: ${err}`, "warning");
				}
			}
			state.chainReport.stepStartedAt = null;
		}
	}
}

// ── Runner ───────────────────────────────────────────────────────────────

/**
 * Run a chain: each step is sent as its own turn, awaited in order, so the
 * steps run strictly one after another. Aborting (or erroring) a step stops
 * the chain.
 *
 * Step 1 follows the task's autoRun semantics: ⚡ tasks (and non-TUI modes)
 * are sent immediately; fill tasks put step 1 in the editor and wait for
 * its run to settle before starting the remaining steps.
 *
 * `cache` is the per-action snapshot (what the user saw in the preview is
 * what gets injected); `getContext` is the extension-level TTL cache, used
 * for the fresh post-step builds (the snapshot is fixed for the action).
 */
export async function runChain(
	state: DoAlwaysState,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	names: string[],
	cache: SnapshotCache,
	getContext: (cwd: string) => Promise<TaskContext>,
): Promise<void> {
	if (state.chainActive) {
		ctx.ui.notify("do-always: a chain is already running — wait for it to finish (or abort the current step with Esc)", "info");
		return;
	}
	const steps = names
		.map((n) => state.tasks.find((t) => t.name === n))
		.filter((t): t is DoAlwaysTask => t !== undefined);
	if (steps.length === 0) {
		ctx.ui.notify("do-always: nothing to run", "info");
		return;
	}
	// Fail fast: report the first blocked step before sending anything.
	const blocked = validateChain(state.tasks, { items: names, history: [] }, await cache.get(ctx.cwd));
	if (blocked) {
		ctx.ui.notify(`do-always: chain blocked at step ${blocked.step} (${blocked.task.name}): ${blocked.message}`, "warning");
		return;
	}
	state.chainActive = true;
	// Per-step durations for the chain-end summary. Re-initialized each
	// chain run so stale durations from a previous run don't leak in.
	// Pre-filled with 0 so the fill-first step (index 0, timed outside
	// runChainSteps) and any unrun steps don't leave `undefined` holes
	// that would poison the reduce with NaN.
	state.chainDurations = Array.from({ length: steps.length }, () => 0);
	// Report file: one per run, in the project root. The header is deferred
	// until the first step section (a chain that dies before that leaves no
	// file), and each step is appended as it finishes (see the report
	// section in tasks.ts). A write failure is not fatal — the chain still
	// runs, just without a report.
	if (state.reportEnabled) {
		const now = new Date();
		const path = resolveReportPath(ctx.cwd, now);
		state.chainReport = {
			path,
			display: relative(ctx.cwd, path),
			header: reportHeader(ctx.cwd, steps.map((t) => t.name), now),
			written: false,
			stepStartedAt: null,
			footerWritten: false,
			lastStepSection: -1,
			hasContent: false,
			sections: [],
		};
	}
	const first = steps[0];
	// A `fill`-mode first step waits in the editor (the user decides when the
	// chain starts); anything else — and every non-TUI mode, where there is no
	// editor to wait in — runs straight away.
	if (runModeFor(state, first) !== "fill" || ctx.mode !== "tui") {
		try {
			showChainStatus(
				state,
				ctx,
				steps.map((t, i) => ({ name: t.name, status: i === 0 ? "running" : "pending" })),
			);
			await runChainSteps(state, pi, ctx, steps, 0, getContext);
		} finally {
			state.chainActive = false;
		}
		return;
	}
	// Fill-first: put step 1 in the editor; the remaining steps start once
	// step 1's run has settled successfully. No grace timer — the user takes
	// as long as they need to press Enter. (If the user runs an unrelated
	// prompt instead, the chain continues after it, as the notification
	// says.)
	showChainStatus(
		state,
		ctx,
		steps.map((t, i) => ({ name: t.name, status: i === 0 ? "waiting" : "pending" })),
		"step 1 is in the editor — press Enter to start",
	);
	const firstContext = await cache.get(ctx.cwd);
	ctx.ui.setEditorText(renderPrompt(first.prompt, toPromptContext(firstContext)));
	ctx.ui.notify(
		`do-always: step 1 of ${steps.length} in the editor — press Enter to run; steps 2–${steps.length} follow automatically`,
		"info",
	);
	void armWaiter(state, undefined, 0).then(async (outcome) => {
		try {
			if (outcome !== "completed") {
				markChainStopped(state, ctx, 0, outcome);
				await finishReport(state, ctx);
				ctx.ui.notify(`do-always: step 1 — ${outcome}; chain stopped`, "error");
				return;
			}
			setChainStep(state, ctx, 0, "completed");
			// Post-step summary for step 1 (fill-first). When more steps
			// follow, the fresh full build doubles as step 2's pre-context
			// (the tree can only change via agent runs, which have settled);
			// a single-task chain only needs the file count.
			let nextContext: TaskContext | undefined;
			let fileCount: number;
			if (steps.length === 1) {
				fileCount = await changedFileCount(ctx.cwd);
			} else {
				nextContext = await getContext(ctx.cwd);
				fileCount = nextContext.files.length;
			}
			const summary = stepSummary(outcome, first.name, state.chainDurations[0], fileCount, state.markers);
			ctx.ui.notify(`do-always: step 1/${steps.length} — ${summary}`, "info");
			await runChainSteps(state, pi, ctx, steps, 1, getContext, nextContext);
		} finally {
			state.chainActive = false;
		}
	});
}

/**
 * Send chain steps `startAt..end` sequentially. Each step evaluates guards
 * and renders prompts against fresh repository context, and each step is
 * awaited until its run has fully settled; an aborted/errored step (or a
 * send that failed to start) stops the chain.
 *
 * Context builds are shared across steps: after each completed step the
 * fresh full build (needed for the file-count summary) is reused as the
 * next step's pre-context — the tree can only change via agent runs, and
 * the step has fully settled before the build runs. `initialContext` lets
 * the fill-first path hand over its post-step-1 build. The last step's
 * summary uses a single-spawn file count instead of a full build.
 */
async function runChainSteps(
	state: DoAlwaysState,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	steps: DoAlwaysTask[],
	startAt: number,
	getContext: (cwd: string) => Promise<TaskContext>,
	initialContext?: TaskContext,
): Promise<void> {
	let context = initialContext ?? (await getContext(ctx.cwd));
	for (let i = startAt; i < steps.length; i++) {
		const step = steps[i];
		const blocked = evaluateGuards(step, context);
		if (blocked) {
			markChainStopped(state, ctx, i, "skipped", blocked);
			await finishReport(state, ctx);
			ctx.ui.notify(`do-always: chain stopped at step ${i + 1} (${step.name}): ${blocked}`, "warning");
			return;
		}
		const prompt = renderPrompt(step.prompt, toPromptContext(context));
		const label = `do-always: step ${i + 1}/${steps.length} — ${step.name}`;
		setChainStep(state, ctx, i, "running");
		ctx.ui.notify(`${label} — starting`, "info");
		const stepStart = performance.now();
		const outcome = await sendAndWait(state, pi, prompt, 10_000, i);
		const stepDuration = state.chainDurations[i] || performance.now() - stepStart;
		state.chainDurations[i] = stepDuration;
		if (outcome === "completed") {
			setChainStep(state, ctx, i, "completed");
			// Post-step summary: files changed + duration. All but the last
			// step get a fresh full build that doubles as the next step's
			// pre-context; the last step only needs the count (one spawn).
			let fileCount: number;
			if (i === steps.length - 1) {
				fileCount = await changedFileCount(ctx.cwd);
			} else {
				context = await getContext(ctx.cwd);
				fileCount = context.files.length;
			}
			const summary = stepSummary(outcome, step.name, stepDuration, fileCount, state.markers);
			ctx.ui.notify(`do-always: step ${i + 1}/${steps.length} — ${summary}`, "info");
			continue;
		}
		markChainStopped(state, ctx, i, outcome);
		await finishReport(state, ctx);
		const summary = stepSummary(outcome, step.name, stepDuration, 0, state.markers);
		if (outcome === "failed-to-start") {
			ctx.ui.notify(`${label} — ${summary} (check model/API key); chain stopped`, "error");
		} else {
			ctx.ui.notify(`${label} — ${summary}; chain stopped`, "error");
		}
		return;
	}
	// Complete: the report file holds the full results of every step;
	// finishReport clears the status widget so nothing lingers below the
	// prompt. Capture the display path first — finishReport clears
	// `chainReport` when the chain is fully done.
	const reportDisplay = state.chainReport?.display;
	// Chain-end summary.
	const completed = state.chainDurations.filter((d) => d > 0).length;
	const totalMs = state.chainDurations.reduce((a, b) => a + b, 0);
	const chainSum = chainSummary(completed, steps.length, totalMs, state.markers);
	if (state.chainReport) {
		await finishReport(state, ctx);
		ctx.ui.notify(`do-always: ${chainSum} — report: ${reportDisplay}`, "info");
	} else {
		clearChainWidget(state, ctx);
		ctx.ui.notify(`do-always: ${chainSum}`, "info");
	}
}
