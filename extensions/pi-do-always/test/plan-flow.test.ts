// Regression tests for the plan-questionnaire RUN FLOW (the event state
// machine in index.ts), not just the parser: an auto-run Plan task must reach a
// questionnaire even when its own run was interrupted, a stray plan fence must
// never be attributed to a task that does not owe one, and an ordinary turn
// that ENDS with a real proposal must still reach a questionnaire (ad-hoc).
//
// The pi runtime is stubbed: the extension boots against a fake `pi`, events
// are emitted by hand, and `ui.custom` (the questionnaire overlay) is recorded
// and driven with real key sequences instead of rendered. A throwaway agent dir
// keeps config resolution off the developer's own ~/.pi.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import doAlwaysExtension from "../index";

/** Minimal message/event shapes for the stub (structural — no pi internals). */
type Part = { type: string; text?: string };
type Msg = { role: string; content: Part[]; stopReason?: string };
type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
/** The questionnaire component the extension hands back from ui.custom. */
type Overlay = { handleInput?: (data: string) => void };

interface Harness {
	emit(event: string, payload?: Record<string, unknown>): Promise<void>;
	messageEnd(message: Msg): Promise<Msg>;
	start(): Promise<void>;
	command(args: string): Promise<void>;
	turn(messages: Msg[]): Promise<void>;
	questionnaireOpened(): boolean;
	/** Answer the open questionnaire the way the TUI keys would. */
	answer(kind: "confirm" | "withdraw"): Promise<void>;
	sent(): string[];
	notes(): string[];
	settle(): Promise<void>;
}

/** Boot the extension against a stub runtime with `tasks` as the global config. */
function harness(tasks: unknown[], config: Record<string, unknown> = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pi-do-always-test-"));
	writeFileSync(join(dir, "do-always.json"), JSON.stringify({ ...config, tasks }));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;

	const handlers: Record<string, Handler[]> = {};
	const sent: string[] = [];
	const notes: string[] = [];
	const answers: unknown[] = [];
	let overlay: Overlay | null = null;
	let overlayOpened = false;
	let command: ((args: string, ctx: Record<string, unknown>) => Promise<void>) | null = null;

	const ctx: Record<string, unknown> = {
		mode: "tui",
		cwd: dir,
		ui: {
			notify: (msg: string) => notes.push(msg.split("\n")[0]),
			// pi's contract: the factory gets (tui, theme, keybindings, done)
			// and returns the component; the component calls `done` on the
			// user's final keystroke. `done` is recorded, so driving the
			// component's real input handler answers the questionnaire exactly
			// as the TUI would.
			custom: (
				factory: (
					tui: unknown,
					theme: unknown,
					kb: unknown,
					done: (r: unknown) => void,
				) => unknown,
			) => {
				overlayOpened = true;
				const theme = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s };
				const tui = { requestRender() {}, terminal: { columns: 80, rows: 24 } };
				const created = factory(tui, theme, { matches: () => false }, (r: unknown) => answers.push(r)) as Overlay;
				overlay = created;
				// Select everything, jump to the pinned Confirm row, press Enter.
				// (Withdraw: Esc.)
				(created as Overlay & { __answer?: (kind: string) => void }).__answer = (kind: string) => {
					if (kind === "withdraw") created.handleInput?.("\x1b");
					else {
						created.handleInput?.("a");
						created.handleInput?.("\x1b[F");
						created.handleInput?.("\r");
					}
				};
			},
			select: async () => undefined,
			confirm: async () => false,
			input: async () => undefined,
			setWidget: () => {},
			setStatus: () => {},
			setEditorText: () => {},
			getEditorText: () => "",
		},
	};

	const pi = {
		on: (event: string, h: Handler) => {
			(handlers[event] ??= []).push(h);
		},
		off: () => {},
		sendUserMessage: (text: string) => {
			sent.push(text);
		},
		sendMessage: () => {},
		registerCommand: (
			name: string,
			def: { handler: (args: string, c: Record<string, unknown>) => Promise<void> },
		) => {
			if (name === "do-always") command = def.handler;
		},
		registerShortcut: () => {},
		registerTool: () => {},
	};

	doAlwaysExtension(pi as never);

	process.on("exit", () => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(dir, { recursive: true, force: true });
	});

	const h: Harness = {
		async emit(event, payload = {}) {
			for (const handler of handlers[event] ?? []) await handler(payload, ctx);
		},
		async messageEnd(message) {
			let current = message;
			for (const handler of handlers["message_end"] ?? []) {
				const res = (await handler({ type: "message_end", message: current }, ctx)) as
					| { message?: Msg }
					| undefined;
				if (res?.message) {
					// The runtime applies a message_end replacement IN PLACE (the
					// transcript and later turns see the replacement), so the
					// caller's message object must reflect it — copy the fields back.
					Object.keys(message).forEach((k) => delete message[k as keyof Msg]);
					Object.assign(message, res.message);
					current = message;
				}
			}
			return current;
		},
		async start() {
			await h.emit("session_start", { reason: "new" });
		},
		async command(args) {
			await command?.(args, ctx);
		},
		async turn(messages) {
			await h.emit("agent_start");
			for (const m of messages) await h.messageEnd(m);
			await h.emit("agent_end", { messages });
			await h.emit("agent_settled", { aborted: messages.some((m) => m.stopReason === "aborted") });
			await h.settle();
		},
		questionnaireOpened: () => overlayOpened,
		async answer(kind) {
			(overlay as (Overlay & { __answer?: (k: string) => void }) | null)?.__answer?.(kind);
			await h.settle();
		},
		sent: () => sent,
		notes: () => notes,
		settle: () => new Promise((r) => setTimeout(r, 20)),
	};
	return h;
}

const FENCE = "```";
/** An assistant reply ending with a well-formed plan block. */
function planReply(marker: string): Msg {
	return {
		role: "assistant",
		content: [
			{
				type: "text",
				text:
					`Review ${marker} done.\n\n${FENCE}plan\n` +
					JSON.stringify({
						summary: `plan ${marker}`,
						tiers: [{ id: "P0", label: "Critical", items: [{ title: `fix ${marker}`, detail: "a.ts:1" }] }],
					}) +
					`\n${FENCE}\n`,
			},
		],
		stopReason: "stop",
	};
}
/** A plain assistant reply (no plan block). */
function textReply(text: string, stopReason = "stop"): Msg {
	return { role: "assistant", content: [{ type: "text", text }], stopReason };
}
const hasFence = (msg: Msg) => String(msg.content[0]?.text ?? "").includes(FENCE + "plan");
/** The proposal name an execution prompt was built for ("" when none was sent). */
function executedFor(h: Harness): string {
	const prompt = h.sent().find((s) => s.startsWith("Execute the following action items"));
	return prompt?.match(/from the "([^"]+)" plan proposal/)?.[1] ?? "";
}

const PLAN_TASK = { name: "Flow Plan", category: "Plan", prompt: "Review and propose a plan." };
const PLAIN_TASK = { name: "Flow Build", category: "Do", prompt: "Build it." };

test("completed Plan auto-run offers the questionnaire and strips the fence", async () => {
	const h = harness([PLAN_TASK]);
	await h.start();
	await h.command("flow plan");
	const reply = await h.messageEnd(planReply("A"));
	await h.emit("agent_end", { messages: [reply] });
	await h.emit("agent_settled", { aborted: false });
	await h.settle();
	assert.equal(h.questionnaireOpened(), true, "questionnaire should open");
	assert.equal(hasFence(reply), false, "the plan fence should be stripped from the transcript");
});

test("interrupted Plan auto-run still offers it on the follow-up turn", async () => {
	// The failure mode this guards: the auto-run is aborted (Esc, or a provider
	// error) before it answers, the user types "continue", and THAT reply
	// carries the plan block. While the follow-up was untracked the block was
	// neither captured nor stripped — no questionnaire, raw JSON on screen.
	const h = harness([PLAN_TASK]);
	await h.start();
	await h.command("flow plan");
	await h.turn([textReply("interrupted", "aborted")]);
	assert.equal(h.questionnaireOpened(), false, "the aborted run has nothing to offer");
	assert.ok(h.notes().some((n) => n.includes("Flow Plan")), "the abort is reported");

	const reply = planReply("after-continue");
	await h.turn([reply]);
	assert.equal(h.questionnaireOpened(), true, "the follow-up turn's plan block opens the questionnaire");
	assert.equal(hasFence(reply), false, "and its fence is stripped from the transcript");
});

test("Plan run aborted AFTER emitting the block still offers it", async () => {
	const h = harness([PLAN_TASK]);
	await h.start();
	await h.command("flow plan");
	const reply = await h.messageEnd(planReply("mid"));
	await h.emit("agent_end", { messages: [textReply("then cut off", "aborted")] });
	await h.emit("agent_settled", { aborted: true });
	await h.settle();
	assert.equal(h.questionnaireOpened(), true, "the captured block is not dropped with the aborted run");
	assert.equal(hasFence(reply), false, "its fence is stripped");
});

test("a completed follow-up with no plan block drops the expectation", async () => {
	const h = harness([PLAN_TASK]);
	await h.start();
	await h.command("flow plan");
	await h.turn([textReply("interrupted", "aborted")]);
	// The user's next turn is unrelated and finishes without a block: the Plan
	// debt is discharged, so a plan fence two turns later is not attributed to
	// "Flow Plan" (it is still offered, as an ad-hoc proposal — see below).
	await h.turn([textReply("unrelated answer")]);
	await h.turn([planReply("stray")]);
	assert.equal(h.questionnaireOpened(), true, "a trailing proposal is still offered");
	await h.answer("confirm");
	assert.equal(executedFor(h), "Ad-hoc plan", "but NOT as the lapsed Plan task's proposal");
});

test("an interrupted non-Plan auto-run never captures a later fence", async () => {
	const h = harness([PLAIN_TASK]);
	await h.start();
	await h.command("flow build");
	await h.turn([textReply("interrupted", "aborted")]);
	const reply = planReply("stray");
	await h.turn([reply]);
	// A Do task owes no plan block, so the fence is never attributed to it —
	// but it IS a real proposal, so the ad-hoc path picks it up.
	assert.equal(h.questionnaireOpened(), true, "the trailing proposal opens the questionnaire");
	assert.equal(hasFence(reply), false, "and its fence is stripped from the transcript");
	await h.answer("confirm");
	assert.equal(executedFor(h), "Ad-hoc plan", "never attributed to the Do task");
});

test("session_start clears a pending Plan follow-up", async () => {
	const h = harness([PLAN_TASK]);
	await h.start();
	await h.command("flow plan");
	await h.turn([textReply("interrupted", "aborted")]);
	await h.start(); // a new session
	await h.turn([planReply("stale")]);
	await h.answer("confirm");
	assert.equal(executedFor(h), "Ad-hoc plan", "the previous session's debt does not carry over");
});

test("an ordinary turn ending with a plan block opens the ad-hoc questionnaire", async () => {
	// The failure seen in the wild: no do-always task ran at all — the model
	// imitated the plan-block instruction still visible in the conversation
	// context and ended a plain reply with a real proposal. The raw JSON stayed
	// in the transcript and there was no way to act on it.
	const h = harness([PLAN_TASK]);
	await h.start();
	const reply = planReply("adhoc");
	await h.turn([reply]);
	assert.equal(h.questionnaireOpened(), true, "the trailing proposal opens the questionnaire");
	assert.equal(hasFence(reply), false, "and its fence is stripped from the transcript");
	await h.answer("confirm");
	assert.equal(executedFor(h), "Ad-hoc plan");
	assert.ok(h.sent().some((s) => s.includes("fix adhoc")), "the item is executable");
});

test("a plan block quoted mid-reply is left alone", async () => {
	// The narrow gate: only a block the reply ENDS with is a proposal. A fence
	// followed by more prose is content (documentation, an example) and must
	// survive untouched.
	const h = harness([PLAN_TASK]);
	await h.start();
	const body = JSON.stringify({
		summary: "quoted",
		tiers: [{ id: "P0", label: "Critical", items: [{ title: "quoted item" }] }],
	});
	const reply = textReply(
		`Here is an example:\n\n${FENCE}plan\n${body}\n${FENCE}\n\nNote the tier ids.`,
	);
	await h.turn([reply]);
	assert.equal(h.questionnaireOpened(), false, "a mid-reply fence opens nothing");
	assert.equal(hasFence(reply), true, "and stays in the transcript");
});

test("anyPlan:false leaves an ordinary turn's plan block untouched", async () => {
	const h = harness([PLAN_TASK], { anyPlan: false });
	await h.start();
	const reply = planReply("off");
	await h.turn([reply]);
	assert.equal(h.questionnaireOpened(), false, "the ad-hoc path is disabled");
	assert.equal(hasFence(reply), true, "and the block is left in the transcript");
});

test("a malformed trailing plan block in an ordinary turn is left alone", async () => {
	// No nudge and no strip for an ad-hoc block: nothing was owed, so a broken
	// fence is the reply's content, not a contract violation.
	const h = harness([PLAN_TASK]);
	await h.start();
	const reply = textReply(`Plan:\n\n${FENCE}plan\n{"summary":"x","tiers":[{oops\n${FENCE}\n`);
	await h.turn([reply]);
	assert.equal(h.questionnaireOpened(), false, "an unparseable block opens nothing");
	assert.equal(hasFence(reply), true, "and is not stripped");
	assert.ok(!h.sent().length, "nothing is sent");
});

test("confirming the questionnaire sends the execution prompt", async () => {
	const h = harness([PLAN_TASK]);
	await h.start();
	await h.command("flow plan");
	await h.turn([planReply("exec")]);
	assert.equal(h.questionnaireOpened(), true);
	await h.answer("confirm");
	assert.ok(
		h.sent().some((s) => s.startsWith("Execute the following action items")),
		"the confirmed selection is sent as an execution follow-up",
	);
});

test("withdrawing the questionnaire sends nothing", async () => {
	const h = harness([PLAN_TASK]);
	await h.start();
	await h.command("flow plan");
	await h.turn([planReply("quit")]);
	await h.answer("withdraw");
	assert.ok(
		!h.sent().some((s) => s.startsWith("Execute the following action items")),
		"a withdrawal sends no execution prompt",
	);
});

test("a plan block with a stray closing brace still opens the questionnaire", async () => {
	// The failure seen in the wild: the agent closed a tier with `}]}},`
	// instead of `}]},`. The block used to be reported as "not valid JSON" —
	// no questionnaire, and the raw JSON left in the transcript.
	const h = harness([PLAN_TASK]);
	await h.start();
	await h.command("flow plan");

	const strayBrace =
		'{"summary":"S","tiers":[' +
		'{"id":"P0","label":"Critical","items":[{"title":"t0","detail":"d0"}]}},' +
		'{"id":"P1","label":"High","items":[{"title":"t1"}]}]}';
	const reply: Msg = {
		role: "assistant",
		content: [{ type: "text", text: "Review done.\n\n" + FENCE + "plan\n" + strayBrace + "\n" + FENCE + "\n" }],
		stopReason: "stop",
	};

	await h.turn([reply]);
	assert.equal(h.questionnaireOpened(), true, "the repaired block must open the questionnaire");
	assert.equal(hasFence(reply), false, "and its fence is stripped from the transcript");
	assert.ok(
		!h.notes().some((n) => n.includes("not valid JSON")),
		"no malformed-JSON warning for a repairable block",
	);

	await h.answer("confirm");
	assert.ok(
		h.sent().some((s) => s.includes("t1")),
		"the tier AFTER the stray brace is still selectable and sent",
	);
});

// ── Tracked auto-runs are never re-captured as ad-hoc ────────────────────────
//
// A reply that belongs to an armed auto-run is served by that run's own summary
// at agent_end, which returns before the ad-hoc branch — so capturing it there
// would strip a block that is then dropped, losing the proposal without ever
// offering it. Run modes make this reachable on purpose: switching a Plan task
// out of plan mode (ctrl+p → run) leaves the task tracked but expecting no block.

test("a tracked auto-run's reply is never captured as ad-hoc", async () => {
	const h = harness([{ ...PLAIN_TASK, autoRun: true }]);
	await h.start();
	await h.command("flow build");
	assert.equal(h.sent().length, 1, "the auto-run was sent");
	const reply = planReply("auto-run-tail");
	await h.turn([reply]);
	assert.equal(h.questionnaireOpened(), false, "no ad-hoc questionnaire for a tracked run");
	assert.equal(hasFence(reply), true, "and its fence stays in the transcript");
	assert.ok(h.notes().some((n) => n.includes("Flow Build")), "the run's own summary is posted");
});
