/**
 * Shared mutable state for the do-always extension: the loaded config, the
 * in-flight chain, and the plan-capture bookkeeping. index.ts owns the
 * instance; the plan.ts and chain.ts factories close over it, so the event
 * handlers can be split across modules without a message-passing layer.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { UNICODE_MARKERS, type ChainStepOutcome, type DoAlwaysTask, type Markers, type RunMode } from "./tasks";

/**
 * Status of one chain step for the below-prompt status widget: pending
 * (not reached yet), running (its turn is in flight), waiting (fill-first:
 * step 1 is in the editor, waiting for the user's Enter), completed, or one
 * of the stop outcomes (failed-to-start/aborted/error/skipped-by-guards).
 */
export type ChainStepStatus =
	| "pending"
	| "running"
	| "waiting"
	| "completed"
	| "failed-to-start"
	| "aborted"
	| "error"
	| "skipped";

export interface ChainStepView {
	name: string;
	status: ChainStepStatus;
}

/**
 * The waiter for one chain step's run: armed by `armWaiter` (chain.ts),
 * settled at agent_settled (or by the failed-to-start grace timer).
 * `pi.sendUserMessage` is fire-and-forget (returns void), so the chain
 * runner sequences steps on session events:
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
 */
export interface ChainWaiter {
	started: boolean;
	outcome: "completed" | "aborted" | "error" | null;
	timer: NodeJS.Timeout | null;
	resolve: (outcome: ChainStepOutcome) => void;
	/** Which chain step (0-based) this waiter belongs to — for the report. */
	stepIndex: number;
	startTime?: number;
}

/**
 * The in-flight chain's report file: its path (absolute + relative for
 * display), the precomputed header (deferred — written together with the
 * first step section, so a chain that dies before that leaves no
 * header-only file behind), whether the file exists on disk yet, when the
 * current step's run actually started (agent_start; null until then and
 * for failed-to-start steps), whether the footer has been appended, the
 * index of the last step section written (dedupes retried runs), and
 * whether any step section carried result text (the file is worth
 * keeping).
 */
export interface ChainReport {
	path: string;
	/** Path relative to the project root, for display. */
	display: string;
	/** Precomputed header; written together with the first section. */
	header: string;
	/** True once the file exists on disk (header written). */
	written: boolean;
	stepStartedAt: Date | null;
	/** True once the summary (or abandoned) footer has been appended. */
	footerWritten: boolean;
	/** Index of the last step whose section was appended (-1 = none). */
	lastStepSection: number;
	/** True once a step section with result text was appended. */
	hasContent: boolean;
	/**
	 * In-memory section data for inline display (populated in agent_end,
	 * bounded to the last MAX_INLINE_SECTIONS in chain.ts). `index` is the
	 * step's position in the chain (retries share it); `markdown` is the
	 * formatted section.
	 */
	sections: Array<{ index: number; markdown: string }>;
}

/** A captured plan proposal: the task (or ad-hoc label) and the raw reply text. */
export interface PlanCapture {
	taskName: string;
	text: string;
}

/** All the mutable state the extension keeps between events and commands. */
export interface DoAlwaysState {
	// ── Config (refreshed on (re)load — see config.ts) ──────────────────────
	tasks: DoAlwaysTask[];
	/** cwd the cached `tasks` were loaded for. */
	loadedCwd: string;
	/**
	 * The visible (when-filtered) list for the last context we built, so
	 * argument completions number tasks the same way the selector and
	 * `/do-always <n>` do. When stale (or absent), completions fall back to
	 * the full list rather than guessing.
	 */
	visibleCache: { cwd: string; visible: DoAlwaysTask[] } | null;
	/** Whether chain runs write a Markdown report file (config `report`, default true). */
	reportEnabled: boolean;
	/** Whether plan questionnaires are offered (config `questionnaire`, default true). */
	questionnaireEnabled: boolean;
	/** Whether the raw plan block is hidden from the transcript (config `hidePlan`, default true). */
	hidePlanEnabled: boolean;
	/** Whether a missing plan block triggers one nudge follow-up (config `planNudge`, default true). */
	planNudgeEnabled: boolean;
	/** Whether an ordinary turn's trailing plan block is offered too (config `anyPlan`, default true). */
	anyPlanEnabled: boolean;
	/** Config-level alias map: key → task name (config `aliases`). */
	aliases: Record<string, string>;
	/**
	 * Saved chains from the config's `chains` object (name → task names in
	 * execution order), merged across the global and project files. Listed by
	 * `/do-always chain` and run by `/do-always chain <name>`.
	 */
	namedChains: Record<string, string[]>;
	/**
	 * The glyph set every render site draws with (config `markers`, default
	 * unicode): the selector's markers and cursor, the chain widget, the
	 * questionnaire, the commit browser and the footer key hints.
	 */
	markers: Markers;

	// ── Session ─────────────────────────────────────────────────────────────
	/**
	 * The most recent command context, so event handlers (which carry no
	 * context of their own) can still refresh the widget and post summaries.
	 */
	lastCtx: ExtensionContext | null;

	// ── Chain (see chain.ts) ────────────────────────────────────────────────
	chainWaiter: ChainWaiter | null;
	/**
	 * Below-prompt status widget while a chain is running: the chain's tasks
	 * with per-step status and a (n/N) progress marker. Shown in TUI mode
	 * only; cleared when the chain completes, kept (as a trace) when it stops
	 * early, and reset on session start.
	 */
	chainStatus: { steps: ChainStepView[]; note?: string } | null;
	/**
	 * True while a chain's runner is in flight (from start to its final
	 * outcome). A second chain started while one is running would interleave
	 * their event waiters (the old chain's sendAndWait would resolve on the
	 * new chain's step), so starting one is refused until the first ends.
	 */
	chainActive: boolean;
	/**
	 * Per-step durations (ms) for the chain-end summary. Indexed by step
	 * position; 0 means the step was not timed (e.g. blocked before running).
	 */
	chainDurations: number[];
	chainReport: ChainReport | null;

	// ── Plan capture / strip / offer (see plan.ts) ──────────────────────────
	/**
	 * For single auto-run tasks: the task name whose summary we post after
	 * agent_end. Only set when a Plan task (auto-run) is sent via
	 * pi.sendUserMessage (which does NOT arm a chainWaiter). The grace timer
	 * mirrors the chain's failed-to-start handling: a send that fails before
	 * the run starts emits no agent events at all, so without it the stale
	 * flag would post a spurious summary for the next unrelated turn.
	 */
	pendingSummaryTask: string | null;
	pendingSummaryTimer: NodeJS.Timeout | null;
	/**
	 * The completed auto-run task's reply, captured at agent_end and offered
	 * at agent_settled (the session is fully idle then, so the confirm
	 * follow-up cannot race queued continuations). Discarded on agent_start
	 * — a new run started, so the proposal is stale — and on session start.
	 */
	pendingProposal: PlanCapture | null;
	/**
	 * The last offered plan proposal (parseable, questionnaire enabled), kept
	 * so `/do-always replan` can re-open the questionnaire after a
	 * withdrawal. Cleared on confirm (executed) and on session start.
	 */
	lastProposal: PlanCapture | null;
	/**
	 * The raw (unstripped) reply text of the pending auto-run task, captured
	 * at message_end before its plan block is stripped from the transcript
	 * (by the time agent_end fires, the message there is already stripped).
	 * Cleared on agent_start (a new run makes it stale), agent_end (consumed
	 * or discarded), and session start.
	 */
	pendingPlanRaw: string | null;
	/**
	 * The last completed assistant reply's text, remembered at agent_end for
	 * `/do-always testplan last` (dry-run the questionnaire on the real reply
	 * to see why the questionnaire was or wasn't offered). Cleared on
	 * session start.
	 */
	lastAssistantText: string | null;
	/**
	 * Whether the plan-block nudge follow-up has already been sent for the
	 * current auto-run (at most one nudge per run — a second miss falls back
	 * to the plain summary). Reset when a new auto-run is armed and on
	 * session start.
	 */
	planNudgeSent: boolean;
	/**
	 * Strip-only run: an execution follow-up sent after a questionnaire
	 * confirm. Its reply gets no summary and no questionnaire, but the model
	 * may imitate the plan-block instruction still visible in the conversation
	 * context and end the summary with a raw ```plan fence nobody consumes —
	 * message_end strips it from the transcript (TUI only, honoring hidePlan).
	 * Cleared when the run settles (agent_settled), when a new auto-run is
	 * armed, and on session start; the grace timer covers a send that fails
	 * before agent_start, so the flag never lingers into an unrelated turn
	 * (where it could strip a genuine plan fence from the user's content).
	 */
	stripOnlyRun: boolean;
	stripOnlyTimer: NodeJS.Timeout | null;
	/**
	 * The Plan auto-run whose plan block has NOT landed yet. Armed with the
	 * auto-run and, unlike pendingSummaryTask, it SURVIVES an aborted/errored
	 * run: that run emits no block (it died mid-flight), and the same work is
	 * normally finished by the user's next "continue" turn — whose reply is
	 * then captured, stripped and offered exactly like the auto-run's own.
	 * Without it, an interrupted Plan run means no questionnaire at all and a
	 * raw ```plan fence left in the transcript. Cleared when a reply is
	 * captured, when a completed follow-up turn carries no block (the user
	 * moved on), when a non-Plan auto-run is armed, and on session start.
	 */
	planFollowUpTask: string | null;
	/**
	 * The raw (unstripped) text of an ordinary turn whose reply ended with a
	 * parseable plan block. Captured at message_end, turned into the pending
	 * proposal at agent_end, cleared on agent_start (a new run makes it stale)
	 * and on session start.
	 */
	adhocPlanRaw: string | null;
	/**
	 * Per-task run-mode overrides set in this session (ctrl+p in the selector,
	 * `/do-always mode <task> ...`), keyed by task name. They win over the
	 * task's config `mode` field and over the derived default. They live in memory
	 * only — a new session starts with none, because a mode chosen for one
	 * conversation is not a promise about the next one. See run-mode.ts.
	 */
	runModeOverrides: Map<string, RunMode>;
}

/** Fresh state for a new extension instance. */
export function createInitialState(): DoAlwaysState {
	return {
		tasks: [],
		loadedCwd: "",
		visibleCache: null,
		reportEnabled: true,
		questionnaireEnabled: true,
		hidePlanEnabled: true,
		planNudgeEnabled: true,
		anyPlanEnabled: true,
		aliases: {},
		namedChains: {},
		markers: UNICODE_MARKERS,
		lastCtx: null,
		chainWaiter: null,
		chainStatus: null,
		chainActive: false,
		chainDurations: [],
		chainReport: null,
		pendingSummaryTask: null,
		pendingSummaryTimer: null,
		pendingProposal: null,
		lastProposal: null,
		pendingPlanRaw: null,
		lastAssistantText: null,
		planNudgeSent: false,
		stripOnlyRun: false,
		stripOnlyTimer: null,
		planFollowUpTask: null,
		adhocPlanRaw: null,
		runModeOverrides: new Map(),
	};
}
