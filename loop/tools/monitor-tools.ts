import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { HerdrMonitor, HerdrMonitorManager } from "../runtime/herdr-monitor.js";
import { renderToolCall, renderToolResult, toolArg } from "../ui/tool-renderer.js";
import { displayRows, textResult } from "./tool-result.js";

export interface MonitorToolsOptions {
  pi: ExtensionAPI;
  getMonitors: () => HerdrMonitorManager;
  updateWidget: () => void;
}

function formatAge(ms: number): string {
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3600000) return `${Math.round(ms / 60000)}m`;
  return `${Math.round(ms / 3600000)}h`;
}

export function registerMonitorTools(options: MonitorToolsOptions): void {
  // hc on PATH (or a desktop Herdr pane) is not an hc-managed session.
  // Omit the tools entirely rather than advertising unavailable capabilities.
  if (!process.env.HC_TERMINAL_ID) return;
  const { pi, getMonitors, updateWidget } = options;

  pi.registerTool({
    name: "MonitorCreate",
    label: "MonitorCreate",
    renderCall: renderToolCall("Monitor", (args) => `start · ${String(toolArg(args, "description") ?? toolArg(args, "command") ?? "background command").slice(0, 56)}`),
    renderResult: renderToolResult,
    description: "Run a background command with hc run --bg in a persistent Herdr Core terminal. Reattaches if the same command/cwd is already running. Use hc wait (not sleep/polling) to wait, MonitorList to inspect, and MonitorStop to stop.",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run via hc run --bg" }),
      description: Type.Optional(Type.String({ description: "Human-readable description" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const entry = await getMonitors().create(params.command, params.description, ctx.cwd, signal);
        updateWidget();
        const reuse = entry.reused ? "attached to running terminal" : "new hc terminal";
        return textResult(
          `Monitor #${entry.id} ${entry.reused ? "attached" : "started"} (${reuse})\n` +
          `Terminal: ${entry.terminalId} (${entry.name})\n` +
          `Command: ${entry.command}\n` +
          `Wait: hc wait ${entry.terminalId} · Output: hc read ${entry.terminalId} --lines 100\n` +
          `The terminal and output remain available after exit. No desktop layout was changed.`,
          {
            kind: "monitor",
            action: "create",
            tone: "success",
            summary: `Monitor #${entry.id} ${entry.status} · ${params.description ?? entry.command.slice(0, 48)}`,
            expanded: [`Terminal: ${entry.terminalId}`, `Name: ${entry.name}`, reuse],
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(message, {
          kind: "monitor", action: "create", tone: "error", summary: "Monitor was not created", expanded: [message],
        });
      }
    },
  });

  pi.registerTool({
    name: "MonitorList",
    label: "MonitorList",
    renderCall: renderToolCall("Monitor", () => "status"),
    renderResult: renderToolResult,
    description: "List this session's hc monitor terminals with process state, exit code, command, terminal address, and a short output tail. Use hc wait to wait for completion instead of polling.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      const manager = getMonitors();
      const monitors = manager.list();
      if (monitors.length === 0) {
        return textResult("No monitors.", {
          kind: "monitor", action: "list", tone: "info", summary: "No monitors", expanded: ["Use MonitorCreate to start a persistent hc terminal."],
        });
      }
      const lines: string[] = [];
      for (const raw of monitors) {
        const m: HerdrMonitor = await manager.refresh(raw, signal);
        const icon = m.status === "running" ? ">" : m.status === "idle" ? "ok" : "x";
        lines.push(`${icon} #${m.id} [${m.status}] ${m.command.slice(0, 60)} · hc ${m.terminalId}${m.exitCode === undefined ? "" : ` · exit ${m.exitCode}`} (${formatAge(Date.now() - m.startedAt)})`);
        try {
          const tail = await manager.readTail(m.terminalId, 5, signal);
          for (const out of tail) lines.push(`  | ${out.slice(0, 100)}`);
        } catch {
          signal?.throwIfAborted();
          lines.push("  | (could not read hc terminal)");
        }
      }
      updateWidget();
      const running = monitors.filter((monitor) => monitor.status === "running").length;
      return textResult(lines.join("\n"), {
        kind: "monitor",
        action: "list",
        tone: "info",
        summary: `${monitors.length} monitor${monitors.length === 1 ? "" : "s"} · ${running} running`,
        expanded: displayRows(lines),
      });
    },
  });

  pi.registerTool({
    name: "MonitorStop",
    label: "MonitorStop",
    renderCall: renderToolCall("Monitor", (args) => `stop · #${String(toolArg(args, "monitorId") ?? "?")}`),
    renderResult: renderToolResult,
    description: "Stop this session's owned monitor program with hc kill. The hc terminal and output are kept; unrelated terminals are never stopped.",
    parameters: Type.Object({
      monitorId: Type.String({ description: "Monitor ID to stop" }),
    }),
    async execute(_toolCallId, params, signal) {
      const stopped = await getMonitors().stop(params.monitorId, signal);
      updateWidget();
      if (stopped) {
        return textResult(`Monitor #${params.monitorId} stopped; hc terminal and output kept`, {
          kind: "monitor", action: "stop", tone: "success", summary: `Monitor #${params.monitorId} stopped`, expanded: ["hc terminal was not removed."],
        });
      }
      return textResult(`Monitor #${params.monitorId} not found or not running`, {
        kind: "monitor", action: "stop", tone: "error", summary: `Monitor #${params.monitorId} unavailable`, expanded: ["Use MonitorList to find running monitor IDs."],
      });
    },
  });
}
