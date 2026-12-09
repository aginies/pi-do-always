/**
 * Date-grouped commit browser: browse recent commits in pages of
 * COMMIT_BROWSER_MAX, select some, then review them. Reuses the
 * task-selector interaction model (↑↓, Space toggle, type-to-filter,
 * Ctrl+U clear, Esc cancel, ←/→ or PgUp/PgDn for paging).
 *
 * Returns the selected commits (ordered by user selection), or null on
 * cancel.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
	COMMIT_BROWSER_MAX,
	COMMIT_SELECT_MAX,
	UNICODE_MARKERS,
	type CommitInfo,
	type Markers,
	type SelectedCommit,
} from "../tasks";
import { fetchCommitsPage } from "../context";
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

export function browseCommits(
	ctx: ExtensionContext,
	initialData?: { commits: CommitInfo[]; hasMore: boolean },
	m: Markers = UNICODE_MARKERS,
): Promise<SelectedCommit[] | null> {
	return new Promise<SelectedCommit[] | null>((resolve) => {
		const pageCache = new Map<number, { commits: CommitInfo[]; hasMore: boolean }>();
		let page = 0;
		if (initialData) {
			pageCache.set(0, initialData);
		}

		type CommitCursor = { kind: "commit"; index: number } | { kind: "run" };
		const selectedMap = new Map<string, SelectedCommit>(); // hash -> SelectedCommit
		let cursor: CommitCursor = { kind: "commit", index: 0 };
		let lastCommitIndex = 0;
		let filter = "";
		let isLoading = false;

		ctx.ui.custom<SelectedCommit[] | null>((tui, theme, _kb, done) => {
			const kb = getKeybindings();
			const finisher = createFinisher<SelectedCommit[] | null>(done, resolve);
			const finish = (selectedCommits: SelectedCommit[]): void => finisher.finish(selectedCommits);
			const finishCancel = (): void => finisher.finish(null);

			async function loadPage(newPage: number) {
				if (isLoading || newPage < 0) return;
				page = newPage;
				if (!pageCache.has(page)) {
					isLoading = true;
					tui.requestRender();
					try {
						const fetched = await fetchCommitsPage(ctx.cwd, page);
						pageCache.set(page, fetched);
					} finally {
						isLoading = false;
					}
				}
				cursor = { kind: "commit", index: 0 };
				lastCommitIndex = 0;
				tui.requestRender();
			}

			function getCurrentPageData() {
				return pageCache.get(page) ?? { commits: [], hasMore: false };
			}

			function getVisibleCommits(): CommitInfo[] {
				const { commits } = getCurrentPageData();
				if (!filter) return commits;
				const f = filter.toLowerCase();
				return commits.filter(
					(c) => c.subject.toLowerCase().includes(f) || c.shortHash.toLowerCase().includes(f),
				);
			}

			// Toggle the commit's selection (space / enter share this).
			function toggleCommit(c: CommitInfo) {
				if (selectedMap.has(c.hash)) {
					selectedMap.delete(c.hash);
					let i = 1;
					for (const sc of selectedMap.values()) {
						sc.selectionOrder = i++;
					}
				} else if (selectedMap.size < COMMIT_SELECT_MAX) {
					selectedMap.set(c.hash, { ...c, selectionOrder: selectedMap.size + 1 });
				} else {
					ctx.ui.notify(`do-always: chain is full (${COMMIT_SELECT_MAX}) — remove a commit first`, "error");
				}
			}

			function render(width: number): string[] {
				const currentData = getCurrentPageData();
				const visibleCommits = getVisibleCommits();
				const lines: string[] = [];

				// Clamp cursor index if visible list changed
				if (cursor.kind === "commit") {
					if (visibleCommits.length === 0) {
						cursor = { kind: "run" };
					} else if (cursor.index >= visibleCommits.length) {
						cursor = { kind: "commit", index: visibleCommits.length - 1 };
						lastCommitIndex = cursor.index;
					}
				}

				// Header
				const startNum = page * COMMIT_BROWSER_MAX + 1;
				const endNum = page * COMMIT_BROWSER_MAX + (visibleCommits.length || 0);
				const pageLabel = currentData.hasMore
					? `Page ${page + 1} (${startNum}–${endNum}+)`
					: `Page ${page + 1} (${startNum}–${endNum})`;

				lines.push(
					theme.fg(
						"muted",
						truncateToWidth(
							`   #  DATE       HASH     FILES  ORDER  SUBJECT  [${pageLabel}]`,
							width - 2,
							"",
						),
					),
				);

				if (isLoading) {
					lines.push(theme.fg("accent", "  Loading commits from git…"));
				} else if (visibleCommits.length === 0) {
					lines.push(
						filter
							? theme.fg("warning", `  No commits matching "${filter}" on this page`)
							: theme.fg("muted", "  No commits found"),
					);
				} else {
					const anchor = cursor.kind === "commit" ? cursor.index : lastCommitIndex;
					const { start: winStart, end: winEnd } = scrollWindow(visibleCommits.length, LIST_MAX_VISIBLE, anchor);

					for (let i = winStart; i < winEnd; i++) {
						const c = visibleCommits[i];
						// Show date divider if it's the first commit in window or date changed
						if (i === winStart || c.date !== visibleCommits[i - 1].date) {
							lines.push(theme.fg("dim", `  ${m.rule}${m.rule} ${c.date} ${m.rule}${m.rule}`));
						}

						const isCursor = cursor.kind === "commit" && cursor.index === i;
						const isSelected = selectedMap.has(c.hash);
						const order = isSelected ? [...selectedMap.keys()].indexOf(c.hash) + 1 : 0;
						const cursorMark = isCursor ? theme.fg("accent", m.cursor) : " ";
						const globalIdx = page * COMMIT_BROWSER_MAX + i + 1;
						const num = `${cursorMark} ${String(globalIdx).padStart(2)}`;
						const marker = isSelected ? `${theme.fg("accent", m.commitSelected)} [${order}]` : `  ${m.orderEmpty}  `;
						const hash = theme.fg("dim", c.shortHash.slice(0, 7));
						const statStr = c.filesChanged > 0 ? `${c.filesChanged}f` : "";
						const statCell = statStr.padStart(3);
						const dateShort = c.date.slice(5); // MM-DD
						const subject = truncateToWidth(c.subject, Math.max(10, width - 36), "…");

						const rowText = `${num}  ${dateShort}  ${hash}  ${statCell}  ${marker}  ${subject}`;
						if (isCursor) {
							lines.push(theme.bg("selectedBg", theme.bold(rowText)));
						} else {
							lines.push(rowText);
						}
					}

					if (visibleCommits.length > LIST_MAX_VISIBLE) {
						lines.push(
							theme.fg(
								"dim",
								truncateToWidth(
									`  (${cursor.kind === "commit" ? cursor.index + 1 : lastCommitIndex + 1}/${visibleCommits.length} on page ${page + 1})`,
									width - 2,
									"",
								),
							),
						);
					}
				}

				// Run row
				lines.push("");
				lines.push(separator(theme, width, m));
				const runLabel = selectedMap.size === 0
					? "do on the commits (no commits selected)"
					: `do on the commits (${selectedMap.size} commit${selectedMap.size !== 1 ? "s" : ""})`;
				if (cursor.kind === "run") {
					lines.push(theme.bg("selectedBg", theme.bold(`${theme.fg("accent", m.cursor)} ${runLabel}`)));
				} else if (selectedMap.size === 0) {
					lines.push(theme.fg("dim", `  ${runLabel}`));
				} else {
					lines.push(theme.fg("accent", `  ${runLabel}`));
				}

				// Footer
				const pageNavHints: string[] = [];
				if (page > 0) pageNavHints.push(`${m.keyLeft} prev page`);
				if (currentData.hasMore) pageNavHints.push(`${m.keyRight} next page`);
				const pageHintStr = pageNavHints.length > 0 ? `  ${m.bullet}  ${pageNavHints.join(`  ${m.bullet}  `)}` : "";

				let footer = `  space/${m.keyEnter} select  ${m.bullet}  ${m.keyUpDown}/move${pageHintStr}  ${m.bullet}  esc`;
				if (selectedMap.size > 0) {
					footer += `  ${m.bullet}  ctrl+u clear`;
				}
				if (filter) {
					footer += `  ${m.bullet}  filter: "${filter}"`;
				}
				lines.push(theme.fg("dim", truncateToWidth(footer, width - 2, "")));

				return lines;
			}

			async function handleInput(data: string) {
				if (finisher.isSettled()) return;
				const currentData = getCurrentPageData();
				const visibleCommits = getVisibleCommits();

				// Space: toggle selection on current commit
				if (matchesKey(data, "space")) {
					if (cursor.kind === "commit" && visibleCommits[cursor.index]) {
						toggleCommit(visibleCommits[cursor.index]);
						tui.requestRender();
					}
					return;
				}

				// Confirm (Enter): run the chain if on run row, or toggle selection if on a commit
				if (matchesConfirm(kb, data)) {
					if (cursor.kind === "run") {
						if (selectedMap.size === 0) {
							ctx.ui.notify("do-always: no commits selected", "info");
						} else {
							finish([...selectedMap.values()]);
						}
						return;
					}
					if (cursor.kind === "commit" && visibleCommits[cursor.index]) {
						toggleCommit(visibleCommits[cursor.index]);
						tui.requestRender();
					}
					return;
				}

				// Cancel (Esc / Ctrl+C)
				if (matchesCancel(kb, data)) {
					finishCancel();
					return;
				}

				// Ctrl+U: clear selections
				if (matchesKey(data, "ctrl+u")) {
					if (selectedMap.size > 0) {
						selectedMap.clear();
						tui.requestRender();
					}
					return;
				}

				// Backspace: delete character from filter, or undo last selection
				if (matchesBackspace(kb, data)) {
					if (filter.length > 0) {
						filter = filter.slice(0, -1);
						cursor = { kind: "commit", index: 0 };
						lastCommitIndex = 0;
					} else if (selectedMap.size > 0) {
						const lastHash = [...selectedMap.keys()].pop()!;
						selectedMap.delete(lastHash);
					}
					tui.requestRender();
					return;
				}

				// Page navigation: Next page (Right arrow, or PageDown when at the end)
				if (matchesKey(data, "right")) {
					if (currentData.hasMore) {
						await loadPage(page + 1);
					}
					return;
				}
				if (kb.matches(data, "tui.select.pageDown") || matchesKey(data, "pageDown")) {
					if (cursor.kind === "commit") {
						const next = cursor.index + LIST_MAX_VISIBLE;
						if (next < visibleCommits.length) {
							cursor = { kind: "commit", index: next };
							lastCommitIndex = next;
							tui.requestRender();
						} else if (currentData.hasMore) {
							await loadPage(page + 1);
						} else {
							cursor = { kind: "run" };
							tui.requestRender();
						}
					} else if (currentData.hasMore) {
						await loadPage(page + 1);
					}
					return;
				}

				// Page navigation: Previous page (Left arrow, or PageUp when at the top)
				if (matchesKey(data, "left")) {
					if (page > 0) {
						await loadPage(page - 1);
					}
					return;
				}
				if (kb.matches(data, "tui.select.pageUp") || matchesKey(data, "pageUp")) {
					if (cursor.kind === "commit") {
						const prev = cursor.index - LIST_MAX_VISIBLE;
						if (prev >= 0) {
							cursor = { kind: "commit", index: prev };
							lastCommitIndex = prev;
							tui.requestRender();
						} else if (page > 0) {
							await loadPage(page - 1);
						} else {
							cursor = { kind: "commit", index: 0 };
							lastCommitIndex = 0;
							tui.requestRender();
						}
					} else if (visibleCommits.length > 0) {
						cursor = { kind: "commit", index: Math.max(0, visibleCommits.length - LIST_MAX_VISIBLE) };
						lastCommitIndex = cursor.index;
						tui.requestRender();
					}
					return;
				}

				// Up arrow
				if (kb.matches(data, "tui.select.up") || matchesKey(data, "up")) {
					if (cursor.kind === "run") {
						if (visibleCommits.length > 0) {
							cursor = { kind: "commit", index: visibleCommits.length - 1 };
							lastCommitIndex = visibleCommits.length - 1;
						}
					} else if (cursor.index > 0) {
						cursor = { kind: "commit", index: cursor.index - 1 };
						lastCommitIndex = cursor.index;
					} else {
						cursor = { kind: "run" };
					}
					tui.requestRender();
					return;
				}

				// Down arrow
				if (kb.matches(data, "tui.select.down") || matchesKey(data, "down")) {
					if (cursor.kind === "run") {
						if (visibleCommits.length > 0) {
							cursor = { kind: "commit", index: 0 };
							lastCommitIndex = 0;
						}
					} else if (cursor.index < visibleCommits.length - 1) {
						cursor = { kind: "commit", index: cursor.index + 1 };
						lastCommitIndex = cursor.index;
					} else {
						cursor = { kind: "run" };
					}
					tui.requestRender();
					return;
				}

				// Home / End
				if (matchesKey(data, "home")) {
					if (visibleCommits.length > 0) {
						cursor = { kind: "commit", index: 0 };
						lastCommitIndex = 0;
						tui.requestRender();
					}
					return;
				}
				if (matchesKey(data, "end")) {
					cursor = { kind: "run" };
					tui.requestRender();
					return;
				}

				// Filter typing (printable chars, excluding Space which toggles)
				if (isPrintable(data) && data !== " ") {
					filter += data;
					cursor = { kind: "commit", index: 0 };
					lastCommitIndex = 0;
					tui.requestRender();
					return;
				}
			}

			return {
				render,
				handleInput,
				invalidate: () => {},
			};
		});
	});
}
