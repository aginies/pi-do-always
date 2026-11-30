/**
 * Git context for the do-always extension: running git, building the
 * structured TaskContext prompts interpolate, fetching commit-browser pages,
 * and the two context caches (the session-level TTL cache and the per-action
 * snapshot). No Pi dependencies — only node:child_process and tasks.ts.
 */
import { execFile } from "node:child_process";
import {
	COMMIT_BROWSER_MAX,
	parseCommitSubject,
	parseConfigRegexpValueForKey,
	parseGitLogOutput,
	parseStatusPorcelain,
	parseStatusStagedUnstaged,
	type CommitInfo,
	type TaskContext,
} from "./tasks";

/**
 * Run a git command in `cwd` and return its trimmed stdout.
 * Returns undefined on any failure (not a git repo, git not installed,
 * empty repo, …) so callers can fall back to a neutral value.
 * No shell is involved (argument array), so file names cannot inject commands.
 */
function git(cwd: string, args: string[]): Promise<string | undefined> {
	return new Promise((resolve) => {
		// No stdio option: execFile's string-encoding overload doesn't accept
		// it, and stdin/stderr need no special handling here (no input is
		// written; stderr is simply ignored by the callback).
		// maxBuffer well above execFile's 1MB default: a huge repo's
		// `status --porcelain` or a `log --shortstat` page must not overflow
		// and silently resolve undefined.
		execFile(
			"git",
			args,
			{ cwd, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 },
			(error, stdout) => {
				if (error) {
					resolve(undefined);
					return;
				}
				const trimmed = stdout.trim();
				resolve(trimmed === "" ? undefined : trimmed);
			},
		);
	});
}

/**
 * Count changed files (staged, unstaged, untracked) with a single git spawn.
 * Lighter than a full `buildContext` when only the count is needed (chain
 * step summaries). Returns 0 when git is unavailable — the same neutral
 * result `buildContext` yields via its empty file list.
 */
export async function changedFileCount(cwd: string): Promise<number> {
	const porcelain = await git(cwd, ["status", "--porcelain"]);
	return porcelain ? parseStatusPorcelain(porcelain).length : 0;
}

/**
 * Build the structured context for the current directory. Git facts fall back
 * to neutral values when unavailable (non-git dir, no git, empty repo) so
 * default prompts read cleanly in any directory.
 *
 * Collects the git facts the prompts interpolate:
 *  1. rev-parse --is-inside-work-tree → isGitRepo
 *  2. branch --show-current → branch (fallback: rev-parse --abbrev-ref HEAD)
 *  3. log -1 --format="%H %s" → commit hash + subject
 *  4. config --get-regexp "^(user.name|remote.origin.url)$" → user + repo
 *  5. status --porcelain → files + stagedFiles + unstagedFiles
 *  6. diff --shortstat → diffStat
 *
 * Outside a work tree only call 1 runs; inside one, calls 2–6 run in
 * parallel, so wall time is about one spawn.
 */
export async function buildContext(cwd: string): Promise<TaskContext> {
	// Facts both branches need, computed once.
	const date = new Date().toLocaleDateString("en-CA"); // local YYYY-MM-DD
	// The repo name when no remote is configured: the cwd's last path segment.
	const repoFallback = cwd.split(/[\\/]/).filter(Boolean).pop() ?? "unknown";

	// 1. Authoritative check: are we inside a work tree?
	//    rev-parse --is-inside-work-tree outputs "true" when inside a work tree,
	//    and fails (exit != 0) when outside.
	const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
	const isGitRepo = inside === "true";

	// Outside a work tree the remaining facts don't exist; skip the spawns
	// and return the neutral fallbacks directly.
	if (!isGitRepo) {
		return {
			cwd,
			date,
			branch: "unknown",
			lastCommit: "unknown",
			files: [],
			user: "unknown",
			diffStat: "none",
			repo: repoFallback,
			stagedFiles: [],
			unstagedFiles: [],
			selectedCommits: "none",
			isGitRepo: false,
		};
	}

	// 2–6. In a work tree: query branch and the remaining facts in parallel.
	const [branchOut, lastCommitLine, configLine, porcelain, diffStat] = await Promise.all([
		// branch --show-current works on both normal and unborn (empty repo) branches;
		// returns empty on detached HEAD.
		git(cwd, ["branch", "--show-current"]),
		// "%H %s" prints "<hash> <subject>"; the subject may contain spaces.
		git(cwd, ["log", "-1", "--format=%H %s"]),
		// --get-regexp prints "key value" lines; one call covers both keys.
		git(cwd, ["config", "--get-regexp", "^(user\\.name|remote\\.origin\\.url)$"]),
		git(cwd, ["status", "--porcelain"]),
		git(cwd, ["diff", "--shortstat"]),
	]);

	const branch = branchOut || (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) || "unknown";
	const lastCommit = parseCommitSubject(lastCommitLine);
	const user = parseConfigRegexpValueForKey(configLine, "user.name");
	const remoteUrl = parseConfigRegexpValueForKey(configLine, "remote.origin.url");
	const repo = remoteUrl
		? (remoteUrl.replace(/\.git$/, "").split("/").pop() ?? "unknown")
		: repoFallback;

	// status --porcelain gives staged + unstaged in one call.
	// Porcelain v1 lines are "XY <path>" (path starts at index 3); a space
	// in the X column means unstaged, anything else is staged/untracked.
	const { staged: stagedFiles, unstaged: unstagedFiles } = parseStatusStagedUnstaged(porcelain ?? "");

	return {
		cwd,
		date,
		branch,
		lastCommit,
		files: parseStatusPorcelain(porcelain ?? ""),
		user: user ?? "unknown",
		diffStat: diffStat ?? "none",
		repo,
		stagedFiles,
		unstagedFiles,
		selectedCommits: "none",
		isGitRepo,
	};
}

/**
 * Fetch a page of commits from git with lightweight stats via a single log call.
 * Fetches pageSize + 1 commits to determine if more commits are available.
 */
export async function fetchCommitsPage(
	cwd: string,
	page = 0,
	pageSize = COMMIT_BROWSER_MAX,
): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
	const countToFetch = pageSize + 1;
	const skip = page * pageSize;
	const format = "COMMIT%x09%H%x09%h%x09%s%x09%ad%x09%an";
	const logOutput = await git(cwd, [
		"log",
		"-n",
		`${countToFetch}`,
		`--skip=${skip}`,
		`--format=${format}`,
		"--shortstat",
		"--date=short",
	]);
	if (!logOutput) {
		return { commits: [], hasMore: false };
	}

	const allParsed = parseGitLogOutput(logOutput);
	const hasMore = allParsed.length > pageSize;
	const commits = hasMore ? allParsed.slice(0, pageSize) : allParsed;
	return { commits, hasMore };
}

/** Session-level TTL for the git context cache: the repo rarely changes. */
const CONTEXT_TTL_MS = 5_000;

/**
 * Extension-level git context cache, keyed by cwd with a short TTL:
 * buildContext spawns git, and the repo rarely changes between actions,
 * so the session_start precompute feeds the first /do-always and
 * repeated invocations within the window reuse the same context.
 * Invalidated on agent_end (the agent may have changed the repo); a
 * running chain keeps its own per-action snapshot (createSnapshotCache),
 * so its steps reuse one context across the run.
 */
export function createTtlContextCache() {
	let cache: { cwd: string; at: number; ctx: TaskContext } | null = null;
	return {
		async get(cwd: string): Promise<TaskContext> {
			if (cache && cache.cwd === cwd && Date.now() - cache.at < CONTEXT_TTL_MS) {
				return cache.ctx;
			}
			const ctx = await buildContext(cwd);
			cache = { cwd, at: Date.now(), ctx };
			return ctx;
		},
		invalidate(): void {
			cache = null;
		},
	};
}

/**
 * Per-action context cache: the first build consults the extension-level
 * TTL cache (passed in), and later builds within the same action reuse
 * that snapshot — what the user saw in the preview is what gets injected.
 * Created fresh at each action entry point (runDoAlways, runChain).
 */
export function createSnapshotCache(getContext: (cwd: string) => Promise<TaskContext>) {
	let cached: { cwd: string; ctx: TaskContext } | null = null;
	return {
		async get(cwd: string): Promise<TaskContext> {
			if (cached && cached.cwd === cwd) return cached.ctx;
			cached = { cwd, ctx: await getContext(cwd) };
			return cached.ctx;
		},
	};
}

export type SnapshotCache = ReturnType<typeof createSnapshotCache>;
