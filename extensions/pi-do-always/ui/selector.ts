/**
 * The task selector: a full-screen TUI showing the visible tasks as a table
 * with an ORDER column (the chain) and a pinned Run row:
 *
 *   #  TASK                  DESCRIPTION              ORDER
 *   1  ⚡ Review changes      Review the current       ►[1]
 *   2  Build                 Build the project          ·
 *   ─────────────────────────────────────────────────────
 *   Run the chain (1)
 *
 * The TASK column is primary: Enter runs just the task under the cursor
 * (the classic pick). The ORDER column is the optional chain: Enter
 * toggles the task's membership, and the pinned Run row runs the whole
 * chain. ←/→ switch columns, 1-9 still runs a task immediately (closing
 * the selector, discarding the chain). The context is built once per command
 * run (never inside the render loop — no process spawning per frame) and
 * shared with `fillPrompt`.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	CHAIN_MAX,
	buildTableRows,
	chainAdd,
	chainClear,
	chainRemove,
	chainRunLabel,
	chainUndo,
	formatChainSequence,
	groupTasksByCategory,
	isTaskVisible,
	runModeGlyph,
	runModeMarker,
	runModeShort,
	toPromptContext,
	type DoAlwaysTask,
	type TaskContext,
	type TableRow,
} from "../tasks";
import type { DoAlwaysState } from "../state";
import type { SnapshotCache } from "../context";
import { taskPromptParts } from "../plan";
import { cycleRunMode, runModeFor } from "../run-mode";
import { isPrintable, LIST_MAX_VISIBLE, matchesBackspace, matchesCancel, scrollWindow, separator } from "./common";

/** What the selector resolved to: a single task (the classic pick), a chain to run, or a cancel. */
type SelectorResult =
	| { kind: "single"; task: DoAlwaysTask }
	| { kind: "chain"; names: string[] }
	| { kind: "cancel" };

/** Selector cursor: a cell in the task table (TASK or ORDER column) or the pinned Run row. */
type Cursor = { kind: "cell"; row: number; col: "task" | "order" } | { kind: "run" };

/** Delay before the selector reveals the selected task's prompt preview. */
const PREVIEW_DELAY_MS = 2000;
/** Max lines of the prompt shown in the selector preview. */
const PREVIEW_MAX_LINES = 3;

export async function showSelector(
	state: DoAlwaysState,
	ctx: ExtensionContext,
	context: TaskContext,
	cache: SnapshotCache,
	deps: {
		fillPrompt: (task: DoAlwaysTask, ctx: ExtensionContext, context: TaskContext) => Promise<void>;
		runChain: (names: string[], ctx: ExtensionContext, cache: SnapshotCache) => Promise<void>;
	},
): Promise<void> {
	// Filter by the `hidden` flag and the `when` condition once per session,
	// so hidden tasks never appear, are never numbered, and can't be picked
	// (same predicate as refreshVisible, which numbers `/do-always <n>`).
	const visibleTasks = state.tasks.filter((t) => isTaskVisible(t, context));
	// String view for prompt rendering (derived once, used by the preview).
	const strings = toPromptContext(context);
	const result = await ctx.ui.custom<SelectorResult>((tui, theme, _kb, done) => {
		let settled = false;
		let previewVisible = false;
		let previewTimer: ReturnType<typeof setTimeout> | null = null;

		function clearPreviewTimer() {
			if (previewTimer) {
				clearTimeout(previewTimer);
				previewTimer = null;
			}
		}

		// Finish the selector with a result. Reference-based (task object /
		// chain names), so it stays correct while a text filter is active
		// (itemRows is then a subset of visibleTasks and positional indices
		// would point at the wrong task).
		function finishSingle(task: DoAlwaysTask) {
			if (settled) return;
			settled = true;
			clearPreviewTimer();
			done({ kind: "single", task });
		}
		function finishChain(names: string[]) {
			if (settled) return;
			settled = true;
			clearPreviewTimer();
			done({ kind: "chain", names });
		}
		function finishCancel() {
			if (settled) return;
			settled = true;
			clearPreviewTimer();
			done({ kind: "cancel" });
		}

		// The prompt preview appears only after the selection has been stable
		// for PREVIEW_DELAY_MS; any change hides it and restarts the delay.
		function resetPreview() {
			previewVisible = false;
			clearPreviewTimer();
			previewTimer = setTimeout(() => {
				previewTimer = null;
				if (!settled) {
					previewVisible = true;
					tui.requestRender();
				}
			}, PREVIEW_DELAY_MS);
		}

		// Group tasks under category headers, in a stable order.
		const groups = groupTasksByCategory(visibleTasks);

		const kb = getKeybindings();
		let filter = "";
		let chain = chainClear();
		let cursor: Cursor = { kind: "cell", row: 0, col: "task" };
		let lastCellRow = 0;
		let mousePressedIndex: number | null = null;

		// Arm the preview timer for the initial selection.
		resetPreview();

		const matchesFilter = (t: DoAlwaysTask) => {
			if (!filter) return true;
			const f = filter.toLowerCase();
			return (
				t.name.toLowerCase().includes(f) ||
				(t.description ?? "").toLowerCase().includes(f) ||
				(t.category ?? "").toLowerCase().includes(f)
			);
		};

		// Recompute the visible (filtered) table rows on every render so
		// filter typing and chain edits update the table live.
		function getVisible() {
			const filteredGroups = groups.map((g) => ({ name: g.name, items: g.items.filter(matchesFilter) }));
			const tableRows = buildTableRows(filteredGroups, chain);
			const bodyRows: TableRow[] = [];
			const itemRows: { task: DoAlwaysTask; globalIndex: number; order?: number }[] = [];
			// O(n) index map so indexOf → O(1) lookup.
			const taskToGlobalIndex = new Map(visibleTasks.map((t, i) => [t, i]));
			for (const r of tableRows) {
				if (r.kind === "run") continue; // pinned row, rendered separately
				bodyRows.push(r);
				if (r.kind === "task" && r.task) {
					itemRows.push({ task: r.task, globalIndex: taskToGlobalIndex.get(r.task) ?? -1, order: r.order });
				}
			}
			// Scroll window over the filtered items.
			const anchor = cursor.kind === "cell" ? cursor.row : lastCellRow;
			const { start: winStart } = scrollWindow(itemRows.length, LIST_MAX_VISIBLE, anchor);
			// Headers whose group has at least one item in the window.
			const inWindow = new Set(itemRows.slice(winStart, winStart + LIST_MAX_VISIBLE).map((r) => r.task));
			const visibleHeaderNames = new Set(
				filteredGroups.filter((g) => g.items.some((t) => inWindow.has(t))).map((g) => g.name),
			);
			return { bodyRows, itemRows, winStart, visibleHeaderNames };
		}
		// One pass's visible state, computed once per input event / render
		// and shared by clampCursor, buildTable, and the navigation logic.
		type Visible = ReturnType<typeof getVisible>;

		// Keep the cursor valid after the rows or the chain change. (The
		// ORDER cell of a non-chained row is a valid cursor position: it is
		// the "add" state.)
		function clampCursor(visible: Visible) {
			const { itemRows } = visible;
			if (itemRows.length === 0) {
				cursor = { kind: "cell", row: 0, col: "task" };
				return;
			}
			if (cursor.kind === "cell" && cursor.row >= itemRows.length) {
				cursor = { kind: "cell", row: itemRows.length - 1, col: "task" };
			}
		}

		// --- Table geometry ---------------------------------------------------
		// Three tiers by width:
		//   >= 76:   # TASK DESCRIPTION ORDER
		//   58-75:   # TASK ORDER
		//   < 58:    # TASK   (chain shown on its own line below the list)
		const ORDER_COL_W = 5;
		const TASK_COL_W = 24;
		type Tier = "full" | "compact" | "narrow";
		function tierFor(width: number): Tier {
			if (width >= 76) return "full";
			if (width >= 58) return "compact";
			return "narrow";
		}
		// Column geometry: [2] # [3]  [taskCol]  [descCol]  [ORDER_COL_W] [1]
		function tableGeometry(width: number) {
			const tier = tierFor(width);
			const taskCol = tier === "full" ? TASK_COL_W : Math.max(10, width - 2 - 3 - 2 - 2 - ORDER_COL_W - 1);
			const descCol = tier === "full" ? Math.max(8, width - 2 - 3 - 2 - TASK_COL_W - 2 - 2 - ORDER_COL_W - 1) : 0;
			// The ORDER cell is the last ORDER_COL_W characters of the line
			// (the line is width-2 chars wide), so it starts at width-2-W.
			const orderColX = tier === "narrow" ? null : width - 2 - ORDER_COL_W;
			return { tier, taskCol, descCol, orderColX };
		}

		// Cached last buildTable result (avoids double-work on mouse hit-test).
		// The table depends on cursor and preview state, so render() must
		// rebuild it on every pass; handleMouse only reuses the last render's
		// table (or builds one if no render has happened yet, e.g. the very
		// first mouse event).
		type Table = { lines: string[]; itemLine: Map<number, DoAlwaysTask>; runLine: number; orderColX: number | null };
		let lastTable: Table | null = null;

		// Build the full selector output for a width, plus the line map for
		// mouse handling (itemLine: line -> task, runLine: the Run row,
		// orderColX: where the ORDER cell starts, or null in the narrow tier).
		function buildTable(width: number, visible: Visible = getVisible()): Table {
			const { bodyRows, itemRows, winStart, visibleHeaderNames } = visible;
			const { tier, taskCol, descCol, orderColX } = tableGeometry(width);
			const lines: string[] = [];
			const itemLine = new Map<number, DoAlwaysTask>();
			let runLine = -1;
			// Cursor marker: a large triangle in the accent color. The row
			// background alone can be invisible (some themes map selectedBg
			// to the terminal's default background), so the marker carries
			// the cursor.
			const cursorMark = theme.fg("accent", state.markers.cursor);
			// Chain-preview marker: the task's run-mode glyph (⚡/▶/—), so the
			// footer sequence matches the rows after a ctrl+p toggle.
			const chainMarker = (t: DoAlwaysTask) => runModeGlyph(runModeFor(state, t), state.markers);

			// Header.
			lines.push(
				theme.fg(
					"muted",
					truncateToWidth(
						// The 6-char prefix ("   #  ") lines the header up with
						// the body rows (2-digit number + 2 spaces).
						tier === "full"
							? `   #  ${"TASK".padEnd(taskCol)}  ${"DESCRIPTION".padEnd(descCol)}  ${"ORDER".padEnd(ORDER_COL_W)}`
							: tier === "compact"
								? `   #  ${"TASK".padEnd(taskCol)}  ${"ORDER".padEnd(ORDER_COL_W)}`
								: "   #  TASK",
						width - 2,
						"",
					),
				),
			);

			if (itemRows.length === 0) {
				lines.push(theme.fg("warning", "  No matching tasks"));
			} else {
				let itemShown = 0;
				// O(n) index map so findIndex → O(1) lookup.
				const idxMap = new Map(itemRows.map((x, i) => [x.task, i]));
				for (const row of bodyRows) {
					if (row.kind === "header") {
						if (!visibleHeaderNames.has(row.name ?? "")) continue;
						if (itemShown >= LIST_MAX_VISIBLE) break;
						lines.push(
							theme.fg("accent", theme.bold(truncateToWidth(`  ${(row.name ?? "").toUpperCase()}`, width - 2, ""))),
						);
						continue;
					}
					if (!row.task) continue;
					const idx = idxMap.get(row.task);
					if (idx === undefined || idx < winStart || idx >= winStart + LIST_MAX_VISIBLE) continue;
					itemShown++;
					const task = row.task;
					// Run mode (session override → config → derived default) drives
					// the row marker: ⚡ plan, ▶ run, no marker for fill.
					const marker = runModeMarker(runModeFor(state, task), state.markers);
					const focused = cursor.kind === "cell" && cursor.row === idx;
					// Cursor markers: ► in the left gutter = TASK column, ► in the
					// ORDER cell = ORDER column. The row background is applied too,
					// but some themes map selectedBg to a color that is nearly
					// indistinguishable from the terminal background, so the
					// character marker is the reliable indicator.
					const inTaskCol =
						cursor.kind === "cell" && cursor.row === idx && cursor.col === "task";
					const inOrderCol =
						cursor.kind === "cell" && cursor.row === idx && cursor.col === "order";
					const num = inTaskCol
						? `${cursorMark} ${String(itemRows[idx].globalIndex + 1).padStart(2)}`
						: inOrderCol && tier === "narrow"
							? `${theme.fg("warning", state.markers.cursor)} ${String(itemRows[idx].globalIndex + 1).padStart(2)}`
							: `  ${String(itemRows[idx].globalIndex + 1).padStart(2)}`;
					// The marker cell is exactly 3 columns wide (⚡ is 2 columns, ▶ 1,
					// padded) so marked rows align with the others (the ORDER cell is
					// hit-tested at a fixed x).
					const name = truncateToWidth(task.name, taskCol - (marker ? 3 : 0), "…", true);
					const taskCell = marker + name;
					// Every ORDER cell is exactly ORDER_COL_W wide so the column
					// stays aligned (and mouse hit-testing stays exact).
					const orderCell =
						row.order !== undefined
							? inOrderCol
								? truncateToWidth(`${cursorMark}[${row.order}]`, ORDER_COL_W, "", true)
								: ` [${row.order}] `
							: inOrderCol
								? `${cursorMark}  ${state.markers.orderEmpty} `
								: `  ${state.markers.orderEmpty}  `;
					let line: string;
					if (tier === "full") {
						const desc = truncateToWidth(task.description ?? "", descCol, "…", true);
						line = `${num}  ${taskCell}  ${desc}  ${orderCell}`;
					} else if (tier === "compact") {
						line = `${num}  ${taskCell}  ${orderCell}`;
					} else {
						line = truncateToWidth(`${num}  ${taskCell}`, width - 2, "…");
					}
					// Full-row background + bold where the theme makes it visible;
					// the ► gutter/cell marker carries the cursor either way.
					if (focused) line = theme.bg("selectedBg", theme.bold(line));
					lines.push(line);
					itemLine.set(lines.length - 1, task);
				}
				if (itemRows.length > LIST_MAX_VISIBLE) {
					const anchor = cursor.kind === "cell" ? cursor.row : lastCellRow;
					lines.push(theme.fg("dim", truncateToWidth(`  (${anchor + 1}/${itemRows.length})`, width - 2, "")));
				}
				// Narrow tier: the chain gets its own line instead of a column.
				if (tier === "narrow" && chain.items.length > 0) {
					lines.push(
						theme.fg("dim", truncateToWidth(`  chain: ${formatChainSequence(visibleTasks, chain, chainMarker)}`, width - 2, "…")),
					);
				}
			}

			// Prompt preview: revealed after the cursor has been stable on a
			// task row for PREVIEW_DELAY_MS. Shows the task's own prompt; when
			// the plan block instruction is part of the injected prompt it is
			// named in one dim line instead of rendered in full (its ten lines
			// would crowd the prompt out of the PREVIEW_MAX_LINES window).
			if (previewVisible && cursor.kind === "cell" && cursor.col === "task") {
				const sel = itemRows[cursor.row];
				if (sel) {
					const wrapWidth = Math.max(10, width - 4);
					const { base, plan } = taskPromptParts(state, sel.task, strings);
					const wrapped = wrapTextWithAnsi(base, wrapWidth);
					const shown = wrapped.slice(0, PREVIEW_MAX_LINES);
					const truncated = wrapped.length > PREVIEW_MAX_LINES;
					lines.push("");
					lines.push(theme.fg("dim", theme.bold(`  ${sel.task.name} — prompt:`)));
					shown.forEach((ln, i) => {
						const isLast = i === shown.length - 1;
						const text = isLast && truncated ? truncateToWidth(`${ln} …`, wrapWidth, "") : ln;
						lines.push(theme.fg("muted", `  ${text}`));
					});
					if (plan) {
						lines.push(
							theme.fg(
								"dim",
								truncateToWidth("  (+ plan block instruction prepended to the injected prompt)", width - 2, "…"),
							),
						);
					}
				}
			}

			// Pinned Run row (always visible, outside the scroll window).
			lines.push("");
			lines.push(separator(theme, width, state.markers));
			const runLabel = chainRunLabel(chain.items.length);
			runLine = lines.length;
			// No play glyph in the label: the ► cursor marker is the only
			// ">" and it appears only while the row is selected (like task rows).
			if (cursor.kind === "run") {
				lines.push(theme.bg("selectedBg", theme.bold(`${cursorMark} ${runLabel}`)));
			} else if (chain.items.length === 0) {
				lines.push(theme.fg("dim", `  ${runLabel}`));
			} else {
				lines.push(theme.fg("accent", `  ${runLabel}`));
			}

			// Context-sensitive footer. The segments are listed in priority order
			// and assembled greedily — one that does not fit is skipped rather than
			// pushing the rest off the terminal — so the run-mode hint stays visible
			// at every width instead of being truncated away with the tail. A
			// segment given as a list uses its first alternative that fits (the mode
			// hint degrades to the bare key).
			const fitFooter = (segments: (string | string[] | null)[], budget: number): string => {
				let line = "";
				for (const entry of segments) {
					if (!entry) continue;
					for (const seg of typeof entry === "string" ? [entry] : entry) {
						const candidate = line === "" ? `  ${seg}` : `${line}  ${state.markers.bullet}  ${seg}`;
						if (visibleWidth(candidate) <= budget) {
							line = candidate;
							break;
						}
					}
				}
				return line;
			};
			const modeRow = cursor.kind === "cell" ? itemRows[cursor.row] : undefined;
			const mk = state.markers;
			// What ctrl+p cycles, spelled out — `fill` has no row marker of its own,
			// so the footer is where that state is readable.
			const modeHint = modeRow
				? [`ctrl+p ${runModeShort(runModeFor(state, modeRow.task), mk)}`, "ctrl+p mode", "ctrl+p"]
				: null;
			const clearing = chain.items.length > 0 ? "ctrl+u clear" : null;
			let footer: string;
			if (cursor.kind === "run") {
				footer =
					chain.items.length > 0
						? `  ${mk.keyEnter} run: ${formatChainSequence(visibleTasks, chain, chainMarker, mk)}`
						: `  ${mk.keyEnter} run the chain (chain is empty)`;
				lines.push(theme.fg("dim", truncateToWidth(footer, width - 2, "")));
				return { lines, itemLine, runLine, orderColX };
			}
			if (cursor.col === "order") {
				const inChain = chain.items.includes(modeRow?.task.name ?? "");
				footer = fitFooter([`${mk.keyLeft} tasks`, inChain ? `${mk.keyEnter} remove` : `${mk.keyEnter} add`, modeHint, clearing, "esc"], width - 2);
			} else {
				footer = fitFooter(["1-9 run now", modeHint, `${mk.keyEnter} select`, `${mk.keyRight} order`, clearing, `${mk.keyBackspace} undo`, "esc"], width - 2);
			}
			lines.push(theme.fg("dim", footer));

			return { lines, itemLine, runLine, orderColX };
		}

		return {
			render(width: number) {
				lastTable = buildTable(width, getVisible());
				return lastTable.lines;
			},
			invalidate() {
				clearPreviewTimer();
			},
			handleInput(data: string) {
				// Direct pick by number (1-9) — runs the task immediately (the
				// classic fast path), closing the selector and discarding the
				// chain. Only when not filtering, and within the visible set,
				// so digits pick a visible task by its number.
				if (!filter && /^[1-9]$/.test(data) && Number(data) <= visibleTasks.length) {
					finishSingle(visibleTasks[Number(data) - 1]);
					return;
				}
				// Cycle the run mode of the row under the cursor (session scope):
				// fill → run → plan → fill. The row marker and the footer show the
				// new mode; `/do-always mode` does the same from the command line, and
				// the task's `mode` config field is the permanent knob.
				if (matchesKey(data, "ctrl+p")) {
					const rows = getVisible().itemRows;
					const row = cursor.kind === "cell" ? rows[cursor.row] : undefined;
					if (row) {
						cycleRunMode(state, row.task);
						resetPreview();
						tui.requestRender();
					}
					return;
				}
				// Filter typing (Backspace edits the filter; with an empty
				// filter it undoes the last chain add). The filter change
				// invalidates the visible set, so the clamp gets a fresh pass.
				if (matchesBackspace(kb, data)) {
					if (filter.length > 0) {
						filter = filter.slice(0, -1);
						clampCursor(getVisible());
					} else {
						const { state, removed } = chainUndo(chain);
						if (removed) {
							chain = state;
							clampCursor(getVisible());
						}
					}
					resetPreview();
					tui.requestRender();
					return;
				}
				if (isPrintable(data)) {
					filter += data;
					clampCursor(getVisible());
					resetPreview();
					tui.requestRender();
					return;
				}
				// One pass for the rest of the event: navigation, confirm,
				// and clear below all share this result (chain edits don't
				// change itemRows, so it stays valid).
				const visible = getVisible();
				const { itemRows } = visible;
				if (itemRows.length === 0) {
					// Nothing to navigate; only Esc is useful here.
					if (matchesCancel(kb, data)) finishCancel();
					return;
				}
				// Column switching.
				if (matchesKey(data, "left")) {
					if (cursor.kind === "run") {
						cursor = { kind: "cell", row: itemRows.length - 1, col: "task" };
					} else if (cursor.col === "order") {
						cursor = { kind: "cell", row: cursor.row, col: "task" };
					}
					lastCellRow = cursor.kind === "cell" ? cursor.row : lastCellRow;
					resetPreview();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "right")) {
					if (cursor.kind === "cell" && cursor.col === "task") {
						// Same row: the ORDER cell shows whether this task is
						// in the chain, and Enter toggles it.
						cursor = { kind: "cell", row: cursor.row, col: "order" };
					}
					// (→ in the ORDER column and on the Run row is a no-op:
					// the cursor is already at the right/bottom edge.)
					lastCellRow = cursor.kind === "cell" ? cursor.row : lastCellRow;
					resetPreview();
					tui.requestRender();
					return;
				}
				// Row navigation: the cursor moves in both columns (wrap at
				// the edges); the Run row is reached from the last task row.
				if (kb.matches(data, "tui.select.up")) {
					if (cursor.kind === "run") {
						cursor = { kind: "cell", row: itemRows.length - 1, col: "task" };
					} else {
						cursor = {
							kind: "cell",
							row: cursor.row === 0 ? itemRows.length - 1 : cursor.row - 1,
							col: cursor.col,
						};
					}
					lastCellRow = cursor.kind === "cell" ? cursor.row : lastCellRow;
					resetPreview();
					tui.requestRender();
					return;
				}
				if (kb.matches(data, "tui.select.down")) {
					if (cursor.kind === "run") {
						cursor = { kind: "cell", row: 0, col: "task" };
					} else if (cursor.row === itemRows.length - 1) {
						// The pinned Run row sits below the last task row.
						cursor = { kind: "run" };
						lastCellRow = itemRows.length - 1;
					} else {
						cursor = {
							kind: "cell",
							row: cursor.row + 1,
							col: cursor.col,
						};
					}
					lastCellRow = cursor.kind === "cell" ? cursor.row : lastCellRow;
					resetPreview();
					tui.requestRender();
					return;
				}
				// Extended navigation: home, end, pageup, pagedown.
				if (matchesKey(data, "home")) {
					cursor = { kind: "cell", row: 0, col: cursor.kind === "cell" ? cursor.col : "task" };
					lastCellRow = 0;
					resetPreview();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "end")) {
					cursor = { kind: "run" };
					lastCellRow = itemRows.length - 1;
					resetPreview();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "pageUp")) {
					if (cursor.kind === "run") {
						cursor = { kind: "cell", row: Math.max(0, itemRows.length - LIST_MAX_VISIBLE), col: "task" };
					} else {
						cursor = {
							kind: "cell",
							row: Math.max(0, cursor.row - LIST_MAX_VISIBLE),
							col: cursor.col,
						};
					}
					lastCellRow = cursor.row;
					resetPreview();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "pageDown")) {
					if (cursor.kind === "cell") {
						const next = cursor.row + LIST_MAX_VISIBLE;
						if (next >= itemRows.length) {
							cursor = { kind: "run" };
							lastCellRow = itemRows.length - 1;
						} else {
							cursor = { kind: "cell", row: next, col: cursor.col };
							lastCellRow = next;
						}
					}
					resetPreview();
					tui.requestRender();
					return;
				}
				// Confirm: context-dependent.
				if (kb.matches(data, "tui.select.confirm")) {
					if (cursor.kind === "run") {
						if (chain.items.length === 0) {
							ctx.ui.notify("do-always: chain is empty — add a task first", "info");
						} else {
							finishChain([...chain.items]);
						}
						return;
					}
					const row = itemRows[cursor.row];
					if (!row) return;
					if (cursor.col === "task") {
						// The classic pick: run just this task (fill or
						// auto-run per its autoRun), discarding the chain.
						finishSingle(row.task);
						return;
					}
					// ORDER column: toggle this task's chain membership.
					// Browser tasks can't be chained: the chain runner sends
					// prompts directly, so the browser (and
					// {{selected_commits}}) never run — run them on their own.
					if (row.task.browser) {
						ctx.ui.notify(`do-always: "${row.task.name}" opens a browser — it can't be chained, run it on its own`, "info");
						return;
					}
					if (chain.items.includes(row.task.name)) {
						chain = chainRemove(chain, row.task.name);
					} else {
						const { state, result } = chainAdd(chain, row.task.name);
						chain = state;
						if (result === "full") {
							ctx.ui.notify(`do-always: chain is full (${CHAIN_MAX}) — remove a task first`, "error");
						}
					}
					lastCellRow = cursor.kind === "cell" ? cursor.row : lastCellRow;
					resetPreview();
					tui.requestRender();
					return;
				}
				// Clear the chain.
				if (matchesKey(data, "ctrl+u")) {
					if (chain.items.length > 0) {
						chain = chainClear();
						clampCursor(visible);
						resetPreview();
						tui.requestRender();
					}
					return;
				}
				if (matchesCancel(kb, data)) {
					finishCancel();
				}
			},
			handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
				if (event.type === "wheel" && event.wheelDelta) {
					const { itemRows } = getVisible();
					if (itemRows.length === 0) return undefined;
					const delta = event.wheelDelta < 0 ? -1 : 1;
					const prev = cursor.kind === "cell" ? cursor.row : lastCellRow;
					const next = Math.max(0, Math.min(itemRows.length - 1, prev + delta));
					if (next === prev) return { handled: true };
					cursor = { kind: "cell", row: next, col: "task" };
					lastCellRow = next;
					resetPreview();
					return { handled: true, render: true };
				}
				if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
				// Reuse the last render's table for hit-testing (avoids rebuilding
				// the table twice per mouse event). The table is always fresh
				// because handleInput calls requestRender before the next mouse
				// event can arrive; build one if no render has happened yet.
				// One getVisible() per event, shared by the (possibly fresh)
				// table and the itemRows lookup below.
				const visible = getVisible();
				const { itemLine, runLine, orderColX } = lastTable ?? buildTable(event.width, visible);
				// Pinned Run row: press runs the chain.
				if (runLine >= 0 && event.y === runLine) {
					if (event.type === "press" && chain.items.length > 0) {
						finishChain([...chain.items]);
					}
					return { handled: true };
				}
				const task = itemLine.get(event.y);
				if (!task) return undefined;
				const { itemRows } = visible;
				const idx = itemRows.findIndex((r) => r.task === task);
				if (idx < 0) return undefined;
				// ORDER cell: press toggles chain membership.
				if (orderColX !== null && event.x >= orderColX) {
					if (event.type === "press") {
						if (task.browser) {
							// Same rule as the keyboard toggle: browser tasks
							// can't be chained (see ORDER column).
							ctx.ui.notify(`do-always: "${task.name}" opens a browser — it can't be chained, run it on its own`, "info");
							return { handled: true };
						}
						chain = chain.items.includes(task.name) ? chainRemove(chain, task.name) : chainAdd(chain, task.name).state;
						clampCursor(visible);
						resetPreview();
						return { handled: true, render: true };
					}
					return { handled: true }; // swallow the click after the press action
				}
				// Task area: press selects, click runs (the classic fast path).
				if (event.type === "press") {
					mousePressedIndex = idx;
					if (cursor.kind !== "cell" || cursor.row !== idx) {
						cursor = { kind: "cell", row: idx, col: "task" };
						lastCellRow = idx;
						resetPreview();
					}
					return { handled: true, focus: true, render: true };
				}
				const clicked = mousePressedIndex ?? idx;
				mousePressedIndex = null;
				const chosen = itemRows[clicked];
				if (chosen) finishSingle(chosen.task);
				return { handled: true };
			},
		};
	});

	if (!result || result.kind === "cancel") return;
	if (result.kind === "single") {
		await deps.fillPrompt(result.task, ctx, context);
	} else {
		await deps.runChain(result.names, ctx, cache);
	}
}
