import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Dm7Client } from "./client.js";
import { Safety, type Mode } from "./safety.js";
import {
  CHANNEL_COLORS,
  CHANNEL_TYPES,
  METERS,
  METER_TABLE,
  PARAMS,
  addr,
  isTextParam,
  requireParam,
  type ChannelType,
  type ParamDef,
} from "./params.js";
import { NEG_INF, dbToRaw, formatSceneNumber, formatSet, parseChannelList, quoteString, rawToDb } from "./protocol.js";

export const VERSION = "0.1.0";

interface Op {
  address: string;
  x: number; // 0-based
  y: number; // 0-based
  value: string | number;
  label: string;
  gainChecked?: boolean; // set by dm7_set_gain after the step check
}

type Json = Record<string, unknown> | unknown[];
const ok = (data: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
/** Write results: flagged as an error as soon as one command was not confirmed by the console. */
const done = (r: Json & { failed?: number }) => ({ ...ok(r), isError: !!(r as { failed?: number }).failed });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: `Error: ${(e as Error).message ?? e}` }] });

const chType = z.enum(["inch", "mix", "mtrx", "st", "dca"]).describe("inch=input channel, mix=mix bus, mtrx=matrix, st=stereo master, dca=DCA");
const chList = z
  .union([z.string(), z.number().int(), z.array(z.number().int())])
  .describe('1-based channel numbers: 5, [1,2,3] or "1-8,12"');
const dryRun = z.boolean().optional().describe("true = only show the RCP commands that would be sent");
const dbValue = z.union([z.number(), z.literal("-inf")]);

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

/** Human-friendly value from a raw console value. */
function present(p: ParamDef, raw: string, text?: string): unknown {
  if (isTextParam(p) || p.type === "none") return text ?? raw;
  const n = Number(raw);
  if (!Number.isFinite(n)) return text ?? raw;
  if (p.unit === "dB" && p.scale === 100) return rawToDb(n);
  if (text && text !== raw) return text;
  return p.scale > 1 ? n / p.scale : n;
}

export function createServer(client: Dm7Client, safety: Safety, opts: { logFile?: string } = {}) {
  const server = new McpServer({ name: "yamaha-dm7", version: VERSION });

  const audit = (entry: Record<string, unknown>) => {
    const line = JSON.stringify({ at: new Date().toISOString(), console: `${client.host}:${client.port}`, ...entry });
    console.error(`[dm7] ${line}`);
    if (opts.logFile) {
      try {
        appendFileSync(opts.logFile, line + "\n");
      } catch {
        /* ignore */
      }
    }
  };

  /** Validate an operation against the parameter table. Throws before anything is sent. */
  function validate(op: Op): { p: ParamDef; line: string; isString: boolean } {
    const p = requireParam(op.address);
    if (!p.rw.includes("w")) throw new Error(`${op.address} is read-only`);
    if (op.x < 0 || op.x >= Math.max(p.x, 1)) throw new Error(`${op.label}: X index ${op.x + 1} out of range 1-${p.x}`);
    if (op.y < 0 || op.y >= Math.max(p.y, 1)) throw new Error(`${op.label}: Y index ${op.y + 1} out of range 1-${p.y}`);
    const isString = isTextParam(p) || p.type === "string";
    if (isString) {
      const s = String(op.value);
      quoteString(s);
      if (p.type !== "string" && s.length > p.max && p.max > 0) throw new Error(`${op.label}: text longer than ${p.max} characters`);
    } else {
      const n = Number(op.value);
      if (!Number.isInteger(n)) throw new Error(`${op.label}: value must be an integer (raw console units)`);
      const allowNegInf = p.unit === "dB" && n === NEG_INF;
      if (!allowNegInf && (n < p.min || n > p.max)) throw new Error(`${op.label}: value ${n} out of range ${p.min}..${p.max}`);
      if (p.unit === "dB" && p.scale === 100 && /Level$/.test(p.address)) safety.checkLevel(n, op.label);
      if (op.address.endsWith("/Port/HA/Gain") && !op.gainChecked && safety.cfg.mode !== "full")
        throw new Error(`${op.label}: head-amp gain must be changed with dm7_set_gain (step limit) unless in full mode`);
    }
    return { p, isString, line: formatSet(op.address, op.x, op.y, op.value, isString) };
  }

  /** Validate everything first, then send one by one. */
  async function execute(ops: Op[], dry: boolean | undefined, tool: string, stopOnError = true) {
    if (!ops.length) throw new Error("Nothing to do");
    const checked = ops.map((op) => ({ op, ...validate(op) }));
    if (dry) return { dry_run: true, mode: safety.cfg.mode, commands: checked.map((c) => c.line) };
    safety.assertWrite(tool);
    safety.checkBatch(ops.length);
    const results: Record<string, unknown>[] = [];
    let failed = 0;
    for (const c of checked) {
      try {
        const r = await client.set(c.op.address, c.op.x, c.op.y, c.op.value, c.isString);
        results.push({ target: c.op.label, sent: c.line, confirmed: present(c.p, r.value, r.value) });
      } catch (e) {
        failed++;
        results.push({ target: c.op.label, sent: c.line, error: (e as Error).message });
        if (stopOnError) break;
      }
    }
    audit({ tool, sent: results.length, failed, commands: checked.map((c) => c.line) });
    return { mode: safety.cfg.mode, sent: results.length - failed, failed, not_sent: checked.length - results.length, results };
  }

  async function read(address: string, x: number, y: number) {
    const p = requireParam(address);
    const r = await client.get(address, x, y);
    return present(p, r.value, r.text);
  }

  const channels = (type: ChannelType, list: unknown) => parseChannelList(list as string, CHANNEL_TYPES[type].count);
  const name = (type: ChannelType, ch: number) => `${CHANNEL_TYPES[type].label} ${ch}`;

  // ---------------------------------------------------------------- status & connection
  server.registerTool(
    "dm7_status",
    {
      title: "Console status",
      description:
        "Connection state, console model/firmware/name, current scene, safety mode and number of changes received from the console. Connects if needed.",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      let connectError: string | undefined;
      try {
        await client.ensureConnected();
      } catch (e) {
        connectError = (e as Error).message;
      }
      return ok({
        connected: client.connected,
        console: `${client.host || "(not set)"}:${client.port}`,
        error: connectError,
        device: client.info,
        current_scene: client.scenes,
        safety: safety.cfg,
        changes_received: client.changes.length,
        last_change_seq: client.changes.at(-1)?.seq ?? 0,
        server_version: VERSION,
      });
    },
  );

  server.registerTool(
    "dm7_connect",
    {
      title: "Connect to a console",
      description: "Point the server at a DM7/DM5 console (its 'For Mixer Control' IP address) and connect.",
      inputSchema: { host: z.string().describe("Console IP address, e.g. 192.168.0.128"), port: z.number().int().optional().describe("Default 49280") },
      annotations: { ...READ, idempotentHint: false },
    },
    async ({ host, port }) => {
      try {
        if (!/^[A-Za-z0-9.\-:]+$/.test(host)) throw new Error("Invalid host");
        client.setTarget(host, port ?? 49280);
        await client.ensureConnected();
        return ok({ connected: true, console: `${host}:${client.port}`, device: client.info, current_scene: client.scenes });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_disconnect",
    {
      title: "Disconnect",
      description: "Close the connection to the console (frees a remote-control slot). The next command reconnects.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      client.close();
      return ok({ connected: false });
    },
  );

  server.registerTool(
    "dm7_set_mode",
    {
      title: "Set safety mode",
      description:
        "readonly = nothing can be changed (default). safe = changes allowed with a fader/send ceiling, a head-amp gain step limit and no scene store. " +
        "full = no limits (only if DM7_MAX_MODE allows it). Only switch modes when the user explicitly asks.",
      inputSchema: { mode: z.enum(["readonly", "safe", "full"]) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ mode }) => {
      try {
        safety.setMode(mode as Mode);
        audit({ tool: "dm7_set_mode", mode });
        return ok({ mode: safety.cfg.mode, limits: safety.cfg });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------------------------------------------------------------- channels: read
  server.registerTool(
    "dm7_get_channels",
    {
      title: "Read channels",
      description:
        "Read the live state of channels from the console: name, colour, on/off, fader level in dB. " +
        "For input channels you can also ask for gain, hpf, pan and dca assignments.",
      inputSchema: {
        type: chType,
        channels: chList,
        fields: z
          .array(z.enum(["name", "color", "on", "level", "gain", "hpf", "pan", "dca"]))
          .optional()
          .describe("Default: name, color, on, level"),
      },
      annotations: READ,
    },
    async ({ type, channels: list, fields }) => {
      try {
        const t = type as ChannelType;
        const chs = channels(t, list);
        if (chs.length > 120) throw new Error("Too many channels");
        const want = new Set(fields ?? ["name", "color", "on", "level"]);
        const out: Record<string, unknown>[] = [];
        for (const ch of chs) {
          const x = ch - 1;
          const row: Record<string, unknown> = { channel: ch };
          if (want.has("name")) row.name = await read(addr(t, "Label/Name"), x, 0);
          if (want.has("color")) row.color = await read(addr(t, "Label/Color"), x, 0);
          if (want.has("on")) row.on = Number(await read(addr(t, "Fader/On"), x, 0)) === 1;
          if (want.has("level")) row.level_db = await read(addr(t, "Fader/Level"), x, 0);
          if (t === "inch") {
            if (want.has("gain")) row.gain_db = await read(addr(t, "Port/HA/Gain"), x, 0);
            if (want.has("hpf")) {
              row.hpf_on = Number(await read(addr(t, "HPF/On"), x, 0)) === 1;
              row.hpf_hz = await read(addr(t, "HPF/Freq"), x, 0);
            }
            if (want.has("pan")) row.pan = await read(addr(t, "ToSt/Pan"), x, 0);
          }
          if (want.has("dca") && t !== "dca") {
            const dcas: number[] = [];
            for (let d = 0; d < 24; d++) if (Number(await read(addr(t, "DCA/Assign"), x, d)) === 1) dcas.push(d + 1);
            row.dca = dcas;
          }
          out.push(row);
        }
        return ok({ type: CHANNEL_TYPES[t].label, channels: out });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------------------------------------------------------------- channels: write
  server.registerTool(
    "dm7_set_fader",
    {
      title: "Set fader level",
      description:
        "Set the fader of one or more channels. Give an absolute level in dB (or \"-inf\") or a relative change with delta_db. " +
        "In safe mode levels above the ceiling are refused. Returns the level confirmed by the console.",
      inputSchema: { type: chType, channels: chList, db: dbValue.optional(), delta_db: z.number().optional(), dry_run: dryRun },
      annotations: WRITE,
    },
    async ({ type, channels: list, db, delta_db, dry_run }) => {
      try {
        const t = type as ChannelType;
        if ((db === undefined) === (delta_db === undefined)) throw new Error("Give either db or delta_db");
        const chs = channels(t, list);
        const ops: Op[] = [];
        for (const ch of chs) {
          let target: number | "-inf";
          if (delta_db !== undefined) {
            const cur = await read(addr(t, "Fader/Level"), ch - 1, 0);
            if (cur === "-inf") throw new Error(`${name(t, ch)} is at -inf: use an absolute level`);
            target = Number(cur) + delta_db;
          } else target = db as number | "-inf";
          ops.push({ address: addr(t, "Fader/Level"), x: ch - 1, y: 0, value: dbToRaw(target), label: name(t, ch) });
        }
        return done(await execute(ops, dry_run, "dm7_set_fader"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_set_on",
    {
      title: "Channel ON/OFF",
      description: "Switch the [ON] key of one or more channels (on=false mutes the channel).",
      inputSchema: { type: chType, channels: chList, on: z.boolean(), dry_run: dryRun },
      annotations: WRITE,
    },
    async ({ type, channels: list, on, dry_run }) => {
      try {
        const t = type as ChannelType;
        const ops = channels(t, list).map((ch) => ({ address: addr(t, "Fader/On"), x: ch - 1, y: 0, value: on ? 1 : 0, label: name(t, ch) }));
        return done(await execute(ops, dry_run, "dm7_set_on"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_set_label",
    {
      title: "Channel name / colour",
      description: `Rename a channel and/or change its colour. Colours: ${CHANNEL_COLORS.join(", ")}. Plain ASCII names; the console shows about 8 characters.`,
      inputSchema: {
        type: chType,
        channel: z.number().int(),
        name: z.string().max(64).optional(),
        color: z.enum(CHANNEL_COLORS).optional(),
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    async ({ type, channel, name: newName, color, dry_run }) => {
      try {
        const t = type as ChannelType;
        const [ch] = channels(t, channel);
        const ops: Op[] = [];
        if (newName !== undefined) ops.push({ address: addr(t, "Label/Name"), x: ch - 1, y: 0, value: newName, label: `${name(t, ch)} name` });
        if (color !== undefined) ops.push({ address: addr(t, "Label/Color"), x: ch - 1, y: 0, value: color, label: `${name(t, ch)} colour` });
        const res = await execute(ops, dry_run, "dm7_set_label");
        return done(newName && newName.length > 8 ? { ...res, warning: "Names longer than 8 characters may be cut on the console screens" } : res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_set_gain",
    {
      title: "Head-amp gain",
      description: "Set the analogue head-amp gain of input channels (-6 to +66 dB, whole dB). In safe mode one command may not move the gain by more than the configured step.",
      inputSchema: { channels: chList, db: z.number().int().optional(), delta_db: z.number().int().optional(), dry_run: dryRun },
      annotations: WRITE,
    },
    async ({ channels: list, db, delta_db, dry_run }) => {
      try {
        if ((db === undefined) === (delta_db === undefined)) throw new Error("Give either db or delta_db");
        const ops: Op[] = [];
        for (const ch of channels("inch", list)) {
          const cur = Number(await read(addr("inch", "Port/HA/Gain"), ch - 1, 0));
          const target = delta_db !== undefined ? cur + delta_db : (db as number);
          safety.checkGainStep(cur, target, name("inch", ch));
          ops.push({ address: addr("inch", "Port/HA/Gain"), x: ch - 1, y: 0, value: target, label: `${name("inch", ch)} gain (was ${cur} dB)`, gainChecked: true });
        }
        return done(await execute(ops, dry_run, "dm7_set_gain"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------------------------------------------------------------- sends
  const sendSources = z.enum(["inch", "mix", "st"]).describe("Source: input channel, mix bus (to matrix only) or stereo (to matrix only)");
  const sendDest = z.enum(["mix", "mtrx"]);
  const sendPath = (src: string, dest: string) => {
    if (src !== "inch" && dest === "mix") throw new Error("Only input channels send to mix buses");
    return `${CHANNEL_TYPES[src as ChannelType].path}/${dest === "mix" ? "ToMix" : "ToMtrx"}`;
  };

  server.registerTool(
    "dm7_get_sends",
    {
      title: "Read sends",
      description: "Read the send level / on / pre-post from a channel to mix buses or matrices.",
      inputSchema: { source_type: sendSources, channel: z.number().int(), dest_type: sendDest, dests: chList.optional().describe("Default: all") },
      annotations: READ,
    },
    async ({ source_type, channel, dest_type, dests }) => {
      try {
        const base = `MIXER:Current/${sendPath(source_type, dest_type)}`;
        const [ch] = channels(source_type as ChannelType, channel);
        const max = dest_type === "mix" ? 48 : 12;
        const list = dests === undefined ? Array.from({ length: max }, (_, i) => i + 1) : parseChannelList(dests as string, max);
        const out: Record<string, unknown>[] = [];
        for (const d of list) {
          out.push({
            dest: d,
            level_db: await read(`${base}/Level`, ch - 1, d - 1),
            on: Number(await read(`${base}/On`, ch - 1, d - 1)) === 1,
            pre: Number(await read(`${base}/PrePost`, ch - 1, d - 1)) === 1,
          });
        }
        return ok({ source: name(source_type as ChannelType, ch), dest_type, sends: out });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_set_send",
    {
      title: "Set sends",
      description: "Set send level (dB or \"-inf\"), on/off, pre/post and/or pan from one or more channels to one or more mix buses or matrices.",
      inputSchema: {
        source_type: sendSources,
        channels: chList,
        dest_type: sendDest,
        dests: chList,
        db: dbValue.optional(),
        on: z.boolean().optional(),
        pre: z.boolean().optional().describe("true = PRE, false = POST"),
        pan: z.number().int().min(-63).max(63).optional(),
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    async (a) => {
      try {
        const base = `MIXER:Current/${sendPath(a.source_type, a.dest_type)}`;
        const srcs = channels(a.source_type as ChannelType, a.channels);
        const dests = parseChannelList(a.dests as string, a.dest_type === "mix" ? 48 : 12);
        const ops: Op[] = [];
        for (const s of srcs)
          for (const d of dests) {
            const label = `${name(a.source_type as ChannelType, s)} -> ${a.dest_type} ${d}`;
            if (a.db !== undefined) ops.push({ address: `${base}/Level`, x: s - 1, y: d - 1, value: dbToRaw(a.db), label });
            if (a.on !== undefined) ops.push({ address: `${base}/On`, x: s - 1, y: d - 1, value: a.on ? 1 : 0, label });
            if (a.pre !== undefined) ops.push({ address: `${base}/PrePost`, x: s - 1, y: d - 1, value: a.pre ? 1 : 0, label });
            if (a.pan !== undefined) ops.push({ address: `${base}/Pan`, x: s - 1, y: d - 1, value: a.pan, label });
          }
        return done(await execute(ops, a.dry_run, "dm7_set_send"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------------------------------------------------------------- DCA & mute groups
  server.registerTool(
    "dm7_set_dca_assign",
    {
      title: "DCA assignment",
      description: "Assign or remove channels (input, mix, matrix, stereo) to/from a DCA.",
      inputSchema: { type: z.enum(["inch", "mix", "mtrx", "st"]), channels: chList, dca: z.number().int().min(1).max(24), assigned: z.boolean(), dry_run: dryRun },
      annotations: WRITE,
    },
    async ({ type, channels: list, dca, assigned, dry_run }) => {
      try {
        const t = type as ChannelType;
        const ops = channels(t, list).map((ch) => ({
          address: addr(t, "DCA/Assign"),
          x: ch - 1,
          y: dca - 1,
          value: assigned ? 1 : 0,
          label: `${name(t, ch)} DCA ${dca}`,
        }));
        return done(await execute(ops, dry_run, "dm7_set_dca_assign"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_mute_groups",
    {
      title: "Mute groups",
      description: "Read all 12 mute groups (no 'on' given) or switch one or more mute groups on/off.",
      inputSchema: { groups: chList.optional(), on: z.boolean().optional(), dry_run: dryRun },
      annotations: WRITE,
    },
    async ({ groups, on, dry_run }) => {
      try {
        const list = groups === undefined ? Array.from({ length: 12 }, (_, i) => i + 1) : parseChannelList(groups as string, 12);
        if (on === undefined) {
          const out = [];
          for (const g of list)
            out.push({
              group: g,
              name: await read("MIXER:Current/MuteGrpCtrl/Label/Name", g - 1, 0),
              on: Number(await read("MIXER:Current/MuteGrpCtrl/On", g - 1, 0)) === 1,
            });
          return ok({ mute_groups: out });
        }
        const ops = list.map((g) => ({ address: "MIXER:Current/MuteGrpCtrl/On", x: g - 1, y: 0, value: on ? 1 : 0, label: `Mute group ${g}` }));
        return done(await execute(ops, dry_run, "dm7_mute_groups"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------------------------------------------------------------- scenes
  server.registerTool(
    "dm7_scene",
    {
      title: "Scenes",
      description:
        "current = current scene number; info = name/comment of a scene; recall = recall a scene number (e.g. 5 or \"12.50\"); " +
        "next / previous = recall the next/previous scene; store = overwrite a scene (full mode only). Bank b only exists in split mode.",
      inputSchema: {
        action: z.enum(["current", "info", "recall", "next", "previous", "store"]),
        number: z.union([z.number(), z.string()]).optional(),
        bank: z.enum(["a", "b"]).optional().describe("Default a"),
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    async ({ action, number, bank, dry_run }) => {
      try {
        const b = `scene_${bank ?? "a"}`;
        const needNum = () => {
          if (number === undefined) throw new Error("number is required");
          return formatSceneNumber(number);
        };
        if (action === "current") {
          const r = await client.command(`sscurrentt_ex ${b}`, "sscurrentt_ex");
          const n = r.tokens[3];
          let info: string[] = [];
          try {
            info = (await client.command(`ssinfot_ex ${b} ${n}`, "ssinfot_ex")).tokens.slice(3);
          } catch {
            /* optional */
          }
          return ok({ bank: b, current: n, info });
        }
        if (action === "info") {
          const n = needNum();
          const r = await client.command(`ssinfot_ex ${b} ${n}`, "ssinfot_ex");
          return ok({ bank: b, scene: n, info: r.tokens.slice(3), raw: r.raw });
        }
        let line: string;
        let reply: string;
        if (action === "recall") [line, reply] = [`ssrecallt_ex ${b} "${needNum()}"`, "ssrecallt_ex"];
        else if (action === "next") [line, reply] = [`event MIXER:Lib/Scene/RecallInc ${b}`, "event"];
        else if (action === "previous") [line, reply] = [`event MIXER:Lib/Scene/RecallDec ${b}`, "event"];
        else [line, reply] = [`ssupdatet_ex ${b} "${needNum()}"`, "ssupdatet_ex"];
        if (dry_run) return ok({ dry_run: true, commands: [line] });
        safety.assertWrite(`dm7_scene ${action}`);
        if (action === "store") safety.assertFull("scene store");
        const r = await client.command(line, reply);
        audit({ tool: "dm7_scene", action, sent: line, reply: r.raw });
        let current: string | undefined;
        try {
          current = (await client.command(`sscurrentt_ex ${b}`, "sscurrentt_ex")).tokens[3];
        } catch {
          /* optional */
        }
        return ok({ sent: line, reply: r.raw, current });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------------------------------------------------------------- feedback
  server.registerTool(
    "dm7_changes",
    {
      title: "Changes made on the console",
      description:
        "Feedback: list the changes the console reported (faders moved on the surface, StageMix, Editor, scene recalls...) since a given sequence number. " +
        "Call with since=last_seq from the previous answer to only get new changes.",
      inputSchema: { since: z.number().int().optional(), limit: z.number().int().min(1).max(500).optional() },
      annotations: READ,
    },
    async ({ since, limit }) => {
      try {
        await client.ensureConnected();
        const all = client.changes.filter((c) => c.seq > (since ?? 0));
        const list = all.slice(-(limit ?? 100)).map((c) => {
          if (c.kind === "scene") return { seq: c.seq, at: c.at, scene: c.address, value: c.value };
          let value: unknown = c.text ?? c.value;
          try {
            value = present(requireParam(c.address), c.value, c.text);
          } catch {
            /* unknown parameter */
          }
          return { seq: c.seq, at: c.at, address: c.address, x: (c.x ?? 0) + 1, y: (c.y ?? 0) + 1, value };
        });
        return ok({ count: list.length, skipped: all.length - list.length, last_seq: client.changes.at(-1)?.seq ?? 0, changes: list });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_meters",
    {
      title: "Level meters (experimental)",
      description:
        "Snapshot of the level meters, in dB. Experimental: the meter format is taken from the Bitfocus Companion module and has to be confirmed on a real console.",
      inputSchema: {
        type: z.enum(["inch", "mix", "mtrx", "st"]),
        pickoff: z.string().optional().describe("inch: PreHPF, PreFader, PostOn; buses: PreEQ, PreFader, PostOn. Default PostOn"),
        channels: chList.optional(),
        wait_ms: z.number().int().min(100).max(3000).optional(),
      },
      annotations: READ,
    },
    async ({ type, pickoff, channels: list, wait_ms }) => {
      try {
        const m = METERS[type];
        const po = pickoff ?? "PostOn";
        if (!m.pickoffs.includes(po)) throw new Error(`Pickoff must be one of ${m.pickoffs.join(", ")}`);
        const address = `${m.path}/${po}`;
        await client.ensureConnected();
        const startedAt = Date.now();
        await client.command(`mtrstart ${address} 100`, "mtrstart");
        const deadline = Date.now() + (wait_ms ?? 600);
        while (Date.now() < deadline) {
          const s = client.meters.get(address);
          if (s && s.at >= startedAt) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const snap = client.meters.get(address);
        if (!snap || snap.at < startedAt) return ok({ address, warning: "The console sent no meter data", raw: snap ?? null });
        const chs = list === undefined ? Array.from({ length: Math.min(m.count, snap.bytes.length) }, (_, i) => i + 1) : parseChannelList(list as string, m.count);
        return ok({
          address,
          meters: chs.map((ch) => {
            const b = snap.bytes[ch - 1];
            const db = b === undefined ? null : METER_TABLE[b];
            return { channel: ch, db: db === undefined || db === null ? null : db <= -190 ? "-inf" : db };
          }),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------------------------------------------------------------- generic
  server.registerTool(
    "dm7_list_params",
    {
      title: "List parameters",
      description: "List the console parameters this server knows (address, index ranges, value range, unit, read/write). Use the filter to search, e.g. \"HPF\".",
      inputSchema: { filter: z.string().optional() },
      annotations: { ...READ, openWorldHint: false },
    },
    async ({ filter }) => {
      const f = (filter ?? "").toLowerCase();
      const list = PARAMS.filter((p) => p.address.toLowerCase().includes(f)).map((p) => ({
        address: p.address,
        x_max: p.x,
        y_max: p.y,
        min: p.min,
        max: p.max,
        unit: p.unit || undefined,
        scale: p.scale,
        type: p.type,
        access: p.rw,
        kind: p.kind,
      }));
      return ok({ count: list.length, params: list });
    },
  );

  server.registerTool(
    "dm7_get_param",
    {
      title: "Read any parameter",
      description: "Read any parameter from dm7_list_params. x and y are 1-based (use 1 when the parameter has a single index).",
      inputSchema: { address: z.string(), x: z.number().int().min(1).optional(), y: z.number().int().min(1).optional() },
      annotations: READ,
    },
    async ({ address, x, y }) => {
      try {
        const p = requireParam(address);
        const r = await client.get(address, (x ?? 1) - 1, (y ?? 1) - 1);
        return ok({ address, x: x ?? 1, y: y ?? 1, raw: r.value, text: r.text, value: present(p, r.value, r.text), unit: p.unit || undefined });
      } catch (e) {
        return fail(e);
      }
    },
  );

  const rawOp = z.object({
    address: z.string(),
    x: z.number().int().min(1).optional(),
    y: z.number().int().min(1).optional(),
    value: z.union([z.number(), z.string()]).describe('Raw console value: dB x 100 for levels (-32768 = -inf), 0/1 for switches, text for names'),
  });
  const toOp = (o: z.infer<typeof rawOp>): Op => ({
    address: o.address,
    x: (o.x ?? 1) - 1,
    y: (o.y ?? 1) - 1,
    value: o.value,
    label: `${o.address} [${o.x ?? 1},${o.y ?? 1}]`,
  });

  server.registerTool(
    "dm7_set_param",
    {
      title: "Write any parameter",
      description: "Write any writable parameter from dm7_list_params, in raw console units. Validated against the parameter range before sending.",
      inputSchema: { ...rawOp.shape, dry_run: dryRun },
      annotations: WRITE,
    },
    async ({ dry_run, ...o }) => {
      try {
        return done(await execute([toOp(o)], dry_run, "dm7_set_param"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_batch",
    {
      title: "Send a list of commands",
      description:
        "Send several raw parameter changes in order (e.g. a show init: names, colours, ON, levels). Every command is validated before the first one is sent. " +
        "Use dry_run first for long lists.",
      inputSchema: { commands: z.array(rawOp).min(1).max(2000), stop_on_error: z.boolean().optional().describe("Default true"), dry_run: dryRun },
      annotations: WRITE,
    },
    async ({ commands, stop_on_error, dry_run }) => {
      try {
        return done(await execute(commands.map(toOp), dry_run, "dm7_batch", stop_on_error ?? true));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_export_state",
    {
      title: "Export console state",
      description: "Read names, colours, ON and fader levels of all channels of the chosen types and return them as JSON (e.g. as a backup before a show).",
      inputSchema: { types: z.array(chType).optional().describe("Default: all types") },
      annotations: READ,
    },
    async ({ types }) => {
      try {
        const out: Record<string, unknown> = { console: client.info, scene: client.scenes, at: new Date().toISOString() };
        for (const t of (types ?? Object.keys(CHANNEL_TYPES)) as ChannelType[]) {
          const rows = [];
          for (let ch = 1; ch <= CHANNEL_TYPES[t].count; ch++) {
            const x = ch - 1;
            rows.push({
              ch,
              name: await read(addr(t, "Label/Name"), x, 0),
              color: await read(addr(t, "Label/Color"), x, 0),
              on: Number(await read(addr(t, "Fader/On"), x, 0)) === 1,
              level_db: await read(addr(t, "Fader/Level"), x, 0),
            });
          }
          out[t] = rows;
        }
        return ok(out);
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
