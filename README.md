# pi-do-always

A [Pi](https://github.com/earendil-works/pi) extension that gives you a `/do-always` command for your
repeated "do the usual" prompts.

Type `/do-always` → a numbered list of tasks appears, grouped by category → press a number,
type to filter, scroll or click, or navigate with arrows + Enter → the task's prompt is
**filled into the input editor**. Review it, tweak it, press Enter to run. Tasks marked `⚡`
(the `Plan` category by default) auto-run on selection instead — see `autoRun` below, and
[Run modes](#run-modes) for switching a task's mode with `ctrl+p`.


![do-always — the numbered task selector](pi.image.png)

## Install

Install it from npm as a Pi package, which loads the bundled `index.ts` (and its `tasks.ts`) without
managing symlinks:

```bash
pi install npm:pi-do-always
```

Manage it with `pi list` (to see installed sources) and `pi remove <source>` using the same
source you installed with (e.g. `pi remove npm:pi-do-always`).

Alternatively, you can install from the git repo or symlink a local checkout for development:

```bash
ln -s "$PWD" ~/.pi/agent/extensions/do-always   # uninstall with: rm that symlink
```

For development you can also load it explicitly: `npm run dev` (runs `pi --extension ./extensions/pi-do-always/index.ts`).

## Usage

|Command|What it does|
|---|---|
|`/do-always` or the shortcut key (default `F4`)|Show the numbered task selector|
|`/do-always 2`|Fill the prompt for task #2 directly|
|`/do-always review changes`|Fill the prompt for the task named `review changes` (task names autocomplete after `/do-always`)|
|`/do-always list`|Print the task list|
|`/do-always list-details`|Show the full rendered prompt text each task will inject|
|`/do-always replan`|Re-open the plan questionnaire for the last offered proposal (e.g. after an accidental Esc)|
|`/do-always mode`|List every visible task's run mode (`plan` / `run` / `fill`)|
|`/do-always mode <task> [plan\|run\|fill\|default]`|Set — or with no mode, cycle — how a task runs for this session (the CLI twin of the selector's `ctrl+p`)|
|`/do-always chain`|List the saved chains (the config's `chains` object)|
|`/do-always chain <name>`|Run a saved chain — also works in non-TUI modes|
|`/do-always task <name\|number>`|Run a task by name, bypassing the subcommand keywords (for a task named `list`, `mode`, …)|
|`/do-always questionnaire`|Toggle the plan questionnaire on/off for the rest of the session (all tasks)|

The subcommand keywords (`list`, `list-details`, `replan`, `questionnaire`, `mode`, `chain`,
`testplan`, `task`) are matched **before** task names, so a task or alias spelled exactly like
one is shadowed — `/do-always list` lists. That collision is reported when the config loads,
and `/do-always task <name>` always reaches the task. Double quotes keep a multi-word name in
one piece where an argument would otherwise be read as two (`/do-always mode "Review run"`
cycles that task instead of looking for a task named `Review` in mode `run`).

The selector supports direct number-pick (1-9), live type-to-filter, arrow/Enter navigation,
mouse-wheel scrolling, and click-to-select. The quick number-pick covers keys 1-9 only: rows
numbered 10 and above (shown with two digits) need arrow/Enter or a click — while
`/do-always <n>` on the command line accepts any number. While a filter is active, typed digits refine the
filter instead of picking by number; clear the filter (backspace) to use number-pick again.
Pause on a task for two seconds and its full prompt is previewed below the list, so you can
see exactly what will be injected before running it; moving the selection or typing hides it
and restarts the delay. For Plan tasks the plan-block instruction that is prepended to the
injected prompt is named in a one-line note instead of shown in full. A task marked `⚡` runs immediately on selection (its prompt is sent,
not filled): the `Plan` category does this by default, and any task can opt in or out via the
`autoRun` field.

In non-interactive modes (no TUI) there is no editor to fill, so the selected prompt is sent
as a user message instead.

## Run modes

Every task runs in one of three **modes**. The row marker shows it, and the footer names it
for the row under the cursor (`ctrl+p ⚡ plan`):

|Marker|Mode|On selection|
|---|---|---|
|`⚡`|`plan`|the prompt is sent with the plan-block instruction prepended; the reply opens the [plan questionnaire](#plan-questionnaire)|
|`▶`|`run`|the prompt is sent as-is — no plan block, no questionnaire, just the plain summary notification|
|—|`fill`|nothing is sent: the prompt is filled into the editor, you review/edit it and press Enter|

The default is derived from the config exactly as before: a `Plan`-category task with the
questionnaire enabled and `autoRun` on is `plan`, any other auto-run task is `run`, and
everything else is `fill`.

To make a mode permanent, set it on the task itself: `"mode": "fill"` in `do-always.json`.
The field wins over the derived default (and over `autoRun` / `questionnaire`), so it is the
one place to spell a task's mode; `/do-always mode` shows where each task's mode comes from
(`(set in this session)` / `(config `mode`)` / nothing for the derived default).

Press **`ctrl+p`** with the cursor on a task row (in either column) to cycle
`fill → run → plan` **for the rest of the session** — so one press on a Plan task turns its
plan mode off and the prompt lands in the editor instead. Nothing is written to any config
file; to keep a mode permanently, set the task's `mode` field.

The same control from the command line (useful in non-TUI modes, where there is no selector):

```text
/do-always mode                     # list every visible task's effective mode (and its source)
/do-always mode review changes      # cycle that task: fill → run → plan
/do-always mode cleanup fill        # set it (aliases: on = plan, off/editor = fill)
/do-always mode cleanup default     # drop the session override, back to the config value
/do-always mode "Review run"        # quote a name whose last word would read as a mode
```

The listing says where each mode comes from — `(config `mode`)` for a task that sets the
field, `(set in this session)` for a `ctrl+p` / `/do-always mode` override, and no note for
the default derived from `category` / `autoRun` / `questionnaire`.

A session override applies everywhere the task can start: the selector (number-pick, Enter,
click), `/do-always <n|name>`, a chain's first step (`fill` → step 1 waits in the editor),
and the commit-picker run. It can also switch plan mode *on* for a task that is not in the
`Plan` category. `/do-always questionnaire` remains the global switch: it changes the default
for every task that has no override of its own.

## Chains

Run several tasks in a row as a **chain**. The selector shows an `ORDER` column; tasks in
the chain get a `[n]` marker in execution order, and a pinned row at the bottom of the
list runs the chain.

Building a chain in the selector:

- **Enter on a task row** runs just that task (the classic pick — the cursor starts in
  the task column).
- **→** moves the cursor to the ORDER column on the same row, where **Enter** toggles
  that task's chain membership (`·` → `[n]` → `·`). **←** goes back to the task column.
- **↑ / ↓** move the cursor in either column. The cursor is a **►** marker in the
  theme's accent color: in the left gutter in the task column, in the ORDER cell in
  the order column (plus a row highlight where your theme makes it visible). From the
  last task row, **↓** lands on the pinned Run row (and **↑** back).
- **Enter on the `Run the chain (n)` row** — or a mouse click on it — runs the chain.
  The row is dimmed while the chain is empty. The ► marker appears on it only
  while the cursor is on the row (as on task rows).
- **Backspace** (with no filter typed) undoes the last add; **ctrl+u** clears the whole
  chain; **Esc** cancels and discards it.
- Clicking an ORDER cell toggles the task's chain membership.
- The classic fast paths are unchanged: **1-9** runs a task immediately, and clicking a
  task row runs it — both close the selector and discard the chain.

Chains are capped at 8 tasks. Reordering is done by removing a task and re-adding it. On narrow terminals the ORDER
column is dropped and the chain is shown on its own line below the list (keyboard
chaining still works).

### Saved chains

A chain you build often does not have to be rebuilt: the config's `chains` object saves it
under a name, and `/do-always chain <name>` runs it — which is also the only way to run a
chain in a non-TUI mode, where there is no selector to build one in.

```json
{
  "tasks": [ … ],
  "chains": {
    "ship": ["Build", "Tests", "Commit"],
    "review": ["Review changes"]
  }
}
```

`/do-always chain` lists them with their steps in order (`1. ship — ▶Build → ▶Tests → Commit`),
and the names autocomplete after `/do-always chain `. Names are matched case-insensitively and
steps resolve by task name *or alias*. A saved chain goes through the same runner as the
selector's chain row, so everything below applies to it unchanged: guards, one chain at a
time, the status widget, the report file, and a `fill`-mode step 1 waiting in the editor.

Rules: steps are deduplicated (a repeated name is a mistake, not a loop), a chain longer than
the 8-task cap is refused with a warning, a chain naming a task that does not exist is refused
outright and says which step (the runner would otherwise drop it silently and run a shorter
chain), and the project file's chain replaces the global one with the same name.

Running a chain sends each step as its own turn, strictly one after another — the next
step starts only after the previous run has fully finished. Before anything is sent,
every step's guards are checked against the current state (fail fast: the first blocked
step is reported and the chain doesn't start). All steps share the prompt context
captured when the chain started, so each step's placeholders and guards see the tree as
it was at that point. An aborted step (Esc), a step that errors, or a step whose send
fails to start stops the chain; steps already run are kept.

If the first task of a chain is a fill task (no `⚡`) in the TUI, step 1 is put in the
editor and the rest of the chain starts automatically once you press Enter and that run
finishes.

While a chain is running, a **status widget** is shown below the prompt: the chain's
tasks with a marker per step and a `(n/N)` progress count — the step the chain is
currently at.

```
  ⛓ do-always (2/4)
  ✓ Review changes
  ▶ Build
  ○ Test
  ○ Deploy
```

Markers: `✓` completed, `▶` running (or waiting for your Enter on a fill-first step 1),
`○` pending, `✗` errored / failed to start, `⊘` aborted, `–` skipped because its guards
no longer hold. With `"markers": "ascii"` they become `x`, `>`, `o`, `!`, `/`, `-` — see
[Markers](#markers). The widget is removed when the chain completes; if the chain stops early
it stays below the prompt as a trace of where it stopped (until your next prompt or a new
session). Starting a second chain while
one is running is refused — wait for it to finish or abort the current step with Esc.

Every chain run also writes a **report file** in the project root —
`do-always-report-tasks-YYYY-MM-DD-HHMM.md` (e.g. `do-always-report-tasks-2025-01-15-1432.md`) —
so earlier steps' results are not lost when later steps' output scrolls them off screen.
Each step appends a section as it finishes (the step's final assistant message, with its
outcome and run time), so the file is complete even if the session dies mid-chain; a
footer with the overall summary is appended when the chain ends, and the completion
notification carries the file's path. A run that produces nothing worth keeping (no
completed step and no step result text — e.g. step 1 errors before any output) leaves no
file behind. Set `"report": false` in the config to disable
it (the project file's value wins over the global one). See [Report file](#report-file).

**Inline report.** When a chain completes fully (all steps done), the full Markdown
report opens in an editor view so you can read the results without opening the file —
press Esc to dismiss it. Nothing is persisted to the session: the report lives only in
that view and in the report file on disk. A run that stops early (aborted, errored, or
skipped steps) does not show the inline report — only the status trace widget below
the prompt.

## Commit browser

Two built-in tasks open the date-grouped commit browser (pages of 20, type to
filter, Space/Enter to select, ←/→ to page):

- **Browse commits** (category `Browse`, only shown inside a git repo) — the
  generic entry: select commits, then confirm on the `do on the commits
  (n commits)` row to pick which task runs on them — a picker lists your
  visible `Plan` tasks, except those marked `notForCommits: true` (the
  built-in Review changes, Review code, and Propose features — they operate
  on the working tree or the whole project, not on a set of commits). The
  chosen task's prompt is sent as a single turn (not a chain) with the
  selection injected.
- **Review commits** (category `Plan`, hidden from the selector) — offered in
  the picker after a selection; the review runs directly on the selected
  commits (its prompt consumes the selection). Still resolvable by name:
  `/do-always review commits` opens the browser as before.

The selection is injected into the chosen task's prompt: a prompt that
references `{{selected_commits}}` gets the numbered commit detail block
substituted in; any other prompt gets the block appended under
`Selected commits:`. In non-interactive modes (no TUI) the browser is skipped:
the latest commit is selected and the first eligible `Plan` task (not
`notForCommits`) whose guards pass runs on it.

## Plan questionnaire

![do-always — the plan questionnaire](plan_proposal.png)

Auto-run `Plan` tasks (⚡) are asked to end their reply with a
machine-readable `plan` block: a one-line summary plus the proposed action
items grouped into priority tiers (`P0`, `P1`, …). When the run settles, the
reply is parsed and — if a plan block is present — a **questionnaire** opens
in the TUI. The block is the data channel, but by default it is hidden: as
soon as the reply is finalized, the extension strips the block from the
transcript in the TUI (the prose around it is the human-facing summary), so
the conversation stays clean — the questionnaire still works, because the
raw text is captured before the strip. In non-TUI modes the block stays in
the transcript, so the model can resolve the item-number replies the
notification offers. Set `hidePlan` to `false` (per task or
globally) to keep the block visible. The execution run started by a
questionnaire confirm is covered too: its prompt tells the model not to
emit a `plan` block, and any imitated fence is stripped from its reply as
well (TUI only, same `hidePlan` setting) — no raw JSON lingers after the
flow completes. With the questionnaire disabled the
block is not requested at all:

```
  Plan proposal — Review changes
  2 critical bugs, 3 cleanups

  [·] P0 — Critical (0/2)
  ·  Fix null deref in parse()
  ·  Validate input length
  [◐] P1 — Important (1/3)
  ✓  Remove unused imports
  ·  Drop dead config flag
  ·  Tighten error message

  ─────────────────────────────
  Confirm (1/5)
  space/⏎ toggle  •  a all  •  ctrl+u clear  •  e note  •  ⏎ confirm  •  esc withdraw
```

- **↑/↓** (wrapping), **Home/End** move the cursor; **Space** or **Enter**
  toggles the row under the cursor — a tier row toggles the whole tier
  (`·` none → `◐` partial → `✓` all), an item row toggles just that item.
- **a** (or **Ctrl+A**) selects everything; **Ctrl+U** clears the selection.
- **e** on an item row opens a note editor for that item (Enter saves, Esc
  cancels). The note is shown on the row (`✎ …`) and appended to that item
  in the execution prompt — a way to steer an item without retyping it.
- Long plans scroll: the list shows 12 rows at a time and the window follows
  the cursor (**↑/↓**, **Home/End**, or the mouse wheel); a `(n/N)` marker
  shows the position. The `Confirm` row stays pinned.
- **Enter** (or a mouse click) on the pinned `Confirm (n/N)` row sends the
  selection as a single follow-up turn: the agent executes exactly the
  selected items, in tier order, and nothing else. **Esc** withdraws —
  nothing is sent and the proposal is kept in memory; re-open it with
  `/do-always replan` (an accidental Esc is cheap to undo).
- Mouse: clicking a tier/item row toggles it; clicking the Confirm row
  confirms.

Nothing is preselected. A Plan run that finds nothing to do replies with an
empty tier list, and you just get the usual one-line summary. If the reply
has no parseable `plan` block, the extension first sends **one nudge
follow-up** asking the agent to emit the block (the findings are fresh in
context, so this is a short, reliable turn) — the nudge run's reply goes
through the same capture → parse → questionnaire flow. A second miss (or a
nudge that is disabled by `planNudge`, or a non-interactive mode such as
print) falls back to the plain summary notification — and when a
questionnaire was expected, the notification says why (no plan block in the
reply, or the block is not valid JSON), so a fallback is never a silent
mystery. An interrupted Plan run (**Esc**, a provider error) does not lose
the proposal: the task stays *owed* a plan block, so the turn that finishes
the work — typically your own "continue" — is captured, stripped and offered
exactly like the auto-run's own reply (the debt is dropped as soon as a
completed turn answers without a block, so an unrelated later reply is never
hijacked). In non-TUI modes a parseable proposal is listed as a
notification instead, so you can reply with the item numbers to execute.
That reply is interpreted by the model, not by the extension: no code parses
item numbers — it works because the raw plan block stays in the transcript
in non-TUI modes (`hidePlan` never strips it there), so the model can map
your numbers back to the items. The
questionnaire is offered only on the single auto-run path (selector pick,
`/do-always <n>`, commit picker) — chain steps never get it. A task in `run` or
`fill` mode (`ctrl+p`, `/do-always mode`, or `questionnaire: false`) never asks
for a block, so it never offers one — see [Run modes](#run-modes).

A plan block does not have to come from a Plan task to be actionable: the
plan-block instruction stays visible in the conversation context, so models
imitate it and end an **ordinary** reply with a real proposal. Such a reply is
captured the same way (raw text kept for the parser, fence stripped from the
transcript per `hidePlan`) and opens the questionnaire under the name
`Ad-hoc plan`. The gate is deliberately narrow — the block must be the very
last thing in the reply and must parse to at least one action item — so a plan
fence quoted mid-reply as documentation or an example is left alone, and a
reply that goes on after the block is not hijacked. Set `anyPlan` to `false`
to restrict proposals to Plan tasks only.

## Tasks configuration

Tasks are read from JSON files (an array of tasks, or the object form `{"tasks": [...], "shortcut": "f4"}`):

|File|Scope|
|---|---|
|`~/.pi/agent/do-always.json`|Global (all projects)|
|`<project>/.pi/do-always.json`|Project-local; overrides global tasks with the same `name`|

If neither file exists, the built-in defaults (Review changes, Review code, Cleanup, Security, Performance, Propose features, Review commits, Browse commits, Build, Tests, Readme, Release, Commit) are used.

### Schema

The package ships a JSON Schema for the config —
[`do-always.schema.json`](./extensions/pi-do-always/do-always.schema.json) — so an editor can
complete and validate `do-always.json` as you write it. Reference it with a `$schema` key, which
the runtime accepts and ignores (the object form only; a bare array has nowhere to put it):

```json
{
  "$schema": "https://raw.githubusercontent.com/aginies/pi-do-always/master/extensions/pi-do-always/do-always.schema.json",
  "tasks": [ … ]
}
```

To stay offline, point at the installed copy instead —
`~/.pi/agent/npm/node_modules/pi-do-always/extensions/pi-do-always/do-always.schema.json`
(`pi list` shows where a package lives).

The schema is deliberately **stricter than the runtime**: a key the parser does not read is
ignored silently when the config loads, while the schema rejects it (`additionalProperties:
false`), so a typo surfaces in the editor instead of quietly doing nothing. Invalid *values*
for known fields warn at load time in both cases. `test/schema.test.ts` fails the build if the
schema and the parser drift apart in either direction.
This repo ships a sample in [`do-always.json`](./extensions/pi-do-always/do-always.json) — copy it to one of the
locations above to make it your own:

```json
[
  {
    "name": "review",
    "category": "Plan",
    "description": "Review code and double-check changes",
    "prompt": "Review the changes on branch {{branch}} ({{files_changed_count}} changed files: {{files_changed}}). Last commit: {{last_commit}}. Check `git status` and `git diff` ..."
  }
]
```

Fields:

- `name` (required) — short unique id, used for `/do-always <name>`
- `aliases` (optional) — an array of short names that also resolve to this task on the command line. Each alias is case-insensitive and is tried before the task's own name, so `/do-always r` can stand in for `/do-always review`. An invalid value (not an array of strings) is ignored with a warning.
- `category` (optional) — group header the task is shown under in the selector (e.g. `"Plan"`, `"Do"`). Matching is case-insensitive and the header is title-cased, so `"plan"` and `"Plan"` land in the same `Plan` group. Tasks without a category fall under `Other`. The built-in defaults are grouped into `Plan`, `Browse`, `Do`, `Docs`, and `Ops`.
- `description` (optional) — one-line label shown in the selector
- `prompt` (required) — the text filled into the editor (supports `{{placeholders}}` — see [Prompt placeholders](#prompt-placeholders))
- `autoRun` (optional) — when `true`, selecting the task sends its prompt immediately instead of filling the editor; when `false`, it always fills the editor. When omitted, the default is derived from the category: `Plan` tasks auto-run, everything else fills the editor. Auto-run tasks are marked `⚡` in the selector. Together with `questionnaire` this sets the task's default [run mode](#run-modes), which `ctrl+p` in the selector or `/do-always mode <task>` overrides for the session.
- `browser` (optional) — a browser to open on selection instead of injecting the prompt. Only `"commits"` is supported: it opens the date-grouped commit browser, and after the selection the task runs on the selected commits — directly when its prompt references `{{selected_commits}}`, otherwise via a picker of `Plan` tasks (see [Commit browser](#commit-browser)). An invalid value is ignored with a warning.
- `hidden` (optional) — when `true`, the task is not shown in the selector or in `/do-always list` / `list-details`. Unlike a `when` condition, a hidden task can still be run by name (`/do-always <name>`), and it is offered as a candidate by the commit picker. The built-in `Review commits` uses this: it is a pick-after-browse option, not a standalone entry.
- `notForCommits` (optional) — when `true`, the task is excluded from the commit picker (the “run on the selected commits” list) because it does not operate on a set of commits. The task is otherwise unaffected (selector, lists, CLI). The built-in `Review changes`, `Review code`, and `Propose features` use this.
- `mode` (optional) — the task's [run mode](#run-modes): `"plan"`, `"run"` or `"fill"`. This is the permanent knob — it wins over `autoRun` and `questionnaire` (the older way to spell the same thing) and is what a session override from `ctrl+p` / `/do-always mode <task>` replaces. An invalid value is ignored with a warning.
- `questionnaire` (optional) — whether the plan questionnaire is offered after this task's completed run (see [Plan questionnaire](#plan-questionnaire)). Default `true`; set `false` to keep the plain summary notification (the task then runs in `run` mode: no plan block is asked for at all). Overridden for the session by `ctrl+p` / `/do-always mode <task>`, and superseded by the task's own `mode` field.
- `hidePlan` (optional) — whether the raw `plan` block is hidden from the transcript after this task's completed run: the fenced block is stripped from the finalized reply (TUI only — in non-TUI modes the block is always kept so the model can resolve item-number replies). Default `true`; set `false` to keep the block visible in the conversation.
- `when` (optional) — a condition that hides the task from the selector and lists when it is not met (see [Conditionals](#conditionals)).
- `guards` (optional) — an array of selection-time guards that block the task (with a message, not a hide) when a condition is unmet (see [Guards](#guards)). The legacy `requireDirty` (boolean) still works and is combined with any `guards`.

In the object form you can also configure the selector shortcut:

- `shortcut` (optional) — key that opens the selector, e.g. `"f4"`. Set to `null` to disable the shortcut. Defaults to `F4`. The project file's value wins over the global one.
- `merge` (optional) — how project tasks combine with the global tasks: `"override"` (default) replaces a global task with the same `name`; `"append"` keeps the global tasks and only adds new project task names (a cascade, like CSS). The project file's value wins over the global one; when neither sets it, the default is `override` (the historical behavior).
- `report` (optional) — whether chain runs write a Markdown report file in the project root (one per run, appended as each step finishes). Default `true`; set `false` to disable. The project file's value wins over the global one. See [Chains](#chains).
- `questionnaire` (optional) — whether completed auto-run tasks whose reply carries a plan block offer the selection questionnaire. Default `true`; set `false` to keep the plain summary notification. The project file's value wins over the global one. See [Plan questionnaire](#plan-questionnaire).
- `hidePlan` (optional) — whether the raw `plan` block is stripped from the transcript after a completed auto-run task (TUI only — in non-TUI modes the block is always kept). Default `true`; set `false` to keep the block visible in the conversation. The project file's value wins over the global one.
- `planNudge` (optional) — whether a completed auto-run Plan task whose reply has no usable plan block (none at all — the model wrote the plan as plain prose — or malformed JSON) triggers one follow-up asking the agent to emit the block before the plain-summary fallback. At most one nudge per run; the nudge run's reply is parsed like any other. Default `true`; set `false` to keep the old behavior (warn and offer no questionnaire). The project file's value wins over the global one.
- `markers` (optional) — the glyph set the UI draws with: `"unicode"` (default) or `"ascii"` for terminals and fonts that lack the glyphs, or render them double-width. Covers the run-mode markers, the cursor, the chain widget, the questionnaire marks, the rules and the footer key hints — see [Markers](#markers). The project file's value wins over the global one.
- `anyPlan` (optional) — whether an **ordinary** turn (no Plan auto-run armed) whose reply *ends* with a parseable plan block is captured, stripped and offered as a proposal too. Models imitate the plan-block instruction that is still visible in the conversation context, so a plain "what should we do?" turn can end with a real proposal; without this the raw JSON just sits in the transcript with no way to act on it. The gate is narrow — the block must be the very last thing in the reply and must parse to at least one action item — so a plan fence quoted mid-reply (documentation, an example) is never touched. Default `true`; set `false` to only ever offer proposals from Plan tasks. The project file's value wins over the global one.
- `aliases` (optional) — a global alias map: an object that maps short alias strings to task names, e.g. `{ "rc": "Review changes", "bl": "Build" }`. Each alias is case-insensitive and is tried before the task's own name, so `/do-always rc` resolves to the task named `Review changes`. Keys and values are trimmed; entries with empty keys or non-string values are silently dropped. The project file's value wins over the global one.
- `chains` (optional) — saved chains: an object mapping a chain name to its task names in execution order, e.g. `{ "ship": ["Build", "Tests", "Commit"] }`. Run one with `/do-always chain <name>`, list them with `/do-always chain` (see [Saved chains](#saved-chains)). Steps resolve by task name or alias and are deduplicated; a chain over the 8-task cap, or one naming an unknown task, is refused with a message. The project file's chain wins over the global one with the same name.

```json
{
  "tasks": [ { "name": "review", "prompt": "…" } ],
  "aliases": { "r": "review", "rc": "review changes" }
}
```

Example project file that only *adds* tasks without overriding the global set:

```json
{
  "merge": "append",
  "tasks": [
    { "name": "deploy", "category": "Ops", "prompt": "Deploy this project to staging." }
  ]
}
```

Reload Pi (or start a new session) after editing a config file.

## Markers

The UI draws its state with glyphs: the run-mode markers (`⚡` plan, `▶` run), the cursor `►`,
an ORDER cell that is not in the chain `·`, the chain widget's step markers, the questionnaire's
tier and item marks, the horizontal rules, and the footer's key hints (`⏎`, `←`, `→`, `⌫`, `•`).
Several of those are ambiguous-width or simply missing from some fonts and terminal locales, and
the layouts assume their column counts — so a missing glyph shows up as tofu or a misaligned
table.

Set `"markers": "ascii"` in either config file (the project file wins) to draw the same UI in
7-bit:

|Unicode|ASCII|Where|
|---|---|---|
|`⚡` `▶` `✎`|`*` `>` —|run-mode markers; a `fill` row carries none in either palette|
|`►`|`>`|the cursor (selector, commit browser, questionnaire)|
|`·`|`.`|an ORDER cell not in the chain; an unselected questionnaire row|
|`◉`|`*`|a commit selected in the browser|
|`✓` `▶` `○` `✗` `⊘` `–`|`x` `>` `o` `!` `/` `-`|chain widget: completed, running/waiting, pending, errored, aborted, skipped|
|`⛓`|`#`|the chain widget's header|
|`📄`|`report:`|the widget note pointing at the report file|
|`✓` `◐` `·`|`x` `+` `.`|questionnaire tier: all / some / none of its items selected|
|`✎`|`n:`|an item carries your note|
|`✅`|`ok:`|the chain-completion summary|
|`─`|`-`|horizontal rules|
|`⏎` `←` `→` `⌫` `↑/↓`|`Enter` `left` `right` `BS` `up/down`|footer key hints|
|`•`|`\|`|the separator between footer hints|
|`→`|`->`|the arrow joining steps in a chain listing|

The marker cells keep the same column widths in both palettes, so the table geometry — and the
ORDER cell's mouse hit-testing, which is at a fixed x — is unchanged. Prose punctuation in
notifications and reports (`—`, `…`) is deliberately not part of the palette.

## Prompt placeholders

Task prompts support `{{placeholders}}` that are filled in from the current
directory when a task is selected — so `/do-always review changes` on a hotfix branch
injects “Review the changes on branch `fix/login-null` (3 changed files:
`auth.ts`, `login.ts`, `test/auth.test.ts`) …” instead of a generic nudge.

|Placeholder|Value|
|---|---|
|`{{cwd}}`|Absolute path of the working directory|
|`{{date}}`|Local date (`YYYY-MM-DD`)|
|`{{branch}}`|Current git branch (`unknown` outside a git repo)|
|`{{last_commit}}`|Subject of the latest commit (`unknown` if unavailable, e.g. empty repo)|
|`{{files_changed}}`|Changed files from `git status` — comma-separated, capped at 20 entries (`none` when clean or not a git repo)|
|`{{files_changed_count}}`|Number of changed files (`0` when clean or not a git repo)|
|`{{user}}`|`git config user.name` (`unknown` when unset)|
|`{{diff_stat}}`|`git diff --shortstat` output, e.g. `3 files changed, 41 insertions(+), 7 deletions(-)` (`none` when unavailable)|
|`{{repo}}`|Basename of the git remote (or of the working directory when there is no remote) — disambiguates monorepo work|
|`{{staged_files}}`|Files staged for commit, one per line (`none` when empty)|
|`{{unstaged_files}}`|Modified-but-unstaged files, one per line (`none` when empty)|
|`{{selected_commits}}`|Commits selected in the commit browser, as a numbered detail block (`none` outside a browser run)|

Unknown placeholders are left as-is, and a prompt without placeholders is
injected unchanged, so existing configs keep working. The selector preview and
`/do-always list-details` show the rendered prompt — what you see is what gets
injected.

## Conditionals

A task's `when` field controls whether it is shown in the selector and in
`/do-always list` / `list-details`. When the condition is not met the task is
hidden everywhere (including when picked by number or name), so it can never
be selected into a no-op. Omitting `when` always shows the task.

The string form is a single condition:

- `"git"` — shown only inside a git working tree.
- `"!git"` — shown only outside a git working tree.

The object form is a set of conditions that must **all** hold (logical AND):

| Key | Meaning |
|---|---|
| `"git": boolean` | `true` inside a git repo, `false` outside |
| `"branch": string` | current branch equals the given name (exact match) |
| `"file": string` | path exists (file or directory) relative to the working tree |
| `"repo": string` | equals the git-remote basename context value |

```json
[
  { "name": "review", "category": "Plan", "prompt": "Review the changes…", "when": "git" },
  { "name": "deploy-staging", "category": "Ops", "prompt": "Deploy to staging.", "when": { "branch": "main" } },
  { "name": "lint-js", "category": "Do", "prompt": "Lint the JavaScript.", "when": { "file": "package.json" } }
]
```

An invalid `when` (wrong type, unknown key) is ignored with a warning and the
task is shown, so a typo never silently hides a task. Reload Pi (or start a new
session) after editing a config file.

## Guards

Guards keep low-value round-trips down: the task stays visible, but selecting it
notifies with the reason instead of injecting a no-op prompt. Guards are
evaluated against the current prompt context, so a task is only injected when
**every** guard is met. `requireDirty` (boolean, the historical guard) is
combined with any `guards` array.

The `guards` array accepts these guard objects (all must pass):

| `type` | `value` | Blocks when… |
|---|---|---|
| `requireDirty` | none | the working tree is clean (no changed files) |
| `requireBranch` | branch name | the current branch is not the given name |
| `requireRepo` | repo name | the git-remote basename context value is not the given name |
| `requireFilePattern` | glob | no changed file matches the glob |

For `requireFilePattern`, `*` matches within a path segment, `**` crosses
segments, `?` matches one non-separator character, and other regex
metacharacters are literal.

```json
[
  { "name": "deploy-staging", "category": "Ops", "prompt": "Deploy to staging.", "guards": [ { "type": "requireBranch", "value": "main" } ] },
  { "name": "lint-tests", "category": "Do", "prompt": "Run the test suite.", "guards": [ { "type": "requireFilePattern", "value": "**/*.test.ts" } ] }
]
```

An invalid guard (unknown `type`, missing `value`, or a non-array `guards`)
is ignored with a warning, so a typo never silently disables a guard. Reload Pi
(or start a new session) after editing a config file.

## Development

```bash
npm install        # dev dependencies (pi packages + typescript)
npm run typecheck  # tsc --noEmit
npm test           # run the unit tests (node:test + tsx, in test/)
```

The pure task logic (`parseConfig`, `mergeTasks`, `renderPrompt`, `resolveTask`, `formatList`) lives in
[`tasks.ts`](./extensions/pi-do-always/tasks.ts) with no Pi dependencies, so it is unit-tested independently of the
Pi runtime. The extension (`extensions/pi-do-always/index.ts`) imports that logic and adds only the Pi UI.

For a quick end-to-end look at the plan-questionnaire flow outside the test
suite, `test-harness/sim.ts` boots the extension against a fake pi runtime
and drives a few auto-run scenarios (well-formed plan, truncated plan, no
fence → nudge). It is a manual harness, not part of the typecheck or test
run:

```bash
npx tsx test-harness/sim.ts
```

The published package ships the test suite as well (`extensions/pi-do-always/test/*.test.ts` is in the
manifest's `files`), so a release can be verified — or its expected behavior read — from the installed
copy alone, with no git checkout:

```bash
cd "$(npm root -g)/pi-do-always"     # or ~/.pi/agent/npm/node_modules/pi-do-always
npm install --no-save tsx @types/node @earendil-works/pi-coding-agent @earendil-works/pi-tui
node --import tsx --test extensions/pi-do-always/test/*.test.ts
```
