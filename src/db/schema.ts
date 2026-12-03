// Trade Journal — database schema (Drizzle ORM, PostgreSQL)
//
// Data model: Plan (day) -> Idea (group of trades) -> Trade (round-trip) -> Execution (raw fill)
// Bars are raw 5-sec price data used to compute MAE/MFE and run what-if simulations.

import {
  pgTable,
  pgEnum,
  text,
  integer,
  bigserial,
  numeric,
  timestamp,
  date,
  jsonb,
  boolean,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { createId } from "@paralleldrive/cuid2";

// ---------- enums ----------

export const directionEnum = pgEnum("direction", ["LONG", "SHORT"]);

export const ideaStatusEnum = pgEnum("idea_status", [
  "ACTIVE", // idea is still valid, may add entries
  "PLAYED_OUT", // idea worked
  "PARTIAL", // worked partially (e.g. first target only, then faded)
  "STOPPED_THEN_TARGET", // the stop took you out, then price went to the target — idea right, exit shaken out
  "BE_THEN_TARGET", // break-even took you out, then price went to the target
  "INVALIDATED", // invalidation condition hit — idea is dead
]);

export const ideaTriggerEnum = pgEnum("idea_trigger", [
  "PLAN", // entry came from the written day plan
  "LEVEL", // reaction to a level, not pre-planned
  "NEWS", // news-driven
  "FOMO", // chased a move
  "TILT", // emotional entry after losses
  "REVENGE", // direct revenge trade after a stop
]);

export const gradeEnum = pgEnum("grade", [
  "A_PLUS", "A", "A_MINUS",
  "B_PLUS", "B", "B_MINUS",
  "C_PLUS", "C", "C_MINUS",
  "D", "F",
]);

export const scenarioOutcomeEnum = pgEnum("scenario_outcome", [
  "PENDING", // not evaluated yet (during the day)
  "PLAYED_OUT", // scenario worked
  "FAILED", // scenario triggered but did not work
  "NOT_TRIGGERED", // conditions never appeared
]);

export const execActionEnum = pgEnum("exec_action", [
  "OPEN", "ADD", "REDUCE", "CLOSE", "REVERSE",
]);

export const barTimeframeEnum = pgEnum("bar_timeframe", [
  "S30", // 30-second (TradingView seconds exports)
  "S5", // 5-second bars (default from NinjaTrader exporter)
  "M1", // 1-minute
  "T1", // 1-tick (raw ticks; heavy — not exported by default)
  "T100", // 100-tick bars (exporter unit for building 1000/2000/5000-tick charts)
]);

export const importKindEnum = pgEnum("import_kind", ["EXECUTIONS", "BARS", "TRADES"]);

// ---------- users ----------

/** Registered user. Rows imported before multi-user existed belong to the
 *  placeholder user "legacy", adopted by the first account that registers. */
export const users = pgTable("users", {
  id: text("id").primaryKey().$defaultFn(createId),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Per-user commission override: USD per contract per round trip. */
export const userCommissions = pgTable(
  "user_commissions",
  {
    userId: text("user_id").notNull(),
    symbol: text("symbol").notNull(),
    commission: numeric("commission", { precision: 10, scale: 4 }).notNull().default("0"),
  },
  (t) => [uniqueIndex("user_commissions_uq").on(t.userId, t.symbol)],
);

/** Sample export files uploaded by users whose platform isn't supported yet. */
export const platformSamples = pgTable("platform_samples", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id"),
  platform: text("platform").notNull(),
  filename: text("filename").notNull(),
  content: text("content").notNull(), // first ~200KB of the file, enough to build a parser
  note: text("note"),
  /** How to reach the sender (public submissions from /platforms). */
  contact: text("contact"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------- reference data ----------

/** Contract specs needed to convert ticks <-> dollars (MAE/MFE, what-if). */
export const instruments = pgTable("instruments", {
  symbol: text("symbol").primaryKey(), // "NQ", "ES", "MNQ", ...
  name: text("name").notNull(),
  tickSize: numeric("tick_size", { precision: 10, scale: 6 }).notNull(), // 0.25 for ES/NQ
  tickValue: numeric("tick_value", { precision: 10, scale: 2 }).notNull(), // $ per tick: NQ 5.00, ES 12.50
  currency: text("currency").notNull().default("USD"),
  /** Commission per contract per side, USD. Applied when the exporter CSV has
   *  Commission=0 (sim/eval accounts don't report it). */
  commission: numeric("commission", { precision: 10, scale: 4 }).notNull().default("0"),
});

/** Per-user app settings: (user, key) -> arbitrary JSON value. */
export const settings = pgTable(
  "settings",
  {
    userId: text("user_id").notNull().default("legacy"),
    key: text("key").notNull(), // "timezone", "theme"
    value: jsonb("value").notNull(),
  },
  (t) => [uniqueIndex("settings_user_key_uq").on(t.userId, t.key)],
);

// ---------- free-form documents (the "Plans" section) ----------

/** Notion-like document: rich text (TipTap JSON) with embedded image refs.
 *  date != null -> the daily plan note shown on the Plans calendar. */
export const docs = pgTable(
  "docs",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull().default("legacy"),
    title: text("title").notNull().default("Untitled"),
    date: date("date", { mode: "string" }), // daily note binding (one per day)
    content: jsonb("content"), // TipTap document JSON
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("docs_user_date_uq").on(t.userId, t.date)],
);

/** Pasted screenshots, stored inline (base64) and served via /api/images/[id]. */
export const docImages = pgTable("doc_images", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull().default("legacy"),
  docId: text("doc_id").references(() => docs.id, { onDelete: "set null" }),
  mimeType: text("mime_type").notNull(),
  data: text("data").notNull(), // base64
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------- level 1: Plan (the day) ----------

/**
 * Written BEFORE the session, free text. The only thing the trader keeps
 * in front of them while trading live.
 */
export const plans = pgTable(
  "plans",
  {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull().default("legacy"),
  date: date("date", { mode: "string" }).notNull(), // one plan per trading day per user
  analysis: text("analysis").notNull(), // D1 -> tick analysis, free text (markdown)
  /** News list lives inside the plan, not as a separate entity:
   *  [{ time: "15:30", title: "Retail Sales (US)", importance: "high" }] */
  news: jsonb("news").$type<{ time: string; title: string; importance: "high" | "medium" | "low" }[]>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("plans_user_date_uq").on(t.userId, t.date)],
);

/**
 * A single "if X then Y" line of the plan. Evaluated at end of day;
 * the day grade is DERIVED from scenario outcomes, never entered by hand.
 */
export const scenarios = pgTable(
  "scenarios",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull().default(0),
    condition: text("condition").notNull(), // "Sweep of 23,845 without acceptance above"
    direction: directionEnum("direction"),
    expectedZone: text("expected_zone"), // "rotation to POC 23,790"
    outcome: scenarioOutcomeEnum("outcome").notNull().default("PENDING"),
    reviewNote: text("review_note"), // optional note from end-of-day review
  },
  (t) => [index("scenarios_plan_idx").on(t.planId)],
);

// ---------- level 2: Idea (group of trades) ----------

/**
 * Written AFTER the fact (retrospective description + manual grouping of trades).
 * planId is nullable: an idea can appear outside the plan.
 * A Trade WITHOUT an idea is a "rogue trade" — an explicit rule violation, not a neutral state.
 */
export const ideas = pgTable(
  "ideas",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull().default("legacy"),
    planId: text("plan_id").references(() => plans.id, { onDelete: "set null" }),
    /** Link to a written plan document (the Plans menu, Notion-like). */
    docId: text("doc_id").references(() => docs.id, { onDelete: "set null" }),
    /** Trading day the idea is for (YYYY-MM-DD, Chart timezone). */
    date: text("date"),
    instrument: text("instrument")
      .notNull()
      .references(() => instruments.symbol),
    direction: directionEnum("direction").notNull(),
    title: text("title").notNull(), // short card title: "NQ short after Asia-high sweep"
    thesis: text("thesis").notNull(), // zone, consolidation, volume, confirmation
    invalidation: text("invalidation").notNull(), // REQUIRED: what kills the idea
    grade: gradeEnum("grade"), // the IDEA's quality grade (context), nullable until graded
    execGrade: gradeEnum("exec_grade"), // the EXECUTION grade (behavior) — separate axis
    trigger: ideaTriggerEnum("trigger").notNull(),
    // ---- CLCE self-check (filled after the session, against the day frame) ----
    /** Playbook setup this idea plays (shared vocabulary with the day frame). */
    setup: text("setup"),
    /** Multi-select version: ALL playbook setups this idea shows (setup = first). */
    setups: jsonb("setups").$type<string[]>(),
    /** "I followed the rules of the day" (the frame's free-text rules). */
    rulesFollowed: boolean("rules_followed"),
    /** "Confirmation came BEFORE the entry." */
    confirmBefore: boolean("confirm_before"),
    /** Which confirmation (order-flow vocabulary, shared with trades). */
    confirmType: text("confirm_type"),
    /** Multi-select version: all confirmations seen (confirmType = first). */
    confirmTypes: jsonb("confirm_types").$type<string[]>(),
    /** What was AGAINST the idea (seen and taken anyway) — honest risk notes. */
    redFlags: jsonb("red_flags").$type<string[]>(),
    /** "Entry per plan — from the zone, not chasing." */
    entryPlanned: boolean("entry_planned"),
    /** Jumped in before the setup was ready — an admitted mistake, −1 grade. */
    earlyEntry: boolean("early_entry"),
    /** Entry quality: NORMAL (per plan) | EARLY (−1) | CHASING (−1). */
    entryKind: text("entry_kind"),
    /** ATR at idea time (points) — volatility context for later comparison. */
    atr: numeric("atr", { precision: 12, scale: 4 }),
    /** Key level(s) this idea traded around — checked against the frame. */
    locations: jsonb("locations").$type<string[]>(),
    /** Market notes (lessons) attached to this idea — "respect these here". */
    noteIds: jsonb("note_ids").$type<string[]>(),
    comment: text("comment"), // psychological state, free text
    status: ideaStatusEnum("status").notNull().default("ACTIVE"),
    /** Notion-like write-up with pasted screenshots (TipTap JSON), like plans/trades. */
    journal: jsonb("journal"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when status becomes INVALIDATED — used for the tilt metric
     *  "time between invalidation of idea N and first entry of idea N+1". */
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
  },
  (t) => [
    index("ideas_plan_idx").on(t.planId),
    index("ideas_status_idx").on(t.status),
    index("ideas_trigger_idx").on(t.trigger),
  ],
);

// ---------- level 3: Trade (round-trip) and Execution (raw fill) ----------

/**
 * One round-trip position: flat -> open -> ... -> flat.
 * Built automatically from executions on import (using positionBefore/After),
 * then manually attached to an Idea. No per-trade grade: grading lives on the Idea.
 */
export const trades = pgTable(
  "trades",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull().default("legacy"),
    ideaId: text("idea_id").references(() => ideas.id, { onDelete: "set null" }),
    account: text("account").notNull(),
    instrument: text("instrument")
      .notNull()
      .references(() => instruments.symbol),
    direction: directionEnum("direction").notNull(),
    quantity: integer("quantity").notNull(), // max position size during the trade
    entryTime: timestamp("entry_time", { withTimezone: true }).notNull(), // first fill
    exitTime: timestamp("exit_time", { withTimezone: true }), // last fill; null = still open
    avgEntryPrice: numeric("avg_entry_price", { precision: 12, scale: 4 }).notNull(),
    avgExitPrice: numeric("avg_exit_price", { precision: 12, scale: 4 }),
    pnl: numeric("pnl", { precision: 12, scale: 2 }), // realized, USD, net of commission
    commission: numeric("commission", { precision: 10, scale: 2 }).notNull().default("0"),
    note: text("note"), // short free text shown in the trades table
    /** Original stop-loss price, entered manually — basis for the RR column. */
    stopPrice: numeric("stop_price", { precision: 12, scale: 4 }),
    /** Key level the trade was taken from (price or short text). */
    keyLevel: text("key_level"),
    /** Order-flow confirmation note (delta divergence, absorption, ...). */
    ofConfirmation: text("of_confirmation"),
    /** Execution quality grade for THIS trade (ideas have their own grade). */
    grade: gradeEnum("grade"),
    /** Trader's manual assertion: the entry-candle dip happened BEFORE the
     *  entry, so replays must not count a stop on that one candle. */
    entryDipBefore: boolean("entry_dip_before"),
    /** Execution tags ("tight stop", "fast BE", …) — filterable, user vocabulary. */
    tags: jsonb("tags").$type<string[]>(),
    /** Rich per-trade write-up (TipTap JSON, incl. pasted screenshots). */
    journal: jsonb("journal"),

    // MAE/MFE — computed bar-by-bar from bars for the trade's time window.
    // Stored denormalized so dashboards don't recompute on every read.
    maeTicks: integer("mae_ticks"), // worst excursion against the position, in ticks
    mfeTicks: integer("mfe_ticks"), // best excursion in favor, in ticks
    maePrice: numeric("mae_price", { precision: 12, scale: 4 }),
    mfePrice: numeric("mfe_price", { precision: 12, scale: 4 }),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("trades_idea_idx").on(t.ideaId),
    index("trades_instrument_entry_idx").on(t.instrument, t.entryTime),
    index("trades_entry_idx").on(t.entryTime),
  ],
);

/**
 * Raw fill from the NinjaTrader exporter CSV (one row = one execution).
 * Kept verbatim so trades can always be rebuilt if grouping logic changes.
 */
export const executions = pgTable(
  "executions",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull().default("legacy"),
    importId: text("import_id").references(() => imports.id, { onDelete: "set null" }),
    tradeId: text("trade_id").references(() => trades.id, { onDelete: "set null" }),
    account: text("account").notNull(),
    instrument: text("instrument")
      .notNull()
      .references(() => instruments.symbol),
    marketPosition: text("market_position").notNull(), // "Long" / "Short" as exported
    quantity: integer("quantity").notNull(),
    price: numeric("price", { precision: 12, scale: 4 }).notNull(),
    time: timestamp("time", { withTimezone: true, precision: 3 }).notNull(), // with ms; source local time = Europe/Kyiv
    orderId: text("order_id").notNull(),
    executionId: text("execution_id").notNull(), // natural dedupe key per user: re-import is safe
    commission: numeric("commission", { precision: 10, scale: 2 }).notNull().default("0"),
    positionBefore: integer("position_before").notNull(),
    positionAfter: integer("position_after").notNull(),
    action: execActionEnum("action").notNull(), // computed by the exporter
  },
  (t) => [
    index("executions_account_time_idx").on(t.account, t.time),
    index("executions_trade_idx").on(t.tradeId),
    uniqueIndex("executions_user_exec_uq").on(t.userId, t.executionId),
  ],
);

/** Live session journal: timestamped entries written DURING the session —
 *  feelings, observations, decisions — optionally linked to an idea born of them. */
export const sessionLog = pgTable(
  "session_log",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull(),
    text: text("text").notNull(),
    emotion: text("emotion"), // CALM | TENSE | TILT | REVENGE
    imageUrl: text("image_url"), // legacy single screenshot (pre-0026)
    imageUrls: jsonb("image_urls").$type<string[]>(), // any number of screenshots
    ideaId: text("idea_id").references(() => ideas.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("session_log_user_ts_idx").on(t.userId, t.ts)],
);

/** Economic-calendar events — shared across users (public market data), cached
 *  from TradingView (primary) / Forex Factory (fallback) per UTC ISO week. */
export const calendarEvents = pgTable(
  "calendar_events",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    source: text("source").notNull(), // "TV" | "FF"
    externalId: text("external_id").notNull(),
    isoWeek: text("iso_week").notNull(), // UTC ISO week of the event
    eventAt: timestamp("event_at", { withTimezone: true }).notNull(),
    currency: text("currency").notNull(),
    title: text("title").notNull(),
    period: text("period").notNull().default(""),
    importance: text("importance").notNull(), // HIGH / MEDIUM / LOW / HOLIDAY
    actual: text("actual").notNull().default(""),
    forecast: text("forecast").notNull().default(""),
    previous: text("previous").notNull().default(""),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("calendar_events_source_ext_uq").on(t.source, t.externalId),
    index("calendar_events_at_idx").on(t.eventAt),
    index("calendar_events_week_idx").on(t.isoWeek),
  ],
);

/** Bookkeeping of calendar fetches: throttling + "week is final" detection. */
export const calendarFetches = pgTable(
  "calendar_fetches",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    isoWeek: text("iso_week").notNull(),
    source: text("source").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
    ok: boolean("ok").notNull(),
    error: text("error").notNull().default(""),
  },
  (t) => [uniqueIndex("calendar_fetches_week_source_uq").on(t.isoWeek, t.source)],
);

/** One-time password-reset links. During the beta the owner issues them from
 *  the Admin screen and sends them by hand (no email service wired up), so
 *  the raw token is stored — acceptable for 24h one-time links. */
export const passwordResets = pgTable(
  "password_resets",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull(),
    token: text("token").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("password_resets_token_uq").on(t.token), index("password_resets_user_idx").on(t.userId, t.createdAt)],
);

/** The evening recap of a trading day — written AFTER the session, separate
 *  from the morning plan so hindsight never leaks into the forecast. One per
 *  user per date; the date can be moved (wrote it the next morning, etc.). */
export const dayRecaps = pgTable(
  "day_recaps",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    /** Did the plan play out: PLAYED_OUT | PARTIAL | AGAINST | NO_PLAN */
    verdict: text("verdict"),
    wentWell: text("went_well"), // strong sides of the plan / execution
    wentWrong: text("went_wrong"), // what to change
    /** One-click causes: what happened / what pushed / what you did. */
    triggers: jsonb("triggers").$type<string[]>(),
    drivers: jsonb("drivers").$type<string[]>(),
    behaviors: jsonb("behaviors").$type<string[]>(),
    /** Market notes (lessons) pinned to this recap. */
    noteIds: jsonb("note_ids").$type<string[]>(),
    /** Free-form write-up with screenshots (TipTap), like plans. */
    journal: jsonb("journal"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("day_recaps_user_date_uq").on(t.userId, t.date)],
);

/** A finished (or failed) file import — the history shown on the Import page,
 *  so navigating away during an import doesn't erase what happened. */
export const importLog = pgTable(
  "import_log",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull(),
    filename: text("filename").notNull(),
    kind: text("kind").notNull(), // EXECUTIONS | BARS | TRADES | UNKNOWN
    inserted: integer("inserted").notNull().default(0),
    skipped: integer("skipped").notNull().default(0),
    tradesBuilt: integer("trades_built"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("import_log_user_idx").on(t.userId, t.createdAt)],
);

/** Market notes: observations-hypotheses with an evidence trail. The note's
 *  weight = its confirmations minus refutations, each tied to a trading day. */
export const notes = pgTable("notes", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(),
  text: text("text").notNull(),
  categories: jsonb("categories").$type<string[]>(),
  imageUrls: jsonb("image_urls").$type<string[]>(), // pasted screenshots
  archived: boolean("archived").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const noteEvidence = pgTable(
  "note_evidence",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull(),
    noteId: text("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    verdict: text("verdict").notNull(), // "CONFIRMED" | "REFUTED"
    date: date("date", { mode: "string" }).notNull(),
    comment: text("comment"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("note_evidence_note_idx").on(t.noteId, t.date)],
);

export const notesRelations = relations(notes, ({ many }) => ({
  evidence: many(noteEvidence),
}));
export const noteEvidenceRelations = relations(noteEvidence, ({ one }) => ({
  note: one(notes, { fields: [noteEvidence.noteId], references: [notes.id] }),
}));

/** Version history for every rich journal (plans docs, trade/idea/missed
 *  write-ups): the state BEFORE each editing burst, for one-click rollback. */
export const journalVersions = pgTable(
  "journal_versions",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(), // "doc" | "trade" | "idea" | "missed"
    refId: text("ref_id").notNull(),
    content: jsonb("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("journal_versions_ref_idx").on(t.userId, t.kind, t.refId, t.createdAt)],
);

// ---------- price data ----------

/**
 * 5-sec bars from the exporter. ~12-13k rows per instrument per day.
 * Composite unique: re-import of the same file is idempotent.
 */
export const bars = pgTable(
  "bars",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    instrument: text("instrument")
      .notNull()
      .references(() => instruments.symbol),
    timeframe: barTimeframeEnum("timeframe").notNull().default("S5"),
    time: timestamp("time", { withTimezone: true }).notNull(),
    open: numeric("open", { precision: 12, scale: 4 }).notNull(),
    high: numeric("high", { precision: 12, scale: 4 }).notNull(),
    low: numeric("low", { precision: 12, scale: 4 }).notNull(),
    close: numeric("close", { precision: 12, scale: 4 }).notNull(),
    volume: integer("volume").notNull(),
  },
  (t) => [
    uniqueIndex("bars_instrument_tf_time_uq").on(t.instrument, t.timeframe, t.time),
    index("bars_instrument_time_idx").on(t.instrument, t.time),
  ],
);

// ---------- import audit ----------

/** One row per imported CSV file: audit + idempotency + debugging. */
export const imports = pgTable("imports", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull().default("legacy"),
  kind: importKindEnum("kind").notNull(),
  filename: text("filename").notNull(),
  account: text("account"), // for executions files
  instrument: text("instrument"), // for bars files
  tradingDay: date("trading_day", { mode: "string" }),
  rowCount: integer("row_count").notNull(),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------- relations (for db.query.* with joins) ----------

export const plansRelations = relations(plans, ({ many }) => ({
  scenarios: many(scenarios),
  ideas: many(ideas),
}));

export const scenariosRelations = relations(scenarios, ({ one }) => ({
  plan: one(plans, { fields: [scenarios.planId], references: [plans.id] }),
}));

export const ideasRelations = relations(ideas, ({ one, many }) => ({
  plan: one(plans, { fields: [ideas.planId], references: [plans.id] }),
  trades: many(trades),
}));

export const tradesRelations = relations(trades, ({ one, many }) => ({
  idea: one(ideas, { fields: [trades.ideaId], references: [ideas.id] }),
  executions: many(executions),
  instrumentRef: one(instruments, { fields: [trades.instrument], references: [instruments.symbol] }),
}));

export const executionsRelations = relations(executions, ({ one }) => ({
  trade: one(trades, { fields: [executions.tradeId], references: [trades.id] }),
  import: one(imports, { fields: [executions.importId], references: [imports.id] }),
}));

export const importsRelations = relations(imports, ({ many }) => ({
  executions: many(executions),
}));

/** Free-form user feedback (what's missing, what's broken, suggestions). */
export const feedback = pgTable("feedback", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id"),
  message: text("message").notNull(),
  page: text("page"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------- missed trades (planned setups that were not taken) ----------

export const missedReasonEnum = pgEnum("missed_reason", [
  // conscious (risk management by choice)
  "RISK_LIMIT", // daily risk/loss limit reached
  "ALREADY_IN_TRADE", // was in a position at the time
  "ENOUGH_FOR_TODAY", // took my trade(s), chose not to add risk
  // emotional
  "FEAR_AFTER_LOSS",
  "HESITATED", // waited for extra confirmation that never came
  "MISSED_AWAY", // away from screen / distracted
  "OTHER",
]);

/** A setup from an idea that was NOT taken. Result is computed virtually from
 *  bars (entry touch → what-if replay); virtual P&L is never mixed with real. */
export const missedTrades = pgTable(
  "missed_trades",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull(),
    ideaId: text("idea_id")
      .notNull()
      .references(() => ideas.id, { onDelete: "cascade" }),
    instrument: text("instrument").notNull(),
    direction: directionEnum("direction").notNull(),
    quantity: integer("quantity").notNull().default(1),
    plannedTime: timestamp("planned_time", { withTimezone: true }).notNull(),
    plannedEntry: numeric("planned_entry", { precision: 12, scale: 4 }).notNull(),
    stopPrice: numeric("stop_price", { precision: 12, scale: 4 }).notNull(),
    reason: missedReasonEnum("reason").notNull(),
    note: text("note"),
    /** Per-setup exit plan, entered by hand (overrides the page-level rule):
     *  two targets in ticks with contracts each, and a BE trigger in ticks. */
    t1Ticks: integer("t1_ticks"),
    t1Qty: integer("t1_qty"),
    t2Ticks: integer("t2_ticks"),
    t2Qty: integer("t2_qty"),
    t3Ticks: integer("t3_ticks"),
    t3Qty: integer("t3_qty"),
    beTicks: integer("be_ticks"),
    /** Rich write-up (TipTap JSON, incl. pasted screenshots), like trades. */
    journal: jsonb("journal"),
    /** Manual result in ticks per contract (fallback when no bars that day). */
    manualTicks: integer("manual_ticks"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("missed_idea_idx").on(t.ideaId), index("missed_user_idx").on(t.userId)],
);

/** The day's trading FRAME — the anti-overtrading contract written in the
 *  morning plan: directional bias + which playbook scenarios are allowed
 *  today + free-text rules of the day. One per user per date. */
export const dayFrames = pgTable(
  "day_frames",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    bias: text("bias"), // "LONG" | "SHORT" | "NEUTRAL"
    scenarios: jsonb("scenarios").$type<string[]>(), // ORDERED: first = most probable
    /** Key levels the day's trading is allowed around (keyLevel vocabulary). */
    locations: jsonb("locations").$type<string[]>(),
    /** Evening verdict per scenario: name -> PLAYED | FAILED | NOT_TRIGGERED. */
    scenarioOutcomes: jsonb("scenario_outcomes").$type<Record<string, string>>(),
    /** Pre-session psychological state ("calm", "irritated", …) + why. */
    psychState: text("psych_state"),
    psychNote: text("psych_note"),
    rules: text("rules"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("day_frames_user_date_uq").on(t.userId, t.date)],
);
