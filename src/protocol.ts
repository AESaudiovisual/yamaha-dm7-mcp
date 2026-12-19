/**
 * Yamaha RCP (Remote Control Protocol) helpers for DM7 / DM5 consoles.
 *
 * Wire format (TCP 49280, one ASCII line per message, terminated by "\n"):
 *   -> set MIXER:Current/InCh/Fader/Level 0 0 -1000
 *   <- OK set MIXER:Current/InCh/Fader/Level 0 0 -1000
 *   -> get MIXER:Current/InCh/Label/Name 0 0
 *   <- OK get MIXER:Current/InCh/Label/Name 0 0 "VOX"
 *   <- NOTIFY set MIXER:Current/InCh/Fader/On 3 0 0     (change made on the console or by another client)
 *   <- ERROR set InvalidArgument                        (errors do not say which request failed)
 * X and Y indexes are 0-based on the wire. This package exposes 1-based numbers to users.
 */

export const RCP_PORT = 49280;
export const NEG_INF = -32768;

/** Split a line into tokens, keeping quoted strings together (quotes removed). */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

export interface RcpLine {
  status: "OK" | "OKM" | "NOTIFY" | "ERROR" | "UNKNOWN";
  action: string;
  tokens: string[];
  raw: string;
}

export function parseLine(raw: string): RcpLine {
  const tokens = tokenize(raw.trim());
  const s = (tokens[0] ?? "").toUpperCase();
  const status = (["OK", "OKM", "NOTIFY", "ERROR"].includes(s) ? s : "UNKNOWN") as RcpLine["status"];
  return { status, action: tokens[1] ?? "", tokens, raw };
}

/** Parameter message: <status> set|get <address> <x> <y> <value> [textValue] */
export interface ParamMessage {
  address: string;
  x: number;
  y: number;
  value: string;
  text?: string;
}

export function parseParam(l: RcpLine): ParamMessage | null {
  if (l.action !== "set" && l.action !== "get") return null;
  const [, , address, x, y, value, text] = l.tokens;
  if (!address || x === undefined || y === undefined) return null;
  return { address, x: Number(x), y: Number(y), value: value ?? "", text };
}

/** Characters allowed in an RCP address. Anything else is refused (prevents command injection). */
const ADDRESS_RE = /^[A-Za-z0-9_:/]+$/;

export function assertSafeAddress(address: string): void {
  if (!ADDRESS_RE.test(address)) throw new Error(`Invalid RCP address: ${JSON.stringify(address)}`);
}

/** Strings are sent quoted. Quotes, backslashes and control characters (CR/LF would inject a new command) are refused. */
export function quoteString(s: string): string {
  if (/["\\\x00-\x1f\x7f]/.test(s)) throw new Error("Text may not contain quotes, backslashes or control characters");
  if (!/^[\x20-\x7e]*$/.test(s)) throw new Error("Only plain ASCII text is supported by the console protocol");
  return `"${s}"`;
}

export function formatSet(address: string, x: number, y: number, value: string | number, isString: boolean): string {
  assertSafeAddress(address);
  const v = isString ? quoteString(String(value)) : String(Math.trunc(Number(value)));
  if (!isString && !Number.isFinite(Number(value))) throw new Error(`Not a number: ${value}`);
  return `set ${address} ${x} ${y} ${v}`;
}

export function formatGet(address: string, x: number, y: number): string {
  assertSafeAddress(address);
  return `get ${address} ${x} ${y}`;
}

/** dB <-> console integer (dB x 100, -32768 = -inf). */
export function dbToRaw(db: number | "-inf", min = -13800, max = 1000): number {
  if (db === "-inf" || db === -Infinity) return NEG_INF;
  if (!Number.isFinite(db)) throw new Error(`Invalid dB value: ${db}`);
  const raw = Math.round(db * 100);
  if (raw < min) return NEG_INF;
  if (raw > max) throw new Error(`${db} dB is above the console maximum (${max / 100} dB)`);
  return raw;
}

export function rawToDb(raw: number): number | "-inf" {
  return raw <= NEG_INF ? "-inf" : raw / 100;
}

/** DM7 scene numbers are text "x.xx" (1.00 – 499.99). */
export function formatSceneNumber(n: string | number): string {
  const v = typeof n === "number" ? n : Number(String(n).trim());
  if (!Number.isFinite(v) || v < 0 || v >= 500) throw new Error(`Invalid scene number: ${n}`);
  return v.toFixed(2);
}

/** Parse "1-8,12,15-16" or [1,2,3] into a sorted list of unique integers. */
export function parseChannelList(input: string | number | number[], max: number): number[] {
  const parts: number[] = [];
  if (Array.isArray(input)) parts.push(...input);
  else if (typeof input === "number") parts.push(input);
  else {
    for (const chunk of input.split(/[,\s]+/).filter(Boolean)) {
      const m = chunk.match(/^(\d+)(?:-(\d+))?$/);
      if (!m) throw new Error(`Invalid channel list: ${input}`);
      const a = Number(m[1]);
      const b = m[2] ? Number(m[2]) : a;
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) parts.push(i);
    }
  }
  const uniq = [...new Set(parts)].sort((a, b) => a - b);
  for (const n of uniq) if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`Channel ${n} out of range 1-${max}`);
  return uniq;
}
