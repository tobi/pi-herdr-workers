import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

const MAX_FRAME = 16 * 1024 * 1024;
export const hcShell = (args: string[]) => ["-c", 'exec hc "$@"', "hc", ...args];

/** Completed, bounded log lines. Snapshot/repaint bytes never become matches. */
export class OutputLines {
  private decoder = new TextDecoder();
  private paint = true;
  private mode: "text" | "esc" | "csi" | "string" | "string-esc" = "text";
  private escape = "";
  private line = "";
  private cr = false;
  private overflow = false;
  constructor(private emit: (line: string) => void, private ready: () => void = () => {}, private dropped: () => void = () => {}) {}
  push(bytes: Uint8Array) {
    for (const c of this.decoder.decode(bytes, { stream: true })) {
      if (c === "\x18") { this.paint = true; this.mode = "text"; this.line = ""; this.cr = false; this.overflow = false; continue; }
      if (this.mode === "string") { if (c === "\x07") this.mode = "text"; else if (c === "\x1b") this.mode = "string-esc"; continue; }
      if (this.mode === "string-esc") { this.mode = c === "\\" ? "text" : "string"; continue; }
      if (this.mode === "esc") {
        this.mode = c === "[" ? "csi" : ["]", "P", "_", "^"].includes(c) ? "string" : "text";
        this.escape = ""; continue;
      }
      if (this.mode === "csi") {
        if (c >= "@" && c <= "~") {
          if (this.paint && this.escape === "?9001" && (c === "h" || c === "l")) { this.paint = false; this.ready(); }
          this.mode = "text";
        } else if (this.escape.length < 128) this.escape += c;
        continue;
      }
      if (c === "\x1b") { this.mode = "esc"; continue; }
      if (this.paint) continue;
      if (c === "\r") { this.cr = true; continue; }
      if (c === "\n") {
        if (this.overflow) this.dropped(); else this.emit(this.line);
        this.line = ""; this.cr = false; this.overflow = false; continue;
      }
      if (this.cr) { this.line = ""; this.overflow = false; this.cr = false; }
      if (c === "\b") { this.line = this.line.slice(0, -1); continue; }
      if (c < " " && c !== "\t" || c >= "\x7f" && c <= "\x9f") continue;
      if (!this.overflow) {
        this.line += c;
        if (this.line.length > 4096) { this.line = ""; this.overflow = true; }
      }
    }
  }
}

export interface Attachment { bytes: (data: Buffer) => void; ended: (error?: Error) => void }
/** One hc-connect shell/socket bridge, multiplexed across all owned watches. No polling. */
export class HcOutputConnection {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private framed = false;
  private serial = 0;
  private replies = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private attachments = new Map<number, Attachment>();
  private opening?: Promise<void>;
  private closed = false;
  private stderr = "";
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  constructor(private cwd: () => string) {}
  private send(channel: number, kind: number, payload: Buffer) {
    if (!this.child || this.closed) throw new Error("hc output connection closed");
    if (this.child.stdin.writableLength > 1024 * 1024) throw new Error("hc output connection backpressure exceeded");
    const h = Buffer.alloc(9); h.writeUInt32LE(channel); h[4] = kind; h.writeUInt32LE(payload.length, 5);
    this.child.stdin.write(Buffer.concat([h, payload]));
  }
  private async open() {
    if (this.opening) return this.opening;
    this.opening = new Promise<void>((resolve, reject) => {
      this.child = spawn("bash", hcShell(["connect"]), { cwd: this.cwd(), stdio: "pipe" });
      this.child.stderr.on("data", chunk => { this.stderr = (this.stderr + chunk.toString()).slice(-2048); });
      this.child.on("error", error => { reject(error); this.fail(error); });
      this.child.on("close", () => { const error = new Error(`hc output connection ended: ${this.stderr}`); reject(error); this.fail(error); });
      const timer = this.handshakeTimer = setTimeout(() => { const error = new Error("hc output handshake timed out"); reject(error); this.fail(error); }, 15000);
      this.child.stdout.on("data", (data: Buffer) => {
        try {
          this.buffer = Buffer.concat([this.buffer, data]);
          if (!this.framed) {
            const end = this.buffer.indexOf(10);
            if (end < 0) { if (this.buffer.length > 65536) throw new Error("oversized hc handshake"); return; }
            const hello = JSON.parse(this.buffer.subarray(0, end).toString());
            if (hello.error) throw new Error(JSON.stringify(hello.error));
            this.buffer = this.buffer.subarray(end + 1); this.framed = true; clearTimeout(timer); resolve();
          }
          while (this.buffer.length >= 9) {
            const channel = this.buffer.readUInt32LE(0), kind = this.buffer[4], len = this.buffer.readUInt32LE(5);
            if (len > MAX_FRAME) throw new Error("oversized hc frame");
            if (this.buffer.length < 9 + len) break;
            const payload = this.buffer.subarray(9, 9 + len); this.buffer = this.buffer.subarray(9 + len);
            if (channel === 0 && kind === 0) {
              const reply = JSON.parse(payload.toString()), pending = this.replies.get(reply.id);
              if (pending) { this.replies.delete(reply.id); clearTimeout(pending.timer); if (reply.error) pending.reject(new Error(JSON.stringify(reply.error))); else pending.resolve(reply.result); }
            } else {
              const a = this.attachments.get(channel);
              if (kind === 0) { a?.bytes(payload); const credit = Buffer.alloc(4); credit.writeUInt32LE(len); this.send(channel, 1, credit); }
              else if (kind === 2) { this.attachments.delete(channel); a?.ended(); }
            }
          }
        } catch (error) { clearTimeout(timer); reject(error); this.fail(error as Error); }
      });
      this.child.stdin.write('{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n');
    });
    return this.opening;
  }
  private async call(method: string, params: unknown, accept?: (result: any) => void): Promise<any> {
    await this.open();
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => { this.replies.delete(id); reject(new Error(`hc ${method} timed out`)); }, 15000);
      this.replies.set(id, { resolve: result => { try { accept?.(result); resolve(result); } catch (error) { reject(error); } }, reject, timer });
      try { this.send(0, 0, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }))); }
      catch (error) { clearTimeout(timer); this.replies.delete(id); reject(error); }
    });
  }
  async attach(terminal: string, owner: string, cwd: string, attachment: Attachment): Promise<() => void> {
    let channel = 0;
    await this.call("terminal.attach", { terminal, caller: process.env.HC_TERMINAL_ID, cols: 200, rows: 120, history: 0, observe: true }, result => {
      channel = result.channel;
      if (!Number.isInteger(channel) || channel <= 0) throw new Error("hc attach returned no channel");
      if (result.terminal?.labels?.["pi-monitor"] !== owner || result.terminal?.cwd !== cwd) {
        this.send(channel, 2, Buffer.alloc(0)); throw new Error("hc output terminal is not owned by this monitor");
      }
      this.attachments.set(channel, attachment); // Installed synchronously, before any following DATA frame.
    });
    return () => { this.attachments.delete(channel); if (!this.closed) this.send(channel, 2, Buffer.alloc(0)); };
  }
  private fail(error: Error) {
    if (this.closed) return;
    this.closed = true;
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    for (const p of this.replies.values()) { clearTimeout(p.timer); p.reject(error); }
    this.replies.clear();
    for (const a of this.attachments.values()) a.ended(error);
    this.attachments.clear(); this.child?.stdin.destroy(); this.child?.kill();
  }
  isClosed() { return this.closed; }
  dispose() { this.fail(new Error("hc watcher disposed")); }
}
