/**
 * The plan questionnaire: shown after a completed auto-run task whose reply
 * carries a parseable "plan" block. The summary line up top, then the tiers
 * with their action items. Selecting a tier row toggles the whole tier (all
 * its items); selecting an item row toggles just that item. The pinned
 * Confirm row sends the selection as an execution follow-up; Esc withdraws
 * (nothing happens).
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	matchesKey,
	truncateToWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	UNICODE_MARKERS,
	planItemKey,
	planSelectedItems,
	planSelectAll,
	planSelectionClear,
	planTierState,
	planToggleItem,
	planToggleTier,
	type PlanProposal,
	type PlanSelection,
	type PlanSelectionEntry,
	type Markers,
} from "../tasks";
import {
	createFinisher,
	isPrintable,
	LIST_MAX_VISIBLE,
	matchesBackspace,
	matchesCancel,
	matchesConfirm,
	scrollWindow,
	separator,
} from "./common";

/** The result of the plan questionnaire: the confirmed selection, or a withdrawal. */
export type PlanQuestionnaireResult =
	| { kind: "confirm"; items: PlanSelectionEntry[] }
	| { kind: "withdraw" };

/**
 * Show the plan questionnaire.
 *
 * Navigation:
 *  - up/down: move cursor (wraps at the edges)
 *  - space/enter: toggle the tier or item under the cursor; confirm on the
 *    pinned Confirm row
 *  - a / ctrl+a: select all
 *  - ctrl+u: clear the selection
 *  - e: edit the note for the item under the cursor (enter saves, esc
 *    cancels; the note is carried into the execution prompt on confirm)
 *  - mouse: wheel scrolls, left click toggles (or confirms on the Confirm row)
 *  - esc: withdraw (nothing happens)
 */
export function showPlanQuestionnaire(
	ctx: ExtensionContext,
	proposal: PlanProposal,
	taskName: string,
	m: Markers = UNICODE_MARKERS,
): Promise<PlanQuestionnaireResult> {
	return new Promise<PlanQuestionnaireResult>((resolve) => {
		ctx.ui.custom<PlanQuestionnaireResult>((tui, theme, _kb, done) => {
			const kb = getKeybindings();
			const finisher = createFinisher<PlanQuestionnaireResult>(done, resolve);
			const finish = (result: PlanQuestionnaireResult): void => finisher.finish(result);
			let selection: PlanSelection = planSelectionClear();

			// Flat cursor rows: a tier header row, its item rows, and the
			// pinned Confirm row last.
			type Row =
				| { kind: "tier"; index: number }
				| { kind: "item"; tier: number; index: number }
				| { kind: "confirm" };
			const rows: Row[] = [];
			proposal.tiers.forEach((tier, ti) => {
				rows.push({ kind: "tier", index: ti });
				tier.items.forEach((_, ii) => rows.push({ kind: "item", tier: ti, index: ii }));
			});
			rows.push({ kind: "confirm" });
			// The scrollable part: everything but the pinned Confirm row.
			// (Cast — slice() does not narrow the row union; the last row
			// is always the confirm row pushed above.)
			type ListRow = Exclude<Row, { kind: "confirm" }>;
			const listRows = rows.slice(0, -1) as ListRow[];
			let cursor = 0;
			// Per-item notes (item key → note), added with `e` on an item
			// row and carried into the execution prompt on confirm.
			const notes = new Map<string, string>();
			let noteKey: string | null = null; // the item being annotated
			let noteDraft = "";

			function tierCount(ti: number): string {
				const tier = proposal.tiers[ti];
				let n = 0;
				tier.items.forEach((_, ii) => {
					if (selection.has(planItemKey(ti, ii))) n++;
				});
				return `${n}/${tier.items.length}`;
			}

			// Line map for mouse hit-testing (rebuilt on every render).
			let rowLine = new Map<number, Row>();

			function render(width: number): string[] {
				rowLine = new Map();
				const lines: string[] = [];
				lines.push(
					theme.fg("accent", theme.bold(truncateToWidth(`  Plan proposal — ${taskName}`, width - 2, ""))),
				);
				if (proposal.summary) {
					lines.push(theme.fg("muted", truncateToWidth(`  ${proposal.summary}`, width - 2, "…")));
				}
				lines.push("");
				// Scroll window over the tier/item rows (the Confirm row is
				// pinned below it). The window follows the cursor, clamped at
				// both edges — the same pattern as the task selector.
				const anchor = cursor < listRows.length ? cursor : listRows.length - 1;
				const { start: winStart, end: winEnd } = scrollWindow(listRows.length, LIST_MAX_VISIBLE, anchor);
				for (let i = winStart; i < winEnd; i++) {
					const row = listRows[i];
					if (row.kind === "tier") {
						const ti = row.index;
						const tier = proposal.tiers[ti];
						const tierState = planTierState(proposal, ti, selection);
						const glyph = tierState === "all" ? m.tierAll : tierState === "partial" ? m.tierSome : m.tierNone;
						const color = tierState === "all" ? "success" : tierState === "partial" ? "warning" : "dim";
						const headerText = `  [${glyph}] ${tier.id} — ${tier.label} (${tierCount(ti)})`;
						if (cursor === i) {
							lines.push(theme.bg("selectedBg", theme.bold(headerText)));
						} else {
							lines.push(`  ${theme.fg(color, `[${glyph}]`)} ${tier.id} — ${tier.label} (${tierCount(ti)})`);
						}
						rowLine.set(lines.length - 1, row);
					} else {
						const ti = row.tier;
						const ii = row.index;
						const key = planItemKey(ti, ii);
						const item = proposal.tiers[ti].items[ii];
						const mark = selection.has(key) ? theme.fg("success", m.itemOn) : theme.fg("dim", m.itemOff);
						const note = notes.get(key);
						const title = truncateToWidth(
							m.note ? `${item.title}  ${m.note} ${note}` : item.title,
							Math.max(10, width - 8),
							"…",
						);
						const rowText = `  ${mark}  ${title}`;
						if (cursor === i) {
							lines.push(theme.bg("selectedBg", theme.bold(rowText)));
						} else {
							lines.push(rowText);
						}
						rowLine.set(lines.length - 1, row);
					}
				}
				// Scroll position marker (only when the list overflows the window).
				if (listRows.length > LIST_MAX_VISIBLE) {
					lines.push(theme.fg("dim", `  (${anchor + 1}/${listRows.length})`));
				}
				// Pinned Confirm row (always visible, outside the scroll window).
				lines.push("");
				lines.push(separator(theme, width, m));
				const totalItems = proposal.tiers.reduce((n, t) => n + t.items.length, 0);
				const confirmLabel = `Confirm (${selection.size}/${totalItems})`;
				if (cursor === rows.length - 1) {
					lines.push(theme.bg("selectedBg", theme.bold(`${theme.fg("accent", m.cursor)} ${confirmLabel}`)));
				} else if (selection.size > 0) {
					lines.push(theme.fg("accent", `  ${confirmLabel}`));
				} else {
					lines.push(theme.fg("dim", `  ${confirmLabel}`));
				}
				rowLine.set(lines.length - 1, { kind: "confirm" });
				if (noteKey !== null) {
					// Note editor: replaces the key hint while active.
					lines.push(theme.fg("accent", truncateToWidth(`  note> ${noteDraft}`, width - 2, "")));
					lines.push(theme.fg("dim", `  enter save note  ${m.bullet}  esc cancel`));
				} else {
					lines.push(
						theme.fg(
							"dim",
							truncateToWidth(
								`  space/${m.keyEnter} toggle  ${m.bullet}  a all  ${m.bullet}  ctrl+u clear  ${m.bullet}  e note  ${m.bullet}  ${m.keyEnter} confirm  ${m.bullet}  esc withdraw`,
								width - 2,
								"",
							),
						),
					);
				}
				return lines;
			}

			function toggleAt(row: Row) {
				if (row.kind === "tier") {
					selection = planToggleTier(proposal, row.index, selection).selection;
				} else if (row.kind === "item") {
					selection = planToggleItem(selection, planItemKey(row.tier, row.index));
				}
			}

			function confirmIfPossible(): boolean {
				const items = planSelectedItems(proposal, selection, notes);
				if (items.length === 0) {
					ctx.ui.notify("do-always: nothing selected — pick a tier or item first (or esc to withdraw)", "info");
					return false;
				}
				finish({ kind: "confirm", items });
				return true;
			}

			function handleInput(data: string) {
				if (finisher.isSettled()) return;
				// Note mode: capture the note for the item under the cursor.
				// Enter saves (an empty note clears it), Esc cancels (the
				// previous note, if any, is kept).
				if (noteKey !== null) {
					if (matchesConfirm(kb, data)) {
						const trimmed = noteDraft.trim();
						if (trimmed) notes.set(noteKey, trimmed);
						else notes.delete(noteKey);
						noteKey = null;
						noteDraft = "";
						tui.requestRender();
						return;
					}
					if (matchesCancel(kb, data)) {
						noteKey = null;
						noteDraft = "";
						tui.requestRender();
						return;
					}
					if (matchesBackspace(kb, data)) {
						noteDraft = noteDraft.slice(0, -1);
						tui.requestRender();
						return;
					}
					if (isPrintable(data)) {
						if (noteDraft.length < 200) noteDraft += data;
						tui.requestRender();
						return;
					}
					return; // swallow other keys while editing
				}
				const row = rows[cursor];
				// Withdraw (Esc / Ctrl+C).
				if (matchesCancel(kb, data)) {
					finish({ kind: "withdraw" });
					return;
				}
				// Space or Enter: toggle at the cursor (tier or item), or
				// confirm on the Confirm row.
				if (matchesKey(data, "space") || matchesConfirm(kb, data)) {
					if (row.kind === "confirm") {
						confirmIfPossible();
					} else {
						toggleAt(row);
						tui.requestRender();
					}
					return;
				}
				// a / Ctrl+A: select all.
				if (data === "a" || matchesKey(data, "ctrl+a")) {
					selection = planSelectAll(proposal, selection);
					tui.requestRender();
					return;
				}
				// e: edit the note for the item under the cursor.
				if (data === "e") {
					if (row.kind === "item") {
						const key = planItemKey(row.tier, row.index);
						noteKey = key;
						noteDraft = notes.get(key) ?? "";
						tui.requestRender();
					} else {
						ctx.ui.notify("do-always: notes attach to item rows — put the cursor on an item, then press e", "info");
					}
					return;
				}
				// Ctrl+U: clear the selection.
				if (matchesKey(data, "ctrl+u")) {
					selection = planSelectionClear();
					tui.requestRender();
					return;
				}
				// Navigation (wraps at the edges).
				if (kb.matches(data, "tui.select.up") || matchesKey(data, "up")) {
					cursor = cursor === 0 ? rows.length - 1 : cursor - 1;
					tui.requestRender();
					return;
				}
				if (kb.matches(data, "tui.select.down") || matchesKey(data, "down")) {
					cursor = cursor === rows.length - 1 ? 0 : cursor + 1;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "home")) {
					cursor = 0;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "end")) {
					cursor = rows.length - 1;
					tui.requestRender();
					return;
				}
			}

			function handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
				// Wheel: move the cursor one row (the scroll window follows) —
				// the same behavior as the task selector.
				if (event.type === "wheel" && event.wheelDelta) {
					if (noteKey !== null) return { handled: true };
					const delta = event.wheelDelta < 0 ? -1 : 1;
					const next = Math.max(0, Math.min(rows.length - 1, cursor + delta));
					if (next === cursor) return { handled: true };
					cursor = next;
					return { handled: true, render: true };
				}
				if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
				if (noteKey !== null) return { handled: true }; // clicks are swallowed while editing
				const row = rowLine.get(event.y);
				if (!row) return undefined;
				if (row.kind === "confirm") {
					if (event.type === "press") confirmIfPossible();
					return { handled: true };
				}
				if (event.type === "press") {
					toggleAt(row);
					return { handled: true, render: true };
				}
				return { handled: true };
			}

			return { render, handleInput, handleMouse, invalidate: () => {} };
		});
	});
}
