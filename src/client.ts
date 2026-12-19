import { Socket } from "node:net";
import { EventEmitter } from "node:events";
import { RCP_PORT, parseLine, parseParam, formatGet, formatSet, type RcpLine } from "./protocol.js";

export interface CachedValue {
  value: string;
  text?: string;
  at: number; // epoch ms
  source: "get" | "set" | "notify";
}

export interface ChangeEvent {
  seq: number;
  at: string; // ISO time
  kind: "param" | "scene";
  address: string;
  x?: number; // 0-based
  y?: number;
  value: string;
  text?: string;
}

interface Pending {
  line: string;
  match: (l: RcpLine) => boolean;
  resolve: (l: RcpLine) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
}

export interface ClientOptions {
  host: string;
  port?: number;
  timeoutMs?: number;
  keepAliveMs?: number;
  autoReconnect?: boolean;
  log?: (msg: string) => void;
}

const key = (a: string, x: number, y: number) => `${a}|${x}|${y}`;

/**
 * TCP client for the Yamaha RCP protocol.
 * - One request in flight at a time: the console's ERROR replies do not say which request failed,
 *   so strict serialisation is the only reliable way to attribute errors.
 * - Requests are never queued while disconnected: a stale write replayed minutes later on a live show is dangerous.
 * - NOTIFY lines (changes made on the console surface, by StageMix, Editor or another controller) update the cache
 *   and the change log, which is how the MCP gets feedback.
 */
export class Dm7Client extends EventEmitter {
  host: string;
  port: number;
  private timeoutMs: number;
  private keepAliveMs: number;
  private autoReconnect: boolean;
  private log: (m: string) => void;

  private socket?: Socket;
  private buffer = "";
  private queue: Pending[] = [];
  private inFlight?: Pending;
  private connecting?: Promise<void>;
  private reconnectTimer?: NodeJS.Timeout;
  private kaTimer?: NodeJS.Timeout;
  private backoff = 1000;
  private closedByUser = false;
  private lastRx = 0;

  connected = false;
  info: Record<string, string> = {};
  scenes: Record<string, string> = {};
  cache = new Map<string, CachedValue>();
  meters = new Map<string, { at: number; bytes: number[] }>();
  changes: ChangeEvent[] = [];
  private seq = 0;
  lastError?: string;

  constructor(opts: ClientOptions) {
    super();
    this.host = opts.host;
    this.port = opts.port ?? RCP_PORT;
    this.timeoutMs = opts.timeoutMs ?? 2500;
    this.keepAliveMs = opts.keepAliveMs ?? 10000;
    this.autoReconnect = opts.autoReconnect ?? true;
    this.log = opts.log ?? (() => {});
  }

  /** Connect if needed. Resolves once the console answered the handshake. */
  async ensureConnected(): Promise<void> {
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    if (!this.host) throw new Error("No console address configured. Set DM7_HOST or call dm7_connect.");
    this.connecting = this.open().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  setTarget(host: string, port = RCP_PORT) {
    this.close();
    this.host = host;
    this.port = port;
    this.closedByUser = false;
    this.cache.clear();
    this.info = {};
    this.scenes = {};
  }

  private open(): Promise<void> {
    this.closedByUser = false;
    return new Promise((resolve, reject) => {
      const s = new Socket();
      s.setNoDelay(true);
      s.setKeepAlive(true, 5000);
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        s.destroy();
        reject(new Error(`Cannot reach console at ${this.host}:${this.port} (${e.message})`));
      };
      const t = setTimeout(() => fail(new Error("connection timeout")), this.timeoutMs);
      s.once("error", fail);
      s.connect(this.port, this.host, async () => {
        clearTimeout(t);
        s.removeListener("error", fail);
        this.socket = s;
        this.backoff = 1000;
        this.lastRx = Date.now();
        s.on("data", (d) => this.onData(d));
        s.on("error", (e) => {
          this.lastError = e.message;
          this.log(`socket error: ${e.message}`);
        });
        s.on("close", () => this.onClose());
        try {
          await this.handshake();
          if (this.socket !== s) throw new Error("connection closed during handshake");
          this.connected = true;
          settled = true;
          this.startKeepAlive();
          this.emit("connected");
          resolve();
        } catch (e) {
          settled = true;
          this.close();
          reject(e as Error);
        }
      });
    });
  }

  private async handshake() {
    // DM7 scene numbers are text ("5.00"); without this the scene commands answer in a numeric mode.
    await this.request('scpmode sstype "text"', (l) => l.action === "scpmode").catch(() => undefined);
    for (const field of ["productname", "devicename", "version"]) {
      try {
        const r = await this.request(`devinfo ${field}`, (l) => l.action === "devinfo");
        this.info[field] = r.tokens.slice(3).join(" ");
      } catch {
        /* optional */
      }
    }
    try {
      const r = await this.request("devstatus runmode", (l) => l.action === "devstatus");
      this.info.runmode = r.tokens.slice(3).join(" ");
    } catch {
      /* optional */
    }
    for (const bank of ["scene_a", "scene_b"]) {
      try {
        const r = await this.request(`sscurrentt_ex ${bank}`, (l) => l.action === "sscurrentt_ex");
        if (r.tokens[3] !== undefined) this.scenes[bank] = r.tokens[3];
      } catch {
        /* scene_b only exists in split mode */
      }
    }
  }

  private startKeepAlive() {
    clearInterval(this.kaTimer);
    this.kaTimer = setInterval(() => {
      if (!this.connected) return;
      if (Date.now() - this.lastRx < this.keepAliveMs) return;
      this.request("devstatus runmode", (l) => l.action === "devstatus").catch((e) => {
        this.log(`keepalive failed: ${e.message}`);
        this.socket?.destroy();
      });
    }, this.keepAliveMs);
    this.kaTimer.unref();
  }

  private onClose() {
    const wasConnected = this.connected || !!this.socket;
    this.connected = false;
    this.socket = undefined;
    clearInterval(this.kaTimer);
    const err = new Error("Connection to console lost; command not sent/confirmed");
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      this.inFlight.reject(err);
      this.inFlight = undefined;
    }
    for (const p of this.queue.splice(0)) p.reject(err);
    if (wasConnected) this.emit("disconnected");
    if (this.autoReconnect && !this.closedByUser && this.host) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        this.ensureConnected().catch((e) => {
          this.lastError = e.message;
          this.backoff = Math.min(this.backoff * 2, 10000);
          this.onClose();
        });
      }, this.backoff);
      this.reconnectTimer.unref();
    }
  }

  close() {
    this.closedByUser = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.kaTimer);
    this.socket?.destroy();
    this.socket = undefined;
    this.connected = false;
  }

  private onData(d: Buffer) {
    this.lastRx = Date.now();
    this.buffer += d.toString("latin1");
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "");
      if (!line.trim()) continue;
      this.emit("raw", line);
      this.handleLine(parseLine(line));
    }
  }

  private handleLine(l: RcpLine) {
    if (l.status === "NOTIFY") return this.handleNotify(l);

    if ((l.status === "OK" || l.status === "OKM") && (l.action === "get" || l.action === "set")) {
      const p = parseParam(l);
      if (p) this.cache.set(key(p.address, p.x, p.y), { value: p.value, text: p.text, at: Date.now(), source: l.action as "get" | "set" });
    }

    const pending = this.inFlight;
    if (!pending) return;
    if (l.status === "ERROR") {
      this.finish(pending);
      pending.reject(new Error(`Console refused "${pending.line}": ${l.raw}`));
      return;
    }
    if (pending.match(l)) {
      this.finish(pending);
      pending.resolve(l);
    }
  }

  private handleNotify(l: RcpLine) {
    const at = new Date().toISOString();
    if (l.action === "set" || l.action === "get") {
      const p = parseParam(l);
      if (!p) return;
      this.cache.set(key(p.address, p.x, p.y), { value: p.value, text: p.text, at: Date.now(), source: "notify" });
      this.pushChange({ seq: 0, at, kind: "param", address: p.address, x: p.x, y: p.y, value: p.value, text: p.text });
    } else if (l.action === "sscurrentt_ex" || l.action === "sscurrent_ex" || l.action === "ssrecallt_ex") {
      const bank = l.tokens[2];
      const val = l.tokens[3] ?? "";
      if (bank) this.scenes[bank] = val;
      this.pushChange({ seq: 0, at, kind: "scene", address: bank ?? "scene", value: val });
    } else if (l.action === "mtr") {
      const address = l.tokens[2];
      // Same layout as the Bitfocus Companion parser: token 3 is a label, levels follow as hex bytes.
      const bytes = l.tokens.slice(4).map((h) => parseInt(h, 16)).filter((n) => Number.isFinite(n));
      if (address) this.meters.set(address, { at: Date.now(), bytes });
    }
  }

  private pushChange(c: ChangeEvent) {
    c.seq = ++this.seq;
    this.changes.push(c);
    if (this.changes.length > 1000) this.changes.splice(0, this.changes.length - 1000);
    this.emit("change", c);
  }

  private finish(p: Pending) {
    clearTimeout(p.timer);
    this.inFlight = undefined;
    setImmediate(() => this.pump());
  }

  private pump() {
    if (this.inFlight || !this.queue.length) return;
    if (!this.socket) {
      for (const p of this.queue.splice(0)) p.reject(new Error("Not connected to console"));
      return;
    }
    const p = this.queue.shift()!;
    this.inFlight = p;
    p.timer = setTimeout(() => {
      if (this.inFlight === p) {
        this.inFlight = undefined;
        p.reject(new Error(`No reply from console for "${p.line}" (timeout ${this.timeoutMs} ms). Connection reset to stay in sync.`));
        // A late reply could otherwise be attributed to the next request: drop the link and resync.
        this.socket?.destroy();
      }
    }, this.timeoutMs);
    this.socket.write(p.line + "\n");
    this.log(`> ${p.line}`);
  }

  /** Send one raw line and wait for the reply matched by `match`. */
  request(line: string, match: (l: RcpLine) => boolean): Promise<RcpLine> {
    if (/[\r\n]/.test(line)) return Promise.reject(new Error("Command may not contain line breaks"));
    if (!this.socket) return Promise.reject(new Error("Not connected to console"));
    return new Promise((resolve, reject) => {
      this.queue.push({ line, match, resolve, reject });
      this.pump();
    });
  }

  async get(address: string, x: number, y: number): Promise<{ value: string; text?: string }> {
    await this.ensureConnected();
    const r = await this.request(formatGet(address, x, y), (l) => {
      const p = parseParam(l);
      return l.action === "get" && !!p && p.address === address && p.x === x && p.y === y;
    });
    const p = parseParam(r)!;
    return { value: p.value, text: p.text };
  }

  async set(address: string, x: number, y: number, value: string | number, isString: boolean): Promise<{ value: string }> {
    await this.ensureConnected();
    const r = await this.request(formatSet(address, x, y, value, isString), (l) => {
      const p = parseParam(l);
      return l.action === "set" && !!p && p.address === address && p.x === x && p.y === y;
    });
    return { value: parseParam(r)!.value };
  }

  async command(line: string, action: string): Promise<RcpLine> {
    await this.ensureConnected();
    return this.request(line, (l) => l.action === action);
  }

  cached(address: string, x: number, y: number): CachedValue | undefined {
    return this.cache.get(key(address, x, y));
  }
}
