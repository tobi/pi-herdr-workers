import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { HerdrMonitorManager } from "../runtime/herdr-monitor.js";
import { renderToolCall, renderToolResult, toolArg } from "../ui/tool-renderer.js";
import { displayRows, textResult } from "./tool-result.js";

export interface MonitorToolsOptions {
  pi: ExtensionAPI;
  getMonitors: () => HerdrMonitorManager;
  updateWidget: () => void;
}

export function isReadOnlyMonitorCall(name: string, input: unknown): boolean {
  return name === "monitor" && ["list", "read", "wait"].includes((input as { op?: string } | null)?.op ?? "");
}

export function registerMonitorTools({ pi, getMonitors, updateWidget }: MonitorToolsOptions): void {
  if (!process.env.HC_TERMINAL_ID) return;
  pi.registerTool({
    name: "monitor",
    label: "monitor",
    renderCall: renderToolCall("Monitor", args => `${String(toolArg(args, "op") ?? "")} · ${String(toolArg(args, "id") ?? toolArg(args, "description") ?? toolArg(args, "command") ?? "").slice(0, 56)}`),
    renderResult: renderToolResult,
    description: "Manage this session's persistent hc terminals: start via hc run --bg --outlive-parent (reuse an identical running command/cwd), list state/exit codes, read output, wait via hc wait, or kill an owned program. Terminals/output stay after exit. No desktop panes or sleep/poll loops.",
    promptGuidelines: [
      "Use monitor(op='start') for slow/background programs; monitor(op='wait') waits once, then return to the conversation even on timeout/message. Never sleep or poll to wait.",
      "Use monitor(op='read') for output after waiting. A wait timeout is a check-in, not failure; inspect reason, exit_code and status. Only monitor(op='kill') ends a program; cancellation of a wait does not kill it.",
    ],
    parameters: Type.Object({
      op: Type.Union(["start", "list", "read", "wait", "kill"].map(op => Type.Literal(op))),
      id: Type.Optional(Type.String({ description: "Monitor ID; required for read/wait/kill" })),
      command: Type.Optional(Type.String({ description: "Exact shell command; required for start" })),
      description: Type.Optional(Type.String()),
      lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Read tail lines (default 100)" })),
      timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 180, description: "Wait check-in timeout in seconds (default 180)" })),
      output: Type.Optional(Type.String({ minLength: 1, description: "Wait for text printed AFTER the wait starts; for programs, not agent completion" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const manager = getMonitors();
      const result = (text: string, tone: "success" | "info" = "info") => {
        updateWidget();
        return textResult(text, { kind: "monitor", action: params.op, tone, summary: text.split("\n")[0], expanded: displayRows(text.split("\n")) });
      };
      if (params.op === "start") {
        if (!params.command?.trim()) throw new Error("monitor start requires command");
        const m = await manager.create(params.command, params.description, ctx.cwd, signal);
        return result(`Monitor #${m.id} ${m.reused ? "reused" : "started"}: ${m.terminalId}\nCommand: ${m.command}\nWait: monitor(op='wait', id='${m.id}')\nOutput: monitor(op='read', id='${m.id}')\nAttach: hc attach ${m.terminalId}\nTerminal/output retained; survives parent exit.`, "success");
      }
      if (params.op === "list") {
        const rows: string[] = [];
        for (const raw of manager.list()) {
          const m = await manager.refresh(raw, signal);
          rows.push(`#${m.id} [${m.status}] ${m.terminalId}${m.exitCode === undefined ? "" : ` · exit ${m.exitCode}`} · ${m.command}`);
        }
        return result(rows.join("\n") || "No monitors.");
      }
      if (!params.id) throw new Error(`monitor ${params.op} requires id`);
      const m = manager.get(params.id);
      if (!m) throw new Error(`Unknown monitor #${params.id}`);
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
