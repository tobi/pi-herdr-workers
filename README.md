# pi-herdr-workers

One Pi package for **teams of agents in [Herdr](https://herdr.dev) panes**, **`/split-handoff` / `/split-fork`**, **scheduled/event/idle `/loop` re-wakes**, and **background monitors** running in persistent `hc` terminals.

Regex watches use the pure-JavaScript `re2js` dependency for bounded, linear-time matching (no native build). Peer APIs come from Pi (`pi-coding-agent`, `pi-tui`, `typebox`). Requires a Herdr-managed pane (`HERDR_ENV=1`) for `/team`; monitors require an hc-managed session (`HC_TERMINAL_ID`) and `hc` (Herdr Core) on PATH.

```bash
pi install git:github.com/tobi/pi-herdr-workers
```

Or a local checkout:

```bash
pi install /path/to/pi-herdr-workers
```

Then `/reload` (or start a new session).

---

## `/team` — orchestrator and workers

Turns this pane into an orchestrator and puts other Pi agents in neighboring Herdr panes.

| Command | Effect |
|---|---|
| `/team add [right\|down\|left\|up] [type] [purpose…]` | Enable team mode and have the LLM create a worker with `create_agent_panel` |
| `/team list` | Show workers / orchestrator |
| `/team release <name>` | Stop orchestrating that worker (pane stays open) |
| `/team adopt <name>` | Control an existing Herdr agent without creating a pane |
| `/team from <id>` | Worker: adopt an orchestrator after startup |

`/team` once flips **team mode**: status shows `Orchestrator …`, the system prompt gets the orchestrator brief, and `create_agent_panel` appears. The pane is renamed `orchestrator` if it has no Herdr agent name.

### `create_agent_panel`

```json
{ "name": "scout", "direction": "right", "type": "explore",
  "purpose": "explore only, never edit files", "model": "xai/grok-4.6",
  "thinking": "low", "initial_prompt": "…" }
```

Workers are named `agent-<name>` (or `agent-<type>` / `agent-N`). First worker on a side splits toward it; further workers on that side stack. Starts `pi --orchestrated-by …` via `herdr agent start`.

### `send_to_agent`

```json
{ "target_id": "agent-explore", "message": "…", "priority": false }
```

`priority: true` steers; otherwise follow-up. Transport is a per-pane inbox under `$XDG_RUNTIME_DIR/pi-herdr-worker/`. Pi receives a durable, model-visible custom message attributed to the sending agent, not a fabricated user message. Non-Pi targets fall back to `herdr agent prompt`.

---

## `/split-handoff` and `/split-fork`

Unfocused named Pi splits in the current Herdr tab (first split right, later ones down).

| Command | Effect |
|---|---|
| `/split-handoff [goal]` | Runs a **summarize/crystallize** pass on this thread (current model), then starts a new Pi in a split with that handoff — not a raw transcript dump |
| `/split-fork [instruction]` | Clones the active session branch into a new pane; this pane keeps going |
| `/splits` | Durable split history; `/splits cancel` aborts a startup |

Status bar shows `split · summarizing` then pane/start/prompt. Herdr layout is the same as before; the missing piece was the handoff write-up.

---

## `/loop` — re-wake this agent

Same session, no extra workers. Idle-safe wakes when Pi is sitting there.

```text
/loop 5m check the deploy
/loop event tool_execution_end review that tool
/loop finish the release
```

Tools: `loop_create`, `loop_list`, `loop_update`, `loop_delete`.

- Cron: `5m`, `2h`, or a five-field cron expression
- Event: a Pi event source
- Idle/dynamic: `/loop <goal>` then `loop_update` with `continue` / `paused` / `completed`

State is journaled in pi's session JSONL via `appendEntry` by default. Existing session-specific `.pi/loops/` snapshots are imported on first use, without deleting the originals. Explicit project/shared-file scopes still use the locked file store, with a session-log audit mirror. `PI_LOOP_SCOPE=memory` remains ephemeral.

Recurring loops expire after seven days unless recreated. Cap: 25 loops. `loop_create` defaults to 25 wakes unless `maxFires` is supplied; `/loop` scheduled/event loops cap at 25, and dynamic goals at 20.

Event subscriptions survive reload/resume. Wakes wait for `agent_settled`, not the end of an individual retry or tool cycle. Built-in `tool_execution_start`, `tool_execution_end`, `turn_start`, `turn_end`, and `agent_settled` events are bridged onto the extension bus; Loop tools do not trigger their own tool-event loops. Other sources must be emitted by an extension.

Read-only wakes enforce a tool-call gate (read/search/list and loop bookkeeping only); shell commands and arbitrary custom tools are blocked until the run settles. This deliberately stays conservative if other work is queued during that run.

---

## Monitors — persistent `hc run` programs

`monitor` is registered **only inside an hc session** (`HC_TERMINAL_ID` is set). Outside hc they are absent from the tool list, even if `hc` is installed or Pi is running in a desktop Herdr pane. `/loop` remains available independently.

- Always launches commands via **`hc run --bg --outlive-parent`**, with the requested cwd and a stable name; parent exit does not end the monitor
- Does not create/focus desktop tabs or splits; use `hc attach <terminal>` to watch or take over
- Creating the same command in the same cwd attaches if it is still running; completed commands get a new terminal on rerun, retaining the old output
- Terminals and output **remain available** after exit (no `--rm`)
- `monitor(op="list")` uses `hc get`, including the real process exit code; `op="read"` reads a bounded output tail
- **`monitor(op="wait", id="1")` calls `hc wait` exactly once**, cancellably, with an optional `timeout` (1–180 seconds) and `output` text. Timeout/message is a check-in, not completion; read output separately. Cancellation never kills the program
- `monitor(op="kill")` validates the session ownership label and cwd before `hc kill`; it keeps the terminal and never stops unrelated programs
- Handles, ownership labels and command/cwd metadata survive reload; restored process status starts **unknown**
- Legacy desktop-pane snapshots are not adopted or stopped; new monitors use a separate v2 journal

```text
monitor(op="start", command="npm test", description="Run test suite")
monitor(op="list")
monitor(op="wait", id="1", timeout=180)
monitor(op="read", id="1", lines=100)
monitor(op="kill", id="1")
```

---

## Output watches

```text
monitor(op="start", command="bun dev", watch=[{regexp:"error|failed", prompt:"Investigate errors"}])
monitor(op="watch", id="1", watch=[{regexp:"(?i)ready", prompt:"Check readiness"}])
monitor(op="read", id="1", watch=[])  # disable while reading
monitor(op="watch", id="1", watch=[]) # disable only
```

- `watch` is a complete replacement, usable on any operation with an `id`, or on start. Omission preserves the current watch; `[]` stops its subscription and clears undelivered matches. Already delivered Pi messages cannot be recalled.
- One shared **`hc connect`** shell/socket bridge uses framed, read-only `terminal.attach` streams. All hc processes run through a shell in Pi’s current cwd. Watches never poll, type into a terminal, resize it, or start/focus a desktop pane. Quiet armed watches have no polling timers.
- Match new **completed lines**, stripping terminal escapes. Initial screens/repaints are ignored; output before attachment or during disconnection is deliberately not replayed. This is for line-oriented logs, not semantic full-screen UI changes. Read startup output separately.
- At most 8 RE2 patterns (512 chars each), compiled together once with a 1 MiB matching-memory budget. Lines over 4096 chars are dropped; evidence retains 20 recent lines, 1000 chars each, plus counts. Patterns use RE2 syntax, not JavaScript backreferences/lookahead.
- One mutable pending batch per monitor: 1s debounce, 5s maximum **eligibility** delay. Busy agents wait until settled; further hits update that batch, not Pi’s queue. Idle agents receive one extension-authored follow-up at a time. Program output is explicitly untrusted evidence.
- Default **25-wake lifetime budget** per monitor. Used wakes survive reload, rerun and rule replacement. Exhaustion stops the output subscription; raise `maxWakes` explicitly (max 1000), alongside `watch`, to rearm. `[]` is not a budget reset.
- Pending evidence and charged/delivered keys are journaled before delivery and acknowledged from persisted Pi messages. Reload restores pending evidence/budget, never replays delivered matches, and opens a new stream that skips its initial paint. The newest evidence may not survive a crash before its bounded checkpoint.
- A disconnected stream or missing snapshot boundary becomes a visible watch error in `monitor(op="list")`. Reapply `watch` to reconnect; no hidden infinite reconnect loop.
- Tests: `bun test loop`. Opt-in Unix live socket smoke: `bun scripts/monitor-watch-smoke.ts` (creates and cleans up only its own test terminal; no LLM calls).

## Durable state and lifecycle

- Team snapshots are immutable, versioned, restored on `session_start` and `/tree`, and scoped to the source session. A new fork does not inherit another session's worker-control authority. Legacy unversioned team records remain readable.
- Loops and monitor handles are **operational facts**: `/tree` does not undo an external launch or resurrect a deleted controller. New session IDs do not inherit active controllers or monitor handles. In explicit shared-store mode, the shared file remains authoritative.
- Pending loop wakes are journaled before delivery and acknowledged only after their custom message is present in SessionManager. Team messages retain their mailbox file until that same persistence boundary. `message_end` is too early: pi invokes that hook before saving the message.
- Restoring state never creates panes, restarts commands, or re-sends an already recorded wake. A dynamic iteration awaiting `loop_update` stays awaiting an update after reload; interrupted external work is not blindly repeated. Inspect it and provide the update, or pause/resume it explicitly from `/loop` when safe. A reached fire cap cannot be resumed; renewal requires a new authorized controller.
- Timers, subscriptions, in-flight requests, sampled process status and UI contexts are runtime resources, not replayed state. Shutdown aborts/cleans them without killing worker or monitor panes. Headless pi instances do not claim a pane's team mailbox.
- Status items are compact counts, next-wake/awaiting-update state and unverified/unavailable monitors. Detailed rosters remain in `/team list`, `loop_list`, and `monitor`.
- Durability follows pi's session storage contract: `--no-session` is still ephemeral, and a brand-new session may buffer entries until its first assistant response. External side effects and local journal appends are not a distributed transaction; inspect ambiguous interrupted operations rather than automatically retrying them.

## What’s not in this package

- `@trevonistrevon/pi-loop` kitchen sink (workflows, native tasks, pi-subagents batches)
- `OrchestrationCreate` — use `/team` + `create_agent_panel` instead

---

## Layout

```text
extensions/herdr-worker.ts   /team, create_agent_panel, send_to_agent
extensions/split-handoff.ts  /split-handoff, /split-fork, /splits
loop/                        /loop + Monitor* (Herdr-backed)
```
