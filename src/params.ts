import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface ParamDef {
  index: number;
  address: string;
  x: number; // number of X indexes (e.g. 120 input channels)
  y: number; // number of Y indexes
  min: number;
  max: number;
  default: string;
  unit: string;
  type: "integer" | "binary" | "string" | "none" | "mtr";
  rw: string; // "rw", "r" or "w"
  scale: number;
  kind: "prminfo" | "scninfo" | "mtrinfo";
  pickoffs?: string[];
}

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");

/** DM7_PARAMS_FILE: optional parameter table discovered on the real console (see dm7_discover_params). */
export const PARAMS_FILE = process.env.DM7_PARAMS_FILE && existsSync(process.env.DM7_PARAMS_FILE) ? process.env.DM7_PARAMS_FILE : join(dataDir, "dm7-params.json");
export const PARAMS: ParamDef[] = JSON.parse(readFileSync(PARAMS_FILE, "utf8"));
/** Meter byte (0-255) to dB, DM7 table. */
export const METER_TABLE: number[] = JSON.parse(readFileSync(join(dataDir, "dm7-meter-table.json"), "utf8"));

const byAddress = new Map(PARAMS.filter((p) => p.kind === "prminfo").map((p) => [p.address, p]));

export function findParam(address: string): ParamDef | undefined {
  return byAddress.get(address);
}

export function requireParam(address: string): ParamDef {
  const p = findParam(address);
  if (!p) throw new Error(`Unknown DM7 parameter: ${address}. Use dm7_list_params to see valid addresses.`);
  return p;
}

export const isTextParam = (p: ParamDef) => p.type === "string" || p.type === "binary";

export type ChannelType = "inch" | "mix" | "mtrx" | "st" | "dca";

export const CHANNEL_TYPES: Record<ChannelType, { path: string; count: number; label: string }> = {
  inch: { path: "InCh", count: 120, label: "Input channel" },
  mix: { path: "Mix", count: 48, label: "Mix bus" },
  mtrx: { path: "Mtrx", count: 12, label: "Matrix" },
  st: { path: "St", count: 4, label: "Stereo master" },
  dca: { path: "DCA", count: 24, label: "DCA" },
};

export const CHANNEL_COLORS = ["Blue", "Orange", "Yellow", "Purple", "Cyan", "Magenta", "Red", "Green", "Off"] as const;

export const addr = (type: ChannelType, sub: string) => `MIXER:Current/${CHANNEL_TYPES[type].path}/${sub}`;

export const METERS: Record<string, { path: string; count: number; pickoffs: string[] }> = {
  inch: { path: "MIXER:Current/InCh", count: 120, pickoffs: ["PreHPF", "PreFader", "PostOn"] },
  mix: { path: "MIXER:Current/Mix", count: 48, pickoffs: ["PreEQ", "PreFader", "PostOn"] },
  mtrx: { path: "MIXER:Current/Mtrx", count: 12, pickoffs: ["PreEQ", "PreFader", "PostOn"] },
  st: { path: "MIXER:Current/St", count: 4, pickoffs: ["PreEQ", "PreFader", "PostOn"] },
};
