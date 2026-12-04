import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { HerdrMonitorManager } from "../runtime/herdr-monitor.js";
import { compileWatch } from "../runtime/monitor-watch.js";
import { renderToolCall, renderToolResult, toolArg } from "../ui/tool-renderer.js";
import { displayRows, textResult } from "./tool-result.js";

export interface MonitorToolsOptions {
  pi: ExtensionAPI;
  getMonitors: () => HerdrMonitorManager;
  updateWidget: () => void;
}

export function isReadOnlyMonitorCall(name: string, input: unknown): boolean {
  const args = input as { op?: string; watch?: unknown; maxWakes?: unknown } | null;
  return name === "monitor" && args?.watch === undefined && args?.maxWakes === undefined && ["list", "read", "wait"].includes(args?.op ?? "");
}

export function registerMonitorTools({ pi, getMonitors, updateWidget }: MonitorToolsOptions): void {
  if (!process.env.HC_TERMINAL_ID) return;
  pi.registerTool({
    name: "monitor",
    label: "monitor",
    renderCall: renderToolCall("Monitor", args => `${String(toolArg(args, "op") ?? "")} · ${String(toolArg(args, "id") ?? toolArg(args, "description") ?? toolArg(args, "command") ?? "").slice(0, 56)}`),
    renderResult: renderToolResult,
    description: "Manage this session's persistent hc terminals: start via hc run --bg --outlive-parent (reuse an identical running command/cwd), list state/exit codes, read output, wait via hc wait, or kill an owned program. Terminals/output stay after exit. Optional watch rules queue coalesced follow-ups from a cheap pushed socket stream; op=watch updates them, watch=[] disables. All hc commands run through a shell in the current cwd. No desktop panes or sleep/poll loops.",
    promptGuidelines: [
      "Use monitor(op='start') for slow/background programs; monitor(op='wait') waits once, then return to the conversation even on timeout/message. Never sleep or poll to wait.",
      "Use monitor(op='read') for output after waiting. A wait timeout is a check-in, not failure; inspect reason, exit_code and status. Only monitor(op='kill') ends a program; cancellation of a wait does not kill it.",
    ],
    parameters: Type.Object({
      op: Type.Union(["start", "list", "read", "wait", "kill", "watch"].map(op => Type.Literal(op))),
      id: Type.Optional(Type.String({ description: "Monitor ID; required for read/wait/kill" })),
      command: Type.Optional(Type.String({ description: "Exact shell command; required for start" })),
      description: Type.Optional(Type.String()),
      watch: Type.Optional(Type.Array(Type.Object({
        regexp: Type.String({ minLength: 1, maxLength: 512, description: "RE2 regex, matched against new complete output lines; inline (?i) for case-insensitive" }),
        prompt: Type.String({ minLength: 1, maxLength: 1000, description: "Task for the follow-up when this rule matches" }),
      }), { maxItems: 8, description: "Replace watch rules at any time; [] disables watching and clears undelivered matches. Omit to keep current rules." })),
      maxWakes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: "Finite watch wake budget (default 25); raising it explicitly rearms an exhausted watch. Used wakes survive rule replacement/reload." })),
      lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Read tail lines (default 100)" })),
      timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 180, description: "Wait check-in timeout in seconds (default 180)" })),
      output: Type.Optional(Type.String({ minLength: 1, description: "Wait for text printed AFTER the wait starts; for programs, not agent completion" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const manager = getMonitors();
      if (params.watch !== undefined) compileWatch(params.watch);
      if (params.maxWakes !== undefined && params.watch === undefined) throw new Error("maxWakes requires watch rules");
      if (params.op === "watch" && params.watch === undefined) throw new Error("monitor watch requires watch (use [] to disable)");
      if (params.op !== "start" && params.watch !== undefined) {
        if (!params.id) throw new Error("Updating a watch requires id");
        await manager.configureWatch(params.id, params.watch, params.maxWakes, signal);
      }
      const result = (text: string, tone: "success" | "info" = "info") => {
        updateWidget();
        return textResult(text, { kind: "monitor", action: params.op, tone, summary: text.split("\n")[0], expanded: displayRows(text.split("\n")) });
      };
      if (params.op === "start") {
        if (!params.command?.trim()) throw new Error("monitor start requires command");
        const m = await manager.create(params.command, params.description, ctx.cwd, signal);
        if (params.watch !== undefined) await manager.configureWatch(m.id, params.watch, params.maxWakes, signal);
        return result(`Monitor #${m.id} ${m.reused ? "reused" : "started"}: ${m.terminalId}\nCommand: ${m.command}\nWait: monitor(op='wait', id='${m.id}')\nOutput: monitor(op='read', id='${m.id}')\nAttach: hc attach ${m.terminalId}\nTerminal/output retained; survives parent exit.${m.watch ? `\nWatch: ${m.watch.status} (${m.watch.wakes}/${m.watch.maxWakes} wakes)${m.watch.error ? ` · ${m.watch.error}` : ""}` : ""}`, "success");
      }
      if (params.op === "list") {
        const rows: string[] = [];
        for (const raw of manager.list()) {
          const m = await manager.refresh(raw, signal);
          rows.push(`#${m.id} [${m.status}] ${m.terminalId}${m.exitCode === undefined ? "" : ` · exit ${m.exitCode}`} · ${m.command}${m.watch ? ` · watch ${m.watch.status} ${m.watch.wakes}/${m.watch.maxWakes}${m.watch.pending ? ` · ${m.watch.pending.total} pending lines` : ""}${m.watch.error ? ` · ${m.watch.error}` : ""}` : ""}`);
        }
        return result(rows.join("\n") || "No monitors.");
      }
      if (!params.id) throw new Error(`monitor ${params.op} requires id`);
      const m = manager.get(params.id);
      if (!m) throw new Error(`Unknown monitor #${params.id}`);
      if (params.op === "watch") return result(`Monitor #${m.id} watch: ${m.watch?.status} · ${m.watch?.rules.length} rules · ${m.watch?.wakes}/${m.watch?.maxWakes} wakes${m.watch?.error ? `\n${m.watch.error}` : ""}`);
      if (params.op === "read") return result((await manager.readTail(m.terminalId, params.lines ?? 100, signal)).join("\n") || "(no output)");
      if (params.op === "wait") {
        const wait = await manager.wait(m.id, params.timeout ?? 180, params.output, signal);
        return result(`Monitor #${m.id} wait: ${wait.reason}\n${JSON.stringify(wait)}\nRead output with monitor(op='read', id='${m.id}').`);
      }
      const stopped = await manager.stop(m.id, signal);
      return result(`Monitor #${m.id} ${stopped ? "killed" : "already finished"}; terminal/output kept.`, "success");
    },
  });
}
