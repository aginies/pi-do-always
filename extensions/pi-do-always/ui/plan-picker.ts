/**
 * The plan-task picker: a TUI that lists the Plan tasks (those whose
 * category is "plan" and whose guards pass) for a set of selected commits,
 * so the user can pick which task to run them through.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { UNICODE_MARKERS, shouldAutoRun, type DoAlwaysTask, type Markers } from "../tasks";
import {
	createFinisher,
	isPrintable,
	matchesBackspace,
	matchesCancel,
	matchesConfirm,
} from "./common";

/**
 * Pick which Plan task to run for the selected commits.
 * Returns the chosen task, or null if the user cancelled.
 *
 * `markerOf` renders the row's run-mode marker cell (⚡ plan / ▶ run / empty
 * fill — see `runModeMarker`); it defaults to the derived auto-run marker so a
 * caller with no session state still gets a sensible row.
 *
 * Navigation:
 *  - up/down: move cursor (wraps around)
 *  - enter: run the selected task
 *  - esc: cancel
 *  - printable chars: filter by task name or description (case-insensitive)
 *  - backspace: remove last filter character
 */
export function pickPlanTaskForCommits(
	ctx: ExtensionContext,
	candidates: DoAlwaysTask[],
	commitCount: number,
	m: Markers = UNICODE_MARKERS,
	markerOf: (task: DoAlwaysTask) => string = (t) => (shouldAutoRun(t) ? UNICODE_MARKERS.plan + " " : ""),
): Promise<DoAlwaysTask | null> {
	return new Promise<DoAlwaysTask | null>((resolve) => {
		ctx.ui.custom<DoAlwaysTask | null>((tui, theme, _kb, done) => {
			const kb = getKeybindings();
			const finisher = createFinisher<DoAlwaysTask | null>(done, resolve);
			const finish = (task: DoAlwaysTask | null): void => finisher.finish(task);
			let filter = "";
			let cursor = 0;

			const visible = (): DoAlwaysTask[] => {
				if (!filter) return candidates;
				const f = filter.toLowerCase();
				return candidates.filter(
					(t) =>
						t.name.toLowerCase().includes(f) ||
						(t.description ?? "").toLowerCase().includes(f),
				);
			};

			function render(width: number): string[] {
				const items = visible();
				if (items.length === 0) cursor = 0;
				else if (cursor >= items.length) cursor = items.length - 1;
				const lines: string[] = [];
				lines.push(
					theme.fg(
						"accent",
						theme.bold(
							truncateToWidth(
								`  do-always — run on ${commitCount} selected commit${commitCount !== 1 ? "s" : ""}`,
								width - 2,
								"",
							),
						),
					),
				);
				lines.push(theme.fg("muted", "   #  TASK"));
				if (items.length === 0) {
					lines.push(theme.fg("warning", `  No Plan tasks matching "${filter}"`));
				} else {
					for (let i = 0; i < items.length; i++) {
						const t = items[i];
						// The marker cell is 3 columns wide (⚡ 2 columns + padding) so
						// marked rows stay aligned with the unmarked ones.
						const marker = markerOf(t);
						const name = truncateToWidth(t.name, Math.max(10, width - 8 - (marker ? 3 : 0)), "…", true);
						const rowText = `  ${String(i + 1).padStart(2)}  ${marker}${name}`;
						lines.push(i === cursor ? theme.bg("selectedBg", theme.bold(rowText)) : rowText);
					}
				}
				lines.push(
					theme.fg(
						"dim",
						truncateToWidth(
							`  ${m.keyUpDown}/move  ${m.bullet}  ${m.keyEnter} run  ${m.bullet}  esc${filter ? `  ${m.bullet}  filter: "${filter}"` : ""}`,
							width - 2,
							"",
						),
					),
				);
				return lines;
			}

			function handleInput(data: string) {
				if (finisher.isSettled()) return;
				const items = visible();
				if (matchesCancel(kb, data)) {
					finish(null);
					return;
				}
				if (matchesConfirm(kb, data)) {
					finish(items[cursor] ?? null);
					return;
				}
				if (kb.matches(data, "tui.select.up") || matchesKey(data, "up")) {
					if (items.length > 0) cursor = cursor === 0 ? items.length - 1 : cursor - 1;
					tui.requestRender();
					return;
				}
				if (kb.matches(data, "tui.select.down") || matchesKey(data, "down")) {
					if (items.length > 0) cursor = cursor === items.length - 1 ? 0 : cursor + 1;
					tui.requestRender();
					return;
				}
				if (matchesBackspace(kb, data)) {
					filter = filter.slice(0, -1);
					cursor = 0;
					tui.requestRender();
					return;
				}
				if (isPrintable(data)) {
					filter += data;
					cursor = 0;
					tui.requestRender();
				}
			}

			return { render, handleInput, invalidate: () => {} };
		});
	});
}
