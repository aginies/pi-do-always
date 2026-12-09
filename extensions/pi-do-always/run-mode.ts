/**
 * The run mode of a task: how its prompt reaches the agent, and whether the
 * reply is expected to carry a plan block.
 *
 *   plan  — prompt sent with the plan-block instruction; the reply opens a
 *           questionnaire. The default for a Plan task.
 *   run   — prompt sent as-is; the reply only gets a summary notification.
 *   fill  — prompt put in the editor for review. The default for anything that
 *           does not auto-run.
 *
 * The pure rules live in tasks.ts (`defaultRunMode`, `resolveRunMode`); this
 * module is the one place that binds them to session state, so every call site
 * asks the same question — "what mode is THIS task in, right now?" — instead of
 * re-deriving it.
 *
 * Precedence: a session override (ctrl+p, `/do-always mode <task>`) → the
 * task's config `mode` field → the derivation from `autoRun`/`questionnaire`.
 * With neither an override nor a `mode` field, the result is exactly what the
 * pre-run-mode code did, so an untouched config behaves identically.
 */
import type { DoAlwaysState } from "./state.js";
import {
	defaultRunMode,
	isRunMode,
	nextRunMode,
	resolveRunMode,
	type DoAlwaysTask,
	type RunMode,
	type RunModeSource,
} from "./tasks.js";

/** A task's effective run mode right now. */
export function runModeFor(state: DoAlwaysState, task: DoAlwaysTask): RunMode {
	return resolveRunMode(task, state.runModeOverrides, state.questionnaireEnabled);
}

/**
 * Where that mode came from, for the diagnostics that have to explain a mode
 * the user never asked about (`/do-always mode`).
 */
export function runModeSourceFor(state: DoAlwaysState, task: DoAlwaysTask): RunModeSource {
	if (state.runModeOverrides.has(task.name)) return "session";
	if (isRunMode(task.mode)) return "config";
	return "default";
}

/**
 * Apply a session override; `null` drops it, restoring the config/derived mode.
 * Setting the mode a task already defaults to also drops the override, so the
 * task follows its config again (a later `questionnaire` toggle, a reloaded
 * file) instead of pinning what is already in effect.
 */
export function setRunMode(state: DoAlwaysState, name: string, mode: RunMode | null): RunMode | null {
	const task = state.tasks.find((t) => t.name === name);
	if (mode === null || (task && defaultRunMode(task, state.questionnaireEnabled) === mode)) {
		state.runModeOverrides.delete(name);
		return null;
	}
	state.runModeOverrides.set(name, mode);
	return mode;
}

/** Cycle a task's override (fill → run → plan → fill). Returns the new mode. */
export function cycleRunMode(state: DoAlwaysState, task: DoAlwaysTask): RunMode {
	const next = nextRunMode(runModeFor(state, task));
	setRunMode(state, task.name, next);
	return next;
}