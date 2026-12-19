#!/usr/bin/env node
/**
 * Small DM7 RCP simulator, for testing without a console.
 * It behaves like the console for the commands this MCP uses and broadcasts NOTIFY messages
 * to the other connected clients, like the real console does. It is NOT a full emulation.
 *   node dist/simulator.js [port]
 * Type "set <address> <x> <y> <value>" on its stdin to simulate a move on the console surface.
 */
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { PARAMS, isTextParam, type ParamDef } from "./params.js";
import { tokenize } from "./protocol.js";

const q = (s: string) => `"${s}"`;

export interface Simulator {
  port: number;
  /** Change a value as if someone moved it on the console (NOTIFY to every client). */
  surfaceSet(address: string, x: number, y: number, value: string | number): void;
  state: Map<string, string>;
  close(): Promise<void>;
  received: string[];
}

export function startSimulator(port = 49280): Promise<Simulator> {
  const params = new Map(PARAMS.filter((p) => p.kind === "prminfo").map((p) => [p.address, p]));
  const state = new Map<string, string>();
  const clients = new Set<Socket>();
  const received: string[] = [];
  const scenes: Record<string, number> = { scene_a: 1 };

  const initial = (p: ParamDef, x: number): string => {
    if (p.address.endsWith("Label/Name")) return `${p.address.split("/")[1]} ${x + 1}`;
    if (p.address.endsWith("Label/Color")) return "Blue";
    if (p.address.endsWith("Label/Icon")) return "Blank";
    return p.default;
  };
  const k = (a: string, x: number, y: number) => `${a}|${x}|${y}`;
  const value = (p: ParamDef, x: number, y: number) => state.get(k(p.address, x, y)) ?? initial(p, x);
  const fmt = (p: ParamDef, v: string) => (isTextParam(p) || p.type === "string" ? q(v) : v);

  const send = (s: Socket, line: string) => s.write(line + "\n");
  const broadcast = (line: string, except?: Socket) => {
    for (const c of clients) if (c !== except) send(c, line);
  };

  function handle(s: Socket, line: string) {
    received.push(line);
    const t = tokenize(line);
    const [cmd] = t;
    switch (cmd) {
      case "scpmode":
        return send(s, `OK scpmode ${t[1]} ${q(t[2] ?? "")}`);
      case "devinfo": {
        const v: Record<string, string> = { productname: "DM7", devicename: "DM7-SIM", version: "V2.00", protocolver: "1.0" };
        return v[t[1]] ? send(s, `OK devinfo ${t[1]} ${q(v[t[1]])}`) : send(s, `ERROR devinfo UnknownParameter`);
      }
      case "devstatus":
        return send(s, `OK devstatus runmode ${q("normal")}`);
      case "prmnum":
        return send(s, `OK prmnum ${Math.max(...[...params.values()].map((p) => p.index)) + 1}`);
      case "prminfo": {
        const p = [...params.values()].find((p) => p.index === Number(t[1]));
        if (!p) return send(s, `ERROR prminfo InvalidArgument`);
        const def = /^-?\d+$/.test(p.default) ? p.default : q(p.default);
        return send(s, `OK prminfo ${p.index} ${q(p.address)} ${p.x} ${p.y} ${p.min} ${p.max} ${def} ${q(p.unit)} ${p.type} any ${p.rw} ${p.scale}`);
      }
      case "get":
      case "set": {
        const [, address, xs, ys, val] = t;
        const p = params.get(address);
        const x = Number(xs);
        const y = Number(ys);
        if (!p) return send(s, `ERROR ${cmd} UnknownAddress`);
        if (!(x >= 0 && x < Math.max(p.x, 1) && y >= 0 && y < Math.max(p.y, 1))) return send(s, `ERROR ${cmd} WrongFormat`);
        if (cmd === "get") return send(s, `OK get ${address} ${x} ${y} ${fmt(p, value(p, x, y))}`);
        if (val === undefined) return send(s, `ERROR set WrongFormat`);
        if (!isTextParam(p) && p.type !== "string") {
          const n = Number(val);
          if (!Number.isInteger(n) || ((n < p.min || n > p.max) && !(p.unit === "dB" && n === -32768))) return send(s, `ERROR set InvalidArgument`);
        }
        state.set(k(address, x, y), val);
        send(s, `OK set ${address} ${x} ${y} ${fmt(p, val)}`);
        return broadcast(`NOTIFY set ${address} ${x} ${y} ${fmt(p, val)}`, s);
      }
      case "sscurrentt_ex": {
        const b = t[1];
        if (scenes[b] === undefined) return send(s, `ERROR sscurrentt_ex InvalidArgument`);
        return send(s, `OK sscurrentt_ex ${b} ${q(scenes[b].toFixed(2))}`);
      }
      case "ssinfot_ex":
        return send(s, `OK ssinfot_ex ${t[1]} ${q(Number(t[2]).toFixed(2))} ${q("")} ${q(`SCENE ${t[2]}`)} ${q("simulated")}`);
      case "ssrecallt_ex":
      case "ssupdatet_ex": {
        const b = t[1];
        const n = Number(t[2]);
        if (scenes[b] === undefined || !(n >= 0 && n < 500)) return send(s, `ERROR ${cmd} InvalidArgument`);
        if (cmd === "ssrecallt_ex") scenes[b] = n;
        send(s, `OK ${cmd} ${b} ${q(n.toFixed(2))}`);
        if (cmd === "ssrecallt_ex") broadcast(`NOTIFY sscurrentt_ex ${b} ${q(n.toFixed(2))}`, s);
        return;
      }
      case "event": {
        const b = t[2];
        if (scenes[b] === undefined) return send(s, `ERROR event InvalidArgument`);
        scenes[b] = Math.max(1, scenes[b] + (t[1].endsWith("RecallInc") ? 1 : -1));
        send(s, `OK event ${t[1]} ${b}`);
        return broadcast(`NOTIFY sscurrentt_ex ${b} ${q(scenes[b].toFixed(2))}`, s);
      }
      case "mtrstart": {
        const address = t[1];
        send(s, `OK mtrstart ${address} ${t[2]}`);
        const count = address.includes("/InCh/") ? 120 : address.includes("/Mix/") ? 48 : address.includes("/Mtrx/") ? 12 : 4;
        let n = 0;
        const timer = setInterval(() => {
          if (s.destroyed || ++n > 5) return clearInterval(timer);
          const bytes = Array.from({ length: count }, (_, i) => (i === 0 ? 220 : i === 1 ? 180 : 0).toString(16).padStart(2, "0"));
          send(s, `NOTIFY mtr ${address} mtr ${bytes.join(" ")}`);
        }, 100);
        return;
      }
      default:
        return send(s, `ERROR ${cmd ?? ""} UnknownCommand`);
    }
  }

  const srv = createServer((s) => {
    clients.add(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) handle(s, l.trim());
    });
    s.on("close", () => clients.delete(s));
    s.on("error", () => clients.delete(s));
  });

  return new Promise((resolve) => {
    srv.listen(port, "127.0.0.1", () => {
      const actual = (srv.address() as { port: number }).port;
      resolve({
        port: actual,
        state,
        received,
        surfaceSet(address, x, y, v) {
          const p = params.get(address);
          if (!p) throw new Error(`unknown ${address}`);
          state.set(k(address, x, y), String(v));
          broadcast(`NOTIFY set ${address} ${x} ${y} ${fmt(p, String(v))}`);
        },
        close: () =>
          new Promise((r) => {
            for (const c of clients) c.destroy();
            srv.close(() => r());
          }),
      });
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const sim = await startSimulator(Number(process.argv[2] ?? 49280));
  console.log(`DM7 simulator listening on 127.0.0.1:${sim.port}`);
  createInterface({ input: process.stdin }).on("line", (l) => {
    const t = tokenize(l);
    if (t[0] === "set" && t.length >= 5) {
      try {
        sim.surfaceSet(t[1], Number(t[2]), Number(t[3]), t[4]);
        console.log("notified");
      } catch (e) {
        console.log((e as Error).message);
      }
    }
  });
}
