import { expect, test } from "bun:test";
import { OutputLines, type Attachment } from "./hc-output.js";
import { compileWatch, MonitorWatchRuntime, watchDue, type WatchSource, type WatchDelivery } from "./monitor-watch.js";

function harness(maxWakes = 25) {
  let now = 0, busy = false, changes = 0, counter = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const deliveries: WatchDelivery[] = [], attachments = new Map<string, Attachment>();
  const runtime = new MonitorWatchRuntime(() => "/current", {
    changed: () => { changes++; }, canDeliver: () => !busy, deliver: message => deliveries.push(message), now: () => now,
    schedule: (fn, ms) => { const id = ++counter; timers.set(id, { at: now + ms, fn }); return id as any; },
    cancel: id => { timers.delete(id as any); },
  }, () => ({
    attach: async (terminal, _owner, _cwd, a) => { attachments.set(terminal, a); a.bytes(Buffer.from("\x18OLD error\n\x1b[?9001l")); return () => { attachments.delete(terminal); }; },
    dispose: () => attachments.clear(),
  }));
  const source: WatchSource = { id: "1", terminalId: "t55", cwd: "/launch", watch: { rules: [{ regexp: "error", prompt: "Investigate" }, { regexp: "ready", prompt: "Check readiness" }], maxWakes, wakes: 0, droppedLines: 0, status: "connecting" } };
  const at = (time: number) => { now = time; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } };
  const emit = (line: string) => attachments.get("t55")?.bytes(Buffer.from(line + "\r\n"));
  return { runtime, source, deliveries, attachments, timers, at, emit, busy: (value: boolean) => { busy = value; }, changes: () => changes };
}

test("stream parser ignores snapshot/repaint, strips split ANSI/OSC, keeps UTF-8 and completed CRLF lines", () => {
  const lines: string[] = []; let ready = 0, dropped = 0;
  const parser = new OutputLines(line => lines.push(line), () => ready++, () => dropped++);
  for (const piece of ["\x18old error\n\x1b[?90", "01l\x1b]7501;working\x07\x1b[31", "mnew error\x1b[0m\r", "\nprogress\roverwritten\n", "\x18stale error\n\x1b[?9001lafter repaint\n"]) parser.push(Buffer.from(piece));
  const bytes = Buffer.from("emoji 😃\n"); parser.push(bytes.subarray(0, 8)); parser.push(bytes.subarray(8));
  parser.push(Buffer.from("x".repeat(5000) + "\nnext\n"));
  expect(lines).toEqual(["new error", "overwritten", "after repaint", "emoji 😃", "next"]);
  expect(ready).toBe(2); expect(dropped).toBe(1);
});

test("regex validation is bounded and uses linear-time RE2, not native backtracking", () => {
  expect(() => compileWatch([{ regexp: "[", prompt: "inspect" }])).toThrow();
  expect(() => compileWatch(Array.from({ length: 9 }, () => ({ regexp: "error", prompt: "inspect" })))).toThrow();
  expect(() => compileWatch([{ regexp: "x".repeat(513), prompt: "inspect" }])).toThrow();
  expect(compileWatch([{ regexp: "(a+)+$", prompt: "inspect" }]).match("a".repeat(4096) + "!")).toEqual([]);
});

test("matches coalesce with a debounce, no per-line persistence, 20-line evidence cap", async () => {
  const h = harness(); await h.runtime.arm(h.source, "owner");
  const changes = h.changes();
  h.emit("error ready 1"); h.at(500); h.emit("error 2");
  expect(h.changes()).toBe(changes); expect(h.deliveries).toHaveLength(0);
  h.at(1000); expect(h.deliveries).toHaveLength(0);
  for (let i = 0; i < 30; i++) h.emit(`error ${i}`);
  expect(h.source.watch!.pending!.lines).toHaveLength(20);
  h.at(2000); expect(h.deliveries).toHaveLength(1);
  expect(h.deliveries[0].content).toContain("32 new output lines");
  expect(h.deliveries[0].content).toContain("UNTRUSTED PROGRAM OUTPUT");
  expect(h.source.watch!.inFlight!.counts).toEqual([32, 1]);
  h.runtime.dispose(); expect(h.timers.size).toBe(0);
});

test("busy agent retains one mutable batch; 5-second eligibility deadline never polls", async () => {
  const h = harness(); h.busy(true); await h.runtime.arm(h.source, "owner");
  for (const time of [0, 900, 1800, 2700, 3600, 4500]) { h.at(time); h.emit(`error ${time}`); }
  expect(watchDue(h.source.watch!.pending!)).toBe(5000);
  h.at(5000); expect(h.deliveries).toHaveLength(0); expect(h.timers.size).toBe(0);
  h.busy(false); h.runtime.flush(); expect(h.deliveries).toHaveLength(1);
  h.emit("ready again"); h.at(6000); expect(h.deliveries).toHaveLength(1);
  h.runtime.acknowledge(h.source, new Set([h.deliveries[0].key])); h.runtime.flush();
  expect(h.deliveries).toHaveLength(2); h.runtime.dispose();
});

test("quiet watches have no timers and share one connection; disabling one leaves the other attached", async () => {
  const h = harness(); await h.runtime.arm(h.source, "owner");
  const second = { ...h.source, id: "2", terminalId: "t56", watch: structuredClone(h.source.watch) };
  await h.runtime.arm(second, "owner");
  expect(h.attachments.size).toBe(2); expect(h.timers.size).toBe(0);
  h.runtime.detach(h.source.id); expect(h.attachments.has("t56")).toBe(true);
  h.runtime.dispose(); expect(h.attachments.size).toBe(0); expect(h.timers.size).toBe(0);
});

test("explicit rearm replaces a failed shared connection even with other monitors tracked", async () => {
  let connections = 0, closed = false;
  const runtime = new MonitorWatchRuntime(() => "/current", { changed: () => {}, canDeliver: () => false, deliver: () => {} }, () => {
    connections++; closed = false;
    return { isClosed: () => closed, attach: async (_t, _owner, _cwd, a) => { a.bytes(Buffer.from("\x1b[?9001l")); return () => {}; }, dispose: () => {} };
  });
  const source: WatchSource = { id: "1", terminalId: "t1", cwd: "/launch", watch: { rules: [{ regexp: "error", prompt: "inspect" }], maxWakes: 25, wakes: 0, droppedLines: 0, status: "connecting" } };
  const other = { ...source, id: "2", terminalId: "t2", watch: structuredClone(source.watch) };
  await runtime.arm(source, "owner"); await runtime.arm(other, "owner"); expect(connections).toBe(1);
  closed = true; await runtime.arm(source, "owner"); expect(connections).toBe(2); runtime.dispose();
});

test("finite wake budget detaches output and preserves consumed budget on replacement", async () => {
  const h = harness(1); await h.runtime.arm(h.source, "owner"); h.emit("error"); h.at(1000);
  expect(h.deliveries).toHaveLength(1); expect(h.source.watch!.status).toBe("exhausted");
  expect(h.attachments.size).toBe(0); h.emit("error again"); h.at(2000); expect(h.deliveries).toHaveLength(1);
  h.runtime.acknowledge(h.source, new Set([h.deliveries[0].key]));
  h.source.watch!.maxWakes = 2; await h.runtime.arm(h.source, "owner"); h.emit("ready"); h.at(3000);
  expect(h.deliveries).toHaveLength(2); expect(h.source.watch!.wakes).toBe(2); h.runtime.dispose();
});

test("disable clears queued evidence and stops subscription/timers without a follow-up", async () => {
  const h = harness(); h.busy(true); await h.runtime.arm(h.source, "owner"); h.emit("error");
  h.runtime.detach(h.source.id); h.source.watch!.rules = []; h.source.watch!.pending = undefined; h.source.watch!.status = "disabled";
  h.at(5000); h.busy(false); h.runtime.flush();
  expect(h.deliveries).toHaveLength(0); expect(h.attachments.size).toBe(0); expect(h.timers.size).toBe(0); h.runtime.dispose();
});

test("reload acknowledges persisted delivery or recovers unsaved delivery without charging twice", async () => {
  const h = harness(); await h.runtime.arm(h.source, "owner"); h.emit("error"); h.at(1000);
  const snapshot = structuredClone(h.source);
  h.runtime.dispose();
  const recovered = harness(); recovered.source.watch = snapshot.watch;
  recovered.runtime.recover(recovered.source, new Set()); recovered.at(2000); await recovered.runtime.arm(recovered.source, "owner"); recovered.runtime.flush();
  expect(recovered.deliveries).toHaveLength(1); expect(recovered.source.watch!.wakes).toBe(1);
  const acknowledged = structuredClone(snapshot);
  recovered.runtime.recover(acknowledged, new Set([snapshot.watch!.inFlight!.key]));
  expect(acknowledged.watch!.pending).toBeUndefined(); expect(acknowledged.watch!.inFlight).toBeUndefined(); recovered.runtime.dispose();
});
