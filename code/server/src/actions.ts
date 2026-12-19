// 台指期 (TX) near-month continuous bars imported from the public TaifexRPT
// Google Drive folder the user supplied: one Daily_YYYY_MM_DD.zip per trading
// day containing a Big5 .rpt tick file for all TAIFEX products. We download,
// unzip and aggregate TX near-month ticks server-side into 1m/5m/60m/daily
// OHLCV tables; the client only ever queries bar ranges.
//
// Full history is ~4,800 files / ~2.5GB at Drive's ~2.2MB/s aggregate rate,
// so import is resumable and chunked: importData processes pending catalog
// dates newest-first within a time budget and records per-date status. The
// post-submit action starts it, the client continues it while open, and a
// daily cron refresh picks up new trading days and any remaining backfill.
//
// Backtest replay is tick-by-tick. Since 2026-12-18 （使用者規定「不要
// 重新下載，存起來」) every downloaded day's TX near-month ticks are
// stored in the persistent tick_cache table — one independent
// compressed record per trading day (YYYY-MM-DD.bin), never merged
// into a yearly/full-history blob (lossless compressed codec,
// server/src/tickcache.ts; TX near month only, no other products /
// far months / spreads) through the single loadDayCached pipeline:
// cache hit decodes locally, miss downloads the raw Daily zip once
// （使用者規定 2026-12-18: 期交所優先、沒有才找 Drive — TAIFEX keeps
// only the last ~30 trading days, older days fall through to the
// Drive TaifexRPT folder; every entry point shares this one
// pipeline, no parallel download path),
// extracts, verifies (tick count / first / last / OHLC / volume +
// full round-trip), stores — and that day is never downloaded again.
// Import, tick-cache backfill, B追算， strategy precompute, backtests
// and getDayTicks replay all read through it; backfillTickCache fills
// history in gentle chunks (recent days first, then from where the B
// stream is stuck, then the rest) with long quota backoff and no
// periodic schedule.
//
// Live daily mode strategy trades are also tick-judged （站上/跌破以 TICK
// 判定，not bar closes): precomputeStrategyTicks walks every imported
// trading day's ticks in order, running all six strategy combinations
// (variant 1/2 x ER mask off/on, 策略二 with the ER+CHOP+overlap
// combo mask, and 策略一+ER+停損300 — holding tick <= entry - 300
// exits, whichever of the stop and tick < MIN comes first, then the
// state trigger may re-enter; fixed daily thresholds MAX/MIN = max/min of the means
// of the last 4/9/19 completed daily closes — a completed close is
// that day's last near-month tick price — known before the trading
// day starts, so a crossing compares the previous tick and this tick
// against the same fixed threshold; both masks are long-only with
// entries gated on the previous trading day's confirmed daily
// indicators) with the exact simulator
// the client uses for backtest replay, and stores the trades plus a
// resumable checkpoint. It is chunked like the import (time budget per
// call, parallel download prefetch, sequential simulation) and driven
// entirely server-side: a post-submit call starts it and an interval
// schedule keeps calling it until it reaches the latest trading day
// (then each new trading day appends from the checkpoint) — opening
// the page never drives it; the client only polls progress. Live
// intraday timeframes keep the bar-close simulation and are labeled
// 收盤模擬 in the UI.
//
// The same tick pass also feeds the 全期回測對照 panel's 16
// rows （日K 策略一/二 × 無遮罩/ER/ER+CHOP/組合 plus 策略一+ER+停損300
// read from that live combination's trades, 60K/5K
// 策略一/二 × 無遮罩/ER) through the identical simulator in original
// file row order — intraday buckets use that timeframe's previous
// completed bars' closes for the fixed MAX/MIN thresholds, and every
// mask gate reads the previous trading day's daily indicators —
// accumulating closed-trade statistics (net of 2 pts/side) in the
// checkpoint JSON, so the panel never shows offline-sorted numbers
// and new trading days append to all 16 rows alike.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, lte, max, min, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { computeCrossUpStats, type CrossUpStats } from "./crossup";
import {
  applyDashedCrossTick,
  createDashedCrossState,
  summarizeDashedCross,
  type DashedCrossState,
  type DashedCrossSummary,
} from "./dashedcross";
import type { Bar } from "./indicators";
import {
  TICK_CACHE_CODEC,
  TICK_CACHE_FILE_NAME_PATTERN,
  decodeTickDay,
  encodeTickDay,
  tickDayMeta,
  verifyTickColumns,
  verifyTickMeta,
  type TickColumns,
} from "./tickcache";
import {
  applyTurtleTick,
  createTurtleState,
  summarizeTurtle,
  type TurtleState,
  type TurtleSummary,
} from "./turtle";
import {
applyErMaskedStrategyTick,
applyStrategyTick,
createErMaskedStrategyState,
createStrategyState,
makePrevDayGateLookup,
STOP_LOSS_POINTS,
type ErMaskedStrategyState,
type GateValues,
type MaskMode,
type StrategyState,
type StrategyVariant,
type Trade,
} from "./strategy";

const ROOT_FOLDER_ID = "1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE";
const UA = "Mozilla/5.0 (compatible; TXChart/1.0)";
const SESSION_MINUTES = 1140; // night 840 + day 300

/**
 * Fetch a whole response body with a hard timeout. Every tick-file
 * download goes through here: a stalled Drive/TAIFEX connection
 * otherwise hangs forever, and because the B background catch-up is
 * single-flight (dashedCrossRunning/bBackgroundRunning), one hung
 * download wedged the whole stream — coverage froze and every
 * prewarm call returned busy (observed 2026-12-18, stuck at
 * 1,193/3,910 days for ~30 minutes). The timeout covers connect,
 * headers and body; the caller's signal (chunk abort) still applies.
 * A timed-out attempt throws, so the stream's per-day retry/backoff
 * and error reporting take over and the flags always clear.
 */
async function fetchBytesWithTimeout(
  url: string,
  signal?: AbortSignal,
  timeoutMs = 90000,
): Promise<{ status: number; ok: boolean; bytes: Uint8Array }> {
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(
      new Error(`下載逾時（${Math.round(timeoutMs / 1000)} 秒無回應）：${url}`),
    );
  }, timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA },
      signal: controller.signal,
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, ok: res.ok, bytes };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

type Db = ReturnType<Ctx["db"]>;
type BarRow = typeof schema.bars1m.$inferSelect;

const tfSchema = z.enum(["1d", "60m", "5m", "1m"]);
type Tf = z.infer<typeof tfSchema>;

const barSchema = z.object({
  s: z.number(),
  day: z.string(),
  ts: z.number(),
  contract: z.string(),
  o: z.number(),
  h: z.number(),
  l: z.number(),
  c: z.number(),
  v: z.number(),
});

function tableFor(tf: Tf) {
  switch (tf) {
    case "1m":
      return schema.bars1m;
    case "5m":
      return schema.bars5m;
    case "60m":
      return schema.bars60m;
    case "1d":
      return schema.bars1d;
  }
}

function toBar(row: BarRow): z.infer<typeof barSchema> {
  return {
    s: row.s,
    day: row.tradingDay,
    ts: row.ts,
    contract: row.contract,
    o: row.o,
    h: row.h,
    l: row.l,
    c: row.c,
    v: row.v,
  };
}

const statusSchema = z.object({
  coverage: z.object({
    minDay: z.string().nullable(),
    maxDay: z.string().nullable(),
    tradingDays: z.number(),
    bars1m: z.number(),
    bars5m: z.number(),
    bars60m: z.number(),
    bars1d: z.number(),
  }),
  catalog: z.object({
    total: z.number(),
    pending: z.number(),
    imported: z.number(),
    fake: z.number(),
    failed: z.number(),
    earliest: z.string().nullable(),
    latest: z.string().nullable(),
  }),
  tickCache: z.object({
    days: z.number(),
    totalDays: z.number(),
    ticks: z.number(),
    bytes: z.number(),
    avgBytesPerDay: z.number(),
    estimatedFullBytes: z.number(),
    earliestDay: z.string().nullable(),
    latestDay: z.string().nullable(),
    backfilling: z.boolean(),
    backfillError: z.string().nullable(),
    cacheHitsThisProcess: z.number(),
    downloadsThisProcess: z.number(),
    fileNamePattern: z.string(),
  }),
  latest: z
    .object({
      day: z.string(),
      contract: z.string(),
      close: z.number(),
      prevClose: z.number().nullable(),
      volume: z.number(),
    })
    .nullable(),
});

type Status = z.infer<typeof statusSchema>;

async function readStatus(db: Db): Promise<Status> {
  const [cov] = await db
    .select({
      minDay: min(schema.catalog.date),
      maxDay: max(schema.catalog.date),
      tradingDays: count(),
    })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"));
  const [catAgg] = await db
    .select({
      total: count(),
      earliest: min(schema.catalog.date),
      latest: max(schema.catalog.date),
    })
    .from(schema.catalog);
  const byStatus = await db
    .select({ status: schema.catalog.status, n: count() })
    .from(schema.catalog)
    .groupBy(schema.catalog.status);
  const statusCount = (s: string) => byStatus.find((r) => r.status === s)?.n ?? 0;
  const countBars = async (tf: Tf) => {
    const [row] = await db.select({ n: count() }).from(tableFor(tf));
    return row?.n ?? 0;
  };
  const lastDays = await db
    .select()
    .from(schema.bars1d)
    .orderBy(desc(schema.bars1d.s))
    .limit(2);
  const last = lastDays[0];
  const prev = lastDays[1];
  const tickCache = await readTickCacheStatus(db);
  return {
    tickCache,
    coverage: {
      minDay: cov?.minDay ?? null,
      maxDay: cov?.maxDay ?? null,
      tradingDays: cov?.tradingDays ?? 0,
      bars1m: await countBars("1m"),
      bars5m: await countBars("5m"),
      bars60m: await countBars("60m"),
      bars1d: await countBars("1d"),
    },
    catalog: {
      total: catAgg?.total ?? 0,
      pending: statusCount("pending"),
      imported: statusCount("imported"),
      fake: statusCount("fake"),
      failed: statusCount("failed"),
      earliest: catAgg?.earliest ?? null,
      latest: catAgg?.latest ?? null,
    },
    latest: last
      ? {
          day: last.tradingDay,
          contract: last.contract,
          close: last.c,
          prevClose: prev ? prev.c : null,
          volume: last.v,
        }
      : null,
  };
}

// Compact tick payload: t0 = epoch ms of first tick, dt = ms deltas between
// consecutive ticks (centisecond precision in early years, seconds later),
// p = trade price (points), q = quantity ((B+S)/2, same as bar volume, so
// summing q over the day equals the daily bar volume).
const dayTicksSchema = z.object({
  date: z.string(),
  contract: z.string().nullable(),
  fake: z.boolean(),
  count: z.number(),
  volume: z.number(),
  t0: z.number(),
  dt: z.array(z.number()),
  p: z.array(z.number()),
  q: z.array(z.number()),
});
type DayTicks = z.infer<typeof dayTicksSchema>;

// Recent trading days' ticks, kept server-side so replay/seek/TF switches
// don't re-download the same day. Bounded to a few days (~112k ticks/day max).
const dayTicksCache = new Map<string, DayTicks>();

// Drive's aggregate download rate is limited (~2.2MB/s), so a tick-replay
// day fetch must not queue behind the background history import's 24
// concurrent downloads: starting a tick fetch aborts in-flight import
// downloads (those dates stay pending and are retried later), and import
// workers yield before starting a new file while a tick fetch is active.
let tickFetchesActive = 0;
const importAbortControllers = new Set<AbortController>();

// Precomputed tick strategy trade, shaped exactly like the client's
// Trade (strategy.ts) so live daily mode renders it through the same
// markers/list/summary code as backtest replay.
const strategyTradeSchema = z.object({
  id: z.number(),
  entryTs: z.number(),
  entryDay: z.string(),
  entryPrice: z.number(),
  entryBucketS: z.number(),
  entryThreshold: z.number(),
  side: z.enum(["long", "short"]),
  entryEr: z.number().nullable(),
  entryChop: z.number().nullable(),
  entryOverlap: z.number().nullable(),
  exitTs: z.number().nullable(),
  exitDay: z.string().nullable(),
  exitPrice: z.number().nullable(),
  exitBucketS: z.number().nullable(),
  exitThreshold: z.number().nullable(),
  exitReason: z.enum(["signal", "stopLoss"]).nullable(),
});

const strategyProgressSchema = z.object({
  /** Last trading day fully simulated, null before the first chunk. */
  computedThroughDay: z.string().nullable(),
  /** Daily close on computedThroughDay (partial-result mark price). */
  computedThroughClose: z.number().nullable(),
  /** Bar key (s) of computedThroughDay's daily bar. */
  computedThroughBucketS: z.number().nullable(),
  computedDays: z.number(),
  totalDays: z.number(),
  firstDay: z.string().nullable(),
  lastDay: z.string().nullable(),
  done: z.boolean(),
});
type StrategyProgress = z.infer<typeof strategyProgressSchema>;

function toStrategyTrade(
  row: typeof schema.strategyTickTrades.$inferSelect,
): Trade {
  return {
    id: row.tradeNo,
    entryTs: row.entryTs,
    entryDay: row.entryDay,
    entryPrice: row.entryPrice,
    entryBucketS: row.entryBucketS,
    entryThreshold: row.entryThreshold,
    side: row.side,
    entryEr: row.entryEr,
    entryChop: row.entryChop,
    entryOverlap: row.entryOverlap,
    exitTs: row.exitTs,
    exitDay: row.exitDay,
    exitPrice: row.exitPrice,
    exitBucketS: row.exitBucketS,
    exitThreshold: row.exitThreshold,
    exitReason: row.exitReason,
  };
}

/**
 * Mask selection for getStrategyTickTrades; stored as masked
 * 0/1/2/3. "er-stop300" is 策略一+ER with the 停損300 exit (holding
 * tick <= entry - 300, whichever of the stop and tick < MIN first).
 */
type MaskSelection = "none" | "er" | "combo" | "er-stop300";

function maskCode(mask: MaskSelection): number {
  return mask === "combo" ? 2 : mask === "er" ? 1 : mask === "er-stop300" ? 3 : 0;
}

/**
 * Precompute progress for one mask selection. The four original
 * combinations (none/er) share the checkpoint's lastDay; the combo
 * and 停損300 combinations catch up over history on their own
 * lastDay (inside the checkpoint JSON) until they reach the same
 * day, so their progress is reported separately while behind.
 */
async function readStrategyProgress(
  db: Db,
  mask: MaskSelection = "er",
): Promise<StrategyProgress> {
  const days = await db
    .select({ date: schema.catalog.date })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"))
    .orderBy(asc(schema.catalog.date));
  const [checkpoint] = await db
    .select({
      lastDay: schema.strategyTickCheckpoint.lastDay,
      stateJson: schema.strategyTickCheckpoint.stateJson,
    })
    .from(schema.strategyTickCheckpoint)
    .where(eq(schema.strategyTickCheckpoint.id, 1))
    .limit(1);
  const lastDay = days[days.length - 1]?.date ?? null;
  // A checkpoint from an older strategy definition (version < 5,
  // before the fixed-threshold tick caliber) is stale: its trades
  // must never be served, and the precompute restarts all six
  // combinations from scratch on its next run. Report zero progress
  // until then.
  let computedThroughDay: string | null = null;
  if (checkpoint !== undefined) {
    const version = checkpointVersion(checkpoint.stateJson);
    if (version >= 5) {
      computedThroughDay =
        mask === "combo"
          ? checkpointComboLastDay(checkpoint.stateJson)
          : mask === "er-stop300"
            ? checkpointStopLastDay(checkpoint.stateJson)
            : checkpoint.lastDay;
    }
  }
  const computedDays =
    computedThroughDay === null
      ? 0
      : days.findIndex((d) => d.date === computedThroughDay) + 1;
  let computedThroughClose: number | null = null;
  let computedThroughBucketS: number | null = null;
  if (computedThroughDay !== null) {
    const [bar] = await db
      .select({ s: schema.bars1d.s, c: schema.bars1d.c })
      .from(schema.bars1d)
      .where(eq(schema.bars1d.tradingDay, computedThroughDay))
      .limit(1);
    computedThroughClose = bar?.c ?? null;
    computedThroughBucketS = bar?.s ?? null;
  }
  return {
    computedThroughDay,
    computedThroughClose,
    computedThroughBucketS,
    computedDays,
    totalDays: days.length,
    firstDay: days[0]?.date ?? null,
    lastDay,
    done: lastDay !== null && computedThroughDay === lastDay,
  };
}

// ---------------------------------------------------------------------------
// 全期回測對照 panel combinations: all 16 rows run through the same
// tick simulator / original file row order / smallest-expiry near
// month as the live daily precompute. Daily rows cover 策略一/二 x
// 無遮罩/ER/ER+CHOP/ER+CHOP+重疊（組合）; 60K/5K rows cover 策略一/二
// x 無遮罩/ER with fixed thresholds from that timeframe's previous
// completed bars (mean of last 4/9/19 closes, close = bucket's last
// tick price) and the ER gate still reading the previous trading
// day's daily ER20. Statistics are closed trades only, realized P&L
// net of 2 pts/side costs, realized max drawdown of the net curve;
// an open trade at the end is reported separately, never counted.
// ---------------------------------------------------------------------------

type PanelTf = "1d" | "60m" | "5m";
/** "er-stop300" = 策略一+ER+停損300 (stats read from its live trades). */
type PanelMask = "none" | MaskMode | "er-stop300";

interface PanelComboDef {
  key: string;
  tf: PanelTf;
  variant: StrategyVariant;
  mask: PanelMask;
}

function panelCombo(tf: PanelTf, variant: StrategyVariant, mask: PanelMask): PanelComboDef {
  return { key: `${tf}-${variant}-${mask}`, tf, variant, mask };
}

const PANEL_COMBOS: PanelComboDef[] = [
  panelCombo("1d", 1, "none"),
  panelCombo("1d", 1, "er"),
  panelCombo("1d", 1, "er-stop300"),
  panelCombo("1d", 1, "er-chop"),
  panelCombo("1d", 1, "combo"),
  panelCombo("1d", 2, "none"),
  panelCombo("1d", 2, "er"),
  panelCombo("1d", 2, "combo"),
  panelCombo("60m", 1, "none"),
  panelCombo("60m", 1, "er"),
  panelCombo("60m", 2, "none"),
  panelCombo("60m", 2, "er"),
  panelCombo("5m", 1, "none"),
  panelCombo("5m", 1, "er"),
  panelCombo("5m", 2, "none"),
  panelCombo("5m", 2, "er"),
];

interface PanelComboStats {
  closed: number;
  wins: number;
  grossPnl: number;
  /** Cumulative realized P&L net of 2 pts/side (4 pts per closed trade). */
  cumNet: number;
  peakNet: number;
  /** Max peak-to-trough drawdown of the net realized curve. */
  maxDrawdown: number;
}

function emptyPanelStats(): PanelComboStats {
  return { closed: 0, wins: 0, grossPnl: 0, cumNet: 0, peakNet: 0, maxDrawdown: 0 };
}

const panelRowSchema = z.object({
  key: z.string(),
  tf: z.enum(["1d", "60m", "5m"]),
  variant: z.union([z.literal(1), z.literal(2)]),
  mask: z.enum(["none", "er", "er-chop", "combo", "er-stop300"]),
  closed: z.number(),
  wins: z.number(),
  winRate: z.number().nullable(),
  grossPnl: z.number(),
  netPnl: z.number(),
  maxDrawdown: z.number(),
  openEntryPrice: z.number().nullable(),
  openEntryDay: z.string().nullable(),
});

const panelProgressSchema = z.object({
  computedThroughDay: z.string().nullable(),
  computedDays: z.number(),
  totalDays: z.number(),
  firstDay: z.string().nullable(),
  lastDay: z.string().nullable(),
  done: z.boolean(),
});
type PanelProgress = z.infer<typeof panelProgressSchema>;

const panelStatsSchema = z.object({
  rows: z.array(panelRowSchema),
  progress: panelProgressSchema,
});
type PanelStats = z.infer<typeof panelStatsSchema>;

/**
 * Panel statistics + progress from the precompute checkpoint JSON.
 * Rows are empty until the panel pass has written its first day; a
 * stale (pre-v5) checkpoint never serves panel rows either. The
 * 策略一+ER+停損300 row is not a separate panel simulator: its
 * statistics are computed from the live combination's stored trades
 * (masked=3, the exact trades the marker/list/equity views show),
 * and panel progress is the earlier of the panel pass and the
 * 停損300 catch-up, so the row is never presented as full-history
 * while it is still catching up.
 */
async function readPanelStats(db: Db): Promise<PanelStats> {
  const days = await db
    .select({ date: schema.catalog.date })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"))
    .orderBy(asc(schema.catalog.date));
  const [checkpoint] = await db
    .select({ stateJson: schema.strategyTickCheckpoint.stateJson })
    .from(schema.strategyTickCheckpoint)
    .where(eq(schema.strategyTickCheckpoint.id, 1))
    .limit(1);
  const lastDay = days[days.length - 1]?.date ?? null;
  let panel: SerializedPanel | null = null;
  let stopLastDay: string | null = null;
  if (checkpoint !== undefined && checkpointVersion(checkpoint.stateJson) >= 5) {
    try {
      const parsed = JSON.parse(checkpoint.stateJson) as SerializedCheckpoint;
      panel = parsed.panel ?? null;
      stopLastDay = parsed.stopLastDay ?? null;
    } catch {
      panel = null;
      stopLastDay = null;
    }
  }
  const panelLastDay = panel?.lastDay ?? null;
  const computedThroughDay =
    panelLastDay === null || stopLastDay === null
      ? null
      : panelLastDay < stopLastDay
        ? panelLastDay
        : stopLastDay;
  const progress: PanelProgress = {
    computedThroughDay,
    computedDays:
      computedThroughDay === null
        ? 0
        : days.findIndex((d) => d.date === computedThroughDay) + 1,
    totalDays: days.length,
    firstDay: days[0]?.date ?? null,
    lastDay,
    done: lastDay !== null && computedThroughDay === lastDay,
  };
  if (panel === null) return { rows: [], progress };
  // 停損300 row statistics from the live combination's stored trades
  // (closed only, net of 2 pts/side, realized drawdown of the net
  // curve — the same caliber as every other panel row).
  const stopStats = emptyPanelStats();
  let stopOpen: { entryPrice: number; entryDay: string } | null = null;
  if (stopLastDay !== null) {
    const stopTrades = await db
      .select()
      .from(schema.strategyTickTrades)
      .where(
        and(
          eq(schema.strategyTickTrades.variant, 1),
          eq(schema.strategyTickTrades.masked, 3),
        ),
      )
      .orderBy(asc(schema.strategyTickTrades.tradeNo));
    for (const t of stopTrades) {
      if (t.exitPrice === null) {
        stopOpen = { entryPrice: t.entryPrice, entryDay: t.entryDay };
        continue;
      }
      const gross = t.exitPrice - t.entryPrice; // long only
      stopStats.closed++;
      if (gross > 0) stopStats.wins++;
      stopStats.grossPnl += gross;
      stopStats.cumNet += gross - 4; // 2 pts/side round-trip cost
      if (stopStats.cumNet > stopStats.peakNet) stopStats.peakNet = stopStats.cumNet;
      if (stopStats.peakNet - stopStats.cumNet > stopStats.maxDrawdown) {
        stopStats.maxDrawdown = stopStats.peakNet - stopStats.cumNet;
      }
    }
  }
  const rows = PANEL_COMBOS.map((def) => {
    if (def.mask === "er-stop300") {
      return {
        key: def.key,
        tf: def.tf,
        variant: def.variant,
        mask: def.mask,
        closed: stopStats.closed,
        wins: stopStats.wins,
        winRate:
          stopStats.closed > 0 ? (stopStats.wins / stopStats.closed) * 100 : null,
        grossPnl: stopStats.grossPnl,
        netPnl: stopStats.cumNet,
        maxDrawdown: stopStats.maxDrawdown,
        openEntryPrice: stopOpen?.entryPrice ?? null,
        openEntryDay: stopOpen?.entryDay ?? null,
      };
    }
    const stats = panel.stats[def.key] ?? emptyPanelStats();
    const sim = panel.sims[def.key];
    const open =
      sim === undefined
        ? null
        : "base" in sim
          ? sim.base.open
          : sim.open;
    return {
      key: def.key,
      tf: def.tf,
      variant: def.variant,
      mask: def.mask,
      closed: stats.closed,
      wins: stats.wins,
      winRate: stats.closed > 0 ? (stats.wins / stats.closed) * 100 : null,
      grossPnl: stats.grossPnl,
      netPnl: stats.cumNet,
      maxDrawdown: stats.maxDrawdown,
      openEntryPrice: open?.entryPrice ?? null,
      openEntryDay: open?.entryDay ?? null,
    };
  });
  return { rows, progress };
}

// Read-only cross-up statistics (getcrossupstats): full-history 5m
// bars scanned as one continuous sequence in crossup.ts, with
// session-forced breakdowns (day/night session boundaries force a
// breakdown; signals never cross a session), plus the same-caliber
// 60m duration distribution (duration60m) over bars_60m and the
// previous-60m entry filter (filter60m, aligned by bucket key s)
// and previous-60m strata (prev60mStrata, same alignment), the
// MINMA variant of the filter (filter60mMinma), the band split
// (filter60mBands), the 60m next-bar break probability under
// three candidate calibers (nextBarBreak60m), and the 60m
// cross-up strategy backtest with MA10 exit and fixed-stop
// variants A/B/C (strategy60mMa10Exit), the variant A robustness
// breakdown (strategy60mMa10ExitRobustness), and the
// close-confirmed-stop variants B2/A2
// (strategy60mMa10ExitCloseStop), and the variant A true
// re-runs under night-only entry and/or session-end forced
// exit (strategy60mMa10ExitVariants), and the points P&L of
// variant A and the nightOnly re-run over their identical
// trades (strategy60mMa10ExitPoints), and the points-first
// robustness breakdown of the nightOnly re-run over its
// identical trades (strategy60mMa10ExitNightOnlyRobustness:
// eras / years / concentration / gap-through-stop / drawdown
// pain / longest losing streaks), and the daily-bar variant A
// over bars_1d (strategy1dMa10Exit: same rules as the 60m
// variant A on daily MA5/MA10/MA20, no session split), and the
// same-capital comparison of that daily strategy against buy &
// hold (capitalComparison: 1x-notional equity curves from 100,
// cost A 4 points/entry and cost B 0.03% deducted on the entry
// day, buy & hold at no cost, plus a drawdown-matched leveraged
// cost-A curve found by bisection), and the daily variant A
// plus symmetric short side (strategy1dLongShort: pure long /
// pure short mirror / combined single state machine over
// bars_1d, signed gain% and points net of 4 points per trade,
// same-capital 1x-notional curves at cost 4/entry, pure-short
// era split, blocked-signal counts and combined differences),
// and the daily exit-line sweep + split exits (dailyExitSweep:
// seven true re-runs of daily variant A over bars_1d — exit
// below MA5/MA10/MA20/MAXMA/MINMA plus split MA10->MA20 and
// MA10->MINMA — closed trades only, open-at-end reported
// separately, MA10 baseline reconciled through 2026-12-14),
// and the previous-60m lower-wick support test
// (prev60mLowerWickSupport: each deduplicated bars_60m bar is
// an episode, the previous bar's lower-wick band
// [prevLow, min(prevOpen, prevClose)] with L > 0 is tested on
// the episode's bars_5m window [start, start+60m) as
// untouched / touched-held / broken, with touch-close entry
// executable exits at the window-end close or on a prevLow
// stop net of 4 points, a control band shifted down one L,
// wick-length / era / same-vs-cross-session groups, duplicate
// timestamp removal keeping the first bar, and spot checks).
// The handler only SELECTs bars_5m, bars_60m and bars_1d; it
// writes nothing and
// does not touch the strategy tables or checkpoint.
const nullableNumber = z.number().nullable();
const barTimeSchema = z.object({
  epochSec: z.number(),
  taipei: z.string(),
});
const binShareSchema = z.object({
  label: z.string(),
  count: z.number(),
  share: z.number(),
  sharePct: z.number(),
});
const thresholdShareSchema = z.object({
  count: z.number(),
  share: z.number(),
  sharePct: z.number(),
});
const breakdownKindSchema = z.enum(["trueBreakdown", "forcedBreakdown"]);
const extremeEventSchema = z.object({
  signalIndex: z.number(),
  signalTime: barTimeSchema,
  signalClose: z.number(),
  endKind: breakdownKindSchema,
  endTime: barTimeSchema.nullable(),
  rangeEndTime: barTimeSchema,
  durationBars: z.number(),
  rangeHigh: z.number(),
  gainPct: z.number(),
});
const sessionSizeStatsSchema = z.object({
  min: nullableNumber,
  median: nullableNumber,
  max: nullableNumber,
});
const trailingExitReasonsSchema = z.object({
  trailingStop: thresholdShareSchema,
  maxmaBreak: thresholdShareSchema.nullable(),
  sessionForced: thresholdShareSchema,
});
const trailingExitDistanceSchema = z.object({
  distancePct: z.number(),
  count: z.number(),
  gainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    p10: nullableNumber,
    p90: nullableNumber,
    min: nullableNumber,
    max: nullableNumber,
    positive: thresholdShareSchema,
    atLeast0_5Pct: thresholdShareSchema,
    netMeanAfterCostPct: nullableNumber,
  }),
  meanHoldingBars: nullableNumber,
  exitReasons: trailingExitReasonsSchema,
  bins: z.array(binShareSchema),
});
const sessionValidationSchema = z.object({
  sessionCount: z.number(),
  daySessionCount: z.number(),
  nightSessionCount: z.number(),
  anomalySessionCount: z.number(),
  barsPerSession: sessionSizeStatsSchema,
  dayBarsPerSession: sessionSizeStatsSchema,
  nightBarsPerSession: sessionSizeStatsSchema,
  anomalyBarCount: z.number(),
  anomalyTimeRange: z
    .object({ first: barTimeSchema, last: barTimeSchema })
    .nullable(),
  duplicateSessionCopies: z.number(),
  classification: z.string(),
});
const durationExactSchema = z.object({
  total: z.number(),
  maxDurationBars: nullableNumber,
  rows: z.array(
    z.object({
      durationBars: z.number(),
      count: z.number(),
      share: z.number(),
      sharePct: z.number(),
      cumulativeCount: z.number(),
      cumulativeShare: z.number(),
      cumulativeSharePct: z.number(),
    }),
  ),
});
const durationBarsSchema = z.object({
  mean: nullableNumber,
  median: nullableNumber,
  p25: nullableNumber,
  p75: nullableNumber,
  p90: nullableNumber,
  max: nullableNumber,
  bins: z.array(binShareSchema),
});
const filter60mGroupSchema = z.object({
  count: z.number(),
  shareOfOriginalSignals: thresholdShareSchema,
  trueBreakdowns: z.number(),
  trueBreakdownShare: thresholdShareSchema,
  forcedBreakdowns: z.number(),
  forcedBreakdownShare: thresholdShareSchema,
  durationBars: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    p25: nullableNumber,
    p75: nullableNumber,
    p90: nullableNumber,
    max: nullableNumber,
    distribution: z.array(
      z.object({
        label: z.string(),
        durationBars: nullableNumber,
        count: z.number(),
        share: z.number(),
        sharePct: z.number(),
        cumulativeCount: z.number(),
        cumulativeShare: z.number(),
        cumulativeSharePct: z.number(),
      }),
    ),
  }),
  rangeGainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    p75: nullableNumber,
    p90: nullableNumber,
    atLeast0_5Pct: thresholdShareSchema,
    atLeast1Pct: thresholdShareSchema,
  }),
  exitCloseGainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    p25: nullableNumber,
    p75: nullableNumber,
    p90: nullableNumber,
    positive: thresholdShareSchema,
    atLeast0_5Pct: thresholdShareSchema,
  }),
});
const prev60mStratumSchema = z.object({
  count: z.number(),
  shareOfClassifiedPct: z.number(),
  shareOfTotalPct: z.number(),
  durationMean: nullableNumber,
  durationMedian: nullableNumber,
  oneBarPct: z.number(),
  maxGainMeanPct: nullableNumber,
  maxGainMedianPct: nullableNumber,
  maxGainGe05Pct: z.number(),
  exitCloseGainMeanPct: nullableNumber,
  exitCloseGainMedianPct: nullableNumber,
  exitClosePositivePct: z.number(),
  exitCloseGe05Pct: z.number(),
  netMeanPct: nullableNumber,
});
const prev60mStrataSchema = z.object({
  totalSignals: z.number(),
  warmupExcluded: z.number(),
  classified: z.number(),
  overallClassified: prev60mStratumSchema,
  zones: z.object({
    belowMin: prev60mStratumSchema,
    inBand: prev60mStratumSchema,
    aboveMax: prev60mStratumSchema,
  }),
  distanceBins: z.array(
    prev60mStratumSchema.extend({
      key: z.string(),
      label: z.string(),
      definition: z.string(),
    }),
  ),
  reconciliation: z.object({
    zoneTotal: z.number(),
    zoneTotalMatchesClassified: z.boolean(),
    distanceBinTotal: z.number(),
    distanceBinTotalMatchesClassified: z.boolean(),
    aboveMaxCount: z.number(),
    filter60mRetainedCount: z.number(),
    aboveMaxMatchesFilter60mRetained: z.boolean(),
    belowMinPlusInBandCount: z.number(),
    filter60mFilteredOutCount: z.number(),
    belowMinPlusInBandMatchesFilter60mFilteredOut: z.boolean(),
    positiveDistanceBinsCount: z.number(),
    positiveDistanceBinsMatchAboveMax: z.boolean(),
    classifiedPlusWarmupExcluded: z.number(),
    totalSignals: z.number(),
    classifiedPlusWarmupMatchesTotalSignals: z.boolean(),
  }),
  notes: z.string(),
});
const filter60mMinmaGroupSchema = filter60mGroupSchema.extend({
  exitCloseGainPct: filter60mGroupSchema.shape.exitCloseGainPct.extend({
    netMeanPct: nullableNumber,
  }),
});
const filter60mMinmaSchema = z.object({
  originalSignals: z.number(),
  retained: filter60mMinmaGroupSchema,
  filteredOut: filter60mMinmaGroupSchema,
  warmupExcludedCount: z.number(),
  warmupExcludedShare: thresholdShareSchema,
  notRetainedCount: z.number(),
  notes: z.string(),
});
const filter60mBandsSchema = z.object({
  totalSignals: z.number(),
  classified: z.number(),
  warmupExcludedCount: z.number(),
  aboveMax: prev60mStratumSchema,
  betweenMinMax: prev60mStratumSchema,
  belowOrEqualMin: prev60mStratumSchema,
  reconciliation: z.object({
    bandTotal: z.number(),
    bandTotalMatchesClassified: z.boolean(),
    aboveMaxCount: z.number(),
    filter60mRetainedCount: z.number(),
    aboveMaxMatchesFilter60mRetained: z.boolean(),
    aboveMaxPlusBetweenCount: z.number(),
    filter60mMinmaRetainedCount: z.number(),
    aboveMaxPlusBetweenMatchesFilter60mMinmaRetained: z.boolean(),
    belowOrEqualMinCount: z.number(),
    filter60mMinmaFilteredOutCount: z.number(),
    belowOrEqualMinMatchesFilter60mMinmaFilteredOut: z.boolean(),
    classifiedPlusWarmupExcluded: z.number(),
    totalSignals: z.number(),
    classifiedPlusWarmupMatchesTotalSignals: z.boolean(),
  }),
  notes: z.string(),
});
const nextBarBreak60mGroupSchema = z.object({
  totalCandidates: z.number(),
  denominator: z.number(),
  nextBarBreak: thresholdShareSchema,
  nextBarNoBreak: thresholdShareSchema,
  excludedSessionEndCount: z.number(),
});
const nextBarBreak60mSchema = z.object({
  crossUpSignal: nextBarBreak60mGroupSchema.extend({
    durationOne: z.object({
      total: z.number(),
      trueBreakdownCount: z.number(),
      forcedSessionEndCount: z.number(),
    }),
  }),
  allAboveMaxma: nextBarBreak60mGroupSchema,
  consecutiveAboveMaxma: nextBarBreak60mGroupSchema,
  notes: z.string(),
});
const strategy60mMa10ExitSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
  }),
  costPct: z.number(),
  variants: z.array(
    z.object({
      variant: z.enum(["A", "B", "C"]),
      label: z.string(),
      stopBasis: z.enum(["entryMinMa", "entryMaxMa", "none"]),
      trades: z.number(),
      winRate: thresholdShareSchema,
      lossCount: z.number(),
      zeroCount: z.number(),
      gainPct: z.object({
        mean: nullableNumber,
        median: nullableNumber,
        p10: nullableNumber,
        p90: nullableNumber,
        sumPctPoints: z.number(),
        netMeanAfterCostPct: nullableNumber,
        netSumAfterCostPctPoints: z.number(),
        min: nullableNumber,
        max: nullableNumber,
        meanWinPct: nullableNumber,
        meanLossPct: nullableNumber,
        maxDrawdownPctPoints: nullableNumber,
      }),
      holdingBars: z.object({
        mean: nullableNumber,
        median: nullableNumber,
      }),
      exitReasons: z.object({
        stopLoss: thresholdShareSchema.nullable(),
        ma10Exit: thresholdShareSchema,
        endOfData: thresholdShareSchema,
      }),
      openAtEndCount: z.number(),
      stopDistancePct: z
        .object({
          mean: nullableNumber,
          median: nullableNumber,
        })
        .nullable(),
    }),
  ),
  notes: z.string(),
});
const robustnessGroupSchema = z.object({
  trades: z.number(),
  winRate: thresholdShareSchema,
  grossMeanPct: nullableNumber,
  netMeanAfterCostPct: nullableNumber,
  grossSumPctPoints: z.number(),
  maxDrawdownPctPoints: nullableNumber,
});
const robustnessTradeDetailSchema = z.object({
  entryTime: barTimeSchema,
  exitTime: barTimeSchema,
  entryPrice: z.number(),
  exitPrice: z.number(),
  gainPct: z.number(),
  exitReason: z.enum(["stopLoss", "ma10Exit", "endOfData"]),
});
const strategy60mMa10ExitRobustnessSchema = z.object({
  variant: z.literal("A"),
  label: z.string(),
  costPct: z.number(),
  overall: robustnessGroupSchema,
  eras: z.array(
    robustnessGroupSchema.extend({
      label: z.string(),
      startYear: z.number(),
      endYear: z.number(),
    }),
  ),
  years: z.array(
    robustnessGroupSchema.extend({
      year: z.number(),
      netMeanNegative: z.boolean(),
    }),
  ),
  negativeNetYears: z.array(z.number()),
  concentration: z.object({
    grossSumPctPoints: z.number(),
    top10: z.object({
      count: z.number(),
      sumPctPoints: z.number(),
      shareOfGrossSumPct: nullableNumber,
      trades: z.array(robustnessTradeDetailSchema),
    }),
    top20: z.object({
      count: z.number(),
      sumPctPoints: z.number(),
      shareOfGrossSumPct: nullableNumber,
      trades: z.array(robustnessTradeDetailSchema),
    }),
    exTop10: robustnessGroupSchema,
    exTop20: robustnessGroupSchema,
  }),
  gapThroughStop: z.object({
    stopLossTrades: z.number(),
    gap: z.object({
      count: z.number(),
      shareOfStopLoss: thresholdShareSchema,
      shareOfAllTrades: thresholdShareSchema,
      meanGainPct: nullableNumber,
      sumPctPoints: z.number(),
      worstTrades: z.array(
        robustnessTradeDetailSchema.extend({
          stopPrice: z.number(),
          exitOpen: z.number(),
          gapBelowStopPct: z.number(),
        }),
      ),
    }),
    nonGapStop: z.object({
      count: z.number(),
      shareOfStopLoss: thresholdShareSchema,
      meanGainPct: nullableNumber,
      sumPctPoints: z.number(),
    }),
  }),
  entrySession: z.object({
    day: robustnessGroupSchema,
    night: robustnessGroupSchema,
    anomaly: robustnessGroupSchema,
  }),
  costSensitivity: z.object({
    breakEvenCostPct: nullableNumber,
    rows: z.array(
      z.object({
        costPct: z.number(),
        netMeanPct: nullableNumber,
        netSumPctPoints: z.number(),
      }),
    ),
  }),
  reconciliation: z.object({
    totalTrades: z.number(),
    grossSumPctPoints: z.number(),
    eraTrades: z.number(),
    eraGrossSumPctPoints: z.number(),
    outsideEraTrades: z.number(),
    erasMatchTotal: z.boolean(),
    yearTrades: z.number(),
    yearGrossSumPctPoints: z.number(),
    outsideYearRangeTrades: z.number(),
    yearsMatchTotal: z.boolean(),
    entrySessionTrades: z.number(),
    entrySessionGrossSumPctPoints: z.number(),
    entrySessionMatchesTotal: z.boolean(),
  }),
  notes: z.string(),
});
const strategy60mMa10ExitCloseStopSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
  }),
  costPct: z.number(),
  variants: z.array(
    z.object({
      variant: z.enum(["B2", "A2"]),
      label: z.string(),
      stopBasis: z.enum(["entryMinMa", "entryMaxMa", "none"]),
      trades: z.number(),
      winRate: thresholdShareSchema,
      lossCount: z.number(),
      zeroCount: z.number(),
      gainPct: z.object({
        mean: nullableNumber,
        median: nullableNumber,
        p10: nullableNumber,
        p90: nullableNumber,
        sumPctPoints: z.number(),
        netMeanAfterCostPct: nullableNumber,
        netSumAfterCostPctPoints: z.number(),
        min: nullableNumber,
        max: nullableNumber,
        meanWinPct: nullableNumber,
        meanLossPct: nullableNumber,
        maxDrawdownPctPoints: nullableNumber,
      }),
      holdingBars: z.object({
        mean: nullableNumber,
        median: nullableNumber,
      }),
      exitReasons: z.object({
        stopLoss: thresholdShareSchema.nullable(),
        ma10Exit: thresholdShareSchema,
        endOfData: thresholdShareSchema,
      }),
      openAtEndCount: z.number(),
      stopDistancePct: z
        .object({
          mean: nullableNumber,
          median: nullableNumber,
        })
        .nullable(),
    }),
  ),
  notes: z.string(),
});
const strategy60mVariantRunSchema = z.object({
  variant: z.enum([
    "baselineA",
    "nightOnly",
    "sessionEndExit",
    "nightOnlySessionEnd",
  ]),
  label: z.string(),
  nightOnly: z.boolean(),
  sessionEndExit: z.boolean(),
  trades: z.number(),
  winRate: thresholdShareSchema,
  winCount: z.number(),
  lossCount: z.number(),
  zeroCount: z.number(),
  gainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    p10: nullableNumber,
    p90: nullableNumber,
    sumPctPoints: z.number(),
    netMeanAfterCostPct: nullableNumber,
    netSumAfterCostPctPoints: z.number(),
    min: nullableNumber,
    max: nullableNumber,
    meanWinPct: nullableNumber,
    meanLossPct: nullableNumber,
    maxDrawdownPctPoints: nullableNumber,
  }),
  holdingBars: z.object({
    mean: nullableNumber,
    median: nullableNumber,
  }),
  exitReasons: z.object({
    stopLoss: thresholdShareSchema,
    ma10Exit: thresholdShareSchema,
    sessionEnd: thresholdShareSchema,
    endOfData: thresholdShareSchema,
  }),
  openAtEndCount: z.number(),
  entrySession: z.object({
    day: thresholdShareSchema,
    night: thresholdShareSchema,
    anomaly: thresholdShareSchema,
  }),
  gapThroughStop: z.object({
    count: z.number(),
    shareOfStopLoss: thresholdShareSchema,
    shareOfAllTrades: thresholdShareSchema,
    meanGainPct: nullableNumber,
    sumPctPoints: z.number(),
  }),
  skippedLastBarSignals: z.number(),
  ignoredDaySignals: z.number(),
  daySignalsWhileHolding: z.number(),
  lastBarSignalsWhileHolding: z.number(),
  stopDistancePct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
  }),
  reconciliation: z.object({
    exitReasonsTotal: z.number(),
    exitReasonsMatchTrades: z.boolean(),
    winLossZeroTotal: z.number(),
    winLossZeroMatchTrades: z.boolean(),
    grossSumPctPoints: z.number(),
    grossMeanTimesTrades: z.number(),
    grossSumMatchesMeanTimesTrades: z.boolean(),
    netSumPctPoints: z.number(),
    grossSumMinusCostTimesTrades: z.number(),
    netSumMatchesGrossMinusCost: z.boolean(),
    entrySessionTotal: z.number(),
    entrySessionMatchesTrades: z.boolean(),
  }),
});
const strategy60mMa10ExitVariantsSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
  }),
  costPct: z.number(),
  baselineA: strategy60mVariantRunSchema,
  nightOnly: strategy60mVariantRunSchema,
  sessionEndExit: strategy60mVariantRunSchema,
  nightOnlySessionEnd: strategy60mVariantRunSchema,
  reconciliation: z.object({
    baselineMatchesExistingVariantA: z.boolean(),
    baselineTrades: z.number(),
    existingVariantATrades: z.number(),
    baselineGrossSumPctPoints: z.number(),
    existingVariantAGrossSumPctPoints: z.number(),
    baselineWinCount: z.number(),
    existingVariantAWinCount: z.number(),
  }),
  notes: z.string(),
});
const strategy60mPointsRunSchema = z.object({
  variant: z.enum(["A", "nightOnly"]),
  label: z.string(),
  trades: z.number(),
  grossSumPctPoints: z.number(),
  points: z.object({
    grossSum: z.number(),
    grossMean: nullableNumber,
    grossMedian: nullableNumber,
    netSumAfter4PointsCost: z.number(),
    netMeanAfter4PointsCost: nullableNumber,
    costPctPointsSum: z.number(),
    netSumAfterCostPctPoints: z.number(),
    netMeanAfterCostPctPoints: nullableNumber,
    maxDrawdownGross: nullableNumber,
    maxDrawdownNetAfter4PointsCost: nullableNumber,
    maxWin: nullableNumber,
    maxLoss: nullableNumber,
    winCount: z.number(),
    lossCount: z.number(),
    zeroCount: z.number(),
    meanWin: nullableNumber,
    meanLoss: nullableNumber,
  }),
});
const strategy60mMa10ExitPointsSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
  }),
  costPointsPerSide: z.number(),
  costPointsPerTrade: z.number(),
  costPct: z.number(),
  variantA: strategy60mPointsRunSchema,
  nightOnly: strategy60mPointsRunSchema,
  reconciliation: z.object({
    variantATrades: z.number(),
    existingVariantATrades: z.number(),
    variantATradesMatch: z.boolean(),
    variantAGrossSumPctPoints: z.number(),
    existingVariantAGrossSumPctPoints: z.number(),
    variantAGrossSumPctMatches: z.boolean(),
    nightOnlyTrades: z.number(),
    existingNightOnlyTrades: z.number(),
    nightOnlyTradesMatch: z.boolean(),
    nightOnlyGrossSumPctPoints: z.number(),
    existingNightOnlyGrossSumPctPoints: z.number(),
    nightOnlyGrossSumPctMatches: z.boolean(),
  }),
  notes: z.string(),
});
const nightOnlyRobustnessGroupSchema = z.object({
  trades: z.number(),
  winCount: z.number(),
  lossCount: z.number(),
  zeroCount: z.number(),
  winRate: thresholdShareSchema,
  grossSumPoints: z.number(),
  grossMeanPoints: nullableNumber,
  netSumPoints: z.number(),
  netMeanPoints: nullableNumber,
  grossSumPctPoints: z.number(),
  netSumPctPoints: z.number(),
});
const nightOnlyRobustnessTradeDetailSchema = z.object({
  entryTime: barTimeSchema,
  exitTime: barTimeSchema,
  entryPrice: z.number(),
  exitPrice: z.number(),
  grossPoints: z.number(),
  netPoints: z.number(),
  gainPct: z.number(),
  exitReason: z.enum(["stopLoss", "ma10Exit", "sessionEnd", "endOfData"]),
});
const nightOnlyRobustnessTopSliceSchema = z.object({
  count: z.number(),
  sumPoints: z.number(),
  shareOfGrossSumPct: nullableNumber,
  trades: z.array(nightOnlyRobustnessTradeDetailSchema),
});
const nightOnlyRobustnessTopSlicePctSchema = z.object({
  count: z.number(),
  sumPctPoints: z.number(),
  shareOfGrossSumPct: nullableNumber,
  trades: z.array(nightOnlyRobustnessTradeDetailSchema),
});
const nightOnlyRobustnessEntryLevelSchema = z.object({
  trades: z.number(),
  meanEntryPrice: nullableNumber,
});
const nightOnlyRobustnessLosingStreakSchema = z.object({
  count: z.number(),
  startTradeNo: nullableNumber,
  endTradeNo: nullableNumber,
  startEntryTime: barTimeSchema.nullable(),
  startExitTime: barTimeSchema.nullable(),
  endEntryTime: barTimeSchema.nullable(),
  endExitTime: barTimeSchema.nullable(),
  grossSumPoints: z.number(),
  netSumPoints: z.number(),
});
const strategy60mMa10ExitNightOnlyRobustnessSchema = z.object({
  variant: z.literal("nightOnly"),
  label: z.string(),
  coverage: z.object({
    barCount: z.number(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
  }),
  costPointsPerTrade: z.number(),
  costPct: z.number(),
  overall: nightOnlyRobustnessGroupSchema.extend({
    maxDrawdownGrossPoints: nullableNumber,
    maxDrawdownNetPoints: nullableNumber,
    maxDrawdownPctPoints: nullableNumber,
  }),
  eras: z.array(
    nightOnlyRobustnessGroupSchema.extend({
      label: z.string(),
      startYear: z.number(),
      endYear: z.number(),
    }),
  ),
  years: z.array(
    nightOnlyRobustnessGroupSchema.extend({
      year: z.number(),
      netNegative: z.boolean(),
    }),
  ),
  negativeNetYears: z.array(z.number()),
  worstYear: z
    .object({
      year: z.number(),
      trades: z.number(),
      netSumPoints: z.number(),
    })
    .nullable(),
  bestYear: z
    .object({
      year: z.number(),
      trades: z.number(),
      netSumPoints: z.number(),
    })
    .nullable(),
  concentration: z.object({
    grossSumPoints: z.number(),
    top5: nightOnlyRobustnessTopSliceSchema,
    top10: nightOnlyRobustnessTopSliceSchema,
    top20: nightOnlyRobustnessTopSliceSchema,
    exTop10: z.object({
      trades: z.number(),
      grossSumPoints: z.number(),
      netSumPoints: z.number(),
      netMeanPoints: nullableNumber,
      netTurnsNegative: z.boolean(),
    }),
  }),
  concentrationPct: z.object({
    grossSumPctPoints: z.number(),
    top5: nightOnlyRobustnessTopSlicePctSchema,
    top10: nightOnlyRobustnessTopSlicePctSchema,
    top20: nightOnlyRobustnessTopSlicePctSchema,
    pointsRankedTop10: nightOnlyRobustnessTopSlicePctSchema,
    exTop10Pct: z.object({
      trades: z.number(),
      grossSumPctPoints: z.number(),
      netSumPctPoints: z.number(),
      netMeanPct: nullableNumber,
      netTurnsNegative: z.boolean(),
    }),
  }),
  entryPriceLevel: z.object({
    overall: nightOnlyRobustnessEntryLevelSchema,
    pooled2017_2019: nightOnlyRobustnessEntryLevelSchema,
    year2026: nightOnlyRobustnessEntryLevelSchema,
    ratio2026ToOverall: nullableNumber,
    ratio2026To2017_2019: nullableNumber,
  }),
  year2026Divergence: z.object({
    trades: z.number(),
    grossSumPctPoints: z.number(),
    netSumPctPoints: z.number(),
    grossSumPoints: z.number(),
    netSumPoints: z.number(),
    meanEntryPrice: nullableNumber,
    effectiveEntryLevel2026: nullableNumber,
    counterfactualGrossPointsAt2017_2019Level: nullableNumber,
    counterfactualNetPointsAt2017_2019Level: nullableNumber,
    effectiveEntryLevelOverall: nullableNumber,
  }),
  gapThroughStop: z.object({
    stopLossTrades: z.number(),
    count: z.number(),
    shareOfStopLoss: thresholdShareSchema,
    shareOfAllTrades: thresholdShareSchema,
    sumPoints: z.number(),
    meanPoints: nullableNumber,
    sumPctPoints: z.number(),
    meanGainPct: nullableNumber,
  }),
  drawdown: z.object({
    maxDrawdownNetPoints: nullableNumber,
    peak: z
      .object({
        value: z.number(),
        isStart: z.boolean(),
        tradeNo: z.number(),
        time: barTimeSchema.nullable(),
      })
      .nullable(),
    trough: z
      .object({
        value: z.number(),
        tradeNo: z.number(),
        time: barTimeSchema,
      })
      .nullable(),
    peakToTroughDays: nullableNumber,
    tradesPeakToTrough: nullableNumber,
    recovery: z.object({
      recovered: z.boolean(),
      time: barTimeSchema.nullable(),
      tradeNo: nullableNumber,
      underwaterDays: nullableNumber,
      finalCumulativeNetPoints: z.number(),
      shortfallFromPeakPoints: nullableNumber,
    }),
  }),
  longestLosingStreak: z.object({
    net: nightOnlyRobustnessLosingStreakSchema,
    gross: nightOnlyRobustnessLosingStreakSchema,
  }),
  reconciliation: z.object({
    totalTrades: z.number(),
    grossSumPoints: z.number(),
    netSumPoints: z.number(),
    eraTrades: z.number(),
    eraGrossSumPoints: z.number(),
    eraNetSumPoints: z.number(),
    outsideEraTrades: z.number(),
    erasMatchTotal: z.boolean(),
    yearTrades: z.number(),
    yearGrossSumPoints: z.number(),
    yearNetSumPoints: z.number(),
    outsideYearRangeTrades: z.number(),
    yearsMatchTotal: z.boolean(),
    existingNightOnlyTrades: z.number(),
    tradesMatchExistingNightOnly: z.boolean(),
    existingNightOnlyWinCount: z.number(),
    winCountMatchesExistingNightOnly: z.boolean(),
    existingNightOnlyGrossSumPctPoints: z.number(),
    grossSumPctMatchesExistingNightOnly: z.boolean(),
    existingNightOnlyGapCount: z.number(),
    gapCountMatchesExistingNightOnly: z.boolean(),
    existingNightOnlyGapSumPctPoints: z.number(),
    gapSumPctMatchesExistingNightOnly: z.boolean(),
    existingPointsGrossSumPoints: z.number(),
    grossSumPointsMatchesExistingPoints: z.boolean(),
    existingPointsNetSumPoints: z.number(),
    netSumPointsMatchesExistingPoints: z.boolean(),
    existingPointsMaxDrawdownNetPoints: nullableNumber,
    maxDrawdownNetMatchesExistingPoints: z.boolean(),
  }),
  notes: z.string(),
});
const strategy1dMa10ExitSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
  }),
  costPct: z.number(),
  costPointsPerTrade: z.number(),
  trades: z.number(),
  winRate: thresholdShareSchema,
  winCount: z.number(),
  lossCount: z.number(),
  zeroCount: z.number(),
  gainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    p10: nullableNumber,
    p90: nullableNumber,
    sumPctPoints: z.number(),
    netMeanAfterCostPct: nullableNumber,
    netSumAfterCostPctPoints: z.number(),
    min: nullableNumber,
    max: nullableNumber,
    meanWinPct: nullableNumber,
    meanLossPct: nullableNumber,
    maxDrawdownPctPoints: nullableNumber,
    maxDrawdownNetPctPoints: nullableNumber,
  }),
  points: z.object({
    grossSum: z.number(),
    netSumAfter4PointsCost: z.number(),
    grossMean: nullableNumber,
    netMeanAfter4PointsCost: nullableNumber,
    grossMedian: nullableNumber,
    maxDrawdownGross: nullableNumber,
    maxDrawdownNetAfter4PointsCost: nullableNumber,
    maxWin: nullableNumber,
    maxLoss: nullableNumber,
    meanWin: nullableNumber,
    meanLoss: nullableNumber,
  }),
  holdingBars: z.object({
    mean: nullableNumber,
    median: nullableNumber,
  }),
  exitReasons: z.object({
    stopLoss: thresholdShareSchema,
    ma10Exit: thresholdShareSchema,
    endOfData: thresholdShareSchema,
  }),
  openAtEndCount: z.number(),
  stopDistancePct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
  }),
  notes: z.string(),
});
const capitalCurveMetricsSchema = z.object({
  label: z.string(),
  costBasis: z.string(),
  startingCapital: z.number(),
  returnCount: z.number(),
  finalCapital: nullableNumber,
  finalMultiple: nullableNumber,
  totalReturnPct: nullableNumber,
  cagrPct: nullableNumber,
  maxDrawdownPct: nullableNumber,
  maxDrawdownPeakDate: z.string().nullable(),
  maxDrawdownTroughDate: z.string().nullable(),
  maxDrawdownPeakCapital: nullableNumber,
  maxDrawdownTroughCapital: nullableNumber,
  dailyReturnMeanPct: nullableNumber,
  dailyReturnStdDevPct: nullableNumber,
  annualizedVolatilityPct: nullableNumber,
  sharpe: nullableNumber,
  calmar: nullableNumber,
  worstDailyReturnPct: nullableNumber,
  worstDailyReturnDate: z.string().nullable(),
  bestDailyReturnPct: nullableNumber,
  bestDailyReturnDate: z.string().nullable(),
  exposedReturnDays: z.number(),
  exposureSharePct: nullableNumber,
});
const capitalComparisonSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstDate: z.string().nullable(),
    lastDate: z.string().nullable(),
    firstClose: nullableNumber,
    lastClose: nullableNumber,
    calendarDays: nullableNumber,
    years: nullableNumber,
    returnCount: z.number(),
  }),
  reconciliation: z.object({
    trades: z.number(),
    grossPoints: z.number(),
    costPointsPerTrade: z.number(),
    totalCostPoints: z.number(),
    netPoints: z.number(),
    exitReasons: z.object({
      stopLoss: z.number(),
      ma10Exit: z.number(),
      endOfData: z.number(),
    }),
    openAtEndCount: z.number(),
    includesOpenAtEndInTrades: z.boolean(),
    meanHoldingBars: nullableNumber,
    meanHoldingBarsInclusive: nullableNumber,
    exposedReturnDays: z.number(),
    exposureSharePct: nullableNumber,
    holdingBarsInclusive: z.number(),
    holdingBarsInclusiveSharePct: nullableNumber,
    buyHoldMultipleCheck: nullableNumber,
    buyHoldMultipleMatchesFinalMultiple: z.boolean(),
  }),
  strategyCostA: capitalCurveMetricsSchema,
  strategyCostB: capitalCurveMetricsSchema,
  buyAndHold: capitalCurveMetricsSchema,
  comparison: z.object({
    sharpeStrategyCostA: nullableNumber,
    sharpeStrategyCostB: nullableNumber,
    sharpeBuyAndHold: nullableNumber,
    sharpeCostARatioToBuyAndHold: nullableNumber,
    sharpeCostADifferenceToBuyAndHold: nullableNumber,
    calmarStrategyCostA: nullableNumber,
    calmarStrategyCostB: nullableNumber,
    calmarBuyAndHold: nullableNumber,
    calmarCostARatioToBuyAndHold: nullableNumber,
    calmarCostADifferenceToBuyAndHold: nullableNumber,
    strategyCostAWinsSharpe: z.boolean().nullable(),
    strategyCostAWinsCalmar: z.boolean().nullable(),
  }),
  leveragedStrategyCostA: z.object({
    leverage: nullableNumber,
    targetMaxDrawdownPct: nullableNumber,
    maxDrawdownDifferencePctPoints: nullableNumber,
    metrics: capitalCurveMetricsSchema.nullable(),
    worstDailyReturnPctUnleveraged: nullableNumber,
    worstDailyReturnDateUnleveraged: z.string().nullable(),
    worstTrade: z
      .object({
        entryDate: z.string(),
        exitDate: z.string(),
        entryPrice: z.number(),
        exitPrice: z.number(),
        stopPrice: nullableNumber,
        exitReason: z.enum(["stopLoss", "ma10Exit", "endOfData"]),
        holdingBars: z.number(),
        unleveragedReturnPct: z.number(),
        leveragedReturnPct: nullableNumber,
      })
      .nullable(),
    minLeveragedTradeReturnPct: nullableNumber,
  }),
  notes: z.string(),
});
const strategy1dLongShortGroupSchema = z.object({
  variant: z.enum(["longOnly", "shortOnly", "combined"]),
  label: z.string(),
  trades: z.number(),
  longTrades: z.number(),
  shortTrades: z.number(),
  winRate: thresholdShareSchema,
  winCount: z.number(),
  lossCount: z.number(),
  zeroCount: z.number(),
  gainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    sumPctPoints: z.number(),
    min: nullableNumber,
    max: nullableNumber,
    meanWinPct: nullableNumber,
    meanLossPct: nullableNumber,
  }),
  points: z.object({
    grossSum: z.number(),
    netSumAfter4PointsCost: z.number(),
    grossMean: nullableNumber,
    netMeanAfter4PointsCost: nullableNumber,
    grossMedian: nullableNumber,
    maxDrawdownGross: nullableNumber,
    maxDrawdownNetAfter4PointsCost: nullableNumber,
    maxWin: nullableNumber,
    maxLoss: nullableNumber,
    meanWin: nullableNumber,
    meanLoss: nullableNumber,
  }),
  holdingBars: z.object({
    mean: nullableNumber,
    median: nullableNumber,
  }),
  exitReasons: z.object({
    stopLoss: thresholdShareSchema,
    ma10Exit: thresholdShareSchema,
    endOfData: thresholdShareSchema,
  }),
  openAtEndCount: z.number(),
  stopDistancePct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
  }),
  blockedSignals: z.object({
    long: z.number(),
    short: z.number(),
    total: z.number(),
  }),
  capital: capitalCurveMetricsSchema,
});
const strategy1dLongShortSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstDate: z.string().nullable(),
    lastDate: z.string().nullable(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
    calendarDays: nullableNumber,
    years: nullableNumber,
    returnCount: z.number(),
  }),
  costPointsPerTrade: z.number(),
  longOnly: strategy1dLongShortGroupSchema,
  shortOnly: strategy1dLongShortGroupSchema,
  combined: strategy1dLongShortGroupSchema,
  combinedVsPure: z.object({
    combinedLongTrades: z.number(),
    pureLongTrades: z.number(),
    longTradeDifference: z.number(),
    combinedShortTrades: z.number(),
    pureShortTrades: z.number(),
    shortTradeDifference: z.number(),
    blockedLongSignals: z.number(),
    blockedShortSignals: z.number(),
    blockedTotalSignals: z.number(),
  }),
  shortOnlyEras: z.array(
    z.object({
      label: z.string(),
      fromYear: z.number(),
      toYear: z.number(),
      trades: z.number(),
      winRate: thresholdShareSchema,
      winCount: z.number(),
      grossSumPoints: z.number(),
      netSumPoints: z.number(),
      netMeanPoints: nullableNumber,
      gainPctMean: nullableNumber,
      gainPctMedian: nullableNumber,
    }),
  ),
  outsideEraShortTrades: z.number(),
  outsideEraShortNetPoints: z.number(),
  combinedVsLongOnly: z.object({
    grossPointsDifference: z.number(),
    netPointsDifference: z.number(),
    sharpeCombined: nullableNumber,
    sharpeLongOnly: nullableNumber,
    sharpeDifference: nullableNumber,
    capitalMaxDrawdownPctCombined: nullableNumber,
    capitalMaxDrawdownPctLongOnly: nullableNumber,
    capitalMaxDrawdownPctDifference: nullableNumber,
    pointsMaxDrawdownNetCombined: nullableNumber,
    pointsMaxDrawdownNetLongOnly: nullableNumber,
    pointsMaxDrawdownNetDifference: nullableNumber,
    finalMultipleCombined: nullableNumber,
    finalMultipleLongOnly: nullableNumber,
    cagrPctDifference: nullableNumber,
  }),
  reconciliation: z.object({
    longOnlyTrades: z.number(),
    strategy1dMa10ExitTrades: z.number(),
    tradesMatch: z.boolean(),
    longOnlyWinCount: z.number(),
    strategy1dMa10ExitWinCount: z.number(),
    winCountMatch: z.boolean(),
    longOnlyGainPctMean: nullableNumber,
    strategy1dMa10ExitGainPctMean: nullableNumber,
    gainPctMeanMatch: z.boolean(),
    longOnlyGrossPoints: z.number(),
    strategy1dMa10ExitGrossPoints: z.number(),
    grossPointsMatch: z.boolean(),
    longOnlyNetPoints: z.number(),
    strategy1dMa10ExitNetPoints: z.number(),
    netPointsMatch: z.boolean(),
    longOnlyPointsMaxDrawdownGross: nullableNumber,
    strategy1dMa10ExitPointsMaxDrawdownGross: nullableNumber,
    pointsMaxDrawdownGrossMatch: z.boolean(),
    eraShortTrades: z.number(),
    eraNetPoints: z.number(),
    shortOnlyNetPoints: z.number(),
    erasMatchShortOnly: z.boolean(),
  }),
  notes: z.string(),
});
const dailyExitSweepOpenPositionSchema = z.object({
  entryDate: z.string(),
  entryPrice: z.number(),
  stopPrice: z.number(),
  lastDate: z.string(),
  lastClose: z.number(),
  remainingFraction: z.number(),
  partialExitDate: z.string().nullable(),
  partialExitPrice: nullableNumber,
  realizedPartialPoints: nullableNumber,
  floatingPoints: z.number(),
  floatingPct: z.number(),
  totalMarkToMarketPoints: z.number(),
});
const dailyExitSweepVariantSchema = z.object({
  key: z.enum([
    "ma5",
    "ma10",
    "ma20",
    "maxma",
    "minma",
    "splitMa10Ma20",
    "splitMa10Minma",
  ]),
  label: z.string(),
  isSplit: z.boolean(),
  firstExitLine: z.string(),
  secondExitLine: z.string().nullable(),
  trades: z.number(),
  winRate: thresholdShareSchema,
  winCount: z.number(),
  lossCount: z.number(),
  zeroCount: z.number(),
  gainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
  }),
  points: z.object({
    grossSum: z.number(),
    netSumAfter4PointsCost: z.number(),
    netSumAfter6PointsCost: nullableNumber,
    grossMean: nullableNumber,
    netMeanAfter4PointsCost: nullableNumber,
    netMeanAfter6PointsCost: nullableNumber,
  }),
  maxDrawdownNetAfter4Points: nullableNumber,
  holdingBars: z.object({
    mean: nullableNumber,
    median: nullableNumber,
  }),
  exitReasons: z.object({
    stopLoss: thresholdShareSchema.nullable(),
    exitLine: thresholdShareSchema.nullable(),
    fullStopLoss: thresholdShareSchema.nullable(),
    partialThenStopLoss: thresholdShareSchema.nullable(),
    bothExitLine: thresholdShareSchema.nullable(),
  }),
  largestTrade: z
    .object({
      grossPoints: z.number(),
      entryDate: z.string(),
      exitDate: z.string(),
      firstExitDate: z.string().nullable(),
      entryPrice: z.number(),
      weightedExitPrice: z.number(),
    })
    .nullable(),
  netSumAfter4ExcludingLargestTrade: z.number(),
  eras: z.array(
    z.object({
      label: z.string(),
      fromYear: z.number(),
      toYear: z.number(),
      trades: z.number(),
      netPointsAfter4: z.number(),
    }),
  ),
  outsideEraTrades: z.number(),
  outsideEraNetPointsAfter4: z.number(),
  giveBack: z.object({
    byHighestClose: z.object({
      meanPoints: nullableNumber,
      meanPct: nullableNumber,
    }),
    byHighestHigh: z.object({
      meanPoints: nullableNumber,
      meanPct: nullableNumber,
    }),
  }),
  openAtEnd: dailyExitSweepOpenPositionSchema.nullable(),
});
const dailyExitSweepSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstDate: z.string().nullable(),
    lastDate: z.string().nullable(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
  }),
  costPointsPerTrade: z.number(),
  splitAlternativeCostPointsPerTrade: z.number(),
  latestBar: z
    .object({
      date: z.string(),
      o: z.number(),
      h: z.number(),
      l: z.number(),
      c: z.number(),
      ma5: nullableNumber,
      ma10: nullableNumber,
      ma20: nullableNumber,
      maxMa: nullableNumber,
      minMa: nullableNumber,
      closeMinusMaxMaPoints: nullableNumber,
      closeMinusMaxMaPct: nullableNumber,
    })
    .nullable(),
  baseline: z.object({
    key: z.literal("ma10"),
    holding: z.boolean(),
    openAtEnd: dailyExitSweepOpenPositionSchema.nullable(),
  }),
  variants: z.array(dailyExitSweepVariantSchema),
  reconciliation: z.object({
    baselineTrades: z.number(),
    baselineGrossPoints: z.number(),
    baselineNetPointsAfter4: z.number(),
    baselineOpenAtEndExcluded: z.number(),
    strategy1dMa10ExitTrades: z.number(),
    strategy1dMa10ExitGrossPoints: z.number(),
    strategy1dMa10ExitNetPointsAfter4: z.number(),
    baselineMinusStrategy1dTrades: z.number(),
    baselineMinusStrategy1dNetPointsAfter4: z.number(),
    dataExtendsBeyond20261214: z.boolean(),
    through20261214: z.object({
      cutoffDate: z.string(),
      barCount: z.number(),
      firstDate: z.string().nullable(),
      lastDate: z.string().nullable(),
      trades: z.number(),
      grossPoints: z.number(),
      netPointsAfter4: z.number(),
      openAtEndExcluded: z.number(),
      expectedTrades: z.number(),
      expectedNetPointsAfter4Rounded: z.number(),
      matchesExpected: z.boolean(),
    }),
  }),
  notes: z.string(),
});
const prev60mLowerWickExecutableSchema = z.object({
  trades: z.number(),
  winCount: z.number(),
  lossCount: z.number(),
  zeroCount: z.number(),
  winRate: thresholdShareSchema,
  grossPoints: z.object({
    mean: nullableNumber,
    total: z.number(),
  }),
  netPoints: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    total: z.number(),
  }),
  netPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    totalPctPoints: z.number(),
  }),
  maxDrawdown: z.object({
    points: nullableNumber,
    peakEpisodeTime: barTimeSchema.nullable(),
    peakIsStart: z.boolean(),
    peakCumulativeNetPoints: nullableNumber,
    troughEpisodeTime: barTimeSchema.nullable(),
    troughCumulativeNetPoints: nullableNumber,
  }),
  stopExit: z
    .object({
      count: z.number(),
      shareOfTrades: thresholdShareSchema,
      gapOpenExitCount: z.number(),
    })
    .nullable(),
});
const prev60mLowerWickEntrySubsetSchema = z.object({
  trades: z.number(),
  shareOfTouched: thresholdShareSchema,
  version2MeanNetPct: nullableNumber,
  version2TotalNetPoints: z.number(),
});
const prev60mLowerWickBandSchema = z.object({
  bandDefinition: z.string(),
  episodes: z.number(),
  classification: z.object({
    aNotTouched: thresholdShareSchema,
    bTouchedHeld: thresholdShareSchema,
    cBroken: thresholdShareSchema,
  }),
  touchedCount: z.number(),
  touchRate: thresholdShareSchema,
  holdRate: thresholdShareSchema,
  gapOpenBelowBandBottom: z.object({
    count: z.number(),
    shareOfEpisodes: thresholdShareSchema,
    classification: z.object({
      aNotTouched: z.number(),
      bTouchedHeld: z.number(),
      cBroken: z.number(),
    }),
  }),
  touchBarOrdinal: z.object({
    count: z.number(),
    mean: nullableNumber,
    median: nullableNumber,
    min: nullableNumber,
    max: nullableNumber,
  }),
  executable: z.object({
    version1WindowEndClose: prev60mLowerWickExecutableSchema,
    version2Stop: prev60mLowerWickExecutableSchema,
    entryBarAlreadyBroken: prev60mLowerWickEntrySubsetSchema,
    entryBarNotBroken: prev60mLowerWickEntrySubsetSchema,
  }),
  concentrationVersion2: z.object({
    largestNetPoints: nullableNumber,
    largestEpisodeTime: barTimeSchema.nullable(),
    largestShareOfTotalNetPct: nullableNumber,
    top10NetPoints: z.number(),
    top10ShareOfTotalNetPct: nullableNumber,
    exTop10Trades: z.number(),
    exTop10TotalNetPoints: z.number(),
    exTop10MeanNetPct: nullableNumber,
  }),
});
const prev60mLowerWickGroupSchema = z.object({
  key: z.string(),
  label: z.string(),
  definition: z.string(),
  episodes: z.number(),
  classification: z.object({
    aNotTouched: z.number(),
    bTouchedHeld: z.number(),
    cBroken: z.number(),
  }),
  touchedCount: z.number(),
  touchRate: thresholdShareSchema,
  holdRate: thresholdShareSchema,
  version1MeanNetPct: nullableNumber,
  version2MeanNetPct: nullableNumber,
  version2TotalNetPoints: z.number(),
});
const prev60mLowerWickCoverageSchema = z.object({
  rawBarCount: z.number(),
  deduplicatedBarCount: z.number(),
  duplicateTimestampGroupCount: z.number(),
  duplicateTimestampExtraCount: z.number(),
  firstBar: barTimeSchema.nullable(),
  lastBar: barTimeSchema.nullable(),
});
const prev60mLowerWickSupportSchema = z.object({
  coverage: z.object({
    bars60m: prev60mLowerWickCoverageSchema,
    bars5m: prev60mLowerWickCoverageSchema,
  }),
  costPointsPerTrade: z.number(),
  exclusions: z.object({
    duplicate60mRemoved: z.number(),
    noPrevious60m: z.number(),
    zeroLengthWick: z.number(),
    negativeLengthWick: z.number(),
    zeroWindowBars: z.number(),
    includedEpisodes: z.number(),
  }),
  windowBarCountDistribution: z.object({
    candidateEpisodes: z.number(),
    exactly12: z.number(),
    fewerThan12: z.number(),
    zero: z.number(),
    moreThan12: z.number(),
    min: nullableNumber,
    max: nullableNumber,
    byCount: z.array(
      z.object({ windowBars: z.number(), count: z.number() }),
    ),
  }),
  main: prev60mLowerWickBandSchema,
  controlShiftedDownOneL: prev60mLowerWickBandSchema,
  comparison: z.object({
    mainMinusControl: z.object({
      touchRatePctPoints: z.number(),
      holdRatePctPoints: z.number(),
      version1MeanNetPctPoints: nullableNumber,
      version2MeanNetPctPoints: nullableNumber,
      version2MeanNetPoints: nullableNumber,
    }),
  }),
  groups: z.object({
    wickLengthPct: z.array(prev60mLowerWickGroupSchema),
    eras: z.array(prev60mLowerWickGroupSchema),
    outsideEraEpisodes: z.number(),
    sessionRelation: z.array(prev60mLowerWickGroupSchema),
  }),
  spotChecks: z.array(
    z.object({
      requestedTime: z.string(),
      expectedBandBottom: z.number(),
      expectedBandTop: z.number(),
      found: z.boolean(),
      included: z.boolean(),
      exclusionReason: z.string().nullable(),
      episodeTime: barTimeSchema.nullable(),
      prev60mTime: barTimeSchema.nullable(),
      prevOpen: nullableNumber,
      prevClose: nullableNumber,
      prevLow: nullableNumber,
      bandBottom: nullableNumber,
      bandTop: nullableNumber,
      wickLength: nullableNumber,
      matchesExpectedBand: z.boolean(),
      windowBarCount: nullableNumber,
      windowMinLow: nullableNumber,
      windowMinLowTime: barTimeSchema.nullable(),
      classification: z
        .enum(["aNotTouched", "bTouchedHeld", "cBroken"])
        .nullable(),
      touchBarTime: barTimeSchema.nullable(),
      touchBarOrdinal: nullableNumber,
      entryPrice: nullableNumber,
      entryBarAlreadyBroken: z.boolean().nullable(),
      version1ExitPrice: nullableNumber,
      version1NetPoints: nullableNumber,
      version2ExitPrice: nullableNumber,
      version2NetPoints: nullableNumber,
      version2StopExit: z.boolean().nullable(),
      version2GapOpenExit: z.boolean().nullable(),
    }),
  ),
  reconciliation: z.object({
    rawBars60m: z.number(),
    duplicate60mRemoved: z.number(),
    deduplicatedBars60m: z.number(),
    noPrevious60m: z.number(),
    zeroOrNegativeLengthWick: z.number(),
    zeroWindowBars: z.number(),
    includedEpisodes: z.number(),
    deduplicatedEquationSum: z.number(),
    deduplicatedMatches: z.boolean(),
    rawEquationSum: z.number(),
    rawMatches: z.boolean(),
    classificationTotal: z.number(),
    classificationMatchesIncluded: z.boolean(),
    controlClassificationTotal: z.number(),
    controlClassificationMatchesIncluded: z.boolean(),
    wickLengthGroupTotal: z.number(),
    wickLengthGroupsMatchIncluded: z.boolean(),
    eraGroupTotal: z.number(),
    eraPlusOutsideMatchesIncluded: z.boolean(),
    sessionGroupTotal: z.number(),
    sessionGroupsMatchIncluded: z.boolean(),
    windowDistributionTotal: z.number(),
    windowDistributionMatchesCandidates: z.boolean(),
  }),
  notes: z.string(),
});
const crossUpStatsSchema = z.object({
  coverage: z.object({
    barCount: z.number(),
    firstBar: barTimeSchema.nullable(),
    lastBar: barTimeSchema.nullable(),
  }),
  sessionValidation: sessionValidationSchema,
  signals: z.number(),
  completedCount: z.number(),
  trueBreakdowns: z.number(),
  forcedBreakdowns: z.number(),
  excludedCrossSessionSignals: z.number(),
  censored: z.number(),
  durationBars: durationBarsSchema,
  gainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    p25: nullableNumber,
    p75: nullableNumber,
    p90: nullableNumber,
    p95: nullableNumber,
    max: nullableNumber,
    bins: z.array(binShareSchema),
    atLeast0_5Pct: thresholdShareSchema,
    atLeast1Pct: thresholdShareSchema,
  }),
  durationGainBins: z.array(
    z.object({
      label: z.string(),
      count: z.number(),
      gainPctMedian: nullableNumber,
      gainPctMean: nullableNumber,
    }),
  ),
  exitCloseGainPct: z.object({
    mean: nullableNumber,
    median: nullableNumber,
    p10: nullableNumber,
    p25: nullableNumber,
    p75: nullableNumber,
    p90: nullableNumber,
    p95: nullableNumber,
    min: nullableNumber,
    max: nullableNumber,
    positive: thresholdShareSchema,
    zero: thresholdShareSchema,
    negative: thresholdShareSchema,
    bins: z.array(binShareSchema),
    atLeast0_5Pct: thresholdShareSchema,
    durationBins: z.array(
      z.object({
        label: z.string(),
        count: z.number(),
        gainPctMedian: nullableNumber,
        gainPctMean: nullableNumber,
        positive: thresholdShareSchema,
      }),
    ),
    byEndKind: z.object({
      trueBreakdown: z.object({
        count: z.number(),
        gainPctMedian: nullableNumber,
        gainPctMean: nullableNumber,
        positive: thresholdShareSchema,
      }),
      forcedBreakdown: z.object({
        count: z.number(),
        gainPctMedian: nullableNumber,
        gainPctMean: nullableNumber,
        positive: thresholdShareSchema,
      }),
    }),
    specificEvent: z.object({
      requestedTime: z.string(),
      isSignal: z.boolean(),
      gainPct: nullableNumber,
      endKind: breakdownKindSchema.nullable(),
      endTime: barTimeSchema.nullable(),
    }),
  }),
  delayedEntry: z.object({
    originalSignals: z.number(),
    delays: z.array(
      z.object({
        delayBars: z.number(),
        retainedCount: z.number(),
        retainedShare: z.number(),
        retainedSharePct: z.number(),
        entryAtSessionEndCount: z.number(),
        trueExitCount: z.number(),
        forcedExitCount: z.number(),
        exitGainPct: z.object({
          mean: nullableNumber,
          median: nullableNumber,
          p25: nullableNumber,
          p75: nullableNumber,
          min: nullableNumber,
          max: nullableNumber,
          sumPctPoints: z.number(),
          positive: thresholdShareSchema,
          zero: thresholdShareSchema,
          atLeast0_5Pct: thresholdShareSchema,
          atMostMinus0_5Pct: thresholdShareSchema,
        }),
        contributionPerOriginalSignalPctPoints: z.number(),
        ceilingGainPct: z.object({
          mean: nullableNumber,
          median: nullableNumber,
        }),
      }),
    ),
  }),
  trailingExit: z.object({
    signals: z.number(),
    costPct: z.number(),
    distancesPct: z.array(z.number()),
    variants: z.array(
      z.object({
        variant: z.enum(["A", "B"]),
        label: z.string(),
        distances: z.array(trailingExitDistanceSchema),
      }),
    ),
    optimisticSensitivity: z.object({
      exitPriceLogic: z.string(),
      variants: z.array(
        z.object({
          variant: z.enum(["A", "B"]),
          label: z.string(),
          distances: z.array(
            z.object({
              distancePct: z.number(),
              count: z.number(),
              gainPct: z.object({
                mean: nullableNumber,
                median: nullableNumber,
                positive: thresholdShareSchema,
              }),
              meanHoldingBars: nullableNumber,
              exitReasons: trailingExitReasonsSchema,
            }),
          ),
        }),
      ),
    }),
  }),
  durationExact: durationExactSchema,
  duration60m: z.object({
    coverage: z.object({
      barCount: z.number(),
      firstBar: barTimeSchema.nullable(),
      lastBar: barTimeSchema.nullable(),
    }),
    sessionValidation: sessionValidationSchema,
    signals: z.number(),
    completedCount: z.number(),
    trueBreakdowns: z.number(),
    trueBreakdownShare: thresholdShareSchema,
    forcedBreakdowns: z.number(),
    forcedBreakdownShare: thresholdShareSchema,
    excludedCrossSessionSignals: z.number(),
    censored: z.number(),
    durationBars: durationBarsSchema,
    durationExact: durationExactSchema,
  }),
  nextBarBreak60m: nextBarBreak60mSchema,
  strategy60mMa10Exit: strategy60mMa10ExitSchema,
  strategy60mMa10ExitRobustness: strategy60mMa10ExitRobustnessSchema,
  strategy60mMa10ExitCloseStop: strategy60mMa10ExitCloseStopSchema,
  strategy60mMa10ExitVariants: strategy60mMa10ExitVariantsSchema,
  strategy60mMa10ExitPoints: strategy60mMa10ExitPointsSchema,
  strategy60mMa10ExitNightOnlyRobustness:
    strategy60mMa10ExitNightOnlyRobustnessSchema,
  strategy1dMa10Exit: strategy1dMa10ExitSchema,
  capitalComparison: capitalComparisonSchema,
  strategy1dLongShort: strategy1dLongShortSchema,
  dailyExitSweep: dailyExitSweepSchema,
  prev60mLowerWickSupport: prev60mLowerWickSupportSchema,
  filter60m: z.object({
    originalSignals: z.number(),
    retained: filter60mGroupSchema,
    filteredOut: filter60mGroupSchema,
    warmupExcludedCount: z.number(),
    warmupExcludedShare: thresholdShareSchema,
    notRetainedCount: z.number(),
    sameSession: filter60mGroupSchema,
    twoConsecutive: filter60mGroupSchema,
    alignment: z.object({
      mode: z.enum(["s", "ts"]),
      signalsChecked: z.number(),
      containing60mFoundCount: z.number(),
      containing60mMissingCount: z.number(),
      containingIntervalContainsSignalCount: z.number(),
      containingIntervalMismatchCount: z.number(),
      previous60mFoundCount: z.number(),
      noPrevious60mCount: z.number(),
      previousIntervalEndsAtOrBeforeSignalStartCount: z.number(),
      previousIntervalNotBeforeSignalCount: z.number(),
      previousIsImmediatePrecedingBucketCount: z.number(),
      previousIsEarlierBucketCount: z.number(),
      previousSameSessionCount: z.number(),
      previousCrossSessionCount: z.number(),
    }),
  }),
  prev60mStrata: prev60mStrataSchema,
  filter60mMinma: filter60mMinmaSchema,
  filter60mBands: filter60mBandsSchema,
  correlation: z.object({
    pearson: nullableNumber,
    spearman: nullableNumber,
  }),
  specificEvent: z.object({
    requestedTime: z.string(),
    occurrences: z.number(),
    found: z.boolean(),
    isSignal: z.boolean(),
    reason: z.string().nullable(),
    signalClose: nullableNumber,
    durationBars: nullableNumber,
    gainPct: nullableNumber,
    exitCloseGainPct: nullableNumber,
    rangeHigh: nullableNumber,
    endKind: breakdownKindSchema.nullable(),
    endTime: barTimeSchema.nullable(),
    rangeEndTime: barTimeSchema.nullable(),
  }),
  sensitivity: z.object({
    midnightSplit: z.object({
      signals: z.number(),
      trueBreakdowns: z.number(),
      forcedBreakdowns: z.number(),
      excludedCrossSessionSignals: z.number(),
      censored: z.number(),
      durationBarsMedian: nullableNumber,
      durationBarsMean: nullableNumber,
      gainPctMedian: nullableNumber,
    }),
  }),
  extremes: z.object({
    maxDuration: extremeEventSchema.nullable(),
    maxGainPct: extremeEventSchema.nullable(),
  }),
  indicatorSegmentBehavior: z.string(),
  method: z.object({
    sequence: z.string(),
    session: z.string(),
    signal: z.string(),
    break: z.string(),
    gainPct: z.string(),
    exitCloseGainPct: z.string(),
    delayedEntry: z.string(),
    trailingExit: z.string(),
    durationExact: z.string(),
    duration60m: z.string(),
    nextBarBreak60m: z.string(),
    strategy60mMa10Exit: z.string(),
    strategy60mMa10ExitRobustness: z.string(),
    strategy60mMa10ExitCloseStop: z.string(),
    strategy60mMa10ExitVariants: z.string(),
    strategy60mMa10ExitPoints: z.string(),
    strategy60mMa10ExitNightOnlyRobustness: z.string(),
    strategy1dMa10Exit: z.string(),
    capitalComparison: z.string(),
    strategy1dLongShort: z.string(),
    dailyExitSweep: z.string(),
    prev60mLowerWickSupport: z.string(),
    filter60m: z.string(),
    percentile: z.string(),
    binShareDenominator: z.string(),
  }),
});

// ---------------------------------------------------------------------------
// Prev-60m level cross backtest (runPrev60DashedCrossBacktest):
// tick by tick in original file row order over every imported
// trading day (same download/parse pipeline as the strategy
// precompute; UI and default strategy untouched). Long only, two
// variants on the same tick stream (see dashedcross.ts for the
// exact rules): A組 prev60Close — flat + tick crosses up through
// the previous completed 60m close (the 5m chart's white dashed
// step line) buys; stop = entry 5m bar's formed low, a 5m close
// below MIN(MA5,MA10,MA20) exits at the next tick. B組
// prev60WickTop (legacy name; entry redefined 2026-12-19, 只用
// tick 上穿日K MAXMA 進場） — while flat, a tick crossing up
// through the daily MAXMA buys (previous tick <= MAXMA and
// this tick > MAXMA, both against that trading day's MAXMA =
// max(MA5, MA10, MA20) over the last completed trading-day
// closes before the day, previous trading day included, fixed
// within the day, warm-up < 20 completed trading days blocks;
// the former key bar / entry filter / average-price entry /
// pending signal / pending replacement were all removed, so
// merely being above MAXMA never enters and re-entry needs a
// fresh cross), stop = initially the most recent confirmed
// bottom fractal low before the entry bar when at/below the
// entry price, otherwise the entry bar's formed low (also
// when no bottom fractal has confirmed yet; a fractal low
// exactly at entry is kept), raised to the entry price
// (breakeven) at +100 tick profit when that is higher,
// take-profit (ladder giveback) = once the maximum tick
// profit since entry reaches +200, a tick whose profit
// shrinks to <= the retained percentage for the maximum's tier
// exits (maximum >= 200 keeps 25%, every further +100 of
// maximum adds 5 points — >= 300 keeps 30%, >= 400 keeps 35%,
// >= 500 keeps 40%, >= 600 keeps 45%, ... — capped at 95% from
// maximum >= 1600; the percentage steps up as the maximum
// grows). No session-end forced close (removed 2026-12-19,
// 關掉換盤強制平倉）: a B position carries across sessions/days
// （跨盤續抱） until stop/giveback exits, and the 13:30-13:45
// tail takes entries like any other time; legacy reasons
// nightSessionEnd/daySessionEnd are never produced (byReason
// always 0 for them).
// Checkpoint state is JSON: kept in server memory and in
// dashed_cross_checkpoint between calls and also returned so the
// caller can pass it back via `state` to resume after a restart.
// The same stream writes B trade markers + per-day B checkpoints
// (b_trade_points / b_trade_coverage) for the 5m chart.
// ---------------------------------------------------------------------------

const dashedCrossBucketSchema = z.object({
  closed: z.number(),
  winsGross: z.number(),
  grossPnl: z.number(),
  netPnl: z.number(),
  winRateGross: z.number().nullable(),
  avgGross: z.number().nullable(),
  avgNet: z.number().nullable(),
});

const dashedCrossSummarySchema = z.object({
  entries: z.number(),
  entriesBeforeWarmup: z.number(),
  signalsArmed: z.number(),
  signalsCancelled: z.number(),
  entryCrossBlockedMaxMa: z.number(),
  signalsReplaced: z.number(),
  avgEntrySignalsArmed: z.number(),
  avgPriceEntries: z.number(),
  keyBarsRejectedPrev60Filter: z.number(),
  stopRaises: z.number(),
  raisedStopExits: z.number(),
  raisedStopGross: z.number(),
  avgInitialStopDistance: z.number().nullable(),
  minInitialStopDistance: z.number().nullable(),
  maxInitialStopDistance: z.number().nullable(),
  initialStopAtOrAboveEntry: z.number(),
  initialStopFallbackEntries: z.number(),
  initialStopKeyLowAboveEntryEntries: z.number(),
  pendingSignal: z
    .object({
      keyClosePrice: z.number(),
      avgEntryPrice: z.number().nullable(),
      prev60ClosePrice: z.number(),
      stopPrice: z.number(),
      level: z.number(),
      keyBucketS: z.number(),
      armedTickNo: z.number(),
    })
    .nullable(),
  closed: z.number(),
  winsGross: z.number(),
  winsNet: z.number(),
  winRateGross: z.number().nullable(),
  winRateNet: z.number().nullable(),
  grossPnl: z.number(),
  netPnl: z.number(),
  avgGross: z.number().nullable(),
  avgNet: z.number().nullable(),
  maxDrawdownNet: z.number(),
  maxDrawdownGross: z.number(),
  bestGross: z.number().nullable(),
  worstGross: z.number().nullable(),
  avgHoldMinutes: z.number().nullable(),
  avgHoldBars5m: z.number().nullable(),
  byReason: z.object({
    stop: dashedCrossBucketSchema.extend({
      winsNet: z.number(),
      winRateNet: z.number().nullable(),
    }),
    closeBelowMin: dashedCrossBucketSchema.extend({
      winsNet: z.number(),
      winRateNet: z.number().nullable(),
    }),
    takeProfitGiveback: dashedCrossBucketSchema.extend({
      winsNet: z.number(),
      winRateNet: z.number().nullable(),
    }),
    daySessionEnd: dashedCrossBucketSchema.extend({
      winsNet: z.number(),
      winRateNet: z.number().nullable(),
    }),
    nightSessionEnd: dashedCrossBucketSchema.extend({
      winsNet: z.number(),
      winRateNet: z.number().nullable(),
    }),
  }),
  segments: z.array(dashedCrossBucketSchema.extend({ label: z.string() })),
  years: z.array(dashedCrossBucketSchema.extend({ year: z.string() })),
  openTrade: z
    .object({
      entryTs: z.number(),
      entryDay: z.string(),
      entryPrice: z.number(),
      stopPrice: z.number(),
      initialStopPrice: z.number(),
      levelAtEntry: z.number(),
      keyClosePrice: z.number().nullable(),
      entryAvgPrice: z.number().nullable(),
      entryBucketS: z.number(),
      barsHeld: z.number(),
      maxProfit: z.number(),
      lastPrice: z.number().nullable(),
      floatingGross: z.number().nullable(),
    })
    .nullable(),
  lastTick: z
    .object({ ts: z.number(), day: z.string(), price: z.number() })
    .nullable(),
  ticksProcessed: z.number(),
  outOfOrderTicks: z.number(),
  bars5Completed: z.number(),
});

const dashedCrossResultSchema = z.object({
  done: z.boolean(),
  busy: z.boolean(),
  processedDaysThisCall: z.number(),
  computedThroughDay: z.string().nullable(),
  firstDay: z.string().nullable(),
  lastDay: z.string().nullable(),
  totalDays: z.number(),
  error: z.string().nullable(),
  /** JSON checkpoint; pass back as `state` to resume after a restart. */
  state: z.string(),
  /** Null when the call used compact=true (progress only). */
  summary: z
    .object({
      /** Entry level = previous completed 60m close （前60K收盤虛線）. */
      prev60Close: dashedCrossSummarySchema,
      /** B組 (legacy name): entry = tick cross up through the daily MAXMA. */
      prev60WickTop: dashedCrossSummarySchema,
    })
    .nullable(),
});
type DashedCrossResult = z.infer<typeof dashedCrossResultSchema>;

// In-memory checkpoint (JSON snapshot taken at each completed day, so a
// killed call resumes from the last whole day) + reentrancy guard.
let dashedCrossCheckpointJson: string | null = null;
let dashedCrossRunning = false;

async function runDashedCrossBacktest(
  db: Db,
  args: {
    budgetMs: number;
    maxDays: number;
    reset: boolean;
    state: string | null;
    compact: boolean;
    omitState?: boolean;
  },
): Promise<DashedCrossResult> {
  const catalogDays = await db
    .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"))
    .orderBy(asc(schema.catalog.date));
  const firstDay = catalogDays[0]?.date ?? null;
  const lastDay = catalogDays[catalogDays.length - 1]?.date ?? null;

  interface Checkpoint {
    version: 29;
    lastDay: string | null;
    daysProcessed: number;
    prev60Close: DashedCrossState;
    prev60WickTop: DashedCrossState;
  }
  const freshCheckpoint = (): Checkpoint => ({
    version: 29,
    lastDay: null,
    daysProcessed: 0,
    prev60Close: createDashedCrossState("prev60Close"),
    prev60WickTop: createDashedCrossState("prev60WickTop"),
  });
  let state: Checkpoint = freshCheckpoint();
  let resumeJson = args.reset ? null : (args.state ?? dashedCrossCheckpointJson);
  if (!resumeJson && !args.reset) {
    // Durable checkpoint: chunked runs survive server restarts.
    const [row] = await db
      .select({ stateJson: schema.dashedCrossCheckpoint.stateJson })
      .from(schema.dashedCrossCheckpoint)
      .where(eq(schema.dashedCrossCheckpoint.id, 1))
      .limit(1);
    resumeJson = row?.stateJson ?? null;
  }
  const saveCheckpoint = async () => {
    const json = JSON.stringify(state);
    dashedCrossCheckpointJson = json;
    await db
      .insert(schema.dashedCrossCheckpoint)
      .values({ id: 1, stateJson: json, updatedAt: Date.now() })
      .onConflictDoUpdate({
        target: schema.dashedCrossCheckpoint.id,
        set: { stateJson: sql`excluded.state_json`, updatedAt: sql`excluded.updated_at` },
      });
  };
  if (resumeJson) {
    try {
      const parsed = JSON.parse(resumeJson) as Checkpoint;
      if (
        parsed.version === 29 &&
        parsed.prev60Close?.version === 29 &&
        parsed.prev60WickTop?.version === 29 &&
        parsed.prev60Close?.levelMode === "prev60Close" &&
        parsed.prev60WickTop?.levelMode === "prev60WickTop"
      ) {
        state = parsed;
      }
    } catch {
      // Unusable checkpoint: start over rather than guess.
    }
  }
  const result = (
    processedDaysThisCall: number,
    busy: boolean,
    error: string | null,
  ): DashedCrossResult => ({
    done: lastDay !== null && state.lastDay === lastDay,
    busy,
    processedDaysThisCall,
    computedThroughDay: state.lastDay,
    firstDay,
    lastDay,
    totalDays: catalogDays.length,
    error,
    // State is returned (even compact) so the caller can resume after
    // a server restart loses the in-memory checkpoint, unless the
    // caller opts out with omitState for chunked progress calls.
    state: args.omitState ? "" : JSON.stringify(state),
    summary: args.compact
      ? null
      : {
          prev60Close: summarizeDashedCross(
            state.prev60Close,
          ) as DashedCrossSummary,
          prev60WickTop: summarizeDashedCross(
            state.prev60WickTop,
          ) as DashedCrossSummary,
        },
  });

  if (dashedCrossRunning) return result(0, true, null);
  const startIdx = state.lastDay
    ? catalogDays.findIndex((d) => d.date === state.lastDay) + 1
    : 0;
  if (state.lastDay && startIdx === 0) {
    return result(
      0,
      false,
      `checkpoint 日期 ${state.lastDay} 不在已匯入交易日清單，請 reset=true 重跑。`,
    );
  }
  const pending = catalogDays.slice(startIdx, startIdx + args.maxDays);
  if (pending.length === 0) {
    await saveCheckpoint();
    return result(0, false, null);
  }

  // B trade markers share this exact full-history stream: every
  // processed day also writes its B trades and the B simulator
  // checkpoint (b_trade_points / b_trade_coverage), so the 5m chart
  // reads exact markers once the stream reaches the visible range.
  // The giveback take-profit can keep an unknown pre-segment
  // position open through any bounded warm-up, so markers are no
  // longer computed from a mid-history warm-up reset.
  let bPending: BTradePoint | null = state.prev60WickTop.open
    ? {
        entryTs: state.prev60WickTop.open.entryTs,
        entryDay: state.prev60WickTop.open.entryDay,
        entryTickIdx: state.prev60WickTop.open.entryDayTickIdx ?? 0,
        entryBucketS: state.prev60WickTop.open.entryBucketS,
        entryPrice: state.prev60WickTop.open.entryPrice,
        stopPrice: state.prev60WickTop.open.stopPrice,
        level: state.prev60WickTop.open.levelAtEntry,
        keyClosePrice: state.prev60WickTop.open.keyClosePrice ?? 0,
        exitTs: null,
        exitDay: null,
        exitBucketS: null,
        exitPrice: null,
        exitReason: null,
        gross: null,
        maxProfit: state.prev60WickTop.open.maxProfit,
      }
    : null;
  let bCompleted: BTradePoint[] = [];
  const flushBDay = async (day: string) => {
    const statements: BatchItem<"sqlite">[] = [];
    if (bCompleted.length > 0) {
      statements.push(
        db
          .insert(schema.bTradePoints)
          .values(bCompleted)
          .onConflictDoUpdate({
            target: [schema.bTradePoints.entryDay, schema.bTradePoints.entryTickIdx],
            set: {
              // Final stop (may have been raised to the entry price
              // after the entry-day row was first written).
              stopPrice: sql`excluded.stop_price`,
              exitTs: sql`excluded.exit_ts`,
              exitDay: sql`excluded.exit_day`,
              exitBucketS: sql`excluded.exit_bucket_s`,
              exitPrice: sql`excluded.exit_price`,
              exitReason: sql`excluded.exit_reason`,
              gross: sql`excluded.gross`,
              maxProfit: sql`excluded.max_profit`,
            },
          }),
      );
    }
    if (bPending) {
      // Keep the stored stop / max profit current: the +100
      // breakeven raise may have raised the stop since entry, and
      // maxProfit only
      // grows while holding.
      const open = state.prev60WickTop.open;
      if (
        open &&
        open.entryDay === bPending.entryDay &&
        (open.entryDayTickIdx ?? 0) === bPending.entryTickIdx
      ) {
        bPending.stopPrice = open.stopPrice;
        bPending.maxProfit = open.maxProfit;
      }
      statements.push(
        db
          .insert(schema.bTradePoints)
          .values(bPending)
          .onConflictDoUpdate({
            target: [schema.bTradePoints.entryDay, schema.bTradePoints.entryTickIdx],
            set: {
              stopPrice: sql`excluded.stop_price`,
              maxProfit: sql`excluded.max_profit`,
            },
          }),
      );
    }
    statements.push(
      db
        .insert(schema.bTradeCoverage)
        .values({
          day,
          stateJson: JSON.stringify(state.prev60WickTop),
          updatedAt: Date.now(),
        })
        .onConflictDoUpdate({
          target: schema.bTradeCoverage.day,
          set: { stateJson: sql`excluded.state_json`, updatedAt: sql`excluded.updated_at` },
        }),
    );
    const [first, ...rest] = statements;
    if (first) await db.batch([first, ...rest]);
    bCompleted = [];
  };

  // Record a B entry/exit produced by one tick (or by the
  // end-of-day session-end flush) into the day's marker batch.
  // The exit bucket/reason come from the closed trade itself: a
  // session-end forced exit is stamped on the previous segment's
  // last tick, not on the revealing tick.
  const collectB = (bResult: "entry" | "exit" | null, tickIdx: number) => {
    if (bResult === "entry" && state.prev60WickTop.open) {
      const o = state.prev60WickTop.open;
      bPending = {
        entryTs: o.entryTs,
        entryDay: o.entryDay,
        entryTickIdx: o.entryDayTickIdx ?? tickIdx,
        entryBucketS: o.entryBucketS,
        entryPrice: o.entryPrice,
        stopPrice: o.stopPrice,
        level: o.levelAtEntry,
        keyClosePrice: o.keyClosePrice ?? 0,
        exitTs: null,
        exitDay: null,
        exitBucketS: null,
        exitPrice: null,
        exitReason: null,
        gross: null,
        maxProfit: o.maxProfit,
      };
    } else if (bResult === "exit" && state.prev60WickTop.lastExit) {
      const e = state.prev60WickTop.lastExit;
      bCompleted.push({
        entryTs: e.entryTs,
        entryDay: e.entryDay,
        entryTickIdx: e.entryDayTickIdx ?? bPending?.entryTickIdx ?? 0,
        entryBucketS: e.entryBucketS,
        entryPrice: e.entryPrice,
        stopPrice: e.stopPrice,
        level: e.levelAtEntry,
        keyClosePrice: e.keyClosePrice ?? 0,
        exitTs: e.exitTs,
        exitDay: e.exitDay,
        exitBucketS: e.exitBucketS,
        exitPrice: e.exitPrice,
        exitReason:
          e.reason === "closeBelowMin" ? "stop" : e.reason,
        gross: e.gross,
        // ?? 0: a checkpoint written before maxProfit existed on
        // closed trades can only surface here if its lastExit is
        // replayed, which collectB never does (fresh exits only).
        maxProfit: e.maxProfit ?? 0,
      });
      bPending = null;
    }
  };

  dashedCrossRunning = true;
  try {
    const deadline = Date.now() + args.budgetMs;
    // Parallel download prefetch, sequential simulation (same shape as
    // runStrategyPrecompute; Drive saturates around 24 concurrent).
    const PREFETCH = 24;
    type FetchOutcome =
      | { ok: true; outcome: Awaited<ReturnType<typeof downloadAndParseDay>> }
      | { ok: false; error: string };
    const fetches = new Map<number, Promise<FetchOutcome>>();
    const controllers = new Map<number, AbortController>();
    const startFetch = (i: number) => {
      const target = pending[i];
      if (!target || fetches.has(i)) return;
      const controller = new AbortController();
      controllers.set(i, controller);
      fetches.set(
        i,
        (async (): Promise<FetchOutcome> => {
          let lastError = "未知錯誤";
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, attempt * 4000));
            }
            if (controller.signal.aborted) {
              return { ok: false, error: "已取消" };
            }
            try {
              const outcome = await loadDayCached(db, target.date, target.fileId, {
                signal: controller.signal,
              });
              return { ok: true, outcome };
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
              if (controller.signal.aborted) break;
              // Drive quota blocks last far longer than this loop's
              // 4s/8s retries; hammering only burns more quota. Fail
              // fast and let the background catch-up's long backoff
              // (kickBBackgroundAdvance) own the wait.
              if (/配額|quota/i.test(lastError)) break;
            }
          }
          return { ok: false, error: lastError };
        })(),
      );
    };
    for (let i = 0; i < Math.min(PREFETCH, pending.length); i++) startFetch(i);

    let processedDays = 0;
    let error: string | null = null;
    try {
      for (let i = 0; i < pending.length; i++) {
        if (processedDays > 0 && Date.now() >= deadline) break;
        while (tickFetchesActive > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (processedDays > 0 && Date.now() >= deadline) break;
        const target = pending[i];
        if (!target) break;
        startFetch(i + PREFETCH);
        const fetched = await fetches.get(i);
        fetches.delete(i);
        controllers.delete(i);
        let outcome = fetched && fetched.ok ? fetched.outcome : null;
        if (!outcome) {
          const refreshedId = await refreshCatalogFileId(db, target.date).catch(
            () => null,
          );
          if (refreshedId && refreshedId !== target.fileId) {
            outcome = await loadDayCached(db, target.date, refreshedId).catch(
              () => null,
            );
          }
        }
        if (!outcome) {
          error = `${target.date} tick 下載失敗（${fetched && !fetched.ok ? fetched.error : "未知錯誤"}），停在此日之前，可重試續跑。`;
          break;
        }
        if (outcome.kind === "fake") {
          error = `${target.date} tick 檔案異常（非交易日假檔案），停在此日之前。`;
          break;
        }
        const epochDay = Math.floor(
          Date.UTC(
            Number(target.date.slice(0, 4)),
            Number(target.date.slice(5, 7)) - 1,
            Number(target.date.slice(8, 10)),
          ) / 86400000,
        );
        const dayBaseS = epochDay * SESSION_MINUTES;
        for (let t = 0; t < outcome.tickTs.length; t++) {
          const ts = outcome.tickTs[t] ?? 0;
          const price = outcome.tickP[t] ?? 0;
          const offset = Math.max(0, sessionOffsetFromTs(ts));
          const tick = {
            ts,
            day: target.date,
            price,
            bucketS5: dayBaseS + Math.floor(offset / 5) * 5,
            bucketS60: dayBaseS + Math.floor(offset / 60) * 60,
            dayTickIdx: t,
          };
          // Yield periodically: this stream also runs in the
          // background while the chart is open, and light queries
          // （前60K/B快取讀取） must never queue behind a whole day of
          // synchronous tick simulation.
          if (t % 20000 === 19999) {
            await new Promise((r) => setTimeout(r, 0));
          }
          applyDashedCrossTick(state.prev60Close, tick);
          collectB(applyDashedCrossTick(state.prev60WickTop, tick), t);
        }
        // No session-end forced close (removed 2026-12-19): a B
        // position still open at the trading day's end carries
        // into the next day （跨盤續抱）; the checkpoint snapshot
        // below preserves it exactly.
        state.lastDay = target.date;
        state.daysProcessed++;
        state.prev60Close.lastDay = target.date;
        state.prev60Close.daysProcessed = state.daysProcessed;
        state.prev60WickTop.lastDay = target.date;
        state.prev60WickTop.daysProcessed = state.daysProcessed;
        // Snapshot after each whole day: a killed call resumes here.
        // Persist periodically so a server restart mid-call loses at
        // most a few days, not the whole chunk.
        dashedCrossCheckpointJson = JSON.stringify(state);
        processedDays++;
        await flushBDay(target.date);
        bComputeProgress = {
          active: true,
          startedAt: bComputeProgress.active ? bComputeProgress.startedAt : Date.now(),
          daysDone: state.daysProcessed,
          daysTotal: catalogDays.length,
          currentDay: target.date,
          downloadedDays: bComputeProgress.downloadedDays + 1,
        };
        if (processedDays % 25 === 0) await saveCheckpoint();
      }
    } finally {
      for (const controller of controllers.values()) controller.abort();
    }
    await saveCheckpoint();
    return result(processedDays, false, error);
  } finally {
    dashedCrossRunning = false;
    bComputeProgress = { ...bComputeProgress, active: false, currentDay: null };
  }
}

// ---------------------------------------------------------------------------
// B組 MAXMA timeframe comparison (runBMaxMaGate60mAnalysis):
// read-only analysis, tick by tick in original file row order
// through the same loadDayCached pipeline (tick cache first,
// downloadedDays counts actual downloads). Two B組 simulators
// run side by side on the identical stream, both with NO
// session-end forced close (positions carry across sessions/
// days, 13:30 tail unrestricted) and every other current B
// rule unchanged (bottom-fractal initial stop + +100
// breakeven raise + ladder giveback): baselineDailyMaxMa =
// the production definition (entry = tick cross up through
// the daily MAXMA, fixed within the trading day),
// variant60mMaxMa = test-only variant whose entry is instead
// the tick cross up through its own 60m bucket's MAXMA
// (MA5/10/20 over the completed non-empty 60m closes before
// that bucket, fixed within the bucket, warm-up < 20 completed
// 60m bars blocks; dashedcross.ts DashedCrossMaxMaGate).
// Fixed throughDay (default 2026-12-18) so runs stay
// comparable even after newer trading days import. Writes
// nothing: no B trade markers, no B coverage, no checkpoint
// row, no UI/default change — the resumable state is only the
// returned JSON, passed back via `state`.
// ---------------------------------------------------------------------------

const bMaxMaGateAnalysisResultSchema = z.object({
  done: z.boolean(),
  busy: z.boolean(),
  processedDaysThisCall: z.number(),
  computedThroughDay: z.string().nullable(),
  firstDay: z.string().nullable(),
  /** Last catalog day at or before throughDay (the run's end). */
  lastDay: z.string().nullable(),
  throughDay: z.string(),
  totalDays: z.number(),
  /** Days actually downloaded this run (tick-cache misses). */
  downloadedDays: z.number(),
  error: z.string().nullable(),
  /** JSON checkpoint; pass back as `state` to resume. */
  state: z.string(),
  /** Null when the call used compact=true (progress only). */
  summary: z
    .object({
      /** Production B: entry = tick cross up through daily MAXMA, no forced close. */
      baselineDailyMaxMa: dashedCrossSummarySchema,
      /** Test-only B: entry = tick cross up through 60m MAXMA, no forced close. */
      variant60mMaxMa: dashedCrossSummarySchema,
    })
    .nullable(),
});
type BMaxMaGateAnalysisResult = z.infer<
  typeof bMaxMaGateAnalysisResultSchema
>;

let bMaxMaGateAnalysisRunning = false;

async function runBMaxMaGate60mAnalysis(
  db: Db,
  args: {
    throughDay: string;
    budgetMs: number;
    maxDays: number;
    reset: boolean;
    state: string | null;
    compact: boolean;
    omitState: boolean;
  },
): Promise<BMaxMaGateAnalysisResult> {
  const catalogDays = await db
    .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
    .from(schema.catalog)
    .where(
      and(
        eq(schema.catalog.status, "imported"),
        lte(schema.catalog.date, args.throughDay),
      ),
    )
    .orderBy(asc(schema.catalog.date));
  const firstDay = catalogDays[0]?.date ?? null;
  const lastDay = catalogDays[catalogDays.length - 1]?.date ?? null;

  interface Checkpoint {
    version: 1;
    throughDay: string;
    lastDay: string | null;
    daysProcessed: number;
    downloadedDays: number;
    baselineDailyMaxMa: DashedCrossState;
    variant60mMaxMa: DashedCrossState;
  }
  const freshCheckpoint = (): Checkpoint => ({
    version: 1,
    throughDay: args.throughDay,
    lastDay: null,
    daysProcessed: 0,
    downloadedDays: 0,
    baselineDailyMaxMa: createDashedCrossState("prev60WickTop"),
    variant60mMaxMa: createDashedCrossState(
      "prev60WickTop",
      undefined,
      undefined,
      "60m",
    ),
  });
  let state: Checkpoint = freshCheckpoint();
  if (!args.reset && args.state) {
    try {
      const parsed = JSON.parse(args.state) as Checkpoint;
      if (
        parsed.version === 1 &&
        parsed.throughDay === args.throughDay &&
        parsed.baselineDailyMaxMa?.version === 29 &&
        parsed.baselineDailyMaxMa?.levelMode === "prev60WickTop" &&
        parsed.baselineDailyMaxMa?.maxMaGate === undefined &&
        parsed.variant60mMaxMa?.version === 29 &&
        parsed.variant60mMaxMa?.levelMode === "prev60WickTop" &&
        parsed.variant60mMaxMa?.maxMaGate === "60m"
      ) {
        state = parsed;
      }
    } catch {
      // Unusable checkpoint: start over rather than guess.
    }
  }
  const result = (
    processedDaysThisCall: number,
    busy: boolean,
    error: string | null,
  ): BMaxMaGateAnalysisResult => ({
    done: lastDay !== null && state.lastDay === lastDay,
    busy,
    processedDaysThisCall,
    computedThroughDay: state.lastDay,
    firstDay,
    lastDay,
    throughDay: args.throughDay,
    totalDays: catalogDays.length,
    downloadedDays: state.downloadedDays,
    error,
    state: args.omitState ? "" : JSON.stringify(state),
    summary: args.compact
      ? null
      : {
          baselineDailyMaxMa: summarizeDashedCross(
            state.baselineDailyMaxMa,
          ) as DashedCrossSummary,
          variant60mMaxMa: summarizeDashedCross(
            state.variant60mMaxMa,
          ) as DashedCrossSummary,
        },
  });

  if (bMaxMaGateAnalysisRunning) return result(0, true, null);
  const startIdx = state.lastDay
    ? catalogDays.findIndex((d) => d.date === state.lastDay) + 1
    : 0;
  if (state.lastDay && startIdx === 0) {
    return result(
      0,
      false,
      `checkpoint 日期 ${state.lastDay} 不在已匯入交易日清單（throughDay=${args.throughDay}），請 reset=true 重跑。`,
    );
  }
  const pending = catalogDays.slice(startIdx, startIdx + args.maxDays);
  if (pending.length === 0) return result(0, false, null);

  bMaxMaGateAnalysisRunning = true;
  try {
    const deadline = Date.now() + args.budgetMs;
    // Parallel cache-decode/download prefetch, sequential
    // simulation (same shape as runDashedCrossBacktest).
    const PREFETCH = 24;
    type FetchOutcome =
      | { ok: true; outcome: Awaited<ReturnType<typeof loadDayCached>> }
      | { ok: false; error: string };
    const fetches = new Map<number, Promise<FetchOutcome>>();
    const controllers = new Map<number, AbortController>();
    const startFetch = (i: number) => {
      const target = pending[i];
      if (!target || fetches.has(i)) return;
      const controller = new AbortController();
      controllers.set(i, controller);
      fetches.set(
        i,
        (async (): Promise<FetchOutcome> => {
          let lastError = "未知錯誤";
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, attempt * 4000));
            }
            if (controller.signal.aborted) {
              return { ok: false, error: "已取消" };
            }
            try {
              const outcome = await loadDayCached(
                db,
                target.date,
                target.fileId,
                { signal: controller.signal },
              );
              return { ok: true, outcome };
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
              if (controller.signal.aborted) break;
              if (/配額|quota/i.test(lastError)) break;
            }
          }
          return { ok: false, error: lastError };
        })(),
      );
    };
    for (let i = 0; i < Math.min(PREFETCH, pending.length); i++) {
      startFetch(i);
    }

    let processedDays = 0;
    let error: string | null = null;
    try {
      for (let i = 0; i < pending.length; i++) {
        if (processedDays > 0 && Date.now() >= deadline) break;
        const target = pending[i];
        if (!target) break;
        startFetch(i + PREFETCH);
        const fetched = await fetches.get(i);
        fetches.delete(i);
        controllers.delete(i);
        const outcome = fetched && fetched.ok ? fetched.outcome : null;
        if (!outcome) {
          error = `${target.date} tick 載入失敗（${fetched && !fetched.ok ? fetched.error : "未知錯誤"}），停在此日之前，可重試續跑。`;
          break;
        }
        if (outcome.kind === "fake") {
          error = `${target.date} tick 檔案異常（非交易日假檔案），停在此日之前。`;
          break;
        }
        if (!outcome.fromTickCache) state.downloadedDays++;
        const dayBaseS = epochDayOfDay(target.date) * SESSION_MINUTES;
        for (let t = 0; t < outcome.tickTs.length; t++) {
          const ts = outcome.tickTs[t] ?? 0;
          const price = outcome.tickP[t] ?? 0;
          const offset = Math.max(0, sessionOffsetFromTs(ts));
          const tick = {
            ts,
            day: target.date,
            price,
            bucketS5: dayBaseS + Math.floor(offset / 5) * 5,
            bucketS60: dayBaseS + Math.floor(offset / 60) * 60,
            dayTickIdx: t,
          };
          if (t % 20000 === 19999) {
            await new Promise((r) => setTimeout(r, 0));
          }
          applyDashedCrossTick(state.baselineDailyMaxMa, tick);
          applyDashedCrossTick(state.variant60mMaxMa, tick);
        }
        state.lastDay = target.date;
        state.daysProcessed++;
        state.baselineDailyMaxMa.lastDay = target.date;
        state.baselineDailyMaxMa.daysProcessed = state.daysProcessed;
        state.variant60mMaxMa.lastDay = target.date;
        state.variant60mMaxMa.daysProcessed = state.daysProcessed;
        processedDays++;
      }
    } finally {
      for (const controller of controllers.values()) controller.abort();
    }
    return result(processedDays, false, error);
  } finally {
    bMaxMaGateAnalysisRunning = false;
  }
}

// ---------------------------------------------------------------------------
// B組 exit/entry improvement variants (runBExitEntryVariantsAnalysis):
// read-only analysis, tick by tick in original file row order
// through the same loadDayCached pipeline (tick cache first,
// downloadedDays counts actual downloads). Twelve B組
// simulators run side by side on the identical stream, each
// changing exactly ONE lever from the current production B
// definition (entry = tick cross up through the daily MAXMA;
// exit = bottom-fractal initial stop + +100 breakeven raise +
// ladder giveback arming at maximum +200; no session-end
// forced close):
// - baseline: the production definition, unchanged.
// - stopFloor50 / stopFloor60 / stopFloor100: initial stop =
//   min(baseline stop, entry - 50 / 60 / 100).
// - ladderEarly100 / ladderEarly150: the whole ladder shifts
//   earlier (arms at maximum >= 100 / 150 keeping 25%, +5
//   points per further +100, cap 95%); stop and the +100
//   breakeven raise unchanged (early100: the +100 tick arms
//   the ladder, giveback level entry + 25, and raises the
//   breakeven stop together).
// - breakeven50 / breakeven150: breakeven raise trigger
//   +50 / +150 tick profit instead of +100.
// - entryBuffer20 / entryBuffer50: entry crosses up through
//   daily MAXMA + 20 / +50 (previous tick <= MAXMA + buffer,
//   this tick > MAXMA + buffer, same fixed daily MAXMA).
// - entry60mMaxMa: entry crosses up through the tick's own
//   60m bucket MAXMA instead of the daily MAXMA.
// - exitMinMaOnly: the ONLY exit is a holding tick strictly
//   below the daily MINMA = min(MA5, MA10, MA20) over the
//   completed trading-day closes before the tick's day
//   (fixed within the day, state-triggered; exactly at MINMA
//   holds) — no initial stop, breakeven raise or ladder;
//   exits are named "stop" in byReason.
// Fixed throughDay (default 2026-12-18) so runs stay
// comparable even after newer trading days import. Writes
// nothing: no B trade markers, no B coverage, no checkpoint
// row, no UI/default change — the resumable state is the
// returned JSON, passed back via `state` (also kept in
// server memory, like runDashedCrossBacktest's in-memory
// checkpoint, so chunked calls with state=null resume where
// the last chunk stopped; reset=true starts over).
// ---------------------------------------------------------------------------

const bExitEntryVariantKeys = [
  "baseline",
  "stopFloor50",
  "stopFloor60",
  "stopFloor100",
  "ladderEarly100",
  "ladderEarly150",
  "breakeven50",
  "breakeven150",
  "entryBuffer20",
  "entryBuffer50",
  "entry60mMaxMa",
  "exitMinMaOnly",
] as const;
type BExitEntryVariantKey = (typeof bExitEntryVariantKeys)[number];

function createBExitEntryVariantState(
  key: BExitEntryVariantKey,
): DashedCrossState {
  switch (key) {
    case "stopFloor50":
      return createDashedCrossState("prev60WickTop", "floor50");
    case "stopFloor60":
      return createDashedCrossState("prev60WickTop", "floor60");
    case "stopFloor100":
      return createDashedCrossState("prev60WickTop", "floor100");
    case "ladderEarly100":
      return createDashedCrossState("prev60WickTop", "baseline", "none", "daily", {
        ladderVariant: "early100",
      });
    case "ladderEarly150":
      return createDashedCrossState("prev60WickTop", "baseline", "none", "daily", {
        ladderVariant: "early150",
      });
    case "breakeven50":
      return createDashedCrossState("prev60WickTop", "baseline", "none", "daily", {
        breakevenTrigger: 50,
      });
    case "breakeven150":
      return createDashedCrossState("prev60WickTop", "baseline", "none", "daily", {
        breakevenTrigger: 150,
      });
    case "entryBuffer20":
      return createDashedCrossState("prev60WickTop", "baseline", "none", "daily", {
        entryBufferPoints: 20,
      });
    case "entryBuffer50":
      return createDashedCrossState("prev60WickTop", "baseline", "none", "daily", {
        entryBufferPoints: 50,
      });
    case "entry60mMaxMa":
      return createDashedCrossState("prev60WickTop", "baseline", "none", "60m");
    case "exitMinMaOnly":
      return createDashedCrossState("prev60WickTop", "baseline", "none", "daily", {
        exitVariant: "minMaOnly",
      });
    case "baseline":
      return createDashedCrossState("prev60WickTop");
  }
}

/** A resumed state must carry exactly its variant's lever. */
function bExitEntryVariantStateMatches(
  key: BExitEntryVariantKey,
  s: DashedCrossState | undefined,
): boolean {
  if (!s || s.version !== 29 || s.levelMode !== "prev60WickTop") return false;
  const plain =
    (s.stopVariant === undefined || s.stopVariant === "baseline") &&
    s.ladderVariant === undefined &&
    s.breakevenTrigger === undefined &&
    s.entryBufferPoints === undefined &&
    s.exitVariant === undefined &&
    s.maxMaGate === undefined;
  switch (key) {
    case "baseline":
      return plain;
    case "stopFloor50":
      return s.stopVariant === "floor50";
    case "stopFloor60":
      return s.stopVariant === "floor60";
    case "stopFloor100":
      return s.stopVariant === "floor100";
    case "ladderEarly100":
      return s.ladderVariant === "early100";
    case "ladderEarly150":
      return s.ladderVariant === "early150";
    case "breakeven50":
      return s.breakevenTrigger === 50;
    case "breakeven150":
      return s.breakevenTrigger === 150;
    case "entryBuffer20":
      return s.entryBufferPoints === 20;
    case "entryBuffer50":
      return s.entryBufferPoints === 50;
    case "entry60mMaxMa":
      return s.maxMaGate === "60m";
    case "exitMinMaOnly":
      return s.exitVariant === "minMaOnly";
  }
}

const bExitEntryVariantsResultSchema = z.object({
  done: z.boolean(),
  busy: z.boolean(),
  processedDaysThisCall: z.number(),
  computedThroughDay: z.string().nullable(),
  firstDay: z.string().nullable(),
  /** Last catalog day at or before throughDay (the run's end). */
  lastDay: z.string().nullable(),
  throughDay: z.string(),
  totalDays: z.number(),
  /** Days actually downloaded this run (tick-cache misses). */
  downloadedDays: z.number(),
  error: z.string().nullable(),
  /** JSON checkpoint; pass back as `state` to resume. */
  state: z.string(),
  /** Null when the call used compact=true (progress only). */
  summary: z
    .object({
      baseline: dashedCrossSummarySchema,
      stopFloor50: dashedCrossSummarySchema,
      stopFloor60: dashedCrossSummarySchema,
      stopFloor100: dashedCrossSummarySchema,
      ladderEarly100: dashedCrossSummarySchema,
      ladderEarly150: dashedCrossSummarySchema,
      breakeven50: dashedCrossSummarySchema,
      breakeven150: dashedCrossSummarySchema,
      entryBuffer20: dashedCrossSummarySchema,
      entryBuffer50: dashedCrossSummarySchema,
      entry60mMaxMa: dashedCrossSummarySchema,
      exitMinMaOnly: dashedCrossSummarySchema,
    })
    .nullable(),
});
type BExitEntryVariantsResult = z.infer<
  typeof bExitEntryVariantsResultSchema
>;

let bExitEntryVariantsRunning = false;
// In-memory checkpoint (JSON snapshot at each completed
// chunk), so chunked calls resume without the caller
// passing the state back; never written to the database.
let bExitEntryVariantsMemoryJson: string | null = null;

async function runBExitEntryVariantsAnalysis(
  db: Db,
  args: {
    throughDay: string;
    budgetMs: number;
    maxDays: number;
    reset: boolean;
    state: string | null;
    compact: boolean;
    omitState: boolean;
  },
): Promise<BExitEntryVariantsResult> {
  const catalogDays = await db
    .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
    .from(schema.catalog)
    .where(
      and(
        eq(schema.catalog.status, "imported"),
        lte(schema.catalog.date, args.throughDay),
      ),
    )
    .orderBy(asc(schema.catalog.date));
  const firstDay = catalogDays[0]?.date ?? null;
  const lastDay = catalogDays[catalogDays.length - 1]?.date ?? null;

  interface Checkpoint {
    version: 1;
    throughDay: string;
    lastDay: string | null;
    daysProcessed: number;
    downloadedDays: number;
    variants: Record<BExitEntryVariantKey, DashedCrossState>;
  }
  const freshCheckpoint = (): Checkpoint => ({
    version: 1,
    throughDay: args.throughDay,
    lastDay: null,
    daysProcessed: 0,
    downloadedDays: 0,
    variants: Object.fromEntries(
      bExitEntryVariantKeys.map((key) => [
        key,
        createBExitEntryVariantState(key),
      ]),
    ) as Record<BExitEntryVariantKey, DashedCrossState>,
  });
  let state: Checkpoint = freshCheckpoint();
  const resumeJson = args.reset
    ? null
    : (args.state ?? bExitEntryVariantsMemoryJson);
  if (resumeJson) {
    try {
      const parsed = JSON.parse(resumeJson) as Checkpoint;
      if (
        parsed.version === 1 &&
        parsed.throughDay === args.throughDay &&
        bExitEntryVariantKeys.every((key) =>
          bExitEntryVariantStateMatches(key, parsed.variants?.[key]),
        )
      ) {
        state = parsed;
      }
    } catch {
      // Unusable checkpoint: start over rather than guess.
    }
  }
  const variantStates = bExitEntryVariantKeys.map(
    (key) => state.variants[key],
  );
  const result = (
    processedDaysThisCall: number,
    busy: boolean,
    error: string | null,
  ): BExitEntryVariantsResult => ({
    done: lastDay !== null && state.lastDay === lastDay,
    busy,
    processedDaysThisCall,
    computedThroughDay: state.lastDay,
    firstDay,
    lastDay,
    throughDay: args.throughDay,
    totalDays: catalogDays.length,
    downloadedDays: state.downloadedDays,
    error,
    state: args.omitState ? "" : JSON.stringify(state),
    summary: args.compact
      ? null
      : (Object.fromEntries(
          bExitEntryVariantKeys.map((key) => [
            key,
            summarizeDashedCross(state.variants[key]),
          ]),
        ) as BExitEntryVariantsResult["summary"]),
  });

  if (bExitEntryVariantsRunning) return result(0, true, null);
  const startIdx = state.lastDay
    ? catalogDays.findIndex((d) => d.date === state.lastDay) + 1
    : 0;
  if (state.lastDay && startIdx === 0) {
    return result(
      0,
      false,
      `checkpoint 日期 ${state.lastDay} 不在已匯入交易日清單（throughDay=${args.throughDay}），請 reset=true 重跑。`,
    );
  }
  const pending = catalogDays.slice(startIdx, startIdx + args.maxDays);
  if (pending.length === 0) return result(0, false, null);

  bExitEntryVariantsRunning = true;
  try {
    const deadline = Date.now() + args.budgetMs;
    // Parallel cache-decode/download prefetch, sequential
    // simulation (same shape as runBMaxMaGate60mAnalysis).
    const PREFETCH = 24;
    type FetchOutcome =
      | { ok: true; outcome: Awaited<ReturnType<typeof loadDayCached>> }
      | { ok: false; error: string };
    const fetches = new Map<number, Promise<FetchOutcome>>();
    const controllers = new Map<number, AbortController>();
    const startFetch = (i: number) => {
      const target = pending[i];
      if (!target || fetches.has(i)) return;
      const controller = new AbortController();
      controllers.set(i, controller);
      fetches.set(
        i,
        (async (): Promise<FetchOutcome> => {
          let lastError = "未知錯誤";
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, attempt * 4000));
            }
            if (controller.signal.aborted) {
              return { ok: false, error: "已取消" };
            }
            try {
              const outcome = await loadDayCached(
                db,
                target.date,
                target.fileId,
                { signal: controller.signal },
              );
              return { ok: true, outcome };
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
              if (controller.signal.aborted) break;
              if (/配額|quota/i.test(lastError)) break;
            }
          }
          return { ok: false, error: lastError };
        })(),
      );
    };
    for (let i = 0; i < Math.min(PREFETCH, pending.length); i++) {
      startFetch(i);
    }

    let processedDays = 0;
    let error: string | null = null;
    try {
      for (let i = 0; i < pending.length; i++) {
        if (processedDays > 0 && Date.now() >= deadline) break;
        const target = pending[i];
        if (!target) break;
        startFetch(i + PREFETCH);
        const fetched = await fetches.get(i);
        fetches.delete(i);
        controllers.delete(i);
        const outcome = fetched && fetched.ok ? fetched.outcome : null;
        if (!outcome) {
          error = `${target.date} tick 載入失敗（${fetched && !fetched.ok ? fetched.error : "未知錯誤"}），停在此日之前，可重試續跑。`;
          break;
        }
        if (outcome.kind === "fake") {
          error = `${target.date} tick 檔案異常（非交易日假檔案），停在此日之前。`;
          break;
        }
        if (!outcome.fromTickCache) state.downloadedDays++;
        const dayBaseS = epochDayOfDay(target.date) * SESSION_MINUTES;
        for (let t = 0; t < outcome.tickTs.length; t++) {
          const ts = outcome.tickTs[t] ?? 0;
          const price = outcome.tickP[t] ?? 0;
          const offset = Math.max(0, sessionOffsetFromTs(ts));
          const tick = {
            ts,
            day: target.date,
            price,
            bucketS5: dayBaseS + Math.floor(offset / 5) * 5,
            bucketS60: dayBaseS + Math.floor(offset / 60) * 60,
            dayTickIdx: t,
          };
          if (t % 20000 === 19999) {
            await new Promise((r) => setTimeout(r, 0));
          }
          for (const variantState of variantStates) {
            applyDashedCrossTick(variantState, tick);
          }
        }
        state.lastDay = target.date;
        state.daysProcessed++;
        for (const variantState of variantStates) {
          variantState.lastDay = target.date;
          variantState.daysProcessed = state.daysProcessed;
        }
        processedDays++;
      }
    } finally {
      for (const controller of controllers.values()) controller.abort();
    }
    bExitEntryVariantsMemoryJson = JSON.stringify(state);
    return result(processedDays, false, error);
  } finally {
    bExitEntryVariantsRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Turtle Donchian+CCI backtest (runTurtleBacktest): read-only analysis,
// tick by tick in original file row order over every imported trading
// day (same download/parse pipeline as the strategy precompute; UI and
// default strategy untouched, only the checkpoint row is written).
// Parameters are the assistant-supplied standard values (the source
// video did not state them): daily bars, Donchian 20 entry / 10 exit,
// CCI14, stop 0.25xATR14 (previous-day Wilder ATR, fixed all day, stop
// price fixed at entry), no pyramiding, 1 lot, long+short, costs
// 2 pts/side. Original = breakout trend-following (state-triggered
// tick beyond previous-20-day high/low, exit on tick beyond
// previous-10-day opposite extreme or stop, first level hit names the
// exit). Improved = false-breakout reversal (breakout crossing arms;
// CCI14 with the tick as provisional close must exceed +100 then fade
// to <=+100, then a tick crossing down through the Donchian mid
// enters short, mirrored for long; phase-1 pullback through mid
// cancels, fresh breakout re-arms, otherwise the signal persists
// across days). See turtle.ts for the exact rules. Checkpoint JSON:
// server memory + turtle_checkpoint table + returned `state`.
// ---------------------------------------------------------------------------

const turtleBucketSchema = z.object({
  closed: z.number(),
  winsGross: z.number(),
  grossPnl: z.number(),
  netPnl: z.number(),
  winRateGross: z.number().nullable(),
  avgGross: z.number().nullable(),
  avgNet: z.number().nullable(),
});

const turtleVariantSummarySchema = z.object({
  entries: z.number(),
  entriesLong: z.number(),
  entriesShort: z.number(),
  signalsArmed: z.number(),
  signalsRearmed: z.number(),
  signalsCancelled: z.number(),
  pendingSignal: z
    .object({
      dir: z.enum(["up", "down"]),
      phase: z.union([z.literal(1), z.literal(2)]),
      cciExtremeSeen: z.boolean(),
      armedDay: z.string(),
      armedTs: z.number(),
      breakoutLevel: z.number(),
    })
    .nullable(),
  closed: z.number(),
  closedLong: z.number(),
  closedShort: z.number(),
  winsGross: z.number(),
  winsNet: z.number(),
  winRateGross: z.number().nullable(),
  winRateNet: z.number().nullable(),
  grossPnl: z.number(),
  netPnl: z.number(),
  avgGross: z.number().nullable(),
  avgNet: z.number().nullable(),
  maxDrawdownNet: z.number(),
  maxDrawdownGross: z.number(),
  bestGross: z.number().nullable(),
  worstGross: z.number().nullable(),
  avgHoldCalendarDays: z.number().nullable(),
  avgHoldTradingDays: z.number().nullable(),
  byReason: z.object({
    stop: turtleBucketSchema.extend({
      winsNet: z.number(),
      winRateNet: z.number().nullable(),
    }),
    channel: turtleBucketSchema.extend({
      winsNet: z.number(),
      winRateNet: z.number().nullable(),
    }),
  }),
  bySide: z.object({
    long: turtleBucketSchema,
    short: turtleBucketSchema,
  }),
  segments: z.array(turtleBucketSchema.extend({ label: z.string() })),
  years: z.array(turtleBucketSchema.extend({ year: z.string() })),
  openTrade: z
    .object({
      side: z.enum(["long", "short"]),
      entryTs: z.number(),
      entryDay: z.string(),
      entryPrice: z.number(),
      stopPrice: z.number(),
      atrAtEntry: z.number(),
      entryDayIndex: z.number(),
      lastPrice: z.number().nullable(),
      floatingGross: z.number().nullable(),
    })
    .nullable(),
});

const turtleResultSchema = z.object({
  done: z.boolean(),
  busy: z.boolean(),
  processedDaysThisCall: z.number(),
  computedThroughDay: z.string().nullable(),
  firstDay: z.string().nullable(),
  lastDay: z.string().nullable(),
  totalDays: z.number(),
  error: z.string().nullable(),
  /** JSON checkpoint; pass back as `state` to resume after a restart. */
  state: z.string(),
  /** Null when the call used compact=true (progress only). */
  summary: z
    .object({
      original: turtleVariantSummarySchema,
      improved: turtleVariantSummarySchema,
      ticksProcessed: z.number(),
      completedDays: z.number(),
      lastTick: z
        .object({ ts: z.number(), day: z.string(), price: z.number() })
        .nullable(),
      thresholds: z
        .object({
          h20: z.number(),
          l20: z.number(),
          h10: z.number(),
          l10: z.number(),
          mid: z.number(),
          atr14: z.number(),
        })
        .nullable(),
    })
    .nullable(),
});
type TurtleResult = z.infer<typeof turtleResultSchema>;

let turtleCheckpointJson: string | null = null;
let turtleRunning = false;

async function runTurtleBacktest(
  db: Db,
  args: {
    budgetMs: number;
    maxDays: number;
    reset: boolean;
    state: string | null;
    compact: boolean;
    omitState?: boolean;
  },
): Promise<TurtleResult> {
  const catalogDays = await db
    .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"))
    .orderBy(asc(schema.catalog.date));
  const firstDay = catalogDays[0]?.date ?? null;
  const lastDay = catalogDays[catalogDays.length - 1]?.date ?? null;

  let state: TurtleState = createTurtleState();
  let resumeJson = args.reset ? null : (args.state ?? turtleCheckpointJson);
  if (!resumeJson && !args.reset) {
    const [row] = await db
      .select({ stateJson: schema.turtleCheckpoint.stateJson })
      .from(schema.turtleCheckpoint)
      .where(eq(schema.turtleCheckpoint.id, 1))
      .limit(1);
    resumeJson = row?.stateJson ?? null;
  }
  const saveCheckpoint = async () => {
    const json = JSON.stringify(state);
    turtleCheckpointJson = json;
    await db
      .insert(schema.turtleCheckpoint)
      .values({ id: 1, stateJson: json, updatedAt: Date.now() })
      .onConflictDoUpdate({
        target: schema.turtleCheckpoint.id,
        set: { stateJson: sql`excluded.state_json`, updatedAt: sql`excluded.updated_at` },
      });
  };
  if (resumeJson) {
    try {
      const parsed = JSON.parse(resumeJson) as TurtleState;
      if (parsed.version === 1 && parsed.original && parsed.improved) {
        state = parsed;
      }
    } catch {
      // Unusable checkpoint: start over rather than guess.
    }
  }
  const result = (
    processedDaysThisCall: number,
    busy: boolean,
    error: string | null,
  ): TurtleResult => ({
    done: lastDay !== null && state.lastDay === lastDay,
    busy,
    processedDaysThisCall,
    computedThroughDay: state.lastDay,
    firstDay,
    lastDay,
    totalDays: catalogDays.length,
    error,
    state: args.omitState ? "" : JSON.stringify(state),
    summary: args.compact
      ? null
      : (summarizeTurtle(state) as TurtleSummary),
  });

  if (turtleRunning) return result(0, true, null);
  const startIdx = state.lastDay
    ? catalogDays.findIndex((d) => d.date === state.lastDay) + 1
    : 0;
  if (state.lastDay && startIdx === 0) {
    return result(
      0,
      false,
      `checkpoint 日期 ${state.lastDay} 不在已匯入交易日清單，請 reset=true 重跑。`,
    );
  }
  const pending = catalogDays.slice(startIdx, startIdx + args.maxDays);
  if (pending.length === 0) {
    await saveCheckpoint();
    return result(0, false, null);
  }

  turtleRunning = true;
  try {
    const deadline = Date.now() + args.budgetMs;
    const PREFETCH = 24;
    type FetchOutcome =
      | { ok: true; outcome: Awaited<ReturnType<typeof downloadAndParseDay>> }
      | { ok: false; error: string };
    const fetches = new Map<number, Promise<FetchOutcome>>();
    const controllers = new Map<number, AbortController>();
    const startFetch = (i: number) => {
      const target = pending[i];
      if (!target || fetches.has(i)) return;
      const controller = new AbortController();
      controllers.set(i, controller);
      fetches.set(
        i,
        (async (): Promise<FetchOutcome> => {
          let lastError = "未知錯誤";
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, attempt * 4000));
            }
            if (controller.signal.aborted) {
              return { ok: false, error: "已取消" };
            }
            try {
              const outcome = await loadDayCached(db, target.date, target.fileId, {
                signal: controller.signal,
              });
              return { ok: true, outcome };
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
              if (controller.signal.aborted) break;
            }
          }
          return { ok: false, error: lastError };
        })(),
      );
    };
    for (let i = 0; i < Math.min(PREFETCH, pending.length); i++) startFetch(i);

    let processedDays = 0;
    let error: string | null = null;
    try {
      for (let i = 0; i < pending.length; i++) {
        if (processedDays > 0 && Date.now() >= deadline) break;
        while (tickFetchesActive > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (processedDays > 0 && Date.now() >= deadline) break;
        const target = pending[i];
        if (!target) break;
        startFetch(i + PREFETCH);
        const fetched = await fetches.get(i);
        fetches.delete(i);
        controllers.delete(i);
        let outcome = fetched && fetched.ok ? fetched.outcome : null;
        if (!outcome) {
          const refreshedId = await refreshCatalogFileId(db, target.date).catch(
            () => null,
          );
          if (refreshedId && refreshedId !== target.fileId) {
            outcome = await loadDayCached(db, target.date, refreshedId).catch(
              () => null,
            );
          }
        }
        if (!outcome) {
          error = `${target.date} tick 下載失敗（${fetched && !fetched.ok ? fetched.error : "未知錯誤"}），停在此日之前，可重試續跑。`;
          break;
        }
        if (outcome.kind === "fake") {
          error = `${target.date} tick 檔案異常（非交易日假檔案），停在此日之前。`;
          break;
        }
        for (let t = 0; t < outcome.tickTs.length; t++) {
          applyTurtleTick(state, {
            ts: outcome.tickTs[t] ?? 0,
            day: target.date,
            price: outcome.tickP[t] ?? 0,
          });
        }
        state.lastDay = target.date;
        state.daysProcessed++;
        turtleCheckpointJson = JSON.stringify(state);
        processedDays++;
        if (processedDays % 25 === 0) await saveCheckpoint();
      }
    } finally {
      for (const controller of controllers.values()) controller.abort();
    }
    await saveCheckpoint();
    return result(processedDays, false, error);
  } finally {
    turtleRunning = false;
  }
}

// ---------------------------------------------------------------------------
// B組交易點 (getBTradePoints): entry/exit markers for the B
// variant (entry = tick cross up through the daily MAXMA only,
// ladder giveback take-profit, no session-end forced close) on
// the 5m chart. Trades are computed by the full-history tick
// stream (runDashedCrossBacktest, same download/parse pipeline
// and simulator as the backtest) from the first trading day
// forward, chunked and resumable via per-day checkpoints, and
// cached in b_trade_points / b_trade_coverage; the chart
// queries only the visible range. A mid-history warm-up reset
// is not provably exact under the giveback take-profit — an
// unknown pre-segment position whose maximum profit is large
// can stay open through any bounded warm-up — so the stream
// advances in the BACKGROUND in bounded chunks
// (kickBBackgroundAdvance, kicked by chart reads, progress
// polls and prewarm hand-off; no periodic schedule) and chart
// reads only ever read the cache and report progress; a read
// never computes inside the request, so it cannot time out or
// starve the lightweight 前60K query. The previous-definition
// cache was purged by migration 0039 (daily-MAXMA-cross-only
// entry) so markers never mix definitions.
// ---------------------------------------------------------------------------

const bTradePointSchema = z.object({
  entryTs: z.number(),
  entryDay: z.string(),
  entryTickIdx: z.number(),
  entryBucketS: z.number(),
  entryPrice: z.number(),
  stopPrice: z.number(),
  level: z.number(),
  keyClosePrice: z.number(),
  exitTs: z.number().nullable(),
  exitDay: z.string().nullable(),
  exitBucketS: z.number().nullable(),
  exitPrice: z.number().nullable(),
  exitReason: z.enum(["stop", "takeProfitGiveback", "daySessionEnd", "nightSessionEnd"]).nullable(),
  gross: z.number().nullable(),
  // 出場前最高獲利（浮盈）: max tick profit while holding (highest
  // holding tick - entry price, >= 0). Null only on pre-0026 rows
  // the background backfill has not reached yet.
  maxProfit: z.number().nullable(),
});
type BTradePoint = z.infer<typeof bTradePointSchema>;

function dayOfBucketS(s: number): string {
  const d = new Date(Math.floor(s / SESSION_MINUTES) * 86400000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

function epochDayOfDay(day: string): number {
  return Math.floor(
    Date.UTC(
      Number(day.slice(0, 4)),
      Number(day.slice(5, 7)) - 1,
      Number(day.slice(8, 10)),
    ) / 86400000,
  );
}

// Live progress of the B computation currently holding the lock, so
// the client can show 已處理 x/y 個交易日 instead of an indefinite
// 載入中 while a cold range downloads tick files. Module-level: the
// progress action reads it without queueing behind the compute lock.
interface BComputeProgress {
  active: boolean;
  startedAt: number;
  daysDone: number;
  daysTotal: number;
  currentDay: string | null;
  downloadedDays: number;
}
let bComputeProgress: BComputeProgress = {
  active: false,
  startedAt: 0,
  daysDone: 0,
  daysTotal: 0,
  currentDay: null,
  downloadedDays: 0,
};


// Background catch-up of the full-history B stream. Chart reads
// (getBTradePoints) NEVER compute inside the request: they read the
// cache, return immediately with progress, and kick this background
// loop when the visible range is not covered yet. The loop advances
// the stream in bounded chunks (checkpointed per day, so a server
// restart resumes) until it reaches the latest trading day. There
// is no periodic prewarm schedule (removed at the user's request;
// only the daily 07:56 import+prewarm remains), so this loop is
// also kicked by prewarmBRecentDays when its bounded budget ends
// before catch-up completes — one kick runs to completion. A chunk
// error (e.g. a day download failing after its own retries) no
// longer stops the loop for good: it retries with backoff a few
// times, resetting the counter whenever a chunk makes progress, so
// a transient Drive stall cannot freeze coverage until the next
// chart open. Drive download-quota blocks (observed 2026-12-18:
// coverage froze at 1,193/3,910, next day 2015-11-05 returning a
// "Quota exceeded" HTML page misread as a fake file) last hours,
// far beyond the generic retry budget, and there is deliberately
// no periodic schedule to re-kick the loop — so quota errors get
// their own long escalating backoff (1m doubling to a 15m cap,
// up to ~2 days of waits) inside this one kick, resuming from the
// per-day checkpoint the moment the quota resets. A server
// restart during the wait is still covered: the next chart read /
// progress poll / daily prewarm re-kicks. Single-flight via
// bBackgroundRunning + the stream's own dashedCrossRunning guard;
// download timeouts (fetchBytesWithTimeout) bound every chunk, so
// the flags cannot wedge on a hung connection.
let bBackgroundRunning = false;
let bBackgroundError: string | null = null;
function kickBBackgroundAdvance(db: Db): void {
  if (bBackgroundRunning || dashedCrossRunning) return;
  bBackgroundRunning = true;
  bBackgroundError = null;
  void (async () => {
    let consecutiveErrors = 0;
    let quotaWaits = 0;
    try {
      for (let chunk = 0; chunk < 5000; chunk++) {
        const advanced = await runDashedCrossBacktest(db, {
          budgetMs: 90000,
          maxDays: 5000,
          reset: false,
          state: null,
          compact: true,
          omitState: true,
        });
        if (advanced.done) break;
        if (advanced.processedDaysThisCall > 0) {
          consecutiveErrors = 0;
          quotaWaits = 0;
        }
        if (advanced.error) {
          bBackgroundError = advanced.error;
          if (/配額|quota/i.test(advanced.error)) {
            quotaWaits++;
            if (quotaWaits > 200) break;
            const waitMs = Math.min(
              15 * 60000,
              60000 * 2 ** Math.min(quotaWaits - 1, 4),
            );
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          consecutiveErrors++;
          if (consecutiveErrors > 5) break;
          await new Promise((r) => setTimeout(r, consecutiveErrors * 30000));
          continue;
        }
        if (advanced.busy) {
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        if (advanced.processedDaysThisCall === 0) break;
        consecutiveErrors = 0;
        bBackgroundError = null;
        await new Promise((r) => setTimeout(r, 250));
      }
    } catch (err) {
      bBackgroundError = err instanceof Error ? err.message : String(err);
    } finally {
      bBackgroundRunning = false;
    }
  })();
}

/**
 * Cache-only B trade-point read for the visible range: aggregate
 * counts + the overlapping cached trades, no tick downloads, no
 * simulation, no lock queueing behind the background stream.
 * complete=false means the full-history stream has not reached part
 * of the range yet; the caller kicks the background advance and the
 * client polls this read until complete.
 */
async function readBTradePointsCache(db: Db, fromS: number, toS: number) {
  const startedAt = Date.now();
  const fromDay = dayOfBucketS(fromS);
  const toDay = dayOfBucketS(toS);
  const [catAgg] = await db
    .select({ n: count(), last: max(schema.catalog.date) })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"));
  const [rangeAgg] = await db
    .select({ n: count() })
    .from(schema.catalog)
    .where(
      and(
        eq(schema.catalog.status, "imported"),
        gte(schema.catalog.date, fromDay),
        lte(schema.catalog.date, toDay),
      ),
    );
  const [covAgg] = await db
    .select({ n: count(), last: max(schema.bTradeCoverage.day) })
    .from(schema.bTradeCoverage);
  const [covRange] = await db
    .select({ n: count() })
    .from(schema.bTradeCoverage)
    .where(
      and(
        gte(schema.bTradeCoverage.day, fromDay),
        lte(schema.bTradeCoverage.day, toDay),
      ),
    );
  const daysInRange = rangeAgg?.n ?? 0;
  const coveredDays = Math.min(covRange?.n ?? 0, daysInRange);
  const rows = await db
    .select()
    .from(schema.bTradePoints)
    .where(
      and(
        lte(schema.bTradePoints.entryBucketS, toS),
        or(
          gte(schema.bTradePoints.exitBucketS, fromS),
          and(
            isNull(schema.bTradePoints.exitTs),
            gte(schema.bTradePoints.entryBucketS, fromS - SESSION_MINUTES * 62),
          ),
        ),
      ),
    )
    .orderBy(asc(schema.bTradePoints.entryTs))
    .limit(30000);
  return {
    trades: rows.map((r) => ({
      entryTs: r.entryTs,
      entryDay: r.entryDay,
      entryTickIdx: r.entryTickIdx,
      entryBucketS: r.entryBucketS,
      entryPrice: r.entryPrice,
      stopPrice: r.stopPrice,
      level: r.level,
      keyClosePrice: r.keyClosePrice,
      exitTs: r.exitTs,
      exitDay: r.exitDay,
      exitBucketS: r.exitBucketS,
      exitPrice: r.exitPrice,
      exitReason: r.exitReason,
      gross: r.gross,
      maxProfit: r.maxProfit,
    })),
    daysInRange,
    coveredDays,
    downloadedDays: 0,
    resetDay: null as string | null,
    lastCatalogDay: catAgg?.last ?? null,
    coveredThroughDay: covAgg?.last ?? null,
    coverageDays: covAgg?.n ?? 0,
    totalDays: catAgg?.n ?? 0,
    complete: coveredDays >= daysInRange,
    computing: bBackgroundRunning || dashedCrossRunning || bComputeProgress.active,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Backfill max_profit （出場前最高獲利/浮盈） on B rows written
 * before migration 0026, reading the tick cache only — the trades
 * themselves are never rewritten. Per exit day (newest first, so
 * the明細表 last page fills first): resume the B simulator from
 * the previous trading day's b_trade_coverage checkpoint (the
 * exact state the full-history stream had at that day's start),
 * replay that day's cached TX near-month ticks in original row
 * order, and for each simulated closed trade verify it matches
 * the stored row field-for-field (entry/exit ts+price, reason,
 * gross, stop) before updating max_profit alone; a mismatch
 * leaves the row null and surfaces an error instead of guessing.
 * An open row takes the latest coverage checkpoint's open-trade
 * maxProfit when the identity matches. Idempotent and resumable:
 * progress is exactly the remaining null rows, so a restart or a
 * second kick continues where it stopped. Runs as a single-flight
 * background loop kicked by明細表 reads and prewarm; failed days
 * cool down for 10 minutes so polling cannot hot-loop on them.
 */
let bMaxProfitBackfillRunning = false;
let bMaxProfitBackfillError: string | null = null;
const bMaxProfitFailedAt = new Map<string, number>();

async function countBMaxProfitMissing(db: Db): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(schema.bTradePoints)
    .where(isNull(schema.bTradePoints.maxProfit));
  return row?.n ?? 0;
}

async function backfillBMaxProfitDay(
  db: Db,
  day: string,
): Promise<{ updated: number; mismatches: string[] }> {
  const bp = schema.bTradePoints;
  const [dayRow] = await db
    .select({ fileId: schema.catalog.fileId })
    .from(schema.catalog)
    .where(
      and(eq(schema.catalog.date, day), eq(schema.catalog.status, "imported")),
    )
    .limit(1);
  if (!dayRow) throw new Error(`${day} 不在已匯入交易日清單`);
  const [prevRow] = await db
    .select({ date: schema.catalog.date })
    .from(schema.catalog)
    .where(
      and(eq(schema.catalog.status, "imported"), lt(schema.catalog.date, day)),
    )
    .orderBy(desc(schema.catalog.date))
    .limit(1);
  let state: DashedCrossState;
  if (!prevRow) {
    state = createDashedCrossState("prev60WickTop");
  } else {
    const [cov] = await db
      .select({ stateJson: schema.bTradeCoverage.stateJson })
      .from(schema.bTradeCoverage)
      .where(eq(schema.bTradeCoverage.day, prevRow.date))
      .limit(1);
    if (!cov) {
      throw new Error(`${day} 前一交易日 ${prevRow.date} 無B checkpoint，無法exact重播`);
    }
    const parsed = JSON.parse(cov.stateJson) as DashedCrossState;
    if (parsed.version !== 29 || parsed.levelMode !== "prev60WickTop") {
      throw new Error(`${prevRow.date} B checkpoint 版本不符（version=${parsed.version}）`);
    }
    state = parsed;
  }
  // Read the tick cache; only a cache miss falls through to the
  // single loadDayCached pipeline (download once, extract TX近月，
  // store), never a re-download of a cached day.
  const cached = await readTickCacheColumns(db, day);
  let tickTs: number[];
  let tickP: number[];
  if (cached) {
    tickTs = cached.cols.tickTs;
    tickP = cached.cols.tickP;
  } else {
    const outcome = await loadDayCached(db, day, dayRow.fileId);
    if (outcome.kind === "fake") throw new Error(`${day} tick 檔案異常（假檔案）`);
    tickTs = outcome.tickTs;
    tickP = outcome.tickP;
  }
  const dayBaseS = epochDayOfDay(day) * SESSION_MINUTES;
  const closed: NonNullable<DashedCrossState["lastExit"]>[] = [];
  const collect = (r: "entry" | "exit" | null) => {
    if (r === "exit" && state.lastExit) closed.push(state.lastExit);
  };
  for (let t = 0; t < tickTs.length; t++) {
    if (t % 20000 === 19999) {
      await new Promise((r) => setTimeout(r, 0));
    }
    const ts = tickTs[t] ?? 0;
    const offset = Math.max(0, sessionOffsetFromTs(ts));
    collect(
      applyDashedCrossTick(state, {
        ts,
        day,
        price: tickP[t] ?? 0,
        bucketS5: dayBaseS + Math.floor(offset / 5) * 5,
        bucketS60: dayBaseS + Math.floor(offset / 60) * 60,
        dayTickIdx: t,
      }),
    );
  }
  let updated = 0;
  const mismatches: string[] = [];
  for (const e of closed) {
    const entryTickIdx = e.entryDayTickIdx ?? -1;
    const [row] = await db
      .select()
      .from(bp)
      .where(and(eq(bp.entryDay, e.entryDay), eq(bp.entryTickIdx, entryTickIdx)))
      .limit(1);
    if (!row) {
      mismatches.push(`${e.entryDay}#${entryTickIdx} 重播有交易但明細無此列`);
      continue;
    }
    if (row.maxProfit !== null) continue;
    const reason = e.reason === "closeBelowMin" ? "stop" : e.reason;
    if (
      row.entryTs !== e.entryTs ||
      row.entryPrice !== e.entryPrice ||
      row.exitTs !== e.exitTs ||
      row.exitDay !== e.exitDay ||
      row.exitPrice !== e.exitPrice ||
      row.exitReason !== reason ||
      row.gross !== e.gross ||
      row.stopPrice !== e.stopPrice
    ) {
      mismatches.push(
        `${e.entryDay}#${entryTickIdx} 重播與明細不符（進${e.entryPrice}@${e.entryTs} 出${e.exitPrice}@${e.exitTs} ${reason} 毛${e.gross} vs 明細進${row.entryPrice}@${row.entryTs} 出${row.exitPrice}@${row.exitTs} ${row.exitReason} 毛${row.gross}），未寫入`,
      );
      continue;
    }
    await db
      .update(bp)
      .set({ maxProfit: e.maxProfit ?? 0 })
      .where(
        and(
          eq(bp.entryDay, e.entryDay),
          eq(bp.entryTickIdx, entryTickIdx),
          isNull(bp.maxProfit),
        ),
      );
    updated++;
  }
  // Any still-null closed row exiting this day was not reproduced
  // by the replay: surface it rather than leaving a silent hole.
  const [remaining] = await db
    .select({ n: count() })
    .from(bp)
    .where(
      and(
        eq(bp.exitDay, day),
        isNull(bp.maxProfit),
        sql`${bp.exitTs} is not null`,
      ),
    );
  if ((remaining?.n ?? 0) > 0 && mismatches.length === 0) {
    mismatches.push(`${day} 仍有 ${remaining?.n} 筆出場交易重播未產生，未寫入`);
  }
  return { updated, mismatches };
}

function kickBMaxProfitBackfill(db: Db): void {
  if (bMaxProfitBackfillRunning) return;
  bMaxProfitBackfillRunning = true;
  void (async () => {
    try {
      // Open row (at most one in practice): exact current max
      // profit from the latest coverage checkpoint's open trade.
      const bp = schema.bTradePoints;
      const openRows = await db
        .select()
        .from(bp)
        .where(and(isNull(bp.maxProfit), isNull(bp.exitTs)));
      if (openRows.length > 0) {
        const [cov] = await db
          .select({ stateJson: schema.bTradeCoverage.stateJson })
          .from(schema.bTradeCoverage)
          .orderBy(desc(schema.bTradeCoverage.day))
          .limit(1);
        const open = cov
          ? (JSON.parse(cov.stateJson) as DashedCrossState).open
          : null;
        for (const row of openRows) {
          if (
            !open ||
            open.entryDay !== row.entryDay ||
            (open.entryDayTickIdx ?? -1) !== row.entryTickIdx
          ) {
            bMaxProfitBackfillError = `未平倉 ${row.entryDay}#${row.entryTickIdx} 與最新B checkpoint持倉不符，最高浮盈待串流更新`;
            continue;
          }
          await db
            .update(bp)
            .set({ maxProfit: open.maxProfit })
            .where(
              and(
                eq(bp.entryDay, row.entryDay),
                eq(bp.entryTickIdx, row.entryTickIdx),
                isNull(bp.maxProfit),
              ),
            );
        }
      }
      for (;;) {
        const dayRows = await db
          .select({ day: bp.exitDay })
          .from(bp)
          .where(and(isNull(bp.maxProfit), sql`${bp.exitTs} is not null`))
          .groupBy(bp.exitDay)
          .orderBy(desc(bp.exitDay));
        const now = Date.now();
        const days = dayRows
          .map((r) => r.day)
          .filter(
            (d): d is string =>
              d !== null && now - (bMaxProfitFailedAt.get(d) ?? 0) > 600000,
          );
        if (days.length === 0) break;
        let progressed = false;
        for (const day of days.slice(0, 25)) {
          try {
            const { updated, mismatches } = await backfillBMaxProfitDay(db, day);
            if (updated > 0) progressed = true;
            if (mismatches.length > 0) {
              bMaxProfitFailedAt.set(day, Date.now());
              bMaxProfitBackfillError = mismatches.join("；");
            } else {
              bMaxProfitFailedAt.delete(day);
            }
          } catch (err) {
            bMaxProfitFailedAt.set(day, Date.now());
            bMaxProfitBackfillError =
              err instanceof Error ? err.message : String(err);
          }
          // Yield between days: this runs behind the open chart.
          await new Promise((r) => setTimeout(r, 0));
        }
        if (!progressed && days.length <= 25) break;
      }
      if ((await countBMaxProfitMissing(db)) === 0) {
        bMaxProfitBackfillError = null;
      }
    } catch (err) {
      bMaxProfitBackfillError = err instanceof Error ? err.message : String(err);
    } finally {
      bMaxProfitBackfillRunning = false;
    }
  })();
}

/**
 * Precompute B trade points for the most recent `days` imported
 * trading days so opening the 5m chart reads the cache instead of
 * downloading tick files on first view. Resumes from covered
 * checkpoints, so repeat calls only compute newly imported days.
 * Runs under the same compute lock as on-demand range requests.
 */
async function prewarmBRecentDays(db: Db, days: number, budgetMs = 240000) {
  const recent = await db
    .select({ date: schema.catalog.date })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"))
    .orderBy(desc(schema.catalog.date))
    .limit(days);
  const latest = recent[0]?.date ?? null;
  const earliest = recent[recent.length - 1]?.date ?? null;
  if (!latest || !earliest) {
    return {
      daysInRange: 0,
      coveredDays: 0,
      downloadedDays: 0,
      resetDay: null,
      lastCatalogDay: null,
      coveredThroughDay: null,
      elapsedMs: 0,
      tradesInRange: 0,
    };
  }
  const fromS = epochDayOfDay(earliest) * SESSION_MINUTES;
  const toS = epochDayOfDay(latest) * SESSION_MINUTES + SESSION_MINUTES - 1;
  const startedAt = Date.now();
  // Advance the exact full-history stream within the budget (it
  // writes B coverage per day); once caught up this only processes
  // newly imported days. If the background loop already holds the
  // stream this returns busy immediately and we just report cache
  // progress. Never computes a range inside the call beyond the
  // bounded stream chunk.
  const advanced = await runDashedCrossBacktest(db, {
    budgetMs,
    maxDays: 5000,
    reset: false,
    state: null,
    compact: true,
    omitState: true,
  });
  const result = await readBTradePointsCache(db, fromS, toS);
  // Hand off to the background loop when the bounded budget ended
  // before catch-up completed (or another runner held the stream):
  // without a periodic schedule, nothing else would continue the
  // stream until the next chart open, which is how coverage froze
  // part-way. The kick is a no-op while a runner is active; that
  // runner's own completion/error path or the next progress poll
  // re-kicks if needed.
  if (
    result.lastCatalogDay !== null &&
    result.coveredThroughDay !== result.lastCatalogDay
  ) {
    kickBBackgroundAdvance(db);
  }
  return {
    daysInRange: result.daysInRange,
    coveredDays: result.coveredDays,
    downloadedDays: advanced.processedDaysThisCall,
    resetDay: result.resetDay,
    lastCatalogDay: result.lastCatalogDay,
    coveredThroughDay: result.coveredThroughDay,
    elapsedMs: Date.now() - startedAt,
    tradesInRange: result.trades.length,
  };
}

export const Actions = {
  getStatus: defineAction({
    description:
      "回傳台指期資料覆蓋範圍（最早/最新交易日、交易日數、各週期K棒數）、匯入進度與最新收盤資訊。",
    request: z.object({}),
    response: statusSchema,
    async handler(ctx): Promise<Status> {
      return readStatus(ctx.db<typeof schema>());
    },
  }),

  importData: defineAction({
    description:
      "增量匯入新交易日逐筆資料並彙整台指期近月1分/5分/60分/日K存入資料庫，固定順序（使用者規定2026-12-18：期交所優先、沒有才找Drive）：先探測期交所官方「前30個交易日期貨每筆成交資料」Daily_YYYY_MM_DD.zip 的新交易日（只補最新已匯入日之後、今日檔案17:00台北時間後才探測），期交所沒有的再查使用者提供的公開 Drive 資料夾（TaifexRPT，refreshCatalog 重新掃描）；所有下載共用單一管線 loadDayCached（下載→提取台指TX近月→高壓縮存檔），近30交易日內一律先抓期交所、抓不到才落到Drive，舊檔自然走Drive，同一解析口徑（近月最小到期、原始列順序、夜盤歸次一交易日）、不重抓歷史。taifexDates/driveDates/cachedDates 分別為本次實際由期交所下載/Drive下載/tick快取匯入的日期（介面顯示來源）。可分批續跑（budgetMs/maxFiles），dates 可指定重匯特定日期（同樣期交所優先）。已快取日期永不重新下載；匯入後背景分批補齊歷史tick快取（配額限制下慢慢補，不新增排程）。",
    request: z.object({
      budgetMs: z.number().int().min(1000).max(540000).default(45000),
      maxFiles: z.number().int().min(1).max(5000).default(400),
      refreshCatalog: z.boolean().default(false),
      dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).optional(),
    }),
    response: z.object({
      processed: z.number(),
      imported: z.number(),
      fake: z.number(),
      failed: z.number(),
      // Dates that failed this run, so the client can tell a new
      // trading day's failure from a known permanently-damaged old
      // file (e.g. 2026-11-23) being retried again.
      failedDates: z.array(z.string()),
      // Actual source of each day imported this run （介面顯示來源）:
      // downloaded from TAIFEX (tried first) / from Drive (fallback
      // or older than TAIFEX's ~30-trading-day window) / served
      // from the persistent tick cache with no download.
      taifexDates: z.array(z.string()),
      driveDates: z.array(z.string()),
      cachedDates: z.array(z.string()),
      status: statusSchema,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await runImport(db, args);
      kickTickCacheBackfill(db);
      ctx.invalidateQueries();
      return { ...result, status: await readStatus(db) };
    },
  }),

  getBars: defineAction({
    description:
      "查詢指定週期（日K/60分/5分/1分）在 endS（含）之前的最後 limit 根K棒（由舊到新），供看盤與指標暖身使用。",
    request: z.object({
      tf: tfSchema,
      endS: z.number().int().nullable().default(null),
      limit: z.number().int().min(1).max(3000).default(1800),
    }),
    response: z.object({
      bars: z.array(barSchema),
      hasMoreBefore: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const table = tableFor(args.tf);
      const rows = await db
        .select()
        .from(table)
        .where(args.endS === null ? undefined : lte(table.s, args.endS))
        .orderBy(desc(table.s))
        .limit(args.limit + 1);
      const hasMoreBefore = rows.length > args.limit;
      const bars = rows.slice(0, args.limit).reverse().map(toBar);
      return { bars, hasMoreBefore };
    },
  }),

  getBarsAfter: defineAction({
    description:
      "查詢指定週期在 afterS 之後（且不超過 upToS）的K棒（由舊到新），供回測播放與向右平移載入。",
    request: z.object({
      tf: tfSchema,
      afterS: z.number().int(),
      upToS: z.number().int().nullable().default(null),
      limit: z.number().int().min(1).max(3000).default(500),
    }),
    response: z.object({
      bars: z.array(barSchema),
      hasMoreAfter: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const table = tableFor(args.tf);
      const rows = await db
        .select()
        .from(table)
        .where(
          args.upToS === null
            ? gt(table.s, args.afterS)
            : and(gt(table.s, args.afterS), lte(table.s, args.upToS)),
        )
        .orderBy(asc(table.s))
        .limit(args.limit + 1);
      const hasMoreAfter = rows.length > args.limit;
      return { bars: rows.slice(0, args.limit).map(toBar), hasMoreAfter };
    },
  }),

  get60mOpens: defineAction({
    description:
      "查詢 bars_60m 在 [fromS, toS]（含）區間內每根 60分K 的 bucket key s（由舊到新），供 5分K 圖對齊所在 60K 區間使用；5K 的所在區間 bucket = floor(s/60)*60。回傳 prevCloses：每個 bucket 的前一根已完成 60K（bars_60m 序列中緊鄰上一根，跨 session 亦取上一根）收盤價，供 5分K 圖標示前60K收盤白色虛線階梯線（橫跨當根區間 12 根 5K）；無前一根時 close 為 null。另回傳 prevWicks：同一前一根的下影線區域 [low, min(open, close)]，供投影前一60K下影線色帶；無前一根時 low/high 為 null。opens（每根 bucket 自身開盤價）為相容既有呼叫者保留，介面虛線已改用 prevCloses。前一根已完成、不回傳當前 bucket 的收盤/最低，回測 forming bar 無未來資料洩漏。",
    request: z.object({
      fromS: z.number().int(),
      toS: z.number().int(),
    }),
    response: z.object({
      opens: z.array(z.object({ s: z.number(), o: z.number() })),
      prevCloses: z.array(
        z.object({
          s: z.number(),
          prevS: z.number().nullable(),
          close: z.number().nullable(),
        }),
      ),
      prevWicks: z.array(
        z.object({
          s: z.number(),
          prevS: z.number().nullable(),
          low: z.number().nullable(),
          high: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Lightweight by construction: clamp to the newest 3,000
      // buckets in range (the client asks for visible + margin;
      // anything wider keeps the latest buckets, never truncates
      // them away) so this read always returns fast and can never
      // queue behind heavy background computation.
      const MAX_BUCKETS = 3000;
      const fromS = Math.max(args.fromS, args.toS - 60 * MAX_BUCKETS);
      const descRows = await db
        .select({
          s: schema.bars60m.s,
          o: schema.bars60m.o,
          c: schema.bars60m.c,
          l: schema.bars60m.l,
        })
        .from(schema.bars60m)
        .where(and(gte(schema.bars60m.s, fromS), lte(schema.bars60m.s, args.toS)))
        .orderBy(desc(schema.bars60m.s))
        .limit(MAX_BUCKETS);
      const rows = descRows.reverse();
      // The first returned bucket's previous 60m bar sits before it
      // (possibly across a session/weekend gap in s), so fetch the one
      // immediately preceding row in sequence as well.
      const firstS = rows[0]?.s ?? fromS;
      const [prevBefore] = await db
        .select({
          s: schema.bars60m.s,
          o: schema.bars60m.o,
          c: schema.bars60m.c,
          l: schema.bars60m.l,
        })
        .from(schema.bars60m)
        .where(lt(schema.bars60m.s, firstS))
        .orderBy(desc(schema.bars60m.s))
        .limit(1);
      const opens = rows.map((row) => ({ s: row.s, o: row.o }));
      const prevCloses = rows.map((row, i) => {
        const prev = i > 0 ? rows[i - 1] : prevBefore;
        return {
          s: row.s,
          prevS: prev?.s ?? null,
          close: prev ? prev.c : null,
        };
      });
      const prevWicks = rows.map((row, i) => {
        const prev = i > 0 ? rows[i - 1] : prevBefore;
        return {
          s: row.s,
          prevS: prev?.s ?? null,
          low: prev ? prev.l : null,
          high: prev ? Math.min(prev.o, prev.c) : null,
        };
      });
      return { opens, prevCloses, prevWicks };
    },
  }),

  getRangeInfo: defineAction({
    description:
      "回傳指定週期在交易日範圍內的首根/末根K棒位置與總根數（upToS 可算已揭示根數），供回測範圍與進度使用。",
    request: z.object({
      tf: tfSchema,
      fromDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      toDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      upToS: z.number().int().nullable().default(null),
    }),
    response: z.object({
      firstS: z.number().nullable(),
      lastS: z.number().nullable(),
      count: z.number(),
      countUpTo: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const table = tableFor(args.tf);
      const inRange = and(
        gte(table.tradingDay, args.fromDay),
        lte(table.tradingDay, args.toDay),
      );
      const [agg] = await db
        .select({ firstS: min(table.s), lastS: max(table.s), n: count() })
        .from(table)
        .where(inRange);
      let countUpTo = 0;
      if (args.upToS !== null) {
        const [row] = await db
          .select({ n: count() })
          .from(table)
          .where(and(inRange, lte(table.s, args.upToS)));
        countUpTo = row?.n ?? 0;
      }
      return {
        firstS: agg?.firstS ?? null,
        lastS: agg?.lastS ?? null,
        count: agg?.n ?? 0,
        countUpTo,
      };
    },
  }),

  getBacktestInfo: defineAction({
    description:
      "回傳回測日期範圍內已匯入的交易日清單與各日 tick 總數（供逐筆回測進度與跳轉定位），tick 數來自匯入時同一套解析的計數。",
    request: z.object({
      fromDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      toDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: z.object({
      days: z.array(z.string()),
      tickCounts: z.array(z.number()),
      totalTicks: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const dayRows = await db
        .select({ day: schema.bars1d.tradingDay })
        .from(schema.bars1d)
        .where(
          and(
            gte(schema.bars1d.tradingDay, args.fromDay),
            lte(schema.bars1d.tradingDay, args.toDay),
          ),
        )
        .orderBy(asc(schema.bars1d.s));
      const catRows = await db
        .select({ date: schema.catalog.date, ticks: schema.catalog.ticks })
        .from(schema.catalog)
        .where(
          and(
            gte(schema.catalog.date, args.fromDay),
            lte(schema.catalog.date, args.toDay),
            eq(schema.catalog.status, "imported"),
          ),
        );
      const ticksByDate = new Map(catRows.map((r) => [r.date, r.ticks]));
      const days = dayRows.map((r) => r.day);
      const tickCounts = days.map((d) => ticksByDate.get(d) ?? 0);
      return {
        days,
        tickCounts,
        totalTicks: tickCounts.reduce((a, b) => a + b, 0),
      };
    },
  }),

  getDayTicks: defineAction({
    description:
      "回傳單一交易日的台指期近月逐筆 tick 供逐筆回測播放（緊湊欄位陣列）：先讀持久tick快取（tick_cache，無損壓縮、原始列順序），未快取才下載原始檔提取TX近月tick（夜盤歸屬次一交易日、略過價差列）並存入快取，已快取日期永不重新下載；fake=true 表示該日為非交易日假檔案。",
    request: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: dayTicksSchema,
    async handler(ctx, args): Promise<DayTicks> {
      const cached = dayTicksCache.get(args.date);
      if (cached) {
        // Refresh LRU position.
        dayTicksCache.delete(args.date);
        dayTicksCache.set(args.date, cached);
        return cached;
      }
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select({ fileId: schema.catalog.fileId, status: schema.catalog.status })
        .from(schema.catalog)
        .where(eq(schema.catalog.date, args.date))
        .limit(1);
      if (!row) throw new Error(`資料目錄中沒有 ${args.date} 的檔案`);
      if (row.status === "fake") {
        return {
          date: args.date,
          contract: null,
          fake: true,
          count: 0,
          volume: 0,
          t0: 0,
          dt: [],
          p: [],
          q: [],
        };
      }
      const outcome = await loadDayCached(db, args.date, row.fileId, {
        priority: true,
      });
      if (outcome.kind === "fake") {
        return {
          date: args.date,
          contract: null,
          fake: true,
          count: 0,
          volume: 0,
          t0: 0,
          dt: [],
          p: [],
          q: [],
        };
      }
      const t0 = outcome.tickTs[0] ?? 0;
      const dt = outcome.tickTs.map((t, i) =>
        i === 0 ? 0 : t - (outcome.tickTs[i - 1] ?? t),
      );
      const result: DayTicks = {
        date: args.date,
        contract: outcome.contract,
        fake: false,
        count: outcome.ticks,
        volume: outcome.volume,
        t0,
        dt,
        p: outcome.tickP,
        q: outcome.tickQ,
      };
      dayTicksCache.set(args.date, result);
      while (dayTicksCache.size > 4) {
        const oldest = dayTicksCache.keys().next().value;
        if (oldest === undefined) break;
        dayTicksCache.delete(oldest);
      }
      return result;
    },
  }),

  getStrategyTickTrades: defineAction({
    description:
      "回傳一般模式日K用的逐tick預算策略交易（策略一/二 × mask=none 無遮罩 / er 單ER遮罩 / combo ER+CHOP+重疊組合遮罩（僅策略二）/ er-stop300 策略一＋ER＋停損300（僅策略一，預設出場模式）六種組合之一；遮罩只做多，進場需前一交易日日K ER20>0.2，組合遮罩另需 CHOP14<50 且重疊率<0.6（門檻皆用進場日之前已完成日K的離線定義：ER20=|close[-1]-close[-21]|/近20日|收盤差|和、CHOP14=100*log10(近14日TR和/(14日最高-最低))/log10(14)且TR用前收盤、重疊率=最近5根已完成日K各自與前一根重疊長度/自身高低幅的平均，與圖上指標顯示口徑不同），站上/跌破以每一筆TICK判定；MAX/MIN門檻為進場日之前已完成日K收盤（收盤=當日近月最後一筆tick價）前4/9/19日均值的最大/最小，開盤前即固定，策略一狀態觸發（tick>MAX買、tick<MIN賣；er-stop300 持倉 tick<=進場價-300 即停損出場、與 tick<MIN 先到先出，出場後 tick>MAX 且 ER 成立可再進場，exitReason=stopLoss 時 exitThreshold=進場價-300）、策略二穿越觸發（前一tick與當tick跟同一固定門檻比））與該組合的預算進度（已算至哪個交易日/共多少交易日）。",
    request: z.object({
      variant: z.union([z.literal(1), z.literal(2)]),
      mask: z.enum(["none", "er", "combo", "er-stop300"]),
    }),
    response: z.object({
      trades: z.array(strategyTradeSchema),
      progress: strategyProgressSchema,
    }),
    async handler(ctx, args) {
      if (args.mask === "combo" && args.variant !== 2) {
        throw new Error("組合遮罩（ER+CHOP+重疊）僅適用策略二");
      }
      if (args.mask === "er-stop300" && args.variant !== 1) {
        throw new Error("停損300僅適用策略一＋ER遮罩");
      }
      const db = ctx.db<typeof schema>();
      const progress = await readStrategyProgress(db, args.mask);
      if (progress.computedThroughDay === null) {
        // No current-version checkpoint yet (never run, or a stale
        // pre-fixed-threshold checkpoint awaiting its full rerun):
        // serve no trades rather than old-definition rows.
        return { trades: [], progress };
      }
      const rows = await db
        .select()
        .from(schema.strategyTickTrades)
        .where(
          and(
            eq(schema.strategyTickTrades.variant, args.variant),
            eq(schema.strategyTickTrades.masked, maskCode(args.mask)),
          ),
        )
        .orderBy(asc(schema.strategyTickTrades.tradeNo));
      return { trades: rows.map(toStrategyTrade), progress };
    },
  }),

  getStrategyPanelStats: defineAction({
    description:
      "回傳全期回測對照面板16列的真實逐tick統計（日K策略一/二×無遮罩/ER/ER+CHOP/ER+CHOP+重疊，另加日K策略一＋ER＋停損300列（持倉 tick<=進場價-300 停損、與 tick<MIN 先到先出，統計由該組合逐tick交易算出），60K/5K策略一/二×無遮罩/ER；全部用介面原始檔案列順序、近月最小到期、固定門檻（該週期前已完成K收盤前4/9/19均值的最大/最小，收盤=該K最後一筆tick價）、策略一狀態觸發、策略二穿越觸發、遮罩門檻用前一交易日日K ER20/CHOP14/重疊率逐tick判定；筆數/勝率/損益/回撤皆為已平倉已實現、損益扣成本每邊2點，未平倉另列進場價與進場日）與面板預算進度（已算至哪個交易日/共多少交易日，done=false 時數字為部分期間）。",
    request: z.object({}),
    response: panelStatsSchema,
    async handler(ctx): Promise<PanelStats> {
      return readPanelStats(ctx.db<typeof schema>());
    },
  }),

  getcrossupstats: defineAction({
    description:
      "唯讀分析：掃全期 bars_5m 連續序列（跨交易日/跨夜盤日盤 MA 不重置，MA5/MA10/MA20 用 5 分 K 收盤價、MAXMA=max(MA5,MA10,MA20) 且每根 K 用含當根收盤的當根 MAXMA、暖身 20 根），依 bar 起始時間（Asia/Taipei）切分日盤（08:45-13:40）與夜盤（15:00-04:55 跨午夜同一盤）session（附 sessionValidation：session 總數與日/夜盤數、每 session bar 數 min/中位/max、異常時段 bar 數與時間範圍、休市重複存入夜盤複本數 duplicateSessionCopies 與歸類說明），統計訊號 K（i 與 i-1 的 MAXMA 皆已定義、close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1} 皆嚴格、且 i-1 與 i 同一 session，session 首根不算訊號，跨 session 符合價格條件者計 excludedCrossSessionSignals）經歷幾根 K 後跌破 MAXMA（同 session 內第一根 close_j<MAXMA_j 為真跌破 trueBreakdowns；同 session 未跌破則在 session 結束強制跌破 forcedBreakdowns，j 為下一 session 第一根索引、資料結尾 j 為總根數，經歷根數=j-i、訊號在 session 最後一根時為 1，censored 恆 0）與區間最高價（訊號 K 到跌破前一根含兩端 high 最大值）較訊號收盤漲幅% 的分布（平均/中位數/百分位 type7/最大值/分箱計數與占比/漲幅≥0.5% 與 ≥1% 比例、依經歷根數分箱的漲幅中位數與平均、經歷根數與漲幅的 Pearson/Spearman 相關、2025-04-10 01:10 Asia/Taipei 特定訊號 K 的新口徑結果 specificEvent、夜盤跨午夜也切斷的敏感度 sensitivity.midnightSplit、經歷根數與漲幅最大值各自的訊號/結束時間、結束方式與數值）；另附第二變體 exitCloseGainPct（訊號/session/跌破/經歷根數完全相同，漲幅%改用跌破那一根收盤價=(close_跌破/close_訊號-1)*100 可為負，真跌破用第一根 close<MAXMA 那根收盤、強制跌破用該 session 最後一根收盤而非下一 session 第一根、訊號在 session 最後一根時為 0%；含 mean/中位數/p10/p25/p75/p90/p95/min/max、正/零/負比例與計數、-0.5% 至 1% 分箱、依經歷根數分箱與分真/強制跌破兩組的中位數/平均/正值比例、≥0.5% 計數占比、2025-04-10 01:10 事件在此變體的漲幅），另附延遲進場（撐住確認）變體 delayedEntry（事前可執行、避免以事後經歷根數分組的 lookahead）：對延遲 d=0..5，訊號 K 為 i，若 i..i+d 每根都在同一 session 且收盤皆未跌破 MAXMA（無 close<MAXMA、等於不算跌破），則在 i+d 收盤進場（等價於經歷根數>d），出場為進場後第一根 close<MAXMA 收盤、同 session 未跌破用 session 最後一根收盤強制出場（進場即盤尾漲幅 0 計 entryAtSessionEndCount）；每 d 報保留筆數與占原始訊號%、出場漲幅%=(出場收盤/進場收盤-1)*100 的 mean/中位數/p25/p75/min/max/總和百分點、正值/零/≥0.5%/≤-0.5% 計數占比（分母為保留筆數）、每原始訊號平均貢獻（保留筆漲幅總和/原始訊號數，百分點，僅過濾取捨對照非組合報酬）、進場後區間最高漲幅 ceilingGainPct 的 mean/中位數（進場後至跌破前一根最高價/進場收盤-1，不含進場 K 自身 high、真跌破不含跌破 K high、強制出場含 session 最後一根 high、無後續 K 為 0）；d=0 即訊號收盤進場，與 exitCloseGainPct 完全勾稽；全程未扣交易成本/滑價。另附移動停利出場變體 trailingExit：全部訊號各自獨立一筆 episode（允許重疊、不做部位互斥），訊號 K 收盤進場不等確認，peak 初始=進場價（不計訊號 K high），停利價=peak*(1-d)、d 掃描 0.05%/0.10%/0.15%/0.20%/0.30%/0.50%；保守口徑逐根先用前一根為止 peak 的停利價檢查本根 low（low<=停利價出場、出場價=min(停利價,open)，跳空跌破用 open），未觸發才用本根 high 更新 peak（同根衝高回落不觸發）；變體 A 純移動停利（不看 MAXMA 跌破、exitReasons.maxmaBreak=null）、變體 B 移動停利與收盤跌破 MAXMA 先到先出（同根先判移動停利、未觸發才判收盤跌破，盤尾收盤跌破計 maxmaBreak）；同 session 未觸發以 session 最後一根收盤強制出場（不跨盤，訊號在盤尾漲幅 0%、持有 0 根），持有根數=出場 K 索引-訊號 K 索引；每變體×d 報漲幅%=(出場/進場-1)*100 的 mean/中位數/p10/p90/min/max、正值與≥0.5% 計數占比、平均持有根數、出場原因（移動停利/MAXMA跌破/session強制）計數占比、扣 0.03% 成本後淨平均 netMeanAfterCostPct、與 exitCloseGainPct 相同分箱的完整計數占比；另附樂觀口徑敏感度 optimisticSensitivity（兩變體全部 d：同根先用 high 更新 peak 再用新停利價檢查 low，出場價為新停利價、open 跳空跌破舊停利價時用 open，報 mean/中位數/正值占比/平均持有根數/出場原因）。另附經歷根數逐根精確分布 durationExact（1..最大根數每一根的計數/占比/累計計數/累計占比，與 durationBars 分箱勾稽、逐根加總=訊號數）。並附介面 5 分 K 指標分段重置行為說明（indicatorSegmentBehavior，主結果維持連續口徑）。另附 60 分 K 經歷根數分布 duration60m：與 5 分 K 完全相同口徑、換成全期 bars_60m 連續序列（MA5/MA10/MA20 用 60 分 K 收盤、MAXMA=max(MA5,MA10,MA20) 含當根收盤、暖身 20 根、MA 跨日/跨盤不重置；訊號 close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1} 同 session、session 首根不算訊號、跨 session 計 excludedCrossSessionSignals；跌破為同 session 第一根 close_j<MAXMA_j 真跌破、未跌破在 session 結束強制跌破、經歷根數=j-i、訊號在盤尾最後一根為 1、censored 恆 0；session 窗口相同，完整日盤 5 根起始 08:45/09:45/10:45/11:45/12:45、完整夜盤 14 根起始 15:00 至次日 04:00 跨午夜同一盤、2017-05-15 前無夜盤、異常時段 bar 自成 session、休市重複夜盤複本各自獨立）；duration60m 回傳覆蓋根數與起訖時間、sessionValidation（session 總數/日夜盤數/每 session 根數 min/中位/max/異常 bar 數與時間範圍/重複複本數/歸類說明）、訊號總數、真/強制跌破計數與占比（trueBreakdownShare/forcedBreakdownShare）、被排除跨 session 訊號數、未完成數 censored、經歷根數平均/中位數/P25/P75/P90/最大值與分箱、逐根精確分布 duration60m.durationExact（1..最大值每根計數/占比/累計計數/累計占比）。另附 5 分 K 進場加前一根 60K 過濾 filter60m：5 分 K 訊號/session/跌破/經歷根數不變，額外要求前一根已完成 60 分 K 收盤>該根 MAXMA60（60 分 K MA5/10/20 算 max、含當根收盤、暖身 20 根、全期連續不重置、嚴格>）；「前一根 60K」為訊號 5 分 K 所屬 60 分 K 區間的前一根（不用正在形成的所屬區間那根，例訊號在 09:45-10:45 區間內前一根為 08:45 那根、訊號在 10:45-10:50 前一根為 09:45 那根），訊號在每盤第一個 60K 區間時前一根為上一 session 最後一根（主口徑允許）；對齊以 bucket key s（epochDay(交易日)*1140+session 分鐘 offset，所屬區間 bucket=floor(s5/60)*60，休市重複夜盤複本各自獨立）並以時間戳驗證所屬區間包含訊號起始與前一根區間結束不晚於訊號起始（alignment 計數，複本訊號計 previousIntervalNotBeforeSignalCount）；前一根不存在或 MAXMA60 暖身不足計 warmupExcludedCount（不計入 filteredOut），retained+filteredOut+warmupExcludedCount=原始訊號數；retained/filteredOut 及敏感度 sameSession（前一根與所屬區間同 session 實例，盤首區間訊號排除）/twoConsecutive（再前一根 60K 也收盤>其 MAXMA60）各組回傳訊號數與占原始比例、真/強制跌破占比、經歷根數平均/中位數/P25/P75/P90/最大與逐根分布（1-10 根逐根、11+ 合併含累計）、區間最高漲幅%平均/中位數/P75/P90/≥0.5%/≥1% 比例、跌破收盤漲幅%平均/中位數/P25/P75/P90/正值/≥0.5% 比例，百分位 type7。另附前一根 60K 分層 prev60mStrata：同一批 5 分 K 訊號與同一前一根 60K 對齊/暖身排除（盤首區間用上一盤最後一根 60K，前一根不存在或暖身不足 20 根計 warmupExcluded），依前一根收盤相對其 MINMA60=min(MA5,MA10,MA20)/MAXMA60=max(MA5,MA10,MA20)（MA 用 60K 收盤、含當根）分 belowMin（收盤<MINMA60）/inBand（MINMA60≤收盤≤MAXMA60，邊界歸帶內）/aboveMax（收盤>MAXMA60，與 filter60m 保留組勾稽）三區，並依 r=前一根收盤/MAXMA60-1 分六箱（r<-1%、-1%≤r<-0.5%、-0.5%≤r<-0.2%、-0.2%≤r≤0、0<r≤+0.2%、r>+0.2%）；每層/每箱及 overallClassified 回傳 count、shareOfClassifiedPct、shareOfTotalPct、經歷根數平均/中位數、oneBarPct、區間最高漲幅平均/中位數/≥0.5% 占比、跌破收盤漲幅平均/中位數/正值/≥0.5% 占比、扣 0.03% 成本 netMeanPct（百分比欄位單位 %），另附 totalSignals/warmupExcluded/classified、reconciliation 勾稽數字與 boolean、notes 口徑說明。另附前一根 60K 站上 MINMA 過濾 filter60mMinma：與 filter60m 對齊/暖身/事件完全相同，唯一差別條件改為前一根已完成 60K 收盤>MINMA60（嚴格，暖身不足視為不過、計 warmupExcludedCount 與 notRetainedCount，filteredOut 為條件不成立組）；retained/filteredOut 各組回傳訊號數與保留率、真/強制跌破數與占比、經歷根數平均/中位數/P25/P75/P90/最大與逐根 1-10 分布（計數/占比/累計）及 11+ 合併、區間最高漲幅平均/中位數/P75/P90/≥0.5%/≥1% 比例、跌破收盤漲幅平均/中位數/P25/P75/P90/正值/≥0.5% 比例與扣 0.03% 成本 exitCloseGainPct.netMeanPct。另附三帶分解 filter60mBands：aboveMax（收盤>MAXMA60）、betweenMinMax（MINMA60<收盤≤MAXMA60）、belowOrEqualMin（收盤≤MINMA60，邊界歸此組；暖身不足另計 warmupExcludedCount 不併入任一組），每組回傳訊號數與占比、經歷根數平均/中位數、區間最高平均/中位數/≥0.5% 比例、跌破收盤平均/中位數/正值率/≥0.5% 比例等與 prev60mStrata 相同指標，及與 filter60m/filter60mMinma 的 reconciliation 勾稽。另附 60 分 K 下一根跌破機率 nextBarBreak60m（全期 bars_60m 連續序列，MAXMA=max(MA5,MA10,MA20) 含當根收盤、暖身 20 根、MA 連續不重置，session 切分同 duration60m）：三種候選口徑 A crossUpSignal 上穿訊號 K（close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1} 同 session，與 duration60m 訊號一致）、B allAboveMaxma 所有 close_i>MAXMA_i 的 60K（不限前一根狀態）、C consecutiveAboveMaxma 連續站上（close_i>MAXMA_i 且 close_{i-1}>MAXMA_{i-1}，前一根不要求同 session）；下一根必須同 session，候選在 session 最後一根不計入分母、另報 excludedSessionEndCount（denominator+excludedSessionEndCount=totalCandidates）；跌破為下一根 close<下一根 MAXMA、不跌破為下一根 close>=下一根 MAXMA，每種口徑回傳 totalCandidates、denominator、nextBarBreak/nextBarNoBreak 的 count 與 share/sharePct（分母 denominator）及 excludedSessionEndCount；A 另附 durationOne，將 duration60m 經歷根數=1 的事件拆成真跌破 trueBreakdownCount 與盤尾強制 forcedSessionEndCount（total 為兩者加總，與 duration60m.durationExact 第 1 根列勾稽），口徑全文見 nextBarBreak60m.notes 與 method.nextBarBreak60m。另附 60 分 K 策略回測 strategy60mMa10Exit（全期 bars_60m 連續序列，MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用 60K 收盤、含當根收盤、暖身 20 根、跨日/跨盤不重置，session 切分同 duration60m）：進場為 60K 上穿訊號 K 收盤（close_i>MAXMA_i 且 close_{i-1}<MAXMA_{i-1} 同 session，與 duration60m 訊號一致），每版同時最多一筆持倉、持倉期間不重複進場、出場後等下一個上穿訊號（停損出場同根不重進），持倉可跨日夜盤不強制盤尾出場；三版共通停利出場為進場後第一根收盤<該根 MA10 以該根收盤出場，版A 固定停損=進場根 MINMA、版B 固定停損=進場根 MAXMA（進場下一根起逐根 low<=停損價觸發，出場價=min(停損價,open) 跳空用 open，同根停損優先於 MA10 收盤判定）、版C 無停損；資料結尾仍持倉以最後一根收盤結算（endOfData 計入統計、openAtEndCount 標明）。每版回傳交易筆數、勝率 winRate（漲幅>0 占比）與 lossCount/zeroCount、漲幅%=(出場/進場-1)*100 的平均/中位數/P10/P90/總和百分點/扣 0.03% 成本後平均與總和/最大單筆虧損 min/最大單筆獲利 max/平均獲利筆 meanWinPct/平均虧損筆 meanLossPct/累計漲幅最大回撤 maxDrawdownPctPoints（百分點）、平均/中位數持有根數（出場索引-進場索引）、出場原因（停損 stopLoss/MA10 ma10Exit/結尾結算 endOfData）計數占比，版A/B 另報停損距離% stopDistancePct 平均/中位數（版C 為 null）；另回傳覆蓋根數與起訖時間 coverage、costPct 與 notes，口徑全文見 strategy60mMa10Exit.notes 與 method.strategy60mMa10Exit。另附版A穩健性分解 strategy60mMa10ExitRobustness（同一批版A交易唯讀再彙總：以進場 K 起始時間 Asia/Taipei 年份分年代 2011-2015/2016-2020/2021-2023/2024-2026 與逐年 2011..2026，每組筆數/勝率/毛平均/扣0.03%成本平均/毛總和百分點/組內累計最大回撤，negativeNetYears 列扣成本平均為負年份；獲利集中度 concentration 前10/20筆合計與占毛總和比例 shareOfGrossSumPct 及逐筆明細、去掉前10/20筆後 exTop10/exTop20 統計；跳空穿停損 gapThroughStop 停損出場中出場價<停損價（出場根 open<停損）筆數/占停損出場與全部交易比例/平均合計漲幅/最差5筆明細，及非跳空停損 nonGapStop 平均；進場盤別 entrySession 日盤/夜盤/anomaly 各組統計；成本敏感度 costSensitivity 損益兩平成本=毛平均與成本0.02%/0.03%/0.04%淨平均總和；reconciliation 驗證分年代/逐年/盤別加總與版A總筆數毛總和勾稽，範圍外交易另計 outsideEraTrades/outsideYearRangeTrades）。另附收盤確認停損變體 strategy60mMa10ExitCloseStop（進場/持倉不重複進場/跨session持有/結尾結算同 strategy60mMa10Exit，停損改收盤確認：進場後逐根收盤<停損價才以該根收盤出場、盤中低點觸及收盤拉回不觸發、收盤等於停損價不觸發；版B2停損價=進場根MAXMA、版A2停損價=進場根MINMA；共通停利收盤<該根MA10以收盤出場，先到先出，同根停損與MA10都成立歸類停損；每版回傳筆數、勝/負/零與勝率、漲幅平均/中位數/P10/P90/總和、扣0.03%成本平均/總和、最大回撤、最大單筆虧損/獲利、平均獲利筆/虧損筆、持有平均/中位數、出場原因計數占比、停損距離平均/中位數、結尾未平倉數，口徑全文見 strategy60mMa10ExitCloseStop.notes 與 method.strategy60mMa10ExitCloseStop）。另附版A真重跑變體 strategy60mMa10ExitVariants（版A規則不變 baselineA 供並列對照且與 strategy60mMa10Exit 版A 完全勾稽；三變體各自改規則從頭重新模擬、非事後拆分：nightOnly 只接受夜盤訊號 K 進場、空手日盤訊號忽略計 ignoredDaySignals 且不佔用持倉狀態、持倉可跨盤；sessionEndExit 進場不限盤別、持倉到進場 session 最後一根仍未出場於該根收盤強制出場 sessionEnd，同根優先序停損>MA10>盤尾強制，訊號在 session 最後一根跳過且 skippedLastBarSignals 只計空手時遇到的、持倉中訊號另計 lastBarSignalsWhileHolding/daySignalsWhileHolding；nightOnlySessionEnd 為兩者合併，空手日盤最後一根訊號計 ignoredDaySignals；共通進場/進場根 MINMA 盤中停損 min(停損,open)/收盤跌破 MA10 出場/不重複進場/結尾結算口徑同版A，盤尾強制兩版原則上無 endOfData。每版回傳筆數、勝/負/零與勝率、漲幅平均/中位數/P10/P90/總和、扣 0.03% 成本平均/總和、最大回撤、最大單筆虧損/獲利、平均獲利筆/虧損筆、持有平均/中位數、出場原因（停損/MA10/盤尾強制/結尾結算）計數占比、進場盤別日/夜/anomaly 計數占比、跳空穿停損筆數/占停損出場占比/平均/合計、跳過/忽略訊號數、停損距離、reconciliation 勾稽 boolean 與數字，及覆蓋根數起訖與 notes，口徑全文見 strategy60mMa10ExitVariants.notes 與 method.strategy60mMa10ExitVariants）。另附版A與夜盤進場版點數損益 strategy60mMa10ExitPoints（同一批交易逐筆點數=出場價-進場價，保留小數不四捨五入，停損出場價為進場根 MINMA 均線值可能非整數）：variantA（strategy60mMa10Exit 版A）與 nightOnly（strategy60mMa10ExitVariants 夜盤進場版）各報筆數、漲幅%總和 grossSumPctPoints、毛總點數 grossSum、平均 grossMean、中位數 grossMedian、扣每邊2點（每筆4點）淨總/淨平均 netSumAfter4PointsCost/netMeanAfter4PointsCost、扣每筆0.03%成本換算點數（逐筆進場價×0.03%合計 costPctPointsSum、扣後淨總 netSumAfterCostPctPoints 與淨平均）、點數累積曲線最大回撤（依出場順序累積、起點0，毛 maxDrawdownGross 與扣4點 maxDrawdownNetAfter4PointsCost）、最大單筆獲利/虧損點數 maxWin/maxLoss、平均獲利筆/虧損筆點數 meanWin/meanLoss（毛點數>0/<0，附 winCount/lossCount/zeroCount）；reconciliation 勾稽兩版筆數與漲幅%總和與既有版A/nightOnly 一致，口徑全文見 strategy60mMa10ExitPoints.notes 與 method.strategy60mMa10ExitPoints。另附只做夜盤進場版穩健性拆解 strategy60mMa10ExitNightOnlyRobustness（重用 strategy60mMa10ExitVariants nightOnly 同一套交易產生邏輯的同一批交易唯讀再彙總，以點數為主每筆扣 4 點、%為輔每筆扣 0.03%，勝率=毛點數>0 占比附勝場筆數）：overall 全期筆數/勝負零/毛淨總點數與平均/毛淨%總和/點數與%最大回撤；年代 eras 2011-2015/2016-2020/2021-2023/2024-2026 與逐年 years 2011..2026（依進場 K 起始時間 Asia/Taipei 日曆年）每組筆數、勝率、毛/淨點數、淨平均、毛%與扣 0.03% 後%總和，附 negativeNetYears（逐年淨點數<0）與 worstYear/bestYear（有交易年份淨點數最低/最高）；獲利集中度 concentration 依毛點數由大到小前 5/10/20 筆合計與占毛總點數比例及逐筆明細、去掉前 10 筆後 exTop10 剩餘筆數/毛淨總/淨平均/是否轉負；% 口徑集中度 concentrationPct 依毛%（gainPct）由大到小（同值進場先後）前 5/10/20 筆毛%合計 sumPctPoints 與占毛%總和比例（毛%總和為 0 時 null）及逐筆明細、pointsRankedTop10 為毛點排序前 10 筆（同 concentration.top10）在 % 口徑合計與占比、exTop10Pct 為去掉 % 排序前 10 筆後剩餘筆數/毛%總和/扣 0.03% 後總和與平均/是否轉負；進場價位 entryPriceLevel 全期 overall/2017-2019 pooled2017_2019/2026 year2026 平均進場價與筆數（進場年依進場 K 起始 Asia/Taipei 日曆年）及倍數 ratio2026ToOverall/ratio2026To2017_2019；year2026Divergence 2026 進場筆數、毛/淨%總和（扣 0.03%/筆）、毛/淨點總和（扣 4 點/筆）、平均進場價、effectiveEntryLevel2026=毛點總和/(毛%總和/100)（毛%總和 0 時 null）、counterfactualGross/NetPointsAt2017_2019Level 以 2017-2019 平均進場價換算的反事實毛/淨點（淨再扣 4 點/筆）、全期 effectiveEntryLevelOverall 同式；跳空穿停損 gapThroughStop 沿用 variants 同一判定（停損出場價<停損價）筆數、占全部交易與停損出場比例、合計/平均點數與%；回撤痛苦度 drawdown 以出場順序累積淨點數曲線（起點 0）最大回撤的高點值/時間（起點高點 isStart 註明）/低點值/時間/回撤點數/高點到低點曆時天數與其間交易筆數/水下恢復時間與曆時（未恢復附最後累積值與距高點差距）；最長連續虧損 longestLosingStreak 以淨點數<0 與毛點數<0 兩口徑附起訖序號/進出場時間/該段合計；reconciliation 驗證年代/逐年加總與全期勾稽並與既有 nightOnly 及 points nightOnly 逐項勾稽，口徑全文見 strategy60mMa10ExitNightOnlyRobustness.notes 與 method.strategy60mMa10ExitNightOnlyRobustness。另附日K版 strategy1dMa10Exit（60K版A同方法換日K，全期 bars_1d 連續序列：日K MA5/MA10/MA20、MAXMA=max/MINMA=min 每根用含本根收盤的本根值、暖身20根；上穿訊號本根收盤>本根MAXMA且前一根收盤<前一根MAXMA以訊號K收盤進場只做多、日K無session切分不要求同session、持倉不重複進場出場根不重進；停損固定進場根MINMA、之後任一根低點<=停損價出場價=min(停損價,該根開盤)跳空用開盤；停利之後第一根收盤<該根MA10以收盤出場、同根雙觸發停損優先；結尾未平倉以最後收盤結算）：回傳 coverage 日K根數與起訖、交易筆數、勝/負/零筆數與勝率、漲幅%平均/中位數/P10/P90/總和百分點/扣0.03%成本平均與總和/最大單筆獲利虧損/平均獲利筆虧損筆/累計漲幅%最大回撤（毛與扣0.03%）、點數毛總/扣每筆4點淨總/平均每筆毛淨點數/中位數點數/點數最大回撤（毛與扣4點）/最大單筆獲利虧損點數/平均獲利筆虧損筆點數、持有平均/中位數（日K根數）、出場原因（停損/MA10/結尾結算）筆數占比與結尾未平倉數、停損距離平均/中位數%（(進場價-進場根MINMA)/進場價*100），口徑全文見 strategy1dMa10Exit.notes 與 method.strategy1dMa10Exit。另附同資金對照 capitalComparison（日K版A同一批交易與 buy & hold 的1倍名目曝險資金曲線，起始100於首根日K收盤，每日報酬共日K根數-1筆：策略進場日報酬只扣成本無價格報酬、進場次日至出場日逐日收盤對收盤 mark-to-market（停損出場當日算到停損出場價 min(停損價,開盤)、MA10出場算到當日收盤）、空手報酬0、期末未平倉以期末收盤結算並計入筆數；成本A每筆4點/進場價（主口徑）與成本B每筆0.03%各一組，皆進場日以乘數(1-成本率)一次扣除；buy & hold 同一連續合約日K序列全期持有逐日收盤複利、不扣成本，期末倍數=末收/首收驗算，不用加權指數）：coverage 日K根數/首末交易日/首末收盤/曆天數/年數（曆天數/365.25）/報酬筆數，reconciliation 筆數/毛點數/成本總點數/淨點數/出場原因分布/未平倉數/平均持倉根數（含與不含頭尾）/在場天數占比（主定義有曝險報酬天數/報酬總天數，另附含頭尾持倉K棒占比），strategyCostA/strategyCostB/buyAndHold 各給期末資金與倍數/總報酬%/CAGR/最大回撤%（正值幅度，附高低點交易日與資金）/日報酬平均與樣本標準差/年化波動（ddof=1乘sqrt(252)，空手0報酬計入）/Sharpe（無風險利率0）/Calmar（CAGR/最大回撤）/最差與最佳單日報酬及日期/在場天數，comparison 給策略成本A/B 與 buy & hold 的 Sharpe/Calmar 數值、倍數與差距及勝負 boolean，leveragedStrategyCostA 為實際重算槓桿版（每日報酬=L乘策略成本A每日報酬、成本隨曝險放大、每日再平衡固定L，二分搜尋L使最大回撤%等於 buy & hold、誤差<0.01個百分點）：L/目標回撤/誤差/完整指標/槓桿前最差單日報酬/最差單筆交易（進出場日與價、停損價、出場原因、槓桿前後逐日複利報酬%）/槓桿後逐筆最小報酬，未模擬保證金追繳與強制平倉，口徑全文見 capitalComparison.notes 與 method.capitalComparison。另附日K版A加空方對稱版 strategy1dLongShort（全期 bars_1d 連續序列，MAXMA=max(MA5,MA10,MA20)、MINMA=min(MA5,MA10,MA20)，MA 用日K收盤、每根用含本根收盤的本根值、暖身20根、日K無session切分；三組各自獨立模擬、同時最多一筆持倉、持倉不反手不重複、出場根不重進、結尾未平倉以最後收盤結算並以 openAtEndCount 標明：longOnly 純多方基準，本根收盤>本根MAXMA且前根收盤<前根MAXMA訊號K收盤進場、停損固定進場根MINMA之後低點<=停損出場價=min(停損,開盤)、收盤跌破MA10出場、同根雙觸發停損優先，與 strategy1dMa10Exit 勾稽見 reconciliation；shortOnly 純空方完全鏡像，本根收盤<本根MINMA且前根收盤>前根MINMA訊號K收盤做空、停損固定進場根MAXMA之後高點>=停損回補出場價=max(停損,開盤)、收盤站上MA10回補、同根雙觸發停損優先；combined 多空合併單一狀態機，空手時多空訊號都可進場、持倉中訊號不執行，blockedSignals 計持倉期間含出場根被擋訊號，combinedVsPure 報合併版多/空筆數與純版差異及被擋數。每組回傳筆數與多/空拆分、勝率與勝負零、獲利%平均/中位數（空方=(進場-出場)/進場*100）/總和/極值/平均獲利筆虧損筆、點數毛總/扣每筆4點淨總/平均每筆毛淨點數/中位數/點數最大回撤（毛與扣4點，逐筆累加曲線起點0）/最大單筆/平均獲利筆虧損筆、出場原因停損/MA10/結尾結算計數占比、持有平均/中位數交易日、停損距離平均/中位數%；同資金 capital 為1倍名目曝險逐日mark-to-market、成本每筆4點/進場價進場日一次扣除、與 capitalComparison 成本A口徑一致（空方每日報酬=-(價格/前一日收盤-1)逐日再平衡、停損日用停損出場價、空手0報酬）：期末倍數/CAGR/最大回撤%/年化波動/Sharpe/Calmar/在場占比等完整指標。另附純空方年代拆分 shortOnlyEras（依進場年2011-2015/2016-2020/2021-2023/2024-2026：筆數、勝率、毛/淨點數扣每筆4點、淨平均、獲利%平均/中位數，範圍外另計 outsideEraShortTrades）與 combinedVsLongOnly 合併版相對純多方增減（毛/淨點數差、Sharpe差、資金最大回撤%差與淨點數回撤差皆合併減多方、期末倍數、CAGR差），口徑全文見 strategy1dLongShort.notes 與 method.strategy1dLongShort）。另附日K出場掃描＋分批出場 dailyExitSweep（全期 bars_1d 連續序列，七版各自從頭真重跑、非事後改出場價；進場與停損口徑與日K版A完全相同：上穿MAXMA收盤進場只做多、停損固定進場根MINMA自次一根起盤中低點<=停損出場價=min(停損,開盤)跳空用開盤、進場根不查停損與出場線、持倉不重複進場出場根不重進、同根雙觸發停損優先）：單線五版 ma5/ma10（基準）/ma20/maxma/minma 為進場後第一根收盤<當根該線（嚴格）以收盤出場；分批兩版 splitMa10Ma20/splitMa10Minma 為收盤跌破MA10先出一半、剩下一半等收盤跌破MA20或MINMA出場（第一段同根也跌破第二段線時剩餘同根同價一併出場，第二段線先於第一段被跌破不觸發），分批停損對全倉與出一半後剩餘半倉皆有效。每版只計已平倉交易：筆數、勝率（整筆毛點數>0，分批毛點數=0.5*(第一段-進場)+0.5*(第二段-進場)）、平均%/中位數%（毛點數/進場價*100）、毛總點數、扣每筆4點淨總與平均每筆淨點（分批版另給扣6點淨總與淨平均）、點數最大回撤（已平倉依出場順序累加毛-4曲線起點0的最大峰谷回落）、持有平均/中位數天（（最後）出場根index-進場根index）、出場原因占比（單線停損/出場線；分批全倉停損/半倉停損後出場/兩段皆出場線）、最大單筆毛點數與進出場日期及扣掉該筆整筆後扣4淨總、年代拆分扣4淨點數（依出場年2011-2015/2016-2020/2021-2023/2024-2026，範圍外另計）、回吐統計（平均每筆持有期間最高收盤-加權出場價的點數與%（%以進場價為分母，最高收盤取進場根至最後出場根含兩端），另附以持有期間最高價計的對照）。結尾仍持倉不結算不計入已平倉，另列每版 openAtEnd（進場日/價/停損/剩餘比例/分批已出一半的日期價與已實現點數/目前浮動點數與%）；另附 coverage 資料範圍（日K根數與首末交易日）、latestBar 最新一根日K（日期/開高低收/MA5/MA10/MA20/MAXMA/MINMA/收盤距MAXMA點數差與%差=(收盤/MAXMA-1)*100）、baseline 基準版目前空手或持倉、reconciliation 勾稽（全期MA10基準與既有 strategy1dMa10Exit 差異，及截到2026-12-14重跑的筆數與扣4淨總對期望276筆/淨+23,831點（四捨五入）的 matchesExpected，資料是否已更新到該日之後 dataExtendsBeyond20261214），口徑全文見 dailyExitSweep.notes 與 method.dailyExitSweep。另附前一根60K下影線支撐檢驗 prev60mLowerWickSupport（檢驗5K圖投影的前一60K下影線色帶是否為支撐）：bars_60m/bars_5m 先檢查完全相同起始時間戳並去重保留第一根（休市重複夜盤複本，coverage 回報原始/去重後根數、重複組數與多出根數、首末時間）；去重後每根60K為一 episode，前一根取去重後序列緊鄰上一根（跨session亦取，session切分同既有口徑：日盤08:45-13:40、夜盤15:00-04:55跨午夜同一盤，同/跨以prev與當根session key是否相同判定），帶=[prevLow, min(prevOpen,prevClose)]、帶頂bandTop=min(prevOpen,prevClose)、L=bandTop-prevLow>0才納入（L=0/L<0/第一根無前一根分別計數排除）；觀察窗=bars_5m起始落在[當根60K起始,+60分鐘)的5K（預期12根，windowBarCountDistribution回報12根/少於12根/0根分布，0根排除、少於12根照實際根數分類）。分類：觸及=窗內第一根5K low<=bandTop，(a)未觸及、(b)觸及但守住（無low<prevLow，等於不算跌破）、(c)跌破（有low<prevLow含觸及根本身）；另報第一根5K open<prevLow跳空開在帶下方數/占比/分類分布與觸及根序號平均/中位數。可執行版僅觸及episode以觸及根收盤進場（進場根已跌破low<prevLow仍照算並分開彙總entryBarAlreadyBroken/entryBarNotBroken筆數與版2平均淨%/淨總）：版(1)觀察窗最後一根5K收盤出場，版(2)進場根之後low<prevLow停損以prevLow出場、該根open<prevLow跳空以open出場、未觸發窗末收盤出場；扣每筆4點，兩版各報筆數/勝率（淨點>0附勝場）/平均中位淨點與淨%（淨點/進場價×100）/平均毛點/總淨點/最大回撤（episode時間序累積淨點曲線附高低點episode時間），版(2)另報停損占比與跳空open出場筆數，集中度報最大單筆（附時間）與前10筆占總淨點比例、去前10筆後總淨點與平均淨%。對照組controlShiftedDownOneL將帶下移一個L（[prevLow-L,prevLow]）同法跑分類與可執行版（停損prevLow-L），comparison給主帶減對照組觸及率/守住率/平均淨%差。分組（主帶）：L/prevClose%分<0.1%/0.1-0.3%/>0.3%、年代2011-15/2016-20/2021-23/2024-26、同/跨session，每組episode數/觸及率/守住率/版(1)(2)平均淨%（附觸及筆數）/版(2)總淨點。spotChecks抽查2026-12-14 10:45帶[36987,37167]與12:45帶[37056,37071]。reconciliation勾稽去重後根數=無前一根+L<=0排除+0根窗排除+納入、分類與分組加總。episodes不重疊但相鄰可連續進場，屬獨立episode統計非單倉資金曲線；換月串接不調整價差。口徑全文見 prev60mLowerWickSupport.notes 與 method.prev60mLowerWickSupport。僅讀取 bars_5m、bars_60m 與 bars_1d，不寫入任何資料。",
    request: z.object({}),
    response: crossUpStatsSchema,
    async handler(ctx): Promise<CrossUpStats> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          s: schema.bars5m.s,
          ts: schema.bars5m.ts,
          o: schema.bars5m.o,
          h: schema.bars5m.h,
          l: schema.bars5m.l,
          c: schema.bars5m.c,
        })
        .from(schema.bars5m)
        .orderBy(asc(schema.bars5m.s));
      const rows60m = await db
        .select({
          s: schema.bars60m.s,
          ts: schema.bars60m.ts,
          o: schema.bars60m.o,
          h: schema.bars60m.h,
          l: schema.bars60m.l,
          c: schema.bars60m.c,
        })
        .from(schema.bars60m)
        .orderBy(asc(schema.bars60m.s));
      const rows1d = await db
        .select({
          s: schema.bars1d.s,
          ts: schema.bars1d.ts,
          o: schema.bars1d.o,
          h: schema.bars1d.h,
          l: schema.bars1d.l,
          c: schema.bars1d.c,
        })
        .from(schema.bars1d)
        .orderBy(asc(schema.bars1d.s));
      return computeCrossUpStats(rows, rows60m, rows1d);
    },
  }),

  runPrev60DashedCrossBacktest: defineAction({
    description:
      "全期真實逐tick回測只做多1口（不改UI/預設策略；同時逐日寫入B交易點快取與checkpoint供5分K標記）、兩組並列同串流——(A) prev60Close：空手時5K tick向上穿透前60K收盤虛線買入（前tick<=虛線且當tick>虛線；虛線=前一根已完成60K收盤、當根60K bucket內固定，與5分K圖白色虛線同定義），停損=進場當下該根5K已形成低點（持倉tick<=停損出場），5K收盤<MIN(MA5,MA10,MA20)（MA以5K收盤計含該根、連續序列不跨日重置、暖身20根，暖身期可進場但無收盤出場）後以次一tick出場，收盤出場在揭示tick優先於停損。(B) prev60WickTop（舊名；2026-12-19改只用tick上穿日K MAXMA進場）：空手時tick由下向上穿過日K MAXMA才以該tick買入（前tick<=日K MAXMA且當tick>日K MAXMA，兩者皆與當tick交易日生效的MAXMA比；日K MAXMA=max(MA5,MA10,MA20)，MA以該交易日之前已完成日K收盤計（前一交易日收盤含入、日K收盤=該交易日最後一筆近月tick價）、當日固定門檻，暖身不足20個已完成交易日不進場；關鍵K/進場過濾/平均價進場/待進場訊號/新訊號取代已全移除，站在MAXMA上方不進場、出場後需重新上穿才再進場，跨日跳空上穿計入（前tick為前一交易日最後一筆、與新交易日MAXMA比））；停損：初始停損=進場tick所在5K之前最近一個已確認底分型的低點價（5K底分型沿用介面分型定義：連續非空已完成5K序列、空bucket跳過跨日跨盤不重置，L<前L且H<前H形成暫時底分型記前H、後續H>前H且L未破底才確認、L先破底則取代並依掃描規則定新前H或放棄、相鄰底分型範圍重疊合併保留較低者；確認K須在進場K之前，進場K當根或之後確認者不計，不偷看；底分型低>進場價時改用進場當根5K已形成低點（含進場tick）並計initialStopKeyLowAboveEntryEntries，底分型低=進場價照底分型低，尚無已確認底分型時退用進場當根5K已形成低點並計initialStopFallbackEntries；初始停損不高於進場價，等於進場價時進場tick本身不出場、次一持倉tick<=停損即出場）；持倉tick浮盈達100點（tick>=進場價+100）後停損拉高到進場價（不賠/保本）並維持（僅當高於初始停損時、初始停損已=進場價不變），恰好+100即拉，保本出場以tick<=進場價成交（跳空跨過可能低於進場價）；持倉tick<=停損出場，停利（階梯回吐）：追蹤持倉期間tick最大獲利（最高tick-進場價），依目前最大獲利所在階梯保留比例出場——最大獲利>=200保留25%、>=300保留30%、>=400保留35%、>=500保留40%、>=600保留45%，每+100保留比例+5%上限95%（最大獲利>=1600達95%），當tick獲利<=最大獲利×保留比例即出場，最大獲利成長跨階梯時保留比例隨之提高；最大獲利未達200前只看停損。停損/停利先到先出（同tick跳空跨兩線以較高價位者命名，停利線=進場價+最大獲利×保留比例>=進場+50恆高於保本停損進場價，故最大獲利達200後停利先出、保本停損出場只發生在最大獲利介於+100到+200之間，初始停損不高於進場價、不會高於停利線，同高以停損命名）；換盤強制平倉已關掉：夜盤05:00/日盤13:30不再強制平倉，持倉跨盤跨日續抱至停損/停利出場，13:30後日盤尾段照常進場（exitReason只剩stop停損/takeProfitGiveback停利回吐，舊nightSessionEnd/daySessionEnd不再產生、byReason恆0），同tick不進出。摘要另含signalsArmed/signalsCancelled/entryCrossBlockedMaxMa/signalsReplaced/avgEntrySignalsArmed/avgPriceEntries/keyBarsRejectedPrev60Filter/pendingSignal（皆舊關鍵K定義遺留欄位、恆0/null）/stopRaises（浮盈+100拉不賠次數）/raisedStopExits與raisedStopGross（保本出場筆數與毛損益）/avgInitialStopDistance與min/maxInitialStopDistance（B組初始停損距離=進場價−實際初始停損，平均/最小/最大）/initialStopAtOrAboveEntry（初始停損>=進場價的進場筆數，現行只可能等於）/initialStopFallbackEntries（無已確認底分型退用進場當根5K低的進場筆數）/initialStopKeyLowAboveEntryEntries（最近底分型低>進場價而改用進場當根5K低的進場筆數）。口徑：介面原始檔案tick順序、近月最小到期、已匯入全期交易日、成本每邊2點；勝率以毛損益>0計（另附淨勝率），分段/逐年以出場日歸屬，期末未平倉另報浮動損益不計入已平倉。分批checkpoint續跑：budgetMs/maxDays 控制單次量，state 回傳JSON checkpoint（伺服器記憶體與資料庫亦保留，重啟後自動續跑），reset=true 從頭；done=true 為全期跑完，新交易日匯入後再呼叫只補算新日。",
    request: z.object({
      budgetMs: z.number().int().min(1000).max(540000).default(480000),
      maxDays: z.number().int().min(1).max(5000).default(5000),
      reset: z.boolean().default(false),
      state: z.string().nullable().default(null),
      compact: z.boolean().default(false),
      omitState: z.boolean().default(false),
    }),
    response: dashedCrossResultSchema,
    async handler(ctx, args): Promise<DashedCrossResult> {
      const db = ctx.db<typeof schema>();
      return runDashedCrossBacktest(db, args);
    },
  }),

  runBMaxMaGate60mAnalysis: defineAction({
    description:
      "唯讀分析（不改UI/預設/B交易點快取/checkpoint，僅回傳JSON state供續跑）：B組進場MAXMA週期對照全期真實逐tick，同串流平行跑兩組。兩組其餘B定義完全相同（初始停損進場當根5K之前最近底分型低、高於進場價或無底分型改進場當根5K已形成低＋浮盈+100拉不賠＋階梯停利最大浮盈200保留25%、每+100保留+5%上限95%＋無日/夜盤強制平倉跨盤跨日續抱、13:30尾段照常進場）；唯一差別為進場穿越的MAXMA：基準組tick上穿日K MAXMA買入（前tick<=MAXMA且當tick>MAXMA，MA5/10/20最大值、以該交易日之前已完成日K收盤計含前一交易日、當日固定、暖身<20交易日不進場），變體組改tick上穿所在60K的MAXMA買入（前tick<=MAXMA且當tick>MAXMA，MA5/10/20最大值、以該60K之前已完成非空60K收盤計、空bucket跳過、當根60K內固定、暖身<20根60K不進場）。口徑：介面原始檔案tick順序、近月最小到期、讀tick快取（downloadedDays為實際下載天數、快取齊全應為0）、資料固定至throughDay（預設2026-12-18）、成本每邊2點、勝率毛損益>0、已實現淨回撤、分段/逐年以出場日歸屬、期末未平倉另報不計入已平倉（pendingSignal恆null）。分批續跑：budgetMs/maxDays控制單次量、state回傳JSON checkpoint（不寫資料庫）、reset=true從頭、done=true為跑至throughDay。",
    request: z.object({
      throughDay: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .default("2026-12-18"),
      budgetMs: z.number().int().min(1000).max(540000).default(480000),
      maxDays: z.number().int().min(1).max(5000).default(5000),
      reset: z.boolean().default(false),
      state: z.string().nullable().default(null),
      compact: z.boolean().default(false),
      omitState: z.boolean().default(false),
    }),
    response: bMaxMaGateAnalysisResultSchema,
    async handler(ctx, args): Promise<BMaxMaGateAnalysisResult> {
      const db = ctx.db<typeof schema>();
      return runBMaxMaGate60mAnalysis(db, args);
    },
  }),

  runBExitEntryVariantsAnalysis: defineAction({
    description:
      "唯讀分析（不改UI/預設/B交易點快取/checkpoint，僅回傳JSON state供續跑）：B組改善變體逐項隔離全期真實逐tick，同串流平行跑12組，每組只改一個槓桿、其餘與現行B完全相同（現行：進場只用tick上穿日K MAXMA買入（前tick<=MAXMA且當tick>MAXMA，MAXMA=MA5/10/20最大值、以該交易日之前已完成日K收盤計含前一交易日、當日固定、暖身<20交易日不進場，站在上方不進場、出場後需重新上穿）；出場=初始停損進場當根5K之前最近底分型低（高於進場價或無底分型改進場當根5K已形成低）＋浮盈+100拉不賠（停損拉到進場價）＋階梯停利（最大浮盈200保留25%、每+100保留+5%上限95%，浮盈縮水至最大浮盈×保留比例出場）＋無日/夜盤強制平倉跨盤跨日續抱）。12組：baseline現行基準；stopFloor50/60/100初始停損價=min（現行停損價，進場價-50/60/100）；ladderEarly100/150階梯整條提早（最大浮盈100/150保留25%、之後每+100保留+5%上限95%，即100→25%/200→30%/300→35%或150→25%/250→30%/350→35%，停損與+100拉不賠不變，early100浮盈達+100同時觸發拉不賠與階梯保留25%（回吐線=進場+25））；breakeven50/150拉不賠觸發改浮盈+50/+150（階梯仍200啟動）；entryBuffer20/50進場改tick上穿日K MAXMA+20/+50（前tick<=MAXMA+緩衝且當tick>MAXMA+緩衝，同一固定日K MAXMA）；entry60mMaxMa進場改tick上穿所在60K的MAXMA（MA5/10/20最大值、以該60K之前已完成非空60K收盤計、空bucket跳過、當根60K內固定、暖身<20根60K不進場）；exitMinMaOnly出場改為只看tick跌破日K MINMA（持倉tick<當日MINMA=min(MA5,MA10,MA20)（以該交易日之前已完成日K收盤計含前一交易日、當日固定）即以該tick出場，狀態觸發、等於MINMA不走、跳空跌破或換日MINMA跳到價上方以第一筆符合tick出場；無初始停損/拉不賠/階梯停利，出場在byReason計入stop）。口徑：介面原始檔案tick順序、近月最小到期、讀tick快取（downloadedDays為實際下載天數、快取齊全應為0）、資料固定至throughDay（預設2026-12-18）、成本每邊2點、勝率毛損益>0、已實現淨回撤、分段（2011-2016/2017-2020/2021-2023/2024-2026）/逐年以出場日歸屬、期末未平倉另報不計入已平倉（pendingSignal恆null）。分批續跑：budgetMs/maxDays控制單次量、state回傳JSON checkpoint（不寫資料庫）、reset=true從頭、done=true為跑至throughDay。",
    request: z.object({
      throughDay: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .default("2026-12-18"),
      budgetMs: z.number().int().min(1000).max(540000).default(480000),
      maxDays: z.number().int().min(1).max(5000).default(5000),
      reset: z.boolean().default(false),
      state: z.string().nullable().default(null),
      compact: z.boolean().default(false),
      omitState: z.boolean().default(false),
    }),
    response: bExitEntryVariantsResultSchema,
    async handler(ctx, args): Promise<BExitEntryVariantsResult> {
      const db = ctx.db<typeof schema>();
      return runBExitEntryVariantsAnalysis(db, args);
    },
  }),

  runTurtleBacktest: defineAction({
    description:
      "唯讀分析（不改UI/預設策略，僅寫checkpoint）：全期真實逐tick回測海龜法則兩版並列同串流。參數為助理補的標準值（影片未交代）：日K、唐奇安20進場/10出場、CCI14、停損0.25×ATR14（Wilder ATR14以前一交易日為準、當日固定，停損價進場時固定不移動）、不加碼1口、多空皆做、成本每邊2點。日K由tick串流本身建立（日高低=tick極值、收盤=當日最後tick），所有門檻用已完成交易日固定、暖身20日。原版（突破順勢，狀態觸發）：空手tick>前20交易日最高做多、tick<前20日最低做空（該tick成交）；多單tick<前10日最低（通道）或tick<=進場價-0.25ATR14（停損）出場、空單鏡像，先到先出、同tick跨兩線以先碰到的價位命名出場原因，同tick不進出、次tick可再進場（含反手側已越線）。改良版（假突破反手）：空手且無訊號時tick向上穿過前20日高（前tick<=高<當tick，跨日跳空計入）掛上破訊號（向下穿前20日低鏡像）；其後逐tick算CCI14（當tick為暫定收盤、當日已形成高低、其餘前13已完成日典型價），CCI先>100再跌回<=100後，tick再由上向下穿唐奇安中軌((前20高+前20低)/2，前tick>=中軌>當tick；CCI回落與穿中軌同tick時先判CCI、該tick進場）做空，鏡像做多；出場同原版。訊號失效：CCI回落完成前tick先跌破中軌（階段1 tick<中軌）取消；掛訊號期間新鮮向上穿過前20日高則重置訊號（CCI極值須重新出現）；其餘跨日保留（門檻/中軌逐日更新，階段2仍須實際穿過當日中軌才進場）。持倉期間不掛訊號，出場後須新的突破穿越。口徑：介面原始檔案tick順序、近月最小到期、已匯入全期交易日（2011-01-03起）；勝率以毛損益>0計（另附淨勝率），已實現回撤以出場結算，分段/逐年以出場日歸屬，期末未平倉另報浮動損益不計入已平倉，平均持倉附日曆天與交易日兩口徑。分批checkpoint續跑：budgetMs/maxDays控制單次量，state回傳JSON checkpoint（伺服器記憶體與資料庫亦保留），reset=true從頭；done=true為全期跑完，新交易日匯入後再呼叫只補算新日。",
    request: z.object({
      budgetMs: z.number().int().min(1000).max(540000).default(480000),
      maxDays: z.number().int().min(1).max(5000).default(5000),
      reset: z.boolean().default(false),
      state: z.string().nullable().default(null),
      compact: z.boolean().default(false),
      omitState: z.boolean().default(false),
    }),
    response: turtleResultSchema,
    async handler(ctx, args): Promise<TurtleResult> {
      const db = ctx.db<typeof schema>();
      return runTurtleBacktest(db, args);
    },
  }),

  getBTradePoints: defineAction({
    description:
      "回傳B組定義（2026-12-19改只用tick上穿日K MAXMA進場：空手時前tick<=日K MAXMA且當tick>日K MAXMA才以該tick買入，兩者皆與當tick交易日生效的MAXMA比，日K MAXMA=max(MA5,MA10,MA20)、MA以該交易日之前已完成日K收盤計（前一交易日收盤含入）、當日固定，暖身不足20個已完成交易日不進場；關鍵K/進場過濾/平均價/待進場/取代已全移除，站在MAXMA上方不進場、出場後需重新上穿；停損=初始為進場tick所在5K之前最近一個已確認底分型低點價（沿用介面5K分型定義含重疊合併、確認K在進場K之前；底分型低>進場價改用進場當根5K已形成低點（含進場tick）、=進場價照底分型低，尚無底分型退用進場當根5K已形成低點；初始停損不高於進場價、進場tick本身不出場）、持倉tick浮盈達100（tick>=進場價+100）後拉高到進場價（不賠，僅當高於初始停損）、持倉tick<=停損出場，停利=階梯回吐：追蹤持倉tick最大獲利（最高tick-進場價），依目前最大獲利所在階梯保留比例，最大獲利>=200保留25%、>=300保留30%、>=400保留35%、>=500保留40%、>=600保留45%，每+100保留比例+5%上限95%（>=1600達95%），當tick獲利<=最大獲利×保留比例即以該tick出場，換盤強制平倉已關掉：夜盤05:00/日盤13:30不強制平倉、持倉跨盤續抱至停損/停利，13:30後尾段照常進場）與5分K可視bucket範圍[fromS,toS]重疊的逐tick交易點（進出場實際成交tick時間/價位/bucket、level=進場當日日K MAXMA值（可能小數）、keyClosePrice為舊欄位恆0、停損價、exitReason=stop停損/takeProfitGiveback停利回吐（換盤強制平倉已關掉，舊daySessionEnd/nightSessionEnd不再產生）、毛損益點數、出場前最高獲利（浮盈）maxProfit（持倉tick最高價-進場價），未出場exit欄位為null），供5分K圖畫▲進場/▼出場標記。只讀已算好的快取並立即回傳、不在請求內做逐tick計算：交易由全期真實逐tick串流（原始檔案列順序、近月最小到期）從第一個交易日在背景分段依序計算並逐日存入快取（回吐停利下未知持倉可跨越任意暖身段，無法以中段暖身校正，故不做暖身近似；舊定義快取已清除不混筆）。complete=false 表示串流尚未算到可視範圍（coverageDays/totalDays/coveredThroughDay 為進度），此時已觸發背景追算、稍後重讀即可，complete=true 為範圍內標記齊全。",
    request: z.object({
      fromS: z.number().int(),
      toS: z.number().int(),
    }),
    response: z.object({
      trades: z.array(bTradePointSchema),
      daysInRange: z.number(),
      coveredDays: z.number(),
      downloadedDays: z.number(),
      resetDay: z.string().nullable(),
      lastCatalogDay: z.string().nullable(),
      coveredThroughDay: z.string().nullable(),
      coverageDays: z.number(),
      totalDays: z.number(),
      complete: z.boolean(),
      computing: z.boolean(),
      elapsedMs: z.number(),
    }),
    async handler(ctx, args) {
      if (args.toS < args.fromS) throw new Error("B交易點範圍起訖顛倒。");
      if (args.toS - args.fromS > SESSION_MINUTES * 370) {
        throw new Error("B交易點可視範圍過大，請放大圖表後再載入。");
      }
      const db = ctx.db<typeof schema>();
      const result = await readBTradePointsCache(db, args.fromS, args.toS);
      if (!result.complete) {
        kickBBackgroundAdvance(db);
        return { ...result, computing: true };
      }
      return result;
    },
  }),

  getBTradeList: defineAction({
    description:
      "B交易明細表分頁讀取（圖下方明細表用）：全期已算出的B組逐tick交易（進場=只用tick上穿日K MAXMA：前tick<=日K MAXMA且當tick>日K MAXMA、MAXMA以該交易日之前已完成日K收盤計含前一交易日當日固定、暖身<20交易日不進場，關鍵K/過濾/平均價/待進場已全移除；出場=底分型停損（高於進場價或無底分型改進場當根5K已形成低）＋浮盈+100拉不賠＋階梯停利＋無換盤強制平倉）依進場順序（entryDay, entryTickIdx）編號1..N，每頁pageSize筆（預設100）；page=null回最後一頁（最新交易），給focusEntryDay+focusEntryTickIdx（點圖上進場/出場標記時傳該筆身分）則回該筆所在頁並附focusNo編號，讓表格跳到該筆高亮。每列含編號、進場實際成交tick時間/價、出場時間/價/原因（stop停損/takeProfitGiveback停利回吐，換盤強制平倉已關掉故無日/夜盤強制出場，未出場為null持倉中）、出場前最高獲利（浮盈）maxProfit（持倉期間tick最高價-進場價，點數，逐tick真實值含進場tick故>=0，與階梯回吐停利追蹤的同一最大獲利，停利回吐筆恆>=200；持倉中為目前為止最高浮盈）、毛損益、淨損益（毛-4，成本每邊2點）與累積淨（已平倉逐筆累加，持倉列為此前累積）。maxProfit為null的是欄位新增前的既有交易，背景回填讀tick快取逐出場日重播（由前一交易日B checkpoint續跑、驗證重播交易與明細逐欄相符才只更新maxProfit、不改交易本身），maxProfitMissing為待回填筆數、maxProfitBackfilling為回填進行中、maxProfitBackfillError為最近回填錯誤（重播不符時該筆維持null並在此顯示）；讀取本身只讀b_trade_points快取並踢背景回填、不在請求內做逐tick計算。coverageDays/totalDays/coveredThroughDay顯示串流已算至哪一交易日，未算完時明細只到已算範圍。pendingSignal為舊待進場欄位、現行定義無待進場恆null。每列另附entryBucketS/exitBucketS（進出場5分K bucket key），供點明細列跳到圖上該筆交易位置（載入該段5分K、視窗框住進出場區間、白圈高亮標記，跨年份亦可）。",
    request: z.object({
      page: z.number().int().min(0).nullable().default(null),
      pageSize: z.number().int().min(10).max(200).default(100),
      focusEntryDay: z.string().nullable().default(null),
      focusEntryTickIdx: z.number().int().min(0).nullable().default(null),
    }),
    response: z.object({
      rows: z.array(
        z.object({
          no: z.number(),
          entryDay: z.string(),
          entryTickIdx: z.number(),
          entryTs: z.number(),
          entryPrice: z.number(),
          // 5m bucket keys of the entry/exit bars, so clicking a
          //明細 row can jump the chart window to the trade (load
          // that segment's bars + frame entry..exit) across years.
          entryBucketS: z.number(),
          exitBucketS: z.number().nullable(),
          stopPrice: z.number(),
          exitTs: z.number().nullable(),
          exitPrice: z.number().nullable(),
          exitReason: z
            .enum(["stop", "takeProfitGiveback", "daySessionEnd", "nightSessionEnd"])
            .nullable(),
          gross: z.number().nullable(),
          maxProfit: z.number().nullable(),
          net: z.number().nullable(),
          cumNet: z.number(),
        }),
      ),
      total: z.number(),
      closedTotal: z.number(),
      totalNet: z.number(),
      page: z.number(),
      pageCount: z.number(),
      pageSize: z.number(),
      focusNo: z.number().nullable(),
      coverageDays: z.number(),
      totalDays: z.number(),
      coveredThroughDay: z.string().nullable(),
      maxProfitMissing: z.number(),
      maxProfitBackfilling: z.boolean(),
      maxProfitBackfillError: z.string().nullable(),
      // Legacy pending-signal field: the current B definition
      // (daily-MAXMA cross entry) never arms a signal, so this
      // is always null; kept for response shape compatibility.
      pendingSignal: z
        .object({
          keyDay: z.string(),
          keyClosePrice: z.number(),
          avgEntryPrice: z.number().nullable(),
          prev60ClosePrice: z.number(),
          stopPrice: z.number(),
        })
        .nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const bp = schema.bTradePoints;
      const [agg] = await db
        .select({
          total: count(),
          closedTotal: sql<number>`coalesce(sum(case when ${bp.gross} is not null then 1 else 0 end), 0)`,
          totalNet: sql<number>`coalesce(sum(${bp.gross} - 4), 0)`,
        })
        .from(bp);
      const total = agg?.total ?? 0;
      const pageCount = Math.max(1, Math.ceil(total / args.pageSize));
      let focusNo: number | null = null;
      let page = args.page ?? pageCount - 1;
      if (args.focusEntryDay !== null && args.focusEntryTickIdx !== null) {
        const [before] = await db
          .select({ n: count() })
          .from(bp)
          .where(
            or(
              lt(bp.entryDay, args.focusEntryDay),
              and(
                eq(bp.entryDay, args.focusEntryDay),
                lt(bp.entryTickIdx, args.focusEntryTickIdx),
              ),
            ),
          );
        const [exists] = await db
          .select({ n: count() })
          .from(bp)
          .where(
            and(
              eq(bp.entryDay, args.focusEntryDay),
              eq(bp.entryTickIdx, args.focusEntryTickIdx),
            ),
          );
        if ((exists?.n ?? 0) > 0) {
          focusNo = (before?.n ?? 0) + 1;
          page = Math.floor((focusNo - 1) / args.pageSize);
        }
      }
      page = Math.min(Math.max(0, page), pageCount - 1);
      const offset = page * args.pageSize;
      const pageRows = await db
        .select()
        .from(bp)
        .orderBy(asc(bp.entryDay), asc(bp.entryTickIdx))
        .limit(args.pageSize)
        .offset(offset);
      // Cumulative net carried into this page: sum of closed net over
      // every trade before the page's first row.
      let cumNet = 0;
      const first = pageRows[0];
      if (first) {
        const [carry] = await db
          .select({
            net: sql<number>`coalesce(sum(${bp.gross} - 4), 0)`,
          })
          .from(bp)
          .where(
            or(
              lt(bp.entryDay, first.entryDay),
              and(
                eq(bp.entryDay, first.entryDay),
                lt(bp.entryTickIdx, first.entryTickIdx),
              ),
            ),
          );
        cumNet = carry?.net ?? 0;
      }
      const rows = pageRows.map((r, i) => {
        const net = r.gross === null ? null : r.gross - 4;
        if (net !== null) cumNet += net;
        return {
          no: offset + i + 1,
          entryDay: r.entryDay,
          entryTickIdx: r.entryTickIdx,
          entryTs: r.entryTs,
          entryPrice: r.entryPrice,
          entryBucketS: r.entryBucketS,
          exitBucketS: r.exitBucketS,
          stopPrice: r.stopPrice,
          exitTs: r.exitTs,
          exitPrice: r.exitPrice,
          exitReason: r.exitReason,
          gross: r.gross,
          maxProfit: r.maxProfit,
          net,
          cumNet,
        };
      });
      const [cov] = await db
        .select({
          coverageDays: count(),
          coveredThroughDay: max(schema.bTradeCoverage.day),
        })
        .from(schema.bTradeCoverage);
      const [cat] = await db
        .select({ n: count() })
        .from(schema.catalog)
        .where(eq(schema.catalog.status, "imported"));
      const maxProfitMissing = await countBMaxProfitMissing(db);
      if (maxProfitMissing > 0) kickBMaxProfitBackfill(db);
      // Latest B checkpoint's pending signal (legacy field,
      // always null under the daily-MAXMA-cross entry).
      let pendingSignal: {
        keyDay: string;
        keyClosePrice: number;
        avgEntryPrice: number | null;
        prev60ClosePrice: number;
        stopPrice: number;
      } | null = null;
      const [latestCov] = await db
        .select({ stateJson: schema.bTradeCoverage.stateJson })
        .from(schema.bTradeCoverage)
        .orderBy(desc(schema.bTradeCoverage.day))
        .limit(1);
      if (latestCov) {
        try {
          const parsed = JSON.parse(latestCov.stateJson) as DashedCrossState;
          if (parsed.version === 29 && parsed.pending) {
            pendingSignal = {
              keyDay: dayOfBucketS(parsed.pending.keyBucketS),
              keyClosePrice: parsed.pending.keyClosePrice,
              avgEntryPrice: parsed.pending.avgEntryPrice ?? null,
              prev60ClosePrice: parsed.pending.prev60ClosePrice,
              stopPrice: parsed.pending.stopPrice,
            };
          }
        } catch {
          // Unreadable checkpoint: report no pending signal rather
          // than guess; the stream rewrites it as it advances.
        }
      }
      return {
        rows,
        total,
        closedTotal: agg?.closedTotal ?? 0,
        totalNet: agg?.totalNet ?? 0,
        page,
        pageCount,
        pageSize: args.pageSize,
        focusNo,
        coverageDays: cov?.coverageDays ?? 0,
        totalDays: cat?.n ?? 0,
        coveredThroughDay: cov?.coveredThroughDay ?? null,
        maxProfitMissing,
        maxProfitBackfilling: bMaxProfitBackfillRunning,
        maxProfitBackfillError: bMaxProfitBackfillError,
        pendingSignal,
      };
    },
  }),

  prewarmBTradePoints: defineAction({
    description:
      "伺服器端推進全期真實逐tick串流（budgetMs內）逐日寫入B組交易點快取與checkpoint，並確認最近 days 個已匯入交易日已覆蓋（已追上時只補新匯入日）；回吐停利下無法以中段暖身校正，故由第一個交易日依序算起、分段續跑，讓打開5分K最新視窗直接讀快取顯示標記、不必在畫面前下載tick；回傳覆蓋至哪一交易日、本次新下載天數與耗時。建置後與每日排程匯入後會自動執行；同時踢背景回填既有交易的出場前最高獲利（浮盈）maxProfit（讀tick快取重播、只更新該欄）。",
    request: z.object({
      days: z.number().int().min(1).max(370).default(60),
      budgetMs: z.number().int().min(1000).max(540000).default(240000),
    }),
    response: z.object({
      daysInRange: z.number(),
      coveredDays: z.number(),
      downloadedDays: z.number(),
      resetDay: z.string().nullable(),
      lastCatalogDay: z.string().nullable(),
      coveredThroughDay: z.string().nullable(),
      elapsedMs: z.number(),
      tradesInRange: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await prewarmBRecentDays(db, args.days, args.budgetMs);
      kickBMaxProfitBackfill(db);
      ctx.invalidateQueries();
      return result;
    },
  }),

  getBTradePointsProgress: defineAction({
    description:
      "回傳B交易點逐tick計算的即時進度（是否計算中、本段已處理/總交易日數、目前處理日期、開始時間）與快取覆蓋（已覆蓋天數、覆蓋至哪一交易日），供5分K載入時顯示進度而非無限載入中；不排入計算佇列。",
    request: z.object({}),
    response: z.object({
      active: z.boolean(),
      startedAt: z.number(),
      daysDone: z.number(),
      daysTotal: z.number(),
      currentDay: z.string().nullable(),
      downloadedDays: z.number(),
      coverageDays: z.number(),
      coveredThroughDay: z.string().nullable(),
      totalDays: z.number(),
      computing: z.boolean(),
      backgroundError: z.string().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select({
          coverageDays: count(),
          coveredThroughDay: max(schema.bTradeCoverage.day),
        })
        .from(schema.bTradeCoverage);
      const [cat] = await db
        .select({ n: count() })
        .from(schema.catalog)
        .where(eq(schema.catalog.status, "imported"));
      const totalDays = cat?.n ?? 0;
      const coverageDays = row?.coverageDays ?? 0;
      // Polling progress also re-kicks the background catch-up if
      // the process restarted mid-loop, so an open chart always
      // converges without a heavy in-request computation.
      if (coverageDays < totalDays) kickBBackgroundAdvance(db);
      return {
        active: bComputeProgress.active || bBackgroundRunning,
        startedAt: bComputeProgress.startedAt,
        daysDone: bComputeProgress.daysDone,
        daysTotal: bComputeProgress.daysTotal,
        currentDay: bComputeProgress.currentDay,
        downloadedDays: bComputeProgress.downloadedDays,
        coverageDays,
        coveredThroughDay: row?.coveredThroughDay ?? null,
        totalDays,
        computing: bBackgroundRunning || dashedCrossRunning || bComputeProgress.active,
        backgroundError: bBackgroundError,
      };
    },
  }),

  precomputeStrategyTicks: defineAction({
    description:
      "分批預算一般模式日K的逐tick策略交易：依交易日順序讀tick（先讀持久tick快取、未快取才下載原始檔提取TX近月存入快取，已快取永不重抓），同時模擬六種組合（策略一/二×ER遮罩開/關、策略二 ER+CHOP+重疊組合遮罩，及策略一＋ER＋停損300（持倉 tick<=進場價-300 停損出場、與 tick<MIN 先到先出，出場後狀態觸發可再進場；舊 checkpoint 無此組合時只補算它、其餘組合不重跑）；MAX/MIN門檻用進場日之前已完成日K收盤（收盤=當日近月最後一筆tick價）前4/9/19日均值的最大/最小，開盤前固定，策略一狀態觸發、策略二穿越觸發且前一tick與當tick跟同一固定門檻比；遮罩只做多、進場需前一交易日日K ER20>0.2，組合另需CHOP14<50且重疊率<0.6（離線定義：重疊率為最近5根已完成日K各自與前一根重疊長度/自身高低幅平均）、出場照原規則）並存入資料庫；同一tick串流另跑全期回測對照面板16列（日K策略一/二×無遮罩/ER/ER+CHOP/組合＋策略一＋ER＋停損300，60K/5K策略一/二×無遮罩/ER，原始檔案列順序、近月最小到期、該週期固定門檻、ER前日）累積已平倉統計（扣成本每邊2點）。可中斷續跑（budgetMs/maxDays），新交易日自動接續；舊版預算（形成中MA門檻）會自動清除全重跑（重跑前先重試匯入失敗日期，救援CRC損壞但可解壓的交易日），reset=true 亦會清除重算。回傳進度含原組合與面板16列各自進度。",
    request: z.object({
      budgetMs: z.number().int().min(1000).max(540000).default(50000),
      maxDays: z.number().int().min(1).max(5000).default(400),
      reset: z.boolean().default(false),
    }),
    response: z.object({
      processedDays: z.number(),
      busy: z.boolean(),
      error: z.string().nullable(),
      progress: strategyProgressSchema,
      panelProgress: panelProgressSchema,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await runStrategyPrecompute(db, args);
      ctx.invalidateQueries();
      return {
        ...result,
        progress: await readStrategyProgress(db),
        panelProgress: (await readPanelStats(db)).progress,
      };
    },
  }),
  getTickCacheStatus: defineAction({
    description:
      "回傳持久tick快取覆蓋：已快取交易日數/總交易日、tick總數、壓縮後總容量（bytes）、每日期平均大小、全期預估容量（依實測bytes/tick外推）、快取日期範圍、背景回填狀態與逐日檔名格式（fileNamePattern）。快取只存台指期TX近月tick（無損高壓縮、原始列順序），每個交易日一個獨立壓縮檔案/紀錄（YYYY-MM-DD.bin，tick_cache以date為主鍵逐日分開存，不併成年份或全期大檔），已快取日期永不重新下載。",
    request: z.object({}),
    response: z.object({
      days: z.number(),
      totalDays: z.number(),
      ticks: z.number(),
      bytes: z.number(),
      avgBytesPerDay: z.number(),
      estimatedFullBytes: z.number(),
      earliestDay: z.string().nullable(),
      latestDay: z.string().nullable(),
      backfilling: z.boolean(),
      backfillError: z.string().nullable(),
      cacheHitsThisProcess: z.number(),
      downloadsThisProcess: z.number(),
      fileNamePattern: z.string(),
    }),
    async handler(ctx) {
      return readTickCacheStatus(ctx.db<typeof schema>());
    },
  }),

  backfillTickCache: defineAction({
    description:
      "分批回填持久tick快取：把尚未快取的交易日原始檔下載一次、提取台指期TX近月tick（最小到期、原始列順序、不存其他商品/遠月/價差）、無損高壓縮存入tick_cache（每交易日一個獨立紀錄、檔名YYYY-MM-DD.bin，不併成年份或全期大檔），存入前驗證tick數/首末筆/OHLC/量與逐筆round-trip；已快取日期永不重新下載。補檔同樣共用單一管線、期交所優先（近30交易日內先抓期交所官方檔、沒有才找Drive，舊檔自然走Drive）。優先順序：最近60個交易日、B交易點追算卡住處之後依序、其餘歷史由舊到新；低並行慢慢補，Drive配額擋下時停下本批並以長退避背景續補（不新增排程），同時踢B交易點背景追算（其下載的日子也會存入快取）。回傳本批下載天數（含來源拆分 taifexDays/driveDays）與快取覆蓋/容量。",
    request: z.object({
      budgetMs: z.number().int().min(1000).max(540000).default(240000),
      maxDays: z.number().int().min(1).max(5000).default(5000),
    }),
    response: z.object({
      downloadedDays: z.number(),
      // Source split of this chunk's downloads （期交所優先/Drive備援）.
      taifexDays: z.number(),
      driveDays: z.number(),
      failedDays: z.number(),
      quotaBlocked: z.boolean(),
      error: z.string().nullable(),
      remainingDays: z.number(),
      days: z.number(),
      totalDays: z.number(),
      ticks: z.number(),
      bytes: z.number(),
      avgBytesPerDay: z.number(),
      estimatedFullBytes: z.number(),
      earliestDay: z.string().nullable(),
      latestDay: z.string().nullable(),
      backfilling: z.boolean(),
      backfillError: z.string().nullable(),
      cacheHitsThisProcess: z.number(),
      downloadsThisProcess: z.number(),
      fileNamePattern: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const chunk = await runTickCacheBackfillChunk(db, args);
      // Continue in the background until full (quota backoff inside
      // the loop), and make sure the B stream is also advancing —
      // its downloads now populate the same cache.
      if (chunk.remainingDays > 0) kickTickCacheBackfill(db);
      kickBBackgroundAdvance(db);
      ctx.invalidateQueries();
      const status = await readTickCacheStatus(db);
      return {
        downloadedDays: chunk.downloadedDays,
        taifexDays: chunk.taifexDays,
        driveDays: chunk.driveDays,
        failedDays: chunk.failedDays,
        quotaBlocked: chunk.quotaBlocked,
        error: chunk.error,
        remainingDays: chunk.remainingDays,
        ...status,
      };
    },
  }),

  // Daily scheduled refresh (07:56 Asia/Taipei, the artifact's only
  // schedule): incremental import first, and only after it completes,
  // one precompute pass to catch the strategy checkpoint up to any
  // new trading day. Sequential in one action so the precompute can
  // never run against a half-imported day, replacing the former
  // every-10-minutes precompute schedule.
  dailyImportAndPrecompute: defineAction({
    description:
      "每日07:56排程串接，固定順序：增量匯入新交易日（只補新增、refreshCatalog；使用者規定2026-12-18期交所優先、沒有才找Drive，taifexDates/driveDates/cachedDates 為實際來源），匯入完成後接續執行一次逐tick策略預算補算新交易日，並預熱最近14個交易日的B交易點快取（只補新日），讓5分K最新視窗直接顯示標記；確保匯入完成才算，取代每10分鐘預算排程。匯入的新交易日tick存入持久tick快取，之後背景分批補齊歷史tick快取（已快取永不重抓、配額長退避）。",
    request: z.object({
      importBudgetMs: z.number().int().min(1000).max(540000).default(480000),
      precomputeBudgetMs: z.number().int().min(1000).max(540000).default(480000),
      maxFiles: z.number().int().min(1).max(5000).default(5000),
      maxDays: z.number().int().min(1).max(5000).default(400),
    }),
    response: z.object({
      processed: z.number(),
      imported: z.number(),
      fake: z.number(),
      failed: z.number(),
      failedDates: z.array(z.string()),
      taifexDates: z.array(z.string()),
      driveDates: z.array(z.string()),
      cachedDates: z.array(z.string()),
      precomputeProcessedDays: z.number(),
      precomputeBusy: z.boolean(),
      precomputeError: z.string().nullable(),
      bPrewarmDownloadedDays: z.number(),
      bPrewarmCoveredThroughDay: z.string().nullable(),
      bPrewarmError: z.string().nullable(),
      progress: strategyProgressSchema,
      panelProgress: panelProgressSchema,
      status: statusSchema,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const imported = await runImport(db, {
        budgetMs: args.importBudgetMs,
        maxFiles: args.maxFiles,
        refreshCatalog: true,
      });
      const precompute = await runStrategyPrecompute(db, {
        budgetMs: args.precomputeBudgetMs,
        maxDays: args.maxDays,
        reset: false,
      });
      // B markers for the default 5m window: extend the cache to
      // the newest trading day (checkpoint resume, normally one
      // day). A failure here must not fail the daily import.
      let bPrewarmDownloadedDays = 0;
      let bPrewarmCoveredThroughDay: string | null = null;
      let bPrewarmError: string | null = null;
      try {
        const prewarm = await prewarmBRecentDays(db, 14);
        bPrewarmDownloadedDays = prewarm.downloadedDays;
        bPrewarmCoveredThroughDay = prewarm.coveredThroughDay;
      } catch (err) {
        bPrewarmError = err instanceof Error ? err.message : String(err);
      }
      kickTickCacheBackfill(db);
      ctx.invalidateQueries();
      return {
        ...imported,
        precomputeProcessedDays: precompute.processedDays,
        precomputeBusy: precompute.busy,
        precomputeError: precompute.error,
        bPrewarmDownloadedDays,
        bPrewarmCoveredThroughDay,
        bPrewarmError,
        progress: await readStrategyProgress(db),
        panelProgress: (await readPanelStats(db)).progress,
        status: await readStatus(db),
      };
    },
  }),
} satisfies ActionsModule;

// ---------------------------------------------------------------------------
// Tick strategy precompute (live daily mode)
// ---------------------------------------------------------------------------

interface SerializedBase {
  prevCloses: number[];
  sum4: number;
  sum9: number;
  sum19: number;
  bucketS: number | null;
  bucketDay: string;
  bucketClose: number;
  prevPrice: number | null;
  nextId: number;
  open: Trade | null;
}

// Checkpoint format version. Version 5 = real-tick fixed-threshold
// caliber: MAX/MIN thresholds are fixed before the trading day from
// the last 4/9/19 completed daily closes (close = that day's last
// near-month tick price), strategy 1 is state-triggered, strategy 2
// crossing-triggered with the previous tick and this tick compared
// against the same fixed threshold (including across the day
// boundary and through warm-up). Earlier versions judged ticks
// against the forming day's moving MA5/MA10/MA20 (v4 also aligned
// the combo-mask gate with the offline definitions; v3 added the
// combo simulator; v2 = ER mask; v1 = daily-fractal mask). A stale
// checkpoint makes the precompute clear all six combinations and
// rerun from the first trading day (after retrying failed catalog
// imports, so a rescued historical day is included), and
// getStrategyTickTrades serves nothing meanwhile.
const CHECKPOINT_VERSION = 5;

function checkpointVersion(stateJson: string): number {
  try {
    const parsed = JSON.parse(stateJson) as { version?: unknown };
    return typeof parsed.version === "number" ? parsed.version : 1;
  } catch {
    return 0;
  }
}

function checkpointComboLastDay(stateJson: string): string | null {
  try {
    const parsed = JSON.parse(stateJson) as { comboLastDay?: unknown };
    return typeof parsed.comboLastDay === "string" ? parsed.comboLastDay : null;
  } catch {
    return null;
  }
}

function checkpointStopLastDay(stateJson: string): string | null {
  try {
    const parsed = JSON.parse(stateJson) as { stopLastDay?: unknown };
    return typeof parsed.stopLastDay === "string" ? parsed.stopLastDay : null;
  } catch {
    return null;
  }
}

interface SerializedMasked {
  base: SerializedBase;
  gateDay: string | null;
  gate: GateValues | null;
}

interface SerializedPanel {
  /** Last trading day fully simulated for the panel combinations. */
  lastDay: string | null;
  sims: Record<string, SerializedBase | SerializedMasked>;
  stats: Record<string, PanelComboStats>;
}

interface SerializedCheckpoint {
  version: number;
  lastDay: string | null;
  plain1: SerializedBase;
  plain2: SerializedBase;
  masked1: SerializedMasked;
  masked2: SerializedMasked;
  combo2: SerializedMasked;
  comboLastDay: string | null;
  /**
   * 策略一+ER+停損300 simulator + its own lastDay. Absent in
   * checkpoints written before the stop existed; that combination
   * then catches up over full history on its own while the other
   * combinations keep their state and trades untouched.
   */
  masked1Stop300?: SerializedMasked;
  stopLastDay?: string | null;
  /**
   * 全期回測對照 panel pass. Absent in checkpoints
   * written before the panel rerun existed; the panel then starts
   * from the first trading day while the live combinations keep
   * their state and trades untouched.
   */
  panel?: SerializedPanel;
}

function serializeBase(s: StrategyState): SerializedBase {
  return {
    prevCloses: s.prevCloses,
    sum4: s.sum4,
    sum9: s.sum9,
    sum19: s.sum19,
    bucketS: s.bucketS,
    bucketDay: s.bucketDay,
    bucketClose: s.bucketClose,
    prevPrice: s.prevPrice,
    nextId: s.nextId,
    open: s.open,
  };
}

function reviveBase(ser: SerializedBase): StrategyState {
  const open = ser.open ? { ...ser.open } : null;
  // Open trades saved by older checkpoint versions lack the combo
  // gate fields.
  if (open) {
    open.entryChop ??= null;
    open.entryOverlap ??= null;
  }
  return {
    prevCloses: [...ser.prevCloses],
    sum4: ser.sum4,
    sum9: ser.sum9,
    sum19: ser.sum19,
    bucketS: ser.bucketS,
    bucketDay: ser.bucketDay,
    bucketClose: ser.bucketClose,
    prevPrice: ser.prevPrice,
    // Closed trades live in the DB; in memory only the open trade (the
    // one that can still change) is needed, as trades[0] so the
    // simulator's open/last-trade bookkeeping stays consistent.
    trades: open ? [open] : [],
    open,
    nextId: ser.nextId,
  };
}

function serializeMasked(s: ErMaskedStrategyState): SerializedMasked {
  return { base: serializeBase(s.base), gateDay: s.gateDay, gate: s.gate };
}

function reviveMasked(
  ser: SerializedMasked,
  gateForDay: (day: string) => GateValues | null,
  variant: StrategyVariant,
  mode: MaskMode,
  stopLossPoints: number | null = null,
): ErMaskedStrategyState {
  return {
    base: reviveBase(ser.base),
    gateForDay,
    variant,
    mode,
    stopLossPoints,
    gateDay: ser.gateDay,
    gate: ser.gate,
  };
}

interface PanelRuntime {
  def: PanelComboDef;
  plain: StrategyState | null;
  masked: ErMaskedStrategyState | null;
  stats: PanelComboStats;
}

function panelBase(rt: PanelRuntime): StrategyState {
  // Exactly one of plain/masked is set, by construction below.
  return rt.plain ?? (rt.masked as ErMaskedStrategyState).base;
}

/**
 * Build the panel simulators (every row except 策略一+ER+停損300,
 * whose statistics come from that live combination's trades),
 * reviving checkpoint state when it is complete (every simulator
 * present); an incomplete/absent panel checkpoint starts fresh
 * from the first trading day.
 */
function createPanelRuntimes(
  saved: SerializedPanel | null,
  gateForDay: (day: string) => GateValues | null,
): PanelRuntime[] {
  const simDefs = PANEL_COMBOS.filter((def) => def.mask !== "er-stop300");
  const complete =
    saved !== null &&
    simDefs.every(
      (def) => saved.sims[def.key] !== undefined && saved.stats[def.key] !== undefined,
    );
  return simDefs.map((def) => {
    const stats =
      complete && saved ? { ...(saved.stats[def.key] as PanelComboStats) } : emptyPanelStats();
    if (def.mask === "none") {
      const ser = complete && saved ? (saved.sims[def.key] as SerializedBase) : null;
      return {
        def,
        plain: ser ? reviveBase(ser) : createStrategyState(),
        masked: null,
        stats,
      };
    }
    const ser = complete && saved ? (saved.sims[def.key] as SerializedMasked) : null;
    return {
      def,
      plain: null,
      masked: ser
        ? reviveMasked(ser, gateForDay, def.variant, def.mask as MaskMode)
        : createErMaskedStrategyState([], gateForDay, def.variant, def.mask as MaskMode),
      stats,
    };
  });
}

function serializePanel(runtimes: PanelRuntime[], lastDay: string | null): SerializedPanel {
  const sims: Record<string, SerializedBase | SerializedMasked> = {};
  const stats: Record<string, PanelComboStats> = {};
  for (const rt of runtimes) {
    sims[rt.def.key] = rt.plain
      ? serializeBase(rt.plain)
      : serializeMasked(rt.masked as ErMaskedStrategyState);
    stats[rt.def.key] = rt.stats;
  }
  return { lastDay, sims, stats };
}

/**
 * Feed one tick to a panel combination and accumulate closed-trade
 * statistics (net of 2 pts/side). One tick cannot both enter and
 * exit, so a change with no open trade afterwards is a close.
 * Closed trades are dropped from the simulator's list once counted:
 * only the open trade can still change, keeping memory O(1) over
 * 80k-trade 5K combinations.
 */
function applyPanelTick(
  rt: PanelRuntime,
  tick: { ts: number; day: string; price: number; bucketS: number },
): void {
  const changed = rt.plain
    ? applyStrategyTick(rt.plain, tick, rt.def.variant)
    : applyErMaskedStrategyTick(rt.masked as ErMaskedStrategyState, tick);
  if (!changed) return;
  const base = panelBase(rt);
  if (base.open !== null) return; // entry
  const trade = base.trades[base.trades.length - 1];
  if (!trade || trade.exitPrice === null) return;
  const gross = trade.exitPrice - trade.entryPrice; // long only
  const s = rt.stats;
  s.closed++;
  if (gross > 0) s.wins++;
  s.grossPnl += gross;
  s.cumNet += gross - 4; // 2 pts/side round-trip cost
  if (s.cumNet > s.peakNet) s.peakNet = s.cumNet;
  if (s.peakNet - s.cumNet > s.maxDrawdown) s.maxDrawdown = s.peakNet - s.cumNet;
  base.trades.length = 0;
}

/**
 * Session minute offset of a tick (night 15:00-05:00 = 0-839, day
 * 08:45-13:45 = 840-1139; closing ticks at 05:00:00 / 13:45 fold
 * into the prior minute), matching the bar aggregation in parseRpt
 * and the client's bucketSOf. Parsed ticks are session-only, so the
 * -1 outside-session case never occurs here.
 */
function sessionOffsetFromTs(ts: number): number {
  const taipeiMs = ts + 8 * 3600_000;
  const mins = Math.floor(taipeiMs / 60000) % 1440;
  const secs = Math.floor(ts / 1000) % 60;
  if (mins >= 900) return mins - 900;
  if (mins < 300) return 540 + mins;
  if (mins === 300 && secs === 0) return 839;
  if (mins >= 525 && mins < 825) return 840 + mins - 525;
  if (mins === 825) return SESSION_MINUTES - 1;
  return -1;
}

// Entry gate for one trading day: the previous trading day's
// confirmed daily ER20 / CHOP14 / overlap (makePrevDayGateLookup over
// the full daily history — a day's values read only bars through the
// previous trading day, so no forming-bar or future data). Same
// lookup the client builds for backtest replay and live intraday
// simulation.

let strategyPrecomputeRunning = false;

async function runStrategyPrecompute(
  db: Db,
  args: { budgetMs: number; maxDays: number; reset: boolean },
): Promise<{ processedDays: number; busy: boolean; error: string | null }> {
  if (strategyPrecomputeRunning) {
    return { processedDays: 0, busy: true, error: null };
  }
  strategyPrecomputeRunning = true;
  try {
    const [checkpointRow] = await db
      .select()
      .from(schema.strategyTickCheckpoint)
      .where(eq(schema.strategyTickCheckpoint.id, 1))
      .limit(1);
    let saved = checkpointRow
      ? (JSON.parse(checkpointRow.stateJson) as SerializedCheckpoint)
      : null;
    if (args.reset || (saved && saved.version < CHECKPOINT_VERSION)) {
      // Full rerun (manual reset, or the strategy definition changed
      // — v5 fixed thresholds): first retry failed catalog imports so
      // a rescued historical trading day (e.g. 2016-01-28, CRC-damaged
      // but deflate-recoverable) is part of the rerun instead of being
      // inserted behind the checkpoint later. A still-unrecoverable
      // file (truncated before the TX rows) simply stays failed.
      const failed = await db
        .select({ date: schema.catalog.date })
        .from(schema.catalog)
        .where(eq(schema.catalog.status, "failed"))
        .orderBy(asc(schema.catalog.date))
        .limit(60);
      if (failed.length > 0) {
        await runImport(db, {
          budgetMs: 120000,
          maxFiles: failed.length,
          refreshCatalog: false,
          dates: failed.map((r) => r.date),
        }).catch(() => undefined);
      }
      await db.batch([
        db.delete(schema.strategyTickTrades),
        db.delete(schema.strategyTickCheckpoint),
      ]);
      saved = null;
    } else if (!saved) {
      // Trades without a checkpoint cannot be resumed or trusted
      // (checkpoint and trades are written in the same batch).
      await db.delete(schema.strategyTickTrades);
    }
    const catalogDays = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(eq(schema.catalog.status, "imported"))
      .orderBy(asc(schema.catalog.date));
    // The original live combinations rerun together from version 5;
    // the combo and 策略一+ER+停損300 combinations track their own
    // lastDay so their progress can be reported separately (absent
    // in older checkpoints: that combination then catches up over
    // full history while the others stay untouched), and the panel
    // combinations track panel.lastDay likewise. The day loop covers
    // the union: each day runs whichever simulators still need it.
    const mainStartIdx = saved?.lastDay
      ? catalogDays.findIndex((d) => d.date === saved.lastDay) + 1
      : 0;
    const savedComboLastDay = saved?.comboLastDay ?? null;
    const comboStartIdx = savedComboLastDay
      ? catalogDays.findIndex((d) => d.date === savedComboLastDay) + 1
      : 0;
    // A panel checkpoint whose lastDay is no longer in the catalog
    // cannot be resumed consistently; rerun the panel from scratch.
    let savedPanel = saved?.panel ?? null;
    if (
      savedPanel?.lastDay &&
      !catalogDays.some((d) => d.date === savedPanel?.lastDay)
    ) {
      savedPanel = null;
    }
    const savedPanelLastDay = savedPanel?.lastDay ?? null;
    const panelStartIdx = savedPanelLastDay
      ? catalogDays.findIndex((d) => d.date === savedPanelLastDay) + 1
      : 0;
    // 停損300 catch-up: only a checkpoint carrying both the simulator
    // state and a lastDay still in the catalog can resume; anything
    // else reruns that one combination from the first trading day
    // (its stored trades are cleared first so no stale rows survive
    // the restarted trade numbering).
    const savedStop =
      saved?.masked1Stop300 &&
      saved.stopLastDay &&
      catalogDays.some((d) => d.date === saved.stopLastDay)
        ? saved.masked1Stop300
        : null;
    const savedStopLastDay = savedStop ? (saved?.stopLastDay ?? null) : null;
    if (saved && !savedStop) {
      await db
        .delete(schema.strategyTickTrades)
        .where(eq(schema.strategyTickTrades.masked, 3));
    }
    const stopStartIdx = savedStopLastDay
      ? catalogDays.findIndex((d) => d.date === savedStopLastDay) + 1
      : 0;
    const startIdx = Math.min(mainStartIdx, comboStartIdx, panelStartIdx, stopStartIdx);
    const pending = catalogDays.slice(startIdx, startIdx + args.maxDays);
    if (pending.length === 0) {
      return { processedDays: 0, busy: false, error: null };
    }

    const dailyRows = await db
      .select()
      .from(schema.bars1d)
      .orderBy(asc(schema.bars1d.s));
    const dailyBars: Bar[] = dailyRows.map((r) => ({
      s: r.s,
      day: r.tradingDay,
      ts: r.ts,
      contract: r.contract,
      o: r.o,
      h: r.h,
      l: r.l,
      c: r.c,
      v: r.v,
    }));
    const gateForDay = makePrevDayGateLookup(dailyBars);

    const plain: Record<StrategyVariant, StrategyState> = {
      1: saved ? reviveBase(saved.plain1) : createStrategyState(),
      2: saved ? reviveBase(saved.plain2) : createStrategyState(),
    };
    const masked: Record<StrategyVariant, ErMaskedStrategyState> = {
      1: saved
        ? reviveMasked(saved.masked1, gateForDay, 1, "er")
        : createErMaskedStrategyState([], gateForDay, 1, "er"),
      2: saved
        ? reviveMasked(saved.masked2, gateForDay, 2, "er")
        : createErMaskedStrategyState([], gateForDay, 2, "er"),
    };
    const combo: ErMaskedStrategyState = saved
      ? reviveMasked(saved.combo2, gateForDay, 2, "combo")
      : createErMaskedStrategyState([], gateForDay, 2, "combo");
    const stop300: ErMaskedStrategyState = savedStop
      ? reviveMasked(savedStop, gateForDay, 1, "er", STOP_LOSS_POINTS)
      : createErMaskedStrategyState([], gateForDay, 1, "er", STOP_LOSS_POINTS);
    const panelRuntimes = createPanelRuntimes(savedPanel, gateForDay);

    const deadline = Date.now() + args.budgetMs;
    // Parallel download prefetch, sequential simulation: the simulators
    // are stateful across days, but Drive downloads are the bottleneck.
    // Drive's aggregate rate only saturates around ~24 concurrent
    // downloads (measured for the bar import, which uses 24 workers);
    // a small prefetch window leaves most of that bandwidth unused and
    // the full-history precompute takes many times longer.
    const PREFETCH = 24;
    type FetchOutcome =
      | { ok: true; outcome: Awaited<ReturnType<typeof downloadAndParseDay>> }
      | { ok: false; error: string };
    const fetches = new Map<number, Promise<FetchOutcome>>();
    const controllers = new Map<number, AbortController>();
    const startFetch = (i: number) => {
      const target = pending[i];
      if (!target || fetches.has(i)) return;
      const controller = new AbortController();
      controllers.set(i, controller);
      fetches.set(
        i,
        (async (): Promise<FetchOutcome> => {
          // Drive intermittently 403s under parallel load; retry with
          // backoff before giving up on the day (checkpoint stays put).
          let lastError = "未知錯誤";
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, attempt * 4000));
            }
            if (controller.signal.aborted) {
              return { ok: false, error: "已取消" };
            }
            try {
              const outcome = await loadDayCached(db, target.date, target.fileId, {
                signal: controller.signal,
              });
              return { ok: true, outcome };
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
              if (controller.signal.aborted) break;
            }
          }
          return { ok: false, error: lastError };
        })(),
      );
    };
    for (let i = 0; i < Math.min(PREFETCH, pending.length); i++) startFetch(i);

    let processedDays = 0;
    let error: string | null = null;
    let lastDay: string | null = saved?.lastDay ?? null;
    let comboLastDay: string | null = savedComboLastDay;
    let stopLastDay: string | null = savedStopLastDay;
    let panelLastDay: string | null = savedPanelLastDay;
    try {
      for (let i = 0; i < pending.length; i++) {
        if (processedDays > 0 && Date.now() >= deadline) break;
        // Yield Drive bandwidth to an in-progress tick-replay fetch.
        while (tickFetchesActive > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (processedDays > 0 && Date.now() >= deadline) break;
        const target = pending[i];
        if (!target) break;
        startFetch(i + PREFETCH);
        const fetched = await fetches.get(i);
        // Release the prefetched day's tick arrays once consumed; only
        // the in-flight window (PREFETCH days) stays in memory.
        fetches.delete(i);
        controllers.delete(i);
        let outcome =
          fetched && fetched.ok ? fetched.outcome : null;
        if (!outcome) {
          // The catalog file id may be stale (file replaced in Drive
          // after import): refresh it from the year folder and retry
          // once before stopping at this day.
          const refreshedId = await refreshCatalogFileId(db, target.date).catch(
            () => null,
          );
          if (refreshedId && refreshedId !== target.fileId) {
            outcome = await loadDayCached(db, target.date, refreshedId).catch(
              () => null,
            );
          }
        }
        if (!outcome) {
          error = `${target.date} tick 下載失敗（${fetched && !fetched.ok ? fetched.error : "未知錯誤"}），預算停在此日之前，可重試續跑。`;
          break;
        }
        if (outcome.kind === "fake") {
          error = `${target.date} tick 檔案異常（非交易日假檔案），預算停在此日之前。`;
          break;
        }
        const day = outcome;
        const epochDay = Math.floor(
          Date.UTC(
            Number(target.date.slice(0, 4)),
            Number(target.date.slice(5, 7)) - 1,
            Number(target.date.slice(8, 10)),
          ) / 86400000,
        );
        const bucketS = epochDay * SESSION_MINUTES;
        // Which simulators still need this day: while the combo, stop300 or
        // panel combinations catch up over history, combinations
        // already past the day do not rerun.
        const absIdx = startIdx + i;
        const runMain = absIdx >= mainStartIdx;
        const runCombo = absIdx >= comboStartIdx;
        const runStop = absIdx >= stopStartIdx;
        const runPanel = absIdx >= panelStartIdx;
        // Trades opened/closed today, keyed by combination + trade id;
        // values are live references, persisted at their end-of-day state.
        const changed = new Map<
          string,
          { variant: StrategyVariant; masked: number; trade: Trade }
        >();
        const noteChanged = (
          variant: StrategyVariant,
          mask: number,
          state: StrategyState,
        ) => {
          const trade = state.open ?? state.trades[state.trades.length - 1];
          if (trade) {
            changed.set(`${variant}-${mask}-${trade.id}`, {
              variant,
              masked: mask,
              trade,
            });
          }
        };
        for (let t = 0; t < day.tickTs.length; t++) {
          const ts = day.tickTs[t] ?? 0;
          const price = day.tickP[t] ?? 0;
          const tick = { ts, day: target.date, price, bucketS };
          if (runMain) {
            if (applyStrategyTick(plain[1], tick, 1)) noteChanged(1, 0, plain[1]);
            if (applyStrategyTick(plain[2], tick, 2)) noteChanged(2, 0, plain[2]);
            if (applyErMaskedStrategyTick(masked[1], tick)) {
              noteChanged(1, 1, masked[1].base);
            }
            if (applyErMaskedStrategyTick(masked[2], tick)) {
              noteChanged(2, 1, masked[2].base);
            }
          }
          if (runCombo && applyErMaskedStrategyTick(combo, tick)) {
            noteChanged(2, 2, combo.base);
          }
          if (runStop && applyErMaskedStrategyTick(stop300, tick)) {
            noteChanged(1, 3, stop300.base);
          }
          if (runPanel) {
            // Same tick, three bucket keys: daily, 60m and 5m
            // (session-aligned, matching the stored bar keys).
            const offset = Math.max(0, sessionOffsetFromTs(ts));
            const tick60 = {
              ts,
              day: target.date,
              price,
              bucketS: bucketS + Math.floor(offset / 60) * 60,
            };
            const tick5 = {
              ts,
              day: target.date,
              price,
              bucketS: bucketS + Math.floor(offset / 5) * 5,
            };
            for (const rt of panelRuntimes) {
              applyPanelTick(
                rt,
                rt.def.tf === "1d" ? tick : rt.def.tf === "60m" ? tick60 : tick5,
              );
            }
          }
        }
        if (runMain) lastDay = target.date;
        if (runCombo) comboLastDay = target.date;
        if (runStop) stopLastDay = target.date;
        if (runPanel) panelLastDay = target.date;
        const checkpoint: SerializedCheckpoint = {
          version: CHECKPOINT_VERSION,
          lastDay,
          plain1: serializeBase(plain[1]),
          plain2: serializeBase(plain[2]),
          masked1: serializeMasked(masked[1]),
          masked2: serializeMasked(masked[2]),
          combo2: serializeMasked(combo),
          comboLastDay,
          masked1Stop300: serializeMasked(stop300),
          stopLastDay,
          panel: serializePanel(panelRuntimes, panelLastDay),
        };
        const statements: BatchItem<"sqlite">[] = [];
        for (const { variant, masked: mask, trade } of changed.values()) {
          const row = {
            variant,
            masked: mask,
            tradeNo: trade.id,
            entryTs: trade.entryTs,
            entryDay: trade.entryDay,
            entryPrice: trade.entryPrice,
            entryBucketS: trade.entryBucketS,
            entryThreshold: trade.entryThreshold,
            side: trade.side,
            entryEr: trade.entryEr,
            entryChop: trade.entryChop,
            entryOverlap: trade.entryOverlap,
            exitTs: trade.exitTs,
            exitDay: trade.exitDay,
            exitPrice: trade.exitPrice,
            exitBucketS: trade.exitBucketS,
            exitThreshold: trade.exitThreshold,
            exitReason: trade.exitReason,
          };
          statements.push(
            db
              .insert(schema.strategyTickTrades)
              .values(row)
              .onConflictDoUpdate({
                target: [
                  schema.strategyTickTrades.variant,
                  schema.strategyTickTrades.masked,
                  schema.strategyTickTrades.tradeNo,
                ],
                set: row,
              }),
          );
        }
        statements.push(
          db
            .insert(schema.strategyTickCheckpoint)
            .values({
              id: 1,
              lastDay,
              stateJson: JSON.stringify(checkpoint),
              updatedAt: Date.now(),
            })
            .onConflictDoUpdate({
              target: schema.strategyTickCheckpoint.id,
              set: {
                lastDay,
                stateJson: JSON.stringify(checkpoint),
                updatedAt: Date.now(),
              },
            }),
        );
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
        processedDays++;
      }
    } finally {
      for (const controller of controllers.values()) controller.abort();
    }
    return { processedDays, busy: false, error };
  } finally {
    strategyPrecomputeRunning = false;
  }
}

/**
 * Re-resolve one date's Drive file id from its year folder (the file may
 * have been replaced after import, leaving the catalog id stale and
 * downloads 403ing). Updates the catalog when the id changed; returns
 * the current id, or null when the file is not found in the folder.
 */
async function refreshCatalogFileId(db: Db, date: string): Promise<string | null> {
  const year = date.slice(0, 4);
  const root = await listDriveFolder(ROOT_FOLDER_ID);
  const yearFolder = root.find((e) => e.name === year);
  if (!yearFolder) return null;
  const entries = await listDriveFolder(yearFolder.id);
  const name = `Daily_${date.replaceAll("-", "_")}.zip`;
  const entry = entries.find((e) => e.name === name);
  if (!entry) return null;
  await db
    .update(schema.catalog)
    .set({ fileId: entry.id, updatedAt: Date.now() })
    .where(eq(schema.catalog.date, date));
  return entry.id;
}

// ---------------------------------------------------------------------------
// Drive catalog
// ---------------------------------------------------------------------------

interface DriveEntry {
  name: string;
  id: string;
}

async function listDriveFolder(folderId: string): Promise<DriveEntry[]> {
  const res = await fetchBytesWithTimeout(
    `https://drive.google.com/embeddedfolderview?id=${folderId}#list`,
  );
  if (!res.ok) throw new Error(`Drive folder list failed: HTTP ${res.status}`);
  const html = new TextDecoder().decode(res.bytes);
  const entries: DriveEntry[] = [];
  const re = /id="entry-([^"]+)".*?flip-entry-title">([^<]+)</gs;
  for (const m of html.matchAll(re)) {
    const id = m[1];
    const name = m[2];
    if (id && name) entries.push({ id, name: name.trim() });
  }
  return entries;
}

async function ensureCatalog(db: Db, refresh: boolean): Promise<void> {
  const [existing] = await db.select({ n: count() }).from(schema.catalog);
  const isEmpty = (existing?.n ?? 0) === 0;
  if (!isEmpty && !refresh) return;

  const root = await listDriveFolder(ROOT_FOLDER_ID);
  const yearFolders = root.filter((e) => /^\d{4}$/.test(e.name));
  // Full scan when building the catalog; afterwards only the current and
  // previous year folders can gain new files.
  const taipeiYear = new Date(Date.now() + 8 * 3600_000).getUTCFullYear();
  const toScan = isEmpty
    ? yearFolders
    : yearFolders.filter((e) => Number(e.name) >= taipeiYear - 1);

  // date -> {fileId, folderYear}; prefer the folder matching the date's year
  // when the same Daily file appears in two year folders.
  const found = new Map<string, { fileId: string; folderYear: number }>();
  const queue = [...toScan];
  const workers = Array.from({ length: 6 }, async () => {
    for (;;) {
      const folder = queue.shift();
      if (!folder) return;
      const entries = await listDriveFolder(folder.id);
      for (const entry of entries) {
        const m = /^Daily_(\d{4})_(\d{2})_(\d{2})\.zip$/.exec(entry.name);
        if (!m) continue;
        const date = `${m[1]}-${m[2]}-${m[3]}`;
        const folderYear = Number(folder.name);
        const prev = found.get(date);
        if (!prev || (folderYear === Number(m[1]) && prev.folderYear !== Number(m[1]))) {
          found.set(date, { fileId: entry.id, folderYear });
        }
      }
    }
  });
  await Promise.all(workers);

  const now = Date.now();
  const rows = [...found.entries()].map(([date, v]) => ({
    date,
    fileId: v.fileId,
    status: "pending" as const,
    updatedAt: now,
  }));
  for (let i = 0; i < rows.length; i += 400) {
    await db
      .insert(schema.catalog)
      .values(rows.slice(i, i + 400))
      .onConflictDoNothing();
  }
  // If a fake/failed date's file was replaced (new file id), retry it.
  const stale = await db
    .select()
    .from(schema.catalog)
    .where(inArray(schema.catalog.status, ["fake", "failed"]));
  for (const row of stale) {
    const f = found.get(row.date);
    if (f && f.fileId !== row.fileId) {
      await db
        .update(schema.catalog)
        .set({ fileId: f.fileId, status: "pending", error: null, updatedAt: now })
        .where(eq(schema.catalog.date, row.date));
    }
  }
  // Days imported from TAIFEX (Drive lacked them at the time): once
  // Drive gains the file, swap the source back to Drive — TAIFEX
  // only keeps the last 30 trading days, Drive is the durable copy.
  // The imported bars/status stay untouched.
  const taifexRows = await db
    .select({ date: schema.catalog.date })
    .from(schema.catalog)
    .where(sql`${schema.catalog.fileId} LIKE 'taifex:%'`);
  for (const row of taifexRows) {
    const f = found.get(row.date);
    if (f) {
      await db
        .update(schema.catalog)
        .set({ fileId: f.fileId, updatedAt: now })
        .where(eq(schema.catalog.date, row.date));
    }
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

interface ImportArgs {
  budgetMs: number;
  maxFiles: number;
  refreshCatalog: boolean;
  dates?: string[];
}

async function runImport(
  db: Db,
  args: ImportArgs,
): Promise<{
  processed: number;
  imported: number;
  fake: number;
  failed: number;
  failedDates: string[];
  /** Days actually downloaded from TAIFEX this run （期交所優先）. */
  taifexDates: string[];
  /** Days actually downloaded from Drive this run （備援/舊檔）. */
  driveDates: string[];
  /** Days imported from the tick cache this run (no download). */
  cachedDates: string[];
}> {
  // 使用者規定 2026-12-18: 期交所優先、沒有才找 Drive. Incremental
  // runs probe TAIFEX for new trading days FIRST (only days after
  // the latest imported day, never history); whatever TAIFEX does
  // not have yet is then looked for in the Drive catalog below,
  // and every download itself goes through the single
  // loadDayCached pipeline, which also tries TAIFEX before Drive
  // for recent days. Explicit-dates re-imports skip the probe but
  // still download TAIFEX-first through the same pipeline.
  const taifexDates: string[] =
    !args.dates || args.dates.length === 0
      ? await importTaifexNewDays(db).catch(() => [])
      : [];
  await ensureCatalog(db, args.refreshCatalog);

  let targets: { date: string; fileId: string }[];
  if (args.dates && args.dates.length > 0) {
    targets = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(inArray(schema.catalog.date, args.dates))
      .orderBy(desc(schema.catalog.date));
  } else {
    // Incremental only （使用者規定：TICK 資料只補新增的）: pending dates
    // (new trading days / unfinished backfill) first, newest first so
    // recent data lands immediately; failed dates retry automatically
    // only when newer than the latest imported day (a new day's
    // transient failure). Already-imported history is never
    // re-downloaded, and a permanently damaged old file (e.g.
    // 2026-11-23, truncated before any TX row) is not re-fetched on
    // every run — it retries only if Drive replaces the file
    // (ensureCatalog resets it to pending on a changed file id) or a
    // caller explicitly passes dates.
    const [latest] = await db
      .select({ maxDate: max(schema.catalog.date) })
      .from(schema.catalog)
      .where(eq(schema.catalog.status, "imported"));
    const latestImported = latest?.maxDate ?? "";
    targets = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(
        or(
          eq(schema.catalog.status, "pending"),
          and(
            eq(schema.catalog.status, "failed"),
            gt(schema.catalog.date, latestImported),
          ),
        ),
      )
      .orderBy(
        sql`CASE WHEN ${schema.catalog.status} = 'failed' THEN 1 ELSE 0 END`,
        desc(schema.catalog.date),
      )
      .limit(args.maxFiles);
  }

  const deadline = Date.now() + args.budgetMs;
  let processed = taifexDates.length;
  let imported = taifexDates.length;
  const driveDates: string[] = [];
  const cachedDates: string[] = [];
  let fake = 0;
  let failed = 0;
  const failedDates: string[] = [];
  let cursor = 0;
  // Serialize DB writes; downloads/parsing run concurrently.
  let writeChain: Promise<void> = Promise.resolve();
  const enqueueWrite = (fn: () => Promise<void>) => {
    writeChain = writeChain.then(fn, fn);
    return writeChain;
  };

  const worker = async () => {
    for (;;) {
      if (Date.now() >= deadline) return;
      // Yield Drive bandwidth to an in-progress tick-replay day fetch.
      while (tickFetchesActive > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (Date.now() >= deadline) return;
      const idx = cursor++;
      const target = targets[idx];
      if (!target) return;
      processed++;
      const controller = new AbortController();
      importAbortControllers.add(controller);
      try {
        const outcome = await loadDayCached(db, target.date, target.fileId, {
          signal: controller.signal,
        });
        if (outcome.kind === "fake") {
          fake++;
          await enqueueWrite(async () => {
            await db
              .update(schema.catalog)
              .set({ status: "fake", error: null, updatedAt: Date.now() })
              .where(eq(schema.catalog.date, target.date));
          });
        } else {
          imported++;
          if (outcome.fromTickCache) cachedDates.push(target.date);
          else if (outcome.source === "taifex") taifexDates.push(target.date);
          else driveDates.push(target.date);
          await enqueueWrite(() => saveDay(db, target.date, outcome));
        }
      } catch (err) {
        if (controller.signal.aborted) {
          // Deferred for a tick-replay fetch; leave the date pending so a
          // later import run retries it. Not a failure.
          processed--;
        } else {
          failed++;
          failedDates.push(target.date);
          const message = err instanceof Error ? err.message : String(err);
          await enqueueWrite(async () => {
            await db
              .update(schema.catalog)
              .set({
                status: "failed",
                error: message.slice(0, 300),
                updatedAt: Date.now(),
              })
              .where(eq(schema.catalog.date, target.date));
          }).catch(() => undefined);
        }
      } finally {
        importAbortControllers.delete(controller);
      }
    }
  };
  await Promise.all(Array.from({ length: 24 }, worker));
  await writeChain;
  taifexDates.sort();
  driveDates.sort();
  cachedDates.sort();
  return {
    processed,
    imported,
    fake,
    failed,
    failedDates,
    taifexDates,
    driveDates,
    cachedDates,
  };
}

// ---------------------------------------------------------------------------
// TAIFEX official first source: 前30個交易日期貨每筆成交資料
// （使用者規定 2026-12-18: 期交所優先、沒有才找 Drive; TAIFEX keeps
// only the last ~30 trading days, so older days naturally fall
// through to Drive in the same single pipeline)
// https://www.taifex.com.tw/file/taifex/Dailydownload/DailydownloadCSV/Daily_YYYY_MM_DD.zip
// Same file layout as the Drive copies (they originate here), so the
// identical parseRpt caliber applies: near month = smallest plain
// expiry >= trading month, original row order, night session rows
// (previous calendar evening) attributed to the trading day. A
// catalog row sourced from TAIFEX stores fileId "taifex:Daily_....zip"
// so every tick pipeline (replay, precompute, B points, backtests)
// re-downloads from TAIFEX via downloadAndParseDay; once Drive gains
// the file, ensureCatalog swaps the fileId back to the Drive id
// (TAIFEX only keeps the last 30 trading days).
// ---------------------------------------------------------------------------

const TAIFEX_FILE_PREFIX = "taifex:";

function taifexFileId(date: string): string {
  return `${TAIFEX_FILE_PREFIX}Daily_${date.replaceAll("-", "_")}.zip`;
}

/**
 * TAIFEX keeps only the last ~30 trading days of per-trade files
 * (~42 calendar days, a few more around holidays). Within this
 * window the single download pipeline always tries TAIFEX first
 * （期交所優先）; older days skip the probe and go straight to
 * Drive （舊檔自然落到 Drive), so history backfill never hammers
 * TAIFEX with thousands of certain 404s.
 */
const TAIFEX_WINDOW_DAYS = 45;
function taifexMayHaveDay(date: string): boolean {
  const ageDays =
    (Date.now() - Date.parse(`${date}T00:00:00+08:00`)) / 86400_000;
  return ageDays >= -1 && ageDays <= TAIFEX_WINDOW_DAYS;
}

async function downloadTaifexDay(
  date: string,
  collectTicks = false,
  signal?: AbortSignal,
): Promise<ParsedDay | null> {
  const url = `https://www.taifex.com.tw/file/taifex/Dailydownload/DailydownloadCSV/Daily_${date.replaceAll("-", "_")}.zip`;
  const res = await fetchBytesWithTimeout(url, signal);
  if (!res.ok) return null; // not published (yet) / non-trading day
  const zip = res.bytes;
  // Non-trading days redirect to an HTML 404 page; a real tick file
  // is a PK zip well over 1KB.
  if (zip.length < 1024 || zip[0] !== 0x50 || zip[1] !== 0x4b) return null;
  const raw = await unzipFirstEntry(zip);
  const parsed = await parseRpt(date, raw, collectTicks);
  parsed.source = "taifex";
  return parsed;
}

async function importTaifexNewDays(db: Db): Promise<string[]> {
  const [latest] = await db
    .select({ maxDate: max(schema.catalog.date) })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"));
  const latestImported = latest?.maxDate;
  if (!latestImported) return [];
  // TAIFEX publishes the day's file after the close (~16:35-16:53
  // Taipei); only probe today from 17:00 Taipei on, otherwise the
  // last completed calendar day.
  const taipeiNow = new Date(Date.now() + 8 * 3600_000);
  const taipeiToday = taipeiNow.toISOString().slice(0, 10);
  const lastCandidate =
    taipeiNow.getUTCHours() >= 17
      ? taipeiToday
      : new Date(taipeiNow.getTime() - 86400_000).toISOString().slice(0, 10);
  if (lastCandidate <= latestImported) return [];
  // Only recent new days: at most 14 calendar days back from the last
  // candidate (older gaps are filled from the Drive catalog next,
  // still downloading TAIFEX-first while within its window).
  const windowStart = new Date(
    Date.parse(`${lastCandidate}T00:00:00Z`) - 13 * 86400_000,
  )
    .toISOString()
    .slice(0, 10);
  const start =
    latestImported >= windowStart
      ? new Date(Date.parse(`${latestImported}T00:00:00Z`) + 86400_000)
          .toISOString()
          .slice(0, 10)
      : windowStart;
  const importedDates: string[] = [];
  for (
    let t = Date.parse(`${start}T00:00:00Z`);
    t <= Date.parse(`${lastCandidate}T00:00:00Z`);
    t += 86400_000
  ) {
    const date = new Date(t).toISOString().slice(0, 10);
    const dow = new Date(t).getUTCDay();
    if (dow === 0 || dow === 6) continue; // weekend: never a trading day
    const [existing] = await db
      .select({ status: schema.catalog.status })
      .from(schema.catalog)
      .where(eq(schema.catalog.date, date))
      .limit(1);
    if (existing?.status === "imported") continue;
    // TAIFEX is probed before Drive is even scanned. A weekday with
    // no TAIFEX file by the next day is a holiday (or not yet
    // published); skip it here — the Drive catalog pass that
    // follows may still have it.
    // Single tick pipeline: a day already in the persistent tick
    // cache is never downloaded again, even on the TAIFEX path.
    let outcome = await readTickCacheDay(db, date).catch(() => null);
    if (!outcome) {
      outcome = await downloadTaifexDay(
        date,
        true,
        AbortSignal.timeout(90000),
      ).catch(() => null);
      if (outcome) {
        await storeTickCacheDay(db, date, outcome).catch((err) => {
          console.error(`tick cache store failed for ${date}:`, err);
        });
      }
    }
    if (!outcome) continue;
    await db
      .insert(schema.catalog)
      .values({
        date,
        fileId: taifexFileId(date),
        status: "pending",
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: schema.catalog.date,
        set: { fileId: taifexFileId(date), updatedAt: Date.now() },
      });
    await saveDay(db, date, outcome);
    importedDates.push(date);
  }
  return importedDates;
}

interface ParsedDay {
  kind: "ok";
  contract: string;
  ticks: number;
  volume: number;
  bars1m: BarRow[];
  bars5m: BarRow[];
  bars60m: BarRow[];
  bars1d: BarRow[];
  // Per-tick columns (TX near month only, original file row order).
  // The single loadDayCached pipeline always collects them so a
  // downloaded day can be stored in the persistent tick cache.
  tickTs: number[];
  tickP: number[];
  tickQ: number[];
  // Where the raw file came from on download: drive | taifex.
  source?: "drive" | "taifex";
  // True when served from the persistent tick cache (no download).
  fromTickCache?: boolean;
}

async function downloadAndParseDay(
  date: string,
  fileId: string,
  collectTicks = false,
  signal?: AbortSignal,
): Promise<ParsedDay | { kind: "fake" }> {
  if (fileId.startsWith(TAIFEX_FILE_PREFIX)) {
    // Day imported from TAIFEX: re-download the official file
    // (kept for the last 30 trading days; after that,
    // ensureCatalog/refreshCatalogFileId swaps in the Drive file
    // id once Drive gains the file, and the Drive path below —
    // itself TAIFEX-first while in window — takes over).
    const outcome = await downloadTaifexDay(date, collectTicks, signal);
    if (!outcome) {
      throw new Error(
        `TAIFEX ${date} 逐筆檔已下架且 Drive 尚無此檔，無法重新下載 tick。`,
      );
    }
    return outcome;
  }
  // 使用者規定 2026-12-18: 期交所優先、沒有才找 Drive — inside the
  // single loadDayCached pipeline every entry point shares
  // (daily/manual import, tick-cache backfill, B追算， precompute,
  // backtests, replay). Recent days try the official TAIFEX file
  // first; only when TAIFEX does not have it (not published yet,
  // holiday, transient failure) does the Drive copy below get
  // used. Older days are outside TAIFEX's ~30-trading-day window
  // and go straight to Drive.
  if (taifexMayHaveDay(date)) {
    try {
      const taifex = await downloadTaifexDay(date, collectTicks, signal);
      if (taifex) return taifex;
    } catch (err) {
      if (signal?.aborted) throw err;
      // TAIFEX unreachable: fall through to Drive.
    }
  }
  let res = await fetchBytesWithTimeout(
    `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`,
    signal,
  );
  if (res.status === 403) {
    // Some files 403 on the usercontent host (per-file quota / scan
    // interstitial); the classic uc endpoints often still serve them.
    res = await fetchBytesWithTimeout(
      `https://drive.google.com/uc?export=download&id=${fileId}&confirm=t`,
      signal,
    );
    if (res.status === 403) {
      res = await fetchBytesWithTimeout(
        `https://docs.google.com/uc?export=download&id=${fileId}&confirm=t`,
        signal,
      );
    }
  }
  if (!res.ok) throw new Error(`Drive download HTTP ${res.status}`);
  const zip = res.bytes;
  // Non-trading days in recent years are tiny TAIFEX 404 HTML pages saved as
  // .zip; a real tick file is a PK zip well over 1KB.
  if (zip.length < 1024 || zip[0] !== 0x50 || zip[1] !== 0x4b) {
    // An imported trading day can still land here when Drive serves
    // an interstitial/quota HTML page instead of the zip (observed
    // 2026-12-17 for 2026-12-14 and 2026-12-18 for 2015-11-05 after
    // repeated full-history downloads), or when a TAIFEX-imported
    // day's fileId was swapped to a Drive placeholder. TAIFEX was
    // already tried first above for recent dates; one more attempt
    // covers a transient TAIFEX failure on that first try. Older
    // dates have no official copy left (verified 2015-11-05
    // redirects to TAIFEX 404).
    if (taifexMayHaveDay(date)) {
      const taifex = await downloadTaifexDay(date, collectTicks, signal).catch(
        () => null,
      );
      if (taifex) return taifex;
    }
    // A Drive interstitial page (HTTP 200 HTML, e.g. title "Google
    // Drive - Quota exceeded", ~2KB) is a transient download-quota
    // block, NOT a non-trading-day fake file: the day is a real
    // trading day whose ticks exist, and calling it fake wedged the
    // B full-history stream at 2015-11-05 (1,193/3,910) with no
    // retry path. Throw a retryable quota error instead so the
    // stream's backoff retries resume once the quota resets; never
    // skip the day, which would drop a whole day of ticks and make
    // every later B trade inexact. Genuine fake placeholders are
    // TAIFEX 404 HTML and carry no Google Drive title.
    const head = new TextDecoder("iso-8859-1").decode(zip.subarray(0, 4096));
    if (/quota exceeded/i.test(head) || /<title>Google Drive/i.test(head)) {
      throw new Error(
        `Drive 下載配額已達上限（${date} tick 檔暫時抓不到，非假檔案），背景退避重試中`,
      );
    }
    return { kind: "fake" };
  }
  const raw = await unzipFirstEntry(zip);
  const parsed = await parseRpt(date, raw, collectTicks);
  parsed.source = "drive";
  return parsed;
}

async function unzipFirstEntry(zip: Uint8Array): Promise<Uint8Array> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // Locate End Of Central Directory, then the first central directory entry
  // for the compressed size and local header offset.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 66000); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip: end of central directory not found");
  const cdOffset = view.getUint32(eocd + 16, true);
  if (view.getUint32(cdOffset, true) !== 0x02014b50) {
    throw new Error("zip: central directory not found");
  }
  const method = view.getUint16(cdOffset + 10, true);
  const compSize = view.getUint32(cdOffset + 20, true);
  const localOffset = view.getUint32(cdOffset + 42, true);
  if (view.getUint32(localOffset, true) !== 0x04034b50) {
    throw new Error("zip: local header not found");
  }
  const nameLen = view.getUint16(localOffset + 26, true);
  const extraLen = view.getUint16(localOffset + 28, true);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const comp = zip.subarray(dataStart, dataStart + compSize);
  if (method === 0) return comp.slice();
  if (method !== 8) throw new Error(`zip: unsupported method ${method}`);
  return inflateRawTolerant(comp);
}

/**
 * Raw-deflate inflate that rescues CRC-damaged daily files whose
 * compressed stream ends before the central directory's stated size
 * (2016-01-28: the deflate stream is complete and contains every TX
 * row, followed by ~28KB of trailing junk; DecompressionStream
 * rejects the whole entry with "Trailing junk..."). On that specific
 * error, binary-search the exact stream end — a short prefix fails
 * with "unexpected end of file", a long one with trailing junk, the
 * exact prefix inflates cleanly — and return the rescued bytes. Any
 * other error propagates unchanged.
 */
async function inflateRawTolerant(comp: Uint8Array): Promise<Uint8Array> {
  const inflate = async (bytes: Uint8Array): Promise<Uint8Array> => {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    void writer.write(bytes.slice()).catch(() => undefined);
    void writer.close().catch(() => undefined);
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  };
  try {
    return await inflate(comp);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/trailing junk/i.test(message)) throw err;
  }
  let lo = 0; // prefix of length lo is too short (or empty)
  let hi = comp.length; // prefix of length hi has trailing junk
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    try {
      return await inflate(comp.subarray(0, mid));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/trailing junk/i.test(message)) {
        hi = mid;
      } else if (/unexpected end/i.test(message)) {
        lo = mid;
      } else {
        throw err;
      }
    }
  }
  throw new Error("zip: deflate stream end not found (trailing junk rescue failed)");
}

// .rpt layout (ASCII fields; Big5 header line is skipped by the TX check):
//   YYYYMMDD,PRODUCT(padded to 7),EXPIRY(padded to 11),TIME,PRICE,QTY(B+S),...
// TIME is HHMMSScc in early years, HHMMSS later; a 9th column flags the
// opening auction ('*') in later years. Spread rows have EXPIRY like
// 202612/202701 and are excluded; only plain expiries are outright trades.
async function parseRpt(
  date: string,
  raw: Uint8Array,
  collectTicks = false,
): Promise<ParsedDay> {
  const tradingMonth = date.slice(0, 4) + date.slice(5, 7);
  const isTxLine = (start: number, end: number) =>
    end - start > 30 &&
    raw[start + 9] === 0x54 && // T
    raw[start + 10] === 0x58 && // X
    raw[start + 11] === 0x20; // space padding: TX, not TXO/MTX/TMF
  const plainExpiry = (start: number): string | null => {
    for (let i = 17; i < 23; i++) {
      const b = raw[start + i] ?? 0;
      if (b < 0x30 || b > 0x39) return null;
    }
    if (raw[start + 23] !== 0x20) return null; // spread: '/' follows
    let exp = "";
    for (let i = 17; i < 23; i++) exp += String.fromCharCode(raw[start + i] ?? 0);
    return exp;
  };

  // Pass 1: near month = smallest plain expiry >= trading month present.
  let near: string | null = null;
  await forEachLine(raw, (start, end) => {
    if (!isTxLine(start, end)) return;
    const exp = plainExpiry(start);
    if (exp && exp >= tradingMonth && (near === null || exp < near)) near = exp;
  });
  if (near === null) throw new Error(`no TX near-month rows in ${date}`);
  const contract: string = near;

  const epochDay = Math.floor(
    Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) /
      86400000,
  );
  const decoder = new TextDecoder("iso-8859-1");
  const byOffset = new Map<number, BarRow>();
  let ticks = 0;
  let volume = 0;
  const tickTs: number[] = [];
  const tickP: number[] = [];
  const tickQ: number[] = [];

  await forEachLine(raw, (start, end) => {
    if (!isTxLine(start, end)) return;
    if (plainExpiry(start) !== contract) return;
    const parts = decoder.decode(raw.subarray(start, end)).split(",");
    const rowDate = (parts[0] ?? "").trim();
    const time = (parts[3] ?? "").trim();
    const price = Math.round(Number(parts[4]));
    const qty = Math.round(Number(parts[5]) / 2); // 成交數量(B+S) double-counts
    if (!/^\d{8}$/.test(rowDate) || time.length < 6) return;
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) return;
    const hh = Number(time.slice(0, 2));
    const mm = Number(time.slice(2, 4));
    const ss = Number(time.slice(4, 6));
    const mins = hh * 60 + mm;
    let offset: number;
    if (mins >= 900) offset = mins - 900; // night 15:00-23:59
    else if (mins < 300 || (mins === 300 && ss === 0)) offset = 540 + mins; // night 00:00-05:00
    else if (mins >= 525 && mins <= 825) offset = 840 + mins - 525; // day 08:45-13:45
    else return; // outside sessions: abnormal row
    let barMinuteAdjust = 0;
    if (offset === SESSION_MINUTES) {
      offset = SESSION_MINUTES - 1; // 13:45:00 closing tick -> 13:44 bar
      barMinuteAdjust = -60;
    } else if (mins === 300 && ss === 0) {
      offset = 839; // 05:00:00 night close tick -> 04:59 bar
      barMinuteAdjust = -60;
    }
    const ts =
      Date.UTC(
        Number(rowDate.slice(0, 4)),
        Number(rowDate.slice(4, 6)) - 1,
        Number(rowDate.slice(6, 8)),
        hh - 8,
        mm,
      ) +
      barMinuteAdjust * 1000;
    ticks++;
    volume += qty;
    if (collectTicks) {
      // Exact tick time: HHMMSS, plus centiseconds in early years (HHMMSScc).
      // Row order in the file is chronological across midnight (night
      // session rows precede day-session rows for the same trading day).
      const cs = time.length >= 8 ? Number(time.slice(6, 8)) : 0;
      tickTs.push(
        Date.UTC(
          Number(rowDate.slice(0, 4)),
          Number(rowDate.slice(4, 6)) - 1,
          Number(rowDate.slice(6, 8)),
          hh - 8,
          mm,
          ss,
        ) +
          (Number.isFinite(cs) ? cs * 10 : 0),
      );
      tickP.push(price);
      tickQ.push(qty);
    }
    const bar = byOffset.get(offset);
    if (!bar) {
      byOffset.set(offset, {
        s: epochDay * SESSION_MINUTES + offset,
        tradingDay: date,
        ts,
        contract,
        o: price,
        h: price,
        l: price,
        c: price,
        v: qty,
      });
    } else {
      if (price > bar.h) bar.h = price;
      if (price < bar.l) bar.l = price;
      bar.c = price;
      bar.v += qty;
    }
  });

  const bars1m = [...byOffset.values()].sort((a, b) => a.s - b.s);
  if (bars1m.length === 0) throw new Error(`no TX bars aggregated for ${date}`);
  const aggregate = (bucketMinutes: number): BarRow[] => {
    const out: BarRow[] = [];
    let cur: BarRow | null = null;
    let curBucket = -1;
    for (const bar of bars1m) {
      const bucket = Math.floor((bar.s % SESSION_MINUTES) / bucketMinutes);
      if (!cur || bucket !== curBucket) {
        cur = {
          ...bar,
          s: bar.s - (bar.s % bucketMinutes),
          ts: bar.ts - (bar.s % bucketMinutes) * 60000,
        };
        curBucket = bucket;
        out.push(cur);
      } else {
        if (bar.h > cur.h) cur.h = bar.h;
        if (bar.l < cur.l) cur.l = bar.l;
        cur.c = bar.c;
        cur.v += bar.v;
      }
    }
    return out;
  };
  const first = bars1m[0];
  const lastBar = bars1m[bars1m.length - 1];
  if (!first || !lastBar) throw new Error(`no TX bars aggregated for ${date}`);
  const daily: BarRow = {
    s: epochDay * SESSION_MINUTES,
    tradingDay: date,
    ts: first.ts,
    contract,
    o: first.o,
    h: Math.max(...bars1m.map((b) => b.h)),
    l: Math.min(...bars1m.map((b) => b.l)),
    c: lastBar.c,
    v: volume,
  };
  return {
    kind: "ok",
    contract,
    ticks,
    volume,
    bars1m,
    bars5m: aggregate(5),
    bars60m: aggregate(60),
    bars1d: [daily],
    tickTs,
    tickP,
    tickQ,
  };
}

async function forEachLine(
  raw: Uint8Array,
  fn: (start: number, end: number) => void,
): Promise<void> {
  let start = 0;
  let lines = 0;
  while (start < raw.length) {
    let end = raw.indexOf(10, start);
    if (end < 0) end = raw.length;
    fn(start, end);
    start = end + 1;
    // Yield periodically: a full day file is ~1M+ lines and parsing
    // runs in the background (B追算/預算） while the chart is open —
    // light queries must never queue behind a whole synchronous parse
    // and surface as an action timeout （前60K/B載入失敗）.
    if (++lines % 100000 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

async function saveDay(db: Db, date: string, day: ParsedDay): Promise<void> {
  const statements: BatchItem<"sqlite">[] = [
    db.delete(schema.bars1m).where(eq(schema.bars1m.tradingDay, date)),
    db.delete(schema.bars5m).where(eq(schema.bars5m.tradingDay, date)),
    db.delete(schema.bars60m).where(eq(schema.bars60m.tradingDay, date)),
    db.delete(schema.bars1d).where(eq(schema.bars1d.tradingDay, date)),
  ];
  const pushInserts = (table: typeof schema.bars1m, rows: BarRow[]) => {
    for (let i = 0; i < rows.length; i += 400) {
      statements.push(db.insert(table).values(rows.slice(i, i + 400)));
    }
  };
  pushInserts(schema.bars1m, day.bars1m);
  pushInserts(schema.bars5m, day.bars5m);
  pushInserts(schema.bars60m, day.bars60m);
  pushInserts(schema.bars1d, day.bars1d);
  statements.push(
    db
      .update(schema.catalog)
      .set({
        status: "imported",
        contract: day.contract,
        ticks: day.ticks,
        bars1m: day.bars1m.length,
        volume: day.volume,
        error: null,
        updatedAt: Date.now(),
      })
      .where(eq(schema.catalog.date, date)),
  );
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

// ---------------------------------------------------------------------------
// Persistent TX near-month tick cache — the single tick pipeline
// （使用者規定 2026-12-18「不要重新下載，存起來」，只存台指期 TX 近月，
// 不存其他商品/遠月/價差）.
//
// Every tick use goes through loadDayCached: import (new days),
// tick-cache backfill, B追算 stream, strategy precompute, turtle /
// dashed-cross backtests, getDayTicks replay. Cache hit decodes the
// stored day locally (verified against stored tick count / first /
// last / OHLC / volume) and never touches the network. Cache miss
// downloads the raw Daily_YYYY_MM_DD.zip once （期交所優先、沒有才找
// Drive — downloadAndParseDay), extracts TX
// near-month ticks in original file row order (parseRpt), encodes
// them losslessly (tickcache.ts codec 1), verifies the full
// round-trip (count/first/last/OHLC/volume + every tick), stores,
// and that trading day is never downloaded again — rerunning any
// backtest/precompute over cached days performs zero downloads.
// ---------------------------------------------------------------------------

/**
 * Rebuild a ParsedDay (bars + tick columns) from cached TX
 * near-month ticks, replicating parseRpt's aggregation exactly:
 * session minute offsets (closing ticks 05:00:00 / 13:45 fold into
 * the prior minute, bar ts shifted back one minute), 5m/60m buckets
 * session-aligned, daily bar from the 1m bars.
 */
function parsedDayFromTicks(
  date: string,
  contract: string,
  cols: TickColumns,
): ParsedDay {
  const epochDay = epochDayOfDay(date);
  const byOffset = new Map<number, BarRow>();
  let volume = 0;
  for (let i = 0; i < cols.tickTs.length; i++) {
    const ts = cols.tickTs[i] ?? 0;
    const price = cols.tickP[i] ?? 0;
    const qty = cols.tickQ[i] ?? 0;
    const offset = sessionOffsetFromTs(ts);
    if (offset < 0) {
      throw new Error(`tick cache ${date}: tick ${i} outside trading sessions`);
    }
    const taipeiMins = Math.floor((ts + 8 * 3600_000) / 60000) % 1440;
    const secs = Math.floor(ts / 1000) % 60;
    const barTs =
      Math.floor(ts / 60000) * 60000 -
      (taipeiMins === 825 || (taipeiMins === 300 && secs === 0) ? 60000 : 0);
    volume += qty;
    const bar = byOffset.get(offset);
    if (!bar) {
      byOffset.set(offset, {
        s: epochDay * SESSION_MINUTES + offset,
        tradingDay: date,
        ts: barTs,
        contract,
        o: price,
        h: price,
        l: price,
        c: price,
        v: qty,
      });
    } else {
      if (price > bar.h) bar.h = price;
      if (price < bar.l) bar.l = price;
      bar.c = price;
      bar.v += qty;
    }
  }
  const bars1m = [...byOffset.values()].sort((a, b) => a.s - b.s);
  const first = bars1m[0];
  const lastBar = bars1m[bars1m.length - 1];
  if (!first || !lastBar) throw new Error(`tick cache ${date}: no bars rebuilt`);
  const aggregate = (bucketMinutes: number): BarRow[] => {
    const out: BarRow[] = [];
    let cur: BarRow | null = null;
    let curBucket = -1;
    for (const bar of bars1m) {
      const bucket = Math.floor((bar.s % SESSION_MINUTES) / bucketMinutes);
      if (!cur || bucket !== curBucket) {
        cur = {
          ...bar,
          s: bar.s - (bar.s % bucketMinutes),
          ts: bar.ts - (bar.s % bucketMinutes) * 60000,
        };
        curBucket = bucket;
        out.push(cur);
      } else {
        if (bar.h > cur.h) cur.h = bar.h;
        if (bar.l < cur.l) cur.l = bar.l;
        cur.c = bar.c;
        cur.v += bar.v;
      }
    }
    return out;
  };
  return {
    kind: "ok",
    contract,
    ticks: cols.tickTs.length,
    volume,
    bars1m,
    bars5m: aggregate(5),
    bars60m: aggregate(60),
    bars1d: [
      {
        s: epochDay * SESSION_MINUTES,
        tradingDay: date,
        ts: first.ts,
        contract,
        o: first.o,
        h: Math.max(...bars1m.map((b) => b.h)),
        l: Math.min(...bars1m.map((b) => b.l)),
        c: lastBar.c,
        v: volume,
      },
    ],
    tickTs: cols.tickTs,
    tickP: cols.tickP,
    tickQ: cols.tickQ,
    fromTickCache: true,
  };
}

/** Decode + verify one cached day's tick columns; null when not
 * cached. A payload that fails verification throws (never silently
 * re-downloaded: 已下載永不重抓 — a corrupt row must surface, not
 * be papered over). */
async function readTickCacheColumns(
  db: Db,
  date: string,
): Promise<{ contract: string; cols: TickColumns } | null> {
  const [row] = await db
    .select()
    .from(schema.tickCache)
    .where(eq(schema.tickCache.date, date))
    .limit(1);
  if (!row) return null;
  if (row.codec !== TICK_CACHE_CODEC) {
    throw new Error(`tick 快取 ${date} codec ${row.codec} 不支援（目前 ${TICK_CACHE_CODEC}）`);
  }
  const cols = await decodeTickDay(new Uint8Array(row.payload));
  const problems = verifyTickMeta(
    {
      ticks: row.ticks,
      volume: row.volume,
      firstTs: row.firstTs,
      lastTs: row.lastTs,
      firstPrice: row.firstPrice,
      lastPrice: row.lastPrice,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
    },
    cols,
  );
  if (problems.length > 0) {
    throw new Error(`tick 快取 ${date} 驗證失敗：${problems.join("; ")}`);
  }
  return { contract: row.contract, cols };
}

/** Decode + verify one cached day; null when not cached. */
async function readTickCacheDay(db: Db, date: string): Promise<ParsedDay | null> {
  const cached = await readTickCacheColumns(db, date);
  if (!cached) return null;
  return parsedDayFromTicks(date, cached.contract, cached.cols);
}

/**
 * Encode + verify + store one downloaded day's TX near-month ticks.
 * The stored payload is decoded back and compared tick-for-tick
 * (count/first/last/OHLC/volume + full columns) before insert; a
 * mismatch throws and nothing is stored. Existing rows win
 * (onConflictDoNothing): a cached day is never overwritten.
 */
async function storeTickCacheDay(
  db: Db,
  date: string,
  day: ParsedDay,
): Promise<{ bytes: number }> {
  const cols: TickColumns = { tickTs: day.tickTs, tickP: day.tickP, tickQ: day.tickQ };
  if (cols.tickTs.length !== day.ticks || cols.tickTs.length === 0) {
    throw new Error(`tick cache store ${date}: tick columns missing`);
  }
  const payload = await encodeTickDay(cols);
  const roundTrip = await decodeTickDay(payload);
  const problems = verifyTickColumns(cols, roundTrip);
  if (problems.length > 0) {
    throw new Error(`tick cache store ${date} round-trip 驗證失敗：${problems.join("; ")}`);
  }
  const meta = tickDayMeta(cols);
  if (meta.volume !== day.volume) {
    throw new Error(`tick cache store ${date}: volume ${meta.volume} != parsed ${day.volume}`);
  }
  await db
    .insert(schema.tickCache)
    .values({
      date,
      contract: day.contract,
      ticks: meta.ticks,
      volume: meta.volume,
      codec: TICK_CACHE_CODEC,
      payload: Buffer.from(payload),
      bytes: payload.length,
      firstTs: meta.firstTs,
      lastTs: meta.lastTs,
      firstPrice: meta.firstPrice,
      lastPrice: meta.lastPrice,
      open: meta.open,
      high: meta.high,
      low: meta.low,
      close: meta.close,
      source: day.source ?? "drive",
      updatedAt: Date.now(),
    })
    .onConflictDoNothing();
  return { bytes: payload.length };
}

// In-flight single-flight per date: concurrent pipelines (B stream,
// strategy precompute, backfill, replay) asking for the same
// uncached day share one download instead of racing Drive quota.
const tickLoadInflight = new Map<
  string,
  Promise<ParsedDay | { kind: "fake" }>
>();

/**
 * The single tick pipeline. Cache hit: decode locally, zero
 * downloads. Miss: download the raw file once, extract TX near
 * month, verify + store in the tick cache, return. `priority`
 * (getDayTicks replay) preempts background import downloads while
 * the one download runs.
 */
async function loadDayCached(
  db: Db,
  date: string,
  fileId: string,
  opts: { signal?: AbortSignal; priority?: boolean } = {},
): Promise<ParsedDay | { kind: "fake" }> {
  const existing = tickLoadInflight.get(date);
  if (existing) {
    try {
      return await existing;
    } catch (err) {
      // The shared attempt failed (e.g. its caller's abort); fall
      // through and make our own attempt unless we were aborted too.
      if (opts.signal?.aborted) throw err;
    }
  }
  const attempt = (async (): Promise<ParsedDay | { kind: "fake" }> => {
    const cached = await readTickCacheDay(db, date);
    if (cached) {
      tickCacheHitsThisProcess++;
      return cached;
    }
    if (opts.priority) {
      tickFetchesActive++;
      for (const controller of importAbortControllers) controller.abort();
    }
    try {
      tickDownloadsThisProcess++;
      const outcome = await downloadAndParseDay(date, fileId, true, opts.signal);
      if (outcome.kind === "fake") return outcome;
      // Store before returning so any later use — including a
      // rerun seconds later — reads the cache, never the network.
      // A store failure must not lose the downloaded day for this
      // caller, but it is logged loudly: the next use would have
      // to download again.
      await storeTickCacheDay(db, date, outcome).catch((err) => {
        console.error(`tick cache store failed for ${date}:`, err);
      });
      return outcome;
    } finally {
      if (opts.priority) tickFetchesActive--;
    }
  })();
  tickLoadInflight.set(date, attempt);
  try {
    return await attempt;
  } finally {
    if (tickLoadInflight.get(date) === attempt) tickLoadInflight.delete(date);
  }
}

interface TickCacheStatus {
  cacheHitsThisProcess: number;
  downloadsThisProcess: number;
  days: number;
  totalDays: number;
  ticks: number;
  bytes: number;
  avgBytesPerDay: number;
  estimatedFullBytes: number;
  earliestDay: string | null;
  latestDay: string | null;
  backfilling: boolean;
  backfillError: string | null;
  // One independent compressed file/record per trading day, named
  // YYYY-MM-DD.bin; days are never merged into a yearly/full blob.
  fileNamePattern: string;
}

let tickCacheBackfillRunning = false;
let tickCacheBackfillError: string | null = null;
// Process-lifetime observability for 「已下載永不重抓」: every
// loadDayCached either hits the persistent cache or performs the
// one download. Rerunning a backtest/precompute over cached days
// must move only cacheHitsThisProcess.
let tickCacheHitsThisProcess = 0;
let tickDownloadsThisProcess = 0;

async function readTickCacheStatus(db: Db): Promise<TickCacheStatus> {
  const [agg] = await db
    .select({
      days: count(),
      ticks: sql<number>`coalesce(sum(${schema.tickCache.ticks}), 0)`,
      bytes: sql<number>`coalesce(sum(${schema.tickCache.bytes}), 0)`,
      earliestDay: min(schema.tickCache.date),
      latestDay: max(schema.tickCache.date),
    })
    .from(schema.tickCache);
  const [cat] = await db
    .select({
      totalDays: count(),
      totalTicks: sql<number>`coalesce(sum(${schema.catalog.ticks}), 0)`,
    })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"));
  const days = agg?.days ?? 0;
  const ticks = agg?.ticks ?? 0;
  const bytes = agg?.bytes ?? 0;
  const totalTicks = cat?.totalTicks ?? 0;
  return {
    days,
    totalDays: cat?.totalDays ?? 0,
    ticks,
    bytes,
    avgBytesPerDay: days > 0 ? Math.round(bytes / days) : 0,
    // Extrapolate from measured bytes/tick once anything is cached;
    // before that, the measured ~0.9B/tick planning figure.
    estimatedFullBytes: Math.round(
      totalTicks * (ticks > 0 ? bytes / ticks : 0.9),
    ),
    earliestDay: agg?.earliestDay ?? null,
    latestDay: agg?.latestDay ?? null,
    backfilling: tickCacheBackfillRunning,
    backfillError: tickCacheBackfillError,
    cacheHitsThisProcess: tickCacheHitsThisProcess,
    downloadsThisProcess: tickDownloadsThisProcess,
    fileNamePattern: TICK_CACHE_FILE_NAME_PATTERN,
  };
}

/**
 * Backfill candidate order （配額限制下慢慢補）: most recent 60
 * trading days first (the window the chart/B markers use), then
 * from just after the B stream's covered-through day forward (the
 * stuck point, 2015-11-05 onward — caching those unblocks B), then
 * the remaining history oldest-first. Already-cached days are
 * excluded, so progress is exactly the tick_cache contents and any
 * interruption resumes where it stopped.
 */
async function tickCacheBackfillCandidates(
  db: Db,
): Promise<{ date: string; fileId: string }[]> {
  const imported = await db
    .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"))
    .orderBy(asc(schema.catalog.date));
  const cachedRows = await db
    .select({ date: schema.tickCache.date })
    .from(schema.tickCache);
  const cached = new Set(cachedRows.map((r) => r.date));
  const missing = imported.filter((r) => !cached.has(r.date));
  const [bCov] = await db
    .select({ last: max(schema.bTradeCoverage.day) })
    .from(schema.bTradeCoverage);
  const stuckAfter = bCov?.last ?? null;
  const recent = missing.slice(-60).reverse();
  const recentSet = new Set(recent.map((r) => r.date));
  const afterStuck = missing.filter(
    (r) => !recentSet.has(r.date) && (stuckAfter === null || r.date > stuckAfter),
  );
  const rest = missing.filter(
    (r) => !recentSet.has(r.date) && stuckAfter !== null && r.date <= stuckAfter,
  );
  return [...recent, ...afterStuck, ...rest];
}

interface TickCacheBackfillChunk {
  downloadedDays: number;
  /** Source split of this chunk's downloads （期交所優先/Drive備援）. */
  taifexDays: number;
  driveDays: number;
  failedDays: number;
  quotaBlocked: boolean;
  yielded: boolean;
  error: string | null;
  remainingDays: number;
}

/**
 * One bounded backfill chunk: gentle concurrency (3) so Drive quota
 * is not hammered, yields while the B stream / strategy precompute
 * / a priority replay fetch is downloading (those pipelines cache
 * what they download anyway), and stops the chunk after 10
 * consecutive quota-blocked files — the background loop then waits
 * with long escalating backoff instead of burning more quota.
 */
async function runTickCacheBackfillChunk(
  db: Db,
  args: { budgetMs: number; maxDays: number },
): Promise<TickCacheBackfillChunk> {
  const candidates = (await tickCacheBackfillCandidates(db)).slice(0, args.maxDays);
  const deadline = Date.now() + args.budgetMs;
  let downloadedDays = 0;
  let taifexDays = 0;
  let driveDays = 0;
  let failedDays = 0;
  let consecutiveQuota = 0;
  let quotaBlocked = false;
  let yielded = false;
  let error: string | null = null;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      if (quotaBlocked || Date.now() >= deadline) return;
      while (
        (dashedCrossRunning || strategyPrecomputeRunning || tickFetchesActive > 0) &&
        Date.now() < deadline &&
        !quotaBlocked
      ) {
        yielded = true;
        await new Promise((r) => setTimeout(r, 5000));
      }
      if (quotaBlocked || Date.now() >= deadline) return;
      const target = candidates[cursor++];
      if (!target) return;
      try {
        const outcome = await loadDayCached(db, target.date, target.fileId);
        if (outcome.kind === "fake") {
          failedDays++;
          error = `${target.date} tick 檔案異常（非交易日假檔案），跳過此日續補。`;
          continue;
        }
        downloadedDays++;
        if (outcome.source === "taifex") taifexDays++;
        else if (outcome.source === "drive") driveDays++;
        consecutiveQuota = 0;
      } catch (err) {
        failedDays++;
        const message = err instanceof Error ? err.message : String(err);
        error = `${target.date} tick 下載失敗（${message}）`;
        if (/配額|quota/i.test(message)) {
          consecutiveQuota++;
          if (consecutiveQuota >= 10) quotaBlocked = true;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  const status = await readTickCacheStatus(db);
  return {
    downloadedDays,
    taifexDays,
    driveDays,
    failedDays,
    quotaBlocked,
    yielded,
    error,
    remainingDays: Math.max(0, status.totalDays - status.days),
  };
}

/**
 * Background backfill loop: bounded chunks with long quota backoff
 * (1m doubling to a 15m cap, up to ~2 days of waits — same shape as
 * the B catch-up), kicked by the backfill action, manual import and
 * the daily 07:56 import. No periodic schedule （使用者規定）; a
 * server restart is covered by the next kick, and progress is the
 * tick_cache contents themselves.
 */
function kickTickCacheBackfill(db: Db): void {
  if (tickCacheBackfillRunning) return;
  tickCacheBackfillRunning = true;
  void (async () => {
    let quotaWaits = 0;
    let consecutiveErrors = 0;
    try {
      for (let chunk = 0; chunk < 5000; chunk++) {
        const result = await runTickCacheBackfillChunk(db, {
          budgetMs: 120000,
          maxDays: 5000,
        });
        tickCacheBackfillError = result.error;
        if (result.remainingDays === 0) break;
        if (result.downloadedDays > 0) {
          quotaWaits = 0;
          consecutiveErrors = 0;
        }
        if (result.quotaBlocked) {
          quotaWaits++;
          if (quotaWaits > 200) break;
          const waitMs = Math.min(
            15 * 60000,
            60000 * 2 ** Math.min(quotaWaits - 1, 4),
          );
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        if (result.downloadedDays === 0 && result.yielded && !result.error) {
          // B追算/strategy precompute held the download path for the
          // whole chunk (they cache what they download); wait and
          // retry without counting it as an error.
          await new Promise((r) => setTimeout(r, 30000));
          continue;
        }
        if (result.downloadedDays === 0) {
          consecutiveErrors++;
          if (consecutiveErrors > 5) break;
          await new Promise((r) => setTimeout(r, consecutiveErrors * 30000));
          continue;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    } catch (err) {
      tickCacheBackfillError = err instanceof Error ? err.message : String(err);
    } finally {
      tickCacheBackfillRunning = false;
    }
  })();
}
