# Changelog

## 0.4.0 - 2026-12-03

- Optional `watch` rules on monitor start or any existing-monitor operation; `op="watch"` updates only the watch, and `watch=[]` disables/clears pending evidence.
- Cheap multiplexed framed output through one `hc connect` shell/socket bridge; all hc invocations run in the current Pi cwd. No output polling or desktop changes.
- RE2 regex matching, bounded lines/evidence, 1s debounce/5s eligibility deadline, one pending batch per monitor, default 25-wake lifetime budget.
- Durable pending/delivery bookkeeping, reload without old-output replay, ownership checks, explicit stream-error/rearm state, and no wake-budget reset via rule replacement.
- Read-only loop wakes cannot modify watch configuration, including via a read/list operation.

## 0.3.0 - 2026-12-03

- Lowercase tool names: `loop_create`, `loop_list`, `loop_update`, `loop_delete`, `send_to_agent`, `create_agent_panel`.
- Replace MonitorCreate/List/Stop with one `monitor` tool: `op=start|list|read|wait|kill`, `id` for an existing monitor.
- `start` uses `hc run --bg --outlive-parent`; commands survive parent exit and retain terminal/output.
- `wait` performs one cancellable `hc wait`, reports reason/exit evidence, and supports timeout/output. Cancellation never kills the program.
- Read-only loop gates inspect monitor operations: list/read/wait allowed, start/kill blocked. Lowercase loop tools cannot trigger their own tool-event loops.
- No compatibility aliases: callers must use the new names. Reload Pi to refresh declarations.
