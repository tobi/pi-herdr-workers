# Changelog

## 0.3.0 - 2026-12-03

- Lowercase tool names: `loop_create`, `loop_list`, `loop_update`, `loop_delete`, `send_to_agent`, `create_agent_panel`.
- Replace MonitorCreate/List/Stop with one `monitor` tool: `op=start|list|read|wait|kill`, `id` for an existing monitor.
- `start` uses `hc run --bg --outlive-parent`; commands survive parent exit and retain terminal/output.
- `wait` performs one cancellable `hc wait`, reports reason/exit evidence, and supports timeout/output. Cancellation never kills the program.
- Read-only loop gates inspect monitor operations: list/read/wait allowed, start/kill blocked. Lowercase loop tools cannot trigger their own tool-event loops.
- No compatibility aliases: callers must use the new names. Reload Pi to refresh declarations.
