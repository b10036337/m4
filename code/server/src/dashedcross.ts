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
// Variant "prev60WickTop" (B組; the levelMode name is legacy —
// entry redefined 2026-12-19, 只用 tick 上穿日K MAXMA 進場）:
// while flat, a tick crossing up through the daily MAXMA buys
// at that tick — previous tick <= daily MAXMA and this tick >
// daily MAXMA, both compared against the MAXMA in effect for
// this tick's trading day. Daily MAXMA = max(MA5, MA10, MA20)
// over the closes of the last 5/10/20 COMPLETED trading days
// before the tick's trading day (a trading day's close is its
// last near-month tick price, appended when the next trading
// day's first tick arrives, so the previous trading day's
// close is included), a fixed threshold within the trading
// day, known before it starts; fewer than 20 completed
// trading days (warm-up) means no entry. That is the ONLY
// entry condition: the former key bar （關鍵K), entry filter
// （前60K收 < 前前60K低且距離 > 前60K下影線）, average-price
// entry, pending signal and pending replacement were all
// removed 2026-12-19 — no signal is ever armed or pending
// (pending stays null, the legacy signal counters stay 0),
// and merely being above MAXMA never enters: after an exit,
// re-entry needs a fresh upward cross (a tick at/below that
// day's MAXMA followed by a tick above it). Crossing across a
// day boundary counts: the previous tick is the prior trading
// day's last tick, compared against the NEW day's MAXMA.
// Stop (unchanged exit rules): initially the low price of
// the most recent confirmed bottom fractal （底分型） before
// the entry tick's 5m bar, judged on the continuous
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
// so no look-ahead), unless that fractal low is strictly above
// the entry tick's price — then the initial stop is the entry
// 5m bar's own low formed up to and including the entry tick
// instead (changed 2026-12-19, replacing the removed key
// bar's low; counted in
// initialStopKeyLowAboveEntryEntries; a fractal low exactly at
// the entry price is kept as the stop). With no confirmed
// bottom fractal yet, the initial stop also falls back to the
// entry bar's formed low (counted separately in
// initialStopFallbackEntries). The initial stop therefore never
// sits above the entry price; when it equals it (the entry
// tick is the entry bar's low so far, or the fractal low
// equals the entry price), the first holding tick at/below it
// exits — the entry tick itself never exits. Once a holding
// tick's profit reaches +100 (tick price >= entry price + 100),
// the stop rises to the entry price itself (breakeven) and
// stays there (only when that is higher than the initial stop;
// an initial stop already at the entry price is unchanged). A
// holding tick <= stop exits, so a breakeven exit fills
// at/below the entry price (a gap straight through it can fill
// below).
// Take-profit (ladder giveback, changed 2026-12-19): track the
// position's maximum tick profit (highest holding tick - entry
// price). The retained percentage depends on the tier the
// current maximum sits in: maximum >= 200 keeps 25%, and every
// further +100 of maximum raises the retained percentage by
// 5 points (>= 300 keeps 30%, >= 400 keeps 35%, >= 500 keeps
// 40%, >= 600 keeps 45%, ...), capped at 95% (reached at
// maximum >= 1600); a tick whose profit has shrunk to <= that
// percentage of the maximum exits at that tick. As the maximum
// grows into a higher tier the percentage steps up with it.
// Before the maximum reaches +200 only the stop exits (the
// initial stop, raised to the entry price once profit reaches
// +100, when that raises it at all).
// Stop and take-profit: whichever level is higher is hit first
// on the way down and names the exit (the giveback level entry
// + retained percentage of max profit >= entry + 50 once armed
// sits above the raised breakeven stop at the entry price, so
// once the maximum profit has reached +200 the giveback exits
// first and breakeven stop exits only occur when the maximum
// profit stayed in [+100, +200); the initial stop never sits
// above the entry price, so it cannot sit above the giveback
// level; ties name the stop). After an exit, the next entry
// needs a fresh tick cross up through that day's daily MAXMA.
//
// No session-end forced close (removed 2026-12-19, 關掉換盤
// 強制平倉）: a B position carries across sessions and trading
// days （跨盤續抱） until its stop or ladder giveback exits; the
// night 05:00 / day 13:30 boundaries close nothing, and the
// 13:30-13:45 day-session tail takes entries exactly like any
// other time. The legacy exit reasons daySessionEnd /
// nightSessionEnd stay in the type/statistics for shape
// compatibility but are never produced any more (always 0).
//
// Both variants: one tick never both enters and exits; crossing
// across a day boundary counts (previous tick is the prior
// trading day's last tick). Statistics: closed trades only for
// P&L/win-rate/drawdown; win = gross > 0 (panel convention),
// net wins (gross > 4) also tracked. Costs 2 pts/side (4 pts
// round trip). Year/segment attribution by exit trading day.
// An open trade at the end is reported separately with its
// floating P&L at the last tick, never counted as closed.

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
   * tick that crosses up through the daily MAXMA, so the entry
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

/** A組 crosses the previous 60m close; B組 ("prev60WickTop", legacy
 * name) crosses the daily MAXMA — see the module header. */
export type DashedCrossLevelMode = "prev60Close" | "prev60WickTop";

/**
 * B組 initial-stop analysis variants (2026-12-19, test-only — the
 * chart/markers/ledger always run "baseline", the current B
 * definition; every other B rule — daily-MAXMA cross entry, +100
 * breakeven raise, ladder giveback, no session-end forced close —
 * is unchanged in all variants):
 * - "baseline": initial stop as defined above （底分型低， above
 *   entry -> entry bar low), tick <= stop exits.
 * - "floor50" / "floor60" / "floor100": initial stop distance
 *   floored at 50 / 60 / 100 points:
 *   stop = min(baseline stop, entry - 50 / 60 / 100).
 * - "buffer30": initial stop = baseline stop - 30 points.
 * - "closeConfirm": same initial stop price, but the stop exits
 *   only when a completed 5m bar closes <= the current stop price
 *   (initial or raised breakeven), filling at the next tick (the
 *   revealing tick); intraday ticks through the stop do not exit.
 *   The giveback exit stays tick-based and can still fire
 *   first.
 * - "atrFloor": initial stop distance floored at 0.5 x Wilder
 *   ATR14 of completed non-empty 60m bars as known at the entry
 *   tick (TR = max(H-L, |H-prevC|, |L-prevC|), first bar TR = H-L,
 *   seeded with the mean of the first 14 TRs, then Wilder
 *   smoothing; no floor until 14 bars complete):
 *   stop = min(baseline stop, entry - 0.5 * ATR14).
 */
export type DashedCrossStopVariant =
  | "baseline"
  | "floor50"
  | "floor60"
  | "floor100"
  | "buffer30"
  | "closeConfirm"
  | "atrFloor";

/**
 * B組 trend-filter analysis variants (2026-12-19, test-only — the
 * chart/markers/ledger always run "none", the current B
 * definition; every other B rule — daily-MAXMA cross entry,
 * initial stop, +100 breakeven raise, ladder giveback, no
 * session-end forced close — is unchanged in all variants). A
 * MAXMA-cross entry is taken only when the trend gate for the
 * entry tick's trading day is open; the gate reads only completed
 * daily closes BEFORE that trading day (daily close = that
 * trading day's last near-month tick price, tracked from the tick
 * stream itself), so it is fixed before the day starts and uses
 * no forming-bar / future data. A cross on a gate-closed day
 * enters nothing (counted in keyBarsRejectedTrendFilter); a
 * later fresh cross on a gate-open day is needed.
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

/**
 * B組 MAXMA entry timeframe (2026-12-19 — the chart/markers/
 * ledger always run "daily", the current B definition; "60m" is
 * a test-only analysis variant; every other B rule — initial
 * stop, +100 breakeven raise, ladder giveback, no session-end
 * forced close — is unchanged in both):
 * - "daily": baseline. Entry is the tick cross up through the
 *   daily MAXMA = max(MA5, MA10, MA20) over the last completed
 *   trading-day closes before the tick's trading day (previous
 *   trading day included, fixed within the day, warm-up < 20
 *   completed trading days blocks): previous tick <= MAXMA and
 *   this tick > MAXMA.
 * - "60m": analysis variant. Entry is the tick cross up through
 *   the MAXMA of its own 60m bucket = max(MA5, MA10, MA20) over
 *   the closes of the last completed non-empty 60m bars before
 *   that bucket (empty buckets skipped), fixed within the
 *   bucket, warm-up < 20 completed 60m bars blocks: previous
 *   tick <= that MAXMA and this tick > it.
 */
export type DashedCrossMaxMaGate = "daily" | "60m";

/**
 * B組 ladder-giveback start analysis variants (2026-12-19,
 * test-only — the chart/markers/ledger always run "baseline",
 * the current B definition; entry, initial stop and the +100
 * breakeven raise are unchanged in all variants). The whole
 * ladder shifts earlier by the start difference: retained
 * percentage = 25% at the start tier, +5 points per further
 * +100 of maximum tick profit, capped at 95%.
 * - "baseline": arms at maximum >= 200 (25%), >= 300 keeps
 *   30%, >= 400 keeps 35%, ..., cap 95% from >= 1600.
 * - "early100": arms at maximum >= 100 (25%), >= 200 keeps
 *   30%, >= 300 keeps 35%, ..., cap 95% from >= 1500. Note a
 *   tick reaching exactly +100 profit simultaneously triggers
 *   the (unchanged) breakeven raise to the entry price and
 *   arms the ladder with its giveback level at entry + 25
 *   (25% of the +100 maximum), above the breakeven stop.
 * - "early150": arms at maximum >= 150 (25%), >= 250 keeps
 *   30%, >= 350 keeps 35%, ..., cap 95% from >= 1550.
 */
export type DashedCrossLadderVariant = "baseline" | "early100" | "early150";

/**
 * B組 exit-rule analysis variants (2026-12-19, test-only — the
 * chart/markers/ledger always run "baseline", the current B
 * definition; entry is unchanged in both):
 * - "baseline": initial bottom-fractal stop (entry-bar-low
 *   fallback) + breakeven raise + ladder giveback, as defined
 *   in the module header.
 * - "minMaOnly": the ONLY exit is a holding tick falling
 *   below the daily MINMA = min(MA5, MA10, MA20) over the last
 *   completed trading-day closes before the tick's trading
 *   day (previous trading day included, fixed within the day,
 *   the same closes/warm-up as the daily MAXMA entry): a tick
 *   strictly below that day's MINMA exits at that tick
 *   (state-triggered, so a gap straight below MINMA — or a
 *   new day whose MINMA jumps above the price — exits on the
 *   first such tick; a tick exactly at MINMA holds). No
 *   initial stop, no breakeven raise, no ladder giveback;
 *   the recorded stop price stays the baseline initial stop
 *   for shape compatibility but never exits. Exits are named
 *   "stop" in the statistics (the only exit reason this
 *   variant produces).
 */
export type DashedCrossExitVariant = "baseline" | "minMaOnly";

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
   * entry price, otherwise the entry bar's formed low (also when
   * no bottom fractal has confirmed yet), raised to the entry price
   * (breakeven) once a holding tick's profit reaches +100 (when
   * that is higher).
   */
  stopPrice: number;
  /** Stop price at entry, before any +100 breakeven raise. */
  initialStopPrice: number;
  /** Entry level value crossed at entry (B組： that day's daily
   * MAXMA, may be fractional; A組： the previous 60m close). */
  levelAtEntry: number;
  /** Legacy (key-bar entry removed 2026-12-19): always null. */
  keyClosePrice: number | null;
  /** Legacy (average-price entry removed 2026-12-19): always null. */
  entryAvgPrice: number | null;
  /** 5m bucket key (s) of the entry tick's bar. */
  entryBucketS: number;
  /** Completed 5m bars since entry (the entry bar counts when it closes). */
  barsHeld: number;
  /**
   * B組 maximum tick profit since entry (highest holding tick price
   * - entry price, at least 0); the ladder giveback take-profit
   * exits once this reaches +200 and the current tick profit
   * shrinks to <= the retained percentage of it for its tier
   * (>= 200: 25%, +5 points per further +100 of maximum,
   * capped at 95% from >= 1600). Always 0 for A組.
   */
  maxProfit: number;
  /**
   * "closeConfirm" stop variant only: a completed 5m bar has
   * closed <= the current stop price, so the position exits at
   * the next tick (the revealing tick) as a stop exit.
   */
  stopCloseConfirmed?: boolean;
}

/** Legacy B組 pending signal shape (key-bar entry removed
 * 2026-12-19): kept for checkpoint/summary shape compatibility;
 * pending is always null now. */
export interface DashedCrossPendingSignal {
  /** Key bar close price: entry on a tick crossing up through it (unless avgEntryPrice is set). */
  keyClosePrice: number;
  /**
   * Average-price entry (2026-12-19): set when keyClosePrice >
   * prev60ClosePrice + 100 — entry then requires a tick pulling
   * back up through this average (key close + prev60Close) / 2
   * after first falling below it (previous tick < average AND
   * this tick > average, both strict), filling at that tick.
   * Null keeps the original key-close cross entry.
   */
  avgEntryPrice: number | null;
  /** Previous 60m bar's close relative to the key bar's bucket （前60K收盤價）. */
  prev60ClosePrice: number;
  /**
   * Key bar full low. No longer a pre-entry cancellation level
   * (removed 2026-12-19); kept as the initial-stop fallback
   * (no confirmed bottom fractal yet, or its low above entry).
   */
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
  /** Legacy average-price entry level; always null now. */
  entryAvgPrice: number | null;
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
   * high). Same maxProfit the ladder giveback take-profit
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
  version: 29;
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
   * trading day, and keyBarsRejectedTrendFilter counts
   * MAXMA-cross entries rejected solely by the trend gate.
   * cur5TrendGateOpen is legacy (always null now).
   */
  trendFilter?: DashedCrossTrendFilter;
  /**
   * B組 MAXMA entry timeframe; absent in checkpoints
   * written before 2026-12-19 and in every production
   * (baseline) state, which means "daily" (the production
   * definition — the "60m" analysis variant never writes
   * checkpoints or markers). closes60 is only tracked for
   * the "60m" variant: the last up-to-20 completed non-empty
   * 60m bar closes, oldest first (a bucket's close is its
   * last tick price, appended when the next non-empty bucket's
   * first tick arrives), so the entry threshold for a tick
   * reads only closes before its own 60m bucket and stays
   * fixed within the bucket.
   */
  maxMaGate?: DashedCrossMaxMaGate;
  closes60?: number[];
  /**
   * B組 ladder-giveback start analysis variant; absent in
   * checkpoints written before 2026-12-19 and in every
   * production (baseline) state, which means "baseline"
   * (arms at maximum >= 200 — the "early100"/"early150"
   * analysis variants never write checkpoints or markers).
   */
  ladderVariant?: DashedCrossLadderVariant;
  /**
   * B組 breakeven-raise trigger analysis variant: tick profit
   * (points) at which the stop rises to the entry price;
   * absent means 100 (the production definition — analysis
   * variants use 50 / 150 and never write checkpoints).
   */
  breakevenTrigger?: number;
  /**
   * B組 entry-buffer analysis variant: entry crosses up
   * through MAXMA + this many points instead of MAXMA itself
   * (previous tick <= MAXMA + buffer, this tick > MAXMA +
   * buffer, against the same fixed daily MAXMA); absent
   * means 0 (the production definition).
   */
  entryBufferPoints?: number;
  /**
   * B組 exit-rule analysis variant; absent means "baseline"
   * (the production stop/breakeven/ladder exits — the
   * "minMaOnly" analysis variant never writes checkpoints).
   */
  exitVariant?: DashedCrossExitVariant;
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
  /** A組 entry level in effect for the current 60m bucket
   * (previous completed 60m close; B組 entry no longer uses it). */
  entryLevel: number | null;
  /**
   * Close (last tick price) of the previous completed 60m bar
   * relative to the current bucket （前60K收盤價）; null until a
   * non-empty 60m bucket has completed. Used by the "atrFloor"
   * stop variant's TR; the B組 entry filter / average-price
   * entry that also read it were removed 2026-12-19.
   */
  prev60ClosePrice: number | null;
  /**
   * Legacy 前60K開/低 and 前前60K低 tracking for the removed B組
   * entry filter; kept in the checkpoint shape, no longer read.
   */
  prev60OpenPrice: number | null;
  prev60LowPrice: number | null;
  prevPrev60LowPrice: number | null;
  cur5BucketS: number | null;
  /** Low / high / last price of the forming 5m bar. */
  cur5Low: number | null;
  cur5High: number | null;
  /** Open (first tick price) of the forming 5m bar. */
  cur5OpenPrice: number | null;
  cur5LastPrice: number | null;
  /** Last tick of the forming 5m bar. */
  cur5LastTs: number | null;
  cur5LastDay: string | null;
  cur5LastDayTickIdx: number | null;
  /** Entry level in effect during the forming 5m bar. */
  cur5Level: number | null;
  /** Legacy per-bar 前60K captures for the removed B組 key-bar
   * entry; kept in the checkpoint shape, no longer read. */
  cur5Prev60ClosePrice: number | null;
  cur5Prev60OpenPrice: number | null;
  cur5Prev60LowPrice: number | null;
  cur5PrevPrev60LowPrice: number | null;
  /** Legacy key-bar cross tick stamp; always null now. */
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
   * Last up-to-32 completed 5m bars' lows, oldest first: the
   * entry-bar-low initial-stop fallback for an out-of-order
   * entry tick whose own bar already completed (a normal entry
   * tick reads the forming bar's low directly).
   */
  recentBarLows?: Array<{ bucketS: number; low: number }>;
  /** ticksProcessed of the most recent exit tick; null before any. */
  lastBoundaryTickNo: number | null;
  /** Legacy B組 pending signal; always null (entry is the direct
   * daily-MAXMA tick cross, no signal is armed). */
  pending: DashedCrossPendingSignal | null;
  /**
   * B組 daily MAXMA entry threshold: dailyCloses holds the last
   * up-to-20
   * completed trading-day closes, oldest first (a trading
   * day's close is its last tick price, appended when the
   * next trading day's first tick arrives, so the previous
   * trading day is included); MAXMA = max(MA5, MA10, MA20)
   * over these closes is the fixed threshold for the current
   * trading day; fewer than 20 means warm-up, no B entry.
   * dailyDay / dailyDayLastPrice track the forming trading
   * day. Tracked for every B組 run (baseline included),
   * separately from the trend-filter variants' trendCloses.
   */
  dailyCloses: number[];
  dailyDay: string | null;
  dailyDayLastPrice: number | null;
  /** Legacy counters from the removed key-bar / filter /
   * average-price / pending-replacement entry (2026-12-19):
   * always 0, kept so summaries and checkpoints keep their shape. */
  signalsArmed: number;
  signalsCancelled: number;
  entryCrossBlockedMaxMa?: number;
  signalsReplaced?: number;
  avgEntrySignalsArmed?: number;
  avgPriceEntries?: number;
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
   * fell back to the entry bar low because no bottom fractal had
   * confirmed before the entry bar yet, and how many used the
   * entry bar low because the most recent bottom fractal low was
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
}

/**
 * B組 ladder giveback retained percentage for a maximum tick
 * profit. Baseline: 0 below +200 (not armed); >= 200 keeps
 * 25%, every further +100 of maximum adds 5 points (>= 300:
 * 30%, >= 400: 35%, >= 500: 40%, >= 600: 45%, ...), capped
 * at 95% (reached at maximum >= 1600, and held above it).
 * Analysis variants shift the whole ladder earlier:
 * "early100" arms at >= 100 (25%, >= 200: 30%, >= 300: 35%,
 * cap 95% from >= 1500), "early150" at >= 150 (25%,
 * >= 250: 30%, cap 95% from >= 1550).
 */
export function bGivebackRetainPct(
  maxProfit: number,
  ladderVariant: DashedCrossLadderVariant = "baseline",
): number {
  const start =
    ladderVariant === "early100"
      ? 100
      : ladderVariant === "early150"
        ? 150
        : 200;
  if (maxProfit < start) return 0;
  return Math.min(95, 25 + 5 * Math.floor((maxProfit - start) / 100));
}

/**
 * Test-only B組 exit/entry analysis options for
 * createDashedCrossState; every default equals the current
 * production B definition, so omitting them (every
 * chart/marker/ledger run) is exactly the baseline.
 */
export interface DashedCrossAnalysisOptions {
  ladderVariant?: DashedCrossLadderVariant;
  /** Breakeven-raise trigger in tick-profit points (default 100). */
  breakevenTrigger?: number;
  /** Entry crosses MAXMA + this many points (default 0). */
  entryBufferPoints?: number;
  exitVariant?: DashedCrossExitVariant;
}

export function createDashedCrossState(
  levelMode: DashedCrossLevelMode = "prev60Close",
  stopVariant: DashedCrossStopVariant = "baseline",
  trendFilter: DashedCrossTrendFilter = "none",
  maxMaGate: DashedCrossMaxMaGate = "daily",
  analysis: DashedCrossAnalysisOptions = {},
): DashedCrossState {
  return {
    version: 29,
    levelMode,
    stopVariant,
    // Only the "60m" analysis variant carries these fields, so
    // a baseline state (and every production checkpoint) keeps
    // exactly its previous shape; absent means "daily".
    ...(maxMaGate === "60m" ? { maxMaGate, closes60: [] } : {}),
    // Same for the exit/entry analysis options: only a
    // non-default value is carried, so a baseline state keeps
    // exactly its previous shape; absent means the current
    // production definition (ladder arms at +200, breakeven
    // raise at +100, entry crosses MAXMA itself, baseline
    // stop/breakeven/ladder exits).
    ...(analysis.ladderVariant && analysis.ladderVariant !== "baseline"
      ? { ladderVariant: analysis.ladderVariant }
      : {}),
    ...(analysis.breakevenTrigger !== undefined &&
    analysis.breakevenTrigger !== 100
      ? { breakevenTrigger: analysis.breakevenTrigger }
      : {}),
    ...(analysis.entryBufferPoints
      ? { entryBufferPoints: analysis.entryBufferPoints }
      : {}),
    ...(analysis.exitVariant && analysis.exitVariant !== "baseline"
      ? { exitVariant: analysis.exitVariant }
      : {}),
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
    prev60ClosePrice: null,
    prev60OpenPrice: null,
    prev60LowPrice: null,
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
    cur5Prev60ClosePrice: null,
    cur5Prev60OpenPrice: null,
    cur5Prev60LowPrice: null,
    cur5PrevPrev60LowPrice: null,
    cur5CrossTickNo: null,
    bottomCandidate: null,
    prevCompleted5High: null,
    prevCompleted5Low: null,
    suffixMaxHighs: [],
    lastMergedBottom: null,
    bottomFractalStops: [],
    recentBarLows: [],
    lastBoundaryTickNo: null,
    pending: null,
    dailyCloses: [],
    dailyDay: null,
    dailyDayLastPrice: null,
    signalsArmed: 0,
    signalsCancelled: 0,
    entryCrossBlockedMaxMa: 0,
    signalsReplaced: 0,
    avgEntrySignalsArmed: 0,
    avgPriceEntries: 0,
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
    entryAvgPrice: open.entryAvgPrice ?? null,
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

/**
 * B組 entry cross: previous tick at/below MAXMA + buffer and
 * this tick strictly above it, both against the same fixed
 * MAXMA = max(MA5, MA10, MA20) over the last 20 completed
 * closes (buffer 0 = baseline). Baseline feeds the completed
 * trading-day closes before the tick's trading day (previous
 * trading day included, fixed within the day); the "60m"
 * analysis variant feeds the completed 60m bar closes before
 * the tick's 60m bucket (fixed within the bucket) and
 * crosses that MAXMA instead. Integer arithmetic (closes
 * and tick prices are integer points), so equality with any
 * MA is not above, exactly. Fewer than 20 completed closes
 * (warm-up) means no cross can form; a non-rising tick can
 * never cross up. The MA sums are computed once for both
 * ticks.
 */
function crossUpMaxMa(
  closes: number[],
  prevPrice: number,
  price: number,
  buffer: number,
): boolean {
  if (price <= prevPrice || closes.length < 20) return false;
  let sum5 = 0;
  let sum10 = 0;
  let sum20 = 0;
  for (let i = 0; i < 20; i++) {
    const c = closes[closes.length - 1 - i] ?? 0;
    sum20 += c;
    if (i < 10) sum10 += c;
    if (i < 5) sum5 += c;
  }
  const prev = prevPrice - buffer;
  const prevAbove =
    prev * 5 > sum5 && prev * 10 > sum10 && prev * 20 > sum20;
  if (prevAbove) return false;
  const cur = price - buffer;
  return cur * 5 > sum5 && cur * 10 > sum10 && cur * 20 > sum20;
}

/**
 * "minMaOnly" exit variant only: is `price` strictly below
 * MINMA = min(MA5, MA10, MA20) over the last 20 completed
 * trading-day closes before the tick's trading day (fixed
 * within the day)? Integer arithmetic, so a tick exactly at
 * any MA is not below, exactly. Fewer than 20 completed
 * closes (warm-up) is never below.
 */
function belowMinMa(closes: number[], price: number): boolean {
  if (closes.length < 20) return false;
  let sum5 = 0;
  let sum10 = 0;
  let sum20 = 0;
  for (let i = 0; i < 20; i++) {
    const c = closes[closes.length - 1 - i] ?? 0;
    sum20 += c;
    if (i < 10) sum10 += c;
    if (i < 5) sum5 += c;
  }
  return price * 5 < sum5 && price * 10 < sum10 && price * 20 < sum20;
}

/** MAXMA value over the last 20 completed closes (null in warm-up). */
function maxMaValue(closes: number[]): number | null {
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
  return Math.max(sum5 / 5, sum10 / 10, sum20 / 20);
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
  // arrives), so the gate for an entry tick reads only closes
  // before its trading day. Baseline ("none" / absent in old
  // checkpoints) tracks nothing and never gates.
  // B組 daily MAXMA entry: track completed trading-day closes
  // from the tick stream (a trading day's close is its last
  // tick price, appended when the next trading day's first
  // tick arrives), so the entry threshold for a tick reads
  // only closes before its trading day — previous trading
  // day included — and stays fixed within the day. Runs for
  // every B組 variant, baseline included, before the tick is
  // judged for entry below.
  if (isB) {
    s.dailyCloses ??= [];
    if (s.dailyDay == null) {
      s.dailyDay = tick.day;
    } else if (tick.day > s.dailyDay) {
      if (s.dailyDayLastPrice != null) {
        s.dailyCloses.push(s.dailyDayLastPrice);
        if (s.dailyCloses.length > 20) {
          s.dailyCloses.splice(0, s.dailyCloses.length - 20);
        }
      }
      s.dailyDay = tick.day;
    }
    if (tick.day === s.dailyDay) {
      s.dailyDayLastPrice = tick.price;
    }
  }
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
    s.closes5.push(close);
    if (s.closes5.length > 20) s.closes5.splice(0, s.closes5.length - 20);
    // Bottom fractal （底分型） on the completed bar, before this
    // revealing tick is judged: a bottom confirming on the bar
    // just closed is already known for an entry in the new bar
    // (its confirming bucket is strictly before the entry
    // bucket). Uses the bar ordinal before the increment below.
    applyCompletedBarBottomFractal(s, prevBucketS, prevHigh, prevLow);
    s.recentBarLows ??= [];
    s.recentBarLows.push({ bucketS: prevBucketS, low: prevLow });
    if (s.recentBarLows.length > 32) {
      s.recentBarLows.splice(0, s.recentBarLows.length - 32);
    }
    s.bars5Completed++;
    if (isB) {
      // "closeConfirm" stop variant: the bar just completed
      // closing <= the current stop price confirms the stop exit,
      // which fills at this revealing tick in the open-position
      // handling below.
      if (
        s.stopVariant === "closeConfirm" &&
        s.open &&
        close <= s.open.stopPrice
      ) {
        s.open.stopCloseConfirmed = true;
      }
      // No key bar / pending signal any more (removed
      // 2026-12-19): B entry is only the tick cross up through
      // the daily MAXMA, judged below on every flat tick.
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
    s.cur5Prev60ClosePrice = null;
    s.cur5Prev60OpenPrice = null;
    s.cur5Prev60LowPrice = null;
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

  // 60m bucket rollover: A組's entry level for the new bucket is
  // the previous completed 60m bar's close (last tick price).
  // Empty buckets in between are skipped, matching the chart's
  // adjacent previous bars_60m row. B組 entry reads no 60m level.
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
    // "60m" MAXMA variant only: the bucket just completed
    // joins the completed 60m closes (its close = last tick
    // price), so the new bucket's entry threshold reads only
    // closes before it and stays fixed within it. Empty
    // buckets never reach here (no ticks, no rollover), so
    // they are skipped like the entry level's adjacent bars.
    if (isB && s.maxMaGate === "60m" && s.lastPriceIn60 !== null) {
      s.closes60 ??= [];
      s.closes60.push(s.lastPriceIn60);
      if (s.closes60.length > 20) {
        s.closes60.splice(0, s.closes60.length - 20);
      }
    }
    // The bucket just completed becomes the 前60K (open/low/
    // close tracked for the atrFloor variant and legacy shape);
    // A組's entry level is its close. B組 entry no longer reads
    // any 60m level (daily-MAXMA cross only).
    s.prevPrev60LowPrice = s.prev60LowPrice;
    s.prev60OpenPrice = s.cur60OpenPrice;
    s.prev60LowPrice = s.cur60LowPrice;
    s.prev60ClosePrice = s.lastPriceIn60;
    s.entryLevel = s.lastPriceIn60;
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
    s.cur5Prev60ClosePrice = s.prev60ClosePrice;
    s.cur5Prev60OpenPrice = s.prev60OpenPrice;
    s.cur5Prev60LowPrice = s.prev60LowPrice;
    s.cur5PrevPrev60LowPrice = s.prevPrev60LowPrice;
    s.cur5TrendGateOpen = null; // legacy field, no longer read
  }

  let result: "entry" | "exit" | null = exited ? "exit" : null;

  if (isB) {
    if (s.open) {
      // Track maximum tick profit; the ladder giveback exits
      // once it reaches +200 and a tick's profit shrinks to <=
      // the retained percentage for the maximum's tier (>= 200:
      // 25%, +5 points per further +100, capped at 95% from
      // >= 1600; integer arithmetic:
      // profit * 100 <= maxProfit * retainPct). The entry tick
      // itself never exits (one tick never both enters and exits;
      // profit there is 0 and maxProfit starts at 0).
      const profit = tick.price - s.open.entryPrice;
      if (profit > s.open.maxProfit) s.open.maxProfit = profit;
      if (s.exitVariant === "minMaOnly") {
        // Analysis variant: the only exit is a holding tick
        // strictly below today's daily MINMA (min of MA5/10/20
        // over the completed trading-day closes before today,
        // fixed within the day; state-triggered — a gap below
        // MINMA or a new day's MINMA jumping above the price
        // exits on the first such tick, exactly at MINMA
        // holds). No initial stop / breakeven raise / ladder.
        if (belowMinMa(s.dailyCloses ?? [], tick.price)) {
          recordExit(s, tick, "stop");
          result = "exit";
        }
      } else
      // "closeConfirm" stop variant: a completed 5m close <= the
      // stop price already confirmed the exit; this tick (the
      // next bar's first) fills it whatever its price, ahead of
      // the breakeven raise and the giveback check.
      if (s.open.stopCloseConfirmed) {
        recordExit(s, tick, "stop");
        result = "exit";
      } else {
      // Stop raise (breakeven): profit reaching +100 (analysis
      // variants: +50 / +150) lifts the initial stop to the
      // entry price itself (exactly at the trigger raises,
      // when the entry price is higher than the initial stop;
      // an initial stop already at entry is unchanged). The
      // raising tick itself is far above the stop. The ladder
      // giveback take-profit arms at max profit +200 (analysis
      // variants: +100 / +150) with its level >= entry + 50
      // (early100: >= entry + 25, armed by the same +100 tick
      // that raises the breakeven stop), above the breakeven
      // stop, so once armed the giveback exits first;
      // breakeven stop exits happen when the max profit
      // reached the raise trigger but not the ladder start
      // and price falls back to the entry price.
      if (
        profit >= (s.breakevenTrigger ?? 100) &&
        s.open.stopPrice < s.open.entryPrice
      ) {
        s.open.stopPrice = s.open.entryPrice;
        s.stopRaises++;
      }
      // "closeConfirm" variant: intraday ticks through the stop
      // never exit; only a completed 5m close <= stop does
      // (handled above on the revealing tick).
      const stopHit =
        s.stopVariant !== "closeConfirm" && tick.price <= s.open.stopPrice;
      // Retained percentage by the current maximum's tier;
      // 0 = giveback not armed yet (maximum below the ladder
      // start: +200 baseline, +100/+150 analysis variants).
      const retainPct = bGivebackRetainPct(
        s.open.maxProfit,
        s.ladderVariant ?? "baseline",
      );
      const givebackHit =
        retainPct > 0 && profit * 100 <= s.open.maxProfit * retainPct;
      if (stopHit || givebackHit) {
        // Whichever level is higher is crossed first on the way
        // down and names the exit: the giveback level (entry +
        // retained percentage of max profit >= entry + 50 once
        // armed) vs the stop (initial stop at/below entry, the
        // entry price after the +100 breakeven raise when that
        // raised it). Ties name the stop.
        const givebackLevel =
          s.open.entryPrice + (s.open.maxProfit * retainPct) / 100;
        const reason =
          givebackHit && (!stopHit || givebackLevel > s.open.stopPrice)
            ? "takeProfitGiveback"
            : "stop";
        recordExit(s, tick, reason);
        result = "exit";
      }
      }
    } else {
      // Entry (redefined 2026-12-19, 只用 tick 上穿日K MAXMA
      // 進場）: while flat, a tick crossing up through the daily
      // MAXMA buys at that tick — previous tick <= MAXMA and
      // this tick > MAXMA, both against the MAXMA in effect
      // for this tick's trading day (max of MA5/MA10/MA20 over
      // the last completed trading-day closes before today,
      // previous trading day included, fixed within the day;
      // warm-up < 20 completed trading days means no entry).
      // No key bar / filter / average price / pending signal:
      // merely being above MAXMA never enters, and after an
      // exit re-entry needs a fresh cross. The "60m" analysis
      // variant crosses the MAXMA of the tick's own 60m bucket
      // instead (completed 60m closes before the bucket, fixed
      // within it, warm-up < 20 completed 60m bars blocks).
      // Trend-filter variants: the cross enters only when the
      // gate from completed daily closes before today is open;
      // a blocked cross enters nothing (a later fresh cross on
      // a gate-open day is needed).
      const gateCloses =
        s.maxMaGate === "60m" ? (s.closes60 ?? []) : (s.dailyCloses ?? []);
      // Entry-buffer analysis variant: cross up through
      // MAXMA + buffer instead of MAXMA itself (previous tick
      // <= MAXMA + buffer, this tick > MAXMA + buffer, same
      // fixed threshold; price - buffer > MAXMA is the exact
      // integer form). Absent buffer = 0 = baseline.
      const entryBuffer = s.entryBufferPoints ?? 0;
      const entryCross =
        s.prevPrice !== null &&
        crossUpMaxMa(gateCloses, s.prevPrice, tick.price, entryBuffer);
      if (entryCross && trendActive && !trendGateOpen(s.trendCloses ?? [], trendFilter)) {
        s.keyBarsRejectedTrendFilter =
          (s.keyBarsRejectedTrendFilter ?? 0) + 1;
      } else if (entryCross) {
        // Fill = this tick. The same tick never exits, even
        // when the initial stop equals the entry price; the
        // first later holding tick at/below it exits. The most
        // recent confirmed bottom fractal must have confirmed
        // strictly before the entry bucket — one confirming on
        // the bar just completed counts, one confirming on/after
        // the entry bar does not (it is not in the ring yet, and
        // the bucket check also keeps an out-of-order entry tick
        // from using a confirmation after its own bucket). Its
        // low is the initial stop when at/below this entry
        // tick's price (equality keeps the fractal low); when
        // strictly above the entry price, use the entry 5m
        // bar's own low formed up to and including the entry
        // tick instead and count it. With no confirmed bottom
        // yet, also fall back to the entry bar's formed low,
        // counted separately. (An out-of-order entry tick whose
        // bar already completed reads that bar's full low from
        // recentBarLows; unknown bars fall back to the entry
        // price itself.)
        let fractalLow: number | null = null;
        for (let i = s.bottomFractalStops.length - 1; i >= 0; i--) {
          const f = s.bottomFractalStops[i];
          if (f && f.confirmBucketS < tick.bucketS5) {
            fractalLow = f.price;
            break;
          }
        }
        let entryBarLow = tick.price;
        if (tick.bucketS5 === s.cur5BucketS && s.cur5Low !== null) {
          entryBarLow = Math.min(s.cur5Low, tick.price);
        } else {
          for (let i = (s.recentBarLows?.length ?? 0) - 1; i >= 0; i--) {
            const b = s.recentBarLows?.[i];
            if (b && b.bucketS === tick.bucketS5) {
              entryBarLow = Math.min(b.low, tick.price);
              break;
            }
          }
        }
        let initialStop: number;
        if (fractalLow === null) {
          initialStop = entryBarLow;
          s.initialStopFallbackEntries++;
        } else if (fractalLow > tick.price) {
          initialStop = entryBarLow;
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
          case "floor50":
            initialStop = Math.min(initialStop, tick.price - 50);
            break;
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
          levelAtEntry:
            (maxMaValue(gateCloses) ?? tick.price - entryBuffer) +
            entryBuffer,
          keyClosePrice: null,
          entryAvgPrice: null,
          entryBucketS: tick.bucketS5,
          barsHeld: 0,
          maxProfit: 0,
        };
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
      entryAvgPrice: null,
      entryBucketS: tick.bucketS5,
      barsHeld: 0,
      maxProfit: 0,
    };
    s.entries++;
    if (s.bars5Completed < 20) s.entriesBeforeWarmup++;
    result = "entry";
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
  /** Legacy key-bar signal counter; always 0 now. */
  signalsArmed: number;
  /** Legacy: pre-entry cancellation removed 2026-12-19, always 0. */
  signalsCancelled: number;
  /** Legacy MAXMA-gate blocked-cross counter; always 0 now. */
  entryCrossBlockedMaxMa: number;
  /** Legacy pending-replacement counter; always 0 now. */
  signalsReplaced: number;
  /** Legacy average-price counters; always 0 now. */
  avgEntrySignalsArmed: number;
  avgPriceEntries: number;
  /** Legacy entry-filter rejection counter; always 0 now. */
  keyBarsRejectedPrev60Filter: number;
  /** Legacy pending signal; always null now. */
  pendingSignal: DashedCrossPendingSignal | null;
  /** B組 stop raises (profit +100 -> entry price, breakeven) / breakeven exits at the raised stop. */
  stopRaises: number;
  raisedStopExits: number;
  raisedStopGross: number;
  /**
   * B組 initial stop = most recent confirmed bottom fractal low
   * before the entry bar when at/below the entry price,
   * otherwise the entry bar low (also when none has confirmed
   * yet): average distance (entry price - actual initial stop)
   * over entries, its min/max, how many entries had the initial
   * stop at/above the entry price (only equality possible), how
   * many used the no-fractal fallback, and how many used the
   * entry bar low because the fractal low was above entry. A組：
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
    entryCrossBlockedMaxMa: s.entryCrossBlockedMaxMa ?? 0,
    signalsReplaced: s.signalsReplaced ?? 0,
    avgEntrySignalsArmed: s.avgEntrySignalsArmed ?? 0,
    avgPriceEntries: s.avgPriceEntries ?? 0,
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
