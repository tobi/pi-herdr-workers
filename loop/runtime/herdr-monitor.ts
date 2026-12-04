import { createHash, randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hcShell } from "./hc-output.js";
import { compileWatch, MonitorWatchRuntime, type WatchHooks, type WatchRule, type WatchState } from "./monitor-watch.js";

export type HerdrMonitorStatus = "running" | "idle" | "stopped" | "error" | "unknown";
export interface HerdrMonitor {
  id: string;
  key: string;
  command: string;
  cwd: string;
  description?: string;
  terminalId: string;
  name: string;
  status: HerdrMonitorStatus;
  startedAt: number;
  reused: boolean;
  exitCode?: number;
  watch?: WatchState;
}
export interface MonitorSnapshot { owner: string; nextId: number; monitors: HerdrMonitor[] }
export interface MonitorWaitResult { reason: string; terminal?: string; ended?: boolean; exit_code?: number | null; signal?: number | null; status?: unknown }
interface Terminal {
  address: string;
  cwd: string;
  labels: Record<string, string>;
  state: "live" | "finished";
  exit_code?: number | null;
}
export const commandKey = (command: string, cwd: string) => createHash("sha256").update(`${cwd}\0${command.trim()}`).digest("hex").slice(0, 12);
const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

/** Monitors are hc programs, never desktop tabs or panes. */
export class HerdrMonitorManager {
  private byId = new Map<string, HerdrMonitor>();
  private owner: string = randomUUID();
  private nextId = 1;
  private mutation = Promise.resolve();
  private lifetime = new AbortController();
  dispose() { this.watches.dispose(); this.lifetime.abort(); this.onChange = undefined; }
  onChange?: (snapshot: MonitorSnapshot) => void;
  private watches: MonitorWatchRuntime;
  constructor(private exec: ExtensionAPI["exec"], private currentCwd = () => process.cwd()) {
    this.watches = new MonitorWatchRuntime(currentCwd, { changed: () => this.persist(), canDeliver: () => false, deliver: () => {} });
  }
  setWatchHooks(hooks: Omit<WatchHooks, "changed">) {
    this.watches.dispose();
    this.watches = new MonitorWatchRuntime(this.currentCwd, { ...hooks, changed: () => this.persist() });
  }
  async resumeWatches(delivered: Set<string>) {
    for (const m of this.list()) this.watches.recover(m, delivered);
    await Promise.all(this.list().filter(m => m.watch?.rules.length).map(m => this.armWatch(m)));
  }
  acknowledgeWatches(delivered: Set<string>) {
    for (const m of this.list()) this.watches.acknowledge(m, delivered);
  }
  flushWatches() { this.watches.flush(); }
  private async armWatch(m: HerdrMonitor) {
    try {
      const terminal = await this.terminal(m);
      if (terminal.state === "live") await this.watches.arm(m, this.label(m));
      else this.watches.trackEnded(m);
    } catch (error) {
      if (m.watch) { m.watch.status = "error"; m.watch.error = String(error).slice(0, 512); this.persist(); }
    }
  }
  configureWatch(id: string, rules: WatchRule[], maxWakes?: number, signal?: AbortSignal): Promise<HerdrMonitor> {
    return this.serialize(async () => {
      compileWatch(rules);
      if (maxWakes !== undefined && (!Number.isSafeInteger(maxWakes) || maxWakes < 1 || maxWakes > 1000)) throw new Error("maxWakes must be an integer from 1 to 1000");
      const m = this.get(id); if (!m) throw new Error("Unknown monitor");
      await this.terminal(m, signal);
      this.watches.detach(id);
      const wakes = m.watch?.wakes ?? 0, limit = maxWakes ?? m.watch?.maxWakes ?? 25;
      m.watch = { rules: structuredClone(rules), maxWakes: limit, wakes, droppedLines: 0, status: !rules.length ? "disabled" : wakes >= limit ? "exhausted" : "connecting" };
      this.persist();
      if (rules.length) await this.armWatch(m);
      return m;
    });
  }

  snapshot(): MonitorSnapshot { return structuredClone({ owner: this.owner, nextId: this.nextId, monitors: this.list() }); }
  restore(snapshot: MonitorSnapshot) {
    this.watches.dispose();
    if (typeof snapshot.owner !== "string" || !snapshot.owner || !Number.isSafeInteger(snapshot.nextId) || snapshot.nextId < 1 || !Array.isArray(snapshot.monitors)) throw new Error("Invalid hc monitor snapshot");
    this.owner = snapshot.owner;
    this.nextId = snapshot.nextId;
    // Last observed process state is not proof it is still running.
    this.byId = new Map(snapshot.monitors.filter((m) => typeof m.terminalId === "string" && typeof m.name === "string" && typeof m.key === "string")
      .map((m) => [m.id, { ...m, status: "unknown" }]));
  }
  list(): HerdrMonitor[] { return [...this.byId.values()]; }
  get(id: string): HerdrMonitor | undefined { return this.byId.get(id); }
  private persist() { this.onChange?.(this.snapshot()); }
  private async hc(args: string[], signal?: AbortSignal, timeout = 15000): Promise<string> {
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    const result = await this.exec("bash", hcShell(args), { timeout, signal, cwd: this.currentCwd() });
    signal.throwIfAborted();
    if (result.code !== 0 || result.killed) throw new Error(clean(result.stderr || result.stdout || "hc request failed"));
    return result.stdout;
  }
  private async json<T>(args: string[], signal?: AbortSignal): Promise<T> {
    return JSON.parse(await this.hc([...args, "--json"], signal));
  }
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutation.then(fn);
    this.mutation = next.then(() => {}, () => {});
    return next;
  }
  private label(m: HerdrMonitor) { return `${this.owner}:${m.key}`; }
  private async terminal(m: HerdrMonitor, signal?: AbortSignal): Promise<Terminal> {
    const terminal = await this.json<Terminal>(["get", m.terminalId], signal);
    if (!terminal.address || terminal.labels?.["pi-monitor"] !== this.label(m) || terminal.cwd !== m.cwd) {
      throw new Error(`hc terminal ${m.terminalId} is not owned by this monitor`);
    }
    return terminal;
  }
  create(command: string, description?: string, cwd = process.cwd(), signal?: AbortSignal): Promise<HerdrMonitor> {
    return this.serialize(async () => {
      signal?.throwIfAborted();
      if (!command.trim()) throw new Error("Monitor command cannot be empty.");
      const key = commandKey(command, cwd);
      const previous = this.list().find((m) => m.key === key);
      if (previous) {
        // Validate identity before attaching or relaunching. Ambiguous launches
        // are recovered by their pre-journaled name, never blindly repeated.
        const terminal = await this.terminal(previous, signal);
        if (terminal.state === "live") {
          previous.status = "running";
          previous.reused = true;
          this.persist();
          return previous;
        }
        if (terminal.state !== "finished") throw new Error("Unknown hc terminal state; inspect before retrying.");
      }
      if (this.list().filter((m) => m.status === "running" || m.status === "unknown").length >= 25) throw new Error("25 monitors tracked; inspect monitor before starting more.");
      if (previous) this.watches.detach(previous.id);
      const name = `mon-${this.owner.slice(0, 8)}-${key}`;
      const monitor: HerdrMonitor = {
        id: previous?.id ?? String(this.nextId++), key, command, cwd, description,
        terminalId: name, name, status: "unknown", startedAt: Date.now(), reused: false,
        watch: previous?.watch ? { ...structuredClone(previous.watch), pending: undefined, inFlight: undefined } : undefined,
      };
      this.byId.set(monitor.id, monitor);
      this.persist(); // Recover by name if hc starts but the response is lost.
      try {
        const launched = JSON.parse(await this.hc([
          "run", "--bg", "--outlive-parent", "--json", "--name", name, "--cwd", cwd,
          "--label", `pi-monitor=${this.label(monitor)}`, "--", command,
        ], signal)) as { address?: string };
        if (!launched.address) throw new Error("hc run returned no terminal address.");
        monitor.terminalId = launched.address;
        monitor.status = "running";
        this.persist();
        if (monitor.watch?.rules.length) await this.armWatch(monitor);
        return monitor;
      } catch (error) {
        monitor.status = "unknown";
        this.persist();
        throw new Error(`hc monitor ${name} needs inspection before retrying`, { cause: error });
      }
    });
  }
  async refresh(m: HerdrMonitor, signal?: AbortSignal): Promise<HerdrMonitor> {
    const old = m.status;
    const oldExit = m.exitCode;
    try {
      const terminal = await this.terminal(m, signal);
      m.terminalId = terminal.address;
      m.exitCode = terminal.exit_code ?? undefined;
      if (terminal.state === "live") m.status = "running";
      else if (terminal.state === "finished") m.status = old === "stopped" ? "stopped" : m.exitCode === 0 ? "idle" : "error";
      else m.status = "unknown";
    } catch { signal?.throwIfAborted(); m.status = "error"; }
    if (m.status !== old || m.exitCode !== oldExit) this.persist();
    return m;
  }
  async readTail(terminalId: string, lines = 5, signal?: AbortSignal): Promise<string[]> {
    const monitor = this.list().find((m) => m.terminalId === terminalId);
    if (!monitor) throw new Error("Unknown monitor terminal");
    await this.terminal(monitor, signal);
    const raw = await this.json<{ text?: string }>(["read", terminalId, "--lines", String(lines)], signal);
    return String(raw.text ?? "").split("\n").filter(Boolean).slice(-lines);
  }
  async wait(id: string, timeout = 180, output?: string, signal?: AbortSignal): Promise<MonitorWaitResult> {
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > 180) throw new Error("Wait timeout must be 1–180 seconds");
    const m = this.get(id);
    if (!m) throw new Error("Unknown monitor");
    const terminal = await this.terminal(m, signal);
    const args = ["wait", terminal.address, "--json", "--timeout", String(timeout)];
    if (output !== undefined) {
      if (!output.length) throw new Error("Wait output cannot be empty");
      args.push("--output", output);
    }
    // Exactly one wait; abort ends this request, never the monitored program.
    const result = JSON.parse(await this.hc(args, signal, timeout * 1000 + 5000)) as MonitorWaitResult;
    if (typeof result.reason !== "string") throw new Error("hc wait returned no reason");
    await this.refresh(m, signal);
    return result;
  }
  stop(id: string, signal?: AbortSignal): Promise<boolean> {
    return this.serialize(async () => {
      const m = this.get(id);
      if (!m) return false;
      const terminal = await this.terminal(m, signal);
      if (terminal.state !== "live") { await this.refresh(m, signal); return false; }
      // kill ends only this owned program; without rm, its output remains readable.
      await this.hc(["kill", terminal.address], signal);
      m.status = "stopped";
      this.persist();
      return true;
    });
  }
}
