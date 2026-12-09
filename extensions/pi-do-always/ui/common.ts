/**
 * Small shared primitives for the do-always TUI pickers (selector, commit
 * browser, plan picker, questionnaire): the scroll-window math, the
 * printable-key filter, the pinned-row separator, the confirm/cancel/
 * backspace key tests, and the finish/finishCancel/settled pattern.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { UNICODE_MARKERS, type Markers } from "../tasks";

/** Max visible rows in a picker's scroll window (shared by all four pickers). */
export const LIST_MAX_VISIBLE = 12;

/** True for a single printable ASCII character (used for filter typing). */
export function isPrintable(data: string): boolean {
	return data.length === 1 && data >= " " && data <= "~";
}

/**
 * The scroll window over a list: the [start, end) range of up to
 * `maxVisible` rows that keeps `anchor` (the cursor, or the last cursor
 * position) in view, clamped at both edges. The window follows the cursor.
 */
export function scrollWindow(
	length: number,
	maxVisible: number,
	anchor: number,
): { start: number; end: number } {
	const start =
		length > maxVisible
			? Math.max(0, Math.min(anchor + 1 - maxVisible, length - maxVisible))
			: 0;
	return { start, end: Math.min(start + maxVisible, length) };
}

/** The dim separator line drawn above a pinned action row. */
export function separator(theme: Theme, width: number, m: Markers = UNICODE_MARKERS): string {
	return theme.fg("dim", "  " + m.rule.repeat(Math.max(1, width - 4)));
}

type Keybindings = ReturnType<typeof getKeybindings>;

/** Confirm: the tui.select.confirm binding or a raw Enter. */
export function matchesConfirm(kb: Keybindings, data: string): boolean {
	return kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter");
}

/** Cancel: the tui.select.cancel binding or a raw Escape. */
export function matchesCancel(kb: Keybindings, data: string): boolean {
	return kb.matches(data, "tui.select.cancel") || matchesKey(data, "escape");
}

/** Backspace: the tui.editor.deleteCharBackward binding or a raw Backspace. */
export function matchesBackspace(kb: Keybindings, data: string): boolean {
	return kb.matches(data, "tui.editor.deleteCharBackward") || matchesKey(data, "backspace");
}

/**
 * The finish/finishCancel/settled pattern: a one-shot result shared by a
 * picker's finish paths (confirm, cancel, …) and its input guard, so a
 * late keypress can't resolve the promise twice.
 */
export function createFinisher<T>(done: (result: T) => void, resolve: (result: T) => void) {
	let settled = false;
	return {
		isSettled: (): boolean => settled,
		finish: (result: T): void => {
			if (settled) return;
			settled = true;
			done(result);
			resolve(result);
		},
	};
}
