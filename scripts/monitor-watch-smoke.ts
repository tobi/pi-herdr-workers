import { strict as assert } from "node:assert";
import { HerdrMonitorManager } from "../loop/runtime/herdr-monitor.ts";
import { hcShell } from "../loop/runtime/hc-output.ts";
const cwd = process.cwd();
const exec = async (cmd: string, args: string[] = [], opts: any = {}) => {
  assert.equal(cmd, "bash"); assert.equal(opts.cwd, cwd);
  const p = Bun.spawn([cmd, ...args], { cwd: opts.cwd, stdout: "pipe", stderr: "pipe", signal: opts.signal });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, code, killed: false };
};
const hc = (args: string[]) => exec("bash", hcShell(args), { cwd });
let manager = new HerdrMonitorManager(exec as any, () => cwd);
let terminal: string | undefined;
const deliveries: any[] = [];
let notify: (() => void) | undefined;
let busy = false;
const hooks = { canDeliver: () => !busy, deliver: (m: any) => { deliveries.push(m); notify?.(); } };
const observed = (predicate: () => boolean) => {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { notify = undefined; reject(new Error("watch smoke timed out")); }, 6000);
    notify = () => { if (predicate()) { clearTimeout(timer); notify = undefined; resolve(); } };
  });
};
try {
  manager.setWatchHooks(hooks); manager.onChange = () => notify?.();
  const m = await manager.create("stty -echo; cat", "watch smoke", cwd); terminal = m.terminalId;
  await hc(["send", terminal, "old error before watching"]);
  await manager.configureWatch(m.id, [{ regexp: "error", prompt: "Inspect errors" }, { regexp: "ready", prompt: "Inspect readiness" }], 2);
  await observed(() => m.watch?.status === "watching");
  busy = true;
  await hc(["send", terminal, "new error ready"]);
  await hc(["send", terminal, "another error"]);
  await observed(() => m.watch?.pending?.total === 2);
  busy = false; manager.flushWatches();
  await observed(() => deliveries.length === 1);
  assert.equal(m.watch!.inFlight!.total, 2);
  assert.deepEqual(m.watch!.inFlight!.counts, [2, 1]);
  assert(!deliveries[0].content.includes("old error before watching"));
  manager.acknowledgeWatches(new Set([deliveries[0].key]));
  const saved = manager.snapshot(); manager.dispose();
  manager = new HerdrMonitorManager(exec as any, () => cwd); manager.restore(saved); manager.setWatchHooks(hooks); manager.onChange = () => notify?.();
  await manager.resumeWatches(new Set([deliveries[0].key]));
  const restored = manager.get(m.id)!;
  await observed(() => restored.watch?.status === "watching");
  assert.equal(deliveries.length, 1);
  await hc(["send", terminal, "fresh error after reload"]);
  await observed(() => deliveries.length === 2);
  assert.equal(restored.watch!.wakes, 2); assert.equal(restored.watch!.status, "exhausted");
  manager.acknowledgeWatches(new Set(deliveries.map(m => m.key)));
  await manager.configureWatch(m.id, [{ regexp: "ready", prompt: "new rule" }], 3);
  await observed(() => restored.watch?.status === "watching");
  await manager.configureWatch(m.id, []);
  assert.equal(restored.watch!.status, "disabled"); assert.equal(restored.watch!.wakes, 2);
  await hc(["send", terminal, "ready ignored after disabling"]);
  manager.flushWatches(); assert.equal(deliveries.length, 2);
  console.log("PASS live socket watches: late add, two rules/one coalesced batch, old snapshot ignored, reload no replay, finite budget, explicit rearm, [] disable; every hc command shell/current-cwd");
} finally {
  manager.dispose();
  if (terminal) { await hc(["kill", terminal]); await hc(["rm", terminal]); }
}
