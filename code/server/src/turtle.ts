// Turtle (Donchian + CCI) two-variant backtest, simulated tick by tick
// in original file row order (near month = smallest expiry, same tick
// pipeline as the strategy precompute / dashed-cross backtest).
// Read-only analysis: nothing here feeds the UI or the default strategy.
//
// Parameters are the standard values supplied by the assistant (the
// source video did not state them): daily bars, Donchian 20 entry /
// 10 exit, CCI14, stop 0.25 x ATR14, no pyramiding, 1 lot, long and
// short, costs 2 pts/side. Daily bars are built from the tick stream
// itself (day high/low = tick extremes, close = last tick of the
// trading day), so every threshold is fixed before the trading day
// starts from completed days only:
//   H20/L20 = highest high / lowest low of the previous 20 trading
//             days; H10/L10 likewise over 10 days; mid = (H20+L20)/2.
//   ATR14   = Wilder ATR14 through the previous trading day (seed =
//             SMA of the first 14 true ranges), fixed all day; the
//             stop distance 0.25*ATR14 is taken on the entry day and
//             the stop price never moves.
// Warm-up: no entries until 20 completed trading days exist.
//
// Variant "original" (breakout trend-following, state-triggered):
//   flat + tick > H20 -> long at that tick; flat + tick < L20 ->
//   short. Long exit: tick < L10 (channel) or tick <= entry -
//   0.25*ATR14 (stop), whichever level is hit first on the way down
//   (if one tick crosses both, the higher level names the exit);
//   short mirrored (tick > H10 or tick >= entry + 0.25*ATR14).
//   One tick never both exits and enters; the next tick may re-enter
//   (including the opposite side if it is already beyond L20/H20).
//
// Variant "improved" (false-breakout reversal): while flat with no
// pending signal, a tick crossing up through H20 (previous tick <=
// H20 < this tick; the previous tick may be the prior day's last
// tick, so an overnight gap over H20 arms) arms an upside signal;
// crossing down through L20 arms the mirror. From the tick after
// arming, CCI14 is evaluated per tick with the current tick as the
// provisional close and the current day's formed high/low, against
// the previous 13 completed days' typical prices (TP=(H+L+C)/3;
// CCI=(TP-SMA14(TP))/(0.015*mean deviation)). The upside signal
// enters short when, in order: (1) CCI has been > +100 and then
// falls back to <= +100, and (2) a tick then crosses down through
// the Donchian mid (previous tick >= mid > this tick; if the CCI
// fade and the mid cross happen on the same tick, CCI is evaluated
// first and the entry fills on that tick). Mirror for downside
// (CCI < -100 then >= -100, tick crosses up through mid -> long).
// Signal invalidation (upside; mirrored for downside):
//   - price pulls back below mid before the CCI fade completes
//     (phase 1 tick < mid): signal cancelled, no entry;
//   - a fresh crossing up through H20 while armed re-arms the
//     signal from scratch (CCI extreme must be seen again);
//   - otherwise the signal persists across days (thresholds/mid
//     update each day from the previous 20 completed days; a mid
//     that jumps above price overnight in phase 1 cancels via the
//     rule above, in phase 2 entry still needs an actual downward
//     crossing of the current mid).
// Exits are identical to the original (10-day channel opposite
// cross + 0.25*ATR14 stop). Signals only arm while flat; after an
// exit a new breakout crossing after the exit tick is required.
//
// Statistics: closed trades only for P&L/win-rate/drawdown (realized,
// by exit); win = gross > 0, net wins (gross > 4) also tracked.
// Year/segment attribution by exit trading day. An open trade at the
// end is reported separately with floating P&L at the last tick.

export interface TurtleTick {
  ts: number;
  /** Trading day this tick belongs to (YYYY-MM-DD). */
  day: string;
  price: number;
}

export type TurtleSide = "long" | "short";
export type TurtleExitReason = "stop" | "channel";

export interface TurtleBucket {
  closed: number;
  winsGross: number;
  grossPnl: number;
  netPnl: number;
}

export interface TurtleReasonBucket extends TurtleBucket {
  winsNet: number;
}

function emptyBucket(): TurtleBucket {
  return { closed: 0, winsGross: 0, grossPnl: 0, netPnl: 0 };
}
function emptyReasonBucket(): TurtleReasonBucket {
  return { closed: 0, winsGross: 0, winsNet: 0, grossPnl: 0, netPnl: 0 };
}

export interface TurtleOpenTrade {
  side: TurtleSide;
  entryTs: number;
  entryDay: string;
  entryPrice: number;
  stopPrice: number;
  atrAtEntry: number;
  /** Serial index of the entry trading day (completed days before it). */
  entryDayIndex: number;
}

export interface TurtleSignal {
  /** Breakout direction that armed the signal; entry is the reverse. */
  dir: "up" | "down";
  /** 1 = waiting CCI extreme then fade; 2 = CCI faded, waiting mid cross. */
  phase: 1 | 2;
  cciExtremeSeen: boolean;
  armedDay: string;
  armedTs: number;
  breakoutLevel: number;
}

export interface TurtleVariantState {
  open: TurtleOpenTrade | null;
  signal: TurtleSignal | null;
  entries: number;
  entriesLong: number;
  entriesShort: number;
  signalsArmed: number;
  signalsRearmed: number;
  signalsCancelled: number;
  closed: number;
  closedLong: number;
  closedShort: number;
  winsGross: number;
  winsNet: number;
  grossPnl: number;
  cumNet: number;
  peakNet: number;
  maxDrawdownNet: number;
  peakGross: number;
  maxDrawdownGross: number;
  bestGross: number | null;
  worstGross: number | null;
  holdMsSum: number;
  holdTradingDaysSum: number;
  byReason: Record<TurtleExitReason, TurtleReasonBucket>;
  bySide: Record<TurtleSide, TurtleBucket>;
  byYear: Record<string, TurtleBucket>;
}

function createVariantState(): TurtleVariantState {
  return {
    open: null,
    signal: null,
    entries: 0,
    entriesLong: 0,
    entriesShort: 0,
    signalsArmed: 0,
    signalsRearmed: 0,
    signalsCancelled: 0,
    closed: 0,
    closedLong: 0,
    closedShort: 0,
    winsGross: 0,
    winsNet: 0,
    grossPnl: 0,
    cumNet: 0,
    peakNet: 0,
    maxDrawdownNet: 0,
    peakGross: 0,
    maxDrawdownGross: 0,
    bestGross: null,
    worstGross: null,
    holdMsSum: 0,
    holdTradingDaysSum: 0,
    byReason: { stop: emptyReasonBucket(), channel: emptyReasonBucket() },
    bySide: { long: emptyBucket(), short: emptyBucket() },
    byYear: {},
  };
}

interface TurtleDayBar {
  day: string;
  h: number;
  l: number;
  c: number;
  tp: number;
}

export interface TurtleThresholds {
  h20: number;
  l20: number;
  h10: number;
  l10: number;
  mid: number;
  atr14: number;
}

/** Fully JSON-serializable simulator + statistics state (checkpoint). */
export interface TurtleState {
  version: 1;
  lastDay: string | null;
  daysProcessed: number;
  ticksProcessed: number;
  /** Last up-to-20 completed daily bars, oldest first. */
  history: TurtleDayBar[];
  atr14: number | null;
  /** True ranges collected while seeding ATR14 (< 14). */
  trSeed: number[];
  prevClose: number | null;
  completedDays: number;
  currentDay: string | null;
  curH: number;
  curL: number;
  curLastPrice: number;
  curLastTs: number;
  thresholds: TurtleThresholds | null;
  /** Previous 13 completed TPs, sorted, with prefix sums (for CCI). */
  cciSortedTp: number[];
  cciPrefixTp: number[];
  cciSumTp: number;
  prevTickPrice: number | null;
  lastTick: { ts: number; day: string; price: number } | null;
  original: TurtleVariantState;
  improved: TurtleVariantState;
}

export function createTurtleState(): TurtleState {
  return {
    version: 1,
    lastDay: null,
    daysProcessed: 0,
    ticksProcessed: 0,
    history: [],
    atr14: null,
    trSeed: [],
    prevClose: null,
    completedDays: 0,
    currentDay: null,
    curH: 0,
    curL: 0,
    curLastPrice: 0,
    curLastTs: 0,
    thresholds: null,
    cciSortedTp: [],
    cciPrefixTp: [],
    cciSumTp: 0,
    prevTickPrice: null,
    lastTick: null,
    original: createVariantState(),
    improved: createVariantState(),
  };
}

function startDay(s: TurtleState, day: string): void {
  if (s.currentDay !== null) {
    // Finalize the previous trading day from its ticks.
    const h = s.curH;
    const l = s.curL;
    const c = s.curLastPrice;
    const tr =
      s.prevClose === null
        ? h - l
        : Math.max(h - l, Math.abs(h - s.prevClose), Math.abs(l - s.prevClose));
    if (s.atr14 === null) {
      s.trSeed.push(tr);
      if (s.trSeed.length >= 14) {
        s.atr14 = s.trSeed.reduce((a, b) => a + b, 0) / 14;
        s.trSeed = [];
      }
    } else {
      s.atr14 = (s.atr14 * 13 + tr) / 14;
    }
    s.prevClose = c;
    s.history.push({ day: s.currentDay, h, l, c, tp: (h + l + c) / 3 });
    if (s.history.length > 20) s.history.shift();
    s.completedDays++;
  }
  s.currentDay = day;
  s.curH = -Infinity;
  s.curL = Infinity;
  if (s.history.length >= 20 && s.atr14 !== null) {
    let h20 = -Infinity;
    let l20 = Infinity;
    let h10 = -Infinity;
    let l10 = Infinity;
    for (let i = 0; i < 20; i++) {
      const bar = s.history[i];
      if (!bar) continue;
      if (bar.h > h20) h20 = bar.h;
      if (bar.l < l20) l20 = bar.l;
      if (i >= 10) {
        if (bar.h > h10) h10 = bar.h;
        if (bar.l < l10) l10 = bar.l;
      }
    }
    s.thresholds = {
      h20,
      l20,
      h10,
      l10,
      mid: (h20 + l20) / 2,
      atr14: s.atr14,
    };
    const tps = s.history.slice(-13).map((b) => b.tp).sort((a, b) => a - b);
    s.cciSortedTp = tps;
    s.cciPrefixTp = [];
    let acc = 0;
    for (const tp of tps) {
      acc += tp;
      s.cciPrefixTp.push(acc);
    }
    s.cciSumTp = acc;
  } else {
    s.thresholds = null;
    s.cciSortedTp = [];
    s.cciPrefixTp = [];
    s.cciSumTp = 0;
  }
}

/** CCI14 with this tick as provisional close, formed day H/L. */
function currentCci(s: TurtleState, price: number): number | null {
  if (s.cciSortedTp.length !== 13) return null;
  const tp = (s.curH + s.curL + price) / 3;
  const mean = (s.cciSumTp + tp) / 14;
  // Sum |fixedTp - mean| via sorted prefix sums.
  let lo = 0;
  let hi = 13;
  while (lo < hi) {
    const midIdx = (lo + hi) >> 1;
    if ((s.cciSortedTp[midIdx] ?? Infinity) <= mean) lo = midIdx + 1;
    else hi = midIdx;
  }
  const leftSum = lo > 0 ? (s.cciPrefixTp[lo - 1] ?? 0) : 0;
  const sumAbsFixed =
    mean * lo - leftSum + (s.cciSumTp - leftSum) - mean * (13 - lo);
  const md = (sumAbsFixed + Math.abs(tp - mean)) / 14;
  if (md === 0) return tp === mean ? 0 : tp > mean ? 1e9 : -1e9;
  return (tp - mean) / (0.015 * md);
}

function enter(
  s: TurtleState,
  v: TurtleVariantState,
  tick: TurtleTick,
  side: TurtleSide,
): void {
  const th = s.thresholds;
  if (!th) return;
  const stopDist = 0.25 * th.atr14;
  v.open = {
    side,
    entryTs: tick.ts,
    entryDay: tick.day,
    entryPrice: tick.price,
    stopPrice: side === "long" ? tick.price - stopDist : tick.price + stopDist,
    atrAtEntry: th.atr14,
    entryDayIndex: s.completedDays,
  };
  v.signal = null;
  v.entries++;
  if (side === "long") v.entriesLong++;
  else v.entriesShort++;
}

function closeTrade(
  s: TurtleState,
  v: TurtleVariantState,
  tick: TurtleTick,
  reason: TurtleExitReason,
): void {
  const open = v.open;
  if (!open) return;
  const gross =
    open.side === "long"
      ? tick.price - open.entryPrice
      : open.entryPrice - tick.price;
  const net = gross - 4; // 2 pts/side
  v.open = null;
  v.closed++;
  if (open.side === "long") v.closedLong++;
  else v.closedShort++;
  if (gross > 0) v.winsGross++;
  if (gross > 4) v.winsNet++;
  v.grossPnl += gross;
  v.cumNet += net;
  if (v.cumNet > v.peakNet) v.peakNet = v.cumNet;
  if (v.peakNet - v.cumNet > v.maxDrawdownNet)
    v.maxDrawdownNet = v.peakNet - v.cumNet;
  if (v.grossPnl > v.peakGross) v.peakGross = v.grossPnl;
  if (v.peakGross - v.grossPnl > v.maxDrawdownGross)
    v.maxDrawdownGross = v.peakGross - v.grossPnl;
  if (v.bestGross === null || gross > v.bestGross) v.bestGross = gross;
  if (v.worstGross === null || gross < v.worstGross) v.worstGross = gross;
  v.holdMsSum += tick.ts - open.entryTs;
  v.holdTradingDaysSum += s.completedDays - open.entryDayIndex;
  const addTo = (b: TurtleBucket) => {
    b.closed++;
    if (gross > 0) b.winsGross++;
    b.grossPnl += gross;
    b.netPnl += net;
  };
  const reasonBucket = v.byReason[reason];
  addTo(reasonBucket);
  if (gross > 4) reasonBucket.winsNet++;
  addTo(v.bySide[open.side]);
  const year = tick.day.slice(0, 4);
  const yearBucket = v.byYear[year] ?? (v.byYear[year] = emptyBucket());
  addTo(yearBucket);
}

/** Shared exit check; returns true if the tick closed the position. */
function checkExit(
  s: TurtleState,
  v: TurtleVariantState,
  tick: TurtleTick,
): boolean {
  const open = v.open;
  const th = s.thresholds;
  if (!open || !th) return false;
  if (open.side === "long") {
    const stopHit = tick.price <= open.stopPrice;
    const channelHit = tick.price < th.l10;
    if (!stopHit && !channelHit) return false;
    const reason: TurtleExitReason =
      stopHit && channelHit
        ? open.stopPrice >= th.l10
          ? "stop"
          : "channel"
        : stopHit
          ? "stop"
          : "channel";
    closeTrade(s, v, tick, reason);
    return true;
  }
  const stopHit = tick.price >= open.stopPrice;
  const channelHit = tick.price > th.h10;
  if (!stopHit && !channelHit) return false;
  const reason: TurtleExitReason =
    stopHit && channelHit
      ? open.stopPrice <= th.h10
        ? "stop"
        : "channel"
      : stopHit
        ? "stop"
        : "channel";
  closeTrade(s, v, tick, reason);
  return true;
}

function applyOriginalTick(s: TurtleState, tick: TurtleTick): void {
  const v = s.original;
  const th = s.thresholds;
  if (!th) return;
  if (v.open) {
    checkExit(s, v, tick);
    return;
  }
  if (tick.price > th.h20) enter(s, v, tick, "long");
  else if (tick.price < th.l20) enter(s, v, tick, "short");
}

function applyImprovedTick(s: TurtleState, tick: TurtleTick): void {
  const v = s.improved;
  const th = s.thresholds;
  if (!th) return;
  if (v.open) {
    checkExit(s, v, tick);
    return;
  }
  const prev = s.prevTickPrice;
  const sig = v.signal;
  if (!sig) {
    if (prev === null) return;
    if (prev <= th.h20 && tick.price > th.h20) {
      v.signal = {
        dir: "up",
        phase: 1,
        cciExtremeSeen: false,
        armedDay: tick.day,
        armedTs: tick.ts,
        breakoutLevel: th.h20,
      };
      v.signalsArmed++;
    } else if (prev >= th.l20 && tick.price < th.l20) {
      v.signal = {
        dir: "down",
        phase: 1,
        cciExtremeSeen: false,
        armedDay: tick.day,
        armedTs: tick.ts,
        breakoutLevel: th.l20,
      };
      v.signalsArmed++;
    }
    return;
  }
  if (sig.dir === "up") {
    // Fresh upward breakout re-arms from scratch; CCI is observed
    // from the next tick on.
    if (prev !== null && prev <= th.h20 && tick.price > th.h20) {
      sig.phase = 1;
      sig.cciExtremeSeen = false;
      sig.armedDay = tick.day;
      sig.armedTs = tick.ts;
      sig.breakoutLevel = th.h20;
      v.signalsRearmed++;
      return;
    }
    const cci = currentCci(s, tick.price);
    if (cci !== null && sig.phase === 1) {
      if (!sig.cciExtremeSeen && cci > 100) sig.cciExtremeSeen = true;
      else if (sig.cciExtremeSeen && cci <= 100) sig.phase = 2;
    }
    if (
      sig.phase === 2 &&
      prev !== null &&
      prev >= th.mid &&
      tick.price < th.mid
    ) {
      enter(s, v, tick, "short");
      return;
    }
    if (sig.phase === 1 && tick.price < th.mid) {
      v.signal = null;
      v.signalsCancelled++;
    }
    return;
  }
  // dir === "down", mirrored.
  if (prev !== null && prev >= th.l20 && tick.price < th.l20) {
    sig.phase = 1;
    sig.cciExtremeSeen = false;
    sig.armedDay = tick.day;
    sig.armedTs = tick.ts;
    sig.breakoutLevel = th.l20;
    v.signalsRearmed++;
    return;
  }
  const cci = currentCci(s, tick.price);
  if (cci !== null && sig.phase === 1) {
    if (!sig.cciExtremeSeen && cci < -100) sig.cciExtremeSeen = true;
    else if (sig.cciExtremeSeen && cci >= -100) sig.phase = 2;
  }
  if (
    sig.phase === 2 &&
    prev !== null &&
    prev <= th.mid &&
    tick.price > th.mid
  ) {
    enter(s, v, tick, "long");
    return;
  }
  if (sig.phase === 1 && tick.price > th.mid) {
    v.signal = null;
    v.signalsCancelled++;
  }
}

export function applyTurtleTick(s: TurtleState, tick: TurtleTick): void {
  if (tick.day !== s.currentDay) startDay(s, tick.day);
  if (tick.price > s.curH) s.curH = tick.price;
  if (tick.price < s.curL) s.curL = tick.price;
  s.curLastPrice = tick.price;
  s.curLastTs = tick.ts;
  applyOriginalTick(s, tick);
  applyImprovedTick(s, tick);
  s.prevTickPrice = tick.price;
  s.lastTick = { ts: tick.ts, day: tick.day, price: tick.price };
  s.ticksProcessed++;
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export interface TurtleSummaryBucket extends TurtleBucket {
  winRateGross: number | null;
  avgGross: number | null;
  avgNet: number | null;
}

function summarizeBucket(b: TurtleBucket): TurtleSummaryBucket {
  return {
    ...b,
    winRateGross: b.closed > 0 ? b.winsGross / b.closed : null,
    avgGross: b.closed > 0 ? b.grossPnl / b.closed : null,
    avgNet: b.closed > 0 ? b.netPnl / b.closed : null,
  };
}

export interface TurtleVariantSummary {
  entries: number;
  entriesLong: number;
  entriesShort: number;
  signalsArmed: number;
  signalsRearmed: number;
  signalsCancelled: number;
  pendingSignal: TurtleSignal | null;
  closed: number;
  closedLong: number;
  closedShort: number;
  winsGross: number;
  winsNet: number;
  winRateGross: number | null;
  winRateNet: number | null;
  grossPnl: number;
  netPnl: number;
  avgGross: number | null;
  avgNet: number | null;
  maxDrawdownNet: number;
  maxDrawdownGross: number;
  bestGross: number | null;
  worstGross: number | null;
  avgHoldCalendarDays: number | null;
  avgHoldTradingDays: number | null;
  byReason: Record<
    TurtleExitReason,
    TurtleSummaryBucket & { winsNet: number; winRateNet: number | null }
  >;
  bySide: Record<TurtleSide, TurtleSummaryBucket>;
  segments: Array<{ label: string } & TurtleSummaryBucket>;
  years: Array<{ year: string } & TurtleSummaryBucket>;
  openTrade:
    | (TurtleOpenTrade & {
        lastPrice: number | null;
        floatingGross: number | null;
      })
    | null;
}

const SEGMENTS: Array<{ label: string; from: number; to: number }> = [
  { label: "2011-2016", from: 2011, to: 2016 },
  { label: "2017-2020", from: 2017, to: 2020 },
  { label: "2021-2023", from: 2021, to: 2023 },
  { label: "2024-2026", from: 2024, to: 2026 },
];

function summarizeVariant(
  s: TurtleState,
  v: TurtleVariantState,
): TurtleVariantSummary {
  const years = Object.keys(v.byYear)
    .sort()
    .map((year) => ({
      year,
      ...summarizeBucket(v.byYear[year] ?? emptyBucket()),
    }));
  const segments = SEGMENTS.map((seg) => {
    const agg = emptyBucket();
    for (const [year, b] of Object.entries(v.byYear)) {
      const y = Number(year);
      if (y >= seg.from && y <= seg.to) {
        agg.closed += b.closed;
        agg.winsGross += b.winsGross;
        agg.grossPnl += b.grossPnl;
        agg.netPnl += b.netPnl;
      }
    }
    return { label: seg.label, ...summarizeBucket(agg) };
  });
  const reason = (r: TurtleReasonBucket) => ({
    ...summarizeBucket(r),
    winsNet: r.winsNet,
    winRateNet: r.closed > 0 ? r.winsNet / r.closed : null,
  });
  const lastPrice = s.lastTick?.price ?? null;
  return {
    entries: v.entries,
    entriesLong: v.entriesLong,
    entriesShort: v.entriesShort,
    signalsArmed: v.signalsArmed,
    signalsRearmed: v.signalsRearmed,
    signalsCancelled: v.signalsCancelled,
    pendingSignal: v.signal,
    closed: v.closed,
    closedLong: v.closedLong,
    closedShort: v.closedShort,
    winsGross: v.winsGross,
    winsNet: v.winsNet,
    winRateGross: v.closed > 0 ? v.winsGross / v.closed : null,
    winRateNet: v.closed > 0 ? v.winsNet / v.closed : null,
    grossPnl: v.grossPnl,
    netPnl: v.cumNet,
    avgGross: v.closed > 0 ? v.grossPnl / v.closed : null,
    avgNet: v.closed > 0 ? v.cumNet / v.closed : null,
    maxDrawdownNet: v.maxDrawdownNet,
    maxDrawdownGross: v.maxDrawdownGross,
    bestGross: v.bestGross,
    worstGross: v.worstGross,
    avgHoldCalendarDays:
      v.closed > 0 ? v.holdMsSum / v.closed / 86400000 : null,
    avgHoldTradingDays:
      v.closed > 0 ? v.holdTradingDaysSum / v.closed : null,
    byReason: {
      stop: reason(v.byReason.stop),
      channel: reason(v.byReason.channel),
    },
    bySide: {
      long: summarizeBucket(v.bySide.long),
      short: summarizeBucket(v.bySide.short),
    },
    segments,
    years,
    openTrade: v.open
      ? {
          ...v.open,
          lastPrice,
          floatingGross:
            lastPrice === null
              ? null
              : v.open.side === "long"
                ? lastPrice - v.open.entryPrice
                : v.open.entryPrice - lastPrice,
        }
      : null,
  };
}

export interface TurtleSummary {
  original: TurtleVariantSummary;
  improved: TurtleVariantSummary;
  ticksProcessed: number;
  completedDays: number;
  lastTick: { ts: number; day: string; price: number } | null;
  thresholds: TurtleThresholds | null;
}

export function summarizeTurtle(s: TurtleState): TurtleSummary {
  return {
    original: summarizeVariant(s, s.original),
    improved: summarizeVariant(s, s.improved),
    ticksProcessed: s.ticksProcessed,
    completedDays: s.completedDays,
    lastTick: s.lastTick,
    thresholds: s.thresholds,
  };
}
