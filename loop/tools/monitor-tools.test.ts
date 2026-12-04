import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isReadOnlyMonitorCall, registerMonitorTools } from "./monitor-tools.js";

test("read-only wakes allow inspection/wait but never monitor start/kill", () => {
  for (const op of ["list", "read", "wait"]) expect(isReadOnlyMonitorCall("monitor", { op })).toBe(true);
  for (const op of ["start", "kill", undefined]) expect(isReadOnlyMonitorCall("monitor", { op })).toBe(false);
  expect(isReadOnlyMonitorCall("monitor", null)).toBe(false);
  expect(isReadOnlyMonitorCall("other", { op: "read" })).toBe(false);
  expect(isReadOnlyMonitorCall("monitor", { op: "read", watch: [] })).toBe(false);
  expect(isReadOnlyMonitorCall("monitor", { op: "list", maxWakes: 50 })).toBe(false);
  expect(isReadOnlyMonitorCall("monitor", { op: "watch", watch: [] })).toBe(false);
});

test("one monitor tool routes start/list/read/wait/kill and rejects missing arguments", async () => {
  const previous = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "t42";
  try {
    let tool: any;
    const calls: unknown[] = [];
    const m = { id: "1", terminalId: "t55", command: "echo hello", status: "running" };
    const manager: any = {
      create: async (...args: unknown[]) => { calls.push(["start", ...args]); return m; },
      list: () => [m], get: (id: string) => id === "1" ? m : undefined,
      refresh: async () => m,
      readTail: async (...args: unknown[]) => { calls.push(["read", ...args]); return ["hello"]; },
      wait: async (...args: unknown[]) => { calls.push(["wait", ...args]); return { reason: "timeout", ended: false }; },
      stop: async (...args: unknown[]) => { calls.push(["kill", ...args]); return true; },
      configureWatch: async (id: string, rules: unknown[]) => { calls.push(["watch", id, rules]); (m as any).watch = { status: rules.length ? "watching" : "disabled", rules, wakes: 0, maxWakes: 25 }; return m; },
    };
    registerMonitorTools({ pi: { registerTool: (t: any) => { tool = t; } } as ExtensionAPI, getMonitors: () => manager, updateWidget: () => {} });
    const run = (params: unknown) => tool.execute("call", params, undefined, undefined, { cwd: "/project" });
    expect((await run({ op: "start", command: "echo hello" })).content[0].text).toContain("t55");
    expect((await run({ op: "list" })).content[0].text).toContain("[running]");
    expect((await run({ op: "read", id: "1", lines: 2 })).content[0].text).toBe("hello");
    expect((await run({ op: "wait", id: "1", timeout: 2, output: "ready" })).content[0].text).toContain("timeout");
    expect((await run({ op: "kill", id: "1" })).content[0].text).toContain("kept");
    expect(calls.map((c: any) => c[0])).toEqual(["start", "read", "wait", "kill"]);
    expect((await run({ op: "watch", id: "1", watch: [{ regexp: "error", prompt: "inspect" }] })).content[0].text).toContain("watching");
    await run({ op: "read", id: "1", watch: [] });
    expect((m as any).watch.status).toBe("disabled");
    await expect(run({ op: "watch", id: "1" })).rejects.toThrow("requires watch");
    await expect(run({ op: "read", watch: [] })).rejects.toThrow("requires id");
    await expect(run({ op: "start", command: "never launch", watch: [{ regexp: "[", prompt: "inspect" }] })).rejects.toThrow();
    await expect(run({ op: "start" })).rejects.toThrow("requires command");
    await expect(run({ op: "kill" })).rejects.toThrow("requires id");
    await expect(run({ op: "wait", id: "foreign" })).rejects.toThrow("Unknown monitor");
  } finally {
    if (previous === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = previous;
  }
});

for (const terminalId of [undefined, "", "t42"]) {
  test(`monitor tools ${terminalId ? "are registered in" : "are absent outside"} an hc session (${JSON.stringify(terminalId)})`, () => {
    const previousId = process.env.HC_TERMINAL_ID;
    const previousHerdr = process.env.HERDR_ENV;
    try {
      if (terminalId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = terminalId;
      // The legacy desktop flag alone must not expose hc-only tools.
      process.env.HERDR_ENV = "1";
      const names: string[] = [];
      registerMonitorTools({
        pi: { registerTool: (tool: { name: string }) => { names.push(tool.name); } } as ExtensionAPI,
        getMonitors: () => { throw new Error("Registration must not access the monitor runtime"); },
        updateWidget: () => { throw new Error("Registration must not update UI"); },
      });
      expect(names).toEqual(terminalId ? ["monitor"] : []);
    } finally {
      if (previousId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = previousId;
      if (previousHerdr === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = previousHerdr;
    }
  });
}
