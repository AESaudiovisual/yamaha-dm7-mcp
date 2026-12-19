import { appendFileSync, writeFileSync } from "node:fs";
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

export const VERSION = "0.2.0";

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

  // ================================================================ v0.2 tools
  const busType = z.enum(["inch", "mix", "mtrx"]).describe("inch=input channel, mix=mix bus, mtrx=matrix");
  const rawNum = async (address: string, x: number, y: number) => Number((await client.get(address, x, y)).value);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  server.registerTool(
    "dm7_set_filter",
    {
      title: "HPF / LPF",
      description: "Set the high-pass or low-pass filter of input channels, mixes or matrices: on/off, frequency in Hz, slope in dB/oct (HPF 6-24, LPF 6-12).",
      inputSchema: {
        type: busType,
        channels: chList,
        filter: z.enum(["hpf", "lpf"]),
        on: z.boolean().optional(),
        freq_hz: z.number().positive().optional(),
        slope: z.number().int().optional(),
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    async (a) => {
      try {
        const t = a.type as ChannelType;
        const F = a.filter === "hpf" ? "HPF" : "LPF";
        const ops: Op[] = [];
        for (const ch of channels(t, a.channels)) {
          const label = `${name(t, ch)} ${F}`;
          if (a.freq_hz !== undefined) ops.push({ address: addr(t, `${F}/Freq`), x: ch - 1, y: 0, value: Math.round(a.freq_hz * 10), label });
          if (a.slope !== undefined) ops.push({ address: addr(t, `${F}/Slope`), x: ch - 1, y: 0, value: a.slope, label });
          if (a.on !== undefined) ops.push({ address: addr(t, `${F}/On`), x: ch - 1, y: 0, value: a.on ? 1 : 0, label });
        }
        return done(await execute(ops, a.dry_run, "dm7_set_filter"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  const eqBands = (t: ChannelType) => (t === "inch" ? 4 : 8);

  server.registerTool(
    "dm7_get_eq",
    {
      title: "Read EQ",
      description: "Read the parametric EQ of one input channel (4 bands), mix or matrix (8 bands): on, bank, shelving switches and per band frequency (Hz), gain (dB), Q, bypass. Also returns HPF/LPF.",
      inputSchema: { type: busType, channel: z.number().int() },
      annotations: READ,
    },
    async ({ type, channel }) => {
      try {
        const t = type as ChannelType;
        const [ch] = channels(t, channel);
        const x = ch - 1;
        const bands = [];
        for (let b = 0; b < eqBands(t); b++)
          bands.push({
            band: b + 1,
            freq_hz: (await rawNum(addr(t, "PEQ/Band/Freq"), x, b)) / 10,
            gain_db: (await rawNum(addr(t, "PEQ/Band/Gain"), x, b)) / 100,
            q: (await rawNum(addr(t, "PEQ/Band/Q"), x, b)) / 1000,
            bypass: (await rawNum(addr(t, "PEQ/Band/Bypass"), x, b)) === 1,
          });
        return ok({
          channel: name(t, ch),
          on: (await rawNum(addr(t, "PEQ/On"), x, 0)) === 1,
          bank: (await rawNum(addr(t, "PEQ/BankSelect"), x, 0)) === 1 ? "B" : "A",
          eq_type: (await client.get(addr(t, "PEQ/Type"), x, 0)).value,
          low_shelf: (await rawNum(addr(t, "PEQ/LowShelving/On"), x, 0)) === 1,
          high_shelf: (await rawNum(addr(t, "PEQ/HighShelving/On"), x, 0)) === 1,
          bands,
          hpf: { on: (await rawNum(addr(t, "HPF/On"), x, 0)) === 1, freq_hz: (await rawNum(addr(t, "HPF/Freq"), x, 0)) / 10, slope: await rawNum(addr(t, "HPF/Slope"), x, 0) },
          lpf: { on: (await rawNum(addr(t, "LPF/On"), x, 0)) === 1, freq_hz: (await rawNum(addr(t, "LPF/Freq"), x, 0)) / 10, slope: await rawNum(addr(t, "LPF/Slope"), x, 0) },
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_set_eq",
    {
      title: "Set EQ",
      description:
        "Set the parametric EQ of input channels (bands 1-4), mixes or matrices (bands 1-8): EQ on/off, bank A/B, low/high shelving switches, and per band frequency (Hz), gain (-18..+18 dB), Q (0.1..16), bypass.",
      inputSchema: {
        type: busType,
        channels: chList,
        on: z.boolean().optional(),
        bank: z.enum(["A", "B"]).optional(),
        low_shelf: z.boolean().optional(),
        high_shelf: z.boolean().optional(),
        bands: z
          .array(
            z.object({
              band: z.number().int().min(1).max(8),
              freq_hz: z.number().positive().optional(),
              gain_db: z.number().min(-18).max(18).optional(),
              q: z.number().min(0.1).max(16).optional(),
              bypass: z.boolean().optional(),
            }),
          )
          .optional(),
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    async (a) => {
      try {
        const t = a.type as ChannelType;
        const ops: Op[] = [];
        for (const ch of channels(t, a.channels)) {
          const x = ch - 1;
          const label = `${name(t, ch)} EQ`;
          if (a.bank !== undefined) ops.push({ address: addr(t, "PEQ/BankSelect"), x, y: 0, value: a.bank === "B" ? 1 : 0, label });
          if (a.low_shelf !== undefined) ops.push({ address: addr(t, "PEQ/LowShelving/On"), x, y: 0, value: a.low_shelf ? 1 : 0, label });
          if (a.high_shelf !== undefined) ops.push({ address: addr(t, "PEQ/HighShelving/On"), x, y: 0, value: a.high_shelf ? 1 : 0, label });
          for (const b of a.bands ?? []) {
            if (b.band > eqBands(t)) throw new Error(`${name(t, ch)} has ${eqBands(t)} EQ bands`);
            const y = b.band - 1;
            const bl = `${label} band ${b.band}`;
            if (b.freq_hz !== undefined) ops.push({ address: addr(t, "PEQ/Band/Freq"), x, y, value: Math.round(b.freq_hz * 10), label: bl });
            if (b.gain_db !== undefined) ops.push({ address: addr(t, "PEQ/Band/Gain"), x, y, value: Math.round(b.gain_db * 100), label: bl });
            if (b.q !== undefined) ops.push({ address: addr(t, "PEQ/Band/Q"), x, y, value: Math.round(b.q * 1000), label: bl });
            if (b.bypass !== undefined) ops.push({ address: addr(t, "PEQ/Band/Bypass"), x, y, value: b.bypass ? 1 : 0, label: bl });
          }
          if (a.on !== undefined) ops.push({ address: addr(t, "PEQ/On"), x, y: 0, value: a.on ? 1 : 0, label });
        }
        return done(await execute(ops, a.dry_run, "dm7_set_eq"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_set_pan",
    {
      title: "Pan / balance / to stereo",
      description:
        "Pan (-63 = L, 0 = C, 63 = R) of input channels and mixes to the stereo bus, or output balance of stereo masters and matrices. For inputs and mixes, to_st switches the send to stereo bus A (st_bus 1) or B (st_bus 2).",
      inputSchema: {
        type: z.enum(["inch", "mix", "mtrx", "st"]),
        channels: chList,
        pan: z.number().int().min(-63).max(63).optional(),
        to_st: z.boolean().optional(),
        st_bus: z.number().int().min(1).max(2).optional(),
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    async (a) => {
      try {
        const t = a.type as ChannelType;
        const toSt = t === "inch" || t === "mix";
        if (a.to_st !== undefined && !toSt) throw new Error("to_st only applies to input channels and mixes");
        const ops: Op[] = [];
        for (const ch of channels(t, a.channels)) {
          if (a.pan !== undefined) ops.push({ address: addr(t, toSt ? "ToSt/Pan" : "Out/Balance"), x: ch - 1, y: 0, value: a.pan, label: `${name(t, ch)} pan` });
          if (a.to_st !== undefined) ops.push({ address: addr(t, "ToSt/On"), x: ch - 1, y: (a.st_bus ?? 1) - 1, value: a.to_st ? 1 : 0, label: `${name(t, ch)} to stereo ${a.st_bus ?? 1}` });
        }
        return done(await execute(ops, a.dry_run, "dm7_set_pan"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_cue",
    {
      title: "Cue (PFL/AFL)",
      description: "Switch the CUE of channels on or off (cue bus a or b).",
      inputSchema: { type: chType, channels: chList, on: z.boolean(), cue: z.enum(["a", "b"]).optional(), dry_run: dryRun },
      annotations: WRITE,
    },
    async ({ type, channels: list, on, cue, dry_run }) => {
      try {
        const t = type as ChannelType;
        const ops = channels(t, list).map((ch) => ({
          address: `MIXER:Current/Cue/${CHANNEL_TYPES[t].path}/On`,
          x: ch - 1,
          y: cue === "b" ? 1 : 0,
          value: on ? 1 : 0,
          label: `${name(t, ch)} cue ${cue ?? "a"}`,
        }));
        return done(await execute(ops, dry_run, "dm7_cue"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_monitor",
    {
      title: "Monitor section",
      description: "Read the monitor section (no value given) or set monitor on/off, dimmer and level for monitor a or b.",
      inputSchema: { monitor: z.enum(["a", "b"]).optional(), on: z.boolean().optional(), dimmer: z.boolean().optional(), level_db: dbValue.optional(), dry_run: dryRun },
      annotations: WRITE,
    },
    async (a) => {
      try {
        const x = a.monitor === "b" ? 1 : 0;
        const M = "MIXER:Current/Monitor";
        if (a.on === undefined && a.dimmer === undefined && a.level_db === undefined) {
          const out = [];
          for (const i of [0, 1])
            out.push({ monitor: i ? "b" : "a", on: (await rawNum(`${M}/On`, i, 0)) === 1, dimmer: (await rawNum(`${M}/DimmerOn`, i, 0)) === 1, level_db: await read(`${M}/Fader/Level`, i, 0) });
          return ok({ monitors: out });
        }
        const ops: Op[] = [];
        const label = `Monitor ${a.monitor ?? "a"}`;
        if (a.level_db !== undefined) ops.push({ address: `${M}/Fader/Level`, x, y: 0, value: dbToRaw(a.level_db), label });
        if (a.dimmer !== undefined) ops.push({ address: `${M}/DimmerOn`, x, y: 0, value: a.dimmer ? 1 : 0, label });
        if (a.on !== undefined) ops.push({ address: `${M}/On`, x, y: 0, value: a.on ? 1 : 0, label });
        return done(await execute(ops, a.dry_run, "dm7_monitor"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_fade",
    {
      title: "Timed fader fade",
      description:
        "Move the fader of one or more channels smoothly to a level (dB or \"-inf\") over duration_s seconds (0.2 to 60). The fade is linear in dB and runs from this server; the call returns when it is finished. If the link drops the fade stops where it is.",
      inputSchema: { type: chType, channels: chList, to_db: dbValue, duration_s: z.number().min(0.2).max(60), dry_run: dryRun },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async ({ type, channels: list, to_db, duration_s, dry_run }) => {
      try {
        const t = type as ChannelType;
        const chs = channels(t, list);
        const address = addr(t, "Fader/Level");
        const targetRaw = dbToRaw(to_db);
        for (const ch of chs) validate({ address, x: ch - 1, y: 0, value: targetRaw, label: name(t, ch) });
        const FLOOR = -90;
        const starts: number[] = [];
        for (const ch of chs) {
          const cur = await read(address, ch - 1, 0);
          starts.push(cur === "-inf" ? FLOOR : Number(cur));
        }
        const end = targetRaw === NEG_INF ? FLOOR : targetRaw / 100;
        if (dry_run) return ok({ dry_run: true, channels: chs, from_db: starts, to_db, duration_s });
        safety.assertWrite("dm7_fade");
        const t0 = Date.now();
        let sent = 0;
        for (;;) {
          const k = Math.min(1, (Date.now() - t0) / (duration_s * 1000));
          for (let i = 0; i < chs.length; i++) {
            const v = k >= 1 ? targetRaw : Math.round((starts[i] + (end - starts[i]) * k) * 100);
            await client.set(address, chs[i] - 1, 0, v, false);
            sent++;
          }
          if (k >= 1) break;
          await sleep(40);
        }
        audit({ tool: "dm7_fade", type: t, channels: chs, to_db, duration_s, commands: sent });
        return ok({ faded: chs.map((ch) => name(t, ch)), from_db: starts.map((s) => (s === FLOOR ? "-inf" : s)), to_db, duration_s, commands_sent: sent });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_find_channels",
    {
      title: "Find channels by name",
      description: "Search channel names (case-insensitive, part of the name) across channel types and return the matches with their ON state and level.",
      inputSchema: { query: z.string().min(1), types: z.array(chType).optional().describe("Default: all types") },
      annotations: READ,
    },
    async ({ query, types }) => {
      try {
        const qy = query.toLowerCase();
        const out = [];
        for (const t of (types ?? Object.keys(CHANNEL_TYPES)) as ChannelType[])
          for (let ch = 1; ch <= CHANNEL_TYPES[t].count; ch++) {
            const n = String(await read(addr(t, "Label/Name"), ch - 1, 0));
            if (n.toLowerCase().includes(qy))
              out.push({ type: t, channel: ch, name: n, on: Number(await read(addr(t, "Fader/On"), ch - 1, 0)) === 1, level_db: await read(addr(t, "Fader/Level"), ch - 1, 0) });
          }
        return ok({ count: out.length, matches: out });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_watch",
    {
      title: "Watch the console",
      description: "Wait for the given number of seconds and return every change the console reported during that time (who touches what, live).",
      inputSchema: { seconds: z.number().min(1).max(60) },
      annotations: READ,
    },
    async ({ seconds }) => {
      try {
        await client.ensureConnected();
        const from = client.changes.at(-1)?.seq ?? 0;
        await sleep(seconds * 1000);
        const list = client.changes
          .filter((c) => c.seq > from)
          .map((c) => {
            if (c.kind === "scene") return { at: c.at, scene: c.address, value: c.value };
            let value: unknown = c.text ?? c.value;
            try {
              value = present(requireParam(c.address), c.value, c.text);
            } catch {
              /* unknown parameter */
            }
            return { at: c.at, address: c.address, x: (c.x ?? 0) + 1, y: (c.y ?? 0) + 1, value };
          });
        return ok({ seconds, count: list.length, last_seq: client.changes.at(-1)?.seq ?? 0, changes: list.slice(-300) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_apply_state",
    {
      title: "Restore exported state",
      description:
        "Restore names, colours, ON and fader levels from a dm7_export_state result. Only values that differ from the console are sent. Use dry_run first to see the differences.",
      inputSchema: {
        state: z.record(z.string(), z.any()).describe("Object returned by dm7_export_state"),
        fields: z.array(z.enum(["name", "color", "on", "level"])).optional().describe("Default: all four"),
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    async ({ state, fields, dry_run }) => {
      try {
        const want = new Set(fields ?? ["name", "color", "on", "level"]);
        const ops: Op[] = [];
        for (const t of Object.keys(CHANNEL_TYPES) as ChannelType[]) {
          const rows = (state as Record<string, unknown>)[t];
          if (!Array.isArray(rows)) continue;
          for (const row of rows as Record<string, unknown>[]) {
            const [ch] = channels(t, Number(row.ch));
            const x = ch - 1;
            if (want.has("name") && typeof row.name === "string" && row.name !== (await read(addr(t, "Label/Name"), x, 0)))
              ops.push({ address: addr(t, "Label/Name"), x, y: 0, value: row.name, label: `${name(t, ch)} name` });
            if (want.has("color") && typeof row.color === "string" && row.color !== (await read(addr(t, "Label/Color"), x, 0)))
              ops.push({ address: addr(t, "Label/Color"), x, y: 0, value: row.color, label: `${name(t, ch)} colour` });
            if (want.has("on") && typeof row.on === "boolean" && row.on !== (Number(await read(addr(t, "Fader/On"), x, 0)) === 1))
              ops.push({ address: addr(t, "Fader/On"), x, y: 0, value: row.on ? 1 : 0, label: `${name(t, ch)} on` });
            if (want.has("level") && row.level_db !== undefined && row.level_db !== (await read(addr(t, "Fader/Level"), x, 0)))
              ops.push({ address: addr(t, "Fader/Level"), x, y: 0, value: dbToRaw(row.level_db as number | "-inf"), label: `${name(t, ch)} level` });
          }
        }
        if (!ops.length) return ok({ differences: 0, message: "The console already matches this state" });
        return done(await execute(ops, dry_run, "dm7_apply_state"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_scene_list",
    {
      title: "List scenes (experimental)",
      description: "Ask the console for the name of each whole scene number in a range (at most 100 numbers) and list the ones that exist. Experimental until verified on a console.",
      inputSchema: { from: z.number().int().min(1).max(499).optional(), to: z.number().int().min(1).max(499).optional(), bank: z.enum(["a", "b"]).optional() },
      annotations: READ,
    },
    async ({ from, to, bank }) => {
      try {
        const a = from ?? 1;
        const b = Math.min(to ?? a + 49, a + 99, 499);
        const out = [];
        for (let n = a; n <= b; n++) {
          try {
            const r = await client.command(`ssinfot_ex scene_${bank ?? "a"} ${n.toFixed(2)}`, "ssinfot_ex");
            out.push({ scene: n.toFixed(2), info: r.tokens.slice(4).filter(Boolean) });
          } catch (e) {
            if (/No reply|Not connected|lost/.test((e as Error).message)) throw e;
          }
        }
        return ok({ range: [a, b], found: out.length, scenes: out });
      } catch (e) {
        return fail(e);
      }
    },
  );

  const READ_ONLY_RAW = /^(get|devinfo|devstatus|prminfo|prmnum|mtrinfo|mtrnum|scninfo|scnnum|sscurrentt?_ex|ssinfot?_ex|ssnum(_ex)?)(\s|$)/;

  server.registerTool(
    "dm7_raw",
    {
      title: "Raw RCP command",
      description:
        "Send one raw RCP line and return the console's reply. Query commands (get, devinfo, devstatus, prminfo, prmnum, mtrinfo, scninfo, sscurrentt_ex, ssinfot_ex) work in every mode; anything else needs full mode. For diagnostics and for features this server has no tool for.",
      inputSchema: { line: z.string().min(1).max(300) },
      annotations: WRITE,
    },
    async ({ line }) => {
      try {
        const l = line.trim();
        if (!/^[\x20-\x7e]+$/.test(l)) throw new Error("Only one line of plain ASCII is allowed");
        if (!READ_ONLY_RAW.test(l)) safety.assertFull(`raw command "${l.split(" ")[0]}"`);
        const r = await client.command(l, l.split(/\s+/)[0]);
        if (!READ_ONLY_RAW.test(l)) audit({ tool: "dm7_raw", sent: l, reply: r.raw });
        return ok({ sent: l, reply: r.raw });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "dm7_discover_params",
    {
      title: "Discover console parameters (experimental)",
      description:
        "Ask the console for its own parameter list (prminfo) and compare it with the built-in table: parameters the console has that this server does not know, built-in ones the console lacks, and changed ranges. " +
        "With save=true and DM7_PARAMS_FILE set, the console's table is saved there and used at the next start.",
      inputSchema: { save: z.boolean().optional() },
      annotations: READ,
    },
    async ({ save }) => {
      try {
        await client.ensureConnected();
        let count: number | undefined;
        try {
          count = Number((await client.command("prmnum", "prmnum")).tokens[2]);
        } catch (e) {
          if (/No reply|Not connected|lost/.test((e as Error).message)) throw e;
        }
        const max = count !== undefined && Number.isFinite(count) ? Math.min(count, 1000) : 1000;
        const found: ParamDef[] = [];
        let misses = 0;
        for (let i = 0; i < max && misses < 60; i++) {
          try {
            const k = (await client.command(`prminfo ${i}`, "prminfo")).tokens;
            misses = 0;
            found.push({ index: Number(k[2]), address: k[3], x: Number(k[4]), y: Number(k[5]), min: Number(k[6]), max: Number(k[7]), default: k[8] ?? "", unit: k[9] ?? "", type: k[10] as ParamDef["type"], rw: k[12] ?? "", scale: Number(k[13] ?? 1), kind: "prminfo" });
          } catch (e) {
            if (/No reply|Not connected|lost/.test((e as Error).message)) throw e;
            misses++;
          }
        }
        if (!found.length) return ok({ supported: false, message: "The console did not answer prminfo queries; the built-in table stays in use" });
        const builtin = new Map(PARAMS.filter((p) => p.kind === "prminfo").map((p) => [p.address, p]));
        const seen = new Set(found.map((p) => p.address));
        const added = found.filter((p) => !builtin.has(p.address));
        const missing = [...builtin.keys()].filter((a) => !seen.has(a));
        const changed = found
          .filter((p) => builtin.has(p.address))
          .filter((p) => {
            const b = builtin.get(p.address)!;
            return b.x !== p.x || b.y !== p.y || b.min !== p.min || b.max !== p.max || b.type !== p.type || b.rw !== p.rw || b.scale !== p.scale;
          })
          .map((p) => ({ console: p, builtin: builtin.get(p.address) }));
        let saved: string | undefined;
        if (save) {
          const file = process.env.DM7_PARAMS_FILE;
          if (!file) throw new Error("Set DM7_PARAMS_FILE in the server configuration to save the discovered table");
          writeFileSync(file, JSON.stringify([...found, ...PARAMS.filter((p) => p.kind !== "prminfo")], null, 0));
          saved = file;
        }
        return ok({ supported: true, reported_count: count, console_params: found.length, builtin_params: builtin.size, added, missing, changed, saved });
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
