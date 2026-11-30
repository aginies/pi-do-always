/**
 * Config loading for the do-always extension: read the global and project
 * do-always.json files, parse/merge them, and apply the result to the shared
 * state. Pure apart from the two file reads — the merge/parse logic itself
 * lives in tasks.ts (parseConfig, mergeTasks, orderTasksByCategory,
 * resolveShortcut).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_TASKS,
	isTaskVisible,
	mergeTasks,
	orderTasksByCategory,
	parseConfig,
	resolveShortcut,
	type DoAlwaysTask,
	type TaskContext,
} from "./tasks";
import type { DoAlwaysState } from "./state";

/**
 * Safely read a config file's contents, returning null if missing or unreadable.
 * Read errors are reported through `onError`.
 */
function readConfigFile(filePath: string, onError: (message: string) => void): string | null {
	if (!existsSync(filePath)) return null;
	try {
		return readFileSync(filePath, "utf-8");
	} catch (err) {
		onError(`do-always: could not read ${filePath}: ${err}`);
		return null;
	}
}

/** The resolved config values (see loadConfig). */
export interface DoAlwaysConfigValues {
	tasks: DoAlwaysTask[];
	shortcut: string | null;
	/** Whether chain runs write a Markdown report file (default true). */
	report: boolean;
	/** Whether plan questionnaires are offered (default true). */
	questionnaire: boolean;
	/** Whether the raw plan block is hidden from the transcript (default true). */
	hidePlan: boolean;
	/** Whether a missing plan block triggers one nudge follow-up (default true). */
	planNudge: boolean;
	/** Whether an ordinary turn's trailing plan block is offered too (default true). */
	anyPlan: boolean;
	/** Config-level alias map: key → task name (e.g. {"rc": "Review changes"}). */
	aliases: Record<string, string>;
}

/**
 * Load tasks and the selector shortcut from config files.
 * Project-local tasks override global tasks with the same name (or are
 * appended, per the `merge` field); new ones are appended. Falls back to
 * DEFAULT_TASKS when nothing is defined.
 *
 * Validation problems (malformed JSON, invalid tasks/shortcut/merge/when/
 * guards) are reported through `onError` — callers must wire it up, since
 * the default is a silent no-op.
 */
export function loadConfig(
	cwd: string,
	onError: (message: string) => void = () => {},
): DoAlwaysConfigValues {
	const globalPath = join(getAgentDir(), "do-always.json");
	const projectPath = join(cwd, CONFIG_DIR_NAME, "do-always.json");

	const globalRaw = readConfigFile(globalPath, onError);
	const projectRaw = readConfigFile(projectPath, onError);

	const global = globalRaw !== null
		? parseConfig(globalRaw, globalPath, onError)
		: { tasks: [], shortcut: undefined, merge: undefined, report: undefined, questionnaire: undefined, hidePlan: undefined, planNudge: undefined, anyPlan: undefined, aliases: undefined };
	const project = projectRaw !== null
		? parseConfig(projectRaw, projectPath, onError)
		: { tasks: [], shortcut: undefined, merge: undefined, report: undefined, questionnaire: undefined, hidePlan: undefined, planNudge: undefined, anyPlan: undefined, aliases: undefined };

	// The project file's merge mode wins; otherwise the global value; otherwise
	// override (the historical behavior), so existing configs are unaffected.
	const mode = project.merge ?? global.merge ?? "override";

	// Order the merged list by category so the selector numbers, digit-pick,
	// `/do-always <n>`, and `list` all share one consistent order.
	const merged = orderTasksByCategory(mergeTasks(global.tasks, project.tasks, DEFAULT_TASKS, mode));
	// Deprecation: the commit browser used to also open for any task named
	// "Review commits" (configs predating the `browser` field). The name-based
	// trigger is removed — warn so old configs adopt the explicit field.
	for (const t of merged) {
		if (t.name === "Review commits" && t.browser !== "commits") {
			onError(
				`do-always: task "Review commits" no longer opens the commit browser by name — add "browser": "commits" to it in do-always.json`,
			);
		}
	}

	return {
		tasks: merged,
		shortcut: resolveShortcut(global.shortcut, project.shortcut),
		// The project file's value wins; otherwise the global value; otherwise
		// reports are on.
		report: project.report ?? global.report ?? true,
		// Same precedence: project, then global, then on.
		questionnaire: project.questionnaire ?? global.questionnaire ?? true,
		// Same precedence: project, then global, then on (the block is hidden).
		hidePlan: project.hidePlan ?? global.hidePlan ?? true,
		// Same precedence: project, then global, then on (the nudge is sent).
		planNudge: project.planNudge ?? global.planNudge ?? true,
		// Same precedence: project, then global, then on (a trailing plan block
		// in an ordinary turn is offered as a proposal too).
		anyPlan: project.anyPlan ?? global.anyPlan ?? true,
		// Same precedence: project, then global, then none.
		aliases: project.aliases ?? global.aliases ?? {},
	};
}

/**
 * Apply a freshly loaded config to the shared state. Shared by session_start
 * and the cwd-change reload in runDoAlways, so the two can't drift apart.
 */
export function applyConfig(state: DoAlwaysState, config: DoAlwaysConfigValues): void {
	state.tasks = config.tasks;
	state.reportEnabled = config.report;
	state.questionnaireEnabled = config.questionnaire;
	state.hidePlanEnabled = config.hidePlan;
	state.planNudgeEnabled = config.planNudge;
	state.anyPlanEnabled = config.anyPlan;
	state.aliases = config.aliases;
}

/**
 * Filter tasks by visibility (`hidden` flag + `when` condition) and refresh
 * the completion cache (visibleCache) so argument completions number tasks
 * the same way the selector and `/do-always <n>` do.
 */
export function refreshVisible(state: DoAlwaysState, cwd: string, context: TaskContext): DoAlwaysTask[] {
	const visible = state.tasks.filter((t) => isTaskVisible(t, context));
	state.visibleCache = { cwd, visible };
	return visible;
}
