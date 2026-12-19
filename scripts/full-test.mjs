#!/usr/bin/env node
// Complete field test: drives the real MCP server against a real DM7 / DM5 and exercises every tool.
// See docs/TEST-TERRAIN.md (French) for the procedure.
//
//   node scripts/full-test.mjs <ip>                                   phase A only: read-only
//   node scripts/full-test.mjs <ip> --write 120 --mix 48 --dca 24     + phase B: writes on ONE spare input, restored at the end
//   ... --mute 12        also toggles mute group 12 and puts it back
//   ... --monitor        also toggles the monitor A dimmer and puts it back
//   ... --scene          also recalls the CURRENT scene again (reloads it)
//   ... --yes            no questions (skips the visual checks and the 15 s "touch the console" step)
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const flag = (n) => argv.includes(n);
const host = argv.find((a) => !a.startsWith("--") && /[.:]/.test(a) && !/^\d+$/.test(a));
const port = opt("--port") ?? "49280";
const CH = opt("--write") ? Number(opt("--write")) : null;
const MIX = Number(opt("--mix") ?? 48);
const DCA = Number(opt("--dca") ?? 24);
const MUTE = opt("--mute") ? Number(opt("--mute")) : null;
const interactive = !flag("--yes") && process.stdin.isTTY;
if (!host || (opt("--write") && !(CH >= 1 && CH <= 120)) || !(MIX >= 1 && MIX <= 48) || !(DCA >= 1 && DCA <= 24)) {
  console.error("Usage: node scripts/full-test.mjs <console-ip> [--write <spare input>] [--mix <spare mix>] [--dca <spare DCA>] [--mute <group>] [--monitor] [--scene] [--yes]");
  process.exit(2);
}
if (!existsSync(join(root, "dist/index.js"))) {
  console.error("Run `npm install && npm run build` first.");
  process.exit(2);
}

const report = { tool: "yamaha-dm7-mcp full test", at: new Date().toISOString(), host, options: { CH, MIX, DCA, MUTE, monitor: flag("--monitor"), scene: flag("--scene") }, steps: [] };
const tally = { ok: 0, fail: 0, skip: 0 };
const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
const ask = (q) => (rl ? new Promise((r) => rl.question(`\n   ? ${q} [o/n] `, (a) => r(/^[oy]/i.test(a.trim()) ? "yes" : /^n/i.test(a.trim()) ? "no" : "skipped"))) : Promise.resolve("skipped"));
const head = (t) => console.log(`\n=== ${t} ===`);
const A = "MIXER:Current";

// ---------------------------------------------------------------- protocol-level capture first
head("0. Capture protocole (bas niveau)");
const low = spawnSync(process.execPath, [join(root, "scripts/field-test.mjs"), host, "--port", port, "--no-listen"], { cwd: root, stdio: "inherit" });
if (existsSync(join(root, "field-test-report.json"))) report.protocol = JSON.parse(readFileSync(join(root, "field-test-report.json"), "utf8"));
if (low.status !== 0 && !report.protocol?.steps?.[0]?.ok) {
  console.error("\nConnexion impossible : arrêt. Vérifier l'IP « For Mixer Control », le sous-réseau et le câble.");
  writeFileSync(join(root, "full-test-report.json"), JSON.stringify(report, null, 2));
  process.exit(1);
}

// ---------------------------------------------------------------- MCP server
const mcp = new Client({ name: "dm7-full-test", version: "1" });
await mcp.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "dist/index.js")],
    env: { ...process.env, DM7_HOST: host, DM7_PORT: port, DM7_MODE: "readonly", DM7_MAX_MODE: "safe", DM7_LOG_FILE: join(root, "full-test-audit.log") },
    stderr: "ignore",
  }),
);
const call = async (name, args = {}) => {
  const r = await mcp.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
  const text = r.content?.[0]?.text ?? "";
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { error: !!r.isError, text, data };
};
const short = (v) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 1500 ? s.slice(0, 1500) + "…" : s;
};
/** One test step. `check(data, r)` returns true, or a string explaining what is wrong. */
async function step(name, tool, args, check = () => true, { expectError } = {}) {
  const s = { name, tool, args };
  try {
    const r = await call(tool, args);
    s.reply = short(r.text);
    if (expectError) {
      s.ok = r.error && expectError.test(r.text);
      if (!s.ok) s.problem = r.error ? `refused, but with an unexpected message` : `was NOT refused`;
    } else if (r.error) {
      s.ok = false;
      s.problem = r.text;
    } else {
      const c = check(r.data, r);
      s.ok = c === true;
      if (!s.ok) s.problem = String(c);
    }
    report.steps.push(s);
    s.ok ? tally.ok++ : tally.fail++;
    console.log(`  ${s.ok ? "OK  " : "FAIL"}  ${name}${s.ok ? "" : ` — ${short(s.problem).slice(0, 300)}`}`);
    return r.data;
  } catch (e) {
    s.ok = false;
    s.problem = e.message;
    report.steps.push(s);
    tally.fail++;
    console.log(`  FAIL  ${name} — ${e.message}`);
    return null;
  }
}
async function visual(question) {
  const a = await ask(question);
  report.steps.push({ name: `visuel : ${question}`, ok: a === "yes" ? true : a === "no" ? false : null, answer: a });
  a === "yes" ? tally.ok++ : a === "no" ? tally.fail++ : tally.skip++;
}
const eq = (a, b) => (JSON.stringify(a) === JSON.stringify(b) ? true : `attendu ${JSON.stringify(b)}, reçu ${JSON.stringify(a)}`);
const rawGet = async (address, x = 1, y = 1) => (await call("dm7_get_param", { address, x, y })).data?.raw;

// ================================================================ A. read-only
head("A. Lecture seule (rien n'est modifié)");
const st = await step("A1 état / connexion", "dm7_status", {}, (d) => (d.connected ? true : d.error ?? "non connecté"));
await step("A2 mode par défaut = readonly", "dm7_status", {}, (d) => eq(d.safety.mode, "readonly"));
const first = await step("A3 voies d'entrée 1-8", "dm7_get_channels", { type: "inch", channels: "1-8", fields: ["name", "color", "on", "level", "gain", "hpf", "pan", "dca"] }, (d) => eq(d.channels.length, 8));
if (first) console.table(first.channels.map((c) => ({ ...c, dca: c.dca.join(",") })));
for (const [t, n] of [["mix", "1-4"], ["mtrx", "1-4"], ["st", "1-2"], ["dca", "1-8"]]) await step(`A4 lecture ${t} ${n}`, "dm7_get_channels", { type: t, channels: n }, (d) => (d.channels.length > 0 ? true : "vide"));
await step("A5 envois voie 1 → mix 1-4", "dm7_get_sends", { source_type: "inch", channel: 1, dest_type: "mix", dests: "1-4" }, (d) => eq(d.sends.length, 4));
await step("A6 envois mix 1 → matrices", "dm7_get_sends", { source_type: "mix", channel: 1, dest_type: "mtrx", dests: "1-2" }, (d) => eq(d.sends.length, 2));
await step("A7 groupes de mute", "dm7_mute_groups", {}, (d) => eq(d.mute_groups.length, 12));
const sc = await step("A8 scène courante", "dm7_scene", { action: "current" }, (d) => (d.current ? true : "numéro de scène vide"));
if (sc?.current) await step("A9 info de la scène courante", "dm7_scene", { action: "info", number: sc.current });
await step("A10 liste des scènes 1-20 (expérimental)", "dm7_scene_list", { from: 1, to: 20 });
for (const t of ["inch", "mix", "mtrx"]) await step(`A11 lecture EQ ${t} 1`, "dm7_get_eq", { type: t, channel: 1 }, (d) => eq(d.bands.length, t === "inch" ? 4 : 8));
await step("A12 monitor", "dm7_monitor", {}, (d) => eq(d.monitors.length, 2));
await step("A13 table des paramètres", "dm7_list_params", { filter: "Fader" }, (d) => (d.count > 5 ? true : "table vide"));
await step("A14 lecture d'un paramètre brut", "dm7_get_param", { address: `${A}/St/Fader/Level`, x: 1 });
await step("A15 commande brute de lecture", "dm7_raw", { line: "devinfo productname" });
await step("A16 découverte des paramètres de la console (expérimental)", "dm7_discover_params", {}, (d) => (d.supported ? true : "la console ne répond pas à prminfo"));
for (const t of ["inch", "mix", "mtrx", "st"]) await step(`A17 vu-mètres ${t} (expérimental)`, "dm7_meters", { type: t, channels: "1-4", wait_ms: 1500 }, (d) => (d.meters ? true : d.warning ?? "pas de données"));
if (first?.channels?.[0]?.name) await step("A18 recherche par nom", "dm7_find_channels", { query: String(first.channels[0].name).slice(0, 3), types: ["inch"] }, (d) => (d.count >= 1 ? true : "voie 1 non retrouvée"));
await step("A19 export d'état (DCA)", "dm7_export_state", { types: ["dca"] }, (d) => eq(d.dca.length, 24));

head("A'. Sécurités (rien ne doit partir)");
const on1 = first?.channels?.[0]?.on ?? true;
await step("A20 écriture refusée en lecture seule", "dm7_set_on", { type: "inch", channels: 1, on: on1 }, undefined, { expectError: /Read-only/ });
await step("A21 fondu refusé en lecture seule", "dm7_fade", { type: "inch", channels: 1, to_db: -20, duration_s: 0.5 }, undefined, { expectError: /Read-only/ });
await step("A22 commande brute d'écriture refusée", "dm7_raw", { line: `set ${A}/InCh/Fader/On 0 0 ${on1 ? 1 : 0}` }, undefined, { expectError: /full mode/ });
await step("A23 mode full refusé (plafond de config)", "dm7_set_mode", { mode: "full" }, undefined, { expectError: /DM7_MAX_MODE/ });
await step("A24 essai à blanc", "dm7_set_fader", { type: "inch", channels: "1-2", db: -10, dry_run: true }, (d) => eq(d.commands.length, 2));
await step("A25 voie 1 inchangée après les refus", "dm7_get_channels", { type: "inch", channels: 1, fields: ["on", "level"] }, (d) => eq([d.channels[0].on, d.channels[0].level_db], [first?.channels?.[0]?.on, first?.channels?.[0]?.level_db]));

if (interactive) {
  head("A''. Retour d'état");
  console.log("\n   >>> Pendant les 15 prochaines secondes : bouger un fader ET appuyer sur une touche [ON] de la console <<<");
  await step("A26 retour d'état (15 s)", "dm7_watch", { seconds: 15 }, (d) => (d.count > 0 ? true : "aucun changement reçu de la console"));
  await step("A27 journal des changements", "dm7_changes", {}, (d) => (d.count > 0 ? true : "journal vide"));
} else tally.skip++;

// ================================================================ B. write on one spare channel
if (CH) {
  head(`B. Écriture sur la voie d'entrée ${CH} (mix ${MIX}, DCA ${DCA}) — remise en état à la fin`);
  const P = (sub, y = 1) => ({ address: `${A}/${sub}`, x: CH, y });
  const snapshotKeys = [
    P("InCh/Label/Name"), P("InCh/Label/Color"), P("InCh/Fader/On"), P("InCh/Fader/Level"), P("InCh/HPF/On"), P("InCh/HPF/Freq"), P("InCh/HPF/Slope"),
    P("InCh/PEQ/On"), P("InCh/PEQ/Band/Freq", 2), P("InCh/PEQ/Band/Gain", 2), P("InCh/PEQ/Band/Q", 2), P("InCh/PEQ/Band/Bypass", 2), P("InCh/ToSt/Pan"),
    P("InCh/ToMix/Level", MIX), P("InCh/ToMix/On", MIX), P("InCh/ToMix/PrePost", MIX), P("InCh/DCA/Assign", DCA), P("Cue/InCh/On"),
  ];
  const snapshot = [];
  for (const k of snapshotKeys) snapshot.push({ ...k, value: await rawGet(k.address, k.x, k.y) });
  const gain0 = Number(await rawGet(`${A}/InCh/Port/HA/Gain`, CH));
  report.snapshot = { channel: CH, values: snapshot, gain: gain0 };
  if (snapshot.some((s) => s.value === undefined)) {
    console.log("  FAIL  état initial illisible : phase B annulée, rien n'a été modifié.");
    tally.fail++;
  } else {
    try {
      await step("B1 passage en mode safe", "dm7_set_mode", { mode: "safe" }, (d) => eq(d.mode, "safe"));
      const ch1 = async (fields) => (await call("dm7_get_channels", { type: "inch", channels: CH, fields })).data?.channels?.[0];

      await step("B2 nom + couleur", "dm7_set_label", { type: "inch", channel: CH, name: "MCPTEST", color: "Red" }, (d) => eq(d.failed, 0));
      await step("B3 ON → off", "dm7_set_on", { type: "inch", channels: CH, on: false }, (d) => eq(d.failed, 0));
      await step("B4 fader à -20 dB", "dm7_set_fader", { type: "inch", channels: CH, db: -20 }, (d) => eq(d.results[0].confirmed, -20));
      await step("B5 relecture nom/couleur/ON/niveau", "dm7_get_channels", { type: "inch", channels: CH }, (d) => eq(d.channels[0], { channel: CH, name: "MCPTEST", color: "Red", on: false, level_db: -20 }));
      await visual(`Sur la console, la voie ${CH} affiche « MCPTEST », en rouge, touche ON éteinte, fader vers -20 dB ?`);

      await step("B6 fader relatif +3 dB", "dm7_set_fader", { type: "inch", channels: CH, delta_db: 3 }, (d) => eq(d.results[0].confirmed, -17));
      await step("B7 fader à -inf", "dm7_set_fader", { type: "inch", channels: CH, db: "-inf" }, (d) => eq(d.results[0].confirmed, "-inf"));
      await step("B8 plafond : +5 dB refusé", "dm7_set_fader", { type: "inch", channels: CH, db: 5 }, undefined, { expectError: /ceiling/ });
      await step("B9 niveau resté à -inf après le refus", "dm7_get_channels", { type: "inch", channels: CH, fields: ["level"] }, (d) => eq(d.channels[0].level_db, "-inf"));
      console.log(`\n   >>> Regarder le fader de la voie ${CH} : il va monter de -inf à -10 dB en 4 secondes <<<`);
      await step("B10 fondu 4 s vers -10 dB", "dm7_fade", { type: "inch", channels: CH, to_db: -10, duration_s: 4 }, (d) => (d.commands_sent > 10 ? true : `seulement ${d.commands_sent} pas`));
      await step("B11 niveau final du fondu", "dm7_get_channels", { type: "inch", channels: CH, fields: ["level"] }, (d) => eq(d.channels[0].level_db, -10));
      await visual(`Le fader de la voie ${CH} est-il monté de façon fluide jusqu'à -10 dB ?`);

      await step("B12 gain : saut de 20 dB refusé", "dm7_set_gain", { channels: CH, db: gain0 + 20 <= 66 ? gain0 + 20 : gain0 - 20 }, undefined, { expectError: /step/ });
      const up = gain0 < 66 ? 1 : -1;
      await step(`B13 gain ${up > 0 ? "+" : ""}${up} dB`, "dm7_set_gain", { channels: CH, delta_db: up }, (d) => eq(d.results[0].confirmed, gain0 + up));
      await step("B14 gain remis", "dm7_set_gain", { channels: CH, db: gain0 }, (d) => eq(d.results[0].confirmed, gain0));
      await step("B15 gain brut refusé hors outil dédié", "dm7_set_param", { address: `${A}/InCh/Port/HA/Gain`, x: CH, value: gain0 }, undefined, { expectError: /dm7_set_gain/ });

      await step("B16 HPF on, 120 Hz, 18 dB/oct", "dm7_set_filter", { type: "inch", channels: CH, filter: "hpf", on: true, freq_hz: 120, slope: 18 }, (d) => eq(d.failed, 0));
      await step("B17 EQ on, bande 2 : 1 kHz, -6 dB, Q 2", "dm7_set_eq", { type: "inch", channels: CH, on: true, bands: [{ band: 2, freq_hz: 1000, gain_db: -6, q: 2, bypass: false }] }, (d) => eq(d.failed, 0));
      await step("B18 relecture EQ + HPF", "dm7_get_eq", { type: "inch", channel: CH }, (d) => eq([d.on, d.bands[1], d.hpf], [true, { band: 2, freq_hz: 1000, gain_db: -6, q: 2, bypass: false }, { on: true, freq_hz: 120, slope: 18 }]));
      await visual(`Sur la voie ${CH} : HPF à 120 Hz actif, et bande 2 de l'EQ à 1 kHz / -6 dB ?`);

      await step("B19 pan à L20", "dm7_set_pan", { type: "inch", channels: CH, pan: -20 }, (d) => eq(d.failed, 0));
      await step("B20 relecture pan", "dm7_get_channels", { type: "inch", channels: CH, fields: ["pan"] }, (d) => eq(d.channels[0].pan, -20));
      await step(`B21 envoi vers mix ${MIX} : -15 dB, on, pre`, "dm7_set_send", { source_type: "inch", channels: CH, dest_type: "mix", dests: MIX, db: -15, on: true, pre: true }, (d) => eq(d.failed, 0));
      await step("B22 relecture envoi", "dm7_get_sends", { source_type: "inch", channel: CH, dest_type: "mix", dests: MIX }, (d) => eq(d.sends[0], { dest: MIX, level_db: -15, on: true, pre: true }));
      await step(`B23 assignation au DCA ${DCA}`, "dm7_set_dca_assign", { type: "inch", channels: CH, dca: DCA, assigned: true }, (d) => eq(d.failed, 0));
      await step("B24 relecture DCA", "dm7_get_channels", { type: "inch", channels: CH, fields: ["dca"] }, (d) => (d.channels[0].dca.includes(DCA) ? true : `DCA ${DCA} absent : ${d.channels[0].dca}`));
      await step("B25 cue on", "dm7_cue", { type: "inch", channels: CH, on: true }, (d) => eq(d.failed, 0));
      await step("B26 relecture cue", "dm7_get_param", { address: `${A}/Cue/InCh/On`, x: CH }, (d) => eq(String(d.raw), "1"));
      await step("B27 cue off", "dm7_cue", { type: "inch", channels: CH, on: false }, (d) => eq(d.failed, 0));

      await step("B28 lot de commandes (nom + niveau)", "dm7_batch", { commands: [{ address: `${A}/InCh/Label/Name`, x: CH, value: "BATCH" }, { address: `${A}/InCh/Fader/Level`, x: CH, value: -3000 }] }, (d) => eq([d.sent, d.failed], [2, 0]));
      await step("B29 lot invalide : rien ne part", "dm7_batch", { commands: [{ address: `${A}/InCh/Label/Name`, x: CH, value: "NOPE" }, { address: `${A}/InCh/Fader/On`, x: 999, value: 1 }] }, undefined, { expectError: /out of range/ });
      await step("B30 nom resté « BATCH »", "dm7_get_channels", { type: "inch", channels: CH, fields: ["name", "level"] }, (d) => eq([d.channels[0].name, d.channels[0].level_db], ["BATCH", -30]));
      await step("B31 paramètre brut (ON)", "dm7_set_param", { address: `${A}/InCh/Fader/On`, x: CH, value: 1 }, (d) => eq(d.failed, 0));
      await step("B32 recherche du nom", "dm7_find_channels", { query: "BATCH", types: ["inch"] }, (d) => (d.matches.some((m) => m.channel === CH) ? true : "voie non retrouvée"));
      await step("B33 nom long (16 caractères)", "dm7_set_label", { type: "inch", channel: CH, name: "NOMLONG-12345678" });
      const longName = (await ch1(["name"]))?.name;
      report.steps.push({ name: "B33b nom relu après nom long", ok: null, value: longName });
      console.log(`        nom relu après un nom de 16 caractères : « ${longName} »`);
      await step("B34 injection refusée", "dm7_set_label", { type: "inch", channel: CH, name: 'X" 0' }, undefined, { expectError: /quotes|control/ });

      const one = { inch: [{ ch: CH, name: "MCPTEST", color: "Red", on: false, level_db: -20 }] };
      await step("B35 restauration d'état : différences (essai à blanc)", "dm7_apply_state", { state: one, dry_run: true }, (d) => (d.commands?.length >= 3 ? true : `différences : ${JSON.stringify(d)}`));
      await step("B36 restauration d'état : envoi", "dm7_apply_state", { state: one }, (d) => eq(d.failed, 0));
      await step("B37 état conforme après restauration", "dm7_apply_state", { state: one }, (d) => eq(d.differences, 0));

      if (MUTE) {
        const m0 = (await call("dm7_mute_groups", { groups: MUTE })).data?.mute_groups?.[0]?.on;
        await step(`B38 groupe de mute ${MUTE} inversé`, "dm7_mute_groups", { groups: MUTE, on: !m0 }, (d) => eq(d.failed, 0));
        await step("B39 relecture mute", "dm7_mute_groups", { groups: MUTE }, (d) => eq(d.mute_groups[0].on, !m0));
        await step("B40 groupe de mute remis", "dm7_mute_groups", { groups: MUTE, on: m0 }, (d) => eq(d.failed, 0));
      }
      if (flag("--monitor")) {
        const d0 = (await call("dm7_monitor")).data?.monitors?.[0]?.dimmer;
        await step("B41 dimmer monitor A inversé", "dm7_monitor", { monitor: "a", dimmer: !d0 }, (d) => eq(d.failed, 0));
        await step("B42 relecture dimmer", "dm7_monitor", {}, (d) => eq(d.monitors[0].dimmer, !d0));
        await step("B43 dimmer remis", "dm7_monitor", { monitor: "a", dimmer: d0 }, (d) => eq(d.failed, 0));
      }
      if (flag("--scene") && sc?.current) {
        await step("B44 rappel de la scène courante", "dm7_scene", { action: "recall", number: sc.current }, (d) => eq(Number(d.current), Number(sc.current)));
        await step("B45 mémorisation de scène refusée en mode safe", "dm7_scene", { action: "store", number: sc.current }, undefined, { expectError: /full mode/ });
      }
    } finally {
      head(`Remise en état de la voie ${CH}`);
      await call("dm7_set_mode", { mode: "safe" });
      await call("dm7_cue", { type: "inch", channels: CH, on: false });
      await call("dm7_set_gain", { channels: CH, db: gain0 });
      // Fader first to its original level, then everything else.
      const ordered = [...snapshot].sort((a, b) => Number(b.address.endsWith("Fader/Level")) - Number(a.address.endsWith("Fader/Level")));
      const res = await call("dm7_batch", { commands: ordered.map((s) => ({ address: s.address, x: s.x, y: s.y, value: /Label/.test(s.address) ? String(s.value) : /Level$/.test(s.address) ? Math.min(Number(s.value), 0) : Number(s.value) })), stop_on_error: false });
      const bad = [];
      for (const s of snapshot) {
        const now = await rawGet(s.address, s.x, s.y);
        if (String(now) !== String(s.value)) bad.push({ ...s, now });
      }
      const g = Number(await rawGet(`${A}/InCh/Port/HA/Gain`, CH));
      if (g !== gain0) bad.push({ address: "gain", value: gain0, now: g });
      const okR = bad.length === 0;
      report.steps.push({ name: "B99 remise en état", ok: okR, batch: short(res.text), notRestored: bad });
      okR ? tally.ok++ : tally.fail++;
      console.log(okR ? "  OK    voie remise exactement comme avant" : `  FAIL  NON REMIS : ${JSON.stringify(bad)}`);
      const fader0 = snapshot.find((s) => s.address.endsWith("Fader/Level"))?.value;
      if (Number(fader0) > 0) console.log(`        note : le fader d'origine était au-dessus de 0 dB (${Number(fader0) / 100} dB). Le mode safe plafonne à 0 dB : il a été remis à 0 dB, à replacer à la main.`);
      await call("dm7_set_mode", { mode: "readonly" });
    }
  }
}

await call("dm7_disconnect");
await mcp.close();
rl?.close();
report.summary = tally;
report.failed = report.steps.filter((s) => s.ok === false).map((s) => ({ name: s.name, problem: s.problem ?? s.notRestored ?? s.answer }));
writeFileSync(join(root, "full-test-report.json"), JSON.stringify(report, null, 2));
console.log(`\n================================================\n ${tally.ok} OK   ${tally.fail} en échec   ${tally.skip} non vérifié(s)\n Rapport : full-test-report.json  → à renvoyer à Max (ou en issue GitHub)\n================================================\n`);
process.exit(tally.fail ? 1 : 0);
