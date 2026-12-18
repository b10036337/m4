// Prev-60m level cross strategies, simulated tick by tick in original
// file row order (near month = smallest expiry, same tick pipeline as
// the strategy precompute). Long only, 1 lot, two variants run side
// by side on the same tick stream:
//
// Variant "prev60Close" (A組, unchanged since 2026-12-16): while
// flat, a tick crosses up through the previous completed 60m bar's
// close (the white dashed step line on the 5m chart) — previous tick
// <= level and this tick > level, both compared against the level in
// effect for the current tick, fixed within the current 60m bucket —
// buys at that tick. Stop = the entry 5m bar's low formed up to and
// including the entry tick; a holding tick <= stop exits. A completed
// 5m bar closing below MIN(MA5,MA10,MA20) (5m closes including that
// bar, one continuous sequence across days/sessions, 20-bar warm-up)
// exits at the next tick (the revealing tick; that exit wins over
// the stop on the same tick).
//
// Variant "prev60WickTop" (B組, entry corrected 2026-12-17,
// key bar additionally requires close > open since 2026-12-17,
// and since 2026-12-18 a key-bar signal is only accepted when
// 前60K收盤價 < 前前60K最低價 and the distance
// （前前60K最低價 − 前60K收盤價） is greater than the previous
// 60m bar's lower-wick length min（前60K開，收）− 前60K低
// (replacing the same-day 前60K收盤價 < 前前60K收盤價 filter;
// both 60m bars are relative to the 60m bucket containing the
// key bar, so they are already fixed before the key bar starts):
// the entry level is the
// previous completed 60m bar's lower-wick top min(open, close) (the
// cyan band's top edge). A 5m bar is a key bar （關鍵K) when a tick
// inside it crosses up through the level (previous tick <= level <
// this tick, level in effect for that tick), the bar closes above
// the level, AND the bar closes above its own open (first tick
// price; close <= open is not a key bar). The signal is only
// accepted when that previous completed 60m bar (the one whose
// wick top is the level) closed below the low of the completed
// 60m bar before it by more than its own lower-wick length:
// prev60Close < prevPrev60Low AND
// (prevPrev60Low - prev60Close) >
// (min(prev60Open, prev60Close) - prev60Low), both strict;
// equality on either side, or no bar before the previous one,
// rejects the signal — the next signal then needs a later key
// bar, exactly as after a cancellation. A key bar confirmed while idle (flat with no pending
// signal) only arms a pending signal — it does not enter. From the
// next 5m bar on (the revealing tick is that bar's first tick, its
// previous tick is the key close itself), a tick crossing up through
// the key bar's close price (previous tick <= key close < this tick)
// buys at that tick; a tick <= the key bar's full low before entry
// cancels the signal. While a signal is pending, new key bars are
// not accepted. Stop (changed 2026-12-18, replacing the low of
// the 5m bar before the entry bar): initially the low price of
// the most recent confirmed bottom fractal （底分型） before the
// entry-trigger tick's 5m bar, judged on the continuous
// non-empty completed 5m bar sequence (empty buckets skipped,
// across days/sessions, no reset) with exactly the chart's
// fractal definition (indicators.ts computeFractals, bottom
// side): a bar with L < previous L and H < previous H forms a
// temporary bottom remembering its L and 前H (the high of the
// bar before it); a later bar's H > 前H before any L < its L
// confirms it (breaking its own H alone does not, a same-bar
// double break replaces instead of confirming), while an L
// break first replaces it with the breaking bar — the new 前H
// is the previous bar's H when the replacement's H <= it, else
// the first H strictly above the replacement's H scanning
// backwards, at most to the previous confirmed bottom's
// confirming bar inclusive (data start if none), and finding
// none abandons the candidate unmarked. Adjacent confirmed
// bottoms whose ranges overlap (the later extreme bar
// immediately follows the earlier confirming bar) merge into
// one fractal retaining the lower low, exactly as drawn; the
// stop is that merged fractal's low as known before the entry
// bar starts (confirming bar strictly before the entry bucket,
// so no look-ahead; a fractal confirming while a signal is
// pending counts, one confirming on/after the entry bar does
// not), unless that fractal low is strictly above the entry
// tick's price — then the initial stop is the key bar's full
// low instead (changed 2026-12-19, counted in
// initialStopKeyLowAboveEntryEntries; a fractal low exactly at
// the entry price is kept as the stop). With no confirmed
// bottom fractal yet, the initial stop also falls back to the
// key bar's full low (counted separately in
// initialStopFallbackEntries). The initial stop therefore never
// sits above the entry price; when it equals it, the first
// holding tick at/below it exits — the entry tick itself never
// exits. Once a holding tick's profit reaches
// +100 (tick price >= entry price + 100, changed 2026-12-18,
// replacing the +300 raise to entry + 100), the stop rises to
// the entry price itself (breakeven) and stays there (only when
// that is higher than the initial stop; an initial stop already
// at the entry price is unchanged). A holding tick
// <= stop exits, so a breakeven exit fills at/below the entry
// price (a gap straight through it can fill below). The
// pre-entry cancellation level stays the key bar's full low. Take-profit (ladder giveback, changed 2026-12-18,
// replacing the single +300 / shrink-to-70% rule): track the
// position's maximum tick profit (highest holding tick - entry
// price). The retained fraction depends on the tier the current
// maximum sits in: maximum >= 600 keeps 90% (giveback 10%),
// >= 400 keeps 70% (giveback 30%), >= 200 keeps 50% (giveback
// 50%); a tick whose profit has shrunk to <= that fraction of
// the maximum exits at that tick. As the maximum grows into a
// higher tier the fraction steps up with it. Before the maximum
// reaches +200 only the stop exits (the initial stop, raised
// to the entry price once profit reaches +100, when that
// raises it at all).
// Stop and take-profit: whichever level is higher is hit first on
// the way down and names the exit (the giveback level entry +
// retained fraction of max profit >= entry + 100 once armed sits
// above the raised breakeven stop at the entry price, so once
// the maximum profit has reached +200 the giveback exits first
// and breakeven stop exits only occur when the maximum profit
// stayed in [+100, +200); the initial stop never sits above
// the entry price, so it cannot sit above the giveback level;
// ties name the stop). After an
// exit or a cancellation, the next signal needs a new key bar whose
// upward cross tick is after that exit/cancellation tick.
//
// Session-end forced close (B組 only, added 2026-12-18): a B
// position still open at the end of a session is force-closed at
// that session's last tick price — night session 05:00 (the last
// night tick, including a 05:00:00 closing tick), day session
// 13:30 (the last tick before 13:30:00; day trading itself runs to
// 13:45). Exit reasons nightSessionEnd / daySessionEnd. The forced
// exit is recognised when the first tick of the next segment
// arrives (or via flushDashedCrossSessionEnd at the end of a
// trading day / of the data) but is stamped on the session's last
// tick itself. After 13:30 the rest of that day session accepts no
// new B entry and arms no new pending signal (whether or not a
// position was actually force-closed at 13:30); signal acceptance
// resumes at the next session （夜盤→日盤、日盤→夜盤）. A pending
// signal armed before the boundary is kept across sessions exactly
// as before (it can still be cancelled by a tick at/below the key
// low, and entry still needs an actual upward cross of the key
// close in a later session). A stop/giveback exit on the session's
// last tick itself keeps its own reason — forced close only
// applies when still holding after that tick.
//
// Both variants: one tick never both enters and exits; crossing
// across a day boundary counts (previous tick is the prior trading
// day's last tick); the first 60m bucket of history has no level, so
// no entry. Statistics: closed trades only for P&L/win-rate/
// drawdown; win = gross > 0 (panel convention), net wins (gross > 4)
// also tracked. Costs 2 pts/side (4 pts round trip). Year/segment
// attribution by exit trading day. An open trade at the end is
// reported separately with its floating P&L at the last tick, never
// counted as closed.

export interface DashedCrossTick {
  ts: number;
  /** Trading day this tick belongs to (YYYY-MM-DD). */
  day: string;
  price: number;
  /** Session-aligned 5m bucket key (s) containing this tick. */
  bucketS5: number;
  /** Session-aligned 60m bucket key (s) containing this tick. */
  bucketS60: number;
  /**
   * Index of this tick within its trading day's tick stream, when the
   * caller counts them (B trade markers). The B entry fill is the
   * tick that crosses up through the key bar's close, so the entry
   * stamp is that tick's own index.
   */
  dayTickIdx?: number | null;
}

export type DashedCrossExitReason =
  | "stop"
  | "closeBelowMin"
  | "takeProfitGiveback"
  | "daySessionEnd"
  | "nightSessionEnd";

/** Which previous-60m level the entry tick must cross up through. */
export type DashedCrossLevelMode = "prev60Close" | "prev60WickTop";

/**
 * B組 initial-stop analysis variants (2026-12-19, test-only — the
 * chart/markers/ledger always run "baseline", the current B
 * definition; every other B rule — entry filter, +100 breakeven
 * raise, ladder giveback, session-end forced close — is unchanged
 * in all variants):
 * - "baseline": initial stop as defined above （底分型低， above
 *   entry -> key bar low), tick <= stop exits.
 * - "floor60" / "floor100": initial stop distance floored at
 *   60 / 100 points: stop = min(baseline stop, entry - 60 / 100).
 * - "buffer30": initial stop = baseline stop - 30 points.
 * - "closeConfirm": same initial stop price, but the stop exits
 *   only when a completed 5m bar closes <= the current stop price
 *   (initial or raised breakeven), filling at the next tick (the
 *   revealing tick); intraday ticks through the stop do not exit.
 *   Giveback and session-end exits stay tick-based and can still
 *   fire first (a session-end flush on the revealing tick closes
 *   as session-end before the close confirmation is judged).
 * - "atrFloor": initial stop distance floored at 0.5 x Wilder
 *   ATR14 of completed non-empty 60m bars as known at the entry
 *   tick (TR = max(H-L, |H-prevC|, |L-prevC|), first bar TR = H-L,
 *   seeded with the mean of the first 14 TRs, then Wilder
 *   smoothing; no floor until 14 bars complete):
 *   stop = min(baseline stop, entry - 0.5 * ATR14).
 */
export type DashedCrossStopVariant =
  | "baseline"
  | "floor60"
  | "floor100"
  | "buffer30"
  | "closeConfirm"
  | "atrFloor";

/**
 * B組 trend-filter analysis variants (2026-12-19, test-only — the
 * chart/markers/ledger always run "none", the current B
 * definition; every other B rule — entry filter, initial stop,
 * +100 breakeven raise, ladder giveback, session-end forced
 * close — is unchanged in all variants). A key-bar signal is
 * accepted (pending armed) only when the trend gate for the key
 * bar's trading day is open; the gate reads only completed daily
 * closes BEFORE that trading day (daily close = that trading
 * day's last near-month tick price, tracked from the tick stream
 * itself), so it is fixed before the day starts and uses no
 * forming-bar / future data. A signal armed while the gate is
 * open stays pending across sessions/days exactly as baseline —
 * the gate judges signal acceptance, not the later entry tick.
 * Warm-up (not enough completed closes) rejects, like a failing
 * value. All comparisons strict; equality rejects.
 * - "none": baseline, no trend gate.
 * - "er20" (T1): previous trading day's daily ER20 > 0.2, offline
 *   definition ER20 = |close[-1] - close[-21]| / sum of the last
 *   20 |close diffs| (close[-1] = previous trading day), the same
 *   caliber as the strategy ER mask (strategy.ts
 *   makePrevDayGateLookup). Needs 21 completed closes.
 * - "closeAboveMa20" (T2): previous trading day's close > MA20
 *   (mean of the last 20 completed closes including it).
 * - "er20AndCloseAboveMa20" (T3): T1 and T2 both hold.
 * - "bullishMaAlignment" (T4): previous close > MA5 > MA10 >
 *   MA20, MAs over the last 5/10/20 completed closes including
 *   the previous close.
 */
export type DashedCrossTrendFilter =
  | "none"
  | "er20"
  | "closeAboveMa20"
  | "er20AndCloseAboveMa20"
  | "bullishMaAlignment";

export interface DashedCrossOpenTrade {
  entryTs: number;
  entryDay: string;
  /**
   * Index of the entry tick within its trading day's tick stream,
   * stamped by the caller after entry (the simulator does not count
   * per-day ticks). Together with entryDay it uniquely identifies a
   * trade — entryTs alone does not, since several trades can enter
   * within the same second. Null when unstamped (backtest runs).
   */
  entryDayTickIdx?: number | null;
  entryPrice: number;
  /**
   * Stop price: A組 the entry 5m bar's low formed up to the entry
   * tick; B組 initially the low of the most recent confirmed
   * bottom fractal before the entry bar when it is at/below the
   * entry price, otherwise the key bar low (also when no bottom
   * fractal has confirmed yet), raised to the entry price
   * (breakeven) once a holding tick's profit reaches +100 (when
   * that is higher).
   */
  stopPrice: number;
  /** Stop price at entry, before any +100 breakeven raise. */
  initialStopPrice: number;
  /** Entry level value crossed at entry (B組： the wick top). */
  levelAtEntry: number;
  /** B組： the key bar's close price the entry tick crossed up through; null for A組. */
  keyClosePrice: number | null;
  /** 5m bucket key (s) of the entry tick's bar. */
  entryBucketS: number;
  /** Completed 5m bars since entry (the entry bar counts when it closes). */
  barsHeld: number;
  /**
   * B組 maximum tick profit since entry (highest holding tick price
   * - entry price, at least 0); the ladder giveback take-profit
   * exits once this reaches +200 and the current tick profit
   * shrinks to <= the retained fraction of it for its tier
   * (>= 600: 90%, >= 400: 70%, >= 200: 50%). Always 0 for A組.
   */
  maxProfit: number;
  /**
   * "closeConfirm" stop variant only: a completed 5m bar has
   * closed <= the current stop price, so the position exits at
   * the next tick (the revealing tick) as a stop exit.
   */
  stopCloseConfirmed?: boolean;
}

/** B組 pending signal armed by a confirmed key bar, awaiting entry. */
export interface DashedCrossPendingSignal {
  /** Key bar close price: entry on a tick crossing up through it. */
  keyClosePrice: number;
  /** Key bar full low: cancel on a tick <= it before entry. */
  stopPrice: number;
  /** Wick-top level the key bar crossed. */
  level: number;
  /** 5m bucket key (s) of the key bar. */
  keyBucketS: number;
  /** ticksProcessed of the revealing tick that armed the signal. */
  armedTickNo: number;
}

/** One closed trade, recorded on the exit tick (for chart markers). */
export interface DashedCrossClosedTrade {
  entryTs: number;
  entryDay: string;
  entryDayTickIdx: number | null;
  entryPrice: number;
  stopPrice: number;
  levelAtEntry: number;
  keyClosePrice: number | null;
  entryBucketS: number;
  exitTs: number;
  exitDay: string;
  /** 5m bucket key (s) of the exit tick's bar. */
  exitBucketS: number;
  exitPrice: number;
  reason: DashedCrossExitReason;
  gross: number;
  /**
   * B組出場前最高獲利（浮盈）: maximum tick profit while holding
   * (highest holding tick price - entry price, entry tick included
   * so at least 0; the exit tick itself counts when it sets the
   * high, a session-end exit's last tick was already counted when
   * it arrived). Same maxProfit the ladder giveback take-profit
   * tracks, so takeProfitGiveback exits always have
   * maxProfit >= 200.
   * A組： always 0.
   */
  maxProfit: number;
}

export interface DashedCrossBucketStats {
  closed: number;
  winsGross: number;
  grossPnl: number;
  netPnl: number;
}

export interface DashedCrossReasonStats extends DashedCrossBucketStats {
  winsNet: number;
}

function emptyBucketStats(): DashedCrossBucketStats {
  return { closed: 0, winsGross: 0, grossPnl: 0, netPnl: 0 };
}

function emptyReasonStats(): DashedCrossReasonStats {
  return { closed: 0, winsGross: 0, winsNet: 0, grossPnl: 0, netPnl: 0 };
}

/** Fully JSON-serializable simulator + statistics state (checkpoint). */
export interface DashedCrossState {
  version: 20;
  levelMode: DashedCrossLevelMode;
  /**
   * B組 initial-stop analysis variant; absent in checkpoints
   * written before 2026-12-19, which means "baseline" (the
   * production definition — analysis variants never write
   * checkpoints or markers).
   */
  stopVariant?: DashedCrossStopVariant;
  /**
   * "atrFloor" variant only: Wilder ATR14 over completed
   * non-empty 60m bars (atr60 null until 14 TRs seed it) and the
   * forming 60m bucket's high (the baseline state tracks only
   * its open/low/last).
   */
  atr60?: number | null;
  atr60TrCount?: number;
  atr60TrSum?: number;
  cur60HighPrice?: number | null;
  /**
   * B組 trend-filter analysis variant; absent in checkpoints
   * written before 2026-12-19, which means "none" (the
   * production definition — analysis variants never write
   * checkpoints or markers). The fields below are only tracked
   * when a filter is active: trendCloses holds the last up-to-21
   * completed daily closes (oldest first, a trading day's close
   * is its last tick price, appended when the next trading day's
   * first tick arrives), trendDay/trendDayLastPrice the forming
   * trading day, cur5TrendGateOpen the gate verdict captured
   * when the forming 5m bar started (judged on completed closes
   * before that bar's trading day), and
   * keyBarsRejectedTrendFilter counts otherwise-acceptable key
   * bars (idle, cross after the last boundary, 前60K filter
   * passed) rejected solely by the trend gate.
   */
  trendFilter?: DashedCrossTrendFilter;
  trendCloses?: number[];
  trendDay?: string | null;
  trendDayLastPrice?: number | null;
  cur5TrendGateOpen?: boolean | null;
  keyBarsRejectedTrendFilter?: number;
  /** Last trading day fully processed; null before the first day. */
  lastDay: string | null;
  daysProcessed: number;
  ticksProcessed: number;
  /** Ticks whose 5m bucket regressed vs the previous tick (file order). */
  outOfOrderTicks: number;
  prevPrice: number | null;
  cur60BucketS: number | null;
  /** First / lowest / last tick price seen in the current 60m bucket. */
  cur60OpenPrice: number | null;
  cur60LowPrice: number | null;
  lastPriceIn60: number | null;
  /** Entry level in effect for the current 60m bucket. */
  entryLevel: number | null;
  /**
   * Open / low / close (first / lowest / last tick price) of the
   * previous completed 60m bar relative to the current bucket
   * （前60K開/低/收盤價） and the low of the completed 60m bar
   * before it （前前60K最低價）; null until that many non-empty
   * 60m buckets have completed. B組 accepts a key-bar signal
   * only when prev60ClosePrice < prevPrev60LowPrice and
   * (prevPrev60LowPrice - prev60ClosePrice) exceeds the previous
   * bar's lower-wick length
   * min(prev60OpenPrice, prev60ClosePrice) - prev60LowPrice.
   */
  prev60OpenPrice: number | null;
  prev60LowPrice: number | null;
  prev60ClosePrice: number | null;
  prevPrev60LowPrice: number | null;
  cur5BucketS: number | null;
  /** Low / high / last price of the forming 5m bar. */
  cur5Low: number | null;
  cur5High: number | null;
  /** Open (first tick price) of the forming 5m bar (B組 key bar: close > open). */
  cur5OpenPrice: number | null;
  cur5LastPrice: number | null;
  /** Last tick of the forming 5m bar. */
  cur5LastTs: number | null;
  cur5LastDay: string | null;
  cur5LastDayTickIdx: number | null;
  /** Entry level in effect during the forming 5m bar. */
  cur5Level: number | null;
  /**
   * 前60K開/低/收 and 前前60K低 relative to the forming 5m bar's
   * own 60m bucket, captured when the bar starts (like cur5Level)
   * so a key bar in the last 5m of a 60m bucket is judged against
   * the bars before ITS bucket, not the revealing tick's.
   */
  cur5Prev60OpenPrice: number | null;
  cur5Prev60LowPrice: number | null;
  cur5Prev60ClosePrice: number | null;
  cur5PrevPrev60LowPrice: number | null;
  /**
   * ticksProcessed of the latest tick inside the forming 5m bar that
   * crossed up through the level (B組 key-bar detection); null when
   * no cross yet in this bar. Tracked regardless of position: entry
   * additionally requires the cross to be after the last exit.
   */
  cur5CrossTickNo: number | null;
  /**
   * Bottom-fractal （底分型） tracking over the continuous
   * non-empty completed 5m bar sequence, exactly the chart's
   * definition (indicators.ts computeFractals, bottom side;
   * B組's initial stop is the most recent confirmed bottom
   * fractal's low before the entry bar). Bar indices are
   * completed-bar ordinals (0-based, empty buckets skipped).
   * bottomCandidate: the temporary bottom — its extreme bar
   * index, its low, and 前H (a later bar's H > 前H before any
   * L < the low confirms it; an L break replaces it, with the
   * scan-back rule for the new 前H, abandoning it when no
   * threshold exists). prevCompleted5High/Low: the last
   * completed bar, for candidate formation (L < prev L and
   * H < prev H) and the replacement threshold. suffixMaxHighs:
   * suffix maxima of completed-bar highs since the last
   * confirmed bottom's confirming bar (index ascending, high
   * strictly descending), so the scan-back "first H strictly
   * above the replacement's H" is the first entry from the end
   * exceeding it; entries before the confirming-bar bound are
   * pruned when a bottom confirms. lastMergedBottom: the most
   * recent confirmed bottom after the adjacent-overlap merge
   * (retained extreme index/price, merged rangeRightIndex =
   * last constituent's confirming bar). bottomFractalStops:
   * the last up-to-32 raw confirmations as {confirming bucket,
   * merged price at that confirmation}, oldest first, so an
   * entry tick (even an out-of-order one a few buckets behind
   * the forming bar) takes the latest confirmation strictly
   * before its own bucket.
   */
  bottomCandidate: {
    index: number;
    low: number;
    confirmThreshold: number;
  } | null;
  prevCompleted5High: number | null;
  prevCompleted5Low: number | null;
  suffixMaxHighs: Array<{ index: number; high: number }>;
  lastMergedBottom: {
    index: number;
    price: number;
    rangeRightIndex: number;
  } | null;
  bottomFractalStops: Array<{ confirmBucketS: number; price: number }>;
  /**
   * ticksProcessed of the most recent exit tick (B組 also signal
   * cancellation ticks); a key bar's cross must be after it to arm
   * the next signal. Null before any.
   */
  lastBoundaryTickNo: number | null;
  /** B組 pending signal awaiting the key-close cross; null otherwise. */
  pending: DashedCrossPendingSignal | null;
  /** B組 key-bar signals armed / cancelled before entry. */
  signalsArmed: number;
  signalsCancelled: number;
  /**
   * B組 otherwise-acceptable key bars (idle, cross after the last
   * boundary) rejected solely by the 前60K收盤 < 前前60K最低且
   * 距離 > 前60K下影線 filter (or no 前前60K yet).
   */
  keyBarsRejectedPrev60Filter: number;
  /** Last up-to-20 completed 5m closes, oldest first. */
  closes5: number[];
  bars5Completed: number;
  /** B組 times profit reaching +100 raised the stop to the entry price (breakeven). */
  stopRaises: number;
  /** B組 breakeven stop exits: stop had been raised (to entry) above its initial stop. */
  raisedStopExits: number;
  raisedStopGross: number;
  /**
   * B組 initial-stop distance (entry price - actual initial
   * stop) over all entries: sum / min / max, plus how many
   * entries had the initial stop at or above the entry price
   * (distance <= 0; only equality is possible now), how many
   * fell back to the key bar low because no bottom fractal had
   * confirmed before the entry bar yet, and how many used the
   * key bar low because the most recent bottom fractal low was
   * strictly above the entry price.
   */
  initialStopDistanceSum: number;
  initialStopDistanceMin: number | null;
  initialStopDistanceMax: number | null;
  initialStopAtOrAboveEntry: number;
  initialStopFallbackEntries: number;
  initialStopKeyLowAboveEntryEntries: number;
  open: DashedCrossOpenTrade | null;
  entries: number;
  entriesBeforeWarmup: number;
  closed: number;
  winsGross: number;
  winsNet: number;
  grossPnl: number;
  cumNet: number;
  peakNet: number;
  maxDrawdownNet: number;
  cumGross: number;
  peakGross: number;
  maxDrawdownGross: number;
  bestGross: number | null;
  worstGross: number | null;
  holdMsSum: number;
  holdBarsSum: number;
  byReason: Record<DashedCrossExitReason, DashedCrossReasonStats>;
  /** Keyed by exit year ("2011".."2026"). */
  byYear: Record<string, DashedCrossBucketStats>;
  lastTickTs: number | null;
  lastTickDay: string | null;
  lastTickPrice: number | null;
  /** Most recent closed trade (set on the exit tick); null before any. */
  lastExit: DashedCrossClosedTrade | null;
  /**
   * A組 only: ticksProcessed of the most recent tick revealing a 5m
   * close below MIN(MA5,MA10,MA20). B組 no longer certifies idle
   * mid-history (the giveback take-profit can keep an unknown
   * pre-segment position open through any bounded warm-up), so B
   * trade markers are computed from the first trading day forward
   * with per-day checkpoints instead of a warm-up reset.
   */
  lastCertifiedFlatTickNo: number | null;
  /**
   * B組 session-segment tracking for the session-end forced close:
   * ordinal of the latest segment seen (epochDay*3 + 0 night /
   * 1 day-before-13:30 / 2 day-13:30-tail) and that segment's last
   * tick in file row order. A tick from a later segment proves the
   * previous segment ended; out-of-order ticks from an earlier
   * segment never move this backwards.
   */
  lastSegmentOrdinal: number | null;
  lastSegmentTick: {
    ts: number;
    day: string;
    price: number;
    bucketS5: number;
    bucketS60: number;
    dayTickIdx: number | null;
    tickNo: number;
    /** 0 = night, 1 = day before 13:30, 2 = day 13:30-13:45 tail. */
    segment: number;
  } | null;
}

export function createDashedCrossState(
  levelMode: DashedCrossLevelMode = "prev60Close",
  stopVariant: DashedCrossStopVariant = "baseline",
  trendFilter: DashedCrossTrendFilter = "none",
): DashedCrossState {
  return {
    version: 20,
    levelMode,
    stopVariant,
    atr60: null,
    atr60TrCount: 0,
    atr60TrSum: 0,
    cur60HighPrice: null,
    trendFilter,
    trendCloses: [],
    trendDay: null,
    trendDayLastPrice: null,
    cur5TrendGateOpen: null,
    keyBarsRejectedTrendFilter: 0,
    lastDay: null,
    daysProcessed: 0,
    ticksProcessed: 0,
    outOfOrderTicks: 0,
    prevPrice: null,
    cur60BucketS: null,
    cur60OpenPrice: null,
    cur60LowPrice: null,
    lastPriceIn60: null,
    entryLevel: null,
    prev60OpenPrice: null,
    prev60LowPrice: null,
    prev60ClosePrice: null,
    prevPrev60LowPrice: null,
    cur5BucketS: null,
    cur5Low: null,
    cur5High: null,
    cur5OpenPrice: null,
    cur5LastPrice: null,
    cur5LastTs: null,
    cur5LastDay: null,
    cur5LastDayTickIdx: null,
    cur5Level: null,
    cur5Prev60OpenPrice: null,
    cur5Prev60LowPrice: null,
    cur5Prev60ClosePrice: null,
    cur5PrevPrev60LowPrice: null,
    cur5CrossTickNo: null,
    bottomCandidate: null,
    prevCompleted5High: null,
    prevCompleted5Low: null,
    suffixMaxHighs: [],
    lastMergedBottom: null,
    bottomFractalStops: [],
    lastBoundaryTickNo: null,
    pending: null,
    signalsArmed: 0,
    signalsCancelled: 0,
    keyBarsRejectedPrev60Filter: 0,
    closes5: [],
    bars5Completed: 0,
    stopRaises: 0,
    raisedStopExits: 0,
    raisedStopGross: 0,
    initialStopDistanceSum: 0,
    initialStopDistanceMin: null,
    initialStopDistanceMax: null,
    initialStopAtOrAboveEntry: 0,
    initialStopFallbackEntries: 0,
    initialStopKeyLowAboveEntryEntries: 0,
    open: null,
    entries: 0,
    entriesBeforeWarmup: 0,
    closed: 0,
    winsGross: 0,
    winsNet: 0,
    grossPnl: 0,
    cumNet: 0,
    peakNet: 0,
    maxDrawdownNet: 0,
    cumGross: 0,
    peakGross: 0,
    maxDrawdownGross: 0,
    bestGross: null,
    worstGross: null,
    holdMsSum: 0,
    holdBarsSum: 0,
    byReason: {
      stop: emptyReasonStats(),
      closeBelowMin: emptyReasonStats(),
      takeProfitGiveback: emptyReasonStats(),
      daySessionEnd: emptyReasonStats(),
      nightSessionEnd: emptyReasonStats(),
    },
    byYear: {},
    lastTickTs: null,
    lastTickDay: null,
    lastTickPrice: null,
    lastExit: null,
    lastCertifiedFlatTickNo: null,
    lastSegmentOrdinal: null,
    lastSegmentTick: null,
  };
}

const ROUND_TRIP_COST = 4; // 2 pts/side

function recordExit(
  s: DashedCrossState,
  tick: DashedCrossTick,
  reason: DashedCrossExitReason,
  boundaryTickNo: number = s.ticksProcessed,
): void {
  const open = s.open;
  if (!open) return;
  const gross = tick.price - open.entryPrice;
  s.lastExit = {
    entryTs: open.entryTs,
    entryDay: open.entryDay,
    entryDayTickIdx: open.entryDayTickIdx ?? null,
    entryPrice: open.entryPrice,
    stopPrice: open.stopPrice,
    levelAtEntry: open.levelAtEntry,
    keyClosePrice: open.keyClosePrice,
    entryBucketS: open.entryBucketS,
    exitTs: tick.ts,
    exitDay: tick.day,
    exitBucketS: tick.bucketS5,
    exitPrice: tick.price,
    reason,
    gross,
    maxProfit: open.maxProfit,
  };
  const net = gross - ROUND_TRIP_COST;
  if (
    s.levelMode === "prev60WickTop" &&
    reason === "stop" &&
    open.stopPrice > open.initialStopPrice
  ) {
    s.raisedStopExits++;
    s.raisedStopGross += gross;
  }
  s.closed++;
  if (gross > 0) s.winsGross++;
  if (net > 0) s.winsNet++;
  s.grossPnl += gross;
  s.cumNet += net;
  if (s.cumNet > s.peakNet) s.peakNet = s.cumNet;
  if (s.peakNet - s.cumNet > s.maxDrawdownNet) {
    s.maxDrawdownNet = s.peakNet - s.cumNet;
  }
  s.cumGross += gross;
  if (s.cumGross > s.peakGross) s.peakGross = s.cumGross;
  if (s.peakGross - s.cumGross > s.maxDrawdownGross) {
    s.maxDrawdownGross = s.peakGross - s.cumGross;
  }
  if (s.bestGross === null || gross > s.bestGross) s.bestGross = gross;
  if (s.worstGross === null || gross < s.worstGross) s.worstGross = gross;
  s.holdMsSum += tick.ts - open.entryTs;
  s.holdBarsSum += open.barsHeld;
  const rs = s.byReason[reason];
  rs.closed++;
  if (gross > 0) rs.winsGross++;
  if (net > 0) rs.winsNet++;
  rs.grossPnl += gross;
  rs.netPnl += net;
  const year = tick.day.slice(0, 4);
  const ys = (s.byYear[year] ??= emptyBucketStats());
  ys.closed++;
  if (gross > 0) ys.winsGross++;
  ys.grossPnl += gross;
  ys.netPnl += net;
  s.open = null;
  s.lastBoundaryTickNo = boundaryTickNo;
}

/** MIN(MA5, MA10, MA20) over the last 20 completed closes, or null. */
function minMa(closes: number[]): number | null {
  if (closes.length < 20) return null;
  let sum5 = 0;
  let sum10 = 0;
  let sum20 = 0;
  for (let i = 0; i < 20; i++) {
    const c = closes[closes.length - 1 - i] ?? 0;
    sum20 += c;
    if (i < 10) sum10 += c;
    if (i < 5) sum5 += c;
  }
  return Math.min(sum5 / 5, sum10 / 10, sum20 / 20);
}

const SESSION_MINUTES_PER_DAY = 1140;
const NIGHT_MINUTES = 840; // night 15:00-05:00 offsets 0..839
const DAY_FORCE_CLOSE_OFFSET = 1125; // 13:30 (day offsets 840..1139)

/**
 * Session segment of a tick from its bucket key: 0 = night session
 * (15:00-05:00), 1 = day session before 13:30, 2 = day-session
 * tail 13:30-13:45 (B組 forced close at 13:30, no new B signals
 * or entries in the tail). 13:30 is a 5m bucket boundary, so the
 * bucket alone decides before/after 13:30 exactly.
 */
function segmentOfTick(tick: DashedCrossTick): { ordinal: number; segment: number } {
  const epochDay = Math.floor(tick.bucketS5 / SESSION_MINUTES_PER_DAY);
  const offset = tick.bucketS5 - epochDay * SESSION_MINUTES_PER_DAY;
  const segment = offset < NIGHT_MINUTES ? 0 : offset < DAY_FORCE_CLOSE_OFFSET ? 1 : 2;
  return { ordinal: epochDay * 3 + segment, segment };
}

/**
 * Force-close a B組 position still open at the end of the latest
 * segment seen, stamped on that segment's last tick (night 05:00 /
 * day 13:30-before-last-tick; a position somehow open in the
 * 13:30 tail closes at the tail's last tick as daySessionEnd).
 * Called by applyDashedCrossTick when a later segment's first tick
 * arrives, and directly by the caller at the end of a trading day
 * so the final day's position does not stay open in the summary.
 * Returns "exit" when a trade closed, else null. A組 never
 * force-closes.
 */
export function flushDashedCrossSessionEnd(
  s: DashedCrossState,
): "exit" | null {
  if (s.levelMode !== "prev60WickTop" || !s.open || !s.lastSegmentTick) {
    return null;
  }
  const last = s.lastSegmentTick;
  recordExit(
    s,
    {
      ts: last.ts,
      day: last.day,
      price: last.price,
      bucketS5: last.bucketS5,
      bucketS60: last.bucketS60,
      dayTickIdx: last.dayTickIdx,
    },
    last.segment === 0 ? "nightSessionEnd" : "daySessionEnd",
    last.tickNo,
  );
  return "exit";
}

/**
 * Feed one completed non-empty 5m bar into the bottom-fractal
 * （底分型） state machine — the bottom side of the chart's
 * fractal definition (indicators.ts computeFractals) over the
 * continuous completed-bar sequence, so the confirmed/merged
 * bottoms here are exactly the 「底」 markers the chart draws
 * from the same bars, as known at each bar's close (prefix
 * property: later bars never rewrite an earlier confirmation,
 * they can only merge a newer adjacent bottom into it). The
 * L break is checked first, so a same-bar double break
 * replaces the candidate instead of confirming it. On a
 * replacement whose H exceeds the previous bar's H, the new
 * 前H is the first H strictly above it scanning backwards, at
 * most to the previous confirmed bottom's confirming bar
 * inclusive (data start if none) — answered from
 * suffixMaxHighs, which holds exactly the suffix maxima of
 * the bars in that scan range before this bar; finding none
 * abandons the candidate (this bar does not re-form one).
 * A confirmation merges into the previous merged bottom when
 * their ranges overlap (previous rangeRightIndex >= this
 * extreme index - 1), retaining the lower low; either way the
 * merged price at this confirmation is recorded for B組's
 * initial stop.
 */
function applyCompletedBarBottomFractal(
  s: DashedCrossState,
  bucketS: number,
  high: number,
  low: number,
): void {
  const index = s.bars5Completed; // ordinal of the completing bar
  const prevHigh = s.prevCompleted5High;
  const prevLow = s.prevCompleted5Low;
  let confirmed = false;
  if (s.bottomCandidate) {
    if (low < s.bottomCandidate.low) {
      let threshold: number | null;
      if (prevHigh === null) {
        threshold = null;
      } else if (high <= prevHigh) {
        threshold = prevHigh;
      } else {
        threshold = null;
        for (let i = s.suffixMaxHighs.length - 1; i >= 0; i--) {
          const scanned = s.suffixMaxHighs[i];
          if (scanned && scanned.high > high) {
            threshold = scanned.high;
            break;
          }
        }
      }
      s.bottomCandidate =
        threshold === null
          ? null
          : { index, low, confirmThreshold: threshold };
    } else if (high > s.bottomCandidate.confirmThreshold) {
      const cand = s.bottomCandidate;
      s.bottomCandidate = null;
      confirmed = true;
      const prev = s.lastMergedBottom;
      let mergedPrice: number;
      if (prev && prev.rangeRightIndex >= cand.index - 1) {
        // Overlap merge: retain the lower low (equal lows keep
        // the earlier constituent), confirm at this bar.
        if (cand.low < prev.price) {
          prev.index = cand.index;
          prev.price = cand.low;
        }
        prev.rangeRightIndex = index;
        mergedPrice = prev.price;
      } else {
        s.lastMergedBottom = {
          index: cand.index,
          price: cand.low,
          rangeRightIndex: index,
        };
        mergedPrice = cand.low;
      }
      s.bottomFractalStops.push({
        confirmBucketS: bucketS,
        price: mergedPrice,
      });
      if (s.bottomFractalStops.length > 32) {
        s.bottomFractalStops.splice(0, s.bottomFractalStops.length - 32);
      }
    }
  } else if (
    prevHigh !== null &&
    prevLow !== null &&
    low < prevLow &&
    high < prevHigh
  ) {
    s.bottomCandidate = { index, low, confirmThreshold: prevHigh };
  }
  // Maintain the scan-back suffix maxima including this bar.
  // A confirmation at this bar moves the scan bound to it, so
  // earlier entries can never be scanned again.
  if (confirmed) {
    s.suffixMaxHighs = s.suffixMaxHighs.filter((e) => e.index >= index);
  }
  while (
    s.suffixMaxHighs.length > 0 &&
    (s.suffixMaxHighs[s.suffixMaxHighs.length - 1]?.high ?? Infinity) <= high
  ) {
    s.suffixMaxHighs.pop();
  }
  s.suffixMaxHighs.push({ index, high });
  s.prevCompleted5High = high;
  s.prevCompleted5Low = low;
}

/**
 * Trend gate verdict from completed daily closes (oldest first,
 * last = previous trading day's close). Integer arithmetic
 * throughout (closes are integer points), so equality rejects
 * exactly: ER20 > 0.2 is net * 5 > path, close > MA20 is
 * close * 20 > sum20, MA5 > MA10 is 2 * sum5 > sum10, and so on.
 * Not enough closes (warm-up) rejects.
 */
function trendGateOpen(
  closes: number[],
  filter: DashedCrossTrendFilter,
): boolean {
  const n = closes.length;
  const last = closes[n - 1];
  if (last === undefined) return false;
  const sumLast = (k: number): number => {
    let sum = 0;
    for (let i = n - k; i < n; i++) sum += closes[i] ?? 0;
    return sum;
  };
  const erOpen = (): boolean => {
    if (n < 21) return false;
    let path = 0;
    for (let i = n - 20; i < n; i++) {
      path += Math.abs((closes[i] ?? 0) - (closes[i - 1] ?? 0));
    }
    const net = Math.abs(last - (closes[n - 21] ?? 0));
    return path > 0 && net * 5 > path;
  };
  const aboveMa20 = (): boolean => n >= 20 && last * 20 > sumLast(20);
  switch (filter) {
    case "er20":
      return erOpen();
    case "closeAboveMa20":
      return aboveMa20();
    case "er20AndCloseAboveMa20":
      return erOpen() && aboveMa20();
    case "bullishMaAlignment":
      return (
        n >= 20 &&
        last * 5 > sumLast(5) &&
        2 * sumLast(5) > sumLast(10) &&
        2 * sumLast(10) > sumLast(20)
      );
    default:
      return true;
  }
}

/**
 * Feed one tick. Returns "entry" / "exit" when a trade opened or
 * closed on this tick, else null. Mutates the state in place.
 */
export function applyDashedCrossTick(
  s: DashedCrossState,
  tick: DashedCrossTick,
): "entry" | "exit" | null {
  s.ticksProcessed++;
  const isB = s.levelMode === "prev60WickTop";
  let exited = false;

  // Trend-filter variants only: track completed daily closes from
  // the tick stream (a trading day's close is its last tick
  // price, appended when the next trading day's first tick
  // arrives), so the gate for a key bar reads only closes before
  // the key bar's trading day. Baseline ("none" / absent in old
  // checkpoints) tracks nothing and never gates.
  const trendFilter = s.trendFilter ?? "none";
  const trendActive = isB && trendFilter !== "none";
  if (trendActive) {
    s.trendCloses ??= [];
    if (s.trendDay == null) {
      s.trendDay = tick.day;
    } else if (tick.day > s.trendDay) {
      if (s.trendDayLastPrice != null) {
        s.trendCloses.push(s.trendDayLastPrice);
        if (s.trendCloses.length > 21) {
          s.trendCloses.splice(0, s.trendCloses.length - 21);
        }
      }
      s.trendDay = tick.day;
    }
    if (tick.day === s.trendDay) {
      s.trendDayLastPrice = tick.price;
    }
  }

  // B組 session-end forced close: a tick from a later segment
  // proves the previous segment ended (night 05:00 / day 13:30).
  // Close any open position at the previous segment's last tick
  // before this tick is judged for anything else, so a key bar
  // finalised by this tick whose cross was inside the old segment
  // (cross tick <= exit boundary) cannot arm a signal, and this
  // tick itself can never both exit and enter.
  const seg = segmentOfTick(tick);
  if (
    isB &&
    s.lastSegmentOrdinal !== null &&
    seg.ordinal > s.lastSegmentOrdinal &&
    flushDashedCrossSessionEnd(s) === "exit"
  ) {
    exited = true;
  }

  // 5m bucket rollover finalizes the previous bar's close (its last
  // tick price) before this tick is judged.
  let newBar5 = false;
  if (s.cur5BucketS === null) {
    s.cur5BucketS = tick.bucketS5;
    s.cur5Low = tick.price;
    s.cur5High = tick.price;
    s.cur5OpenPrice = tick.price;
    newBar5 = true;
  } else if (tick.bucketS5 > s.cur5BucketS) {
    newBar5 = true;
    const close = s.cur5LastPrice ?? tick.price;
    const prevBucketS = s.cur5BucketS;
    const prevLow = s.cur5Low ?? close;
    const prevHigh = s.cur5High ?? close;
    const prevOpen = s.cur5OpenPrice;
    const prevLevel = s.cur5Level;
    const keyPrev60OpenPrice = s.cur5Prev60OpenPrice;
    const keyPrev60LowPrice = s.cur5Prev60LowPrice;
    const keyPrev60ClosePrice = s.cur5Prev60ClosePrice;
    const keyPrevPrev60LowPrice = s.cur5PrevPrev60LowPrice;
    const prevCrossTickNo = s.cur5CrossTickNo;
    s.closes5.push(close);
    if (s.closes5.length > 20) s.closes5.splice(0, s.closes5.length - 20);
    // Bottom fractal （底分型） on the completed bar, before this
    // revealing tick is judged: a bottom confirming on the bar
    // just closed is already known for an entry in the new bar
    // (its confirming bucket is strictly before the entry
    // bucket). Uses the bar ordinal before the increment below.
    applyCompletedBarBottomFractal(s, prevBucketS, prevHigh, prevLow);
    s.bars5Completed++;
    if (isB) {
      // "closeConfirm" stop variant: the bar just completed
      // closing <= the current stop price confirms the stop exit,
      // which fills at this revealing tick in the open-position
      // handling below (a session-end flush above has already
      // closed the position as session-end when this tick starts
      // a later segment).
      if (
        s.stopVariant === "closeConfirm" &&
        s.open &&
        close <= s.open.stopPrice
      ) {
        s.open.stopCloseConfirmed = true;
      }
      // Key bar （關鍵K): crossed up through the wick top inside the
      // bar, closed above it, and closed above its own open.
      // Confirmation only arms a pending signal (below, this
      // revealing tick is the next bar's first tick and is already
      // judged for entry/cancellation); entry waits for a tick
      // crossing up through the key close. Since 2026-12-18 the
      // signal is additionally accepted only when 前60K收盤價 <
      // 前前60K最低價 and the distance （前前60K最低價 −
      // 前60K收盤價） exceeds the 前60K lower-wick length
      // min（前60K開，收）− 前60K低 (both 60m bars relative to
      // the key bar's own bucket, captured when the bar started).
      if (
        prevLevel !== null &&
        prevCrossTickNo !== null &&
        close > prevLevel &&
        prevOpen !== null &&
        close > prevOpen
      ) {
        if (
          !s.open &&
          !s.pending &&
          seg.segment !== 2 &&
          // A key bar inside the 13:30 tail never arms, even when
          // its revealing tick is already the next night session.
          ((prevBucketS % SESSION_MINUTES_PER_DAY) + SESSION_MINUTES_PER_DAY) %
            SESSION_MINUTES_PER_DAY <
            DAY_FORCE_CLOSE_OFFSET &&
          (s.lastBoundaryTickNo === null ||
            prevCrossTickNo > s.lastBoundaryTickNo)
        ) {
          if (
            keyPrev60OpenPrice !== null &&
            keyPrev60LowPrice !== null &&
            keyPrev60ClosePrice !== null &&
            keyPrevPrev60LowPrice !== null &&
            keyPrev60ClosePrice < keyPrevPrev60LowPrice &&
            keyPrevPrev60LowPrice - keyPrev60ClosePrice >
              Math.min(keyPrev60OpenPrice, keyPrev60ClosePrice) -
                keyPrev60LowPrice
          ) {
            // Trend-filter variants: the signal is accepted only
            // when the gate captured at the key bar's start (from
            // completed daily closes before the key bar's trading
            // day) is open. A rejected key bar arms nothing; the
            // next signal needs a later key bar, exactly as after
            // a 前60K-filter rejection.
            if (trendActive && s.cur5TrendGateOpen !== true) {
              s.keyBarsRejectedTrendFilter =
                (s.keyBarsRejectedTrendFilter ?? 0) + 1;
            } else {
              s.pending = {
                keyClosePrice: close,
                stopPrice: prevLow,
                level: prevLevel,
                keyBucketS: prevBucketS,
                armedTickNo: s.ticksProcessed,
              };
              s.signalsArmed++;
            }
          } else {
            s.keyBarsRejectedPrev60Filter++;
          }
        }
      }
    } else {
      // A組： a close below MIN exits at this tick — the next tick
      // after the bar end. The close event precedes the revealing
      // tick, so on that tick the close-exit wins over the stop.
      const min = minMa(s.closes5);
      if (min !== null && close < min) {
        s.lastCertifiedFlatTickNo = s.ticksProcessed;
        if (s.open) {
          recordExit(s, tick, "closeBelowMin");
          exited = true;
        }
      }
    }
    if (s.open) s.open.barsHeld++;
    s.cur5BucketS = tick.bucketS5;
    s.cur5Low = tick.price;
    s.cur5High = tick.price;
    s.cur5OpenPrice = tick.price;
    s.cur5CrossTickNo = null;
    s.cur5Level = null;
    s.cur5Prev60OpenPrice = null;
    s.cur5Prev60LowPrice = null;
    s.cur5Prev60ClosePrice = null;
    s.cur5PrevPrev60LowPrice = null;
    s.cur5TrendGateOpen = null;
  } else if (tick.bucketS5 < s.cur5BucketS) {
    // Out-of-order row (earlier bucket after a later one): the price
    // still counts for stop/cross checks below, but it must not
    // rewrite the forming bar or finalize anything.
    s.outOfOrderTicks++;
  } else {
    if (s.cur5Low === null || tick.price < s.cur5Low) {
      s.cur5Low = tick.price;
    }
    if (s.cur5High === null || tick.price > s.cur5High) {
      s.cur5High = tick.price;
    }
  }
  if (tick.bucketS5 >= (s.cur5BucketS ?? tick.bucketS5)) {
    s.cur5LastPrice = tick.price;
    s.cur5LastTs = tick.ts;
    s.cur5LastDay = tick.day;
    s.cur5LastDayTickIdx = tick.dayTickIdx ?? null;
  }

  // 60m bucket rollover: the entry level for the new bucket comes
  // from the previous completed 60m bar — its close (last tick
  // price), or its lower-wick top min(open, close) in B組 mode.
  // Empty buckets in between are skipped, matching the chart's
  // adjacent previous bars_60m row.
  if (s.cur60BucketS === null) {
    s.cur60BucketS = tick.bucketS60;
    s.cur60OpenPrice = tick.price;
    s.cur60LowPrice = tick.price;
    s.cur60HighPrice = tick.price;
  } else if (tick.bucketS60 > s.cur60BucketS) {
    // "atrFloor" variant: the bucket just completed feeds Wilder
    // ATR14 (TR against the close of the bucket before it, still
    // in prev60ClosePrice here; the first bucket's TR is H-L).
    if (
      s.stopVariant === "atrFloor" &&
      s.cur60HighPrice != null &&
      s.cur60LowPrice !== null &&
      s.lastPriceIn60 !== null
    ) {
      const h = s.cur60HighPrice;
      const l = s.cur60LowPrice;
      const prevC = s.prev60ClosePrice;
      const tr =
        prevC === null
          ? h - l
          : Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
      const count = (s.atr60TrCount ?? 0) + 1;
      s.atr60TrCount = count;
      if (count <= 14) {
        s.atr60TrSum = (s.atr60TrSum ?? 0) + tr;
        if (count === 14) s.atr60 = s.atr60TrSum / 14;
      } else if (s.atr60 != null) {
        s.atr60 = (s.atr60 * 13 + tr) / 14;
      }
    }
    s.prevPrev60LowPrice = s.prev60LowPrice;
    s.prev60OpenPrice = s.cur60OpenPrice;
    s.prev60LowPrice = s.cur60LowPrice;
    s.prev60ClosePrice = s.lastPriceIn60;
    s.entryLevel =
      isB && s.cur60OpenPrice !== null && s.lastPriceIn60 !== null
        ? Math.min(s.cur60OpenPrice, s.lastPriceIn60)
        : s.lastPriceIn60;
    s.cur60BucketS = tick.bucketS60;
    s.cur60OpenPrice = tick.price;
    s.cur60LowPrice = tick.price;
    s.cur60HighPrice = tick.price;
  }
  if (tick.bucketS60 >= (s.cur60BucketS ?? tick.bucketS60)) {
    s.lastPriceIn60 = tick.price;
    if (s.cur60LowPrice === null || tick.price < s.cur60LowPrice) {
      s.cur60LowPrice = tick.price;
    }
    if (
      s.stopVariant === "atrFloor" &&
      (s.cur60HighPrice == null || tick.price > s.cur60HighPrice)
    ) {
      s.cur60HighPrice = tick.price;
    }
  }
  // The forming 5m bar's level: set when the bar starts (a 60m
  // rollover aligns with a 5m rollover, so the new level applies to
  // the new bar); unchanged inside the bar.
  if (newBar5) {
    s.cur5Level = s.entryLevel;
    s.cur5Prev60OpenPrice = s.prev60OpenPrice;
    s.cur5Prev60LowPrice = s.prev60LowPrice;
    s.cur5Prev60ClosePrice = s.prev60ClosePrice;
    s.cur5PrevPrev60LowPrice = s.prevPrev60LowPrice;
    // Trend gate for this bar's trading day, from completed
    // daily closes before it (trendCloses excludes the forming
    // day, whose close is not known yet).
    s.cur5TrendGateOpen = trendActive
      ? trendGateOpen(s.trendCloses ?? [], trendFilter)
      : null;
  }

  let result: "entry" | "exit" | null = exited ? "exit" : null;

  if (isB) {
    // Key-bar cross tracking for the forming bar, regardless of
    // position (arming a signal additionally requires the cross to
    // be after the last exit/cancellation). Out-of-order ticks
    // belong to an earlier bar and never mark this one.
    const crossUpLevel =
      tick.bucketS5 === s.cur5BucketS &&
      s.entryLevel !== null &&
      s.prevPrice !== null &&
      s.prevPrice <= s.entryLevel &&
      tick.price > s.entryLevel;
    if (crossUpLevel) {
      s.cur5CrossTickNo = s.ticksProcessed;
    }
    if (s.open) {
      // Track maximum tick profit; the ladder giveback exits
      // once it reaches +200 and a tick's profit shrinks to <=
      // the retained fraction for the maximum's tier (>= 600:
      // 90%, >= 400: 70%, >= 200: 50%; integer arithmetic:
      // profit * 10 <= maxProfit * retainTenths). The entry tick
      // itself never exits (one tick never both enters and exits;
      // profit there is 0 and maxProfit starts at 0).
      const profit = tick.price - s.open.entryPrice;
      if (profit > s.open.maxProfit) s.open.maxProfit = profit;
      // "closeConfirm" stop variant: a completed 5m close <= the
      // stop price already confirmed the exit; this tick (the
      // next bar's first) fills it whatever its price, ahead of
      // the breakeven raise and the giveback check.
      if (s.open.stopCloseConfirmed) {
        recordExit(s, tick, "stop");
        result = "exit";
      } else {
      // Stop raise (breakeven): profit reaching +100 lifts the
      // initial stop to the entry price itself (exactly +100
      // raises, when the entry price is higher than the initial
      // stop; an initial stop already at entry is unchanged).
      // The raising tick itself
      // is far above the stop. The ladder giveback take-profit
      // arms only at max profit +200 with its level >= entry +
      // 100, above the breakeven stop, so once +200 is reached
      // the giveback exits first; breakeven stop exits happen
      // when the max profit stayed in [+100, +200) and price
      // falls back to the entry price.
      if (profit >= 100 && s.open.stopPrice < s.open.entryPrice) {
        s.open.stopPrice = s.open.entryPrice;
        s.stopRaises++;
      }
      // "closeConfirm" variant: intraday ticks through the stop
      // never exit; only a completed 5m close <= stop does
      // (handled above on the revealing tick).
      const stopHit =
        s.stopVariant !== "closeConfirm" && tick.price <= s.open.stopPrice;
      // Retained fraction by the current maximum's tier, in
      // tenths; 0 = giveback not armed yet (maximum < +200).
      const retainTenths =
        s.open.maxProfit >= 600
          ? 9
          : s.open.maxProfit >= 400
            ? 7
            : s.open.maxProfit >= 200
              ? 5
              : 0;
      const givebackHit =
        retainTenths > 0 && profit * 10 <= s.open.maxProfit * retainTenths;
      if (stopHit || givebackHit) {
        // Whichever level is higher is crossed first on the way
        // down and names the exit: the giveback level (entry +
        // retained fraction of max profit >= entry + 100 once
        // armed) vs the stop (initial stop at/below entry, the
        // entry price after the +100 breakeven raise when that
        // raised it). Ties name the stop.
        const givebackLevel =
          s.open.entryPrice + (s.open.maxProfit * retainTenths) / 10;
        const reason =
          givebackHit && (!stopHit || givebackLevel > s.open.stopPrice)
            ? "takeProfitGiveback"
            : "stop";
        recordExit(s, tick, reason);
        result = "exit";
      }
      }
    } else if (s.pending) {
      if (tick.price <= s.pending.stopPrice) {
        // Signal cancelled before entry; the next signal needs a
        // key-bar cross after this tick.
        s.pending = null;
        s.signalsCancelled++;
        s.lastBoundaryTickNo = s.ticksProcessed;
      } else if (
        seg.segment !== 2 &&
        s.prevPrice !== null &&
        s.prevPrice <= s.pending.keyClosePrice &&
        tick.price > s.pending.keyClosePrice
      ) {
        // Entry tick: crossing up through the key close. The same
        // tick never exits, even when the initial stop equals
        // the entry price; the first later holding tick at/below
        // it exits. The most recent confirmed bottom fractal
        // must have confirmed strictly before the entry bucket —
        // one confirming while the signal was pending counts,
        // one confirming on/after the entry bar does not (it is
        // not in the ring yet, and the bucket check also keeps
        // an out-of-order entry tick from using a confirmation
        // after its own bucket). Its low is the initial stop
        // when at/below this entry tick's price (equality keeps
        // the fractal low); when strictly above the entry price,
        // use the key bar's full low instead and count it. With
        // no confirmed bottom yet, also fall back to the key
        // bar's full low, counted separately.
        let fractalLow: number | null = null;
        for (let i = s.bottomFractalStops.length - 1; i >= 0; i--) {
          const f = s.bottomFractalStops[i];
          if (f && f.confirmBucketS < tick.bucketS5) {
            fractalLow = f.price;
            break;
          }
        }
        let initialStop: number;
        if (fractalLow === null) {
          initialStop = s.pending.stopPrice;
          s.initialStopFallbackEntries++;
        } else if (fractalLow > tick.price) {
          initialStop = s.pending.stopPrice;
          s.initialStopKeyLowAboveEntryEntries++;
        } else {
          initialStop = fractalLow;
        }
        // Initial-stop analysis variants (test-only; "baseline"
        // and "closeConfirm" keep the stop price above — the
        // latter changes only how the stop exit triggers). The
        // distance statistics below record the actual variant
        // stop. Floors only ever lower the stop (widen the
        // distance), never raise it above the baseline stop.
        switch (s.stopVariant) {
          case "floor60":
            initialStop = Math.min(initialStop, tick.price - 60);
            break;
          case "floor100":
            initialStop = Math.min(initialStop, tick.price - 100);
            break;
          case "buffer30":
            initialStop -= 30;
            break;
          case "atrFloor":
            if (s.atr60 != null) {
              initialStop = Math.min(
                initialStop,
                tick.price - 0.5 * s.atr60,
              );
            }
            break;
          default:
            break;
        }
        const stopDistance = tick.price - initialStop;
        s.initialStopDistanceSum += stopDistance;
        if (
          s.initialStopDistanceMin === null ||
          stopDistance < s.initialStopDistanceMin
        ) {
          s.initialStopDistanceMin = stopDistance;
        }
        if (
          s.initialStopDistanceMax === null ||
          stopDistance > s.initialStopDistanceMax
        ) {
          s.initialStopDistanceMax = stopDistance;
        }
        if (initialStop >= tick.price) s.initialStopAtOrAboveEntry++;
        s.open = {
          entryTs: tick.ts,
          entryDay: tick.day,
          entryDayTickIdx: tick.dayTickIdx ?? null,
          entryPrice: tick.price,
          stopPrice: initialStop,
          initialStopPrice: initialStop,
          levelAtEntry: s.pending.level,
          keyClosePrice: s.pending.keyClosePrice,
          entryBucketS: tick.bucketS5,
          barsHeld: 0,
          maxProfit: 0,
        };
        s.pending = null;
        s.entries++;
        if (s.bars5Completed < 20) s.entriesBeforeWarmup++;
        result = "entry";
      }
    }
  } else if (!exited && s.open && tick.price <= s.open.stopPrice) {
    recordExit(s, tick, "stop");
    result = "exit";
  } else if (
    !exited &&
    !s.open &&
    s.entryLevel !== null &&
    s.prevPrice !== null &&
    s.prevPrice <= s.entryLevel &&
    tick.price > s.entryLevel
  ) {
    s.open = {
      entryTs: tick.ts,
      entryDay: tick.day,
      entryPrice: tick.price,
      stopPrice: s.cur5Low ?? tick.price,
      initialStopPrice: s.cur5Low ?? tick.price,
      levelAtEntry: s.entryLevel,
      keyClosePrice: null,
      entryBucketS: tick.bucketS5,
      barsHeld: 0,
      maxProfit: 0,
    };
    s.entries++;
    if (s.bars5Completed < 20) s.entriesBeforeWarmup++;
    result = "entry";
  }

  if (s.lastSegmentOrdinal === null || seg.ordinal >= s.lastSegmentOrdinal) {
    s.lastSegmentOrdinal = seg.ordinal;
    s.lastSegmentTick = {
      ts: tick.ts,
      day: tick.day,
      price: tick.price,
      bucketS5: tick.bucketS5,
      bucketS60: tick.bucketS60,
      dayTickIdx: tick.dayTickIdx ?? null,
      tickNo: s.ticksProcessed,
      segment: seg.segment,
    };
  }
  s.prevPrice = tick.price;
  s.lastTickTs = tick.ts;
  s.lastTickDay = tick.day;
  s.lastTickPrice = tick.price;
  return result;
}

export interface DashedCrossSummaryBucket extends DashedCrossBucketStats {
  winRateGross: number | null;
  avgGross: number | null;
  avgNet: number | null;
}

function summarizeBucket(b: DashedCrossBucketStats): DashedCrossSummaryBucket {
  return {
    ...b,
    winRateGross: b.closed > 0 ? b.winsGross / b.closed : null,
    avgGross: b.closed > 0 ? b.grossPnl / b.closed : null,
    avgNet: b.closed > 0 ? b.netPnl / b.closed : null,
  };
}

export interface DashedCrossSummary {
  entries: number;
  entriesBeforeWarmup: number;
  /** B組 key-bar signals armed / cancelled before entry (A組： 0). */
  signalsArmed: number;
  signalsCancelled: number;
  /** B組 key bars rejected solely by the 前60K收<前前60K低且距離>前60K下影線 filter. */
  keyBarsRejectedPrev60Filter: number;
  /** B組 signal still pending at the end; null when idle/holding. */
  pendingSignal: DashedCrossPendingSignal | null;
  /** B組 stop raises (profit +100 -> entry price, breakeven) / breakeven exits at the raised stop. */
  stopRaises: number;
  raisedStopExits: number;
  raisedStopGross: number;
  /**
   * B組 initial stop = most recent confirmed bottom fractal low
   * before the entry bar when at/below the entry price,
   * otherwise the key bar low (also when none has confirmed
   * yet): average distance (entry price - actual initial stop)
   * over entries, its min/max, how many entries had the initial
   * stop at/above the entry price (only equality possible), how
   * many used the no-fractal fallback, and how many used the
   * key bar low because the fractal low was above entry. A組：
   * null / 0.
   */
  avgInitialStopDistance: number | null;
  minInitialStopDistance: number | null;
  maxInitialStopDistance: number | null;
  initialStopAtOrAboveEntry: number;
  initialStopFallbackEntries: number;
  initialStopKeyLowAboveEntryEntries: number;
  closed: number;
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
  avgHoldMinutes: number | null;
  avgHoldBars5m: number | null;
  byReason: Record<
    DashedCrossExitReason,
    DashedCrossSummaryBucket & { winsNet: number; winRateNet: number | null }
  >;
  segments: Array<{ label: string } & DashedCrossSummaryBucket>;
  years: Array<{ year: string } & DashedCrossSummaryBucket>;
  openTrade:
    | (DashedCrossOpenTrade & {
        lastPrice: number | null;
        floatingGross: number | null;
      })
    | null;
  lastTick: { ts: number; day: string; price: number } | null;
  ticksProcessed: number;
  outOfOrderTicks: number;
  bars5Completed: number;
}

const SEGMENTS: Array<{ label: string; from: number; to: number }> = [
  { label: "2011-2016", from: 2011, to: 2016 },
  { label: "2017-2020", from: 2017, to: 2020 },
  { label: "2021-2023", from: 2021, to: 2023 },
  { label: "2024-2026", from: 2024, to: 2026 },
];

export function summarizeDashedCross(s: DashedCrossState): DashedCrossSummary {
  const years = Object.keys(s.byYear)
    .sort()
    .map((year) => ({
      year,
      ...summarizeBucket(s.byYear[year] ?? emptyBucketStats()),
    }));
  const segments = SEGMENTS.map((seg) => {
    const agg = emptyBucketStats();
    for (const [year, b] of Object.entries(s.byYear)) {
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
  const reason = (r: DashedCrossReasonStats) => ({
    ...summarizeBucket(r),
    winsNet: r.winsNet,
    winRateNet: r.closed > 0 ? r.winsNet / r.closed : null,
  });
  return {
    entries: s.entries,
    entriesBeforeWarmup: s.entriesBeforeWarmup,
    signalsArmed: s.signalsArmed,
    signalsCancelled: s.signalsCancelled,
    keyBarsRejectedPrev60Filter: s.keyBarsRejectedPrev60Filter,
    pendingSignal: s.pending,
    stopRaises: s.stopRaises,
    raisedStopExits: s.raisedStopExits,
    raisedStopGross: s.raisedStopGross,
    avgInitialStopDistance:
      s.entries > 0 && s.levelMode === "prev60WickTop"
        ? s.initialStopDistanceSum / s.entries
        : null,
    minInitialStopDistance: s.initialStopDistanceMin,
    maxInitialStopDistance: s.initialStopDistanceMax,
    initialStopAtOrAboveEntry: s.initialStopAtOrAboveEntry,
    initialStopFallbackEntries: s.initialStopFallbackEntries,
    initialStopKeyLowAboveEntryEntries:
      s.initialStopKeyLowAboveEntryEntries,
    closed: s.closed,
    winsGross: s.winsGross,
    winsNet: s.winsNet,
    winRateGross: s.closed > 0 ? s.winsGross / s.closed : null,
    winRateNet: s.closed > 0 ? s.winsNet / s.closed : null,
    grossPnl: s.grossPnl,
    netPnl: s.cumNet,
    avgGross: s.closed > 0 ? s.grossPnl / s.closed : null,
    avgNet: s.closed > 0 ? s.cumNet / s.closed : null,
    maxDrawdownNet: s.maxDrawdownNet,
    maxDrawdownGross: s.maxDrawdownGross,
    bestGross: s.bestGross,
    worstGross: s.worstGross,
    avgHoldMinutes:
      s.closed > 0 ? s.holdMsSum / s.closed / 60000 : null,
    avgHoldBars5m: s.closed > 0 ? s.holdBarsSum / s.closed : null,
    byReason: {
      stop: reason(s.byReason.stop),
      closeBelowMin: reason(s.byReason.closeBelowMin),
      takeProfitGiveback: reason(s.byReason.takeProfitGiveback),
      daySessionEnd: reason(s.byReason.daySessionEnd),
      nightSessionEnd: reason(s.byReason.nightSessionEnd),
    },
    segments,
    years,
    openTrade: s.open
      ? {
          ...s.open,
          lastPrice: s.lastTickPrice,
          floatingGross:
            s.lastTickPrice === null
              ? null
              : s.lastTickPrice - s.open.entryPrice,
        }
      : null,
    lastTick:
      s.lastTickTs !== null && s.lastTickDay !== null && s.lastTickPrice !== null
        ? { ts: s.lastTickTs, day: s.lastTickDay, price: s.lastTickPrice }
        : null,
    ticksProcessed: s.ticksProcessed,
    outOfOrderTicks: s.outOfOrderTicks,
    bars5Completed: s.bars5Completed,
  };
}
