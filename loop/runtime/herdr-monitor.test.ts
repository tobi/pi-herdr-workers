import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HerdrMonitorManager } from "./herdr-monitor.js";

function harness() {
  const calls: string[][] = [];
  const terminals = new Map<string, any>();
  let serial = 0;
  let loseLaunchResponse = false;
  const exec: ExtensionAPI["exec"] = async (command, shellArgs = [], options) => {
    expect(command).toBe("bash");
    expect(shellArgs.slice(0, 3)).toEqual(["-c", 'exec hc "$@"', "hc"]);
    expect(options?.cwd).toBe(process.cwd());
    const args = shellArgs.slice(3);
    calls.push(args);
    const option = (name: string) => args[args.indexOf(name) + 1];
    let result: unknown;
    if (args[0] === "run") {
      const address = `t${++serial}`;
      const terminal = { address, name: option("--name"), cwd: option("--cwd"), labels: { "pi-monitor": option("--label").split("=")[1] }, state: "live", exit_code: null };
      terminals.set(address, terminal);
      if (loseLaunchResponse) throw new Error("lost response");
      result = { address };
    } else {
      const terminal = terminals.get(args[1]) ?? [...terminals.values()].find((t) => t.name === args[1]);
      if (!terminal) throw new Error("not found");
      if (args[0] === "get") result = terminal;
      else if (args[0] === "read") result = { text: "first\nsecond\nthird\n" };
      else if (args[0] === "wait") result = { reason: terminal.state === "finished" ? "exit" : "timeout", ended: terminal.state === "finished", exit_code: terminal.exit_code };
      else if (args[0] === "kill") { terminal.state = "finished"; terminal.exit_code = 143; result = {}; }
      else throw new Error(`Unexpected hc command: ${args}`);
    }
    return { stdout: JSON.stringify(result), stderr: "", code: 0, killed: false };
  };
  const manager = new HerdrMonitorManager(exec);
  return { manager, calls, terminals, loseResponse: () => { loseLaunchResponse = true; } };
}

describe("hc monitors", () => {
  test("launches an exact shell line with hc run --bg, without desktop commands", async () => {
    const { manager, calls } = harness();
    const command = "printf '%s' \"a'b\" && echo done";
    const monitor = await manager.create(command, "test", "/tmp/a b");
    expect(monitor.terminalId).toBe("t1");
    expect(calls[0]).toEqual(["run", "--bg", "--outlive-parent", "--json", "--name", monitor.name, "--cwd", "/tmp/a b", "--label", expect.stringContaining("pi-monitor="), "--", command]);
    expect(calls[0]).not.toContain("--rm");
  });
  test("reattaches to a running command and serializes concurrent creates", async () => {
    const { manager, calls } = harness();
    const [first, second] = await Promise.all([manager.create("echo test"), manager.create("echo test")]);
    expect(first.id).toBe(second.id);
    expect(second.reused).toBe(true);
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(1);
  });
  test("cwd is part of command identity", async () => {
    const { manager } = harness();
    expect((await manager.create("echo test", undefined, "/a")).id).not.toBe((await manager.create("echo test", undefined, "/b")).id);
  });
  test("refresh reports successful and failed exit codes; rerun creates a new terminal", async () => {
    const { manager, terminals } = harness();
    const first = await manager.create("echo test");
    Object.assign(terminals.get("t1"), { state: "finished", exit_code: 0 });
    expect((await manager.refresh(first)).status).toBe("idle");
    const rerun = await manager.create("echo test");
    expect(rerun.id).toBe(first.id);
    expect(rerun.terminalId).toBe("t2");
    Object.assign(terminals.get("t2"), { state: "finished", exit_code: 7 });
    expect((await manager.refresh(rerun)).status).toBe("error");
    expect(rerun.exitCode).toBe(7);
    expect(terminals.has("t1")).toBe(true);
  });
  test("restores authority without launching, and refreshes unknown status", async () => {
    const { manager, calls } = harness();
    await manager.create("echo test");
    const snapshot = manager.snapshot();
    manager.restore(snapshot);
    expect(manager.list()[0].status).toBe("unknown");
    expect((await manager.refresh(manager.list()[0])).status).toBe("running");
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(1);
  });
  test("recovers a lost launch response by name without duplicating the process", async () => {
    const { manager, calls, loseResponse } = harness();
    loseResponse();
    await expect(manager.create("echo test")).rejects.toThrow("needs inspection");
    const monitor = await manager.create("echo test");
    expect(monitor.reused).toBe(true);
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(1);
  });
  test("stops only an owned program and keeps the terminal", async () => {
    const { manager, calls, terminals } = harness();
    const monitor = await manager.create("echo test");
    expect(await manager.stop(monitor.id)).toBe(true);
    expect((await manager.refresh(monitor)).status).toBe("stopped");
    expect(terminals.has("t1")).toBe(true);
    expect(calls.filter((c) => c[0] === "kill")).toEqual([["kill", "t1"]]);
    expect(await manager.stop(monitor.id)).toBe(false);
  });
  test("refuses to stop, attach to, or read another session's terminal", async () => {
    const { manager, terminals, calls } = harness();
    const monitor = await manager.create("echo test");
    terminals.get("t1").labels = { "pi-monitor": "someone-else" };
    await expect(manager.stop(monitor.id)).rejects.toThrow("not owned");
    await expect(manager.create("echo test")).rejects.toThrow("not owned");
    await expect(manager.readTail("t1")).rejects.toThrow("not owned");
    expect(calls.some((c) => c[0] === "kill" || c[0] === "read")).toBe(false);
  });
  test("reads a bounded output tail", async () => {
    const { manager } = harness();
    const monitor = await manager.create("echo test");
    expect(await manager.readTail(monitor.terminalId, 2)).toEqual(["second", "third"]);
  });
  test("wait uses one bounded hc wait, preserves timeout and exit evidence", async () => {
    const { manager, calls, terminals } = harness();
    const m = await manager.create("echo test");
    expect((await manager.wait(m.id, 2, "ready")).reason).toBe("timeout");
    expect(calls.filter(c => c[0] === "wait")).toEqual([["wait", "t1", "--json", "--timeout", "2", "--output", "ready"]]);
    Object.assign(terminals.get("t1"), { state: "finished", exit_code: 7 });
    expect((await manager.wait(m.id)).exit_code).toBe(7);
    expect(m.status).toBe("error");
    terminals.get("t1").labels = {};
    await expect(manager.wait(m.id)).rejects.toThrow("not owned");
    expect(calls.filter(c => c[0] === "wait")).toHaveLength(2);
  });
  test("watch replacement with [] preserves used wake budget and clears pending evidence", async () => {
    const { manager, terminals } = harness();
    const m = await manager.create("echo test");
    m.watch = { rules: [{ regexp: "error", prompt: "inspect" }], maxWakes: 25, wakes: 4, droppedLines: 0, status: "watching", pending: { key: "pending", firstAt: 0, lastAt: 0, total: 1, counts: [1], lines: ["error"] } };
    await manager.configureWatch(m.id, []);
    expect(m.watch.status).toBe("disabled"); expect(m.watch.wakes).toBe(4); expect(m.watch.pending).toBeUndefined();
    await expect(manager.configureWatch(m.id, [{ regexp: "[", prompt: "inspect" }])).rejects.toThrow();
    expect(m.watch.status).toBe("disabled");
    terminals.get("t1").labels = {};
    await expect(manager.configureWatch(m.id, [])).rejects.toThrow("not owned");
    manager.dispose();
  });
  test("empty commands, aborted requests, and disposal never launch", async () => {
    const { manager, calls } = harness();
    await expect(manager.create(" ")).rejects.toThrow("empty");
    await expect(manager.create("echo test", undefined, undefined, AbortSignal.abort())).rejects.toThrow();
    manager.dispose();
    await expect(manager.create("echo test")).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
