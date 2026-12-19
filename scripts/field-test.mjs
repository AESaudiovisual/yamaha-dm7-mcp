#!/usr/bin/env node
// Field test on a real DM7 / DM5. Read-only unless --write <channel> is given.
//
//   npm install && npm run build
//   node scripts/field-test.mjs 192.168.1.128                 read-only checks
//   node scripts/field-test.mjs 192.168.1.128 --write 120     also write on ONE spare input channel, then restore it
//   node scripts/field-test.mjs 192.168.1.128 --scene         also recall the CURRENT scene again (reloads it!)
//
// Writes field-test-report.json: send that file back (or attach it to a GitHub issue).
import { writeFileSync } from "node:fs";
import { Dm7Client } from "../dist/client.js";

const args = process.argv.slice(2);
const host = args.find((a) => !a.startsWith("--") && a.includes("."));
const wi = args.indexOf("--write");
const writeCh = wi >= 0 ? Number(args[wi + 1]) : null;
const doScene = args.includes("--scene");
const listen = args.includes("--no-listen") ? 0 : 20;
const port = args.includes("--port") ? Number(args[args.indexOf("--port") + 1]) : 49280;
if (!host || (wi >= 0 && !(writeCh >= 1 && writeCh <= 120))) {
  console.error("Usage: node scripts/field-test.mjs <console-ip> [--write <spare input channel 1-120>] [--scene] [--no-listen]");
  process.exit(2);
}

const report = { tool: "yamaha-dm7-mcp field test", at: new Date().toISOString(), host, steps: [], rawLog: [] };
const client = new Dm7Client({ host, port, autoReconnect: false, timeoutMs: 3000 });
client.on("raw", (l) => report.rawLog.length < 600 && report.rawLog.push(`< ${l.length > 400 ? l.slice(0, 400) + "…" : l}`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let failn = 0;
async function step(name, fn) {
  const s = { name };
  try {
    s.result = await fn();
    s.ok = true;
    pass++;
    console.log(`  OK    ${name}`);
  } catch (e) {
    s.ok = false;
    s.error = e.message;
    failn++;
    console.log(`  FAIL  ${name}: ${e.message}`);
    if (!client.connected) await client.ensureConnected().catch(() => {});
  }
  report.steps.push(s);
  return s.result;
}
const raw = async (line) => (await client.command(line, line.split(" ")[0])).raw;
const tryRaw = async (line) => {
  try {
    return await raw(line);
  } catch (e) {
    if (!client.connected) await client.ensureConnected().catch(() => {});
    return `ERR: ${e.message}`;
  }
};
const A = "MIXER:Current";

console.log(`\nDM7 field test on ${host} — ${writeCh ? `WRITE test on input ${writeCh}` : "read-only"}\n`);

await step("1. connect + handshake", async () => {
  await client.ensureConnected();
  return { info: client.info, scenes: client.scenes };
});
if (!client.connected) {
  console.log("\nCannot connect. Check: console IP (Setup > Network > For Mixer Control), same subnet, cable.\n");
  writeFileSync("field-test-report.json", JSON.stringify(report, null, 2));
  process.exit(1);
}

await step("2. device info (raw replies)", async () => ({
  productname: await tryRaw("devinfo productname"),
  devicename: await tryRaw("devinfo devicename"),
  version: await tryRaw("devinfo version"),
  protocolver: await tryRaw("devinfo protocolver"),
  runmode: await tryRaw("devstatus runmode"),
}));

await step("3. read input channels 1-8", async () => {
  const out = [];
  for (let x = 0; x < 8; x++)
    out.push({
      ch: x + 1,
      name: (await client.get(`${A}/InCh/Label/Name`, x, 0)).value,
      color: (await client.get(`${A}/InCh/Label/Color`, x, 0)).value,
      on: (await client.get(`${A}/InCh/Fader/On`, x, 0)).value,
      level: (await client.get(`${A}/InCh/Fader/Level`, x, 0)).value,
      gain: (await client.get(`${A}/InCh/Port/HA/Gain`, x, 0)).value,
      hpf: (await client.get(`${A}/InCh/HPF/Freq`, x, 0)).value,
    });
  console.table(out);
  return out;
});

await step("4. other reads: last input, mix, matrix, stereo, DCA, mute group, EQ, send", async () => ({
  inch120: await tryRaw(`get ${A}/InCh/Label/Name 119 0`),
  inch72: await tryRaw(`get ${A}/InCh/Label/Name 71 0`),
  mix1: await tryRaw(`get ${A}/Mix/Fader/Level 0 0`),
  mix48: await tryRaw(`get ${A}/Mix/Label/Name 47 0`),
  mtrx1: await tryRaw(`get ${A}/Mtrx/Fader/Level 0 0`),
  st1: await tryRaw(`get ${A}/St/Fader/Level 0 0`),
  dca1: await tryRaw(`get ${A}/DCA/Label/Name 0 0`),
  mute1: await tryRaw(`get ${A}/MuteGrpCtrl/On 0 0`),
  eqType: await tryRaw(`get ${A}/InCh/PEQ/Type 0 0`),
  eqGain: await tryRaw(`get ${A}/InCh/PEQ/Band/Gain 0 1`),
  eqQ: await tryRaw(`get ${A}/InCh/PEQ/Band/Q 0 1`),
  eqFreq: await tryRaw(`get ${A}/InCh/PEQ/Band/Freq 0 1`),
  send: await tryRaw(`get ${A}/InCh/ToMix/Level 0 0`),
  dcaAssign: await tryRaw(`get ${A}/InCh/DCA/Assign 0 0`),
  monitor: await tryRaw(`get ${A}/Monitor/Fader/Level 0 0`),
  split: await tryRaw(`get MIXER:Setup/Unit/Split/On 0 0`),
}));

await step("5. scenes: current number and info (three syntaxes)", async () => {
  const cur = await tryRaw("sscurrentt_ex scene_a");
  const n = (cur.match(/"([\d.]+)"/) ?? cur.match(/scene_a\s+([\d.]+)/) ?? [])[1];
  return {
    current_a: cur,
    current_b: await tryRaw("sscurrentt_ex scene_b"),
    parsed_number: n ?? null,
    info_unquoted: n ? await tryRaw(`ssinfot_ex scene_a ${n}`) : "skipped",
    info_quoted: n ? await tryRaw(`ssinfot_ex scene_a "${n}"`) : "skipped",
  };
});

await step("6. parameter discovery (prmnum / prminfo / mtrinfo / scninfo)", async () => {
  const out = { prmnum: await tryRaw("prmnum"), first: [], count: 0, mtrinfo: [], scninfo: [] };
  let misses = 0;
  const all = [];
  for (let i = 0; i < 1000 && misses < 60; i++) {
    const r = await tryRaw(`prminfo ${i}`);
    if (r.startsWith("ERR")) {
      if (/No reply|Not connected|lost/.test(r)) break;
      misses++;
    } else {
      misses = 0;
      all.push(r);
    }
  }
  out.count = all.length;
  out.first = all.slice(0, 3);
  report.consoleParams = all;
  for (const i of [2000, 2100, 2101, 2102]) out.mtrinfo.push(await tryRaw(`mtrinfo ${i}`));
  for (const i of [1000, 1001, 1010, 1011]) out.scninfo.push(await tryRaw(`scninfo ${i}`));
  return out;
});

await step("7. meters (3 s of input meters, post-on)", async () => {
  const lines = [];
  const h = (l) => l.includes(" mtr ") && lines.length < 5 && lines.push(l.length > 700 ? l.slice(0, 700) + "…" : l);
  client.on("raw", h);
  const started = await tryRaw(`mtrstart ${A}/InCh/PostOn 100`);
  await sleep(3000);
  client.off("raw", h);
  const stop = await tryRaw(`mtrstop ${A}/InCh/PostOn`);
  if (!lines.length) throw new Error(`no meter line received (mtrstart reply: ${started})`);
  return { mtrstart: started, mtrstop: stop, sample_lines: lines };
});

if (listen) {
  await step(`8. feedback: MOVE A FADER and press an ON key on the console now (${listen} s)`, async () => {
    const before = client.changes.length;
    console.log(`\n   >>> Move any fader and press any [ON] key on the console during the next ${listen} seconds <<<\n`);
    await sleep(listen * 1000);
    const got = client.changes.slice(before);
    if (!got.length) throw new Error("no NOTIFY received: either nothing was touched or the console does not push changes");
    return { count: got.length, sample: got.slice(0, 10) };
  });
}

if (writeCh) {
  const x = writeCh - 1;
  await step(`9. WRITE test on input ${writeCh} (name, colour, ON, fader, HPF, send) then restore`, async () => {
    const keys = ["InCh/Label/Name", "InCh/Label/Color", "InCh/Fader/On", "InCh/Fader/Level", "InCh/HPF/Freq", "InCh/ToMix/Level"];
    const text = (k) => k.includes("Label");
    const before = {};
    for (const k of keys) before[k] = (await client.get(`${A}/${k}`, x, 0)).value;
    const tests = { "InCh/Label/Name": "MCPTEST", "InCh/Label/Color": before["InCh/Label/Color"] === "Red" ? "Blue" : "Red", "InCh/Fader/On": before["InCh/Fader/On"] === "1" ? 0 : 1, "InCh/Fader/Level": -4000, "InCh/HPF/Freq": 1200, "InCh/ToMix/Level": -3000 };
    const res = {};
    try {
      for (const k of keys) {
        try {
          const confirmed = (await client.set(`${A}/${k}`, x, 0, tests[k], text(k))).value;
          const readback = (await client.get(`${A}/${k}`, x, 0)).value;
          res[k] = { sent: tests[k], confirmed, readback, ok: String(readback) === String(tests[k]) };
        } catch (e) {
          res[k] = { sent: tests[k], error: e.message };
          if (!client.connected) await client.ensureConnected().catch(() => {});
        }
      }
      res.longName = await tryRaw(`set ${A}/InCh/Label/Name ${x} 0 "LONGNAME-123456"`);
      res.longNameReadback = await tryRaw(`get ${A}/InCh/Label/Name ${x} 0`);
      res.belowMinLevel = await tryRaw(`set ${A}/InCh/Fader/Level ${x} 0 -20000`);
      res.invalid = await tryRaw(`set ${A}/InCh/Fader/Level ${x} 0 5000`);
    } finally {
      const restored = {};
      for (const k of keys) {
        try {
          await client.set(`${A}/${k}`, x, 0, before[k], text(k));
          restored[k] = (await client.get(`${A}/${k}`, x, 0)).value === before[k];
        } catch (e) {
          restored[k] = `NOT RESTORED: ${e.message} (was ${before[k]})`;
          if (!client.connected) await client.ensureConnected().catch(() => {});
        }
      }
      res.before = before;
      res.restored = restored;
    }
    const bad = Object.entries(res.restored).filter(([, v]) => v !== true);
    if (bad.length) throw new Error(`channel ${writeCh} not fully restored: ${JSON.stringify(bad)} — original values: ${JSON.stringify(before)}`);
    return res;
  });
}

if (doScene) {
  await step("10. scene recall of the CURRENT scene", async () => {
    const n = client.scenes.scene_a;
    if (!n) throw new Error("current scene unknown");
    return { quoted: await tryRaw(`ssrecallt_ex scene_a "${n}"`), after: await tryRaw("sscurrentt_ex scene_a") };
  });
}

client.close();
report.summary = { passed: pass, failed: failn };
writeFileSync("field-test-report.json", JSON.stringify(report, null, 2));
console.log(`\n${pass} step(s) OK, ${failn} failed. Report written to field-test-report.json — please send it back.\n`);
process.exit(failn ? 1 : 0);
