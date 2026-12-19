export type Mode = "readonly" | "safe" | "full";
const RANK: Record<Mode, number> = { readonly: 0, safe: 1, full: 2 };

export interface SafetyConfig {
  mode: Mode;
  maxMode: Mode;
  faderCeilingDb: number; // safe mode: no level above this
  gainStepDb: number; // safe mode: max head-amp change per command
  batchMax: number; // safe mode: max commands per batch
}

function envMode(v: string | undefined, def: Mode): Mode {
  const m = (v ?? "").trim().toLowerCase();
  return m === "readonly" || m === "safe" || m === "full" ? m : def;
}

export function loadSafety(env = process.env): SafetyConfig {
  const maxMode = envMode(env.DM7_MAX_MODE, "safe");
  let mode = envMode(env.DM7_MODE, "readonly");
  if (RANK[mode] > RANK[maxMode]) mode = maxMode;
  const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    mode,
    maxMode,
    faderCeilingDb: num(env.DM7_FADER_CEILING_DB, 0),
    gainStepDb: num(env.DM7_GAIN_STEP_DB, 6),
    batchMax: num(env.DM7_BATCH_MAX, 128),
  };
}

export class Safety {
  constructor(public cfg: SafetyConfig) {}

  setMode(m: Mode) {
    if (RANK[m] > RANK[this.cfg.maxMode])
      throw new Error(`Mode "${m}" is above DM7_MAX_MODE="${this.cfg.maxMode}". Change it in the server configuration if you really need it.`);
    this.cfg.mode = m;
  }

  /** Throws unless writing is allowed. */
  assertWrite(what: string) {
    if (this.cfg.mode === "readonly")
      throw new Error(`Read-only mode: "${what}" was NOT sent. Switch to safe mode with dm7_set_mode (mode "safe") first.`);
  }

  assertFull(what: string) {
    if (this.cfg.mode !== "full") throw new Error(`"${what}" is only allowed in full mode (current: ${this.cfg.mode}). Nothing was sent.`);
  }

  /** Level ceiling (faders, sends) in safe mode. raw = dB x 100. */
  checkLevel(raw: number, what: string) {
    if (this.cfg.mode === "safe" && raw !== -32768 && raw > this.cfg.faderCeilingDb * 100)
      throw new Error(
        `${what}: ${raw / 100} dB is above the safe-mode ceiling of ${this.cfg.faderCeilingDb} dB. Nothing was sent. ` +
          `Raise DM7_FADER_CEILING_DB or use full mode.`,
      );
  }

  checkGainStep(currentDb: number, targetDb: number, what: string) {
    if (this.cfg.mode === "safe" && Math.abs(targetDb - currentDb) > this.cfg.gainStepDb)
      throw new Error(
        `${what}: gain change of ${(targetDb - currentDb).toFixed(1)} dB exceeds the safe-mode step of ±${this.cfg.gainStepDb} dB. Nothing was sent.`,
      );
  }

  checkBatch(n: number) {
    if (this.cfg.mode === "safe" && n > this.cfg.batchMax)
      throw new Error(`Batch of ${n} commands exceeds the safe-mode limit of ${this.cfg.batchMax}. Nothing was sent.`);
  }
}
