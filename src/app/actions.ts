"use server";
// Server actions: forms for ideas, plans, scenarios, trade attachment, CSV import.
// Single-user app (localhost / private deployment) — no auth layer yet.
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ACCOUNTS_COOKIE_NAME, COLS_COOKIE_NAME } from "@/lib/prefs";
import { TRADE_COLUMNS } from "@/lib/columns";
import { db } from "@/db";
import { docs, executions, ideas, instruments, plans, scenarios, settings, trades, userCommissions } from "@/db/schema";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { computeMaeMfeFor, importCsvFile, rebuildSymbol, type ImportResult } from "@/lib/import";
import { requireUserId } from "@/lib/auth";
import { parseInTimeZone } from "@/lib/format";
import { TIMEZONES } from "@/lib/settings";

// ---------- ideas ----------

const IDEA_TRIGGERS = ["PLAN", "LEVEL", "NEWS", "FOMO", "TILT", "REVENGE"] as const;
const IDEA_STATUSES = ["ACTIVE", "PLAYED_OUT", "PARTIAL", "STOPPED_THEN_TARGET", "BE_THEN_TARGET", "INVALIDATED"] as const;
const GRADES = ["A_PLUS", "A", "A_MINUS", "B_PLUS", "B", "B_MINUS", "C_PLUS", "C", "C_MINUS", "D", "F"] as const;

function str(fd: FormData, name: string): string {
  return String(fd.get(name) ?? "").trim();
}

/** The idea form's ATR, normalized to PRICE POINTS (the canonical storage):
 *  "ticks" input is multiplied by the instrument's tick size. The chosen unit
 *  is remembered as the preferred one for next time. */
async function atrPointsFrom(fd: FormData, uid: string, instrument: string): Promise<string | null> {
  const unit = str(fd, "atrUnit") === "ticks" ? "ticks" : "points";
  if (fd.has("atrUnit")) await setSetting(uid, "atrUnit", unit);
  const raw = Number(str(fd, "atr"));
  if (!(raw > 0)) return null;
  if (unit === "points") return String(raw);
  const inst = await db.query.instruments.findFirst({ where: (i, { eq: eq_ }) => eq_(i.symbol, instrument) });
  const ts = inst ? Number(inst.tickSize) : 0.25;
  return String(Number((raw * ts).toFixed(4)));
}

export async function createIdea(fd: FormData) {
  const uid = await requireUserId();
  // Plan link: explicit select wins; fall back to "the plan of that day".
  const planDate = str(fd, "planDate");
  let planId: string | null = str(fd, "planId") || null;
  if (!planId && planDate) {
    const plan = await db.query.plans.findFirst({ where: (pl, { and: and_, eq: eq_ }) => and_(eq_(pl.date, planDate), eq_(pl.userId, uid)) });
    planId = plan?.id ?? null;
  }
  const dateRaw = str(fd, "date");
  const trigger = str(fd, "trigger");
  const [idea] = await db
    .insert(ideas)
    .values({
      userId: uid,
      planId,
      docId: str(fd, "docId") || null,
      date: /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : null,
      instrument: str(fd, "instrument"),
      direction: str(fd, "direction") === "SHORT" ? "SHORT" : "LONG",
      title: str(fd, "title"),
      thesis: str(fd, "thesis"),
      invalidation: str(fd, "invalidation"),
      trigger: (IDEA_TRIGGERS as readonly string[]).includes(trigger) ? (trigger as (typeof IDEA_TRIGGERS)[number]) : "PLAN",
      comment: str(fd, "comment") || null,
      atr: await atrPointsFrom(fd, uid, str(fd, "instrument")),
    })
    .returning();

  // Optionally attach pre-selected trades.
  const tradeIds = fd.getAll("tradeIds").map(String).filter(Boolean);
  for (const tid of tradeIds) {
    await db.update(trades).set({ ideaId: idea.id }).where(and(eq(trades.id, tid), eq(trades.userId, uid)));
  }

  revalidatePath("/", "layout");
  // Straight to the idea page — the write-up editor (screenshots) lives there.
  redirect(`/ideas/${idea.id}/edit`);
}

export async function updateIdea(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const status = str(fd, "status");
  const grade = str(fd, "grade");
  const trigger = str(fd, "trigger");

  const existing = await db.query.ideas.findFirst({ where: (i, { and: and_, eq: eq_ }) => and_(eq_(i.id, id), eq_(i.userId, uid)) });
  if (!existing) return;

  const becameInvalidated = status === "INVALIDATED" && existing.status !== "INVALIDATED";
  const dateRaw = str(fd, "date");
  const planIdRaw = str(fd, "planId");

  await db
    .update(ideas)
    .set({
      date: /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : existing.date,
      planId: fd.has("planId") ? planIdRaw || null : existing.planId,
      docId: fd.has("docId") ? str(fd, "docId") || null : existing.docId,
      title: str(fd, "title") || existing.title,
      instrument: str(fd, "instrument") || existing.instrument,
      direction: str(fd, "direction") === "SHORT" ? "SHORT" : "LONG",
      thesis: str(fd, "thesis") || existing.thesis,
      invalidation: str(fd, "invalidation") || existing.invalidation,
      trigger: (IDEA_TRIGGERS as readonly string[]).includes(trigger) ? (trigger as (typeof IDEA_TRIGGERS)[number]) : existing.trigger,
      comment: str(fd, "comment") || null,
      status: (IDEA_STATUSES as readonly string[]).includes(status) ? (status as (typeof IDEA_STATUSES)[number]) : existing.status,
      grade: grade === "" ? null : (GRADES as readonly string[]).includes(grade) ? (grade as (typeof GRADES)[number]) : existing.grade,
      execGrade: !fd.has("execGrade")
        ? existing.execGrade
        : str(fd, "execGrade") === ""
          ? null
          : (GRADES as readonly string[]).includes(str(fd, "execGrade"))
            ? (str(fd, "execGrade") as (typeof GRADES)[number])
            : existing.execGrade,
      atr: !fd.has("atr") ? existing.atr : await atrPointsFrom(fd, uid, str(fd, "instrument") || existing.instrument),
      invalidatedAt: becameInvalidated ? new Date() : existing.invalidatedAt,
      updatedAt: new Date(),
    })
    .where(eq(ideas.id, id));

  revalidatePath("/", "layout");
  redirect(str(fd, "returnTo") || "/ideas");
}

export async function deleteIdea(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const { sessionLog, journalVersions } = await import("@/db/schema");
  // Trades survive the idea (they become rogue), live-journal entries just
  // lose the link; the idea's own journal history goes with it.
  await db.update(trades).set({ ideaId: null }).where(and(eq(trades.ideaId, id), eq(trades.userId, uid)));
  await db.update(sessionLog).set({ ideaId: null }).where(and(eq(sessionLog.ideaId, id), eq(sessionLog.userId, uid)));
  await db.delete(journalVersions).where(and(eq(journalVersions.kind, "idea"), eq(journalVersions.refId, id), eq(journalVersions.userId, uid)));
  await db.delete(ideas).where(and(eq(ideas.id, id), eq(ideas.userId, uid)));
  revalidatePath("/", "layout");
  const rt = str(fd, "returnTo");
  redirect(rt.startsWith("/") ? rt : "/ideas");
}

/** Attach several rogue trades to an idea (picker on the idea page). */
export async function attachTradesToIdea(fd: FormData) {
  const uid = await requireUserId();
  const ideaId = str(fd, "ideaId");
  const ids = fd.getAll("tradeIds").map(String).filter(Boolean);
  if (!ideaId || !ids.length) return;
  for (const tid of ids) {
    await db.update(trades).set({ ideaId, updatedAt: new Date() }).where(and(eq(trades.id, tid), eq(trades.userId, uid)));
  }
  revalidatePath("/", "layout");
  redirect(`/ideas/${ideaId}/edit`);
}

/** Attach / detach a trade to an idea (from the Trades table inline select). */
export async function setTradeIdea(fd: FormData) {
  const uid = await requireUserId();
  const tradeId = str(fd, "tradeId");
  const ideaId = str(fd, "ideaId");
  await db
    .update(trades)
    .set({ ideaId: ideaId === "" ? null : ideaId, updatedAt: new Date() })
    .where(and(eq(trades.id, tradeId), eq(trades.userId, uid)));
  revalidatePath("/", "layout");
}

/**
 * Save the original stop-loss as a SIZE (risk per contract) in the active
 * unit: usd -> dollars, ticks -> ticks, points -> points. The distance is
 * laid off from avg entry on the losing side and stored as a price.
 */
export async function setTradeStop(fd: FormData) {
  const uid = await requireUserId();
  const tradeId = str(fd, "tradeId");
  const raw = str(fd, "stopValue");
  const unit = str(fd, "unit"); // usd | ticks | points
  const value = raw === "" ? null : Number(raw);
  if (value !== null && (Number.isNaN(value) || value <= 0)) return;

  let price: number | null = null;
  if (value !== null) {
    const trade = await db.query.trades.findFirst({ where: (t, { and: and_, eq: eq_ }) => and_(eq_(t.id, tradeId), eq_(t.userId, uid)) });
    if (!trade) return;
    const inst = await db.query.instruments.findFirst({
      where: (i, { eq: eq_ }) => eq_(i.symbol, trade.instrument),
    });
    const tickSize = inst ? Number(inst.tickSize) : 0.25;
    const tickValue = inst ? Number(inst.tickValue) : 5;
    const distancePoints =
      unit === "ticks" ? value * tickSize : unit === "usd" ? (value / tickValue) * tickSize : value;
    const dir = trade.direction === "LONG" ? 1 : -1;
    price = Number(trade.avgEntryPrice) - dir * distancePoints;
  }

  await db
    .update(trades)
    .set({ stopPrice: price === null ? null : price.toFixed(4), updatedAt: new Date() })
    .where(and(eq(trades.id, tradeId), eq(trades.userId, uid)));
  revalidatePath("/", "layout");
}

/** Autosave for the rich per-idea write-up (screenshots + description). */
export async function saveIdeaJournal(id: string, content: unknown) {
  const uid = await requireUserId();
  if (content && typeof content === "object") content = pruneEmptyImages(content as TipTapNode);
  await snapshotJournal(uid, "idea", id, await journalContentOf(uid, "idea", id));
  await db.update(ideas).set({ journal: content, updatedAt: new Date() }).where(and(eq(ideas.id, id), eq(ideas.userId, uid)));
  revalidatePath(`/ideas/${id}/edit`);
}

/** Autosave for the evening recap's rich write-up (with version history). */
export async function saveRecapJournal(id: string, content: unknown) {
  const uid = await requireUserId();
  if (content && typeof content === "object") content = pruneEmptyImages(content as TipTapNode);
  const { dayRecaps } = await import("@/db/schema");
  await snapshotJournal(uid, "recap", id, await journalContentOf(uid, "recap", id));
  await db.update(dayRecaps).set({ journal: content, updatedAt: new Date() }).where(and(eq(dayRecaps.id, id), eq(dayRecaps.userId, uid)));
  revalidatePath("/recap");
}

/** The recap's structured fields: verdict chip, one-click causes, textareas. */
export async function saveRecapFields(input: {
  id: string;
  verdict?: string | null;
  wentWell?: string;
  wentWrong?: string;
  triggers?: unknown;
  drivers?: unknown;
  behaviors?: unknown;
}) {
  const uid = await requireUserId();
  const { dayRecaps } = await import("@/db/schema");
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (input.verdict !== undefined) {
    set.verdict = input.verdict && ["PLAYED_OUT", "PARTIAL", "AGAINST", "NO_PLAN"].includes(input.verdict) ? input.verdict : null;
  }
  if (input.wentWell !== undefined) set.wentWell = String(input.wentWell).trim() || null;
  if (input.wentWrong !== undefined) set.wentWrong = String(input.wentWrong).trim() || null;
  const causeList = (v: unknown): string[] =>
    Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.trim().slice(0, 120)).filter(Boolean))].slice(0, 30)
      : [];
  if (input.triggers !== undefined) set.triggers = causeList(input.triggers);
  if (input.drivers !== undefined) set.drivers = causeList(input.drivers);
  if (input.behaviors !== undefined) set.behaviors = causeList(input.behaviors);
  await db.update(dayRecaps).set(set).where(and(eq(dayRecaps.id, input.id), eq(dayRecaps.userId, uid)));
  revalidatePath("/", "layout");
}

/** Move a recap to another day (wrote it the next morning, picked the wrong
 *  date, etc.). One recap per day — a taken date shows a warning instead. */
export async function moveRecapDate(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const date = str(fd, "date");
  const { dayRecaps } = await import("@/db/schema");
  const row = await db.query.dayRecaps.findFirst({ where: (r, { and: and_, eq: eq_ }) => and_(eq_(r.id, id), eq_(r.userId, uid)) });
  if (!row) redirect("/recap");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date === row.date) redirect(`/recap/${row.date}`);
  const taken = await db.query.dayRecaps.findFirst({
    where: (r, { and: and_, eq: eq_, ne: ne_ }) => and_(eq_(r.userId, uid), eq_(r.date, date), ne_(r.id, id)),
  });
  if (taken) redirect(`/recap/${row.date}?dateTaken=${date}`);
  await db.update(dayRecaps).set({ date, updatedAt: new Date() }).where(and(eq(dayRecaps.id, id), eq(dayRecaps.userId, uid)));
  revalidatePath("/", "layout");
  redirect(`/recap/${date}`);
}

/** Delete an (accidental) recap — e.g. opened on a wrong date and left empty. */
export async function deleteRecap(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const { dayRecaps, journalVersions } = await import("@/db/schema");
  await db.delete(journalVersions).where(and(eq(journalVersions.kind, "recap"), eq(journalVersions.refId, id), eq(journalVersions.userId, uid)));
  await db.delete(dayRecaps).where(and(eq(dayRecaps.id, id), eq(dayRecaps.userId, uid)));
  revalidatePath("/", "layout");
  redirect("/recap");
}

/** Autosave for the rich per-trade journal (Notion-like editor on trade page). */
export async function saveTradeJournal(id: string, content: unknown) {
  const uid = await requireUserId();
  if (content && typeof content === "object") content = pruneEmptyImages(content as TipTapNode);
  await snapshotJournal(uid, "trade", id, await journalContentOf(uid, "trade", id));
  await db.update(trades).set({ journal: content, updatedAt: new Date() }).where(and(eq(trades.id, id), eq(trades.userId, uid)));
  revalidatePath(`/trades/${id}`);
}

/** Inline single-field updates from the trades table (keyLevel / ofConfirmation).
 *  New values are added to the dropdown vocabulary in settings automatically. */
export async function setTradeField(fd: FormData) {
  const uid = await requireUserId();
  const tradeId = str(fd, "tradeId");
  const field = str(fd, "field");
  const value = str(fd, "value") || null;
  if (field !== "keyLevel" && field !== "ofConfirmation") return;
  await db
    .update(trades)
    .set({ [field]: value, updatedAt: new Date() })
    .where(and(eq(trades.id, tradeId), eq(trades.userId, uid)));

  if (value) {
    const { getSettings } = await import("@/lib/settings");
    const prefs = await getSettings(uid);
    const key = field === "keyLevel" ? "keyLevelOptions" : "ofConfOptions";
    const list = field === "keyLevel" ? prefs.keyLevelOptions : prefs.ofConfOptions;
    if (!list.some((v) => v.toLowerCase() === value.toLowerCase())) {
      await setSetting(uid, key, [...list, value]);
    }
  }
  revalidatePath("/", "layout");
}

/**
 * Manually add a trade (no CSV executions behind it). Times are entered in the
 * Chart timezone. P&L is computed from prices; commission left blank falls back
 * to the per-contract commission from Settings (× contracts × 2 sides).
 * Manual trades survive CSV re-imports (rebuild only touches execution-linked
 * trades); MAE/MFE fills in automatically if bars for that day are imported.
 */
export async function createManualTrade(fd: FormData) {
  const uid = await requireUserId();
  const account = str(fd, "account");
  const instrument = str(fd, "instrument");
  const direction = str(fd, "direction") === "SHORT" ? ("SHORT" as const) : ("LONG" as const);
  const quantity = Math.round(Number(str(fd, "quantity")));
  const entryAt = str(fd, "entryAt"); // "YYYY-MM-DDTHH:MM" from datetime-local
  const exitAt = str(fd, "exitAt");
  const entryPrice = Number(str(fd, "entryPrice"));
  const exitPriceRaw = str(fd, "exitPrice");
  const exitPrice = exitPriceRaw === "" ? null : Number(exitPriceRaw);
  const commissionRaw = str(fd, "commission");
  const ideaId = str(fd, "ideaId") || null;
  const note = str(fd, "note") || null;
  const keyLevel = str(fd, "keyLevel") || null;
  const ofConfirmation = str(fd, "ofConfirmation") || null;
  const stopRaw = str(fd, "stopValue");
  const stopUnit = str(fd, "stopUnit"); // usd | ticks | points

  const dtOk = (s: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s);
  if (!account || !instrument || !(quantity > 0) || !dtOk(entryAt) || !(entryPrice > 0)) return;
  if (exitPrice !== null && !(exitPrice > 0)) return;

  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const toDate = (s: string) => parseInTimeZone(s.replace("T", " ").slice(0, 16) + ":00", prefs.timezone);
  const entryTime = toDate(entryAt);
  const exitTime = dtOk(exitAt) && exitPrice !== null ? toDate(exitAt) : null;
  const closed = exitTime !== null && exitPrice !== null;

  const inst = await db.query.instruments.findFirst({ where: (i, { eq: eq_ }) => eq_(i.symbol, instrument) });
  const tickSize = inst ? Number(inst.tickSize) : 0.25;
  const tickValue = inst ? Number(inst.tickValue) : 5;
  const rtRow = await db.query.userCommissions.findFirst({
    where: (c, { and: and_, eq: eq_ }) => and_(eq_(c.userId, uid), eq_(c.symbol, instrument)),
  });
  const rt = rtRow ? Number(rtRow.commission) : 0; // USD per contract, round trip

  // Commission: explicit value wins; blank = Settings round-trip commission
  // (half of it while the trade is still open — only the entry side filled).
  const commission =
    commissionRaw !== "" && Number(commissionRaw) >= 0
      ? Number(commissionRaw)
      : rt * quantity * (closed ? 1 : 0.5);

  const dir = direction === "LONG" ? 1 : -1;
  const pnl = closed ? (exitPrice - entryPrice) * dir * quantity * (tickValue / tickSize) - commission : null;

  // Original stop-loss entered as a SIZE per contract → stored as a price
  // (same rule as the SL column in the trades table).
  let stopPrice: number | null = null;
  const stopVal = stopRaw === "" ? null : Number(stopRaw);
  if (stopVal !== null && stopVal > 0) {
    const distancePoints =
      stopUnit === "ticks" ? stopVal * tickSize : stopUnit === "usd" ? (stopVal / tickValue) * tickSize : stopVal;
    stopPrice = entryPrice - dir * distancePoints;
  }

  const [ins] = await db
    .insert(trades)
    .values({
      userId: uid,
      ideaId,
      account,
      instrument,
      direction,
      quantity,
      entryTime,
      exitTime,
      avgEntryPrice: entryPrice.toFixed(4),
      avgExitPrice: exitPrice === null ? null : exitPrice.toFixed(4),
      pnl: pnl === null ? null : pnl.toFixed(2),
      commission: commission.toFixed(2),
      stopPrice: stopPrice === null ? null : stopPrice.toFixed(4),
      keyLevel,
      ofConfirmation,
      note,
    })
    .returning({ id: trades.id });

  // Remember new Key Level / OF confirmation values in the dropdown vocabulary,
  // exactly like inline editing in the trades table does.
  for (const [val, key, list] of [
    [keyLevel, "keyLevelOptions", prefs.keyLevelOptions],
    [ofConfirmation, "ofConfOptions", prefs.ofConfOptions],
  ] as const) {
    if (val && !list.some((v) => v.toLowerCase() === val.toLowerCase())) {
      await setSetting(uid, key, [...list, val]);
    }
  }

  // MAE/MFE from bars, if that day's bars are already imported.
  await computeMaeMfeFor(uid, account, [instrument]);

  revalidatePath("/", "layout");
  redirect(`/trades/${ins.id}`);
}

/** Delete a manually added trade. Trades built from CSV executions are protected. */
export async function deleteManualTrade(fd: FormData) {
  const uid = await requireUserId();
  const tradeId = str(fd, "tradeId");
  const linked = await db.query.executions.findFirst({ where: eq(executions.tradeId, tradeId) });
  if (linked) return; // imported trade — comes back on re-import anyway; don't allow
  await db.delete(trades).where(and(eq(trades.id, tradeId), eq(trades.userId, uid)));
  revalidatePath("/", "layout");
  redirect(str(fd, "returnTo") || "/trades");
}

/** Merge selected trades into one (partial exits imported as separate rows —
 *  e.g. a DeepCharts position scaled out in parts). Contracts are summed,
 *  entry/exit prices become weighted averages, P&L and commission are summed;
 *  entry time = earliest, exit time = latest. SL / key level / OF / note /
 *  journal / idea are taken from the first row that has them. The earliest
 *  row survives (links keep working); the others are deleted. */
export async function mergeTrades(fd: FormData) {
  const uid = await requireUserId();
  const ids = [...fd.getAll("mergeIds"), ...fd.getAll("t")].map(String).filter(Boolean);
  const returnTo = str(fd, "returnTo") || "/trades";
  const fail = (msg: string) =>
    redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}mergeError=${encodeURIComponent(msg)}`);
  if (ids.length < 2) fail("Select at least two trades to merge");
  const rows = await db.select().from(trades).where(and(inArray(trades.id, ids), eq(trades.userId, uid)));
  if (rows.length < 2) fail("Trades not found");
  if (new Set(rows.map((r) => `${r.account}|${r.instrument}|${r.direction}`)).size > 1)
    fail("Only trades with the same account, instrument and direction can be merged");
  if (rows.some((r) => !r.exitTime || r.avgExitPrice === null)) fail("All trades must be closed to merge");
  if (rows.some((r) => r.pnl === null)) fail("All trades must have a P&L to merge");

  rows.sort((a, b) => a.entryTime.getTime() - b.entryTime.getTime());
  const keep = rows[0];
  const qty = rows.reduce((a, r) => a + r.quantity, 0);
  const avgEntry = rows.reduce((a, r) => a + Number(r.avgEntryPrice) * r.quantity, 0) / qty;
  const avgExit = rows.reduce((a, r) => a + Number(r.avgExitPrice) * r.quantity, 0) / qty;
  const exitTime = new Date(Math.max(...rows.map((r) => r.exitTime!.getTime())));
  const pnl = rows.reduce((a, r) => a + Number(r.pnl), 0);
  const commission = rows.reduce((a, r) => a + Number(r.commission), 0);
  const first = <K extends "stopPrice" | "keyLevel" | "ofConfirmation" | "note" | "journal" | "ideaId">(k: K) =>
    rows.map((r) => r[k]).find((v) => v !== null && v !== "") ?? null;

  await db
    .update(trades)
    .set({
      quantity: qty,
      avgEntryPrice: avgEntry.toFixed(4),
      avgExitPrice: avgExit.toFixed(4),
      exitTime,
      pnl: pnl.toFixed(2),
      commission: commission.toFixed(2),
      stopPrice: first("stopPrice") as string | null,
      keyLevel: first("keyLevel") as string | null,
      ofConfirmation: first("ofConfirmation") as string | null,
      note: first("note") as string | null,
      journal: first("journal"),
      ideaId: first("ideaId") as string | null,
      // Recomputed below for the widened time window.
      maeTicks: null,
      mfeTicks: null,
      maePrice: null,
      mfePrice: null,
      updatedAt: new Date(),
    })
    .where(eq(trades.id, keep.id));
  await db.delete(trades).where(inArray(trades.id, rows.slice(1).map((r) => r.id)));
  await computeMaeMfeFor(uid, null, [keep.instrument]);

  revalidatePath("/", "layout");
  redirect(returnTo);
}

/** Change the account label of a trade that has no linked executions
 *  (manual / trade-list imports — e.g. to tell DeepCharts accounts apart).
 *  Executions-built trades are protected: a re-import would restore the
 *  account from the CSV anyway. */
export async function setTradeAccount(fd: FormData) {
  const uid = await requireUserId();
  const tradeId = str(fd, "tradeId");
  const account = str(fd, "account");
  if (!account) return;
  const linked = await db.query.executions.findFirst({ where: eq(executions.tradeId, tradeId) });
  if (linked) return;
  await db.update(trades).set({ account, updatedAt: new Date() }).where(and(eq(trades.id, tradeId), eq(trades.userId, uid)));
  await widenAccountFilter([account]);
  revalidatePath("/", "layout");
}

/** Rename an account across all its trades — only for accounts that have no
 *  executions behind them (imported trade lists / manual trades). */
export async function renameAccount(fd: FormData) {
  const uid = await requireUserId();
  const from = str(fd, "from");
  const to = str(fd, "to");
  if (!from || !to || from === to) return;
  const hasExecs = await db.query.executions.findFirst({ where: (e, { and: and_, eq: eq_ }) => and_(eq_(e.account, from), eq_(e.userId, uid)) });
  if (hasExecs) return; // NT-imported account — names come from the CSVs
  await db.update(trades).set({ account: to }).where(and(eq(trades.account, from), eq(trades.userId, uid)));

  // Keep the account filter working: replace the old name if it was selected.
  const jar = await cookies();
  const raw = jar.get(ACCOUNTS_COOKIE_NAME)?.value;
  if (raw) {
    const selected = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (selected.includes(from)) {
      const next = [...new Set(selected.map((a) => (a === from ? to : a)))];
      jar.set(ACCOUNTS_COOKIE_NAME, next.join(","), { maxAge: 60 * 60 * 24 * 365, path: "/" });
    }
  }
  revalidatePath("/", "layout");
}

export async function setTradeNote(fd: FormData) {
  const uid = await requireUserId();
  const tradeId = str(fd, "tradeId");
  await db
    .update(trades)
    .set({ note: str(fd, "note") || null, updatedAt: new Date() })
    .where(and(eq(trades.id, tradeId), eq(trades.userId, uid)));
  revalidatePath("/", "layout");
}

// ---------- plan / scenarios ----------

export async function upsertPlan(fd: FormData) {
  const uid = await requireUserId();
  const date = str(fd, "date");
  const analysis = str(fd, "analysis");
  const newsRaw = str(fd, "news");
  // News entered as lines: "15:30 | Retail Sales (US) | high"
  const news = newsRaw
    ? newsRaw
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const [time = "", title = "", importance = "medium"] = l.split("|").map((s) => s.trim());
          return { time, title, importance: (["high", "medium", "low"].includes(importance) ? importance : "medium") as "high" | "medium" | "low" };
        })
    : null;

  const existing = await db.query.plans.findFirst({ where: (pl, { and: and_, eq: eq_ }) => and_(eq_(pl.date, date), eq_(pl.userId, uid)) });
  if (existing) {
    await db.update(plans).set({ analysis, news, updatedAt: new Date() }).where(eq(plans.id, existing.id));
  } else {
    await db.insert(plans).values({ userId: uid, date, analysis, news });
  }
  revalidatePath("/", "layout");
  redirect(`/day/${date}`);
}

export async function addScenario(fd: FormData) {
  const planId = str(fd, "planId");
  const count = await db.query.scenarios.findMany({ where: eq(scenarios.planId, planId) });
  await db.insert(scenarios).values({
    planId,
    sortOrder: count.length + 1,
    condition: str(fd, "condition"),
    direction: str(fd, "direction") === "SHORT" ? "SHORT" : str(fd, "direction") === "LONG" ? "LONG" : null,
    expectedZone: str(fd, "expectedZone") || null,
  });
  revalidatePath("/", "layout");
}

const OUTCOMES = ["PENDING", "PLAYED_OUT", "FAILED", "NOT_TRIGGERED"] as const;

export async function setScenarioOutcome(fd: FormData) {
  const id = str(fd, "id");
  const outcome = str(fd, "outcome");
  if (!(OUTCOMES as readonly string[]).includes(outcome)) return;
  await db
    .update(scenarios)
    .set({ outcome: outcome as (typeof OUTCOMES)[number], reviewNote: str(fd, "reviewNote") || null })
    .where(eq(scenarios.id, id));
  revalidatePath("/", "layout");
}

export async function deleteScenario(fd: FormData) {
  await db.delete(scenarios).where(eq(scenarios.id, str(fd, "id")));
  revalidatePath("/", "layout");
}

// ---------- docs (the Plans section) ----------

export async function createDoc() {
  const uid = await requireUserId();
  const [doc] = await db.insert(docs).values({ userId: uid, title: "Untitled" }).returning({ id: docs.id });
  revalidatePath("/plans");
  redirect(`/plans/${doc.id}`);
}

/** Evening verdicts on the morning's scenarios (set from the Recap). */
export async function saveScenarioOutcomes(input: { date: string; outcomes: Record<string, string | null> }) {
  const uid = await requireUserId();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return;
  const { dayFrames } = await import("@/db/schema");
  const frame = await db.query.dayFrames.findFirst({
    where: (f, { and: and_, eq: eq_ }) => and_(eq_(f.userId, uid), eq_(f.date, input.date)),
  });
  if (!frame) return;
  const allowed = new Set(frame.scenarios ?? []);
  const outcomes: Record<string, string> = {};
  for (const [name, v] of Object.entries(input.outcomes ?? {})) {
    if (allowed.has(name) && v && ["PLAYED", "FAILED", "NOT_TRIGGERED"].includes(v)) outcomes[name] = v;
  }
  await db
    .update(dayFrames)
    .set({ scenarioOutcomes: Object.keys(outcomes).length ? outcomes : null, updatedAt: new Date() })
    .where(and(eq(dayFrames.id, frame.id), eq(dayFrames.userId, uid)));
  revalidatePath("/", "layout");
}

/** Move a plan document to another day (or attach a date-less document to a
 *  day, making it that day's plan). One plan per day: if the target day
 *  already has one, nothing changes and the page shows a warning. */
export async function setDocDate(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const date = str(fd, "date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) redirect(`/plans/${id}`);
  const taken = await db.query.docs.findFirst({
    where: (d, { and: and_, eq: eq_, ne: ne_ }) => and_(eq_(d.userId, uid), eq_(d.date, date), ne_(d.id, id)),
  });
  if (taken) redirect(`/plans/${id}?dateTaken=${date}`);
  const doc = await db.query.docs.findFirst({ where: (d, { and: and_, eq: eq_ }) => and_(eq_(d.id, id), eq_(d.userId, uid)) });
  if (!doc) redirect("/plans");
  // Keep a custom title; refresh the automatic "Plan · ..." one.
  const auto = doc.title === "Untitled" || doc.title.startsWith("Plan · ");
  const title = auto
    ? `Plan · ${new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(date + "T12:00:00Z"))}`
    : doc.title;
  await db.update(docs).set({ date, title, updatedAt: new Date() }).where(and(eq(docs.id, id), eq(docs.userId, uid)));
  // The day frame follows the plan: if the old day had one and the new day
  // doesn't, it moves along (it was written for this plan, just misdated).
  if (doc.date && doc.date !== date) {
    const { dayFrames } = await import("@/db/schema");
    const [oldFrame, newFrame] = await Promise.all([
      db.query.dayFrames.findFirst({ where: (f, { and: and_, eq: eq_ }) => and_(eq_(f.userId, uid), eq_(f.date, doc.date!)) }),
      db.query.dayFrames.findFirst({ where: (f, { and: and_, eq: eq_ }) => and_(eq_(f.userId, uid), eq_(f.date, date)) }),
    ]);
    if (oldFrame && !newFrame) {
      await db.update(dayFrames).set({ date, updatedAt: new Date() }).where(and(eq(dayFrames.id, oldFrame.id), eq(dayFrames.userId, uid)));
    }
  }
  revalidatePath("/", "layout");
  redirect(`/plans/${id}`);
}

/** Open (or create) the daily plan note for a calendar day. */
export async function openDailyDoc(fd: FormData) {
  const uid = await requireUserId();
  const date = str(fd, "date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const existing = await db.query.docs.findFirst({ where: (d, { and: and_, eq: eq_ }) => and_(eq_(d.date, date), eq_(d.userId, uid)) });
  if (existing) redirect(`/plans/${existing.id}`);
  const title = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
  }).format(new Date(date + "T12:00:00Z"));
  const [doc] = await db.insert(docs).values({ userId: uid, title: `Plan · ${title}`, date }).returning({ id: docs.id });
  revalidatePath("/plans");
  redirect(`/plans/${doc.id}`);
}

type TipTapNode = { type?: string; attrs?: { src?: string | null }; content?: TipTapNode[] };

/** Drop image nodes that lost their src (failed uploads) so they don't pile up. */
function pruneEmptyImages(node: TipTapNode): TipTapNode {
  return {
    ...node,
    content: node.content
      ?.filter((n) => !(n.type === "image" && !n.attrs?.src))
      .map(pruneEmptyImages),
  };
}

/** Autosave endpoint for the editor (called from the client, not a form). */
export async function saveDoc(id: string, title: string, content: unknown) {
  const uid = await requireUserId();
  if (content && typeof content === "object") content = pruneEmptyImages(content as TipTapNode);
  await snapshotJournal(uid, "doc", id, await journalContentOf(uid, "doc", id));
  await db
    .update(docs)
    .set({ title: title.trim() || "Untitled", content, updatedAt: new Date() })
    .where(and(eq(docs.id, id), eq(docs.userId, uid)));
  revalidatePath("/plans");
}

export async function deleteDoc(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  await db.delete(docs).where(and(eq(docs.id, id), eq(docs.userId, uid)));
  revalidatePath("/plans");
  redirect("/plans");
}

// ---------- display preferences ----------

/** Save visible trade-table columns to a cookie. All selected = clear cookie. */
export async function setTradeColumns(fd: FormData) {
  const selected = fd.getAll("cols").map(String).filter(Boolean);
  const jar = await cookies();
  if (selected.length === 0 || selected.length === TRADE_COLUMNS.length) jar.delete(COLS_COOKIE_NAME);
  else jar.set(COLS_COOKIE_NAME, selected.join(","), { maxAge: 60 * 60 * 24 * 365, path: "/" });
  revalidatePath("/trades");
}

/** Save the multi-select account filter to a cookie. Empty selection = all. */
export async function setAccountFilter(fd: FormData) {
  const selected = fd.getAll("accounts").map(String).filter(Boolean);
  const all = str(fd, "allAccounts") === "1" || selected.length === 0;
  const jar = await cookies();
  if (all) jar.delete(ACCOUNTS_COOKIE_NAME);
  else jar.set(ACCOUNTS_COOKIE_NAME, selected.join(","), { maxAge: 60 * 60 * 24 * 365, path: "/" });
  revalidatePath("/", "layout");
}

// ---------- settings ----------

async function setSetting(userId: string, key: string, value: unknown) {
  await db
    .insert(settings)
    .values({ userId, key, value })
    .onConflictDoUpdate({ target: [settings.userId, settings.key], set: { value } });
}

/** Vocabularies the inline pencil editor may rewrite (and nothing else). */
const EDITABLE_VOCABS = new Set([
  "keyLevelOptions",
  "ofConfOptions",
  "playbookOptions",
  "redFlagOptions",
  "noteCategoryOptions",
  "tradeTagOptions",
  "psychStateOptions",
  "recapTriggerOptions",
  "recapDriverOptions",
  "recapBehaviorOptions",
]);

/** Replace one chip vocabulary with an edited list (rename / remove / add).
 *  Removing an option only shrinks the pick list — data already marked with
 *  it is untouched and still displays. */
export async function saveVocabList(input: { key: string; options: unknown }) {
  const uid = await requireUserId();
  if (!EDITABLE_VOCABS.has(input.key)) return;
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const v of Array.isArray(input.options) ? input.options : []) {
    if (typeof v !== "string") continue;
    const s = v.trim().slice(0, 120);
    if (!s) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    clean.push(s);
    if (clean.length >= 100) break;
  }
  await setSetting(uid, input.key, clean);
  revalidatePath("/", "layout");
}

export async function saveDisplaySettings(fd: FormData) {
  const uid = await requireUserId();
  const tz = str(fd, "timezone");
  const importTz = str(fd, "importTimezone");
  const theme = str(fd, "theme") === "light" ? "light" : "dark";
  if (TIMEZONES.includes(tz)) await setSetting(uid, "timezone", tz);
  if (TIMEZONES.includes(importTz)) await setSetting(uid, "importTimezone", importTz);
  await setSetting(uid, "theme", theme);
  const df = str(fd, "dateFormat");
  if (df === "eu" || df === "us") await setSetting(uid, "dateFormat", df);
  if (fd.has("calcur")) {
    const KNOWN = ["USD", "EUR", "GBP", "JPY", "CAD", "AUD", "NZD", "CHF", "CNY"];
    const cur = [...new Set(fd.getAll("calcur").map(String))].filter((c) => KNOWN.includes(c));
    if (cur.length) await setSetting(uid, "calendarCurrencies", cur);
  }
  revalidatePath("/", "layout");
}

/** Update one instrument's specs; commissions are re-applied to all trades. */
export async function saveInstrument(fd: FormData) {
  const uid = await requireUserId();
  const symbol = str(fd, "symbol");
  const tickSize = Number(str(fd, "tickSize"));
  const tickValue = Number(str(fd, "tickValue"));
  const commission = Number(str(fd, "commission"));
  if (!symbol || !(tickSize > 0) || !(tickValue > 0) || commission < 0 || Number.isNaN(commission)) return;
  await db
    .update(instruments)
    .set({ tickSize: String(tickSize), tickValue: String(tickValue) })
    .where(eq(instruments.symbol, symbol));
  await db
    .insert(userCommissions)
    .values({ userId: uid, symbol, commission: String(commission) })
    .onConflictDoUpdate({ target: [userCommissions.userId, userCommissions.symbol], set: { commission: String(commission) } });
  // Executions-built trades of this one symbol: rebuild from fills.
  await rebuildSymbol(uid, symbol);

  // Trades without executions behind them (trade lists, manual entry, merges):
  // one SQL update — P&L shifts by the commission delta, so it stays net.
  const rate = commission;
  await db
    .update(trades)
    .set({
      pnl: sql`case when ${trades.pnl} is null then null else round((${trades.pnl} + ${trades.commission} - ${rate}::numeric * ${trades.quantity})::numeric, 2) end`,
      commission: sql`round((${rate}::numeric * ${trades.quantity})::numeric, 2)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(trades.userId, uid),
        eq(trades.instrument, symbol),
        sql`abs(${trades.commission} - ${rate}::numeric * ${trades.quantity}) > 0.005`,
        sql`${trades.id} not in (select trade_id from executions where trade_id is not null)`,
      ),
    );

  revalidatePath("/", "layout");
}

export async function addInstrument(fd: FormData) {
  const uid = await requireUserId();
  const symbol = str(fd, "symbol").toUpperCase();
  const name = str(fd, "name") || symbol;
  const tickSize = Number(str(fd, "tickSize"));
  const tickValue = Number(str(fd, "tickValue"));
  const commission = Number(str(fd, "commission")) || 0;
  if (!/^[A-Z0-9]{1,8}$/.test(symbol) || !(tickSize > 0) || !(tickValue > 0)) return;
  await db
    .insert(instruments)
    .values({ symbol, name, tickSize: String(tickSize), tickValue: String(tickValue) })
    .onConflictDoNothing();
  if (commission > 0) {
    await db
      .insert(userCommissions)
      .values({ userId: uid, symbol, commission: String(commission) })
      .onConflictDoUpdate({ target: [userCommissions.userId, userCommissions.symbol], set: { commission: String(commission) } });
  }
  revalidatePath("/settings");
}

// ---------- CSV import ----------

export type ImportState = { results: ImportResult[] } | null;

export async function importCsvs(_prev: ImportState, fd: FormData): Promise<ImportState> {
  const uid = await requireUserId();
  const files = fd.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  const results: ImportResult[] = [];
  for (const f of files) {
    const text = await f.text();
    const res = await importCsvFile(uid, f.name, text);
    await widenAccountFilter(res.accounts);
    results.push(res);
  }
  revalidatePath("/", "layout");
  return { results };
}

/**
 * Import one PIECE of a CSV file. Big files (tick bars) exceed the per-request
 * body limits (Next server actions + Vercel's ~4.5 MB cap), so the browser
 * splits them into line-aligned chunks, each with the header line prepended,
 * and sends them one by one. Bars are idempotent and executions are deduped,
 * so partial re-sends are safe.
 */
export async function importCsvPart(fd: FormData): Promise<ImportResult> {
  const uid = await requireUserId();
  const filename = str(fd, "name");
  const file = fd.get("part");
  const text = file instanceof File ? await file.text() : String(file ?? "");
  const res = await importCsvFile(uid, filename, text, str(fd, "account") || undefined);
  await widenAccountFilter(res.accounts);
  if (str(fd, "last") === "1") revalidatePath("/", "layout");
  return res;
}

/** Record a finished (or failed) file import in the history the Import page
 *  shows, keeping the latest 50 per user. */
export async function logImportResult(input: {
  filename: string;
  kind: string;
  inserted: number;
  skipped: number;
  tradesBuilt?: number;
  error?: string | null;
}) {
  const uid = await requireUserId();
  const { importLog } = await import("@/db/schema");
  await db.insert(importLog).values({
    userId: uid,
    filename: String(input.filename).slice(0, 300),
    kind: ["EXECUTIONS", "BARS", "TRADES", "UNKNOWN"].includes(input.kind) ? input.kind : "UNKNOWN",
    inserted: Math.max(0, Math.floor(Number(input.inserted) || 0)),
    skipped: Math.max(0, Math.floor(Number(input.skipped) || 0)),
    tradesBuilt: input.tradesBuilt === undefined ? null : Math.max(0, Math.floor(Number(input.tradesBuilt) || 0)),
    error: input.error ? String(input.error).slice(0, 1000) : null,
  });
  await db.execute(sql`
    DELETE FROM import_log WHERE id IN (
      SELECT id FROM import_log WHERE user_id = ${uid} ORDER BY created_at DESC OFFSET 50
    )`);
  revalidatePath("/import");
}

/** If the account filter is active and the import brought trades for accounts
 *  outside it, add them — otherwise fresh trades look like they vanished. */
async function widenAccountFilter(accounts?: string[]) {
  if (!accounts?.length) return;
  const jar = await cookies();
  const raw = jar.get(ACCOUNTS_COOKIE_NAME)?.value;
  if (!raw) return; // no filter = all accounts visible already
  const selected = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const missing = accounts.filter((a) => !selected.includes(a));
  if (!missing.length) return;
  jar.set(ACCOUNTS_COOKIE_NAME, [...selected, ...missing].join(","), { maxAge: 60 * 60 * 24 * 365, path: "/" });
}

// ---------- platform sample uploads ----------

/** "My platform isn't supported": store a sample export so a parser can be
 *  built for it. Only the head of the file is kept — enough to see the format. */
export async function uploadPlatformSample(fd: FormData) {
  const uid = await requireUserId();
  const platform = str(fd, "platform");
  const note = str(fd, "note") || null;
  const file = fd.get("file");
  if (!platform || !(file instanceof File) || file.size === 0) return;
  const text = (await file.text()).slice(0, 200_000);
  const { platformSamples, users: usersT } = await import("@/db/schema");
  await db.insert(platformSamples).values({ userId: uid, platform, filename: file.name, content: text, note });
  const { notifyOwner } = await import("@/lib/email");
  const sender = await db.query.users.findFirst({ where: eq(usersT.id, uid) });
  await notifyOwner(
    "New platform sample in TradeJournal",
    `<p><b>${sender?.email ?? uid}</b> uploaded a sample for <b>${platform.replace(/</g, "&lt;")}</b> (${file.name.replace(/</g, "&lt;")})${note ? ` — “${note.replace(/</g, "&lt;")}”` : ""}. It's on the Admin screen.</p>`,
    uid,
  );
  revalidatePath("/import");
}

/** PUBLIC platform-sample form (/platforms) — no account needed, so a Reddit
 *  visitor can send their export in one minute. Honeypot + size caps. */
export async function publicPlatformSample(fd: FormData) {
  if (str(fd, "website")) redirect("/platforms?sent=1"); // honeypot: bots fill it, humans never see it
  const platform = str(fd, "platform").slice(0, 120);
  const contact = str(fd, "contact").slice(0, 200) || null;
  const note = str(fd, "note").slice(0, 1000) || null;
  const file = fd.get("file");
  if (!platform || !(file instanceof File) || file.size === 0 || file.size > 5_000_000) redirect("/platforms?sent=1");
  const f = file as File;
  const text = (await f.text()).slice(0, 200_000);
  const { platformSamples } = await import("@/db/schema");
  await db.insert(platformSamples).values({ userId: null, platform, filename: f.name.slice(0, 200), content: text, note, contact });
  const { notifyOwner } = await import("@/lib/email");
  await notifyOwner(
    "New platform sample (public form)",
    `<p><b>${platform.replace(/</g, "&lt;")}</b> — ${f.name.replace(/</g, "&lt;")}${contact ? `, contact: <b>${contact.replace(/</g, "&lt;")}</b>` : ", no contact left"}${note ? `<br/>“${note.replace(/</g, "&lt;")}”` : ""}</p><p>It's waiting on the Admin screen.</p>`,
  );
  redirect("/platforms?sent=1");
}

// ---------- sandbox mode (owner only) ----------

/** Switch the owner into the sandbox journal: a scratch account for testing
 *  sample imports without touching the owner's own statistics. */
export async function enterSandbox() {
  const { realUserId, ownerUserId, SANDBOX_COOKIE, SANDBOX_EMAIL } = await import("@/lib/auth");
  const real = await realUserId();
  if (!real || real !== (await ownerUserId())) return;
  const { users } = await import("@/db/schema");
  const existing = await db.query.users.findFirst({ where: eq(users.email, SANDBOX_EMAIL) });
  if (!existing) {
    // Not loginable: the hash matches no password.
    await db.insert(users).values({ email: SANDBOX_EMAIL, passwordHash: "-" }).onConflictDoNothing();
  }
  const jar = await cookies();
  jar.set(SANDBOX_COOKIE, "1", { httpOnly: true, sameSite: "lax", path: "/" });
  revalidatePath("/", "layout");
  redirect("/import");
}

export async function exitSandbox() {
  const { SANDBOX_COOKIE } = await import("@/lib/auth");
  const jar = await cookies();
  jar.delete(SANDBOX_COOKIE);
  revalidatePath("/", "layout");
  redirect("/admin");
}

// ---------- feedback ----------

/** Any signed-in user: complaints, missing features, suggestions. */
export async function sendFeedback(fd: FormData) {
  const uid = await requireUserId();
  const message = str(fd, "message");
  if (!message) return;
  const { feedback, users: usersT } = await import("@/db/schema");
  await db.insert(feedback).values({ userId: uid, message: message.slice(0, 5000), page: str(fd, "page") || null });
  const { notifyOwner } = await import("@/lib/email");
  const sender = await db.query.users.findFirst({ where: eq(usersT.id, uid) });
  await notifyOwner(
    "New feedback in TradeJournal",
    `<p>From <b>${sender?.email ?? uid}</b>${str(fd, "page") ? ` (page ${str(fd, "page")})` : ""}:</p><p style="white-space:pre-wrap;border-left:3px solid #26292f;padding-left:12px;">${message.slice(0, 1200).replace(/</g, "&lt;")}</p>`,
    uid,
  );
  redirect("/feedback?sent=1");
}

/** Sidebar personalization: the user's item order and hidden items. */
export async function saveSidebarLayout(input: { order: string[]; hidden: string[] }) {
  const uid = await requireUserId();
  const clean = (xs: string[]) => [...new Set((xs ?? []).map(String).filter((s) => s.startsWith("/")))].slice(0, 40);
  await setSetting(uid, "sidebarOrder", clean(input.order));
  await setSetting(uid, "sidebarHidden", clean(input.hidden));
  revalidatePath("/", "layout");
}

/** Execution tags on a trade ("tight stop", "fast BE", …). A new tag joins
 *  the shared vocabulary for good. */
export async function setTradeTags(input: { tradeId: string; tags: string[]; newTag?: string }) {
  const uid = await requireUserId();
  const tags = [...new Set((input.tags ?? []).map((s) => String(s).trim()).filter(Boolean))].slice(0, 12);
  const newTag = (input.newTag ?? "").trim();
  if (newTag && !tags.some((t) => t.toLowerCase() === newTag.toLowerCase())) tags.push(newTag.slice(0, 60));
  await db
    .update(trades)
    .set({ tags: tags.length ? tags : null, updatedAt: new Date() })
    .where(and(eq(trades.id, input.tradeId), eq(trades.userId, uid)));
  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const missing = tags.filter((t) => !prefs.tradeTagOptions.some((o) => o.toLowerCase() === t.toLowerCase()));
  if (missing.length) await setSetting(uid, "tradeTagOptions", [...prefs.tradeTagOptions, ...missing]);
  revalidatePath("/", "layout");
}

/** One tag on MANY trades at once: the checkboxes in the trades table +
 *  the bulk-tag bar below it. "add" appends the tag (a new name joins the
 *  vocabulary), "remove" strips it from the selected trades. */
export async function bulkTagTrades(fd: FormData) {
  const uid = await requireUserId();
  const ids = fd.getAll("t").map(String).filter(Boolean).slice(0, 300);
  const tag = str(fd, "tag").trim().slice(0, 60);
  const mode = str(fd, "mode") === "remove" ? "remove" : "add";
  if (!ids.length || !tag) return;
  const rows = await db.query.trades.findMany({
    where: (t, { and: and_, eq: eq_, inArray: in_ }) => and_(eq_(t.userId, uid), in_(t.id, ids)),
    columns: { id: true, tags: true },
  });
  for (const r of rows) {
    const cur = r.tags ?? [];
    let next: string[];
    if (mode === "add") {
      if (cur.some((x) => x.toLowerCase() === tag.toLowerCase())) continue;
      next = [...cur, tag].slice(0, 12);
    } else {
      next = cur.filter((x) => x.toLowerCase() !== tag.toLowerCase());
      if (next.length === cur.length) continue;
    }
    await db
      .update(trades)
      .set({ tags: next.length ? next : null, updatedAt: new Date() })
      .where(and(eq(trades.id, r.id), eq(trades.userId, uid)));
  }
  if (mode === "add") {
    const { getSettings } = await import("@/lib/settings");
    const prefs = await getSettings(uid);
    if (!prefs.tradeTagOptions.some((o) => o.toLowerCase() === tag.toLowerCase())) {
      await setSetting(uid, "tradeTagOptions", [...prefs.tradeTagOptions, tag]);
    }
  }
  revalidatePath("/", "layout");
}

/** Grade for ONE trade (execution quality) — ideas keep their own grade. */
export async function setTradeGrade(fd: FormData) {
  const uid = await requireUserId();
  const tradeId = str(fd, "tradeId");
  const grade = str(fd, "grade");
  const value = grade === "" ? null : (GRADES as readonly string[]).includes(grade) ? (grade as (typeof GRADES)[number]) : undefined;
  if (value === undefined) return;
  await db
    .update(trades)
    .set({ grade: value, updatedAt: new Date() })
    .where(and(eq(trades.id, tradeId), eq(trades.userId, uid)));
  revalidatePath("/", "layout");
}

// ---------- missed trades ----------

const MISSED_REASONS = ["RISK_LIMIT", "ALREADY_IN_TRADE", "ENOUGH_FOR_TODAY", "FEAR_AFTER_LOSS", "HESITATED", "MISSED_AWAY", "OTHER"] as const;

/** Log a setup from an idea that was NOT taken. Stop is entered as a SIZE per
 *  contract in the active unit and stored as a price off the planned entry. */
export async function createMissedTrade(fd: FormData) {
  const uid = await requireUserId();
  const ideaId = str(fd, "ideaId");
  const reason = str(fd, "reason");
  const plannedAt = str(fd, "plannedAt"); // datetime-local, Chart timezone
  const entry = Number(str(fd, "entryPrice"));
  const quantity = Math.round(Number(str(fd, "quantity")) || 1);
  const stopVal = Number(str(fd, "stopValue"));
  const stopUnit = str(fd, "stopUnit"); // usd | ticks | points
  const returnTo = str(fd, "returnTo") || `/ideas/${ideaId}/edit`;

  const idea = await db.query.ideas.findFirst({ where: (i, { and: and_, eq: eq_ }) => and_(eq_(i.id, ideaId), eq_(i.userId, uid)) });
  if (!idea) return;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(plannedAt) || !(entry > 0) || !(stopVal > 0) || !(quantity > 0)) return;
  if (!(MISSED_REASONS as readonly string[]).includes(reason)) return;

  const { missedTrades } = await import("@/db/schema");
  const prefs = await (await import("@/lib/settings")).getSettings(uid);
  const plannedTime = parseInTimeZone(plannedAt.replace("T", " ").slice(0, 16) + ":00", prefs.timezone);
  const inst = await db.query.instruments.findFirst({ where: (i, { eq: eq_ }) => eq_(i.symbol, idea.instrument) });
  const tickSize = inst ? Number(inst.tickSize) : 0.25;
  const tickValue = inst ? Number(inst.tickValue) : 5;
  const distancePoints =
    stopUnit === "ticks" ? stopVal * tickSize : stopUnit === "usd" ? (stopVal / tickValue) * tickSize : stopVal;
  const dir = idea.direction === "LONG" ? 1 : -1;
  const stopPrice = entry - dir * distancePoints;

  // Per-setup exit plan (optional): sizes come in the active unit, stored in ticks.
  const toTicksVal = (raw: string): number | null => {
    const v = Number(raw);
    if (!(v > 0)) return null;
    const pts = stopUnit === "ticks" ? v * tickSize : stopUnit === "usd" ? (v / tickValue) * tickSize : v;
    return Math.round(pts / tickSize);
  };
  const t1 = toTicksVal(str(fd, "t1"));
  const t2 = toTicksVal(str(fd, "t2"));
  const t3 = toTicksVal(str(fd, "t3"));
  const be = toTicksVal(str(fd, "be"));
  const qOf = (name: string) => Math.max(1, Math.round(Number(str(fd, name)) || 1));

  await db.insert(missedTrades).values({
    userId: uid,
    ideaId,
    instrument: idea.instrument,
    direction: idea.direction,
    quantity,
    plannedTime,
    plannedEntry: entry.toFixed(4),
    stopPrice: stopPrice.toFixed(4),
    reason: reason as (typeof MISSED_REASONS)[number],
    note: str(fd, "note") || null,
    t1Ticks: t1,
    t1Qty: t1 === null ? null : qOf("tq1"),
    t2Ticks: t2,
    t2Qty: t2 === null ? null : qOf("tq2"),
    t3Ticks: t3,
    t3Qty: t3 === null ? null : qOf("tq3"),
    beTicks: be,
  });
  revalidatePath("/", "layout");
  redirect(returnTo);
}

export async function deleteMissedTrade(fd: FormData) {
  const uid = await requireUserId();
  const { missedTrades } = await import("@/db/schema");
  await db.delete(missedTrades).where(and(eq(missedTrades.id, str(fd, "id")), eq(missedTrades.userId, uid)));
  revalidatePath("/", "layout");
  redirect(str(fd, "returnTo") || "/ideas");
}

/** Manual virtual result in ticks per contract — fallback when no bars exist. */
export async function setMissedManual(fd: FormData) {
  const uid = await requireUserId();
  const raw = str(fd, "manualTicks");
  const ticks = raw === "" ? null : Math.round(Number(raw));
  if (ticks !== null && Number.isNaN(ticks)) return;
  const { missedTrades } = await import("@/db/schema");
  await db
    .update(missedTrades)
    .set({ manualTicks: ticks, updatedAt: new Date() })
    .where(and(eq(missedTrades.id, str(fd, "id")), eq(missedTrades.userId, uid)));
  revalidatePath("/", "layout");
}

/** Edit a missed setup in place (same fields as the add form). */
export async function updateMissedTrade(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const reason = str(fd, "reason");
  const plannedAt = str(fd, "plannedAt");
  const entry = Number(str(fd, "entryPrice"));
  const quantity = Math.round(Number(str(fd, "quantity")) || 1);
  const stopVal = Number(str(fd, "stopValue"));
  const stopUnit = str(fd, "stopUnit");
  const returnTo = str(fd, "returnTo") || `/missed/${id}`;

  const { missedTrades } = await import("@/db/schema");
  const m = await db.query.missedTrades.findFirst({
    where: (x, { and: and_, eq: eq_ }) => and_(eq_(x.id, id), eq_(x.userId, uid)),
  });
  if (!m) return;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(plannedAt) || !(entry > 0) || !(stopVal > 0) || !(quantity > 0)) return;
  if (!(MISSED_REASONS as readonly string[]).includes(reason)) return;

  const prefs = await (await import("@/lib/settings")).getSettings(uid);
  const plannedTime = parseInTimeZone(plannedAt.replace("T", " ").slice(0, 16) + ":00", prefs.timezone);
  const inst = await db.query.instruments.findFirst({ where: (i, { eq: eq_ }) => eq_(i.symbol, m.instrument) });
  const tickSize = inst ? Number(inst.tickSize) : 0.25;
  const tickValue = inst ? Number(inst.tickValue) : 5;
  const toPts = (v: number) => (stopUnit === "ticks" ? v * tickSize : stopUnit === "usd" ? (v / tickValue) * tickSize : v);
  const dir = m.direction === "LONG" ? 1 : -1;
  const stopPrice = entry - dir * toPts(stopVal);
  const toTicksVal = (raw: string): number | null => {
    const v = Number(raw);
    return v > 0 ? Math.round(toPts(v) / tickSize) : null;
  };
  const t1 = toTicksVal(str(fd, "t1"));
  const t2 = toTicksVal(str(fd, "t2"));
  const t3 = toTicksVal(str(fd, "t3"));
  const be = toTicksVal(str(fd, "be"));
  const qOf = (name: string) => Math.max(1, Math.round(Number(str(fd, name)) || 1));

  await db
    .update(missedTrades)
    .set({
      quantity,
      plannedTime,
      plannedEntry: entry.toFixed(4),
      stopPrice: stopPrice.toFixed(4),
      reason: reason as (typeof MISSED_REASONS)[number],
      note: str(fd, "note") || null,
      t1Ticks: t1,
      t1Qty: t1 === null ? null : qOf("tq1"),
      t2Ticks: t2,
      t2Qty: t2 === null ? null : qOf("tq2"),
      t3Ticks: t3,
      t3Qty: t3 === null ? null : qOf("tq3"),
      beTicks: be,
      updatedAt: new Date(),
    })
    .where(and(eq(missedTrades.id, id), eq(missedTrades.userId, uid)));
  revalidatePath("/", "layout");
  redirect(returnTo);
}

/** Autosave for the rich missed-setup write-up (same editor as trades). */
export async function saveMissedJournal(id: string, content: unknown) {
  const uid = await requireUserId();
  if (content && typeof content === "object") content = pruneEmptyImages(content as TipTapNode);
  await snapshotJournal(uid, "missed", id, await journalContentOf(uid, "missed", id));
  const { missedTrades } = await import("@/db/schema");
  await db
    .update(missedTrades)
    .set({ journal: content, updatedAt: new Date() })
    .where(and(eq(missedTrades.id, id), eq(missedTrades.userId, uid)));
  revalidatePath(`/missed/${id}`);
}

/** Move a missed setup to another idea (Idea card on the setup page). */
export async function setMissedIdea(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const ideaId = str(fd, "ideaId");
  if (!ideaId) return; // a missed setup always belongs to an idea
  const idea = await db.query.ideas.findFirst({ where: (i, { and: and_, eq: eq_ }) => and_(eq_(i.id, ideaId), eq_(i.userId, uid)) });
  if (!idea) return;
  const { missedTrades } = await import("@/db/schema");
  await db
    .update(missedTrades)
    .set({ ideaId, instrument: idea.instrument, direction: idea.direction, updatedAt: new Date() })
    .where(and(eq(missedTrades.id, id), eq(missedTrades.userId, uid)));
  revalidatePath("/", "layout");
}

// ---------- day frame (bias + playbook scenarios + rules of the day) ----------

/** Autosave for the day-frame panel above the daily plan editor. New scenario
 *  names are merged into the user's playbook vocabulary. */
export async function saveDayFrame(input: {
  date: string;
  bias: string | null;
  scenarios: string[]; // ORDERED — first = most probable
  locations?: string[];
  psychState?: string | null;
  psychNote?: string;
  rules: string;
}) {
  const uid = await requireUserId();
  const { date, rules } = input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const bias = input.bias && ["LONG", "SHORT", "NEUTRAL"].includes(input.bias) ? input.bias : null;
  const clean = (xs: string[] | undefined, cap: number) =>
    [...new Set((xs ?? []).map((s) => String(s).trim()).filter(Boolean))].slice(0, cap);
  const scenarios = clean(input.scenarios, 20);
  const locations = clean(input.locations, 20);
  const psychState = (input.psychState ?? "").trim().slice(0, 60) || null;
  const psychNote = (input.psychNote ?? "").trim().slice(0, 300) || null;

  const { dayFrames } = await import("@/db/schema");
  const set = { bias, scenarios, locations, psychState, psychNote, rules: rules.trim() || null };
  await db
    .insert(dayFrames)
    .values({ userId: uid, date, ...set })
    .onConflictDoUpdate({
      target: [dayFrames.userId, dayFrames.date],
      set: { ...set, updatedAt: new Date() },
    });

  // Grow the vocabularies with anything new.
  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const missScen = scenarios.filter((s) => !prefs.playbookOptions.some((o) => o.toLowerCase() === s.toLowerCase()));
  if (missScen.length) await setSetting(uid, "playbookOptions", [...prefs.playbookOptions, ...missScen]);
  const missLoc = locations.filter((s) => !prefs.keyLevelOptions.some((o) => o.toLowerCase() === s.toLowerCase()));
  if (missLoc.length) await setSetting(uid, "keyLevelOptions", [...prefs.keyLevelOptions, ...missLoc]);
  if (psychState && !prefs.psychStateOptions.some((o) => o.toLowerCase() === psychState.toLowerCase())) {
    await setSetting(uid, "psychStateOptions", [...prefs.psychStateOptions, psychState]);
  }

  revalidatePath("/", "layout");
}

/** Remove a scenario from the playbook vocabulary (does not touch saved frames). */
export async function removePlaybookOption(fd: FormData) {
  const uid = await requireUserId();
  const name = str(fd, "name");
  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  await setSetting(uid, "playbookOptions", prefs.playbookOptions.filter((o) => o !== name));
  revalidatePath("/", "layout");
}

// ---------- trading rules (per-instrument templates + idea limits) ----------

/** Save one instrument's trading rule row from Settings. */
export async function saveTradingRule(fd: FormData) {
  const uid = await requireUserId();
  const symbol = str(fd, "symbol");
  if (!symbol) return;
  const posNum = (k: string): number | null => {
    const v = Number(str(fd, k));
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  const winNum = (k: string, dflt: number): number => {
    const raw = str(fd, k);
    if (raw === "") return dflt;
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 ? Math.abs(v) : dflt;
  };
  const { getSettings } = await import("@/lib/settings");
  const { DEFAULT_BE_WIN } = await import("@/lib/rules");
  const prefs = await getSettings(uid);
  const limNum = (k: string): number | null => {
    const raw = str(fd, k);
    if (raw === "") return null; // empty = no limit
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  };
  const next = {
    ...prefs.tradingRules,
    [symbol]: {
      maxContracts: posNum("maxContracts"),
      stopTicks: posNum("stopTicks"),
      t1Ticks: posNum("t1Ticks"),
      t1Qty: posNum("t1Qty"),
      t2Ticks: posNum("t2Ticks"),
      t2Qty: posNum("t2Qty"),
      beTriggerTicks: posNum("beTriggerTicks"),
      beWinMinus: winNum("beWinMinus", DEFAULT_BE_WIN.minus),
      beWinPlus: winNum("beWinPlus", DEFAULT_BE_WIN.plus),
      maxEntries: limNum("maxEntries"),
      maxStops: limNum("maxStops"),
      maxBe: limNum("maxBe"),
    },
  };
  await setSetting(uid, "tradingRules", next);
  revalidatePath("/", "layout");
  redirect(`/rules?symbol=${encodeURIComponent(symbol)}&saved=1`);
}

// ---------- idea CLCE self-check ----------

/** Autosave for the idea checklist: setup + honesty ticks. New setup names
 *  grow the playbook vocabulary; new confirmation types grow the OF one. */
export async function saveIdeaChecklist(input: {
  ideaId: string;
  setups: string[];
  rulesFollowed: boolean | null;
  confirmBefore: boolean | null;
  confirmTypes: string[];
  entryKind: string | null; // NORMAL | EARLY | CHASING
  locations: string[];
  redFlags: string[];
}) {
  const uid = await requireUserId();
  const idea = await db.query.ideas.findFirst({
    where: (i, { and: and_, eq: eq_ }) => and_(eq_(i.id, input.ideaId), eq_(i.userId, uid)),
  });
  if (!idea) return;
  const clean = (xs: string[]) => [...new Set((xs ?? []).map((s) => String(s).trim()).filter(Boolean))].slice(0, 8);
  const setups = clean(input.setups);
  const confirmTypes = clean(input.confirmTypes);
  const redFlags = clean(input.redFlags);
  const locations = clean(input.locations);
  const b = (v: boolean | null) => (typeof v === "boolean" ? v : null);
  const entryKind = input.entryKind && ["NORMAL", "EARLY", "CHASING"].includes(input.entryKind) ? input.entryKind : null;
  await db
    .update(ideas)
    .set({
      setups,
      setup: setups[0] ?? null, // legacy single-value mirror
      rulesFollowed: b(input.rulesFollowed),
      confirmBefore: b(input.confirmBefore),
      confirmTypes,
      confirmType: confirmTypes[0] ?? null,
      redFlags,
      locations,
      entryKind,
      // legacy mirrors so old views keep working
      entryPlanned: entryKind === null ? null : entryKind === "NORMAL",
      earlyEntry: entryKind === null ? null : entryKind === "EARLY",
      updatedAt: new Date(),
    })
    .where(and(eq(ideas.id, idea.id), eq(ideas.userId, uid)));

  // Grow the shared vocabularies.
  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const newSetups = setups.filter((s) => !prefs.playbookOptions.some((o) => o.toLowerCase() === s.toLowerCase()));
  if (newSetups.length) await setSetting(uid, "playbookOptions", [...prefs.playbookOptions, ...newSetups]);
  const newConf = confirmTypes.filter((s) => !prefs.ofConfOptions.some((o) => o.toLowerCase() === s.toLowerCase()));
  if (newConf.length) await setSetting(uid, "ofConfOptions", [...prefs.ofConfOptions, ...newConf]);
  const newFlags = redFlags.filter((s) => !prefs.redFlagOptions.some((o) => o.toLowerCase() === s.toLowerCase()));
  if (newFlags.length) await setSetting(uid, "redFlagOptions", [...prefs.redFlagOptions, ...newFlags]);
  const newLocs = locations.filter((s) => !prefs.keyLevelOptions.some((o) => o.toLowerCase() === s.toLowerCase()));
  if (newLocs.length) await setSetting(uid, "keyLevelOptions", [...prefs.keyLevelOptions, ...newLocs]);
  revalidatePath("/", "layout");
}

// ---------- Lab: saved exit scenarios ----------

/** Create a saved exit scenario (ticks + contracts, like the simulator row). */
export async function saveSimScenario(fd: FormData) {
  const uid = await requireUserId();
  const name = str(fd, "name").trim();
  const symbol = str(fd, "symbol").trim();
  if (!name || !symbol) return;
  const posNum = (k: string): number | null => {
    const v = Number(str(fd, k));
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  const targets: { ticks: number; qty: number }[] = [];
  for (const i of [1, 2, 3]) {
    const ticks = posNum(`t${i}`);
    const qty = posNum(`q${i}`);
    if (ticks) targets.push({ ticks, qty: Math.max(1, Math.round(qty ?? 1)) });
  }
  const stopTicks = posNum("stop");
  const beTicks = posNum("be");
  if (!stopTicks && targets.length === 0 && !beTicks) return; // an empty scenario checks nothing
  const slipRaw = Number(str(fd, "slip"));
  const slippageTicks = Number.isFinite(slipRaw) && slipRaw >= 0 ? slipRaw : 1;

  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const { createId } = await import("@paralleldrive/cuid2");
  const next = [
    ...prefs.simScenarios,
    { id: createId(), name, symbol, stopTicks, targets, beTicks, slippageTicks },
  ];
  await setSetting(uid, "simScenarios", next);
  revalidatePath("/lab");
  const back = str(fd, "returnTo");
  redirect(back.startsWith("/lab") ? back : "/lab");
}

/** Delete a saved exit scenario. */
export async function deleteSimScenario(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  await setSetting(uid, "simScenarios", prefs.simScenarios.filter((s) => s.id !== id));
  revalidatePath("/lab");
  const back = str(fd, "returnTo");
  redirect(back.startsWith("/lab") ? back : "/lab");
}

/** Trader's assertion for one trade: the entry-candle dip happened BEFORE the
 *  entry, so replays must not count a stop on that candle (later bars still do). */
export async function setTradeEntryDip(fd: FormData) {
  const uid = await requireUserId();
  const tradeId = str(fd, "tradeId");
  const flag = str(fd, "dip") === "1";
  await db
    .update(trades)
    .set({ entryDipBefore: flag ? true : null })
    .where(and(eq(trades.id, tradeId), eq(trades.userId, uid)));
  revalidatePath("/", "layout");
}

/** One-click fix for a date mismatch: set the idea's trading day. */
export async function setIdeaDate(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "ideaId");
  const date = str(fd, "date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  await db
    .update(ideas)
    .set({ date, updatedAt: new Date() })
    .where(and(eq(ideas.id, id), eq(ideas.userId, uid)));
  revalidatePath("/", "layout");
}

// ---------- journal version history ----------

/** Store the journal state BEFORE an overwrite. Throttled: during one editing
 *  burst (saves closer than 2 minutes apart) only the pre-burst state is kept.
 *  The last 30 versions per document survive. */
async function snapshotJournal(uid: string, kind: string, refId: string, prev: unknown, force = false) {
  if (!prev || typeof prev !== "object") return;
  const { journalVersions } = await import("@/db/schema");
  if (!force) {
    const last = await db.query.journalVersions.findFirst({
      where: (v, { and: and_, eq: eq_ }) => and_(eq_(v.userId, uid), eq_(v.kind, kind), eq_(v.refId, refId)),
      orderBy: (v, { desc: desc_ }) => [desc_(v.createdAt)],
    });
    if (last && Date.now() - last.createdAt.getTime() < 2 * 60_000) return;
  }
  await db.insert(journalVersions).values({ userId: uid, kind, refId, content: prev });
  await db.execute(sql`
    DELETE FROM journal_versions WHERE id IN (
      SELECT id FROM journal_versions
      WHERE user_id = ${uid} AND kind = ${kind} AND ref_id = ${refId}
      ORDER BY created_at DESC OFFSET 30
    )`);
}

/** Current journal content of a target document (ownership enforced). */
async function journalContentOf(uid: string, kind: string, refId: string): Promise<unknown> {
  if (kind === "doc") {
    const r = await db.query.docs.findFirst({ where: (d, { and: and_, eq: eq_ }) => and_(eq_(d.id, refId), eq_(d.userId, uid)) });
    return r?.content ?? null;
  }
  if (kind === "trade") {
    const r = await db.query.trades.findFirst({ where: (t, { and: and_, eq: eq_ }) => and_(eq_(t.id, refId), eq_(t.userId, uid)) });
    return r?.journal ?? null;
  }
  if (kind === "idea") {
    const r = await db.query.ideas.findFirst({ where: (i, { and: and_, eq: eq_ }) => and_(eq_(i.id, refId), eq_(i.userId, uid)) });
    return r?.journal ?? null;
  }
  if (kind === "missed") {
    const { missedTrades } = await import("@/db/schema");
    const r = await db.query.missedTrades.findFirst({ where: (m, { and: and_, eq: eq_ }) => and_(eq_(m.id, refId), eq_(m.userId, uid)) });
    return r?.journal ?? null;
  }
  if (kind === "recap") {
    const { dayRecaps } = await import("@/db/schema");
    const r = await db.query.dayRecaps.findFirst({ where: (x, { and: and_, eq: eq_ }) => and_(eq_(x.id, refId), eq_(x.userId, uid)) });
    return r?.journal ?? null;
  }
  return null;
}

async function writeJournalContent(uid: string, kind: string, refId: string, content: unknown) {
  if (kind === "doc") {
    await db.update(docs).set({ content, updatedAt: new Date() }).where(and(eq(docs.id, refId), eq(docs.userId, uid)));
  } else if (kind === "trade") {
    await db.update(trades).set({ journal: content, updatedAt: new Date() }).where(and(eq(trades.id, refId), eq(trades.userId, uid)));
  } else if (kind === "idea") {
    await db.update(ideas).set({ journal: content, updatedAt: new Date() }).where(and(eq(ideas.id, refId), eq(ideas.userId, uid)));
  } else if (kind === "missed") {
    const { missedTrades } = await import("@/db/schema");
    await db.update(missedTrades).set({ journal: content, updatedAt: new Date() }).where(and(eq(missedTrades.id, refId), eq(missedTrades.userId, uid)));
  } else if (kind === "recap") {
    const { dayRecaps } = await import("@/db/schema");
    await db.update(dayRecaps).set({ journal: content, updatedAt: new Date() }).where(and(eq(dayRecaps.id, refId), eq(dayRecaps.userId, uid)));
  }
}

/** Version list for the History panel (newest first). */
export async function listJournalVersions(kind: string, refId: string): Promise<{ id: string; createdAt: string }[]> {
  const uid = await requireUserId();
  const { journalVersions } = await import("@/db/schema");
  const rows = await db.query.journalVersions.findMany({
    where: (v, { and: and_, eq: eq_ }) => and_(eq_(v.userId, uid), eq_(v.kind, kind), eq_(v.refId, refId)),
    orderBy: (v, { desc: desc_ }) => [desc_(v.createdAt)],
    limit: 30,
  });
  return rows.map((r) => ({ id: r.id, createdAt: r.createdAt.toISOString() }));
}

/** One version's content, for previewing in the editor. */
export async function getJournalVersion(id: string): Promise<unknown | null> {
  const uid = await requireUserId();
  const { journalVersions } = await import("@/db/schema");
  const r = await db.query.journalVersions.findFirst({
    where: (v, { and: and_, eq: eq_ }) => and_(eq_(v.id, id), eq_(v.userId, uid)),
  });
  return r ? JSON.parse(JSON.stringify(r.content)) : null;
}

/** Roll the journal back to a version. The pre-restore state is itself saved
 *  as a version first, so a restore can always be undone. */
export async function restoreJournalVersion(id: string): Promise<unknown | null> {
  const uid = await requireUserId();
  const { journalVersions } = await import("@/db/schema");
  const v = await db.query.journalVersions.findFirst({
    where: (vv, { and: and_, eq: eq_ }) => and_(eq_(vv.id, id), eq_(vv.userId, uid)),
  });
  if (!v) return null;
  const current = await journalContentOf(uid, v.kind, v.refId);
  await snapshotJournal(uid, v.kind, v.refId, current, true);
  await writeJournalContent(uid, v.kind, v.refId, v.content);
  revalidatePath("/", "layout");
  return JSON.parse(JSON.stringify(v.content));
}

// ---------- market notes (hypotheses with an evidence trail) ----------

/** Create a note: short text + categories (checkboxes + optional new one). */
export async function createNote(fd: FormData) {
  const uid = await requireUserId();
  const text = str(fd, "text").trim();
  if (!text) return;
  const cats = [...new Set(fd.getAll("cat").map(String).map((s) => s.trim()).filter(Boolean))];
  const newCat = str(fd, "newcat").trim();
  if (newCat && !cats.some((c) => c.toLowerCase() === newCat.toLowerCase())) cats.push(newCat);
  const imageUrls = cleanImageUrls(fd.getAll("img").map(String));
  const { notes } = await import("@/db/schema");
  await db.insert(notes).values({ userId: uid, text, categories: cats, imageUrls: imageUrls.length ? imageUrls : null });

  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const missing = cats.filter((c) => !prefs.noteCategoryOptions.some((o) => o.toLowerCase() === c.toLowerCase()));
  if (missing.length) await setSetting(uid, "noteCategoryOptions", [...prefs.noteCategoryOptions, ...missing]);
  revalidatePath("/notes");
}

/** Edit a note's text and categories (the evidence trail stays untouched).
 *  updatedAt is NOT bumped — editing the wording shouldn't change the note's
 *  position in weight-sorted lists the way fresh evidence does. */
export async function updateNote(input: { id: string; text: string; categories: string[]; newCat?: string; imageUrls?: string[] }) {
  const uid = await requireUserId();
  const text = (input.text ?? "").trim();
  if (!text) return;
  const cats = [...new Set((input.categories ?? []).map(String).map((s) => s.trim()).filter(Boolean))].slice(0, 12);
  const newCat = (input.newCat ?? "").trim();
  if (newCat && !cats.some((c) => c.toLowerCase() === newCat.toLowerCase())) cats.push(newCat);
  const { notes } = await import("@/db/schema");
  const set: Record<string, unknown> = { text, categories: cats };
  if (input.imageUrls !== undefined) {
    const imgs = cleanImageUrls(input.imageUrls);
    set.imageUrls = imgs.length ? imgs : null;
  }
  await db.update(notes).set(set).where(and(eq(notes.id, input.id), eq(notes.userId, uid)));

  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const missing = cats.filter((c) => !prefs.noteCategoryOptions.some((o) => o.toLowerCase() === c.toLowerCase()));
  if (missing.length) await setSetting(uid, "noteCategoryOptions", [...prefs.noteCategoryOptions, ...missing]);
  revalidatePath("/", "layout");
}

/** Attach a market note (lesson) to an idea — "respect this one here". */
export async function attachNoteToIdea(fd: FormData) {
  const uid = await requireUserId();
  const ideaId = str(fd, "ideaId");
  const noteId = str(fd, "noteId");
  if (!ideaId || !noteId) return;
  const [idea, note] = await Promise.all([
    db.query.ideas.findFirst({ where: (i, { and: and_, eq: eq_ }) => and_(eq_(i.id, ideaId), eq_(i.userId, uid)) }),
    db.query.notes.findFirst({ where: (n, { and: and_, eq: eq_ }) => and_(eq_(n.id, noteId), eq_(n.userId, uid)) }),
  ]);
  if (!idea || !note) return;
  const ids = [...new Set([...(idea.noteIds ?? []), noteId])];
  await db.update(ideas).set({ noteIds: ids, updatedAt: new Date() }).where(eq(ideas.id, ideaId));
  revalidatePath("/", "layout");
}

export async function detachNoteFromIdea(fd: FormData) {
  const uid = await requireUserId();
  const ideaId = str(fd, "ideaId");
  const noteId = str(fd, "noteId");
  const idea = await db.query.ideas.findFirst({ where: (i, { and: and_, eq: eq_ }) => and_(eq_(i.id, ideaId), eq_(i.userId, uid)) });
  if (!idea) return;
  const ids = (idea.noteIds ?? []).filter((x) => x !== noteId);
  await db.update(ideas).set({ noteIds: ids.length ? ids : null, updatedAt: new Date() }).where(eq(ideas.id, ideaId));
  revalidatePath("/", "layout");
}

/** Pin a market note (lesson) to a day's recap — same idea as pinning to an idea. */
export async function attachNoteToRecap(fd: FormData) {
  const uid = await requireUserId();
  const recapId = str(fd, "recapId");
  const noteId = str(fd, "noteId");
  if (!recapId || !noteId) return;
  const { dayRecaps } = await import("@/db/schema");
  const [recap, note] = await Promise.all([
    db.query.dayRecaps.findFirst({ where: (r, { and: and_, eq: eq_ }) => and_(eq_(r.id, recapId), eq_(r.userId, uid)) }),
    db.query.notes.findFirst({ where: (n, { and: and_, eq: eq_ }) => and_(eq_(n.id, noteId), eq_(n.userId, uid)) }),
  ]);
  if (!recap || !note) return;
  const ids = [...new Set([...(recap.noteIds ?? []), noteId])];
  await db.update(dayRecaps).set({ noteIds: ids, updatedAt: new Date() }).where(eq(dayRecaps.id, recapId));
  revalidatePath("/", "layout");
}

export async function detachNoteFromRecap(fd: FormData) {
  const uid = await requireUserId();
  const recapId = str(fd, "recapId");
  const noteId = str(fd, "noteId");
  const { dayRecaps } = await import("@/db/schema");
  const recap = await db.query.dayRecaps.findFirst({ where: (r, { and: and_, eq: eq_ }) => and_(eq_(r.id, recapId), eq_(r.userId, uid)) });
  if (!recap) return;
  const ids = (recap.noteIds ?? []).filter((x) => x !== noteId);
  await db.update(dayRecaps).set({ noteIds: ids.length ? ids : null, updatedAt: new Date() }).where(eq(dayRecaps.id, recapId));
  revalidatePath("/", "layout");
}

/** Confirm or refute a note on a given day — the evidence trail. */
export async function addNoteEvidence(fd: FormData) {
  const uid = await requireUserId();
  const noteId = str(fd, "noteId");
  const verdict = str(fd, "verdict") === "REFUTED" ? "REFUTED" : "CONFIRMED";
  const date = str(fd, "date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const comment = str(fd, "comment").trim() || null;
  const { notes, noteEvidence } = await import("@/db/schema");
  const note = await db.query.notes.findFirst({
    where: (n, { and: and_, eq: eq_ }) => and_(eq_(n.id, noteId), eq_(n.userId, uid)),
  });
  if (!note) return;
  await db.insert(noteEvidence).values({ userId: uid, noteId, verdict, date, comment });
  await db.update(notes).set({ updatedAt: new Date() }).where(eq(notes.id, noteId));
  revalidatePath("/notes");
}

export async function deleteNoteEvidence(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const { noteEvidence } = await import("@/db/schema");
  await db.delete(noteEvidence).where(and(eq(noteEvidence.id, id), eq(noteEvidence.userId, uid)));
  revalidatePath("/notes");
}

export async function toggleNoteArchived(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const { notes } = await import("@/db/schema");
  const n = await db.query.notes.findFirst({ where: (nn, { and: and_, eq: eq_ }) => and_(eq_(nn.id, id), eq_(nn.userId, uid)) });
  if (!n) return;
  await db.update(notes).set({ archived: !n.archived, updatedAt: new Date() }).where(eq(notes.id, id));
  revalidatePath("/notes");
}

export async function deleteNote(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const { notes } = await import("@/db/schema");
  await db.delete(notes).where(and(eq(notes.id, id), eq(notes.userId, uid)));
  revalidatePath("/notes");
}

/** Group the ticked trades under ONE explanatory idea ("revenge, tried to
 *  catch the bottom"): creates the idea and attaches the selection to it. */
export async function groupTradesIntoIdea(fd: FormData) {
  const uid = await requireUserId();
  const ids = [...new Set(fd.getAll("t").map(String).filter(Boolean))];
  const title = str(fd, "gtitle").trim();
  const trigger = str(fd, "gtrigger");
  if (!ids.length || !title) return;
  const allowed = ["PLAN", "LEVEL", "NEWS", "FOMO", "TILT", "REVENGE"];
  const trig = allowed.includes(trigger) ? trigger : "TILT";

  const rows = await db.query.trades.findMany({
    where: (t, { and: and_, eq: eq_, inArray: in_ }) => and_(eq_(t.userId, uid), in_(t.id, ids)),
  });
  if (!rows.length) return;
  const sorted = [...rows].sort((a, b) => a.entryTime.getTime() - b.entryTime.getTime());
  const first = sorted[0];
  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const { kyivDateOf } = await import("@/lib/format");
  const date = kyivDateOf(first.entryTime, prefs.timezone);

  const [idea] = await db
    .insert(ideas)
    .values({
      userId: uid,
      date,
      instrument: first.instrument,
      direction: first.direction,
      title,
      thesis: title,
      invalidation: "—",
      trigger: trig as "PLAN" | "LEVEL" | "NEWS" | "FOMO" | "TILT" | "REVENGE",
    })
    .returning();
  await db
    .update(trades)
    .set({ ideaId: idea.id })
    .where(and(eq(trades.userId, uid), inArray(trades.id, ids)));
  revalidatePath("/", "layout");
  redirect(`/ideas/${idea.id}/edit`);
}

// ---------- live session journal ----------

/** Add a live-journal entry. ts is an ISO string (defaults to now server-side). */
const cleanImageUrls = (urls: unknown): string[] =>
  (Array.isArray(urls) ? urls : []).map(String).filter((u) => u.startsWith("/api/images/")).slice(0, 20);

export async function addLogEntry(input: { text: string; emotion: string | null; ts: string | null; imageUrls?: string[] }) {
  const uid = await requireUserId();
  const text = (input.text ?? "").trim();
  const imageUrls = cleanImageUrls(input.imageUrls);
  if (!text && imageUrls.length === 0) return;
  const emotions = ["CALM", "TENSE", "TILT", "REVENGE"];
  const emotion = input.emotion && emotions.includes(input.emotion) ? input.emotion : null;
  const ts = input.ts ? new Date(input.ts) : new Date();
  if (Number.isNaN(ts.getTime())) return;
  const { sessionLog } = await import("@/db/schema");
  await db.insert(sessionLog).values({
    userId: uid,
    ts,
    text: text || "(screenshot)",
    emotion,
    imageUrls: imageUrls.length ? imageUrls : null,
  });
  revalidatePath("/live");
}

export async function updateLogEntry(input: { id: string; text: string; emotion: string | null; ts: string | null; imageUrls?: string[] }) {
  const uid = await requireUserId();
  const text = (input.text ?? "").trim();
  const imageUrls = cleanImageUrls(input.imageUrls);
  if (!text && imageUrls.length === 0) return;
  const emotions = ["CALM", "TENSE", "TILT", "REVENGE"];
  const emotion = input.emotion && emotions.includes(input.emotion) ? input.emotion : null;
  const { sessionLog } = await import("@/db/schema");
  const set: Record<string, unknown> = { text: text || "(screenshot)", emotion };
  if (input.imageUrls !== undefined) {
    // The editor sends the full list, so this both adds and removes; the
    // legacy single-image column is superseded once the entry is edited.
    set.imageUrls = imageUrls.length ? imageUrls : null;
    set.imageUrl = null;
  }
  if (input.ts) {
    const ts = new Date(input.ts);
    if (!Number.isNaN(ts.getTime())) set.ts = ts;
  }
  await db.update(sessionLog).set(set).where(and(eq(sessionLog.id, input.id), eq(sessionLog.userId, uid)));
  revalidatePath("/live");
}

export async function deleteLogEntry(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const { sessionLog } = await import("@/db/schema");
  await db.delete(sessionLog).where(and(eq(sessionLog.id, id), eq(sessionLog.userId, uid)));
  revalidatePath("/", "layout");
}

/** Turn a journal entry into an idea: the entry's text becomes the thesis,
 *  the entry remembers the idea (the chain "felt -> decided -> happened"). */
export async function ideaFromLogEntry(fd: FormData) {
  const uid = await requireUserId();
  const id = str(fd, "id");
  const instrument = str(fd, "instrument") || "MES";
  const direction = str(fd, "direction") === "SHORT" ? "SHORT" : "LONG";
  const { sessionLog } = await import("@/db/schema");
  const entry = await db.query.sessionLog.findFirst({
    where: (l, { and: and_, eq: eq_ }) => and_(eq_(l.id, id), eq_(l.userId, uid)),
  });
  if (!entry) return;
  const { getSettings } = await import("@/lib/settings");
  const prefs = await getSettings(uid);
  const { kyivDateOf } = await import("@/lib/format");
  const date = kyivDateOf(entry.ts, prefs.timezone);
  const trigByEmotion: Record<string, string> = { TILT: "TILT", REVENGE: "REVENGE" };
  const trig = (trigByEmotion[entry.emotion ?? ""] ?? "PLAN") as "PLAN" | "TILT" | "REVENGE";
  const title = entry.text.length > 70 ? entry.text.slice(0, 67) + "…" : entry.text;
  const [idea] = await db
    .insert(ideas)
    .values({ userId: uid, date, instrument, direction, title, thesis: entry.text, invalidation: "—", trigger: trig })
    .returning();
  await db.update(sessionLog).set({ ideaId: idea.id }).where(eq(sessionLog.id, id));
  revalidatePath("/live");
  redirect(`/ideas/${idea.id}/edit`);
}
