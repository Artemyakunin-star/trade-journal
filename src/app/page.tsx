// Dashboard: tiles (trades/ideas mode), equity curve, mini calendar,
// P&L by weekday & hour, recent trades.
import Link from "next/link";
import { requireUserId } from "@/lib/auth";
import Tiles from "@/components/Tiles";
import EquityChart from "@/components/charts/EquityChart";
import BarsChart from "@/components/charts/BarsChart";
import CalendarGrid from "@/components/CalendarGrid";
import TradesTable from "@/components/TradesTable";
import AccountFilter from "@/components/AccountFilter";
import {
  dayAggregates,
  distinctAccounts,
  filterByAccounts,
  filterIdeasByAccounts,
  filterTradesByRange,
  getAllIdeas,
  getAllTrades,
  ideaModeTiles,
  pnlByHour,
  pnlByWeekday,
  tradeModeTiles,
  type RangeKey,
} from "@/lib/metrics";
import { fmtDateShort, kyivDateOf } from "@/lib/format";
import { getSelectedAccounts } from "@/lib/prefs";
import { db } from "@/db";
import { getSettings, tzLabel } from "@/lib/settings";

export const dynamic = "force-dynamic";

const RANGES: { key: RangeKey; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "7d", label: "7d" },
  { key: "30d", label: "30d" },
  { key: "90d", label: "90d" },
  { key: "all", label: "All" },
];

export default async function Dashboard({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; mode?: string; from?: string; to?: string }>;
}) {
  const uid = await requireUserId();
  const sp = await searchParams;
  const range = (RANGES.find((r) => r.key === sp.range)?.key ?? "30d") as RangeKey;
  const mode = sp.mode === "ideas" ? "ideas" : "trades";
  // Any custom period: ?from=…&to=… (either side may be open) overrides the presets.
  const isDate = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
  const customFrom = isDate(sp.from) ? sp.from! : null;
  const customTo = isDate(sp.to) ? sp.to! : null;
  const custom = customFrom !== null || customTo !== null;

  const [rawTrades, rawIdeas, selectedAccounts, prefs, instrumentRows] = await Promise.all([
    getAllTrades(uid),
    getAllIdeas(uid),
    getSelectedAccounts(),
    getSettings(uid),
    db.query.instruments.findMany(),
  ]);
  const specs = Object.fromEntries(
    instrumentRows.map((i) => [i.symbol, { tickSize: Number(i.tickSize), tickValue: Number(i.tickValue) }]),
  );
  const tz = prefs.timezone;
  const allTrades = filterByAccounts(rawTrades, selectedAccounts);
  const allIdeas = filterIdeasByAccounts(rawIdeas, selectedAccounts);
  const todayKyiv = kyivDateOf(new Date(), tz);
  const trades = custom
    ? allTrades.filter((t) => {
        const d = kyivDateOf(t.entryTime, tz);
        return (!customFrom || d >= customFrom) && (!customTo || d <= customTo);
      })
    : filterTradesByRange(allTrades, range, todayKyiv, tz);
  const tradeIds = new Set(trades.map((t) => t.id));
  const ideas = allIdeas.filter((i) => i.trades.some((t) => tradeIds.has(t.id)));

  const days = dayAggregates(trades, tz);
  let cum = 0;
  const equityPts = days.map((d) => {
    cum += d.pnl;
    return { d: d.date, label: fmtDateShort(d.date, prefs.dateFormat), day: Math.round(d.pnl), cum: Math.round(cum) };
  });

  const rangeLabel = custom
    ? `${customFrom ? fmtDateShort(customFrom, prefs.dateFormat) : "…"} → ${customTo ? fmtDateShort(customTo, prefs.dateFormat) : "…"}`
    : RANGES.find((r) => r.key === range)!.label.toLowerCase();
  const tiles = mode === "trades" ? tradeModeTiles(trades, rangeLabel, tz) : ideaModeTiles(ideas, trades, rangeLabel, tz);

  const lastDay = days.length ? days[days.length - 1].date : null;
  const recentTrades = lastDay ? trades.filter((t) => kyivDateOf(t.entryTime, tz) === lastDay) : [];
  const recentIdeaIds = new Set(recentTrades.map((t) => t.ideaId).filter(Boolean));
  const recentIdeas = allIdeas.filter((i) => recentIdeaIds.has(i.id));

  const qs = (patch: Record<string, string>) => {
    const cur: Record<string, string> = { range, mode, ...(customFrom ? { from: customFrom } : {}), ...(customTo ? { to: customTo } : {}), ...patch };
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(cur)) if (v) p.set(k, v);
    return "/?" + p.toString();
  };

  return (
    <>
      <div className="topbar">
        <h1>Dashboard</h1>
        <AccountFilter accounts={distinctAccounts(rawTrades)} selected={selectedAccounts} />
        <div className="range">
          {RANGES.map((r) => (
            <Link key={r.key} href={qs({ range: r.key, from: "", to: "" })} className={!custom && range === r.key ? "on" : ""}>
              {r.label}
            </Link>
          ))}
        </div>
        {/* any period: both dates, or just one side open-ended */}
        <form method="get" action="/" style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, color: "var(--ink-2)" }}>
          <input type="hidden" name="mode" value={mode} />
          From
          <input className="tj-input" type="date" name="from" defaultValue={customFrom ?? ""} style={{ fontSize: 12.5, padding: "4px 8px" }} />
          to
          <input className="tj-input" type="date" name="to" defaultValue={customTo ?? ""} style={{ fontSize: 12.5, padding: "4px 8px" }} />
          <button className={"btn btn-sm" + (custom ? "" : " ghost")} type="submit">Apply</button>
        </form>
      </div>

      {/* First-run checklist: a fresh journal gets a map instead of empty tiles. */}
      {rawTrades.length === 0 && (
        <div className="card" style={{ marginBottom: 14, borderColor: "var(--accent)" }}>
          <h3>
            Start here <span className="sub">the journal&apos;s loop in five steps — full details in the Guide</span>
          </h3>
          <div style={{ fontSize: 13, color: "var(--ink-2)", lineHeight: 1.7 }}>
            <b>1.</b> Write today&apos;s plan with a day frame (bias + allowed scenarios) in{" "}
            <Link className="linklike" href="/plans">Plans</Link>. <b>2.</b> Set your risk frame per instrument in{" "}
            <Link className="linklike" href="/rules">Rules</Link>. <b>3.</b> Keep{" "}
            <Link className="linklike" href="/live">Live</Link> open during the session — notes, emotions, screenshots.{" "}
            <b>4.</b> After the session, <Link className="linklike" href="/import">Import</Link> your executions and
            bars, then attach every trade to an idea on <Link className="linklike" href="/trades">Trades</Link>.{" "}
            <b>5.</b> Fill the self-check in each idea and write the evening{" "}
            <Link className="linklike" href="/recap">Recap</Link>.
          </div>
          <div style={{ marginTop: 8 }}>
            <Link className="btn btn-sm" href="/guide">Open the Guide</Link>{" "}
            <span style={{ fontSize: 12, color: "var(--muted)", marginLeft: 8 }}>
              This card disappears once your first trades are in.
            </span>
          </div>
        </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14 }}>
        <div className="seg">
          <Link href={qs({ mode: "trades" })} className={mode === "trades" ? "on" : ""}>Trades</Link>
          <Link href={qs({ mode: "ideas" })} className={mode === "ideas" ? "on" : ""}>Ideas</Link>
        </div>
        <span style={{ fontSize: 11.5, color: "var(--muted)" }}>
          {mode === "trades" ? "metrics computed per individual trade" : "metrics computed per idea (grouped entries)"}
        </span>
      </div>

      <Tiles tiles={tiles} />

      <div className="grid2" style={{ gridTemplateColumns: "1.6fr 1fr", marginBottom: 14 }}>
        <div className="card">
          <h3>
            Equity curve <span className="sub">cumulative P&L · {rangeLabel}</span>
          </h3>
          <EquityChart points={equityPts} />
        </div>
        <div className="card">
          <h3>
            Daily P&L <span className="sub">recent weeks</span>
          </h3>
          <CalendarGrid days={dayAggregates(allTrades, tz).slice(-15)} mini />
          <div className="section-note">
            <Link className="linklike" href="/calendar">Full calendar →</Link>
          </div>
        </div>
      </div>

      <div className="grid2" style={{ gridTemplateColumns: "1fr 1fr", marginBottom: 14 }}>
        <div className="card">
          <h3>P&L by weekday</h3>
          <BarsChart bars={pnlByWeekday(days)} />
        </div>
        <div className="card">
          <h3>
            P&L by hour <span className="sub">{tzLabel(tz)}</span>
          </h3>
          <BarsChart bars={pnlByHour(trades, tz)} />
        </div>
      </div>

      <div className="card">
        <h3>
          Recent trades {lastDay && <span className="sub">{fmtDateShort(lastDay, prefs.dateFormat)}</span>}
          <Link className="linklike" style={{ float: "right", fontSize: 12 }} href="/trades">
            All trades →
          </Link>
        </h3>
        <TradesTable
          trades={recentTrades}
          ideas={recentIdeas}
          allIdeasForSelect={allIdeas.map((i) => ({ id: i.id, title: i.title }))}
          showAttach={false}
          specs={specs}
          tz={tz}
          dateFormat={prefs.dateFormat}
        />
      </div>
    </>
  );
}
