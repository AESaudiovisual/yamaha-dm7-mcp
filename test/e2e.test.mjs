// End-to-end tests: real MCP server (stdio) <-> simulator over TCP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startSimulator } from "../dist/simulator.js";

let sim;
let mcp;
let port;

const call = async (name, args = {}) => {
  const r = await mcp.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  return { error: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
};
const sets = () => sim.received.filter((l) => l.startsWith("set "));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  sim = await startSimulator(0);
  port = sim.port;
  mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: { ...process.env, DM7_HOST: "127.0.0.1", DM7_PORT: String(port), DM7_MODE: "readonly", DM7_MAX_MODE: "safe" },
      stderr: "ignore",
    }),
  );
});

after(async () => {
  await mcp?.close();
  await sim?.close();
});

test("lists the tools", async () => {
  const { tools } = await mcp.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ["dm7_status", "dm7_set_fader", "dm7_changes", "dm7_scene", "dm7_batch", "dm7_meters"]) assert.ok(names.includes(n), n);
});

test("status shows the console and readonly mode", async () => {
  const { data } = await call("dm7_status");
  assert.equal(data.connected, true);
  assert.equal(data.device.productname, "DM7");
  assert.equal(data.current_scene.scene_a, "1.00");
  assert.equal(data.safety.mode, "readonly");
});

test("readonly mode refuses writes and sends nothing", async () => {
  const before = sets().length;
  const r = await call("dm7_set_fader", { type: "inch", channels: "1-2", db: -10 });
  assert.equal(r.error, true);
  assert.match(r.text, /Read-only/);
  assert.equal(sets().length, before);
});

test("dry run shows the exact RCP lines", async () => {
  const { data } = await call("dm7_set_fader", { type: "inch", channels: [1, 2], db: -10, dry_run: true });
  assert.deepEqual(data.commands, ["set MIXER:Current/InCh/Fader/Level 0 0 -1000", "set MIXER:Current/InCh/Fader/Level 1 0 -1000"]);
});

test("full mode is refused above DM7_MAX_MODE", async () => {
  const r = await call("dm7_set_mode", { mode: "full" });
  assert.equal(r.error, true);
});

test("safe mode: set faders and read them back", async () => {
  assert.equal((await call("dm7_set_mode", { mode: "safe" })).data.mode, "safe");
  const w = await call("dm7_set_fader", { type: "inch", channels: "1-4", db: -10 });
  assert.equal(w.data.sent, 4);
  assert.equal(w.data.results[0].confirmed, -10);
  const r = await call("dm7_get_channels", { type: "inch", channels: "1-4" });
  assert.deepEqual(r.data.channels.map((c) => c.level_db), [-10, -10, -10, -10]);
  assert.equal(r.data.channels[0].name, "InCh 1");
});

test("relative change and -inf", async () => {
  await call("dm7_set_fader", { type: "inch", channels: 1, delta_db: 3.5 });
  let r = await call("dm7_get_channels", { type: "inch", channels: 1, fields: ["level"] });
  assert.equal(r.data.channels[0].level_db, -6.5);
  await call("dm7_set_fader", { type: "inch", channels: 1, db: "-inf" });
  r = await call("dm7_get_channels", { type: "inch", channels: 1, fields: ["level"] });
  assert.equal(r.data.channels[0].level_db, "-inf");
});

test("safe-mode ceiling refuses loud levels before sending anything", async () => {
  const before = sets().length;
  const r = await call("dm7_set_fader", { type: "mix", channels: "1-2", db: 5 });
  assert.equal(r.error, true);
  assert.match(r.text, /ceiling/);
  assert.equal(sets().length, before);
});

test("on/off, names and colours", async () => {
  await call("dm7_set_on", { type: "inch", channels: "5-6", on: false });
  await call("dm7_set_label", { type: "inch", channel: 5, name: "LEADVOX", color: "Red" });
  const r = await call("dm7_get_channels", { type: "inch", channels: "5-6" });
  assert.deepEqual(r.data.channels[0], { channel: 5, name: "LEADVOX", color: "Red", on: false, level_db: "-inf" });
  assert.equal(r.data.channels[1].on, false);
});

test("command injection through a name is refused", async () => {
  const before = sim.received.length;
  const r = await call("dm7_set_label", { type: "inch", channel: 1, name: 'A"\nset MIXER:Current/St/Fader/Level 0 0 1000' });
  assert.equal(r.error, true);
  assert.equal(sim.received.length, before);
});

test("feedback: a change made on the console is reported", async () => {
  const { data: s } = await call("dm7_status");
  sim.surfaceSet("MIXER:Current/InCh/Fader/Level", 7, 0, -2000);
  sim.surfaceSet("MIXER:Current/InCh/Fader/On", 7, 0, 0);
  await wait(100);
  const { data } = await call("dm7_changes", { since: s.last_change_seq });
  assert.equal(data.count, 2);
  assert.deepEqual(data.changes.map((c) => [c.address, c.x, c.value]), [
    ["MIXER:Current/InCh/Fader/Level", 8, -20],
    ["MIXER:Current/InCh/Fader/On", 8, 0],
  ]);
});

test("scenes: recall, next, current; store refused in safe mode", async () => {
  let r = await call("dm7_scene", { action: "recall", number: 5 });
  assert.equal(r.data.current, "5.00");
  r = await call("dm7_scene", { action: "next" });
  assert.equal(r.data.current, "6.00");
  r = await call("dm7_scene", { action: "current" });
  assert.equal(r.data.current, "6.00");
  r = await call("dm7_scene", { action: "store", number: 6 });
  assert.equal(r.error, true);
  assert.ok(!sim.received.some((l) => l.startsWith("ssupdatet_ex")));
});

test("sends to mixes", async () => {
  await call("dm7_set_send", { source_type: "inch", channels: "1-2", dest_type: "mix", dests: "1-2", db: -20, on: true, pre: true });
  const r = await call("dm7_get_sends", { source_type: "inch", channel: 2, dest_type: "mix", dests: "1-3" });
  assert.deepEqual(r.data.sends[1], { dest: 2, level_db: -20, on: true, pre: true });
  assert.equal(r.data.sends[2].level_db, "-inf");
});

test("head-amp gain: step limit in safe mode", async () => {
  let r = await call("dm7_set_gain", { channels: 1, db: 20 });
  assert.equal(r.error, true);
  assert.match(r.text, /step/);
  r = await call("dm7_set_gain", { channels: 1, delta_db: 4 });
  assert.equal(r.data.sent, 1);
  assert.equal(r.data.results[0].confirmed, 4);
});

test("raw head-amp gain is blocked in safe mode", async () => {
  const r = await call("dm7_set_param", { address: "MIXER:Current/InCh/Port/HA/Gain", x: 1, value: 60 });
  assert.equal(r.error, true);
  assert.match(r.text, /dm7_set_gain/);
});

test("batch: one invalid command means nothing is sent", async () => {
  const before = sets().length;
  const r = await call("dm7_batch", {
    commands: [
      { address: "MIXER:Current/InCh/Fader/On", x: 1, value: 1 },
      { address: "MIXER:Current/InCh/Fader/On", x: 999, value: 1 },
    ],
  });
  assert.equal(r.error, true);
  assert.equal(sets().length, before);
  const ok = await call("dm7_batch", {
    commands: [
      { address: "MIXER:Current/DCA/Label/Name", x: 1, value: "VOX" },
      { address: "MIXER:Current/DCA/Fader/Level", x: 1, value: -500 },
    ],
  });
  assert.equal(ok.data.sent, 2);
});

test("mute groups and DCA assignment", async () => {
  await call("dm7_mute_groups", { groups: 2, on: true });
  const r = await call("dm7_mute_groups", { groups: "1-2" });
  assert.deepEqual(r.data.mute_groups.map((g) => g.on), [false, true]);
  await call("dm7_set_dca_assign", { type: "inch", channels: "1-3", dca: 4, assigned: true });
  const c = await call("dm7_get_channels", { type: "inch", channels: 2, fields: ["dca"] });
  assert.deepEqual(c.data.channels[0].dca, [4]);
});

test("meters (experimental format)", async () => {
  const { data } = await call("dm7_meters", { type: "inch", channels: "1-3" });
  assert.deepEqual(data.meters.map((m) => m.db), [0.8, -7.2, "-inf"]);
});

test("lost connection: write fails and is not replayed later; auto-reconnect", async () => {
  await sim.close();
  await wait(200);
  const r = await call("dm7_set_on", { type: "inch", channels: 9, on: false });
  assert.equal(r.error, true);
  sim = await startSimulator(port);
  await wait(2500);
  const s = await call("dm7_status");
  assert.equal(s.data.connected, true);
  await wait(300);
  assert.ok(!sim.received.some((l) => l.includes("Fader/On 8 0")), "stale write must not be replayed");
});
