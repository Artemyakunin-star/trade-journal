// Formatting + timezone helpers. All UI times are shown in Europe/Kyiv.

export const KYIV = "Europe/Kyiv";
export const CHICAGO = "America/Chicago"; // NinjaTrader export machine timezone

export function fmtMoney(v: number | string | null | undefined): string {
  if (v === null || v === undefined) return "—";
  const n = typeof v === "string" ? Number(v) : v;
  if (Number.isNaN(n)) return "—";
  const sign = n > 0 ? "+$" : n < 0 ? "−$" : "$";
  return sign + Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 0 });
}

export function fmtMoney2(v: number | string | null | undefined): string {
  if (v === null || v === undefined) return "—";
  const n = typeof v === "string" ? Number(v) : v;
  if (Number.isNaN(n)) return "—";
  const sign = n > 0 ? "+$" : n < 0 ? "−$" : "$";
  return (
    sign +
    Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  );
}

export function fmtPrice(v: number | string | null | undefined): string {
  if (v === null || v === undefined) return "—";
  const n = typeof v === "string" ? Number(v) : v;
  if (Number.isNaN(n)) return "—";
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** "16:42:07" in the given display timezone (defaults to Kyiv). */
export function fmtTimeKyiv(
  d: Date | null | undefined,
  withSeconds = true,
  tz: string = KYIV,
  fmt: "eu" | "us" = "eu",
): string {
  if (!d) return "—";
  return new Intl.DateTimeFormat(fmt === "us" ? "en-US" : "en-GB", {
    timeZone: tz,
    hour: fmt === "us" ? "numeric" : "2-digit",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
    hour12: fmt === "us",
  }).format(d);
}


/** "Mon, Aug 10, 2026" from ISO date string. */
export function fmtDateLong(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(iso + "T12:00:00Z"));
}

/** ISO calendar date (YYYY-MM-DD) of a timestamp in the display timezone. */
export function kyivDateOf(d: Date, tz: string = KYIV): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** Hour (0-23) of a timestamp in the display timezone. */
export function kyivHourOf(d: Date, tz: string = KYIV): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hour12: false }).format(d),
  );
}

/**
 * Parse a wall-clock timestamp ("2026-08-10 08:33:38.334" or with "T") that is
 * local to `timeZone`, into a real UTC Date. Handles DST via Intl round-trip.
 */
export type DateFmt = "eu" | "us";

/** "2026-09-02" → "02.09.2026" (eu) or "09/02/2026" (us). Falls through non-ISO input. */
export function fmtDate(iso: string | null | undefined, f: DateFmt = "eu"): string {
  if (!iso) return "—";
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return f === "us" ? `${m[2]}/${m[3]}/${m[1]}` : `${m[3]}.${m[2]}.${m[1]}`;
}

/** "2026-09-02" → "02.09" (eu) or "09/02" (us) — for compact table cells. */
export function fmtDateShort(iso: string | null | undefined, f: DateFmt = "eu"): string {
  if (!iso) return "—";
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return f === "us" ? `${m[2]}/${m[3]}` : `${m[3]}.${m[2]}`;
}

export function parseInTimeZone(ts: string, timeZone: string): Date {
  const clean = ts.trim().replace(" ", "T");
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!m) throw new Error(`Bad timestamp: ${ts}`);
  const [, Y, Mo, D, H, Mi, S, ms] = m;
  const asUtc = Date.UTC(+Y, +Mo - 1, +D, +H, +Mi, +S, ms ? +ms.padEnd(3, "0") : 0);
  // What wall time does `asUtc` correspond to in the target zone?
  const offset = tzOffsetMs(new Date(asUtc), timeZone);
  let guess = asUtc - offset;
  // One refinement pass in case the offset changed across the interval (DST edge).
  const offset2 = tzOffsetMs(new Date(guess), timeZone);
  if (offset2 !== offset) guess = asUtc - offset2;
  return new Date(guess);
}

function tzOffsetMs(d: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  let hour = get("hour");
  if (hour === 24) hour = 0;
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), hour, get("minute"), get("second"));
  return wall - (Math.floor(d.getTime() / 1000) * 1000);
}

// ---------- P&L display units ----------

export type PnlUnit = "usd" | "ticks" | "points";

export const PNL_UNITS: { key: PnlUnit; label: string }[] = [
  { key: "usd", label: "$" },
  { key: "ticks", label: "Ticks" },
  { key: "points", label: "Points" },
];

/** Convert a what-if size input (stop/target/BE, per contract) between units,
 *  so switching the unit toggle keeps the simulation meaning the same. */
export function convUnitVal(
  raw: string | undefined,
  from: PnlUnit,
  to: PnlUnit,
  spec: { tickSize: number; tickValue: number },
): string | undefined {
  if (!raw) return undefined;
  const v = Number(raw);
  if (!Number.isFinite(v) || v <= 0) return undefined;
  if (from === to) return raw;
  const ticks = from === "ticks" ? v : from === "points" ? v / spec.tickSize : v / spec.tickValue;
  const out = to === "ticks" ? Math.round(ticks) : Number((to === "points" ? ticks * spec.tickSize : ticks * spec.tickValue).toFixed(2));
  return out > 0 ? String(out) : undefined;
}

/**
 * Format a closed trade's result in the chosen unit.
 * Ticks/points are PER CONTRACT (price move × direction), independent of quantity.
 */
export function fmtTradeResult(
  t: {
    direction: "LONG" | "SHORT";
    avgEntryPrice: string | number;
    avgExitPrice: string | number | null;
    pnl: string | number | null;
  },
  unit: PnlUnit,
  tickSize: number,
): { text: string; sign: number } {
  if (t.avgExitPrice === null || t.pnl === null) return { text: "open", sign: 0 };
  const entry = Number(t.avgEntryPrice);
  const exit = Number(t.avgExitPrice);
  const dir = t.direction === "LONG" ? 1 : -1;
  const points = (exit - entry) * dir;
  const pnl = Number(t.pnl);
  const sign = unit === "usd" ? Math.sign(pnl) : Math.sign(Math.round(points / tickSize));
  switch (unit) {
    case "usd":
      return { text: fmtMoney(pnl), sign: Math.sign(pnl) };
    case "ticks": {
      const ticks = Math.round(points / tickSize);
      return { text: `${ticks > 0 ? "+" : ""}${ticks}`, sign };
    }
    case "points": {
      const p = Number(points.toFixed(2));
      return { text: `${p > 0 ? "+" : ""}${p}`, sign };
    }
  }
}

/**
 * Per-contract result from the price move (gross, one contract) in the chosen
 * unit. usd -> points × $/point; ticks -> points/tickSize; points -> raw.
 */
export function fmtPerContract(
  t: { direction: "LONG" | "SHORT"; avgEntryPrice: string | number; avgExitPrice: string | number | null },
  unit: PnlUnit,
  spec: { tickSize: number; tickValue: number },
): { text: string; sign: number } {
  if (t.avgExitPrice === null) return { text: "open", sign: 0 };
  const dir = t.direction === "LONG" ? 1 : -1;
  const points = (Number(t.avgExitPrice) - Number(t.avgEntryPrice)) * dir;
  const sign = Math.sign(Number(points.toFixed(6)));
  switch (unit) {
    case "usd": {
      const v = points * (spec.tickValue / spec.tickSize);
      return { text: fmtMoney(Math.round(v)), sign };
    }
    case "ticks": {
      const ticks = Math.round(points / spec.tickSize);
      return { text: `${ticks > 0 ? "+" : ""}${ticks}`, sign };
    }
    case "points": {
      const v = Number(points.toFixed(2));
      return { text: `${v > 0 ? "+" : ""}${v}`, sign };
    }
  }
}

/** MAE/MFE magnitude in the chosen unit (always positive, no suffix). */
export function fmtExcursion(
  ticks: number | null,
  unit: PnlUnit,
  spec: { tickSize: number; tickValue: number },
  quantity: number,
): string {
  if (ticks === null) return "—";
  switch (unit) {
    case "usd":
      return "$" + Math.round(ticks * spec.tickValue * quantity).toLocaleString("en-US");
    case "ticks":
      return String(ticks);
    case "points":
      return String(Number((ticks * spec.tickSize).toFixed(2)));
  }
}

export const GRADE_LABEL: Record<string, string> = {
  A_PLUS: "A+", A: "A", A_MINUS: "A−",
  B_PLUS: "B+", B: "B", B_MINUS: "B−",
  C_PLUS: "C+", C: "C", C_MINUS: "C−",
  D: "D", F: "F",
};

export function gradeClass(grade: string | null): string {
  if (!grade) return "";
  return "g" + grade[0];
}

export const TRIGGER_LABEL: Record<string, string> = {
  PLAN: "plan", LEVEL: "level", NEWS: "news", FOMO: "fomo", TILT: "tilt", REVENGE: "revenge",
};

export const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  ACTIVE: { text: "active", cls: "active" },
  PLAYED_OUT: { text: "played out", cls: "done" },
  PARTIAL: { text: "partial", cls: "part" },
  STOPPED_THEN_TARGET: { text: "stop → target", cls: "part" },
  BE_THEN_TARGET: { text: "BE → target", cls: "part" },
  INVALIDATED: { text: "invalidated", cls: "invalid" },
};

export const OUTCOME_LABEL: Record<string, { text: string; cls: string }> = {
  PENDING: { text: "pending", cls: "active" },
  PLAYED_OUT: { text: "played out", cls: "done" },
  FAILED: { text: "failed", cls: "invalid" },
  NOT_TRIGGERED: { text: "never triggered", cls: "" },
};

/** Missed-trade reasons: conscious risk decisions vs emotional misses. */
export const MISSED_REASON_LABEL: Record<string, { label: string; kind: "conscious" | "emotional" }> = {
  RISK_LIMIT: { label: "Daily risk limit", kind: "conscious" },
  ALREADY_IN_TRADE: { label: "Already in a trade", kind: "conscious" },
  ENOUGH_FOR_TODAY: { label: "Enough for today", kind: "conscious" },
  FEAR_AFTER_LOSS: { label: "Fear after loss", kind: "emotional" },
  HESITATED: { label: "Hesitated", kind: "emotional" },
  MISSED_AWAY: { label: "Away / distracted", kind: "emotional" },
  OTHER: { label: "Other", kind: "emotional" },
};
