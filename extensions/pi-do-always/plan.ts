/**
 * Plan capture / strip / offer for the do-always extension: the state machine
 * that watches an auto-run's (or an ordinary turn's) reply for a trailing
 * ```plan block, strips it from the transcript, and offers the parsed
 * proposal through the plan questionnaire (or a plain summary elsewhere).
 *
 * The mutable bookkeeping lives on DoAlwaysState (state.ts); the functions
 * here are the transitions, driven by the session events wired up in
 * index.ts. The plan-block parsing itself is pure and lives in tasks.ts.
 */
import {
	type AgentEndEvent,
	type ExtensionAPI,
	type ExtensionContext,
	type MessageEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
	assistantText,
	endsWithPlanBlock,
	formatPlanExecutionPrompt,
	planBlockDiagnostics,
	planSelectionClear,
	planSelectedItems,
	planSelectAll,
	parsePlanProposal,
	PLAN_NUDGE_PROMPT,
	PLAN_OUTPUT_INSTRUCTION,
	renderPrompt,
	stepSummary,
	stripPlanBlocks,
	type DoAlwaysTask,
} from "./tasks";
import type { DoAlwaysState, PlanCapture } from "./state";
import { runModeFor } from "./run-mode";
import { showPlanQuestionnaire } from "./ui/questionnaire";

/** The task name shown for a plan block captured in an ordinary turn. */
export const AD_HOC_PLAN_LABEL = "Ad-hoc plan";

/**
 * The prompt text for a task: its prompt rendered with the context, plus the
 * plan-output instruction when the task runs in `plan` mode (prepended so the
 * LLM sees it first). The instruction asks for a block only a questionnaire
 * reads, so a task in `run`/`fill` mode gets a plain prompt — asking would only
 * invite JSON nobody consumes.
 */
export function taskPromptParts(
	state: DoAlwaysState,
	task: DoAlwaysTask,
	ctx: Record<string, string>,
): { base: string; plan: boolean } {
	const base = renderPrompt(task.prompt, ctx);
	const plan = runModeFor(state, task) === "plan" && !/(?:```+|~~~+)[^\S\n]*plan\b/i.test(base);
	return { base, plan };
}

/** The prompt text for a task (see taskPromptParts). */
export function renderTaskPrompt(state: DoAlwaysState, task: DoAlwaysTask, ctx: Record<string, string>): string {
	const { base, plan } = taskPromptParts(state, task, ctx);
	if (plan) {
		// Prepend so the LLM sees the instruction first (more reliable in long sessions)
		return `${PLAN_OUTPUT_INSTRUCTION}\n\n${base}`;
	}
	return base;
}

/**
 * The task whose plan block a captured reply is expected to end with — i.e. the
 * one in `plan` mode — or null when the run owes no plan block at all.
 */
export function planTaskFor(state: DoAlwaysState, name: string | null): DoAlwaysTask | null {
	if (!name) return null;
	const task = state.tasks.find((t) => t.name === name);
	if (!task || runModeFor(state, task) !== "plan") return null;
	return task;
}

/**
 * Arm the strip-only flag for an execution follow-up (the run sent after a
 * questionnaire confirm): its reply gets no summary and no questionnaire,
 * but the model may imitate the plan-block instruction still visible in the
 * conversation context and end the summary with a raw ```plan fence nobody
 * consumes — message_end strips it from the transcript (TUI only, honoring
 * `hidePlan`).
 *
 * The flag is cleared when the run settles (agent_settled) — by then every
 * message_end of the run has fired — and by a grace timer in case the send
 * fails before agent_start (in which case the flag would otherwise linger
 * into the next unrelated turn and strip a genuine plan fence from the
 * user's content).
 */
export function armStripOnly(state: DoAlwaysState): void {
	state.stripOnlyRun = true;
	if (state.stripOnlyTimer) clearTimeout(state.stripOnlyTimer);
	state.stripOnlyTimer = setTimeout(() => {
		state.stripOnlyTimer = null;
		state.stripOnlyRun = false;
	}, 10_000);
}

/** Clear the strip-only flag and its grace timer. */
export function clearStripOnly(state: DoAlwaysState): void {
	state.stripOnlyRun = false;
	if (state.stripOnlyTimer) {
		clearTimeout(state.stripOnlyTimer);
		state.stripOnlyTimer = null;
	}
}

/**
 * Reset the auto-run summary bookkeeping (session start): a stale flag would
 * post a spurious summary for this session's turns.
 */
export function resetPendingSummary(state: DoAlwaysState): void {
	state.pendingSummaryTask = null;
	state.pendingProposal = null;
	state.lastProposal = null;
	state.pendingPlanRaw = null;
	state.adhocPlanRaw = null;
	state.lastAssistantText = null;
	state.planNudgeSent = false;
	state.planFollowUpTask = null;
	clearStripOnly(state);
	if (state.pendingSummaryTimer) {
		clearTimeout(state.pendingSummaryTimer);
		state.pendingSummaryTimer = null;
	}
}

/**
 * Arm the auto-run summary for a single (non-chain) task sent via
 * pi.sendUserMessage: the summary posts at agent_end.
 *
 * The grace timer covers a send that fails before the run starts (no API
 * key, compaction collision): such a send emits no agent events at all and
 * its error is swallowed by the runtime, so without it the stale flag would
 * post a spurious summary for the next unrelated turn.
 */
export function armPendingSummary(state: DoAlwaysState, name: string): void {
	state.pendingSummaryTask = name;
	state.planNudgeSent = false;
	// Only a run whose prompt asked for a plan block can be expected to
	// deliver one later (see planFollowUpTask).
	state.planFollowUpTask = planTaskFor(state, name) !== null ? name : null;
	// A new auto-run supersedes any pending execution-run strip.
	clearStripOnly(state);
	if (state.pendingSummaryTimer) clearTimeout(state.pendingSummaryTimer);
	state.pendingSummaryTimer = setTimeout(() => {
		state.pendingSummaryTimer = null;
		if (!state.pendingSummaryTask) return;
		const n = state.pendingSummaryTask;
		state.pendingSummaryTask = null;
		// The run never happened, so no plan block is owed for it either.
		state.planFollowUpTask = null;
		state.lastCtx?.ui.notify(`do-always: "${n}" failed to start (check model/API key)`, "error");
	}, 10_000);
}

/**
 * The agent started a new run: cancel the grace timers (the run really
 * began) and drop any captured plan proposal — a new run makes it stale.
 */
export function planAgentStart(state: DoAlwaysState): void {
	// The run actually began — cancel the auto-run task's failed-to-start
	// grace timer (its summary posts at agent_end).
	if (state.pendingSummaryTimer) {
		clearTimeout(state.pendingSummaryTimer);
		state.pendingSummaryTimer = null;
	}
	// A strip-only execution run keeps its flag for the run's lifetime
	// (message_end fires after this); only its grace timer is cancelled.
	if (state.stripOnlyTimer) {
		clearTimeout(state.stripOnlyTimer);
		state.stripOnlyTimer = null;
	}
	// A new run began before the captured plan proposal was offered (the
	// user typed a prompt right after the Plan run ended) — it is stale.
	state.pendingProposal = null;
	state.pendingPlanRaw = null;
	state.adhocPlanRaw = null;
}

/**
 * The agent finished a run: remember the last reply (for testplan last),
 * post the single auto-run task's summary (or capture its plan proposal),
 * and resolve the follow-up/any-plan captures into pending proposals.
 *
 * `isChainWaiter` mirrors the original handler's guard: the plan blocks are
 * skipped only while a chain WAITER is in flight (a chain step's run is
 * settling), not while a chain is merely active (fill-first wait, between
 * steps) — an in-flight auto-run's summary still posts in that window.
 */
export function planAgentEnd(state: DoAlwaysState, event: AgentEndEvent, isChainWaiter: () => boolean): void {
	// Remember the last completed reply for /do-always testplan last.
	const lastAssistantForTest = lastAssistantMessage(event.messages);
	if (lastAssistantForTest) {
		state.lastAssistantText = assistantText(lastAssistantForTest.content);
	}
	// Single auto-run task summary (no chainWaiter: pi.sendUserMessage is
	// fire-and-forget, so no armWaiter is called).
	if (!isChainWaiter() && state.pendingSummaryTask) {
		// The run really finished — cancel the failed-to-start grace timer.
		if (state.pendingSummaryTimer) {
			clearTimeout(state.pendingSummaryTimer);
			state.pendingSummaryTimer = null;
		}
		const lastAssistant = lastAssistantMessage(event.messages);
		if (lastAssistant) {
			const outcome = outcomeFromStopReason(lastAssistant.stopReason);
			if (outcome === "completed") {
				// Completed: offer the plan questionnaire (or a plain
				// summary) from the captured reply.
				state.pendingProposal = {
					taskName: state.pendingSummaryTask,
					text: state.pendingPlanRaw ?? assistantText(lastAssistant.content),
				};
				state.planFollowUpTask = null;
			} else {
				// Aborted/errored: the reply is not a finished result. If a
				// plan block was captured anyway, offer it (the work may be
				// done enough to act on); otherwise post the plain summary
				// so the user knows the run ended. The follow-up flag stays
				// armed: the user's next "continue" turn normally finishes
				// the same work, and its reply is then captured and offered
				// like the auto-run's own.
				if (state.pendingPlanRaw) {
					state.pendingProposal = { taskName: state.pendingSummaryTask, text: state.pendingPlanRaw };
					state.planFollowUpTask = null;
				} else {
					const summary = stepSummary(outcome, state.pendingSummaryTask, 0, 0);
					state.lastCtx?.ui.notify(`do-always: ${summary}`, "info");
				}
			}
		}
		state.pendingSummaryTask = null;
		state.pendingPlanRaw = null;
		return;
	}
	// Plan follow-up: a Plan auto-run whose plan block has not landed yet
	// (aborted/errored run, or a "continue" turn that finished the work).
	// If this turn's reply carries the block, offer it exactly like the
	// auto-run's own; a completed turn without one means the user moved on.
	if (!isChainWaiter() && state.planFollowUpTask) {
		const lastAssistant = lastAssistantMessage(event.messages);
		const outcome = lastAssistant ? outcomeFromStopReason(lastAssistant.stopReason) : null;
		if (state.pendingPlanRaw) {
			state.pendingProposal = { taskName: state.planFollowUpTask, text: state.pendingPlanRaw };
			state.planFollowUpTask = null;
		} else if (outcome === "completed") {
			state.planFollowUpTask = null;
		}
		state.pendingPlanRaw = null;
		return;
	}
	// An ordinary turn (no auto-run armed) that ENDS with a parseable plan
	// block: offer it too (config `anyPlan`).
	if (!isChainWaiter() && state.adhocPlanRaw) {
		state.pendingProposal = { taskName: AD_HOC_PLAN_LABEL, text: state.adhocPlanRaw };
		state.adhocPlanRaw = null;
		return;
	}
}

/**
 * The session is fully idle: offer the captured plan proposal — the session
 * is idle, so the confirm follow-up cannot race queued continuations.
 * (The strip-only flag is settled by the caller, which clears it before
 * settling a pending chain waiter.)
 */
export function planAgentSettled(state: DoAlwaysState, pi: ExtensionAPI, isChainActive: () => boolean): void {
	// A completed auto-run task may have a captured reply to offer (the
	// plan questionnaire in TUI, the summary elsewhere). Skip when a chain
	// is active — the questionnaire is only for single auto-runs.
	if (state.pendingProposal && !isChainActive()) {
		const captured = state.pendingProposal;
		state.pendingProposal = null;
		void offerPlanProposal(state, pi, captured, state.lastCtx);
	}
}

/**
 * Offer the plan proposal: parse it, then (TUI) show the plan questionnaire
 * or (other modes) a numbered list. The confirm follow-up is sent via
 * pi.sendUserMessage and marked strip-only (its reply may imitate the plan
 * block; message_end strips it).
 */
export async function offerPlanProposal(
	state: DoAlwaysState,
	pi: ExtensionAPI,
	captured: PlanCapture,
	ctx: ExtensionContext | null,
	opts: { dryRun?: boolean } = {},
): Promise<void> {
	const proposal = parsePlanProposal(captured.text);
	if (!ctx) return;
	const task = state.tasks.find((t) => t.name === captured.taskName);
	// The questionnaire belongs to `plan` mode; an unknown task name (the ad-hoc
	// capture, the testplan dry-run samples) falls back to the global setting.
	const enabled = task !== undefined ? runModeFor(state, task) === "plan" : state.questionnaireEnabled;
	// The prompt asked for a plan block only in `plan` mode (taskPromptParts'
	// gate) — only then is a missing or invalid block a contract violation worth
	// explaining; for any other run its absence is the expected outcome.
	const blockExpected = task !== undefined && enabled;
	if (!proposal || !enabled) {
		const base = `do-always: ${stepSummary("completed", captured.taskName, 0, 0)}`;
		if (!blockExpected) {
			// Questionnaire disabled, or a task not in plan mode: the prompt never
			// asked for a plan block, so its absence is not a contract violation —
			// plain summary.
			ctx.ui.notify(base, "info");
			return;
		}
		const diag = planBlockDiagnostics(captured.text);
		const canNudge =
			state.planNudgeEnabled &&
			!state.planNudgeSent &&
			!opts.dryRun &&
			(ctx.mode === "tui" || ctx.mode === "rpc") &&
			(diag.kind === "none" || diag.kind === "malformed");
		if (canNudge) {
			// Keep the summary armed so the nudge's reply is captured and
			// offered exactly like the original run's.
			armPendingSummary(state, captured.taskName);
			state.planNudgeSent = true;
			ctx.ui.notify(
				`do-always: ${captured.taskName} — reply had no usable plan block; asking the agent to emit it`,
				"info",
			);
			pi.sendUserMessage(PLAN_NUDGE_PROMPT, { deliverAs: "followUp" });
			return;
		}
		if (diag.kind === "none") {
			ctx.ui.notify(`${base} — reply had no plan block, so no questionnaire was offered`, "warning");
		} else if (diag.kind === "malformed") {
			ctx.ui.notify(`${base} — plan block was not valid JSON (${diag.detail}); no questionnaire offered`, "warning");
		} else {
			ctx.ui.notify(`${base} — no action items proposed`, "info");
		}
		return;
	}
	if (!opts.dryRun) state.lastProposal = captured;
	if (ctx.mode !== "tui") {
		const all = planSelectedItems(proposal, planSelectAll(proposal, planSelectionClear()));
		const list = all.map(({ tier, item }, i) => `  ${i + 1}. [${tier.id}] ${item.title}`).join("\n");
		ctx.ui.notify(
			`do-always: "${captured.taskName}" proposed ${all.length} action item(s):\n${list}\nReply with the item numbers to execute (or do nothing to withdraw).`,
			"info",
		);
		return;
	}
	const result = await showPlanQuestionnaire(ctx, proposal, captured.taskName, state.markers);
	if (result.kind === "confirm") {
		if (!opts.dryRun) state.lastProposal = null;
		const prompt = formatPlanExecutionPrompt(result.items, captured.taskName);
		if (opts.dryRun) {
			ctx.ui.notify(
				`do-always: test mode — confirm dry-run, execution prompt NOT sent:\n${prompt}`,
				"info",
			);
		} else {
			// The execution follow-up's reply is a summary, not a new
			// proposal — but the model may still imitate the plan block
			// (the instruction is in the conversation context), so strip
			// any trailing fence from the transcript.
			if (task?.hidePlan ?? state.hidePlanEnabled) armStripOnly(state);
			pi.sendUserMessage(prompt, { deliverAs: "followUp" });
			ctx.ui.notify(
				`do-always: executing ${result.items.length} selected item(s) from the "${captured.taskName}" plan`,
				"info",
			);
		}
	} else {
		ctx.ui.notify(`do-always: plan withdrawn — no action taken (re-open with /do-always replan)`, "info");
	}
}

/**
 * The last assistant message of a run (agent_end carries the run's
 * messages), or null when the run produced none.
 */
export function lastAssistantMessage(messages: AgentEndEvent["messages"]) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m && m.role === "assistant") return m;
	}
	return null;
}

/**
 * Map an assistant message's stopReason to a chain step outcome: an abort is
 * a user stop, an error is a provider/agent failure, and everything else
 * (end_turn, stop, …) is a clean completion.
 */
export function outcomeFromStopReason(stopReason: string | undefined): "completed" | "aborted" | "error" {
	if (stopReason === "aborted") return "aborted";
	if (stopReason === "error") return "error";
	return "completed";
}

/**
 * message_end: capture/strip the plan block of an auto-run's (or
 * follow-up's) reply, or capture an ordinary turn's trailing proposal.
 * Returns the (stripped) replacement message when the transcript changes.
 */
export function planMessageEnd(
	state: DoAlwaysState,
	message: MessageEndEvent["message"],
	isChainBusy: () => boolean,
): { message: MessageEndEvent["message"] } | undefined {
	if (message.role !== "assistant") return undefined;
	const task = planCaptureTask(state);
	if (!task) {
		// Nothing owes a plan block: this is either the execution follow-up
		// sent after a questionnaire confirm (strip any imitated fence so no
		// raw JSON lingers — arming already honored `hidePlan`) or an
		// unrelated turn (leave it untouched, unless it ENDS with a real
		// proposal — see captureAdhocPlan).
		if (state.stripOnlyRun) return stripPlanForTranscript(state, message, true);
		return captureAdhocPlan(state, message, isChainBusy);
	}
	const text = assistantText(message.content);
	// Capture the raw (unstripped) text for the questionnaire — after the
	// strip below the message text no longer carries the block. If an
	// earlier message began the block, append this turn's text so split
	// fences / trailing tags are included in the capture.
	if (/(?:```+|~~~+)[^\S\n]*plan\b/i.test(text) || state.pendingPlanRaw) {
		state.pendingPlanRaw = state.pendingPlanRaw ? state.pendingPlanRaw + "\n" + text : text;
	} else {
		return undefined;
	}
	return stripPlanForTranscript(state, message, task.hidePlan ?? state.hidePlanEnabled);
}

/**
 * The task whose reply is expected to end with a plan block: the pending
 * auto-run task or the follow-up task (see planFollowUpTask).
 */
function planCaptureTask(state: DoAlwaysState): DoAlwaysTask | null {
	return planTaskFor(state, state.pendingSummaryTask ?? state.planFollowUpTask);
}

/**
 * Strip the trailing plan block from a transcript message (TUI only,
 * honoring `hidePlan`), returning the replacement when it changes.
 */
function stripPlanForTranscript(
	state: DoAlwaysState,
	message: MessageEndEvent["message"],
	hide: boolean,
): { message: MessageEndEvent["message"] } | undefined {
	if (!hide || state.lastCtx?.mode !== "tui") return undefined;
	const stripped = stripPlanFromMessage(message);
	return stripped ? { message: stripped } : undefined;
}

/**
 * The message with every fenced plan block removed from its text parts,
 * or null when nothing changed. Strips per part: a fence spanning two
 * parts is left in place (the questionnaire parser works on the joined
 * text, so its behavior is unaffected by that edge case).
 */
function stripPlanFromMessage(message: MessageEndEvent["message"]): MessageEndEvent["message"] | null {
	if (message.role !== "assistant") return null;
	// Assistant content is a parts array (text / thinking / toolCall);
	// only text parts can carry the plan fence.
	const content = message.content;
	if (!Array.isArray(content)) return null;
	let removed = false;
	const parts = content.map((part) => {
		if (part.type === "text" && typeof part.text === "string") {
			const { text, removed: partRemoved } = stripPlanBlocks(part.text);
			if (partRemoved) {
				removed = true;
				return { ...part, text };
			}
		}
		return part;
	});
	return removed ? { ...message, content: parts } : null;
}

/**
 * An ordinary turn (no auto-run armed) whose reply ENDS with a parseable
 * plan block: capture it for the agent_end offer (config `anyPlan`) and
 * strip the block from the transcript. The capture is never dropped once
 * its fence has been stripped, or the proposal would vanish from the
 * transcript without ever being offered.
 */
function captureAdhocPlan(
	state: DoAlwaysState,
	message: MessageEndEvent["message"],
	isChainBusy: () => boolean,
): { message: MessageEndEvent["message"] } | undefined {
	if (message.role !== "assistant") return undefined;
	if (!state.anyPlanEnabled || !state.questionnaireEnabled) return undefined;
	// Chain steps never get the questionnaire (see runChainSteps).
	if (isChainBusy()) return undefined;
	// Neither does a reply that belongs to a tracked auto-run: that run is
	// served by its own summary at agent_end (and, in plan mode, by its own
	// questionnaire), and the summary branch returns before the ad-hoc one —
	// so capturing here would strip a block that is then dropped, losing the
	// proposal from the transcript without ever offering it. It also honors a
	// task the user switched out of plan mode (ctrl+p → run): no questionnaire.
	if (state.pendingSummaryTask || state.planFollowUpTask) return undefined;
	const text = assistantText(message.content);
	if (text.trim() === "") return undefined;
	if (!endsWithPlanBlock(text) || planBlockDiagnostics(text).kind !== "ok") return undefined;
	// A run can finalize several assistant messages; the last one that ends
	// with a proposal wins.
	state.adhocPlanRaw = text;
	return stripPlanForTranscript(state, message, state.hidePlanEnabled);
}
