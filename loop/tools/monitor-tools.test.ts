import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMonitorTools } from "./monitor-tools.js";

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
      expect(names).toEqual(terminalId ? ["MonitorCreate", "MonitorList", "MonitorStop"] : []);
    } finally {
      if (previousId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = previousId;
      if (previousHerdr === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = previousHerdr;
    }
  });
}
