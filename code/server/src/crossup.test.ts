// Synthetic-data unit tests for the read-only cross-up statistics
// (crossup.ts): signal / true & forced breakdown / session splitting,
// the exit-close gain variant, percentile and correlation helpers.
// Run: bun test server/src/crossup.test.ts
import { describe, expect, test } from "bun:test";
import {
binShares,
classifyFilter60mBand,
classifyPrev60mZone,
computeCrossUpDuration60mStats,
computeCrossUpStats,
computeNextBarBreak60mStats,
computeStrategy60mMa10ExitCloseStopStats,
computeStrategy60mMa10ExitRobustness,
computeStrategy60mMa10ExitStats,
computeStrategy60mMa10ExitVariantsStats,
computeStrategy60mMa10ExitPointsStats,
computeStrategy60mMa10ExitNightOnlyRobustness,
computeCapitalComparisonStats,
computeDailyExitSweepStats,
computePrev60mLowerWickSupportStats,
computeStrategy1dLongShortStats,
computeStrategy1dMa10ExitStats,
formatTaipei,
maxMaSeries,
minMaSeries,
pearson,
percentileType7,
prev60mDistanceBinIndex,
sessionKeyOf,
spearman,
type CrossUpBar,
} from "./crossup";

// Bars from [close, high] pairs, 5 minutes apart from a fixed start
// (2026-01-05 09:00 Asia/Taipei = 01:00 UTC), all in one day session.
// Open/low default to the close (only the trailing-exit tests below
// specify full OHLC).
const T0 = Date.UTC(2026, 0, 5, 1, 0, 0);
function bars(pairs: [number, number][]): CrossUpBar[] {
  return pairs.map(([c, h], i) => ({ ts: T0 + i * 5 * 60000, o: c, h, l: c, c }));
}

/** Bars from [open, high, low, close] quadruples, same start/session. */
function ohlcBars(specs: [number, number, number, number][]): CrossUpBar[] {
  return specs.map(([o, h, l, c], i) => ({ ts: T0 + i * 5 * 60000, o, h, l, c }));
}
const flatOhlc = (n: number): [number, number, number, number][] =>
  Array.from({ length: n }, () => [100, 100, 100, 100] as [number, number, number, number]);
/**
 * 19 flat 100 bars then a 99 close: the next bar closing at 101 is a
 * signal (MAXMA 100, previous close 99 < 99.95), entry price 101.
 */
const signalWarmup: [number, number, number, number][] = [
  ...flatOhlc(19),
  [99, 99, 99, 99],
];
const flat = (n: number, c = 100, h = 100): [number, number][] =>
  Array.from({ length: n }, () => [c, h] as [number, number]);

/** Epoch ms for a Taipei wall-clock "YYYY-MM-DD HH:mm". */
function taipeiTs(s: string): number {
  const [date = "", time = ""] = s.split(" ");
  const [y = 1970, mo = 1, d = 1] = date.split("-").map(Number);
  const [hh = 0, mm = 0] = time.split(":").map(Number);
  return Date.UTC(y, mo - 1, d, hh, mm) - 8 * 3600000;
}

/** Bars from ["YYYY-MM-DD HH:mm" Taipei, close, high] triples. */
function barsAt(specs: [string, number, number][]): CrossUpBar[] {
  return specs.map(([t, c, h]) => ({ ts: taipeiTs(t), o: c, h, l: c, c }));
}

/** Bars from ["YYYY-MM-DD HH:mm" Taipei, open, high, low, close]. */
function barsAtOhlc(
  specs: [string, number, number, number, number][],
): CrossUpBar[] {
  return specs.map(([t, o, h, l, c]) => ({ ts: taipeiTs(t), o, h, l, c }));
}

/**
 * 19 flat closes of 100 in the 2026-01-05 day session (09:00-10:30).
 * Followed by a 99 close (MAXMA 99.95, close below) and a 101 close
 * (MAXMA 100), the 101 bar is a signal wherever it is placed, as long
 * as the 99 bar is in the same session.
 */
const warmup19: [string, number, number][] = Array.from({ length: 19 }, (_, i) => {
  const minute = 9 * 60 + i * 5;
  const hh = String(Math.floor(minute / 60)).padStart(2, "0");
  const mm = String(minute % 60).padStart(2, "0");
  return [`2026-01-05 ${hh}:${mm}`, 100, 100] as [string, number, number];
});

const warmup19Ohlc: [string, number, number, number, number][] = warmup19.map(
  ([t]) => [t, 100, 100, 100, 100] as [string, number, number, number, number],
);

describe("MAXMA warm-up and signal definition", () => {
  test("MAXMA first defined at index 19; earliest signal is index 20", () => {
    // 19 flat closes, then 99: MAXMA[19] = max(99.8, 99.9, 99.95).
    const closes = [...Array(19).fill(100), 99, 101];
    const maxMa = maxMaSeries(closes);
    expect(maxMa[18]).toBeNull();
    expect(maxMa[19]).toBeCloseTo(99.95, 10);
    // Bar 20: MA5 = MA10 = MA20 = 100, close 101 > 100 and previous
    // close 99 < MAXMA[19] 99.95 -> signal. It is the session's (and
    // the data's) last bar, so it is force-broken with duration 1,
    // range gain 0 and exit-close gain 0.
    const stats = computeCrossUpStats(bars(closes.map((c) => [c, c] as [number, number])));
    expect(stats.signals).toBe(1);
    expect(stats.completedCount).toBe(1);
    expect(stats.trueBreakdowns).toBe(0);
    expect(stats.forcedBreakdowns).toBe(1);
    expect(stats.censored).toBe(0);
    expect(stats.durationBars.median).toBe(1);
    expect(stats.gainPct.median).toBe(0);
    expect(stats.exitCloseGainPct.median).toBe(0);
    // Without bar 20 there is no signal: bar 19's previous MAXMA is
    // still warming up, and close 99 is not above MAXMA anyway.
    const truncated = computeCrossUpStats(
      bars(closes.slice(0, 20).map((c) => [c, c] as [number, number])),
    );
    expect(truncated.signals).toBe(0);
    expect(truncated.excludedCrossSessionSignals).toBe(0);
  });

  test("previous close equal to previous MAXMA is not a signal (strict <)", () => {
    // 20 flat closes (MAXMA[19] = 100, close = 100), then 101:
    // close > MAXMA[20] = 100.2 but previous close 100 is not
    // strictly below MAXMA[19] = 100, so no signal.
    const stats = computeCrossUpStats(bars([...flat(20), [101, 101], [90, 103]]));
    expect(stats.signals).toBe(0);
    expect(stats.completedCount).toBe(0);
    expect(stats.excludedCrossSessionSignals).toBe(0);
  });
});

describe("signal / break episodes in one session", () => {
  // Hand-computed sequence (closes; MAXMA = max of MA5/10/20), all in
  // the 2026-01-05 day session:
  // idx0-18: 100 flat. idx19: 99 (MAXMA 99.95, close below).
  // idx20: 101, high 103 (MAXMA 100) -> signal 1.
  // idx21: 100, high 104 (MAXMA 100) -> close == MAXMA, NOT a break.
  // idx22: 99, high 105 (MAXMA 99.95) -> true break. Duration 2,
  //   range high over idx20-21 = 104, gain = (104/101-1)*100;
  //   exit-close gain = (99/101-1)*100 (negative).
  // idx23: 102, high 102 (MAXMA 100.2, prev close 99 < 99.95)
  //   -> signal 2. idx24: 90, high 103 (MAXMA 99.55) -> true break.
  //   Duration 1, range high 102, gain 0%; exit-close (90/102-1)*100.
  // idx25: 102, high 106 (MAXMA 99.65, prev close 90 < 99.55)
  //   -> signal 3 on the session's last bar: forced break, duration
  //   1, range high 106, gain (106/102-1)*100; exit-close gain 0
  //   (session last close = signal close).
  const seq = bars([
    ...flat(19),
    [99, 99],
    [101, 103],
    [100, 104],
    [99, 105],
    [102, 102],
    [90, 103],
    [102, 106],
  ]);
  const stats = computeCrossUpStats(seq);
  const g1 = (104 / 101 - 1) * 100;
  const g3 = (106 / 102 - 1) * 100;

  test("counts: 3 signals, 2 true + 1 forced, 0 censored; coverage", () => {
    expect(stats.coverage.barCount).toBe(26);
    expect(stats.coverage.firstBar?.epochSec).toBe(T0 / 1000);
    expect(stats.coverage.firstBar?.taipei).toBe("2026-01-05 09:00:00 Asia/Taipei");
    expect(stats.coverage.lastBar?.epochSec).toBe(T0 / 1000 + 25 * 300);
    expect(stats.coverage.lastBar?.taipei).toBe("2026-01-05 11:05:00 Asia/Taipei");
    expect(stats.signals).toBe(3);
    expect(stats.completedCount).toBe(3);
    expect(stats.trueBreakdowns).toBe(2);
    expect(stats.forcedBreakdowns).toBe(1);
    expect(stats.excludedCrossSessionSignals).toBe(0);
    expect(stats.censored).toBe(0);
    expect(stats.sessionValidation.sessionCount).toBe(1);
    expect(stats.sessionValidation.daySessionCount).toBe(1);
    expect(stats.sessionValidation.barsPerSession).toEqual({
      min: 26,
      median: 26,
      max: 26,
    });
    expect(stats.specificEvent.found).toBe(false);
    expect(stats.specificEvent.occurrences).toBe(0);
  });

  test("duration distribution (type-7 percentiles) and bins", () => {
    // Durations [2, 1, 1] sorted [1, 1, 2].
    expect(stats.durationBars.mean).toBeCloseTo(4 / 3, 10);
    expect(stats.durationBars.median).toBe(1);
    expect(stats.durationBars.p25).toBe(1);
    expect(stats.durationBars.p75).toBe(1.5);
    expect(stats.durationBars.p90).toBeCloseTo(1.8, 10);
    expect(stats.durationBars.max).toBe(2);
    const byLabel = new Map(stats.durationBars.bins.map((b) => [b.label, b]));
    expect(stats.durationBars.bins.map((b) => b.label)).toEqual([
      "1", "2", "3", "4", "5", "6-10", "11-20", "21-50", "51-100", ">100",
    ]);
    expect(byLabel.get("1")?.count).toBe(2);
    expect(byLabel.get("1")?.share).toBeCloseTo(2 / 3, 10);
    expect(byLabel.get("2")).toMatchObject({ count: 1 });
    expect(byLabel.get(">100")).toMatchObject({ count: 0, share: 0 });
  });

  test("range-high gain distribution, bins and threshold shares", () => {
    // Gains [g1, 0, g3] sorted [0, g1, g3].
    expect(stats.gainPct.mean).toBeCloseTo((g1 + g3) / 3, 10);
    expect(stats.gainPct.median).toBeCloseTo(g1, 10);
    expect(stats.gainPct.p25).toBeCloseTo(g1 / 2, 10);
    expect(stats.gainPct.p75).toBeCloseTo((g1 + g3) / 2, 10);
    expect(stats.gainPct.p90).toBeCloseTo(g1 + 0.8 * (g3 - g1), 10);
    expect(stats.gainPct.p95).toBeCloseTo(g1 + 0.9 * (g3 - g1), 10);
    expect(stats.gainPct.max).toBeCloseTo(g3, 10);
    const byLabel = new Map(stats.gainPct.bins.map((b) => [b.label, b]));
    expect(stats.gainPct.bins.map((b) => b.label)).toEqual([
      "<0.1", "0.1-0.2", "0.2-0.3", "0.3-0.5", "0.5-1", "1-2", ">2",
    ]);
    expect(byLabel.get("<0.1")?.count).toBe(1);
    expect(byLabel.get(">2")?.count).toBe(2);
    expect(stats.gainPct.atLeast0_5Pct.count).toBe(2);
    expect(stats.gainPct.atLeast0_5Pct.share).toBeCloseTo(2 / 3, 10);
    expect(stats.gainPct.atLeast1Pct.count).toBe(2);
  });

  test("duration-bin gains and correlations", () => {
    const byLabel = new Map(stats.durationGainBins.map((b) => [b.label, b]));
    expect(stats.durationGainBins.map((b) => b.label)).toEqual([
      "1", "2-3", "4-5", "6-10", "11-20", ">20",
    ]);
    // Duration 1: gains [0, g3]; duration 2-3: [g1].
    expect(byLabel.get("1")?.count).toBe(2);
    expect(byLabel.get("1")?.gainPctMedian).toBeCloseTo(g3 / 2, 10);
    expect(byLabel.get("1")?.gainPctMean).toBeCloseTo(g3 / 2, 10);
    expect(byLabel.get("2-3")?.count).toBe(1);
    expect(byLabel.get("2-3")?.gainPctMedian).toBeCloseTo(g1, 10);
    expect(byLabel.get(">20")).toMatchObject({ count: 0, gainPctMedian: null, gainPctMean: null });
    // Durations [2,1,1] vs gains [g1,0,g3]: Spearman ranks
    // [3,1.5,1.5] vs [2,1,3] are uncorrelated.
    expect(stats.correlation.spearman).toBeCloseTo(0, 10);
    expect(stats.correlation.pearson).toBeCloseTo(0.28492829881747167, 10);
  });

  test("exit-close gain variant over the same events", () => {
    const e1 = (99 / 101 - 1) * 100;
    const e2 = (90 / 102 - 1) * 100;
    const exit = stats.exitCloseGainPct;
    // Exit gains [e1, e2, 0] sorted [e2, e1, 0].
    expect(exit.mean).toBeCloseTo((e1 + e2) / 3, 10);
    expect(exit.median).toBeCloseTo(e1, 10);
    expect(exit.p10).toBeCloseTo(e2 + 0.2 * (e1 - e2), 10);
    expect(exit.p25).toBeCloseTo((e2 + e1) / 2, 10);
    expect(exit.p75).toBeCloseTo(e1 / 2, 10);
    expect(exit.p90).toBeCloseTo(e1 + 0.8 * (0 - e1), 10);
    expect(exit.p95).toBeCloseTo(e1 + 0.9 * (0 - e1), 10);
    expect(exit.min).toBeCloseTo(e2, 10);
    expect(exit.max).toBe(0);
    expect(exit.positive).toMatchObject({ count: 0, share: 0 });
    expect(exit.zero.count).toBe(1);
    expect(exit.zero.share).toBeCloseTo(1 / 3, 10);
    expect(exit.negative.count).toBe(2);
    expect(exit.negative.share).toBeCloseTo(2 / 3, 10);
    const byLabel = new Map(exit.bins.map((b) => [b.label, b]));
    expect(exit.bins.map((b) => b.label)).toEqual([
      "<-0.5", "-0.5~-0.3", "-0.3~-0.2", "-0.2~-0.1", "-0.1~0",
      "0~0.1", "0.1~0.2", "0.2~0.3", "0.3~0.5", "0.5~1", ">1",
    ]);
    expect(byLabel.get("<-0.5")?.count).toBe(2);
    // Exactly 0 falls in the 0~0.1 bin.
    expect(byLabel.get("0~0.1")?.count).toBe(1);
    expect(exit.atLeast0_5Pct).toMatchObject({ count: 0, share: 0 });
    const dur = new Map(exit.durationBins.map((b) => [b.label, b]));
    expect(dur.get("1")?.count).toBe(2);
    expect(dur.get("1")?.gainPctMedian).toBeCloseTo(e2 / 2, 10);
    expect(dur.get("1")?.positive).toMatchObject({ count: 0, share: 0 });
    expect(dur.get("2-3")?.gainPctMedian).toBeCloseTo(e1, 10);
    expect(exit.byEndKind.trueBreakdown.count).toBe(2);
    expect(exit.byEndKind.trueBreakdown.gainPctMedian).toBeCloseTo((e1 + e2) / 2, 10);
    expect(exit.byEndKind.trueBreakdown.gainPctMean).toBeCloseTo((e1 + e2) / 2, 10);
    expect(exit.byEndKind.trueBreakdown.positive.count).toBe(0);
    expect(exit.byEndKind.forcedBreakdown.count).toBe(1);
    expect(exit.byEndKind.forcedBreakdown.gainPctMedian).toBe(0);
    expect(exit.byEndKind.forcedBreakdown.positive.count).toBe(0);
    expect(exit.specificEvent.isSignal).toBe(false);
    expect(exit.specificEvent.gainPct).toBeNull();
  });

  test("midnight-split sensitivity matches main within one day session", () => {
    const split = stats.sensitivity.midnightSplit;
    expect(split.signals).toBe(3);
    expect(split.trueBreakdowns).toBe(2);
    expect(split.forcedBreakdowns).toBe(1);
    expect(split.excludedCrossSessionSignals).toBe(0);
    expect(split.censored).toBe(0);
    expect(split.durationBarsMedian).toBe(1);
    expect(split.durationBarsMean).toBeCloseTo(4 / 3, 10);
    expect(split.gainPctMedian).toBeCloseTo(g1, 10);
  });

  test("extremes carry signal/end times and end kind", () => {
    const maxDuration = stats.extremes.maxDuration;
    expect(maxDuration?.signalIndex).toBe(20);
    expect(maxDuration?.signalTime.taipei).toBe("2026-01-05 10:40:00 Asia/Taipei");
    expect(maxDuration?.signalClose).toBe(101);
    expect(maxDuration?.endKind).toBe("trueBreakdown");
    expect(maxDuration?.endTime?.taipei).toBe("2026-01-05 10:50:00 Asia/Taipei");
    expect(maxDuration?.rangeEndTime.taipei).toBe("2026-01-05 10:45:00 Asia/Taipei");
    expect(maxDuration?.durationBars).toBe(2);
    expect(maxDuration?.rangeHigh).toBe(104);
    expect(maxDuration?.gainPct).toBeCloseTo(g1, 10);
    // Max gain is the forced signal on the last bar: no next session,
    // so the virtual break bar does not exist (endTime null).
    const maxGain = stats.extremes.maxGainPct;
    expect(maxGain?.signalIndex).toBe(25);
    expect(maxGain?.endKind).toBe("forcedBreakdown");
    expect(maxGain?.endTime).toBeNull();
    expect(maxGain?.rangeEndTime.taipei).toBe("2026-01-05 11:05:00 Asia/Taipei");
    expect(maxGain?.durationBars).toBe(1);
    expect(maxGain?.gainPct).toBeCloseTo(g3, 10);
  });

  test("input bars are not mutated (read-only computation)", () => {
    const snapshot = JSON.stringify(seq);
    computeCrossUpStats(seq);
    expect(JSON.stringify(seq)).toBe(snapshot);
  });
});

describe("session-forced breakdowns", () => {
  test("day-session tail: signal on the last bar is forced, duration 1", () => {
    const stats = computeCrossUpStats(
      barsAt([
        ...warmup19,
        ["2026-01-05 13:35", 99, 99],
        ["2026-01-05 13:40", 101, 103], // signal, day session last bar
        ["2026-01-05 15:00", 90, 200], // night session; high excluded
      ]),
    );
    expect(stats.signals).toBe(1);
    expect(stats.trueBreakdowns).toBe(0);
    expect(stats.forcedBreakdowns).toBe(1);
    expect(stats.excludedCrossSessionSignals).toBe(0);
    expect(stats.censored).toBe(0);
    expect(stats.durationBars.median).toBe(1);
    expect(stats.gainPct.median).toBeCloseTo((103 / 101 - 1) * 100, 10);
    // Signal on the session's last bar: exit-close gain is exactly 0.
    expect(stats.exitCloseGainPct.median).toBe(0);
    expect(stats.exitCloseGainPct.zero.count).toBe(1);
    const extreme = stats.extremes.maxDuration;
    expect(extreme?.endKind).toBe("forcedBreakdown");
    expect(extreme?.endTime?.taipei).toBe("2026-01-05 15:00:00 Asia/Taipei");
    expect(extreme?.rangeEndTime.taipei).toBe("2026-01-05 13:40:00 Asia/Taipei");
    expect(stats.sessionValidation.sessionCount).toBe(2);
    expect(stats.sessionValidation.daySessionCount).toBe(1);
    expect(stats.sessionValidation.nightSessionCount).toBe(1);
  });

  test("night session is not cut at midnight; true break after 00:00", () => {
    const stats = computeCrossUpStats(
      barsAt([
        ...warmup19,
        ["2026-01-05 23:50", 99, 99],
        ["2026-01-05 23:55", 101, 103], // signal
        ["2026-01-06 00:00", 100, 104], // close == MAXMA, not a break
        ["2026-01-06 00:05", 99, 105], // true break
      ]),
    );
    expect(stats.signals).toBe(1);
    expect(stats.trueBreakdowns).toBe(1);
    expect(stats.forcedBreakdowns).toBe(0);
    expect(stats.durationBars.median).toBe(2);
    expect(stats.gainPct.median).toBeCloseTo((104 / 101 - 1) * 100, 10);
    // True breakdown exit-close gain uses the break bar's close.
    expect(stats.exitCloseGainPct.median).toBeCloseTo((99 / 101 - 1) * 100, 10);
    expect(stats.extremes.maxDuration?.endTime?.taipei).toBe(
      "2026-01-06 00:05:00 Asia/Taipei",
    );
    // Sensitivity: cutting at midnight forces this signal at 23:55.
    const split = stats.sensitivity.midnightSplit;
    expect(split.signals).toBe(1);
    expect(split.trueBreakdowns).toBe(0);
    expect(split.forcedBreakdowns).toBe(1);
    expect(split.durationBarsMedian).toBe(1);
    expect(split.durationBarsMean).toBe(1);
    expect(split.gainPctMedian).toBeCloseTo((103 / 101 - 1) * 100, 10);
  });

  test("night-session tail (early morning): forced at 04:55", () => {
    const stats = computeCrossUpStats(
      barsAt([
        ...warmup19,
        ["2026-01-06 04:45", 99, 99],
        ["2026-01-06 04:50", 101, 103], // signal
        ["2026-01-06 04:55", 102, 104], // night session last bar
        ["2026-01-06 08:45", 90, 200], // day session; excluded
      ]),
    );
    expect(stats.signals).toBe(1);
    expect(stats.trueBreakdowns).toBe(0);
    expect(stats.forcedBreakdowns).toBe(1);
    expect(stats.durationBars.median).toBe(2);
    expect(stats.gainPct.median).toBeCloseTo((104 / 101 - 1) * 100, 10);
    // Forced exit uses the session's last close (102), not the next
    // session's first close (90).
    expect(stats.exitCloseGainPct.median).toBeCloseTo((102 / 101 - 1) * 100, 10);
    expect(stats.exitCloseGainPct.byEndKind.forcedBreakdown.positive.count).toBe(1);
    const extreme = stats.extremes.maxDuration;
    expect(extreme?.endKind).toBe("forcedBreakdown");
    expect(extreme?.endTime?.taipei).toBe("2026-01-06 08:45:00 Asia/Taipei");
    expect(extreme?.rangeEndTime.taipei).toBe("2026-01-06 04:55:00 Asia/Taipei");
  });

  test("session first bar cannot signal; counted as excluded", () => {
    const stats = computeCrossUpStats(
      barsAt([
        ...warmup19,
        ["2026-01-05 13:40", 99, 99], // day session last bar, below MAXMA
        ["2026-01-05 15:00", 101, 103], // night first bar: price signal
        ["2026-01-05 15:05", 90, 90],
      ]),
    );
    expect(stats.signals).toBe(0);
    expect(stats.completedCount).toBe(0);
    expect(stats.excludedCrossSessionSignals).toBe(1);
    expect(stats.durationBars.mean).toBeNull();
    expect(stats.exitCloseGainPct.mean).toBeNull();
    expect(stats.exitCloseGainPct.positive).toMatchObject({ count: 0, share: 0 });
  });

  test("true breakdown inside the session wins over the forced end", () => {
    const stats = computeCrossUpStats(
      barsAt([
        ...warmup19,
        ["2026-01-05 10:35", 99, 99],
        ["2026-01-05 10:40", 101, 103], // signal
        ["2026-01-05 10:45", 90, 104], // true break, next bar
        ["2026-01-05 15:00", 102, 200], // night first bar: excluded
      ]),
    );
    expect(stats.signals).toBe(1);
    expect(stats.trueBreakdowns).toBe(1);
    expect(stats.forcedBreakdowns).toBe(0);
    expect(stats.excludedCrossSessionSignals).toBe(1);
    expect(stats.durationBars.median).toBe(1);
    expect(stats.gainPct.median).toBeCloseTo((103 / 101 - 1) * 100, 10);
    expect(stats.exitCloseGainPct.median).toBeCloseTo((90 / 101 - 1) * 100, 10);
    const extreme = stats.extremes.maxDuration;
    expect(extreme?.endKind).toBe("trueBreakdown");
    expect(extreme?.endTime?.taipei).toBe("2026-01-05 10:45:00 Asia/Taipei");
  });

  test("specific event 2025-04-10 01:10 reported in both variants", () => {
    const warmup: [string, number, number][] = Array.from({ length: 19 }, (_, i) => {
      const minute = 15 * 60 + i * 5;
      const hh = String(Math.floor(minute / 60)).padStart(2, "0");
      const mm = String(minute % 60).padStart(2, "0");
      return [`2025-04-09 ${hh}:${mm}`, 100, 100] as [string, number, number];
    });
    const stats = computeCrossUpStats(
      barsAt([
        ...warmup,
        ["2025-04-10 01:05", 99, 99],
        ["2025-04-10 01:10", 101, 103], // the requested signal bar
        ["2025-04-10 01:15", 90, 90], // true break
      ]),
    );
    const ev = stats.specificEvent;
    expect(ev.requestedTime).toBe("2025-04-10 01:10:00 Asia/Taipei");
    expect(ev.occurrences).toBe(1);
    expect(ev.found).toBe(true);
    expect(ev.isSignal).toBe(true);
    expect(ev.reason).toBeNull();
    expect(ev.signalClose).toBe(101);
    expect(ev.durationBars).toBe(1);
    expect(ev.gainPct).toBeCloseTo((103 / 101 - 1) * 100, 10);
    expect(ev.exitCloseGainPct).toBeCloseTo((90 / 101 - 1) * 100, 10);
    expect(ev.endKind).toBe("trueBreakdown");
    expect(ev.endTime?.taipei).toBe("2025-04-10 01:15:00 Asia/Taipei");
    expect(stats.exitCloseGainPct.specificEvent.isSignal).toBe(true);
    expect(stats.exitCloseGainPct.specificEvent.gainPct).toBeCloseTo(
      (90 / 101 - 1) * 100,
      10,
    );
    expect(stats.exitCloseGainPct.specificEvent.endKind).toBe("trueBreakdown");
  });
});

describe("session classification and validation", () => {
  test("session keys: day, night evening/morning, anomalies", () => {
    expect(sessionKeyOf(taipeiTs("2026-01-05 08:45"))).toEqual({
      key: "D2026-01-05",
      kind: "day",
    });
    expect(sessionKeyOf(taipeiTs("2026-01-05 13:40")).kind).toBe("day");
    expect(sessionKeyOf(taipeiTs("2026-01-05 15:00"))).toEqual({
      key: "N2026-01-05",
      kind: "night",
    });
    expect(sessionKeyOf(taipeiTs("2026-01-05 23:55")).key).toBe("N2026-01-05");
    // Early morning belongs to the previous evening's night session.
    expect(sessionKeyOf(taipeiTs("2026-01-06 00:00")).key).toBe("N2026-01-05");
    expect(sessionKeyOf(taipeiTs("2026-01-06 04:55")).key).toBe("N2026-01-05");
    // Midnight-split variant separates evening and morning.
    expect(sessionKeyOf(taipeiTs("2026-01-05 23:55"), true).key).toBe("NE2026-01-05");
    expect(sessionKeyOf(taipeiTs("2026-01-06 00:00"), true).key).toBe("NM2026-01-06");
    for (const t of ["05:00", "06:00", "08:40", "13:45", "14:55"]) {
      expect(sessionKeyOf(taipeiTs(`2026-01-05 ${t}`)).kind).toBe("anomaly");
    }
  });

  test("validation counts sessions, sizes, anomalies, duplicate copies", () => {
    const night: [string, number, number][] = [
      ["2026-01-05 15:00", 100, 100],
      ["2026-01-05 23:55", 100, 100],
      ["2026-01-06 00:00", 100, 100],
      ["2026-01-06 04:55", 100, 100],
    ];
    const stats = computeCrossUpStats(
      barsAt([
        ["2026-01-05 08:45", 100, 100],
        ["2026-01-05 08:50", 100, 100],
        ...night,
        ...night, // same night session stored again (time goes back)
        ["2026-01-06 06:00", 100, 100], // anomaly window
        ["2026-01-06 08:45", 100, 100],
      ]),
    );
    const v = stats.sessionValidation;
    expect(v.sessionCount).toBe(5);
    expect(v.daySessionCount).toBe(2);
    expect(v.nightSessionCount).toBe(2);
    expect(v.anomalySessionCount).toBe(1);
    // Session sizes [2, 4, 4, 1, 1].
    expect(v.barsPerSession).toEqual({ min: 1, median: 2, max: 4 });
    expect(v.dayBarsPerSession).toEqual({ min: 1, median: 1.5, max: 2 });
    expect(v.nightBarsPerSession).toEqual({ min: 4, median: 4, max: 4 });
    expect(v.anomalyBarCount).toBe(1);
    expect(v.anomalyTimeRange?.first.taipei).toBe("2026-01-06 06:00:00 Asia/Taipei");
    expect(v.anomalyTimeRange?.last.taipei).toBe("2026-01-06 06:00:00 Asia/Taipei");
    expect(v.duplicateSessionCopies).toBe(1);
  });
});

describe("empty and degenerate inputs", () => {
  test("no bars: zero counts, null statistics, empty bins", () => {
    const stats = computeCrossUpStats([]);
    expect(stats.coverage).toEqual({ barCount: 0, firstBar: null, lastBar: null });
    expect(stats.signals).toBe(0);
    expect(stats.completedCount).toBe(0);
    expect(stats.trueBreakdowns).toBe(0);
    expect(stats.forcedBreakdowns).toBe(0);
    expect(stats.excludedCrossSessionSignals).toBe(0);
    expect(stats.censored).toBe(0);
    expect(stats.durationBars.mean).toBeNull();
    expect(stats.durationBars.max).toBeNull();
    expect(stats.gainPct.median).toBeNull();
    expect(stats.gainPct.atLeast0_5Pct).toEqual({ count: 0, share: 0, sharePct: 0 });
    expect(stats.exitCloseGainPct.mean).toBeNull();
    expect(stats.exitCloseGainPct.min).toBeNull();
    expect(stats.exitCloseGainPct.positive).toEqual({ count: 0, share: 0, sharePct: 0 });
    expect(stats.exitCloseGainPct.byEndKind.trueBreakdown.count).toBe(0);
    expect(stats.correlation).toEqual({ pearson: null, spearman: null });
    expect(stats.extremes).toEqual({ maxDuration: null, maxGainPct: null });
    expect(stats.durationBars.bins.every((b) => b.count === 0 && b.share === 0)).toBe(true);
    expect(stats.sessionValidation.sessionCount).toBe(0);
    expect(stats.sessionValidation.barsPerSession).toEqual({
      min: null,
      median: null,
      max: null,
    });
    expect(stats.sessionValidation.anomalyTimeRange).toBeNull();
    expect(stats.specificEvent.found).toBe(false);
    expect(stats.sensitivity.midnightSplit.signals).toBe(0);
    expect(stats.indicatorSegmentBehavior).toContain("16");
  });

  test("flat bars never signal", () => {
    const stats = computeCrossUpStats(bars(flat(100)));
    expect(stats.signals).toBe(0);
    expect(stats.completedCount).toBe(0);
  });
});

describe("percentile / binning / correlation helpers", () => {
  test("type-7 percentile interpolates linearly", () => {
    const sorted = [1, 2, 3, 4];
    expect(percentileType7(sorted, 0)).toBe(1);
    expect(percentileType7(sorted, 0.25)).toBe(1.75);
    expect(percentileType7(sorted, 0.5)).toBe(2.5);
    expect(percentileType7(sorted, 0.9)).toBeCloseTo(3.7, 10);
    expect(percentileType7(sorted, 1)).toBe(4);
    expect(percentileType7([7], 0.95)).toBe(7);
    expect(percentileType7([], 0.5)).toBeNull();
  });

  test("bins are left-inclusive, right-exclusive", () => {
    const bins = binShares([0.05, 0.1, 0.19999, 0.2, 2, 2.5], [
      { label: "<0.1", min: -Infinity, max: 0.1 },
      { label: "0.1-0.2", min: 0.1, max: 0.2 },
      { label: "0.2-2", min: 0.2, max: 2 },
      { label: ">2", min: 2, max: Infinity },
    ]);
    expect(bins.map((b) => b.count)).toEqual([1, 2, 1, 2]);
    expect(bins[1]?.share).toBeCloseTo(2 / 6, 10);
    expect(bins[1]?.sharePct).toBeCloseTo(200 / 6, 10);
  });

  test("pearson and spearman (average ranks for ties)", () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 10);
    expect(pearson([1, 2, 3], [6, 4, 2])).toBeCloseTo(-1, 10);
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull();
    expect(pearson([1], [2])).toBeNull();
    // Monotone but nonlinear: Spearman 1, Pearson below 1.
    expect(spearman([1, 2, 3, 4], [1, 4, 9, 16])).toBeCloseTo(1, 10);
    expect(pearson([1, 2, 3, 4], [1, 4, 9, 16]) ?? 1).toBeLessThan(1);
    // Tied durations share average ranks: ranks x = [1.5, 1.5, 3],
    // y = [1, 2, 3] -> Pearson of ranks = sqrt(3)/2.
    expect(spearman([1, 1, 2], [10, 20, 30])).toBeCloseTo(Math.sqrt(3) / 2, 10);
  });

  test("Taipei formatting crosses the UTC date line correctly", () => {
    // 2026-01-05 16:30 UTC = 2026-01-06 00:30 Asia/Taipei.
    expect(formatTaipei(Date.UTC(2026, 0, 5, 16, 30, 0))).toBe(
      "2026-01-06 00:30:00 Asia/Taipei",
    );
  });
});

describe("delayed entry (hold confirmation)", () => {
  // Same hand-computed sequence as "signal / break episodes":
  // signal 1 idx20 close 101, idx21 close 100 == MAXMA (not a break),
  // idx22 close 99 true break (duration 2); signal 2 idx23 close 102,
  // idx24 close 90 true break (duration 1); signal 3 idx25 close 102
  // on the session's last bar, forced (duration 1).
  const stats = computeCrossUpStats(
    bars([
      ...flat(19),
      [99, 99],
      [101, 103],
      [100, 104],
      [99, 105],
      [102, 102],
      [90, 103],
      [102, 106],
    ]),
  );
  const delays = stats.delayedEntry.delays;

  test("d=0 reproduces exitCloseGainPct over all signals", () => {
    expect(stats.delayedEntry.originalSignals).toBe(3);
    expect(delays.map((d) => d.delayBars)).toEqual([0, 1, 2, 3, 4, 5]);
    const d0 = delays[0];
    expect(d0?.retainedCount).toBe(stats.signals);
    expect(d0?.retainedSharePct).toBe(100);
    expect(d0?.exitGainPct.mean).toBeCloseTo(stats.exitCloseGainPct.mean ?? NaN, 12);
    expect(d0?.exitGainPct.median).toBeCloseTo(stats.exitCloseGainPct.median ?? NaN, 12);
    expect(d0?.exitGainPct.p25).toBeCloseTo(stats.exitCloseGainPct.p25 ?? NaN, 12);
    expect(d0?.exitGainPct.p75).toBeCloseTo(stats.exitCloseGainPct.p75 ?? NaN, 12);
    expect(d0?.exitGainPct.positive.count).toBe(stats.exitCloseGainPct.positive.count);
    expect(d0?.exitGainPct.zero.count).toBe(stats.exitCloseGainPct.zero.count);
    expect(d0?.trueExitCount).toBe(stats.trueBreakdowns);
    expect(d0?.forcedExitCount).toBe(stats.forcedBreakdowns);
    // Signal 3 enters on the session's last bar: gain exactly 0.
    expect(d0?.entryAtSessionEndCount).toBe(1);
    // Contribution at d=0 is the plain mean (all signals retained).
    expect(d0?.contributionPerOriginalSignalPctPoints).toBeCloseTo(
      stats.exitCloseGainPct.mean ?? NaN,
      12,
    );
    // Ceilings at d=0: signal 1 max high after entry before the
    // break bar is idx21 high 104 -> (104/101-1)*100; signals 2 and
    // 3 have no post-entry bar before the break/session end -> 0.
    // (Entry-bar highs 103/102/106 and break-bar high 105 excluded.)
    expect(d0?.ceilingGainPct.median).toBe(0);
    expect(d0?.ceilingGainPct.mean).toBeCloseTo(((104 / 101 - 1) * 100) / 3, 10);
  });

  test("d=1 keeps only the signal that held (equality is not a break)", () => {
    // Signal 1 held through idx21 (close == MAXMA), so d=1 enters at
    // close 100 and exits at the idx22 break close 99: -1%.
    // Signals 2 and 3 (duration 1) are filtered out.
    const d1 = delays[1];
    expect(d1?.retainedCount).toBe(1);
    expect(d1?.retainedSharePct).toBeCloseTo(100 / 3, 10);
    expect(d1?.exitGainPct.median).toBeCloseTo(-1, 10);
    expect(d1?.exitGainPct.mean).toBeCloseTo(-1, 10);
    expect(d1?.exitGainPct.positive.count).toBe(0);
    expect(d1?.exitGainPct.atMostMinus0_5Pct.count).toBe(1);
    expect(d1?.exitGainPct.atMostMinus0_5Pct.sharePct).toBe(100);
    expect(d1?.exitGainPct.atLeast0_5Pct.count).toBe(0);
    expect(d1?.exitGainPct.sumPctPoints).toBeCloseTo(-1, 10);
    expect(d1?.contributionPerOriginalSignalPctPoints).toBeCloseTo(-1 / 3, 10);
    expect(d1?.trueExitCount).toBe(1);
    expect(d1?.forcedExitCount).toBe(0);
    expect(d1?.entryAtSessionEndCount).toBe(0);
    // Entry idx21 is the bar before the break: no ceiling range.
    expect(d1?.ceilingGainPct.median).toBe(0);
    expect(d1?.ceilingGainPct.mean).toBe(0);
  });

  test("d>=2 retains nothing when no signal held that long", () => {
    for (const d of delays.slice(2)) {
      expect(d.retainedCount).toBe(0);
      expect(d.retainedSharePct).toBe(0);
      expect(d.exitGainPct.mean).toBeNull();
      expect(d.exitGainPct.median).toBeNull();
      expect(d.exitGainPct.sumPctPoints).toBe(0);
      expect(d.contributionPerOriginalSignalPctPoints).toBe(0);
      expect(d.ceilingGainPct.median).toBeNull();
    }
  });

  test("rising run: entry price walks up, ceiling excludes entry/break highs", () => {
    // Signal idx20 close 101 (high 200), then closes 102..106 with
    // high = close, break idx26 close 90 (high 999). Duration 6, so
    // every delay 0..5 is retained; entry close is 101+d, exit 90.
    const rising = computeCrossUpStats(
      bars([
        ...flat(19),
        [99, 99],
        [101, 200],
        [102, 102],
        [103, 103],
        [104, 104],
        [105, 105],
        [106, 106],
        [90, 999],
      ]),
    );
    expect(rising.signals).toBe(1);
    const rd = rising.delayedEntry.delays;
    for (let d = 0; d <= 5; d++) {
      const row = rd[d];
      expect(row?.retainedCount).toBe(1);
      expect(row?.retainedSharePct).toBe(100);
      expect(row?.exitGainPct.median).toBeCloseTo((90 / (101 + d) - 1) * 100, 10);
      expect(row?.contributionPerOriginalSignalPctPoints).toBeCloseTo(
        (90 / (101 + d) - 1) * 100,
        10,
      );
    }
    // Ceiling: max high after entry before the break bar is 106 for
    // d<=4 (entry-bar high 200 and break-bar high 999 excluded);
    // d=5 enters on the bar before the break -> empty range -> 0.
    expect(rd[0]?.ceilingGainPct.median).toBeCloseTo((106 / 101 - 1) * 100, 10);
    expect(rd[4]?.ceilingGainPct.median).toBeCloseTo((106 / 105 - 1) * 100, 10);
    expect(rd[5]?.ceilingGainPct.median).toBe(0);
  });

  test("forced tail: entry at session end gains 0; confirmation cannot cross sessions", () => {
    // Signal 2026-01-05 13:35 close 101, 13:40 close 102 (high 103)
    // is the day session's last bar; next bar is the next day's
    // session. Duration 2 (forced).
    const tail = computeCrossUpStats(
      barsAt([
        ...warmup19,
        ["2026-01-05 13:30", 99, 99],
        ["2026-01-05 13:35", 101, 101],
        ["2026-01-05 13:40", 102, 103],
        ["2026-01-06 09:00", 103, 103],
      ]),
    );
    expect(tail.signals).toBe(1);
    expect(tail.forcedBreakdowns).toBe(1);
    const td = tail.delayedEntry.delays;
    // d=0: enter 101, forced exit at session last close 102; ceiling
    // includes the session last bar's high 103.
    expect(td[0]?.exitGainPct.median).toBeCloseTo((102 / 101 - 1) * 100, 10);
    expect(td[0]?.ceilingGainPct.median).toBeCloseTo((103 / 101 - 1) * 100, 10);
    expect(td[0]?.entryAtSessionEndCount).toBe(0);
    expect(td[0]?.forcedExitCount).toBe(1);
    // d=1: entry is the session's last bar itself -> gain 0, counted.
    expect(td[1]?.retainedCount).toBe(1);
    expect(td[1]?.exitGainPct.median).toBe(0);
    expect(td[1]?.exitGainPct.zero.count).toBe(1);
    expect(td[1]?.entryAtSessionEndCount).toBe(1);
    expect(td[1]?.ceilingGainPct.median).toBe(0);
    // d=2 would need the next session's first bar: not retained.
    expect(td[2]?.retainedCount).toBe(0);
  });

  test("no signals: delays are empty but well-formed", () => {
    const empty = computeCrossUpStats([]);
    expect(empty.delayedEntry.originalSignals).toBe(0);
    expect(empty.delayedEntry.delays).toHaveLength(6);
    for (const d of empty.delayedEntry.delays) {
      expect(d.retainedCount).toBe(0);
      expect(d.retainedSharePct).toBe(0);
      expect(d.exitGainPct.median).toBeNull();
      expect(d.contributionPerOriginalSignalPctPoints).toBe(0);
    }
  });
});

describe("trailing-stop exit (trailingExit)", () => {
  // Every scenario: 19 flat 100 bars + 99 close, then a signal bar
  // closing 101 (entry 101). d index 0 = 0.05%, index 5 = 0.50%.
  const dist = (
    stats: ReturnType<typeof computeCrossUpStats>,
    variant: number,
    d: number,
  ) => stats.trailingExit.variants[variant]?.distances[d];
  const optimistic = (
    stats: ReturnType<typeof computeCrossUpStats>,
    variant: number,
    d: number,
  ) => stats.trailingExit.optimisticSensitivity.variants[variant]?.distances[d];

  test("shape: two variants x six distances, cost 0.03", () => {
    const stats = computeCrossUpStats(
      ohlcBars([...signalWarmup, [101, 101, 101, 101]]),
    );
    expect(stats.trailingExit.signals).toBe(1);
    expect(stats.trailingExit.costPct).toBe(0.03);
    expect(stats.trailingExit.distancesPct).toEqual([0.05, 0.1, 0.15, 0.2, 0.3, 0.5]);
    expect(stats.trailingExit.variants.map((v) => v.variant)).toEqual(["A", "B"]);
    for (const v of stats.trailingExit.variants) {
      expect(v.distances).toHaveLength(6);
      expect(v.distances.map((d) => d.distancePct)).toEqual([
        0.05, 0.1, 0.15, 0.2, 0.3, 0.5,
      ]);
    }
    expect(
      stats.trailingExit.optimisticSensitivity.variants.map((v) => v.distances.length),
    ).toEqual([6, 6]);
  });

  test("signal on the session's last bar: gain 0, holding 0, forced", () => {
    const stats = computeCrossUpStats(
      ohlcBars([...signalWarmup, [101, 120, 101, 101]]),
    );
    expect(stats.signals).toBe(1);
    for (const variant of [0, 1]) {
      for (const d of [0, 5]) {
        const row = dist(stats, variant, d);
        expect(row?.count).toBe(1);
        expect(row?.gainPct.mean).toBe(0);
        expect(row?.gainPct.median).toBe(0);
        expect(row?.gainPct.positive.count).toBe(0);
        expect(row?.meanHoldingBars).toBe(0);
        expect(row?.exitReasons.sessionForced.count).toBe(1);
        expect(row?.exitReasons.trailingStop.count).toBe(0);
      }
    }
    expect(dist(stats, 0, 5)?.exitReasons.maxmaBreak).toBeNull();
    expect(dist(stats, 1, 5)?.exitReasons.maxmaBreak?.count).toBe(0);
  });

  test("initial peak is the entry price; the signal bar's high is ignored", () => {
    // Signal bar high 120 must not set the peak: at d=0.5% a peak of
    // 120 would stop at 119.4 and exit on the next bar; with peak =
    // entry 101 the stop is 100.495, next bar low 100.6 holds, then
    // price rises to a forced exit at the last close 101.8.
    const stats = computeCrossUpStats(
      ohlcBars([
        ...signalWarmup,
        [101, 120, 101, 101],
        [100.8, 101, 100.6, 100.9],
        [101.5, 102, 101.4, 101.8],
      ]),
    );
    expect(stats.signals).toBe(1);
    const row = dist(stats, 0, 5);
    const gain = (101.8 / 101 - 1) * 100;
    expect(row?.gainPct.median).toBeCloseTo(gain, 10);
    expect(row?.gainPct.mean).toBeCloseTo(gain, 10);
    expect(row?.gainPct.netMeanAfterCostPct).toBeCloseTo(gain - 0.03, 10);
    expect(row?.gainPct.positive.count).toBe(1);
    expect(row?.gainPct.atLeast0_5Pct.count).toBe(1);
    expect(row?.meanHoldingBars).toBe(2);
    expect(row?.exitReasons.sessionForced.count).toBe(1);
    expect(row?.exitReasons.trailingStop.count).toBe(0);
    expect(row?.bins.reduce((a, b) => a + b.count, 0)).toBe(1);
    expect(row?.bins.find((b) => b.label === "0.5~1")?.count).toBe(1);
  });

  test("gap through the stop exits at the open (both variants, optimistic too)", () => {
    // Next bar opens 90, far below the d=0.05% stop 100.9495: exit
    // at the open 90, not at the stop. The close is also below
    // MAXMA, but the trailing trigger is judged first in variant B.
    const stats = computeCrossUpStats(
      ohlcBars([
        ...signalWarmup,
        [101, 101, 101, 101],
        [90, 91, 89, 90.5],
      ]),
    );
    expect(stats.signals).toBe(1);
    const gain = (90 / 101 - 1) * 100;
    for (const variant of [0, 1]) {
      const row = dist(stats, variant, 0);
      expect(row?.gainPct.median).toBeCloseTo(gain, 10);
      expect(row?.meanHoldingBars).toBe(1);
      expect(row?.exitReasons.trailingStop.count).toBe(1);
      expect(row?.bins.find((b) => b.label === "<-0.5")?.count).toBe(1);
      // Optimistic: peak stays 101 (high 91), open gaps through the
      // old stop, so the exit is still the open.
      expect(optimistic(stats, variant, 0)?.gainPct.median).toBeCloseTo(gain, 10);
    }
    expect(dist(stats, 1, 0)?.exitReasons.maxmaBreak?.count).toBe(0);
  });

  test("same-bar spike-and-fade: conservative holds, optimistic triggers at the new stop", () => {
    // Bar after the signal spikes to high 110 and fades to low 105,
    // closing 109. Conservative d=0.5%: stop from peak 101 is
    // 100.495, low 105 does not trigger; peak becomes 110 and the
    // episode ends forced at the last close 109.9. Optimistic: peak
    // 110 first, new stop 109.45, low 105 triggers; open 101 did not
    // gap through the old stop 100.495, so exit is the new stop.
    const stats = computeCrossUpStats(
      ohlcBars([
        ...signalWarmup,
        [101, 101, 101, 101],
        [101, 110, 105, 109],
        [109.8, 110, 109.6, 109.9],
      ]),
    );
    expect(stats.signals).toBe(1);
    const row = dist(stats, 0, 5);
    expect(row?.gainPct.median).toBeCloseTo((109.9 / 101 - 1) * 100, 10);
    expect(row?.meanHoldingBars).toBe(2);
    expect(row?.exitReasons.sessionForced.count).toBe(1);
    expect(row?.exitReasons.trailingStop.count).toBe(0);
    const opt = optimistic(stats, 0, 5);
    expect(opt?.gainPct.median).toBeCloseTo((109.45 / 101 - 1) * 100, 10);
    expect(opt?.meanHoldingBars).toBe(1);
    expect(opt?.exitReasons.trailingStop.count).toBe(1);
  });

  test("session forced exit: next session's crash does not count", () => {
    // Signal 13:35, last day bar 13:40 close 102.5 (low 101.5 holds
    // above the d=0.5% stop 100.495); next day opens at 50. The
    // episode must end forced at 102.5, never reaching the crash.
    const stats = computeCrossUpStats(
      barsAtOhlc([
        ...warmup19Ohlc,
        ["2026-01-05 13:30", 99, 99, 99, 99],
        ["2026-01-05 13:35", 101, 101, 101, 101],
        ["2026-01-05 13:40", 102, 103, 101.5, 102.5],
        ["2026-01-06 09:00", 50, 50, 50, 50],
        ["2026-01-06 09:05", 49, 49, 49, 49],
      ]),
    );
    expect(stats.signals).toBe(1);
    for (const variant of [0, 1]) {
      const row = dist(stats, variant, 5);
      expect(row?.gainPct.median).toBeCloseTo((102.5 / 101 - 1) * 100, 10);
      expect(row?.meanHoldingBars).toBe(1);
      expect(row?.exitReasons.sessionForced.count).toBe(1);
      expect(row?.exitReasons.trailingStop.count).toBe(0);
    }
    // Last-bar close 102.5 is above MAXMA, so variant B also counts
    // it as session-forced, not a MAXMA break.
    expect(dist(stats, 1, 5)?.exitReasons.maxmaBreak?.count).toBe(0);
  });

  test("variant B: same-bar trailing trigger beats the MAXMA-break close", () => {
    // Next bar low 100.4 breaches the d=0.5% stop 100.495 intraday
    // and closes 99 below MAXMA 99.95: exit at the stop 100.495
    // (gain exactly -0.5%), reason trailingStop in both variants.
    const stats = computeCrossUpStats(
      ohlcBars([
        ...signalWarmup,
        [101, 101, 101, 101],
        [100.9, 101, 100.4, 99],
      ]),
    );
    expect(stats.signals).toBe(1);
    for (const variant of [0, 1]) {
      const row = dist(stats, variant, 5);
      expect(row?.gainPct.median).toBeCloseTo(-0.5, 10);
      expect(row?.meanHoldingBars).toBe(1);
      expect(row?.exitReasons.trailingStop.count).toBe(1);
    }
    expect(dist(stats, 1, 5)?.exitReasons.maxmaBreak?.count).toBe(0);
  });

  test("variant B exits on MAXMA break when the stop holds; variant A rides on", () => {
    // Next bar low 100.6 holds above the d=0.5% stop 100.495 but
    // closes 99 below MAXMA 99.95: B exits at 99 (maxmaBreak),
    // A holds and is stopped next bar at its open 99.5 (gap through
    // the unchanged stop 100.495), holding 2 bars.
    const stats = computeCrossUpStats(
      ohlcBars([
        ...signalWarmup,
        [101, 101, 101, 101],
        [100.9, 101, 100.6, 99],
        [99.5, 100, 99.2, 99.8],
      ]),
    );
    expect(stats.signals).toBe(1);
    const b = dist(stats, 1, 5);
    expect(b?.gainPct.median).toBeCloseTo((99 / 101 - 1) * 100, 10);
    expect(b?.meanHoldingBars).toBe(1);
    expect(b?.exitReasons.maxmaBreak?.count).toBe(1);
    expect(b?.exitReasons.trailingStop.count).toBe(0);
    const a = dist(stats, 0, 5);
    expect(a?.gainPct.median).toBeCloseTo((99.5 / 101 - 1) * 100, 10);
    expect(a?.meanHoldingBars).toBe(2);
    expect(a?.exitReasons.trailingStop.count).toBe(1);
    expect(a?.exitReasons.maxmaBreak).toBeNull();
  });

  test("no signals: trailing groups are empty but well-formed", () => {
    const stats = computeCrossUpStats([]);
    expect(stats.trailingExit.signals).toBe(0);
    for (const v of stats.trailingExit.variants) {
      for (const d of v.distances) {
        expect(d.count).toBe(0);
        expect(d.gainPct.mean).toBeNull();
        expect(d.gainPct.median).toBeNull();
        expect(d.gainPct.netMeanAfterCostPct).toBeNull();
        expect(d.meanHoldingBars).toBeNull();
        expect(d.bins.every((b) => b.count === 0)).toBe(true);
        expect(d.exitReasons.sessionForced.count).toBe(0);
      }
    }
  });
});

describe("exact duration distribution (durationExact)", () => {
  test("per-bar counts, shares and cumulative shares reconcile with bins", () => {
    // Same hand-computed sequence as "signal / break episodes":
    // durations 2, 1, 1 over 3 signals.
    const stats = computeCrossUpStats(
      bars([
        ...flat(19),
        [99, 99],
        [101, 103],
        [100, 104],
        [99, 105],
        [102, 102],
        [90, 103],
        [102, 106],
      ]),
    );
    expect(stats.durationExact.total).toBe(3);
    expect(stats.durationExact.maxDurationBars).toBe(2);
    expect(stats.durationExact.rows).toHaveLength(2);
    const [r1, r2] = stats.durationExact.rows;
    expect(r1?.durationBars).toBe(1);
    expect(r1?.count).toBe(2);
    expect(r1?.sharePct).toBeCloseTo(200 / 3, 10);
    expect(r1?.cumulativeCount).toBe(2);
    expect(r1?.cumulativeSharePct).toBeCloseTo(200 / 3, 10);
    expect(r2?.durationBars).toBe(2);
    expect(r2?.count).toBe(1);
    expect(r2?.sharePct).toBeCloseTo(100 / 3, 10);
    expect(r2?.cumulativeCount).toBe(3);
    expect(r2?.cumulativeSharePct).toBeCloseTo(100, 10);
    // Row counts sum to the signal count and match the binned
    // durationBars distribution (bins "1" and "2").
    expect(
      stats.durationExact.rows.reduce((a, r) => a + r.count, 0),
    ).toBe(stats.signals);
    expect(stats.durationBars.bins[0]?.count).toBe(r1?.count);
    expect(stats.durationBars.bins[1]?.count).toBe(r2?.count);
  });

  test("no signals: empty rows, null max", () => {
    const stats = computeCrossUpStats([]);
    expect(stats.durationExact).toEqual({
      total: 0,
      maxDurationBars: null,
      rows: [],
    });
  });
});

describe("60-minute duration distribution (duration60m)", () => {
  // Full 60m sessions: day = 5 bars starting 08:45..12:45 hourly,
  // night = 14 bars starting 15:00..23:00 and next-day 00:00..04:00.
  const DAY_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const NIGHT_EVENING_STARTS = [
    "15:00", "16:00", "17:00", "18:00", "19:00",
    "20:00", "21:00", "22:00", "23:00",
  ];
  const NIGHT_MORNING_STARTS = ["00:00", "01:00", "02:00", "03:00", "04:00"];

  function day60(date: string, closes: number[]): [string, number, number][] {
    return closes.map((c, i) => [`${date} ${DAY_STARTS[i]}`, c, c]);
  }
  function night60(
    date: string,
    nextDate: string,
    closes: number[],
  ): [string, number, number][] {
    return closes.map((c, i) =>
      i < NIGHT_EVENING_STARTS.length
        ? [`${date} ${NIGHT_EVENING_STARTS[i]}`, c, c]
        : [`${nextDate} ${NIGHT_MORNING_STARTS[i - NIGHT_EVENING_STARTS.length]}`, c, c],
    );
  }
  const flat60 = (n: number, c = 100): number[] => Array.from({ length: n }, () => c);

  test("warm-up 20 bars; earliest signal breaks truly next bar", () => {
    // 19 flat 60m closes (one day + one night session), then 99 at
    // index 19 (MAXMA 99.95, close below) and 101 at index 20 in the
    // same day session -> signal; 90 next bar -> true break, 1 bar.
    const seq = barsAt([
      ...day60("2026-01-05", flat60(5)),
      ...night60("2026-01-05", "2026-01-06", flat60(14)),
      ...day60("2026-01-06", [99, 101, 90, 90, 90]),
    ]);
    const stats = computeCrossUpDuration60mStats(seq);
    expect(stats.coverage.barCount).toBe(24);
    expect(stats.coverage.firstBar?.taipei).toBe("2026-01-05 08:45:00 Asia/Taipei");
    expect(stats.coverage.lastBar?.taipei).toBe("2026-01-06 12:45:00 Asia/Taipei");
    expect(stats.signals).toBe(1);
    expect(stats.trueBreakdowns).toBe(1);
    expect(stats.trueBreakdownShare.sharePct).toBe(100);
    expect(stats.forcedBreakdowns).toBe(0);
    expect(stats.forcedBreakdownShare.sharePct).toBe(0);
    expect(stats.excludedCrossSessionSignals).toBe(0);
    expect(stats.censored).toBe(0);
    expect(stats.durationBars.median).toBe(1);
    expect(stats.durationBars.max).toBe(1);
    expect(stats.durationExact.rows).toHaveLength(1);
    expect(stats.durationExact.rows[0]).toMatchObject({
      durationBars: 1,
      count: 1,
      sharePct: 100,
      cumulativeSharePct: 100,
    });
    // Day sessions hold 5 bars, the night session 14.
    const v = stats.sessionValidation;
    expect(v.sessionCount).toBe(3);
    expect(v.daySessionCount).toBe(2);
    expect(v.nightSessionCount).toBe(1);
    expect(v.dayBarsPerSession).toEqual({ min: 5, median: 5, max: 5 });
    expect(v.nightBarsPerSession).toEqual({ min: 14, median: 14, max: 14 });
    expect(v.anomalyBarCount).toBe(0);
    // Without the index-20 bar the previous MAXMA is still warming
    // up (and 99 is below MAXMA anyway): no signal.
    const truncated = computeCrossUpDuration60mStats(seq.slice(0, 20));
    expect(truncated.signals).toBe(0);
    expect(truncated.excludedCrossSessionSignals).toBe(0);
    // Wired into computeCrossUpStats as duration60m; omitted 60m
    // bars give a well-formed empty distribution.
    expect(computeCrossUpStats([], seq).duration60m.signals).toBe(1);
    const empty = computeCrossUpStats([]).duration60m;
    expect(empty.coverage.barCount).toBe(0);
    expect(empty.signals).toBe(0);
    expect(empty.durationBars.mean).toBeNull();
    expect(empty.durationExact).toEqual({ total: 0, maxDurationBars: null, rows: [] });
  });

  test("signal never crosses session; night not cut at midnight; forced at night end", () => {
    // 19 flat closes, 99 on the day session's last bar (12:45), then
    // 101 on the night session's first bar (15:00): price conditions
    // met but across sessions -> excluded, not a signal. 99 at
    // 16:00 (below MAXMA), 101 at 17:00 -> signal; closes then hold
    // at 102 (eventually close == MAXMA, not a break) through the
    // 04:00 night tail across midnight, so the break is forced at
    // the session end: duration = 14 - 2 = 12 bars. The next day
    // session's 90 closes do not turn it into a true break.
    const seq = barsAt([
      ...day60("2026-01-05", flat60(5)),
      ...day60("2026-01-06", flat60(5)),
      ...day60("2026-01-07", flat60(5)),
      ...day60("2026-01-08", [100, 100, 100, 100, 99]),
      ...night60("2026-01-08", "2026-01-09", [101, 99, 101, ...flat60(11, 102)]),
      ...day60("2026-01-09", flat60(5, 90)),
    ]);
    const stats = computeCrossUpDuration60mStats(seq);
    expect(stats.coverage.barCount).toBe(39);
    expect(stats.signals).toBe(1);
    expect(stats.excludedCrossSessionSignals).toBe(1);
    expect(stats.trueBreakdowns).toBe(0);
    expect(stats.forcedBreakdowns).toBe(1);
    expect(stats.forcedBreakdownShare.sharePct).toBe(100);
    expect(stats.censored).toBe(0);
    expect(stats.durationBars.mean).toBe(12);
    expect(stats.durationBars.median).toBe(12);
    expect(stats.durationBars.p25).toBe(12);
    expect(stats.durationBars.p75).toBe(12);
    expect(stats.durationBars.p90).toBe(12);
    expect(stats.durationBars.max).toBe(12);
    expect(stats.durationExact.total).toBe(1);
    expect(stats.durationExact.maxDurationBars).toBe(12);
    expect(stats.durationExact.rows).toHaveLength(12);
    expect(stats.durationExact.rows[0]?.count).toBe(0);
    expect(stats.durationExact.rows[11]).toMatchObject({
      durationBars: 12,
      count: 1,
      sharePct: 100,
      cumulativeCount: 1,
      cumulativeSharePct: 100,
    });
    const v = stats.sessionValidation;
    expect(v.sessionCount).toBe(6);
    expect(v.daySessionCount).toBe(5);
    expect(v.nightSessionCount).toBe(1);
    expect(v.dayBarsPerSession).toEqual({ min: 5, median: 5, max: 5 });
    expect(v.nightBarsPerSession).toEqual({ min: 14, median: 14, max: 14 });
    expect(v.anomalyBarCount).toBe(0);
    expect(v.duplicateSessionCopies).toBe(0);
  });

  test("signal on the night session's last bar is forced, duration 1", () => {
    // Flat closes, 99 at 03:00, 101 at 04:00 (night tail): signal
    // on the session's last bar, forced break with duration 1 even
    // though the next session opens at 90.
    const seq = barsAt([
      ...day60("2026-01-05", flat60(5)),
      ...day60("2026-01-06", flat60(5)),
      ...day60("2026-01-07", flat60(5)),
      ...night60("2026-01-07", "2026-01-08", [...flat60(12), 99, 101]),
      ...day60("2026-01-08", flat60(5, 90)),
    ]);
    const stats = computeCrossUpDuration60mStats(seq);
    expect(stats.signals).toBe(1);
    expect(stats.trueBreakdowns).toBe(0);
    expect(stats.forcedBreakdowns).toBe(1);
    expect(stats.excludedCrossSessionSignals).toBe(0);
    expect(stats.censored).toBe(0);
    expect(stats.durationBars.median).toBe(1);
    expect(stats.durationExact.rows).toHaveLength(1);
    expect(stats.durationExact.rows[0]?.count).toBe(1);
  });

  test("duplicate night-session copy is its own session instance", () => {
    const night = night60("2026-01-05", "2026-01-06", flat60(14));
    const stats = computeCrossUpDuration60mStats(
      barsAt([...day60("2026-01-05", flat60(5)), ...night, ...night]),
    );
    const v = stats.sessionValidation;
    expect(v.sessionCount).toBe(3);
    expect(v.daySessionCount).toBe(1);
    expect(v.nightSessionCount).toBe(2);
    expect(v.nightBarsPerSession).toEqual({ min: 14, median: 14, max: 14 });
    expect(v.anomalyBarCount).toBe(0);
    expect(v.duplicateSessionCopies).toBe(1);
    expect(stats.signals).toBe(0);
  });
});

describe("60-minute next-bar break probability (nextBarBreak60m)", () => {
  const DAY60_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const NIGHT60_STARTS = [
    "15:00", "16:00", "17:00", "18:00", "19:00", "20:00", "21:00",
    "22:00", "23:00",
  ];
  const NIGHT60_MORNING_STARTS = ["00:00", "01:00", "02:00", "03:00", "04:00"];
  function day60(date: string, closes: number[]): [string, number, number][] {
    return closes.map((c, i) => [`${date} ${DAY60_STARTS[i]}`, c, c]);
  }
  function night60(
    date: string,
    nextDate: string,
    closes: number[],
  ): [string, number, number][] {
    return closes.map((c, i) =>
      i < NIGHT60_STARTS.length
        ? [`${date} ${NIGHT60_STARTS[i]}`, c, c]
        : [
            `${nextDate} ${NIGHT60_MORNING_STARTS[i - NIGHT60_STARTS.length]}`,
            c,
            c,
          ],
    );
  }
  const flat60 = (n: number, c = 100): number[] =>
    Array.from({ length: n }, () => c);
  // 20 flat closes over four day sessions: MAXMA is defined (100)
  // from the 20th bar (index 19, close == MAXMA) on.
  const history20 = [
    ...day60("2026-01-05", flat60(5)),
    ...day60("2026-01-06", flat60(5)),
    ...day60("2026-01-07", flat60(5)),
    ...day60("2026-01-08", flat60(5)),
  ];

  test("A: signal breaks truly next bar; durationOne is all true", () => {
    // 19 flat closes (day + night), 99 at index 19 (MAXMA 99.95,
    // below), 101 signal at index 20, 90 next bar (below its
    // MAXMA) -> A denominator 1, break 1. B sees only the 101 bar
    // above MAXMA; C needs the previous bar above, so it is empty
    // with 0 shares.
    const seq = barsAt([
      ...day60("2026-01-05", flat60(5)),
      ...night60("2026-01-05", "2026-01-06", flat60(14)),
      ...day60("2026-01-06", [99, 101, 90, 90, 90]),
    ]);
    const stats = computeNextBarBreak60mStats(seq);
    expect(stats.crossUpSignal).toMatchObject({
      totalCandidates: 1,
      denominator: 1,
      excludedSessionEndCount: 0,
      durationOne: { total: 1, trueBreakdownCount: 1, forcedSessionEndCount: 0 },
    });
    expect(stats.crossUpSignal.nextBarBreak).toEqual({
      count: 1,
      share: 1,
      sharePct: 100,
    });
    expect(stats.crossUpSignal.nextBarNoBreak).toEqual({
      count: 0,
      share: 0,
      sharePct: 0,
    });
    expect(stats.allAboveMaxma).toMatchObject({
      totalCandidates: 1,
      denominator: 1,
      excludedSessionEndCount: 0,
    });
    expect(stats.allAboveMaxma.nextBarBreak.count).toBe(1);
    expect(stats.consecutiveAboveMaxma).toMatchObject({
      totalCandidates: 0,
      denominator: 0,
      excludedSessionEndCount: 0,
    });
    expect(stats.consecutiveAboveMaxma.nextBarBreak).toEqual({
      count: 0,
      share: 0,
      sharePct: 0,
    });
    // Wired into computeCrossUpStats; omitted 60m bars are empty.
    expect(computeCrossUpStats([], seq).nextBarBreak60m).toEqual(stats);
    const empty = computeCrossUpStats([]).nextBarBreak60m;
    expect(empty.crossUpSignal.totalCandidates).toBe(0);
    expect(empty.crossUpSignal.durationOne).toEqual({
      total: 0,
      trueBreakdownCount: 0,
      forcedSessionEndCount: 0,
    });
    expect(empty.allAboveMaxma.denominator).toBe(0);
    expect(empty.consecutiveAboveMaxma.denominator).toBe(0);
  });

  test("equality next bar is no break; session-end candidates excluded; C may span sessions", () => {
    // After history20 (idx19 close == MAXMA == 100):
    // Jan 9 [99, 101, 100, 99, 102]: 99 below (MAXMA 99.95); 101
    // signal (MAXMA 100), next close 100 == its MAXMA 100 -> no
    // break; 100 == MAXMA not a candidate; 99 below; 102 signal
    // on the session's last bar -> excluded.
    // Jan 12 [103, 90, 102, 103, 90]: 103 above (MAXMA 101) on
    // the session's first bar with the previous session's last
    // bar also above -> B and C candidate (C's previous bar need
    // not share the session), next 90 breaks; 102 signal, next
    // 103 above -> no break; 103 above with previous above -> B
    // and C candidate, next 90 breaks.
    const seq = barsAt([
      ...history20,
      ...day60("2026-01-09", [99, 101, 100, 99, 102]),
      ...day60("2026-01-12", [103, 90, 102, 103, 90]),
    ]);
    const stats = computeNextBarBreak60mStats(seq);
    // A: 3 signals, the Jan 9 tail signal excluded, both counted
    // signals hold next bar.
    expect(stats.crossUpSignal).toMatchObject({
      totalCandidates: 3,
      denominator: 2,
      excludedSessionEndCount: 1,
      durationOne: { total: 1, trueBreakdownCount: 0, forcedSessionEndCount: 1 },
    });
    expect(stats.crossUpSignal.nextBarBreak).toEqual({
      count: 0,
      share: 0,
      sharePct: 0,
    });
    expect(stats.crossUpSignal.nextBarNoBreak).toEqual({
      count: 2,
      share: 1,
      sharePct: 100,
    });
    // B: 101 no-break, 102 excluded, 103 break, 102 no-break,
    // 103 break.
    expect(stats.allAboveMaxma).toMatchObject({
      totalCandidates: 5,
      denominator: 4,
      excludedSessionEndCount: 1,
    });
    expect(stats.allAboveMaxma.nextBarBreak).toEqual({
      count: 2,
      share: 0.5,
      sharePct: 50,
    });
    expect(stats.allAboveMaxma.nextBarNoBreak).toEqual({
      count: 2,
      share: 0.5,
      sharePct: 50,
    });
    // C: the two 103 bars, both break next bar.
    expect(stats.consecutiveAboveMaxma).toMatchObject({
      totalCandidates: 2,
      denominator: 2,
      excludedSessionEndCount: 0,
    });
    expect(stats.consecutiveAboveMaxma.nextBarBreak.sharePct).toBe(100);
    // Reconciliation with duration60m over the same sequence.
    const full = computeCrossUpStats([], seq);
    expect(stats.crossUpSignal.totalCandidates).toBe(full.duration60m.signals);
    expect(full.duration60m.durationExact.rows[0]?.count).toBe(
      stats.crossUpSignal.durationOne.total,
    );
    expect(stats.crossUpSignal.nextBarBreak.count).toBe(
      stats.crossUpSignal.durationOne.trueBreakdownCount,
    );
    expect(stats.crossUpSignal.excludedSessionEndCount).toBe(
      stats.crossUpSignal.durationOne.forcedSessionEndCount,
    );
    for (const group of [
      stats.crossUpSignal,
      stats.allAboveMaxma,
      stats.consecutiveAboveMaxma,
    ]) {
      expect(group.denominator + group.excludedSessionEndCount).toBe(
        group.totalCandidates,
      );
      expect(group.nextBarBreak.count + group.nextBarNoBreak.count).toBe(
        group.denominator,
      );
    }
  });

  test("previous close equal to MAXMA: B counts it, A and C do not; C session-end excluded", () => {
    // Jan 9 [101, 102, 90, 90, 90]: 101 above (MAXMA 100.2) but
    // the previous bar closed exactly at its MAXMA, so it is B
    // only (next 102 above -> no break); 102 is B and C, next 90
    // breaks.
    // Jan 12 [101, 102, 103, 104, 105] rising: every bar above
    // MAXMA; the first is B only (previous 90 below, and A never
    // crosses sessions), the rest are B and C; all hold next bar
    // except the last, which is session-end excluded for B and C.
    const seq = barsAt([
      ...history20,
      ...day60("2026-01-09", [101, 102, 90, 90, 90]),
      ...day60("2026-01-12", [101, 102, 103, 104, 105]),
    ]);
    const stats = computeNextBarBreak60mStats(seq);
    expect(stats.crossUpSignal).toMatchObject({
      totalCandidates: 0,
      denominator: 0,
      excludedSessionEndCount: 0,
      durationOne: { total: 0, trueBreakdownCount: 0, forcedSessionEndCount: 0 },
    });
    expect(stats.allAboveMaxma).toMatchObject({
      totalCandidates: 7,
      denominator: 6,
      excludedSessionEndCount: 1,
    });
    expect(stats.allAboveMaxma.nextBarBreak.count).toBe(1);
    expect(stats.allAboveMaxma.nextBarNoBreak.count).toBe(5);
    expect(stats.allAboveMaxma.nextBarBreak.sharePct).toBeCloseTo(100 / 6, 10);
    expect(stats.consecutiveAboveMaxma).toMatchObject({
      totalCandidates: 5,
      denominator: 4,
      excludedSessionEndCount: 1,
    });
    expect(stats.consecutiveAboveMaxma.nextBarBreak).toEqual({
      count: 1,
      share: 0.25,
      sharePct: 25,
    });
    expect(stats.consecutiveAboveMaxma.nextBarNoBreak.count).toBe(3);
  });

  test("warm-up: B starts at the 20th bar; data-end candidate excluded", () => {
    // 19 flat closes then 101 as the 20th bar (index 19, MAXMA
    // 100.2): B candidate immediately, but A/C need a defined
    // previous MAXMA. With a 90 next bar it breaks; truncated at
    // the 101 bar it is the data's last bar and is excluded.
    const seq = barsAt([
      ...day60("2026-01-05", flat60(5)),
      ...night60("2026-01-05", "2026-01-06", flat60(14)),
      ...day60("2026-01-06", [101, 90, 90, 90, 90]),
    ]);
    const stats = computeNextBarBreak60mStats(seq);
    expect(stats.allAboveMaxma).toMatchObject({
      totalCandidates: 1,
      denominator: 1,
      excludedSessionEndCount: 0,
    });
    expect(stats.allAboveMaxma.nextBarBreak.count).toBe(1);
    expect(stats.crossUpSignal.totalCandidates).toBe(0);
    expect(stats.consecutiveAboveMaxma.totalCandidates).toBe(0);
    const truncated = computeNextBarBreak60mStats(seq.slice(0, 20));
    expect(truncated.allAboveMaxma).toMatchObject({
      totalCandidates: 1,
      denominator: 0,
      excludedSessionEndCount: 1,
    });
    expect(truncated.allAboveMaxma.nextBarBreak.sharePct).toBe(0);
  });
});

describe("60m strategy backtest (strategy60mMa10Exit)", () => {
  const DAY_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const NIGHT_EVENING_STARTS = [
    "15:00", "16:00", "17:00", "18:00", "19:00",
    "20:00", "21:00", "22:00", "23:00",
  ];
  const NIGHT_MORNING_STARTS = ["00:00", "01:00", "02:00", "03:00", "04:00"];
  type OhlcSpec = [string, number, number, number, number];
  const flatBar = (t: string, c: number): OhlcSpec => [t, c, c, c, c];
  const nightTimes = (date: string, nextDate: string): string[] => [
    ...NIGHT_EVENING_STARTS.map((s) => `${date} ${s}`),
    ...NIGHT_MORNING_STARTS.map((s) => `${nextDate} ${s}`),
  ];
  // 19 warm-up bars (indices 0-18): day 2026-01-05 + night
  // 2026-01-05/06. Followed by 99 at index 19 and 101 at index 20
  // on 2026-01-06, the 101 bar is a cross-up signal with
  // MAXMA = MINMA = MA10 = 100 and entry price 101.
  const warmupTimes = [
    ...DAY_STARTS.map((s) => `2026-01-05 ${s}`),
    ...nightTimes("2026-01-05", "2026-01-06"),
  ];
  const warmup = (closes: number[]): OhlcSpec[] =>
    closes.map((c, i) => flatBar(warmupTimes[i] ?? "", c));
  const flatWarmup = (): OhlcSpec[] => warmup(Array(19).fill(100));
  const signalDay: OhlcSpec[] = [
    ["2026-01-06 08:45", 99, 99, 99, 99],
    ["2026-01-06 09:45", 101, 101, 101, 101],
  ];
  function variantOf(
    stats: ReturnType<typeof computeStrategy60mMa10ExitStats>,
    v: "A" | "B" | "C",
  ) {
    const found = stats.variants.find((x) => x.variant === v);
    if (!found) throw new Error(`variant ${v} missing`);
    return found;
  }

  test("stop gap exits at open and beats same-bar MA10 exit", () => {
    // Bar 21 gaps open at 98 through the 100 stop (A and B stops
    // are both 100 here) and also closes at 98.5 < MA10 99.85:
    // A/B exit at the open 98 by stop; C (no stop) exits at the
    // MA10 close 98.5.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      ["2026-01-06 10:45", 98, 99, 97, 98.5],
    ]);
    const stats = computeStrategy60mMa10ExitStats(seq);
    expect(stats.coverage.barCount).toBe(22);
    expect(stats.coverage.firstBar?.taipei).toBe(
      "2026-01-05 08:45:00 Asia/Taipei",
    );
    expect(stats.coverage.lastBar?.taipei).toBe(
      "2026-01-06 10:45:00 Asia/Taipei",
    );
    expect(stats.costPct).toBe(0.03);
    const gain = (98 / 101 - 1) * 100;
    for (const v of ["A", "B"] as const) {
      const s = variantOf(stats, v);
      expect(s.trades).toBe(1);
      expect(s.winRate).toEqual({ count: 0, share: 0, sharePct: 0 });
      expect(s.lossCount).toBe(1);
      expect(s.zeroCount).toBe(0);
      expect(s.gainPct.mean).toBeCloseTo(gain, 10);
      expect(s.gainPct.median).toBeCloseTo(gain, 10);
      expect(s.gainPct.p10).toBeCloseTo(gain, 10);
      expect(s.gainPct.p90).toBeCloseTo(gain, 10);
      expect(s.gainPct.sumPctPoints).toBeCloseTo(gain, 10);
      expect(s.gainPct.netMeanAfterCostPct).toBeCloseTo(gain - 0.03, 10);
      expect(s.gainPct.netSumAfterCostPctPoints).toBeCloseTo(gain - 0.03, 10);
      expect(s.gainPct.min).toBeCloseTo(gain, 10);
      expect(s.gainPct.max).toBeCloseTo(gain, 10);
      expect(s.gainPct.meanWinPct).toBeNull();
      expect(s.gainPct.meanLossPct).toBeCloseTo(gain, 10);
      // First trade loses from the starting peak of 0.
      expect(s.gainPct.maxDrawdownPctPoints).toBeCloseTo(-gain, 10);
      expect(s.holdingBars).toEqual({ mean: 1, median: 1 });
      expect(s.exitReasons.stopLoss).toEqual({
        count: 1,
        share: 1,
        sharePct: 100,
      });
      expect(s.exitReasons.ma10Exit.count).toBe(0);
      expect(s.exitReasons.endOfData.count).toBe(0);
      expect(s.openAtEndCount).toBe(0);
      expect(s.stopDistancePct?.mean).toBeCloseTo((1 / 101) * 100, 10);
      expect(s.stopDistancePct?.median).toBeCloseTo((1 / 101) * 100, 10);
    }
    const c = variantOf(stats, "C");
    expect(c.trades).toBe(1);
    expect(c.gainPct.mean).toBeCloseTo((98.5 / 101 - 1) * 100, 10);
    expect(c.exitReasons.stopLoss).toBeNull();
    expect(c.exitReasons.ma10Exit.count).toBe(1);
    expect(c.stopDistancePct).toBeNull();
  });

  test("stop without gap exits at the stop price, priority over MA10", () => {
    // Bar 21: open 101, low 99.9 <= stop 100, close 99 < MA10
    // 99.9. A/B exit at the stop 100 (not the close); C exits at
    // the MA10 close 99.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      ["2026-01-06 10:45", 101, 101.5, 99.9, 99],
    ]);
    const stats = computeStrategy60mMa10ExitStats(seq);
    for (const v of ["A", "B"] as const) {
      const s = variantOf(stats, v);
      expect(s.trades).toBe(1);
      expect(s.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
      expect(s.exitReasons.stopLoss?.count).toBe(1);
      expect(s.exitReasons.ma10Exit.count).toBe(0);
    }
    const c = variantOf(stats, "C");
    expect(c.gainPct.mean).toBeCloseTo((99 / 101 - 1) * 100, 10);
    expect(c.exitReasons.ma10Exit.count).toBe(1);
  });

  test("variant A stop is entry MINMA, variant B stop is entry MAXMA", () => {
    // Declining warm-up 118..100, then 99, then entry close 112:
    // entry MAXMA 108.2, MINMA 102.8, MA10 103.9. Bar 21 low 105
    // triggers only B's stop (exit 108.2); A holds (close 110 >
    // MA10 104.2) and exits bar 22 at close 103 < MA10 103.9,
    // exactly like C.
    const seq = barsAtOhlc([
      ...warmup(Array.from({ length: 19 }, (_, i) => 118 - i)),
      ["2026-01-06 08:45", 99, 99, 99, 99],
      ["2026-01-06 09:45", 112, 112, 112, 112],
      ["2026-01-06 10:45", 110, 111, 105, 110],
      ["2026-01-06 11:45", 109, 110, 108.5, 103],
    ]);
    const stats = computeStrategy60mMa10ExitStats(seq);
    const b = variantOf(stats, "B");
    expect(b.trades).toBe(1);
    expect(b.gainPct.mean).toBeCloseTo((108.2 / 112 - 1) * 100, 10);
    expect(b.holdingBars.mean).toBe(1);
    expect(b.exitReasons.stopLoss?.count).toBe(1);
    expect(b.stopDistancePct?.mean).toBeCloseTo(
      ((112 - 108.2) / 112) * 100,
      10,
    );
    const a = variantOf(stats, "A");
    expect(a.trades).toBe(1);
    expect(a.gainPct.mean).toBeCloseTo((103 / 112 - 1) * 100, 10);
    expect(a.holdingBars.mean).toBe(2);
    expect(a.exitReasons.stopLoss?.count).toBe(0);
    expect(a.exitReasons.ma10Exit.count).toBe(1);
    expect(a.stopDistancePct?.mean).toBeCloseTo(
      ((112 - 102.8) / 112) * 100,
      10,
    );
    const c = variantOf(stats, "C");
    expect(c.gainPct.mean).toBeCloseTo((103 / 112 - 1) * 100, 10);
    expect(c.holdingBars.mean).toBe(2);
    expect(c.exitReasons.ma10Exit.count).toBe(1);
  });

  test("no re-entry while holding: cross-up during position is ignored", () => {
    // Entry 101 at index 20. Price rises to 106, dips to close
    // 102 at index 23 (below MAXMA 102.6 but above MA10 101.3,
    // low 101.5 above the 100 stop), then closes 104 at index
    // 24 (above MAXMA 103.6): a fresh cross-up signal while
    // holding, which must not re-enter. Exit index 25 at close
    // 100 < MA10 101.7 (low 100.5 above the stop).
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      ["2026-01-06 10:45", 101, 105, 101, 105],
      ["2026-01-06 11:45", 105, 106, 105, 106],
      ["2026-01-06 12:45", 105, 105, 101.5, 102],
      ["2026-01-06 15:00", 102, 104, 102, 104],
      ["2026-01-06 16:00", 103, 103, 100.5, 100],
    ]);
    const stats = computeStrategy60mMa10ExitStats(seq);
    for (const v of ["A", "B", "C"] as const) {
      const s = variantOf(stats, v);
      expect(s.trades).toBe(1);
      // Gain is from the first entry 101, not the ignored 104.
      expect(s.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
      expect(s.holdingBars.mean).toBe(5);
      expect(s.exitReasons.ma10Exit.count).toBe(1);
    }
  });

  test("position held across sessions, no forced session-end exit", () => {
    // Entry 101 on 2026-01-06 day session; closes hold at 103
    // through the day close and the whole night session (close
    // == MA10 103 on the night tail is not an exit), then exit
    // next day session at close 100 < MA10 102.7, low 100.5
    // above the stop. Holding = 38 - 20 = 18 bars.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 102),
      flatBar("2026-01-06 11:45", 103),
      flatBar("2026-01-06 12:45", 103),
      ...nightTimes("2026-01-06", "2026-01-07").map((t) => flatBar(t, 103)),
      ["2026-01-07 08:45", 102, 102, 100.5, 100],
    ]);
    const stats = computeStrategy60mMa10ExitStats(seq);
    for (const v of ["A", "B", "C"] as const) {
      const s = variantOf(stats, v);
      expect(s.trades).toBe(1);
      expect(s.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
      expect(s.holdingBars.mean).toBe(18);
      expect(s.exitReasons.ma10Exit.count).toBe(1);
      expect(s.exitReasons.endOfData.count).toBe(0);
    }
  });

  test("open at data end settles at last close and is counted", () => {
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 104),
      flatBar("2026-01-06 11:45", 105),
    ]);
    const stats = computeStrategy60mMa10ExitStats(seq);
    const gain = (105 / 101 - 1) * 100;
    for (const v of ["A", "B", "C"] as const) {
      const s = variantOf(stats, v);
      expect(s.trades).toBe(1);
      expect(s.winRate.sharePct).toBe(100);
      expect(s.gainPct.mean).toBeCloseTo(gain, 10);
      expect(s.gainPct.meanWinPct).toBeCloseTo(gain, 10);
      expect(s.gainPct.meanLossPct).toBeNull();
      expect(s.gainPct.maxDrawdownPctPoints).toBe(0);
      expect(s.holdingBars.mean).toBe(2);
      expect(s.exitReasons.endOfData.count).toBe(1);
      expect(s.openAtEndCount).toBe(1);
    }
    // Entry on the very last bar: settled immediately, 0% gain.
    const truncated = computeStrategy60mMa10ExitStats(seq.slice(0, 21));
    for (const v of ["A", "B", "C"] as const) {
      const s = variantOf(truncated, v);
      expect(s.trades).toBe(1);
      expect(s.gainPct.mean).toBe(0);
      expect(s.zeroCount).toBe(1);
      expect(s.winRate.count).toBe(0);
      expect(s.holdingBars.mean).toBe(0);
      expect(s.openAtEndCount).toBe(1);
    }
    // Empty input is well-formed; wired into computeCrossUpStats.
    const empty = computeStrategy60mMa10ExitStats([]);
    expect(empty.coverage).toEqual({ barCount: 0, firstBar: null, lastBar: null });
    expect(empty.variants).toHaveLength(3);
    for (const s of empty.variants) {
      expect(s.trades).toBe(0);
      expect(s.gainPct.mean).toBeNull();
      expect(s.gainPct.sumPctPoints).toBe(0);
      expect(s.gainPct.netSumAfterCostPctPoints).toBe(0);
      expect(s.gainPct.maxDrawdownPctPoints).toBeNull();
      expect(s.winRate.sharePct).toBe(0);
    }
    expect(variantOf(empty, "A").stopDistancePct).toEqual({
      mean: null,
      median: null,
    });
    expect(variantOf(empty, "C").stopDistancePct).toBeNull();
    expect(variantOf(empty, "C").exitReasons.stopLoss).toBeNull();
    const wired = computeCrossUpStats([], seq);
    expect(wired.strategy60mMa10Exit).toEqual(stats);
    expect(wired.method.strategy60mMa10Exit).toBe(stats.notes);
    expect(computeCrossUpStats([]).strategy60mMa10Exit.coverage.barCount).toBe(0);
  });

  test("two trades: win/loss means, percentiles, drawdown, net figures", () => {
    // Trade 1: entry 101 (index 20), rises to 109, exits index
    // 25 at close 102 < MA10 102.6 (gain +0.9901%, holding 5).
    // Trade 2: fresh cross-up entry 107 at index 26 (MAXMA 105,
    // MINMA 101.65, previous close 102 < MAXMA 105.2), bar 27
    // gaps to open 100 / low 99 / close 100: A/B stop out at the
    // open 100, C exits at the MA10 close 100 (gain -6.5421%,
    // holding 1).
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 108),
      flatBar("2026-01-06 11:45", 109),
      flatBar("2026-01-06 12:45", 104),
      flatBar("2026-01-06 15:00", 103),
      flatBar("2026-01-06 16:00", 102),
      flatBar("2026-01-06 17:00", 107),
      ["2026-01-06 18:00", 100, 101, 99, 100],
    ]);
    const stats = computeStrategy60mMa10ExitStats(seq);
    const g1 = (102 / 101 - 1) * 100;
    const g2 = (100 / 107 - 1) * 100;
    for (const v of ["A", "B", "C"] as const) {
      const s = variantOf(stats, v);
      expect(s.trades).toBe(2);
      expect(s.winRate).toEqual({ count: 1, share: 0.5, sharePct: 50 });
      expect(s.lossCount).toBe(1);
      expect(s.gainPct.mean).toBeCloseTo((g1 + g2) / 2, 10);
      expect(s.gainPct.median).toBeCloseTo((g1 + g2) / 2, 10);
      expect(s.gainPct.p10).toBeCloseTo(g2 + 0.1 * (g1 - g2), 10);
      expect(s.gainPct.p90).toBeCloseTo(g2 + 0.9 * (g1 - g2), 10);
      expect(s.gainPct.sumPctPoints).toBeCloseTo(g1 + g2, 10);
      expect(s.gainPct.netMeanAfterCostPct).toBeCloseTo(
        (g1 + g2) / 2 - 0.03,
        10,
      );
      expect(s.gainPct.netSumAfterCostPctPoints).toBeCloseTo(g1 + g2 - 0.06, 10);
      expect(s.gainPct.min).toBeCloseTo(g2, 10);
      expect(s.gainPct.max).toBeCloseTo(g1, 10);
      expect(s.gainPct.meanWinPct).toBeCloseTo(g1, 10);
      expect(s.gainPct.meanLossPct).toBeCloseTo(g2, 10);
      // Cumulative peaks at g1 then falls to g1 + g2.
      expect(s.gainPct.maxDrawdownPctPoints).toBeCloseTo(-g2, 10);
      expect(s.holdingBars).toEqual({ mean: 3, median: 3 });
      expect(s.openAtEndCount).toBe(0);
    }
    for (const v of ["A", "B"] as const) {
      const s = variantOf(stats, v);
      expect(s.exitReasons.stopLoss?.count).toBe(1);
      expect(s.exitReasons.ma10Exit.count).toBe(1);
      expect(s.exitReasons.stopLoss?.sharePct).toBe(50);
    }
    const c = variantOf(stats, "C");
    expect(c.exitReasons.ma10Exit.count).toBe(2);
    // Stop distances: trade 1 (101-100)/101 for both; trade 2
    // A (107-101.65)/107 = 5%, B (107-105)/107.
    expect(variantOf(stats, "A").stopDistancePct?.mean).toBeCloseTo(
      ((1 / 101) * 100 + 5) / 2,
      10,
    );
    expect(variantOf(stats, "B").stopDistancePct?.mean).toBeCloseTo(
      ((1 / 101) * 100 + (2 / 107) * 100) / 2,
      10,
    );
  });
  test("robustness: eras/years/concentration/gap/session/cost reconcile", () => {
    // Same two-trade sequence as above: trade 1 enters 2026-01-06
    // 09:45 (day) and exits by MA10 at +0.9901%; trade 2 enters
    // 17:00 (night) and gaps through the A stop (MINMA 101.65,
    // open 100) at -6.5421%.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 108),
      flatBar("2026-01-06 11:45", 109),
      flatBar("2026-01-06 12:45", 104),
      flatBar("2026-01-06 15:00", 103),
      flatBar("2026-01-06 16:00", 102),
      flatBar("2026-01-06 17:00", 107),
      ["2026-01-06 18:00", 100, 101, 99, 100],
    ]);
    const r = computeStrategy60mMa10ExitRobustness(seq);
    const g1 = (102 / 101 - 1) * 100;
    const g2 = (100 / 107 - 1) * 100;
    expect(r.variant).toBe("A");
    expect(r.costPct).toBe(0.03);
    expect(r.overall.trades).toBe(2);
    expect(r.overall.winRate).toEqual({ count: 1, share: 0.5, sharePct: 50 });
    expect(r.overall.grossMeanPct).toBeCloseTo((g1 + g2) / 2, 10);
    expect(r.overall.netMeanAfterCostPct).toBeCloseTo((g1 + g2) / 2 - 0.03, 10);
    expect(r.overall.grossSumPctPoints).toBeCloseTo(g1 + g2, 10);
    expect(r.overall.maxDrawdownPctPoints).toBeCloseTo(-g2, 10);
    // Eras: only 2024-2026 has trades.
    expect(r.eras.map((e) => e.label)).toEqual([
      "2011-2015", "2016-2020", "2021-2023", "2024-2026",
    ]);
    expect(r.eras.slice(0, 3).every((e) => e.trades === 0 && e.grossMeanPct === null)).toBe(true);
    const era = r.eras[3];
    expect(era?.trades).toBe(2);
    expect(era?.grossSumPctPoints).toBeCloseTo(g1 + g2, 10);
    expect(era?.maxDrawdownPctPoints).toBeCloseTo(-g2, 10);
    // Years 2011..2026 all listed; 2026 net-negative.
    expect(r.years).toHaveLength(16);
    expect(r.years[0]?.year).toBe(2011);
    expect(r.years[15]?.year).toBe(2026);
    expect(r.years[15]?.trades).toBe(2);
    expect(r.years[15]?.netMeanNegative).toBe(true);
    expect(r.negativeNetYears).toEqual([2026]);
    // Concentration: top 10/20 cover both trades; remainder empty.
    expect(r.concentration.top10.count).toBe(2);
    expect(r.concentration.top10.sumPctPoints).toBeCloseTo(g1 + g2, 10);
    expect(r.concentration.top10.shareOfGrossSumPct).toBeCloseTo(100, 10);
    expect(r.concentration.top10.trades[0]?.gainPct).toBeCloseTo(g1, 10);
    expect(r.concentration.top20.count).toBe(2);
    expect(r.concentration.exTop10.trades).toBe(0);
    expect(r.concentration.exTop10.grossMeanPct).toBeNull();
    expect(r.concentration.exTop20.trades).toBe(0);
    // Gap-through-stop: the only stop exit gapped (open 100 < stop).
    expect(r.gapThroughStop.stopLossTrades).toBe(1);
    expect(r.gapThroughStop.gap.count).toBe(1);
    expect(r.gapThroughStop.gap.shareOfStopLoss.sharePct).toBe(100);
    expect(r.gapThroughStop.gap.shareOfAllTrades.sharePct).toBe(50);
    expect(r.gapThroughStop.gap.meanGainPct).toBeCloseTo(g2, 10);
    expect(r.gapThroughStop.gap.sumPctPoints).toBeCloseTo(g2, 10);
    const worst = r.gapThroughStop.gap.worstTrades[0];
    expect(worst?.entryPrice).toBe(107);
    expect(worst?.exitPrice).toBe(100);
    expect(worst?.exitOpen).toBe(100);
    expect(worst?.stopPrice).toBeCloseTo(101.65, 10);
    expect(worst?.gapBelowStopPct).toBeCloseTo((100 / 101.65 - 1) * 100, 10);
    expect(worst?.entryTime.taipei).toBe("2026-01-06 17:00:00 Asia/Taipei");
    expect(r.gapThroughStop.nonGapStop.count).toBe(0);
    expect(r.gapThroughStop.nonGapStop.meanGainPct).toBeNull();
    // Entry session: one day, one night.
    expect(r.entrySession.day.trades).toBe(1);
    expect(r.entrySession.day.grossMeanPct).toBeCloseTo(g1, 10);
    expect(r.entrySession.day.winRate.sharePct).toBe(100);
    expect(r.entrySession.night.trades).toBe(1);
    expect(r.entrySession.night.grossMeanPct).toBeCloseTo(g2, 10);
    expect(r.entrySession.anomaly.trades).toBe(0);
    // Cost sensitivity.
    expect(r.costSensitivity.breakEvenCostPct).toBeCloseTo((g1 + g2) / 2, 10);
    expect(r.costSensitivity.rows.map((x) => x.costPct)).toEqual([0.02, 0.03, 0.04]);
    expect(r.costSensitivity.rows[0]?.netMeanPct).toBeCloseTo((g1 + g2) / 2 - 0.02, 10);
    expect(r.costSensitivity.rows[2]?.netSumPctPoints).toBeCloseTo(g1 + g2 - 0.08, 10);
    // Reconciliation against the variant A totals.
    expect(r.reconciliation.totalTrades).toBe(2);
    expect(r.reconciliation.erasMatchTotal).toBe(true);
    expect(r.reconciliation.yearsMatchTotal).toBe(true);
    expect(r.reconciliation.entrySessionMatchesTotal).toBe(true);
    expect(r.reconciliation.outsideEraTrades).toBe(0);
    expect(r.reconciliation.outsideYearRangeTrades).toBe(0);
    const a = variantOf(computeStrategy60mMa10ExitStats(seq), "A");
    expect(r.overall.trades).toBe(a.trades);
    expect(r.overall.grossSumPctPoints).toBeCloseTo(a.gainPct.sumPctPoints, 10);
    // Wired into computeCrossUpStats; empty input well-formed.
    const wired = computeCrossUpStats([], seq);
    expect(wired.strategy60mMa10ExitRobustness).toEqual(r);
    expect(wired.method.strategy60mMa10ExitRobustness).toBe(r.notes);
    const empty = computeStrategy60mMa10ExitRobustness([]);
    expect(empty.overall.trades).toBe(0);
    expect(empty.eras).toHaveLength(4);
    expect(empty.years).toHaveLength(16);
    expect(empty.negativeNetYears).toEqual([]);
    expect(empty.concentration.top10.count).toBe(0);
    expect(empty.concentration.top10.shareOfGrossSumPct).toBeNull();
    expect(empty.costSensitivity.breakEvenCostPct).toBeNull();
    expect(empty.reconciliation.erasMatchTotal).toBe(true);
    expect(computeCrossUpStats([]).strategy60mMa10ExitRobustness.overall.trades).toBe(0);
  });

  test("robustness: non-gap stop exit fills exactly at the stop", () => {
    // Open 101, low 99.9 <= stop 100, close 99: exit at the stop
    // price, so this is a non-gap stop exit.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      ["2026-01-06 10:45", 101, 101.5, 99.9, 99],
    ]);
    const r = computeStrategy60mMa10ExitRobustness(seq);
    expect(r.gapThroughStop.stopLossTrades).toBe(1);
    expect(r.gapThroughStop.gap.count).toBe(0);
    expect(r.gapThroughStop.gap.worstTrades).toEqual([]);
    expect(r.gapThroughStop.nonGapStop.count).toBe(1);
    expect(r.gapThroughStop.nonGapStop.shareOfStopLoss.sharePct).toBe(100);
    expect(r.gapThroughStop.nonGapStop.meanGainPct).toBeCloseTo(
      (100 / 101 - 1) * 100,
      10,
    );
  });

  function closeStopVariantOf(
    stats: ReturnType<typeof computeStrategy60mMa10ExitCloseStopStats>,
    v: "B2" | "A2",
  ) {
    const found = stats.variants.find((x) => x.variant === v);
    if (!found) throw new Error(`variant ${v} missing`);
    return found;
  }

  test("close stop: intraday touch with close recovering does not trigger", () => {
    // Entry 101, B2/A2 stops both 100. Bar 21 low 99 touches the
    // stop intraday but closes 102 (above stop and MA10 100.2):
    // no exit. Bar 22 closes 99.5, below both the stop and MA10
    // 100.15: stop exit at the close 99.5 (double trigger counts
    // as stopLoss). Intraday variant A exits bar 21 at 100.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      ["2026-01-06 10:45", 101, 102, 99, 102],
      ["2026-01-06 11:45", 101, 101, 99, 99.5],
    ]);
    const stats = computeStrategy60mMa10ExitCloseStopStats(seq);
    expect(stats.costPct).toBe(0.03);
    expect(stats.variants.map((v) => v.variant)).toEqual(["B2", "A2"]);
    for (const v of ["B2", "A2"] as const) {
      const s = closeStopVariantOf(stats, v);
      expect(s.trades).toBe(1);
      expect(s.gainPct.mean).toBeCloseTo((99.5 / 101 - 1) * 100, 10);
      expect(s.holdingBars.mean).toBe(2);
      expect(s.exitReasons.stopLoss?.count).toBe(1);
      expect(s.exitReasons.ma10Exit.count).toBe(0);
      expect(s.stopDistancePct?.mean).toBeCloseTo((1 / 101) * 100, 10);
    }
    const intraday = variantOf(computeStrategy60mMa10ExitStats(seq), "A");
    expect(intraday.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
    expect(intraday.holdingBars.mean).toBe(1);
  });

  test("close stop: B2 stops at entry MAXMA close, A2 holds to MA10", () => {
    // Declining warm-up: entry 112, MAXMA 108.2, MINMA 102.8.
    // Bar 21 closes 105: below B2's stop 108.2 (stop exit at the
    // close 105, still above MA10 103.7) but above A2's stop
    // 102.8 and MA10, so A2 holds; bar 22 closes 103 < MA10 103.4
    // and above 102.8: A2 MA10 exit at 103.
    const seq = barsAtOhlc([
      ...warmup(Array.from({ length: 19 }, (_, i) => 118 - i)),
      ["2026-01-06 08:45", 99, 99, 99, 99],
      ["2026-01-06 09:45", 112, 112, 112, 112],
      ["2026-01-06 10:45", 110, 111, 104, 105],
      ["2026-01-06 11:45", 109, 110, 102.9, 103],
    ]);
    const stats = computeStrategy60mMa10ExitCloseStopStats(seq);
    const b2 = closeStopVariantOf(stats, "B2");
    expect(b2.trades).toBe(1);
    expect(b2.stopBasis).toBe("entryMaxMa");
    expect(b2.gainPct.mean).toBeCloseTo((105 / 112 - 1) * 100, 10);
    expect(b2.holdingBars.mean).toBe(1);
    expect(b2.exitReasons.stopLoss?.count).toBe(1);
    expect(b2.exitReasons.ma10Exit.count).toBe(0);
    expect(b2.stopDistancePct?.mean).toBeCloseTo(((112 - 108.2) / 112) * 100, 10);
    const a2 = closeStopVariantOf(stats, "A2");
    expect(a2.trades).toBe(1);
    expect(a2.stopBasis).toBe("entryMinMa");
    expect(a2.gainPct.mean).toBeCloseTo((103 / 112 - 1) * 100, 10);
    expect(a2.holdingBars.mean).toBe(2);
    expect(a2.exitReasons.stopLoss?.count).toBe(0);
    expect(a2.exitReasons.ma10Exit.count).toBe(1);
    expect(a2.stopDistancePct?.mean).toBeCloseTo(((112 - 102.8) / 112) * 100, 10);
  });

  test("close stop: no re-entry while holding, held across sessions", () => {
    // Cross-up while holding is ignored (same sequence as the
    // intraday no-re-entry test); final close 100 equals the stop
    // (not strictly below) but is below MA10: MA10 exit.
    const noReentry = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      ["2026-01-06 10:45", 101, 105, 101, 105],
      ["2026-01-06 11:45", 105, 106, 105, 106],
      ["2026-01-06 12:45", 105, 105, 101.5, 102],
      ["2026-01-06 15:00", 102, 104, 102, 104],
      ["2026-01-06 16:00", 103, 103, 100.5, 100],
    ]);
    const stats1 = computeStrategy60mMa10ExitCloseStopStats(noReentry);
    for (const v of ["B2", "A2"] as const) {
      const s = closeStopVariantOf(stats1, v);
      expect(s.trades).toBe(1);
      expect(s.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
      expect(s.holdingBars.mean).toBe(5);
      expect(s.exitReasons.stopLoss?.count).toBe(0);
      expect(s.exitReasons.ma10Exit.count).toBe(1);
    }
    // Held across day/night sessions with no forced exit (same
    // sequence as the intraday cross-session test).
    const crossSession = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 102),
      flatBar("2026-01-06 11:45", 103),
      flatBar("2026-01-06 12:45", 103),
      ...nightTimes("2026-01-06", "2026-01-07").map((t) => flatBar(t, 103)),
      ["2026-01-07 08:45", 102, 102, 100.5, 100],
    ]);
    const stats2 = computeStrategy60mMa10ExitCloseStopStats(crossSession);
    for (const v of ["B2", "A2"] as const) {
      const s = closeStopVariantOf(stats2, v);
      expect(s.trades).toBe(1);
      expect(s.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
      expect(s.holdingBars.mean).toBe(18);
      expect(s.exitReasons.ma10Exit.count).toBe(1);
      expect(s.exitReasons.endOfData.count).toBe(0);
    }
    // Wired into computeCrossUpStats; empty input well-formed.
    const wired = computeCrossUpStats([], crossSession);
    expect(wired.strategy60mMa10ExitCloseStop).toEqual(stats2);
    expect(wired.method.strategy60mMa10ExitCloseStop).toBe(stats2.notes);
    const empty = computeStrategy60mMa10ExitCloseStopStats([]);
    expect(empty.coverage).toEqual({ barCount: 0, firstBar: null, lastBar: null });
    expect(empty.variants).toHaveLength(2);
    for (const s of empty.variants) {
      expect(s.trades).toBe(0);
      expect(s.gainPct.mean).toBeNull();
      expect(s.exitReasons.stopLoss?.count).toBe(0);
    }
    expect(
      computeCrossUpStats([]).strategy60mMa10ExitCloseStop.coverage.barCount,
    ).toBe(0);
  });
});

describe("variant A true re-runs (strategy60mMa10ExitVariants)", () => {
  const DAY_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const NIGHT_EVENING_STARTS = [
    "15:00", "16:00", "17:00", "18:00", "19:00",
    "20:00", "21:00", "22:00", "23:00",
  ];
  const NIGHT_MORNING_STARTS = ["00:00", "01:00", "02:00", "03:00", "04:00"];
  type OhlcSpec = [string, number, number, number, number];
  const flatBar = (t: string, c: number): OhlcSpec => [t, c, c, c, c];
  const nightTimes = (date: string, nextDate: string): string[] => [
    ...NIGHT_EVENING_STARTS.map((s) => `${date} ${s}`),
    ...NIGHT_MORNING_STARTS.map((s) => `${nextDate} ${s}`),
  ];
  // 19 warm-up bars (indices 0-18): day 2026-01-05 + night
  // 2026-01-05/06, all flat 100. A 99 close followed by a 101
  // close in the same session is then a cross-up signal with
  // MAXMA = MINMA = MA10 = 100 and entry price 101.
  const warmupTimes = [
    ...DAY_STARTS.map((s) => `2026-01-05 ${s}`),
    ...nightTimes("2026-01-05", "2026-01-06"),
  ];
  const flatWarmup = (): OhlcSpec[] =>
    warmupTimes.map((t) => flatBar(t, 100));
  const signalDay: OhlcSpec[] = [
    ["2026-01-06 08:45", 99, 99, 99, 99],
    ["2026-01-06 09:45", 101, 101, 101, 101],
  ];

  test("nightOnly ignores the day signal without occupying the position", () => {
    // Day signal entry 101 at index 20; closes 105/106, dip to
    // close 102 at the day close (index 23, below MAXMA 102.6
    // but above MA10 101.3, low 101.5 above the 100 stop), then
    // a night bar at index 24 (close 102 < MAXMA 103.2), a
    // night cross-up signal at index 25 (close 104 > MAXMA
    // 103.8, MINMA 100.95) and a drop to 100 at index 26.
    // Baseline is still holding the day entry at index 25, so
    // the night signal is ignored there and the day trade stops
    // out at 100 (holding 6). nightOnly ignores the day signal
    // while flat, stays flat, accepts the night signal and
    // stops out at its MINMA 100.95 (holding 1): the ignored
    // day signal did not occupy the position state.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 105),
      flatBar("2026-01-06 11:45", 106),
      ["2026-01-06 12:45", 105, 105, 101.5, 102],
      flatBar("2026-01-06 15:00", 102),
      flatBar("2026-01-06 16:00", 104),
      ["2026-01-06 17:00", 103, 103, 100, 100],
    ]);
    const stats = computeStrategy60mMa10ExitVariantsStats(seq);
    const base = stats.baselineA;
    expect(base.trades).toBe(1);
    expect(base.entrySession.day.count).toBe(1);
    expect(base.entrySession.night.count).toBe(0);
    expect(base.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
    expect(base.holdingBars.mean).toBe(6);
    expect(base.exitReasons.stopLoss.count).toBe(1);
    expect(base.ignoredDaySignals).toBe(0);
    expect(base.skippedLastBarSignals).toBe(0);

    const night = stats.nightOnly;
    expect(night.trades).toBe(1);
    expect(night.ignoredDaySignals).toBe(1);
    expect(night.daySignalsWhileHolding).toBe(0);
    expect(night.skippedLastBarSignals).toBe(0);
    expect(night.entrySession.day.count).toBe(0);
    expect(night.entrySession.night.count).toBe(1);
    expect(night.entrySession.night.sharePct).toBe(100);
    expect(night.gainPct.mean).toBeCloseTo((100.95 / 104 - 1) * 100, 10);
    expect(night.holdingBars.mean).toBe(1);
    expect(night.exitReasons.stopLoss.count).toBe(1);
    expect(night.gapThroughStop.count).toBe(0);

    // sessionEndExit exits the day trade at the day close 102
    // (sessionEnd, holding 3), then also takes the night trade.
    const end = stats.sessionEndExit;
    expect(end.trades).toBe(2);
    expect(end.exitReasons.sessionEnd.count).toBe(1);
    expect(end.exitReasons.stopLoss.count).toBe(1);
    expect(end.entrySession.day.count).toBe(1);
    expect(end.entrySession.night.count).toBe(1);
    expect(end.gainPct.sumPctPoints).toBeCloseTo(
      (102 / 101 - 1) * 100 + (100.95 / 104 - 1) * 100,
      10,
    );
    expect(end.holdingBars.mean).toBe(2);
    expect(end.skippedLastBarSignals).toBe(0);

    // Combined: same single night trade as nightOnly here.
    const both = stats.nightOnlySessionEnd;
    expect(both.trades).toBe(1);
    expect(both.ignoredDaySignals).toBe(1);
    expect(both.skippedLastBarSignals).toBe(0);
    expect(both.entrySession.night.count).toBe(1);
    expect(both.gainPct.mean).toBeCloseTo((100.95 / 104 - 1) * 100, 10);
  });

  test("sessionEndExit forces exit at the entry session's last close", () => {
    // Day entry 101, closes 102/103/103 to the day close
    // (index 23, close 103 > MA10 101.8, low above the stop),
    // then the night session gaps open at 90. Baseline holds
    // across sessions and gaps through the stop at 90;
    // sessionEndExit is already out at the day-close 103.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 102),
      flatBar("2026-01-06 11:45", 103),
      flatBar("2026-01-06 12:45", 103),
      ["2026-01-06 15:00", 90, 91, 89, 90],
    ]);
    const stats = computeStrategy60mMa10ExitVariantsStats(seq);
    const end = stats.sessionEndExit;
    expect(end.trades).toBe(1);
    expect(end.exitReasons.sessionEnd).toEqual({
      count: 1,
      share: 1,
      sharePct: 100,
    });
    expect(end.exitReasons.stopLoss.count).toBe(0);
    expect(end.exitReasons.endOfData.count).toBe(0);
    expect(end.openAtEndCount).toBe(0);
    // Exit price is the session last bar's close 103.
    expect(end.gainPct.mean).toBeCloseTo((103 / 101 - 1) * 100, 10);
    expect(end.holdingBars.mean).toBe(3);
    expect(end.winRate.sharePct).toBe(100);
    expect(end.gapThroughStop.count).toBe(0);
    expect(end.entrySession.day.count).toBe(1);

    const base = stats.baselineA;
    expect(base.trades).toBe(1);
    expect(base.exitReasons.stopLoss.count).toBe(1);
    expect(base.gainPct.mean).toBeCloseTo((90 / 101 - 1) * 100, 10);
    expect(base.gapThroughStop.count).toBe(1);
    expect(base.gapThroughStop.shareOfStopLoss.sharePct).toBe(100);
    expect(base.gapThroughStop.sumPctPoints).toBeCloseTo(
      (90 / 101 - 1) * 100,
      10,
    );

    // The day entry is ignored by both night-only runs; the
    // night gap bar is not a signal, so they stay flat.
    for (const run of [stats.nightOnly, stats.nightOnlySessionEnd]) {
      expect(run.trades).toBe(0);
      expect(run.ignoredDaySignals).toBe(1);
      expect(run.gainPct.mean).toBeNull();
    }
  });

  test("last-bar signal is skipped only when flat", () => {
    // Signal on the day session's last bar (index 23: previous
    // close 99 < MAXMA 99.95, close 101 > MAXMA 100), then
    // night closes 102/100. Baseline enters and stops out at
    // 100; sessionEndExit skips the flat last-bar signal;
    // nightOnly ignores it as a day signal; the combined run
    // counts it as ignored (night filter first), not skipped.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      flatBar("2026-01-06 08:45", 100),
      flatBar("2026-01-06 09:45", 100),
      flatBar("2026-01-06 10:45", 100),
      flatBar("2026-01-06 11:45", 99),
      flatBar("2026-01-06 12:45", 101),
      flatBar("2026-01-06 15:00", 102),
      ["2026-01-06 16:00", 102, 102, 100, 100],
    ]);
    const stats = computeStrategy60mMa10ExitVariantsStats(seq);
    expect(stats.baselineA.trades).toBe(1);
    expect(stats.baselineA.gainPct.mean).toBeCloseTo(
      (100 / 101 - 1) * 100,
      10,
    );
    expect(stats.baselineA.holdingBars.mean).toBe(2);
    expect(stats.sessionEndExit.trades).toBe(0);
    expect(stats.sessionEndExit.skippedLastBarSignals).toBe(1);
    expect(stats.sessionEndExit.ignoredDaySignals).toBe(0);
    expect(stats.nightOnly.trades).toBe(0);
    expect(stats.nightOnly.ignoredDaySignals).toBe(1);
    expect(stats.nightOnly.skippedLastBarSignals).toBe(0);
    expect(stats.nightOnlySessionEnd.trades).toBe(0);
    expect(stats.nightOnlySessionEnd.ignoredDaySignals).toBe(1);
    expect(stats.nightOnlySessionEnd.skippedLastBarSignals).toBe(0);

    // A last-bar signal seen while holding is not a skip: day
    // entry 101, spike to 110, dip to close 102 (below MAXMA
    // 102.4, above MA10 101.2), cross back up to 105 on the
    // day's last bar. sessionEndExit force-exits that bar at
    // 105 with skippedLastBarSignals still 0 and the holding
    // signal reported separately; baseline settles at the
    // data-end close 105 (endOfData, same gain).
    const holding = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      ["2026-01-06 10:45", 101, 110, 101, 110],
      ["2026-01-06 11:45", 109, 109, 101.5, 102],
      ["2026-01-06 12:45", 103, 105, 103, 105],
    ]);
    const h = computeStrategy60mMa10ExitVariantsStats(holding);
    expect(h.sessionEndExit.trades).toBe(1);
    expect(h.sessionEndExit.exitReasons.sessionEnd.count).toBe(1);
    expect(h.sessionEndExit.gainPct.mean).toBeCloseTo(
      (105 / 101 - 1) * 100,
      10,
    );
    expect(h.sessionEndExit.holdingBars.mean).toBe(3);
    expect(h.sessionEndExit.skippedLastBarSignals).toBe(0);
    expect(h.sessionEndExit.lastBarSignalsWhileHolding).toBe(1);
    expect(h.baselineA.exitReasons.endOfData.count).toBe(1);
    expect(h.baselineA.openAtEndCount).toBe(1);
    expect(h.baselineA.gainPct.mean).toBeCloseTo((105 / 101 - 1) * 100, 10);
    expect(h.baselineA.lastBarSignalsWhileHolding).toBe(1);
    // Both day signals (entry bar and last bar) are flat-state
    // ignores for the night-only runs.
    expect(h.nightOnly.trades).toBe(0);
    expect(h.nightOnly.ignoredDaySignals).toBe(2);
    expect(h.nightOnlySessionEnd.ignoredDaySignals).toBe(2);
    expect(h.nightOnlySessionEnd.skippedLastBarSignals).toBe(0);
  });

  test("session-end bar: stop and MA10 take priority over forced exit", () => {
    // Stop priority: day entry 101, closes 102/103, last bar
    // low 99 <= stop 100 with close 102 above MA10 100.7:
    // stop exit at the stop price 100, not sessionEnd.
    const stopSeq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 102),
      flatBar("2026-01-06 11:45", 103),
      ["2026-01-06 12:45", 102, 103, 99, 102],
    ]);
    const stop = computeStrategy60mMa10ExitVariantsStats(stopSeq)
      .sessionEndExit;
    expect(stop.trades).toBe(1);
    expect(stop.exitReasons.stopLoss.count).toBe(1);
    expect(stop.exitReasons.sessionEnd.count).toBe(0);
    expect(stop.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
    expect(stop.gapThroughStop.count).toBe(0);

    // Gap through the stop on the session-end bar: open 98
    // below the stop exits at the open and counts as a gap.
    const gapSeq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 102),
      flatBar("2026-01-06 11:45", 103),
      ["2026-01-06 12:45", 98, 99, 97, 98.5],
    ]);
    const gap = computeStrategy60mMa10ExitVariantsStats(gapSeq)
      .sessionEndExit;
    expect(gap.exitReasons.stopLoss.count).toBe(1);
    expect(gap.exitReasons.sessionEnd.count).toBe(0);
    expect(gap.gainPct.mean).toBeCloseTo((98 / 101 - 1) * 100, 10);
    expect(gap.gapThroughStop.count).toBe(1);
    expect(gap.gapThroughStop.meanGainPct).toBeCloseTo(
      (98 / 101 - 1) * 100,
      10,
    );
    expect(gap.gapThroughStop.shareOfStopLoss.sharePct).toBe(100);

    // MA10 priority: closes 108/109, last bar close 100.5
    // below MA10 101.75 with low 100.5 above the stop:
    // MA10 exit at the close, not sessionEnd (same price,
    // reason classified by priority).
    const ma10Seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 108),
      flatBar("2026-01-06 11:45", 109),
      ["2026-01-06 12:45", 104, 104, 100.5, 100.5],
    ]);
    const ma10 = computeStrategy60mMa10ExitVariantsStats(ma10Seq)
      .sessionEndExit;
    expect(ma10.trades).toBe(1);
    expect(ma10.exitReasons.ma10Exit.count).toBe(1);
    expect(ma10.exitReasons.sessionEnd.count).toBe(0);
    expect(ma10.gainPct.mean).toBeCloseTo((100.5 / 101 - 1) * 100, 10);
    expect(ma10.holdingBars.mean).toBe(3);
  });

  test("combined: night entry forced out at the night session end", () => {
    // Flat day session, night signal entry 101 at 16:00
    // (index 25), closes 103 through the night tail to the
    // 04:00 last bar (index 37), then the next day session
    // gaps open at 90. The combined and session-end runs exit
    // at the night-close 103 (holding 12); baseline/nightOnly
    // hold across and gap through the stop at 90 (holding 13).
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...DAY_STARTS.map((s) => flatBar(`2026-01-06 ${s}`, 100)),
      flatBar("2026-01-06 15:00", 99),
      flatBar("2026-01-06 16:00", 101),
      ...nightTimes("2026-01-06", "2026-01-07")
        .slice(2)
        .map((t) => flatBar(t, 103)),
      ["2026-01-07 08:45", 90, 91, 89, 90],
    ]);
    const stats = computeStrategy60mMa10ExitVariantsStats(seq);
    for (const run of [stats.sessionEndExit, stats.nightOnlySessionEnd]) {
      expect(run.trades).toBe(1);
      expect(run.entrySession.night.count).toBe(1);
      expect(run.entrySession.day.count).toBe(0);
      expect(run.exitReasons.sessionEnd.count).toBe(1);
      expect(run.gainPct.mean).toBeCloseTo((103 / 101 - 1) * 100, 10);
      expect(run.holdingBars.mean).toBe(12);
      expect(run.skippedLastBarSignals).toBe(0);
      expect(run.ignoredDaySignals).toBe(0);
      expect(run.gapThroughStop.count).toBe(0);
    }
    for (const run of [stats.baselineA, stats.nightOnly]) {
      expect(run.trades).toBe(1);
      expect(run.entrySession.night.count).toBe(1);
      expect(run.exitReasons.stopLoss.count).toBe(1);
      expect(run.gainPct.mean).toBeCloseTo((90 / 101 - 1) * 100, 10);
      expect(run.holdingBars.mean).toBe(13);
      expect(run.gapThroughStop.count).toBe(1);
    }
  });

  test("baseline reconciles with variant A; per-run reconciliation", () => {
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 105),
      flatBar("2026-01-06 11:45", 106),
      ["2026-01-06 12:45", 105, 105, 101.5, 102],
      flatBar("2026-01-06 15:00", 102),
      flatBar("2026-01-06 16:00", 104),
      ["2026-01-06 17:00", 103, 103, 100, 100],
    ]);
    const stats = computeStrategy60mMa10ExitVariantsStats(seq);
    expect(stats.coverage.barCount).toBe(27);
    expect(stats.coverage.firstBar?.taipei).toBe(
      "2026-01-05 08:45:00 Asia/Taipei",
    );
    expect(stats.costPct).toBe(0.03);
    expect(stats.reconciliation.baselineMatchesExistingVariantA).toBe(true);
    const a = computeStrategy60mMa10ExitStats(seq).variants.find(
      (v) => v.variant === "A",
    );
    if (!a) throw new Error("variant A missing");
    const base = stats.baselineA;
    expect(base.trades).toBe(a.trades);
    expect(base.winCount).toBe(a.winRate.count);
    expect(base.winRate.sharePct).toBe(a.winRate.sharePct);
    expect(base.lossCount).toBe(a.lossCount);
    expect(base.zeroCount).toBe(a.zeroCount);
    expect(base.gainPct.mean).toBe(a.gainPct.mean);
    expect(base.gainPct.median).toBe(a.gainPct.median);
    expect(base.gainPct.sumPctPoints).toBe(a.gainPct.sumPctPoints);
    expect(base.gainPct.netMeanAfterCostPct).toBe(
      a.gainPct.netMeanAfterCostPct,
    );
    expect(base.gainPct.netSumAfterCostPctPoints).toBe(
      a.gainPct.netSumAfterCostPctPoints,
    );
    expect(base.gainPct.maxDrawdownPctPoints).toBe(
      a.gainPct.maxDrawdownPctPoints,
    );
    expect(base.exitReasons.stopLoss.count).toBe(
      a.exitReasons.stopLoss?.count ?? -1,
    );
    expect(base.exitReasons.ma10Exit.count).toBe(a.exitReasons.ma10Exit.count);
    expect(base.exitReasons.endOfData.count).toBe(
      a.exitReasons.endOfData.count,
    );
    expect(stats.reconciliation.baselineTrades).toBe(a.trades);
    expect(stats.reconciliation.existingVariantATrades).toBe(a.trades);
    expect(stats.reconciliation.baselineGrossSumPctPoints).toBe(
      a.gainPct.sumPctPoints,
    );

    for (const run of [
      stats.baselineA,
      stats.nightOnly,
      stats.sessionEndExit,
      stats.nightOnlySessionEnd,
    ]) {
      const r = run.reconciliation;
      expect(r.exitReasonsMatchTrades).toBe(true);
      expect(r.exitReasonsTotal).toBe(run.trades);
      expect(r.winLossZeroMatchTrades).toBe(true);
      expect(r.winLossZeroTotal).toBe(run.trades);
      expect(r.grossSumMatchesMeanTimesTrades).toBe(true);
      expect(r.netSumMatchesGrossMinusCost).toBe(true);
      expect(r.entrySessionMatchesTrades).toBe(true);
      expect(r.entrySessionTotal).toBe(run.trades);
      expect(run.winCount + run.lossCount + run.zeroCount).toBe(run.trades);
      expect(
        run.entrySession.day.count +
          run.entrySession.night.count +
          run.entrySession.anomaly.count,
      ).toBe(run.trades);
    }

    // Wired into computeCrossUpStats; empty input well-formed.
    const wired = computeCrossUpStats([], seq);
    expect(wired.strategy60mMa10ExitVariants).toEqual(stats);
    expect(wired.method.strategy60mMa10ExitVariants).toBe(stats.notes);
    const empty = computeStrategy60mMa10ExitVariantsStats([]);
    expect(empty.coverage).toEqual({
      barCount: 0,
      firstBar: null,
      lastBar: null,
    });
    for (const run of [
      empty.baselineA,
      empty.nightOnly,
      empty.sessionEndExit,
      empty.nightOnlySessionEnd,
    ]) {
      expect(run.trades).toBe(0);
      expect(run.gainPct.mean).toBeNull();
      expect(run.gainPct.sumPctPoints).toBe(0);
      expect(run.gainPct.maxDrawdownPctPoints).toBeNull();
      expect(run.winRate.sharePct).toBe(0);
      expect(run.reconciliation.exitReasonsMatchTrades).toBe(true);
      expect(run.reconciliation.grossSumMatchesMeanTimesTrades).toBe(true);
    }
    expect(empty.reconciliation.baselineMatchesExistingVariantA).toBe(true);
    expect(
      computeCrossUpStats([]).strategy60mMa10ExitVariants.coverage.barCount,
    ).toBe(0);
  });
});

describe("variant A / night-only points P&L (strategy60mMa10ExitPoints)", () => {
  const DAY_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const NIGHT_EVENING_STARTS = [
    "15:00", "16:00", "17:00", "18:00", "19:00",
    "20:00", "21:00", "22:00", "23:00",
  ];
  const NIGHT_MORNING_STARTS = ["00:00", "01:00", "02:00", "03:00", "04:00"];
  type OhlcSpec = [string, number, number, number, number];
  const flatBar = (t: string, c: number): OhlcSpec => [t, c, c, c, c];
  const nightTimes = (date: string, nextDate: string): string[] => [
    ...NIGHT_EVENING_STARTS.map((s) => `${date} ${s}`),
    ...NIGHT_MORNING_STARTS.map((s) => `${nextDate} ${s}`),
  ];
  const warmupTimes = [
    ...DAY_STARTS.map((s) => `2026-01-05 ${s}`),
    ...nightTimes("2026-01-05", "2026-01-06"),
  ];
  const flatWarmup = (): OhlcSpec[] =>
    warmupTimes.map((t) => flatBar(t, 100));
  const signalDay: OhlcSpec[] = [
    ["2026-01-06 08:45", 99, 99, 99, 99],
    ["2026-01-06 09:45", 101, 101, 101, 101],
  ];

  test("two trades: gross/net/cost-pct points, drawdowns, win/loss", () => {
    // Same two-trade sequence as the strategy60mMa10Exit tests:
    // variant A trade 1 enters 101 (day) and exits by MA10 at
    // 102 (+1 point); trade 2 enters 107 (night) and gaps
    // through the stop to open 100 (-7 points). nightOnly
    // ignores the day signal and takes only trade 2.
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 108),
      flatBar("2026-01-06 11:45", 109),
      flatBar("2026-01-06 12:45", 104),
      flatBar("2026-01-06 15:00", 103),
      flatBar("2026-01-06 16:00", 102),
      flatBar("2026-01-06 17:00", 107),
      ["2026-01-06 18:00", 100, 101, 99, 100],
    ]);
    const stats = computeStrategy60mMa10ExitPointsStats(seq);
    expect(stats.coverage.barCount).toBe(seq.length);
    expect(stats.costPointsPerSide).toBe(2);
    expect(stats.costPointsPerTrade).toBe(4);
    expect(stats.costPct).toBe(0.03);

    const g1 = (102 / 101 - 1) * 100;
    const g2 = (100 / 107 - 1) * 100;
    const a = stats.variantA;
    expect(a.variant).toBe("A");
    expect(a.trades).toBe(2);
    expect(a.grossSumPctPoints).toBeCloseTo(g1 + g2, 10);
    expect(a.points.grossSum).toBe(-6);
    expect(a.points.grossMean).toBe(-3);
    expect(a.points.grossMedian).toBe(-3);
    // 4 points per trade: -6 - 8 = -14, mean -7.
    expect(a.points.netSumAfter4PointsCost).toBe(-14);
    expect(a.points.netMeanAfter4PointsCost).toBe(-7);
    // 0.03% of entry prices 101 + 107 = 0.0624 points.
    expect(a.points.costPctPointsSum).toBeCloseTo(208 * 0.0003, 10);
    expect(a.points.netSumAfterCostPctPoints).toBeCloseTo(
      -6 - 208 * 0.0003,
      10,
    );
    expect(a.points.netMeanAfterCostPctPoints).toBeCloseTo(
      (-6 - 208 * 0.0003) / 2,
      10,
    );
    // Gross curve: +1 then -6, drawdown 7. Net-of-4 curve:
    // -3 then -14 from the starting peak 0, drawdown 14.
    expect(a.points.maxDrawdownGross).toBe(7);
    expect(a.points.maxDrawdownNetAfter4PointsCost).toBe(14);
    expect(a.points.maxWin).toBe(1);
    expect(a.points.maxLoss).toBe(-7);
    expect(a.points.winCount).toBe(1);
    expect(a.points.lossCount).toBe(1);
    expect(a.points.zeroCount).toBe(0);
    expect(a.points.meanWin).toBe(1);
    expect(a.points.meanLoss).toBe(-7);

    const night = stats.nightOnly;
    expect(night.variant).toBe("nightOnly");
    expect(night.trades).toBe(1);
    expect(night.grossSumPctPoints).toBeCloseTo(g2, 10);
    expect(night.points.grossSum).toBe(-7);
    expect(night.points.grossMean).toBe(-7);
    expect(night.points.grossMedian).toBe(-7);
    expect(night.points.netSumAfter4PointsCost).toBe(-11);
    expect(night.points.netMeanAfter4PointsCost).toBe(-11);
    expect(night.points.costPctPointsSum).toBeCloseTo(107 * 0.0003, 10);
    expect(night.points.netSumAfterCostPctPoints).toBeCloseTo(
      -7 - 107 * 0.0003,
      10,
    );
    expect(night.points.maxDrawdownGross).toBe(7);
    expect(night.points.maxDrawdownNetAfter4PointsCost).toBe(11);
    expect(night.points.maxWin).toBe(-7);
    expect(night.points.maxLoss).toBe(-7);
    expect(night.points.winCount).toBe(0);
    expect(night.points.lossCount).toBe(1);
    expect(night.points.meanWin).toBeNull();
    expect(night.points.meanLoss).toBe(-7);

    // Reconciliation against the existing gain% paths.
    const existingA = computeStrategy60mMa10ExitStats(seq).variants.find(
      (v) => v.variant === "A",
    );
    if (!existingA) throw new Error("variant A missing");
    const existingNight =
      computeStrategy60mMa10ExitVariantsStats(seq).nightOnly;
    const r = stats.reconciliation;
    expect(r.variantATrades).toBe(existingA.trades);
    expect(r.existingVariantATrades).toBe(existingA.trades);
    expect(r.variantATradesMatch).toBe(true);
    expect(r.variantAGrossSumPctPoints).toBeCloseTo(
      existingA.gainPct.sumPctPoints,
      10,
    );
    expect(r.existingVariantAGrossSumPctPoints).toBeCloseTo(
      existingA.gainPct.sumPctPoints,
      10,
    );
    expect(r.variantAGrossSumPctMatches).toBe(true);
    expect(r.nightOnlyTrades).toBe(existingNight.trades);
    expect(r.existingNightOnlyTrades).toBe(existingNight.trades);
    expect(r.nightOnlyTradesMatch).toBe(true);
    expect(r.nightOnlyGrossSumPctPoints).toBeCloseTo(
      existingNight.gainPct.sumPctPoints,
      10,
    );
    expect(r.existingNightOnlyGrossSumPctPoints).toBeCloseTo(
      existingNight.gainPct.sumPctPoints,
      10,
    );
    expect(r.nightOnlyGrossSumPctMatches).toBe(true);

    // Wired into computeCrossUpStats.
    const wired = computeCrossUpStats([], seq);
    expect(wired.strategy60mMa10ExitPoints).toEqual(stats);
    expect(wired.method.strategy60mMa10ExitPoints).toBe(stats.notes);
  });

  test("fractional stop fill keeps decimal points, unrounded", () => {
    // Same sequence as the nightOnly variants test: variant A
    // enters 101 (day) and stops out at 100 (-1 point);
    // nightOnly ignores the day signal, enters 104 (night) and
    // stops out at its entry-bar MINMA 100.95 (-3.05 points).
    const seq = barsAtOhlc([
      ...flatWarmup(),
      ...signalDay,
      flatBar("2026-01-06 10:45", 105),
      flatBar("2026-01-06 11:45", 106),
      ["2026-01-06 12:45", 105, 105, 101.5, 102],
      flatBar("2026-01-06 15:00", 102),
      flatBar("2026-01-06 16:00", 104),
      ["2026-01-06 17:00", 103, 103, 100, 100],
    ]);
    const stats = computeStrategy60mMa10ExitPointsStats(seq);
    expect(stats.variantA.trades).toBe(1);
    expect(stats.variantA.points.grossSum).toBe(-1);
    expect(stats.variantA.points.netSumAfter4PointsCost).toBe(-5);
    expect(stats.variantA.points.maxDrawdownGross).toBe(1);
    expect(stats.variantA.points.maxDrawdownNetAfter4PointsCost).toBe(5);
    expect(stats.nightOnly.trades).toBe(1);
    expect(stats.nightOnly.points.grossSum).toBeCloseTo(-3.05, 10);
    expect(stats.nightOnly.points.grossMean).toBeCloseTo(-3.05, 10);
    expect(stats.nightOnly.points.grossMedian).toBeCloseTo(-3.05, 10);
    expect(stats.nightOnly.points.netSumAfter4PointsCost).toBeCloseTo(
      -7.05,
      10,
    );
    expect(stats.nightOnly.points.netMeanAfter4PointsCost).toBeCloseTo(
      -7.05,
      10,
    );
    expect(stats.nightOnly.points.maxDrawdownGross).toBeCloseTo(3.05, 10);
    expect(
      stats.nightOnly.points.maxDrawdownNetAfter4PointsCost,
    ).toBeCloseTo(7.05, 10);
    expect(stats.nightOnly.points.maxLoss).toBeCloseTo(-3.05, 10);
    expect(stats.reconciliation.variantATradesMatch).toBe(true);
    expect(stats.reconciliation.nightOnlyTradesMatch).toBe(true);
    expect(stats.reconciliation.variantAGrossSumPctMatches).toBe(true);
    expect(stats.reconciliation.nightOnlyGrossSumPctMatches).toBe(true);
  });

  test("empty input is well-formed", () => {
    const empty = computeStrategy60mMa10ExitPointsStats([]);
    expect(empty.coverage).toEqual({
      barCount: 0,
      firstBar: null,
      lastBar: null,
    });
    for (const run of [empty.variantA, empty.nightOnly]) {
      expect(run.trades).toBe(0);
      expect(run.grossSumPctPoints).toBe(0);
      expect(run.points.grossSum).toBe(0);
      expect(run.points.grossMean).toBeNull();
      expect(run.points.grossMedian).toBeNull();
      expect(run.points.netSumAfter4PointsCost).toBe(0);
      expect(run.points.netMeanAfter4PointsCost).toBeNull();
      expect(run.points.costPctPointsSum).toBe(0);
      expect(run.points.netSumAfterCostPctPoints).toBe(0);
      expect(run.points.netMeanAfterCostPctPoints).toBeNull();
      expect(run.points.maxDrawdownGross).toBeNull();
      expect(run.points.maxDrawdownNetAfter4PointsCost).toBeNull();
      expect(run.points.maxWin).toBeNull();
      expect(run.points.maxLoss).toBeNull();
      expect(run.points.winCount).toBe(0);
      expect(run.points.lossCount).toBe(0);
      expect(run.points.zeroCount).toBe(0);
      expect(run.points.meanWin).toBeNull();
      expect(run.points.meanLoss).toBeNull();
    }
    expect(empty.reconciliation.variantATradesMatch).toBe(true);
    expect(empty.reconciliation.nightOnlyTradesMatch).toBe(true);
    expect(empty.reconciliation.variantAGrossSumPctMatches).toBe(true);
    expect(empty.reconciliation.nightOnlyGrossSumPctMatches).toBe(true);
    expect(
      computeCrossUpStats([]).strategy60mMa10ExitPoints.coverage.barCount,
    ).toBe(0);
  });
});

describe("night-only robustness (strategy60mMa10ExitNightOnlyRobustness)", () => {
  const DAY_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const NIGHT_EVENING_STARTS = [
    "15:00", "16:00", "17:00", "18:00", "19:00",
    "20:00", "21:00", "22:00", "23:00",
  ];
  const NIGHT_MORNING_STARTS = ["00:00", "01:00", "02:00", "03:00", "04:00"];
  type OhlcSpec = [string, number, number, number, number];
  const flatBar = (t: string, c: number): OhlcSpec => [t, c, c, c, c];
  const addDays = (date: string, n: number): string => {
    const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
    const t = new Date(Date.UTC(y, m - 1, d) + n * 86400000);
    const pad = (v: number) => String(v).padStart(2, "0");
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  };
  const nightTimes = (date: string): string[] => [
    ...NIGHT_EVENING_STARTS.map((s) => `${date} ${s}`),
    ...NIGHT_MORNING_STARTS.map((s) => `${addDays(date, 1)} ${s}`),
  ];
  // One nightOnly episode starting on `date`: 24 flat-100 reset
  // bars (day + night + day; any cross-up among them lands in a
  // day session and is ignored by the night-only rule), then a
  // night signal on date+1 (15:00 close 99, 16:00 close 101,
  // entry 101, stop = entry MINMA = 100), then the exit bars as
  // [dayOffset from the entry date, "HH:mm", o, h, l, c].
  const episode = (
    date: string,
    exitBars: [number, string, number, number, number, number][],
  ): OhlcSpec[] => {
    const entryDate = addDays(date, 1);
    return [
      ...DAY_STARTS.map((s) => flatBar(`${date} ${s}`, 100)),
      ...nightTimes(date).map((t) => flatBar(t, 100)),
      ...DAY_STARTS.map((s) => flatBar(`${entryDate} ${s}`, 100)),
      flatBar(`${entryDate} 15:00`, 99),
      flatBar(`${entryDate} 16:00`, 101),
      ...exitBars.map(
        ([off, time, o, h, l, c]) =>
          [`${addDays(entryDate, off)} ${time}`, o, h, l, c] as OhlcSpec,
      ),
    ];
  };
  const flatExit = (
    specs: [number, string, number][],
  ): [number, string, number, number, number, number][] =>
    specs.map(([off, time, c]) => [off, time, c, c, c, c]);
  // MA10 exit at 110: gross +9 points.
  const win9 = flatExit([
    [0, "17:00", 120], [0, "18:00", 120], [0, "19:00", 120],
    [0, "20:00", 120], [0, "21:00", 120], [0, "22:00", 115],
    [0, "23:00", 110],
  ]);
  // MA10 exit at 170: gross +69 points.
  const win69 = flatExit([
    [0, "17:00", 150], [0, "18:00", 180], [0, "19:00", 200],
    [0, "20:00", 200], [0, "21:00", 200], [0, "22:00", 200],
    [0, "23:00", 200], [1, "00:00", 190], [1, "01:00", 170],
  ]);
  // MA10 exit at 102: gross +1 point (net -3 after the 4-point cost).
  const win1 = flatExit([
    [0, "17:00", 108], [0, "18:00", 109], [0, "19:00", 104],
    [0, "20:00", 103], [0, "21:00", 102],
  ]);
  // Gap through the 100 stop at open 90: gross -11 points.
  const gapLoss: [number, string, number, number, number, number][] = [
    [0, "17:00", 90, 91, 89, 90],
  ];
  // Non-gap stop exit at the stop price 100: gross -1 point.
  const stopLoss: [number, string, number, number, number, number][] = [
    [0, "17:00", 101, 101.5, 99.9, 99],
  ];

  test("eras/years/concentration/gap/drawdown recovery/streaks reconcile", () => {
    // Six night trades, entry years 2014/2018/2019/2022/2025/2026,
    // gross points +9/-11/-1/+1/+9/+69 (total +76, net +52).
    // Cumulative net: 5, -10, -15, -18, -13, 52: max drawdown 23
    // from the trade-1 peak (5) to the trade-4 trough (-18),
    // recovered at trade 6. Net losing streak trades 2-4 (the +1
    // gross win is a net loss); gross losing streak trades 2-3.
    const seq = barsAtOhlc([
      ...episode("2014-01-06", win9),
      ...episode("2018-01-08", gapLoss),
      ...episode("2019-01-07", stopLoss),
      ...episode("2022-01-10", win1),
      ...episode("2025-01-06", win9),
      ...episode("2026-01-05", win69),
    ]);
    const r = computeStrategy60mMa10ExitNightOnlyRobustness(seq);
    expect(r.variant).toBe("nightOnly");
    expect(r.costPointsPerTrade).toBe(4);
    expect(r.costPct).toBe(0.03);
    const o = r.overall;
    expect(o.trades).toBe(6);
    expect(o.winCount).toBe(4);
    expect(o.lossCount).toBe(2);
    expect(o.zeroCount).toBe(0);
    expect(o.winRate.count).toBe(4);
    expect(o.winRate.sharePct).toBeCloseTo((4 / 6) * 100, 10);
    expect(o.grossSumPoints).toBe(76);
    expect(o.netSumPoints).toBe(52);
    expect(o.netMeanPoints).toBeCloseTo(52 / 6, 10);
    const gains = [110, 90, 100, 102, 110, 170].map(
      (exit) => (exit / 101 - 1) * 100,
    );
    const grossPct = gains.reduce((a, b) => a + b, 0);
    expect(o.grossSumPctPoints).toBeCloseTo(grossPct, 10);
    expect(o.netSumPctPoints).toBeCloseTo(grossPct - 0.18, 10);
    expect(o.maxDrawdownNetPoints).toBe(23);
    expect(o.maxDrawdownGrossPoints).toBe(12);
    // Cumulative gain% peaks after trade 1, troughs after trade 3.
    const cumPct = gains.reduce<number[]>(
      (acc, g) => [...acc, (acc[acc.length - 1] ?? 0) + g],
      [],
    );
    expect(o.maxDrawdownPctPoints).toBeCloseTo(
      (cumPct[0] ?? 0) - (cumPct[2] ?? 0),
      10,
    );

    // Eras sum back to the totals.
    expect(r.eras.map((e) => e.label)).toEqual([
      "2011-2015", "2016-2020", "2021-2023", "2024-2026",
    ]);
    expect(r.eras.map((e) => e.trades)).toEqual([1, 2, 1, 2]);
    expect(r.eras.map((e) => e.winCount)).toEqual([1, 0, 1, 2]);
    expect(r.eras.map((e) => e.grossSumPoints)).toEqual([9, -12, 1, 78]);
    expect(r.eras.map((e) => e.netSumPoints)).toEqual([5, -20, -3, 70]);
    expect(r.eras[1]?.netMeanPoints).toBe(-10);
    expect(r.eras[3]?.winRate.sharePct).toBe(100);
    expect(r.eras[0]?.grossSumPctPoints).toBeCloseTo(gains[0] ?? 0, 10);
    expect(r.eras[0]?.netSumPctPoints).toBeCloseTo((gains[0] ?? 0) - 0.03, 10);
    expect(
      r.eras.reduce((a, e) => a + e.grossSumPoints, 0),
    ).toBe(o.grossSumPoints);
    expect(r.eras.reduce((a, e) => a + e.netSumPoints, 0)).toBe(o.netSumPoints);

    // Years 2011..2026 all listed.
    expect(r.years).toHaveLength(16);
    expect(r.years[0]?.year).toBe(2011);
    expect(r.years[15]?.year).toBe(2026);
    const yearOf = (y: number) => r.years.find((row) => row.year === y);
    expect(yearOf(2014)?.netSumPoints).toBe(5);
    expect(yearOf(2018)?.grossSumPoints).toBe(-11);
    expect(yearOf(2018)?.netSumPoints).toBe(-15);
    expect(yearOf(2019)?.netSumPoints).toBe(-5);
    expect(yearOf(2022)?.grossSumPoints).toBe(1);
    expect(yearOf(2022)?.netNegative).toBe(true);
    expect(yearOf(2015)?.trades).toBe(0);
    expect(yearOf(2015)?.netMeanPoints).toBeNull();
    expect(yearOf(2015)?.netNegative).toBe(false);
    expect(r.negativeNetYears).toEqual([2018, 2019, 2022]);
    expect(r.worstYear).toEqual({ year: 2018, trades: 1, netSumPoints: -15 });
    expect(r.bestYear).toEqual({ year: 2026, trades: 1, netSumPoints: 65 });

    // Concentration by gross points: 69, 9, 9, 1, -1, -11.
    const c = r.concentration;
    expect(c.grossSumPoints).toBe(76);
    expect(c.top5.count).toBe(5);
    expect(c.top5.sumPoints).toBe(87);
    expect(c.top5.shareOfGrossSumPct).toBeCloseTo((87 / 76) * 100, 10);
    expect(c.top10.count).toBe(6);
    expect(c.top10.sumPoints).toBe(76);
    expect(c.top10.shareOfGrossSumPct).toBeCloseTo(100, 10);
    expect(c.top20.count).toBe(6);
    expect(c.top10.trades[0]?.grossPoints).toBe(69);
    expect(c.top10.trades[0]?.entryTime.taipei).toBe(
      "2026-01-06 16:00:00 Asia/Taipei",
    );
    expect(c.top10.trades[0]?.exitReason).toBe("ma10Exit");
    // The two +9 trades tie-break by entry order (2014 before 2025).
    expect(c.top10.trades[1]?.entryTime.taipei).toBe(
      "2014-01-07 16:00:00 Asia/Taipei",
    );
    expect(c.top10.trades[2]?.entryTime.taipei).toBe(
      "2025-01-07 16:00:00 Asia/Taipei",
    );
    expect(c.exTop10.trades).toBe(0);
    expect(c.exTop10.netMeanPoints).toBeNull();
    expect(c.exTop10.netTurnsNegative).toBe(false);

    // Gain% concentration: every entry is 101, so the gain%
    // ranking matches the points ranking (69/101, 9/101, 9/101,
    // 1/101, -1/101, -11/101 in % terms).
    const cp = r.concentrationPct;
    const rankedGains = [170, 110, 110, 102, 100, 90].map(
      (exit) => (exit / 101 - 1) * 100,
    );
    expect(cp.grossSumPctPoints).toBeCloseTo(grossPct, 10);
    expect(cp.top5.count).toBe(5);
    expect(cp.top5.sumPctPoints).toBeCloseTo(
      rankedGains.slice(0, 5).reduce((a, b) => a + b, 0),
      10,
    );
    expect(cp.top5.shareOfGrossSumPct).toBeCloseTo(
      (cp.top5.sumPctPoints / grossPct) * 100,
      10,
    );
    expect(cp.top10.count).toBe(6);
    expect(cp.top10.sumPctPoints).toBeCloseTo(grossPct, 10);
    expect(cp.top10.shareOfGrossSumPct).toBeCloseTo(100, 10);
    expect(cp.top20.count).toBe(6);
    expect(cp.top10.trades[0]?.entryPrice).toBe(101);
    expect(cp.top10.trades[0]?.exitPrice).toBe(170);
    expect(cp.top10.trades[0]?.gainPct).toBeCloseTo(rankedGains[0] ?? 0, 10);
    expect(cp.top10.trades[1]?.entryTime.taipei).toBe(
      "2014-01-07 16:00:00 Asia/Taipei",
    );
    expect(cp.pointsRankedTop10.count).toBe(6);
    expect(cp.pointsRankedTop10.sumPctPoints).toBeCloseTo(grossPct, 10);
    expect(cp.pointsRankedTop10.shareOfGrossSumPct).toBeCloseTo(100, 10);
    expect(cp.exTop10Pct.trades).toBe(0);
    expect(cp.exTop10Pct.grossSumPctPoints).toBe(0);
    expect(cp.exTop10Pct.netSumPctPoints).toBe(0);
    expect(cp.exTop10Pct.netMeanPct).toBeNull();
    expect(cp.exTop10Pct.netTurnsNegative).toBe(false);

    // Entry-price levels: all six entries at 101 (2018 + 2019
    // pooled, one in 2026).
    const level = r.entryPriceLevel;
    expect(level.overall).toEqual({ trades: 6, meanEntryPrice: 101 });
    expect(level.pooled2017_2019).toEqual({
      trades: 2,
      meanEntryPrice: 101,
    });
    expect(level.year2026).toEqual({ trades: 1, meanEntryPrice: 101 });
    expect(level.ratio2026ToOverall).toBe(1);
    expect(level.ratio2026To2017_2019).toBe(1);

    // 2026 divergence: the single +69-point trade at entry 101.
    const div = r.year2026Divergence;
    expect(div.trades).toBe(1);
    expect(div.grossSumPctPoints).toBeCloseTo(gains[5] ?? 0, 10);
    expect(div.netSumPctPoints).toBeCloseTo((gains[5] ?? 0) - 0.03, 10);
    expect(div.grossSumPoints).toBe(69);
    expect(div.netSumPoints).toBe(65);
    expect(div.meanEntryPrice).toBe(101);
    expect(div.effectiveEntryLevel2026).toBeCloseTo(101, 10);
    expect(div.counterfactualGrossPointsAt2017_2019Level).toBeCloseTo(69, 10);
    expect(div.counterfactualNetPointsAt2017_2019Level).toBeCloseTo(65, 10);
    expect(div.effectiveEntryLevelOverall).toBeCloseTo(
      76 / (grossPct / 100),
      10,
    );

    // Gap-through-stop: one of two stop exits gapped.
    const gap = r.gapThroughStop;
    expect(gap.stopLossTrades).toBe(2);
    expect(gap.count).toBe(1);
    expect(gap.shareOfStopLoss.sharePct).toBe(50);
    expect(gap.shareOfAllTrades.sharePct).toBeCloseTo(100 / 6, 10);
    expect(gap.sumPoints).toBe(-11);
    expect(gap.meanPoints).toBe(-11);
    expect(gap.sumPctPoints).toBeCloseTo(gains[1] ?? 0, 10);
    expect(gap.meanGainPct).toBeCloseTo(gains[1] ?? 0, 10);

    // Drawdown pain: peak trade 1 (exit 2014-01-07 23:00),
    // trough trade 4 (exit 2022-01-11 21:00), recovery trade 6
    // (exit 2026-01-07 01:00).
    const dd = r.drawdown;
    expect(dd.maxDrawdownNetPoints).toBe(23);
    expect(dd.peak).toEqual({
      value: 5,
      isStart: false,
      tradeNo: 1,
      time: {
        epochSec: taipeiTs("2014-01-07 23:00") / 1000,
        taipei: "2014-01-07 23:00:00 Asia/Taipei",
      },
    });
    expect(dd.trough?.value).toBe(-18);
    expect(dd.trough?.tradeNo).toBe(4);
    expect(dd.trough?.time.taipei).toBe("2022-01-11 21:00:00 Asia/Taipei");
    expect(dd.tradesPeakToTrough).toBe(3);
    expect(dd.peakToTroughDays).toBeCloseTo(
      (taipeiTs("2022-01-11 21:00") - taipeiTs("2014-01-07 23:00")) / 86400000,
      10,
    );
    expect(dd.recovery.recovered).toBe(true);
    expect(dd.recovery.tradeNo).toBe(6);
    expect(dd.recovery.time?.taipei).toBe("2026-01-07 01:00:00 Asia/Taipei");
    expect(dd.recovery.underwaterDays).toBeCloseTo(
      (taipeiTs("2026-01-07 01:00") - taipeiTs("2014-01-07 23:00")) / 86400000,
      10,
    );
    expect(dd.recovery.finalCumulativeNetPoints).toBe(52);
    expect(dd.recovery.shortfallFromPeakPoints).toBe(5 - 52);

    // Longest losing streaks differ by basis.
    const net = r.longestLosingStreak.net;
    expect(net.count).toBe(3);
    expect(net.startTradeNo).toBe(2);
    expect(net.endTradeNo).toBe(4);
    expect(net.startEntryTime?.taipei).toBe("2018-01-09 16:00:00 Asia/Taipei");
    expect(net.startExitTime?.taipei).toBe("2018-01-09 17:00:00 Asia/Taipei");
    expect(net.endEntryTime?.taipei).toBe("2022-01-11 16:00:00 Asia/Taipei");
    expect(net.endExitTime?.taipei).toBe("2022-01-11 21:00:00 Asia/Taipei");
    expect(net.grossSumPoints).toBe(-11);
    expect(net.netSumPoints).toBe(-23);
    const gross = r.longestLosingStreak.gross;
    expect(gross.count).toBe(2);
    expect(gross.startTradeNo).toBe(2);
    expect(gross.endTradeNo).toBe(3);
    expect(gross.grossSumPoints).toBe(-12);
    expect(gross.netSumPoints).toBe(-20);

    // Reconciliation, including against the existing nightOnly
    // gain% and points statistics over the identical trades.
    const rec = r.reconciliation;
    expect(rec.erasMatchTotal).toBe(true);
    expect(rec.yearsMatchTotal).toBe(true);
    expect(rec.outsideEraTrades).toBe(0);
    expect(rec.outsideYearRangeTrades).toBe(0);
    expect(rec.tradesMatchExistingNightOnly).toBe(true);
    expect(rec.winCountMatchesExistingNightOnly).toBe(true);
    expect(rec.grossSumPctMatchesExistingNightOnly).toBe(true);
    expect(rec.gapCountMatchesExistingNightOnly).toBe(true);
    expect(rec.gapSumPctMatchesExistingNightOnly).toBe(true);
    expect(rec.grossSumPointsMatchesExistingPoints).toBe(true);
    expect(rec.netSumPointsMatchesExistingPoints).toBe(true);
    expect(rec.maxDrawdownNetMatchesExistingPoints).toBe(true);
    const existingNight =
      computeStrategy60mMa10ExitVariantsStats(seq).nightOnly;
    expect(o.trades).toBe(existingNight.trades);
    expect(o.winCount).toBe(existingNight.winCount);
    expect(o.grossSumPctPoints).toBeCloseTo(
      existingNight.gainPct.sumPctPoints,
      10,
    );
    const existingPoints =
      computeStrategy60mMa10ExitPointsStats(seq).nightOnly;
    expect(o.grossSumPoints).toBe(existingPoints.points.grossSum);
    expect(o.netSumPoints).toBe(existingPoints.points.netSumAfter4PointsCost);
    expect(o.maxDrawdownNetPoints).toBe(
      existingPoints.points.maxDrawdownNetAfter4PointsCost,
    );

    // Wired into computeCrossUpStats.
    const wired = computeCrossUpStats([], seq);
    expect(wired.strategy60mMa10ExitNightOnlyRobustness).toEqual(r);
    expect(wired.method.strategy60mMa10ExitNightOnlyRobustness).toBe(r.notes);
  });

  test("concentration ex-top-10 turns negative; drawdown unrecovered", () => {
    // Twelve 2026 night trades: one +69 then eleven -1 stops.
    // Gross total 58; top 5 = 65, top 10 = 60, ex-top-10 leaves
    // two -1 trades (net -10). Cumulative net peaks at 65 after
    // trade 1 and falls to 10, never recovering.
    const specs: OhlcSpec[] = [...episode("2026-01-05", win69)];
    for (let i = 1; i < 12; i++) {
      specs.push(...episode(addDays("2026-01-05", i * 14), stopLoss));
    }
    const r = computeStrategy60mMa10ExitNightOnlyRobustness(barsAtOhlc(specs));
    expect(r.overall.trades).toBe(12);
    expect(r.overall.winCount).toBe(1);
    expect(r.overall.grossSumPoints).toBe(58);
    expect(r.overall.netSumPoints).toBe(10);
    const c = r.concentration;
    expect(c.top5.sumPoints).toBe(65);
    expect(c.top5.shareOfGrossSumPct).toBeCloseTo((65 / 58) * 100, 10);
    expect(c.top10.sumPoints).toBe(60);
    expect(c.top10.shareOfGrossSumPct).toBeCloseTo((60 / 58) * 100, 10);
    expect(c.top20.count).toBe(12);
    expect(c.top20.sumPoints).toBe(58);
    expect(c.exTop10.trades).toBe(2);
    expect(c.exTop10.grossSumPoints).toBe(-2);
    expect(c.exTop10.netSumPoints).toBe(-10);
    expect(c.exTop10.netMeanPoints).toBe(-5);
    expect(c.exTop10.netTurnsNegative).toBe(true);
    // Gain% basis, all entries at 101: one +69/101 trade and
    // eleven -1/101 stops.
    const winGainPct = (170 / 101 - 1) * 100;
    const stopGainPct = (100 / 101 - 1) * 100;
    const grossPct12 = winGainPct + 11 * stopGainPct;
    const cp = r.concentrationPct;
    expect(cp.grossSumPctPoints).toBeCloseTo(grossPct12, 10);
    expect(cp.top5.sumPctPoints).toBeCloseTo(winGainPct + 4 * stopGainPct, 10);
    expect(cp.top5.shareOfGrossSumPct).toBeCloseTo(
      ((winGainPct + 4 * stopGainPct) / grossPct12) * 100,
      10,
    );
    expect(cp.top10.sumPctPoints).toBeCloseTo(winGainPct + 9 * stopGainPct, 10);
    expect(cp.top20.count).toBe(12);
    expect(cp.top20.sumPctPoints).toBeCloseTo(grossPct12, 10);
    expect(cp.pointsRankedTop10.sumPctPoints).toBeCloseTo(
      winGainPct + 9 * stopGainPct,
      10,
    );
    expect(cp.exTop10Pct.trades).toBe(2);
    expect(cp.exTop10Pct.grossSumPctPoints).toBeCloseTo(2 * stopGainPct, 10);
    expect(cp.exTop10Pct.netSumPctPoints).toBeCloseTo(2 * stopGainPct - 0.06, 10);
    expect(cp.exTop10Pct.netMeanPct).toBeCloseTo(stopGainPct - 0.03, 10);
    expect(cp.exTop10Pct.netTurnsNegative).toBe(true);
    // All twelve entries are 2026 at 101; no 2017-2019 trades.
    expect(r.entryPriceLevel.overall).toEqual({
      trades: 12,
      meanEntryPrice: 101,
    });
    expect(r.entryPriceLevel.pooled2017_2019).toEqual({
      trades: 0,
      meanEntryPrice: null,
    });
    expect(r.entryPriceLevel.year2026).toEqual({
      trades: 12,
      meanEntryPrice: 101,
    });
    expect(r.entryPriceLevel.ratio2026ToOverall).toBe(1);
    expect(r.entryPriceLevel.ratio2026To2017_2019).toBeNull();
    const div = r.year2026Divergence;
    expect(div.trades).toBe(12);
    expect(div.grossSumPctPoints).toBeCloseTo(grossPct12, 10);
    expect(div.netSumPctPoints).toBeCloseTo(grossPct12 - 0.36, 10);
    expect(div.grossSumPoints).toBe(58);
    expect(div.netSumPoints).toBe(10);
    expect(div.meanEntryPrice).toBe(101);
    expect(div.effectiveEntryLevel2026).toBeCloseTo(101, 10);
    expect(div.counterfactualGrossPointsAt2017_2019Level).toBeNull();
    expect(div.counterfactualNetPointsAt2017_2019Level).toBeNull();
    expect(div.effectiveEntryLevelOverall).toBeCloseTo(101, 10);
    expect(r.eras[3]?.trades).toBe(12);
    expect(r.reconciliation.erasMatchTotal).toBe(true);
    expect(r.reconciliation.yearsMatchTotal).toBe(true);
    const dd = r.drawdown;
    expect(dd.maxDrawdownNetPoints).toBe(55);
    expect(dd.peak?.value).toBe(65);
    expect(dd.peak?.tradeNo).toBe(1);
    expect(dd.trough?.value).toBe(10);
    expect(dd.trough?.tradeNo).toBe(12);
    expect(dd.tradesPeakToTrough).toBe(11);
    expect(dd.recovery.recovered).toBe(false);
    expect(dd.recovery.time).toBeNull();
    expect(dd.recovery.underwaterDays).toBeNull();
    expect(dd.recovery.finalCumulativeNetPoints).toBe(10);
    expect(dd.recovery.shortfallFromPeakPoints).toBe(55);
    expect(r.longestLosingStreak.net.count).toBe(11);
    expect(r.longestLosingStreak.gross.count).toBe(11);
    expect(r.longestLosingStreak.net.startTradeNo).toBe(2);
    expect(r.longestLosingStreak.net.endTradeNo).toBe(12);
    expect(r.gapThroughStop.count).toBe(0);
    expect(r.gapThroughStop.stopLossTrades).toBe(11);
  });

  test("gain% ranking diverges from points ranking at higher entry levels", () => {
    // Scaling every price by 10 keeps gain% identical and
    // multiplies points by 10: the 2017/2019 scaled win9 trades
    // enter at 1010 and gain +90 points / +8.91%, while the
    // 2026 win69 trade enters at 101 and gains +69 points /
    // +68.32%. Points rank the scaled trades first; gain%
    // ranks the 2026 trade first.
    const scaled = (specs: OhlcSpec[]): OhlcSpec[] =>
      specs.map(([t, o, h, l, c]) => [t, o * 10, h * 10, l * 10, c * 10]);
    const r = computeStrategy60mMa10ExitNightOnlyRobustness(
      barsAtOhlc([
        ...scaled(episode("2017-01-09", win9)),
        ...scaled(episode("2019-01-07", win9)),
        ...episode("2026-01-05", win69),
        ...episode("2026-02-02", stopLoss),
      ]),
    );
    expect(r.overall.trades).toBe(4);
    expect(r.overall.grossSumPoints).toBe(248);
    const scaledGainPct = (1100 / 1010 - 1) * 100;
    const winGainPct = (170 / 101 - 1) * 100;
    const stopGainPct = (100 / 101 - 1) * 100;
    const grossPct = 2 * scaledGainPct + winGainPct + stopGainPct;
    expect(r.overall.grossSumPctPoints).toBeCloseTo(grossPct, 10);

    // Points ranking leads with a +90 scaled trade; gain%
    // ranking leads with the 2026 +68.32% trade, then the two
    // +8.91% scaled trades in entry order.
    expect(r.concentration.top5.trades[0]?.grossPoints).toBe(90);
    expect(r.concentration.top5.trades[0]?.entryPrice).toBe(1010);
    const cp = r.concentrationPct;
    expect(cp.top5.count).toBe(4);
    expect(cp.top5.sumPctPoints).toBeCloseTo(grossPct, 10);
    expect(cp.top5.shareOfGrossSumPct).toBeCloseTo(100, 10);
    expect(cp.top5.trades[0]?.entryPrice).toBe(101);
    expect(cp.top5.trades[0]?.grossPoints).toBe(69);
    expect(cp.top5.trades[0]?.gainPct).toBeCloseTo(winGainPct, 10);
    expect(cp.top5.trades[1]?.entryTime.taipei).toBe(
      "2017-01-10 16:00:00 Asia/Taipei",
    );
    expect(cp.top5.trades[2]?.entryTime.taipei).toBe(
      "2019-01-08 16:00:00 Asia/Taipei",
    );
    expect(cp.top5.trades[3]?.gainPct).toBeCloseTo(stopGainPct, 10);
    expect(cp.pointsRankedTop10.count).toBe(4);
    expect(cp.pointsRankedTop10.sumPctPoints).toBeCloseTo(grossPct, 10);
    expect(cp.pointsRankedTop10.trades[0]?.grossPoints).toBe(90);
    expect(cp.exTop10Pct.trades).toBe(0);
    expect(cp.exTop10Pct.netMeanPct).toBeNull();

    // Entry levels: overall (1010+1010+101+101)/4 = 555.5,
    // 2017-2019 pooled 1010, 2026 at 101.
    const level = r.entryPriceLevel;
    expect(level.overall).toEqual({ trades: 4, meanEntryPrice: 555.5 });
    expect(level.pooled2017_2019).toEqual({
      trades: 2,
      meanEntryPrice: 1010,
    });
    expect(level.year2026).toEqual({ trades: 2, meanEntryPrice: 101 });
    expect(level.ratio2026ToOverall).toBeCloseTo(101 / 555.5, 10);
    expect(level.ratio2026To2017_2019).toBeCloseTo(0.1, 10);

    // 2026 divergence: +68 points on +67.33 pct points at
    // entry 101; at the 2017-2019 level (1010) the same gain%
    // sum would be 680 gross / 672 net points.
    const div = r.year2026Divergence;
    const grossPct2026 = winGainPct + stopGainPct;
    expect(div.trades).toBe(2);
    expect(div.grossSumPctPoints).toBeCloseTo(grossPct2026, 10);
    expect(div.netSumPctPoints).toBeCloseTo(grossPct2026 - 0.06, 10);
    expect(div.grossSumPoints).toBe(68);
    expect(div.netSumPoints).toBe(60);
    expect(div.meanEntryPrice).toBe(101);
    expect(div.effectiveEntryLevel2026).toBeCloseTo(101, 10);
    expect(div.counterfactualGrossPointsAt2017_2019Level).toBeCloseTo(680, 10);
    expect(div.counterfactualNetPointsAt2017_2019Level).toBeCloseTo(672, 10);
    expect(div.effectiveEntryLevelOverall).toBeCloseTo(
      248 / (grossPct / 100),
      10,
    );
  });

  test("empty input is well-formed", () => {
    const empty = computeStrategy60mMa10ExitNightOnlyRobustness([]);
    expect(empty.coverage).toEqual({
      barCount: 0,
      firstBar: null,
      lastBar: null,
    });
    expect(empty.overall.trades).toBe(0);
    expect(empty.overall.winCount).toBe(0);
    expect(empty.overall.grossSumPoints).toBe(0);
    expect(empty.overall.netMeanPoints).toBeNull();
    expect(empty.overall.maxDrawdownNetPoints).toBeNull();
    expect(empty.eras).toHaveLength(4);
    expect(empty.years).toHaveLength(16);
    expect(empty.negativeNetYears).toEqual([]);
    expect(empty.worstYear).toBeNull();
    expect(empty.bestYear).toBeNull();
    expect(empty.concentration.top5.count).toBe(0);
    expect(empty.concentration.top10.shareOfGrossSumPct).toBeNull();
    expect(empty.concentration.exTop10.trades).toBe(0);
    expect(empty.concentrationPct.grossSumPctPoints).toBe(0);
    expect(empty.concentrationPct.top5.count).toBe(0);
    expect(empty.concentrationPct.top5.sumPctPoints).toBe(0);
    expect(empty.concentrationPct.top10.shareOfGrossSumPct).toBeNull();
    expect(empty.concentrationPct.top20.count).toBe(0);
    expect(empty.concentrationPct.pointsRankedTop10.count).toBe(0);
    expect(empty.concentrationPct.pointsRankedTop10.shareOfGrossSumPct).toBeNull();
    expect(empty.concentrationPct.exTop10Pct.trades).toBe(0);
    expect(empty.concentrationPct.exTop10Pct.netMeanPct).toBeNull();
    expect(empty.concentrationPct.exTop10Pct.netTurnsNegative).toBe(false);
    expect(empty.entryPriceLevel.overall).toEqual({
      trades: 0,
      meanEntryPrice: null,
    });
    expect(empty.entryPriceLevel.pooled2017_2019.meanEntryPrice).toBeNull();
    expect(empty.entryPriceLevel.year2026.meanEntryPrice).toBeNull();
    expect(empty.entryPriceLevel.ratio2026ToOverall).toBeNull();
    expect(empty.entryPriceLevel.ratio2026To2017_2019).toBeNull();
    expect(empty.year2026Divergence.trades).toBe(0);
    expect(empty.year2026Divergence.grossSumPctPoints).toBe(0);
    expect(empty.year2026Divergence.netSumPctPoints).toBe(0);
    expect(empty.year2026Divergence.grossSumPoints).toBe(0);
    expect(empty.year2026Divergence.netSumPoints).toBe(0);
    expect(empty.year2026Divergence.meanEntryPrice).toBeNull();
    expect(empty.year2026Divergence.effectiveEntryLevel2026).toBeNull();
    expect(
      empty.year2026Divergence.counterfactualGrossPointsAt2017_2019Level,
    ).toBeNull();
    expect(
      empty.year2026Divergence.counterfactualNetPointsAt2017_2019Level,
    ).toBeNull();
    expect(empty.year2026Divergence.effectiveEntryLevelOverall).toBeNull();
    expect(empty.gapThroughStop.count).toBe(0);
    expect(empty.gapThroughStop.meanPoints).toBeNull();
    expect(empty.drawdown.maxDrawdownNetPoints).toBeNull();
    expect(empty.drawdown.peak).toBeNull();
    expect(empty.drawdown.trough).toBeNull();
    expect(empty.drawdown.recovery.recovered).toBe(false);
    expect(empty.drawdown.recovery.finalCumulativeNetPoints).toBe(0);
    expect(empty.longestLosingStreak.net.count).toBe(0);
    expect(empty.longestLosingStreak.net.startEntryTime).toBeNull();
    expect(empty.longestLosingStreak.gross.count).toBe(0);
    expect(empty.reconciliation.erasMatchTotal).toBe(true);
    expect(empty.reconciliation.yearsMatchTotal).toBe(true);
    expect(empty.reconciliation.tradesMatchExistingNightOnly).toBe(true);
    expect(
      computeCrossUpStats([]).strategy60mMa10ExitNightOnlyRobustness.overall
        .trades,
    ).toBe(0);
  });
});

describe("daily variant A (strategy1dMa10Exit)", () => {
  // Daily bars on consecutive calendar days from 2026-01-05,
  // stamped 08:45 Taipei (the daily simulation has no session
  // split, so only the sequence order matters).
  const daily = (specs: [number, number, number, number][]): CrossUpBar[] =>
    specs.map(([o, h, l, c], i) => {
      const t = new Date(Date.UTC(2026, 0, 5 + i));
      const pad = (v: number) => String(v).padStart(2, "0");
      const date = `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
      return { ts: taipeiTs(`${date} 08:45`), o, h, l, c };
    });
  const flatDaily = (n: number, c = 100): [number, number, number, number][] =>
    Array.from({ length: n }, () => [c, c, c, c] as [number, number, number, number]);
  // 19 flat 100s then a 99 close: the next bar closing at 101 is
  // a cross-up signal (MAXMA = MINMA = MA10 = 100), entry 101,
  // stop 100.
  const signalWarmupDaily: [number, number, number, number][] = [
    ...flatDaily(19),
    [99, 99, 99, 99],
    [101, 101, 101, 101],
  ];

  test("warm-up 20 bars: signal needs both MAXMA values defined", () => {
    // 18 flats + 99 + 101 is only 20 bars: MAXMA is first defined
    // at index 19, so the 101 bar has no previous MAXMA and
    // cannot signal, even though the price pattern matches.
    const short = computeStrategy1dMa10ExitStats(
      daily([...flatDaily(18), [99, 99, 99, 99], [101, 101, 101, 101], [90, 91, 89, 90]]),
    );
    expect(short.coverage.barCount).toBe(21);
    expect(short.trades).toBe(0);
    expect(short.winRate.sharePct).toBe(0);
    expect(short.gainPct.mean).toBeNull();
    expect(short.points.grossSum).toBe(0);
    // One more warm-up bar and the same pattern enters at 101
    // and gaps through the stop (see next test).
    const full = computeStrategy1dMa10ExitStats(
      daily([...signalWarmupDaily, [90, 91, 89, 90]]),
    );
    expect(full.trades).toBe(1);
  });

  test("gap through the stop exits at the open", () => {
    const s = computeStrategy1dMa10ExitStats(
      daily([...signalWarmupDaily, [90, 91, 89, 90]]),
    );
    expect(s.trades).toBe(1);
    expect(s.winCount).toBe(0);
    expect(s.lossCount).toBe(1);
    expect(s.exitReasons.stopLoss).toEqual({ count: 1, share: 1, sharePct: 100 });
    expect(s.exitReasons.ma10Exit.count).toBe(0);
    // Exit at the gap open 90, not the stop price 100.
    expect(s.points.grossSum).toBe(-11);
    expect(s.points.netSumAfter4PointsCost).toBe(-15);
    expect(s.gainPct.mean).toBeCloseTo((90 / 101 - 1) * 100, 10);
    expect(s.holdingBars.mean).toBe(1);
    expect(s.stopDistancePct.mean).toBeCloseTo((1 / 101) * 100, 10);
    expect(s.openAtEndCount).toBe(0);
  });

  test("same-bar double trigger: stop takes priority over MA10", () => {
    // Bar after entry: open 101, low 99 <= stop 100, close 99
    // below MA10 99.9. Both trigger; the exit is the stop fill
    // min(100, open 101) = 100, classified stopLoss.
    const s = computeStrategy1dMa10ExitStats(
      daily([...signalWarmupDaily, [101, 101.5, 99, 99]]),
    );
    expect(s.trades).toBe(1);
    expect(s.exitReasons.stopLoss.count).toBe(1);
    expect(s.exitReasons.ma10Exit.count).toBe(0);
    expect(s.points.grossSum).toBe(-1);
    expect(s.gainPct.mean).toBeCloseTo((100 / 101 - 1) * 100, 10);
  });

  test("no re-entry while holding; MA10 exit after a held cross-up", () => {
    // Entry 101, closes 105/106, dip to 102 (below MAXMA, above
    // MA10, low 101.5 above the stop), cross back up to 104
    // while holding (ignored), then close 100 with low 100.5
    // above the stop: MA10 exit at 100, one trade only.
    const s = computeStrategy1dMa10ExitStats(
      daily([
        ...signalWarmupDaily,
        [101, 105, 101, 105],
        [105, 106, 105, 106],
        [105, 105, 101.5, 102],
        [102, 104, 102, 104],
        [103, 103, 100.5, 100],
      ]),
    );
    expect(s.trades).toBe(1);
    expect(s.exitReasons.ma10Exit.count).toBe(1);
    expect(s.exitReasons.stopLoss.count).toBe(0);
    expect(s.points.grossSum).toBe(-1);
    expect(s.holdingBars.mean).toBe(5);
  });

  test("open at data end settles at the last close", () => {
    const s = computeStrategy1dMa10ExitStats(
      daily([...signalWarmupDaily, [102, 105, 102, 105]]),
    );
    expect(s.trades).toBe(1);
    expect(s.exitReasons.endOfData.count).toBe(1);
    expect(s.openAtEndCount).toBe(1);
    expect(s.points.grossSum).toBe(4);
    expect(s.winCount).toBe(1);
    expect(s.holdingBars.mean).toBe(1);
    // Entry on the very last bar: settled at its own close,
    // holding 0, gain 0 (a zero trade).
    const lastBarEntry = computeStrategy1dMa10ExitStats(
      daily(signalWarmupDaily),
    );
    expect(lastBarEntry.trades).toBe(1);
    expect(lastBarEntry.zeroCount).toBe(1);
    expect(lastBarEntry.points.grossSum).toBe(0);
    expect(lastBarEntry.holdingBars.mean).toBe(0);
    expect(lastBarEntry.exitReasons.endOfData.count).toBe(1);
  });

  test("two trades: gain% and points statistics, drawdowns", () => {
    // Trade 1 enters 101, MA10-exits at 102 (+1 point); trade 2
    // enters 107 (stop = entry MINMA 101.65) and gaps through
    // the stop to open 100 (-7 points).
    const seq = daily([
      ...signalWarmupDaily,
      [108, 108, 108, 108],
      [109, 109, 109, 109],
      [104, 104, 104, 104],
      [103, 103, 103, 103],
      [102, 102, 102, 102],
      [107, 107, 107, 107],
      [100, 101, 99, 100],
    ]);
    const s = computeStrategy1dMa10ExitStats(seq);
    const g1 = (102 / 101 - 1) * 100;
    const g2 = (100 / 107 - 1) * 100;
    expect(s.coverage.barCount).toBe(seq.length);
    expect(s.coverage.firstBar?.taipei).toBe("2026-01-05 08:45:00 Asia/Taipei");
    expect(s.costPct).toBe(0.03);
    expect(s.costPointsPerTrade).toBe(4);
    expect(s.trades).toBe(2);
    expect(s.winCount).toBe(1);
    expect(s.lossCount).toBe(1);
    expect(s.zeroCount).toBe(0);
    expect(s.winRate).toEqual({ count: 1, share: 0.5, sharePct: 50 });
    expect(s.gainPct.mean).toBeCloseTo((g1 + g2) / 2, 10);
    expect(s.gainPct.median).toBeCloseTo((g1 + g2) / 2, 10);
    expect(s.gainPct.p10).toBeCloseTo(g2 + 0.1 * (g1 - g2), 10);
    expect(s.gainPct.p90).toBeCloseTo(g2 + 0.9 * (g1 - g2), 10);
    expect(s.gainPct.sumPctPoints).toBeCloseTo(g1 + g2, 10);
    expect(s.gainPct.netMeanAfterCostPct).toBeCloseTo((g1 + g2) / 2 - 0.03, 10);
    expect(s.gainPct.netSumAfterCostPctPoints).toBeCloseTo(g1 + g2 - 0.06, 10);
    expect(s.gainPct.max).toBeCloseTo(g1, 10);
    expect(s.gainPct.min).toBeCloseTo(g2, 10);
    expect(s.gainPct.meanWinPct).toBeCloseTo(g1, 10);
    expect(s.gainPct.meanLossPct).toBeCloseTo(g2, 10);
    // Cumulative gain% peaks at g1 then falls to g1 + g2; the
    // net curve subtracts 0.03 per trade first.
    expect(s.gainPct.maxDrawdownPctPoints).toBeCloseTo(-g2, 10);
    expect(s.gainPct.maxDrawdownNetPctPoints).toBeCloseTo(-g2 + 0.03, 10);
    expect(s.points.grossSum).toBe(-6);
    expect(s.points.netSumAfter4PointsCost).toBe(-14);
    expect(s.points.grossMean).toBe(-3);
    expect(s.points.netMeanAfter4PointsCost).toBe(-7);
    expect(s.points.grossMedian).toBe(-3);
    // Gross curve +1 then -6 (drawdown 7); net curve -3 then
    // -14 from the starting peak 0 (drawdown 14).
    expect(s.points.maxDrawdownGross).toBe(7);
    expect(s.points.maxDrawdownNetAfter4PointsCost).toBe(14);
    expect(s.points.maxWin).toBe(1);
    expect(s.points.maxLoss).toBe(-7);
    expect(s.points.meanWin).toBe(1);
    expect(s.points.meanLoss).toBe(-7);
    expect(s.holdingBars).toEqual({ mean: 3, median: 3 });
    expect(s.exitReasons.stopLoss.count).toBe(1);
    expect(s.exitReasons.ma10Exit.count).toBe(1);
    expect(s.exitReasons.endOfData.count).toBe(0);
    expect(s.stopDistancePct.mean).toBeCloseTo(((1 / 101) * 100 + 5) / 2, 10);
    expect(s.stopDistancePct.median).toBeCloseTo(((1 / 101) * 100 + 5) / 2, 10);

    // Wired into computeCrossUpStats as the third bar series.
    const wired = computeCrossUpStats([], [], seq);
    expect(wired.strategy1dMa10Exit).toEqual(s);
    expect(wired.method.strategy1dMa10Exit).toBe(s.notes);
  });

  test("empty input is well-formed", () => {
    const empty = computeStrategy1dMa10ExitStats([]);
    expect(empty.coverage).toEqual({ barCount: 0, firstBar: null, lastBar: null });
    expect(empty.trades).toBe(0);
    expect(empty.winCount).toBe(0);
    expect(empty.gainPct.mean).toBeNull();
    expect(empty.gainPct.sumPctPoints).toBe(0);
    expect(empty.gainPct.maxDrawdownPctPoints).toBeNull();
    expect(empty.gainPct.maxDrawdownNetPctPoints).toBeNull();
    expect(empty.points.grossSum).toBe(0);
    expect(empty.points.grossMean).toBeNull();
    expect(empty.points.maxDrawdownGross).toBeNull();
    expect(empty.holdingBars.mean).toBeNull();
    expect(empty.exitReasons.stopLoss.count).toBe(0);
    expect(empty.stopDistancePct.mean).toBeNull();
    expect(computeCrossUpStats([]).strategy1dMa10Exit.coverage.barCount).toBe(0);
  });
});

describe("same-capital comparison (capitalComparison)", () => {
  // Same daily helpers / signal warm-up as the strategy1d tests:
  // entry at 101 (index 20, stop 100) after 19 flat 100s and a 99.
  const daily = (specs: [number, number, number, number][]): CrossUpBar[] =>
    specs.map(([o, h, l, c], i) => {
      const t = new Date(Date.UTC(2026, 0, 5 + i));
      const pad = (v: number) => String(v).padStart(2, "0");
      const date = `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
      return { ts: taipeiTs(`${date} 08:45`), o, h, l, c };
    });
  const flatDaily = (n: number, c = 100): [number, number, number, number][] =>
    Array.from({ length: n }, () => [c, c, c, c] as [number, number, number, number]);
  const signalWarmupDaily: [number, number, number, number][] = [
    ...flatDaily(19),
    [99, 99, 99, 99],
    [101, 101, 101, 101],
  ];
  // The two-trade sequence from the strategy1d tests: trade 1
  // enters 101 (index 20), MA10-exits at 102 (index 25); trade 2
  // enters 107 (index 26) and gaps through its stop to open 100
  // (index 27). 28 bars, 27 daily returns, 2026-01-05..2026-02-01.
  const seq = daily([
    ...signalWarmupDaily,
    [108, 108, 108, 108],
    [109, 109, 109, 109],
    [104, 104, 104, 104],
    [103, 103, 103, 103],
    [102, 102, 102, 102],
    [107, 107, 107, 107],
    [100, 101, 99, 100],
  ]);

  test("reconciliation, exposure and final multiples (both costs, B&H)", () => {
    const s = computeCapitalComparisonStats(seq);
    expect(s.coverage.barCount).toBe(28);
    expect(s.coverage.firstDate).toBe("2026-01-05");
    expect(s.coverage.lastDate).toBe("2026-02-01");
    expect(s.coverage.firstClose).toBe(100);
    expect(s.coverage.lastClose).toBe(100);
    expect(s.coverage.calendarDays).toBe(27);
    expect(s.coverage.years).toBeCloseTo(27 / 365.25, 12);
    expect(s.coverage.returnCount).toBe(27);

    const r = s.reconciliation;
    expect(r.trades).toBe(2);
    expect(r.grossPoints).toBe(-6);
    expect(r.costPointsPerTrade).toBe(4);
    expect(r.totalCostPoints).toBe(8);
    expect(r.netPoints).toBe(-14);
    expect(r.exitReasons).toEqual({ stopLoss: 1, ma10Exit: 1, endOfData: 0 });
    expect(r.openAtEndCount).toBe(0);
    expect(r.includesOpenAtEndInTrades).toBe(true);
    expect(r.meanHoldingBars).toBe(3);
    expect(r.meanHoldingBarsInclusive).toBe(4);
    // Exposed return days: trade 1 indices 21..25 (5), trade 2
    // index 27 (1); inclusive holding bars 6 + 2.
    expect(r.exposedReturnDays).toBe(6);
    expect(r.exposureSharePct).toBeCloseTo((6 / 27) * 100, 10);
    expect(r.holdingBarsInclusive).toBe(8);
    expect(r.holdingBarsInclusiveSharePct).toBeCloseTo((8 / 28) * 100, 10);
    expect(r.buyHoldMultipleCheck).toBe(1);
    expect(r.buyHoldMultipleMatchesFinalMultiple).toBe(true);

    // Per-trade compounding telescopes to (1 - costRate) * exit/entry.
    const multipleA = (1 - 4 / 101) * (102 / 101) * ((1 - 4 / 107) * (100 / 107));
    expect(s.strategyCostA.finalMultiple).toBeCloseTo(multipleA, 12);
    expect(s.strategyCostA.finalCapital).toBeCloseTo(100 * multipleA, 10);
    expect(s.strategyCostA.totalReturnPct).toBeCloseTo((multipleA - 1) * 100, 10);
    expect(s.strategyCostA.cagrPct).toBeCloseTo(
      (Math.pow(multipleA, 365.25 / 27) - 1) * 100,
      8,
    );
    expect(s.strategyCostA.returnCount).toBe(27);
    expect(s.strategyCostA.exposedReturnDays).toBe(6);
    expect(s.strategyCostA.exposureSharePct).toBeCloseTo((6 / 27) * 100, 10);

    const multipleB =
      (1 - 0.0003) * (102 / 101) * ((1 - 0.0003) * (100 / 107));
    expect(s.strategyCostB.finalMultiple).toBeCloseTo(multipleB, 12);

    // Buy & hold: first close 100, last close 100, no cost.
    expect(s.buyAndHold.finalMultiple).toBeCloseTo(1, 12);
    expect(s.buyAndHold.totalReturnPct).toBeCloseTo(0, 10);
    expect(s.buyAndHold.exposedReturnDays).toBe(27);
    expect(s.buyAndHold.exposureSharePct).toBe(100);
    // Equity (= close here) peaks at 109 on index 22
    // (2026-01-27) and troughs at 100 on the last bar.
    expect(s.buyAndHold.maxDrawdownPct).toBeCloseTo((1 - 100 / 109) * 100, 10);
    expect(s.buyAndHold.maxDrawdownPeakDate).toBe("2026-01-27");
    expect(s.buyAndHold.maxDrawdownTroughDate).toBe("2026-02-01");
    expect(s.buyAndHold.maxDrawdownPeakCapital).toBeCloseTo(109, 10);
    expect(s.buyAndHold.maxDrawdownTroughCapital).toBeCloseTo(100, 10);
  });

  test("daily-return slots: entry-day cost, exposure, stop-exit day", () => {
    const s = computeCapitalComparisonStats(seq);
    // Hand-built cost-A daily returns, slot i - 1 = bar i.
    const expected = new Array<number>(27).fill(0);
    expected[19] = -4 / 101; // entry bar 20: cost only
    expected[20] = 108 / 101 - 1;
    expected[21] = 109 / 108 - 1;
    expected[22] = 104 / 109 - 1;
    expected[23] = 103 / 104 - 1;
    expected[24] = 102 / 103 - 1; // MA10 exit bar 25 at its close
    expected[25] = -4 / 107; // entry bar 26: cost only
    expected[26] = 100 / 107 - 1; // stop exit bar 27 at gap open 100
    const meanR = expected.reduce((a, v) => a + v, 0) / 27;
    const sdR = Math.sqrt(
      expected.reduce((a, v) => a + (v - meanR) * (v - meanR), 0) / 26,
    );
    expect(s.strategyCostA.dailyReturnMeanPct).toBeCloseTo(meanR * 100, 10);
    expect(s.strategyCostA.dailyReturnStdDevPct).toBeCloseTo(sdR * 100, 10);
    expect(s.strategyCostA.annualizedVolatilityPct).toBeCloseTo(
      sdR * Math.sqrt(252) * 100,
      10,
    );
    expect(s.strategyCostA.sharpe).toBeCloseTo(
      (meanR / sdR) * Math.sqrt(252),
      10,
    );
    expect(s.strategyCostA.calmar).toBeCloseTo(
      (s.strategyCostA.cagrPct ?? 0) / (s.strategyCostA.maxDrawdownPct ?? 1),
      10,
    );
    // Worst day is the gap-through-stop exit day.
    expect(s.strategyCostA.worstDailyReturnPct).toBeCloseTo(
      (100 / 107 - 1) * 100,
      10,
    );
    expect(s.strategyCostA.worstDailyReturnDate).toBe("2026-02-01");
    expect(s.strategyCostA.bestDailyReturnPct).toBeCloseTo(
      (108 / 101 - 1) * 100,
      10,
    );
    expect(s.strategyCostA.bestDailyReturnDate).toBe("2026-01-26");
    // Strategy equity peaks on bar 22 (2026-01-27) at
    // 100 * (97/101) * (109/101) and troughs on the last bar.
    const peakCapital = 100 * (97 / 101) * (109 / 101);
    expect(s.strategyCostA.maxDrawdownPeakDate).toBe("2026-01-27");
    expect(s.strategyCostA.maxDrawdownTroughDate).toBe("2026-02-01");
    expect(s.strategyCostA.maxDrawdownPeakCapital).toBeCloseTo(peakCapital, 10);
    expect(s.strategyCostA.maxDrawdownPct).toBeCloseTo(
      (1 - ((s.strategyCostA.finalMultiple ?? 0) * 100) / peakCapital) * 100,
      10,
    );

    // Stop exit day return uses the stop fill, not that bar's
    // close: entry 101, next bar low 99 <= stop 100, close 99.
    // Exit price is min(100, open 101) = 100, so the curve ends at
    // (1 - 4/101) * 100/101, not ... * 99/101.
    const stopSeq = daily([...signalWarmupDaily, [101, 101.5, 99, 99]]);
    const stop = computeCapitalComparisonStats(stopSeq);
    expect(stop.reconciliation.exitReasons.stopLoss).toBe(1);
    expect(stop.strategyCostA.finalMultiple).toBeCloseTo(
      (1 - 4 / 101) * (100 / 101),
      12,
    );
    // The worst slot is the entry-day cost (-4/101); the stop
    // exit day itself is 100/101 - 1 (not 99/101 - 1), which the
    // final multiple above already pins down.
    expect(stop.strategyCostA.worstDailyReturnPct).toBeCloseTo(
      (-4 / 101) * 100,
      10,
    );
    expect(stop.strategyCostA.worstDailyReturnDate).toBe("2026-01-25");
  });

  test("leveraged curve matches the buy & hold drawdown by bisection", () => {
    const s = computeCapitalComparisonStats(seq);
    const lev = s.leveragedStrategyCostA;
    // Unleveraged strategy drawdown exceeds buy & hold's here, so
    // the matching leverage is below 1.
    expect(s.strategyCostA.maxDrawdownPct ?? 0).toBeGreaterThan(
      s.buyAndHold.maxDrawdownPct ?? 0,
    );
    expect(lev.leverage).not.toBeNull();
    expect(lev.leverage ?? 0).toBeGreaterThan(0);
    expect(lev.leverage ?? 1).toBeLessThan(1);
    expect(lev.targetMaxDrawdownPct).toBeCloseTo(
      s.buyAndHold.maxDrawdownPct ?? 0,
      12,
    );
    expect(lev.maxDrawdownDifferencePctPoints ?? 1).toBeLessThan(0.01);
    expect(lev.metrics?.maxDrawdownPct).toBeCloseTo(
      s.buyAndHold.maxDrawdownPct ?? 0,
      6,
    );
    // Scaling every daily return by L leaves Sharpe unchanged and
    // scales volatility and the worst day by L.
    expect(lev.metrics?.sharpe).toBeCloseTo(s.strategyCostA.sharpe ?? 0, 8);
    expect(lev.metrics?.annualizedVolatilityPct).toBeCloseTo(
      (lev.leverage ?? 0) * (s.strategyCostA.annualizedVolatilityPct ?? 0),
      8,
    );
    expect(lev.metrics?.worstDailyReturnPct).toBeCloseTo(
      (lev.leverage ?? 0) * (s.strategyCostA.worstDailyReturnPct ?? 0),
      8,
    );
    expect(lev.worstDailyReturnPctUnleveraged).toBeCloseTo(
      (100 / 107 - 1) * 100,
      10,
    );
    expect(lev.worstDailyReturnDateUnleveraged).toBe("2026-02-01");
    // Worst trade is trade 2 (107 -> gap open 100, stop 101.65).
    expect(lev.worstTrade?.entryDate).toBe("2026-01-31");
    expect(lev.worstTrade?.exitDate).toBe("2026-02-01");
    expect(lev.worstTrade?.entryPrice).toBe(107);
    expect(lev.worstTrade?.exitPrice).toBe(100);
    expect(lev.worstTrade?.stopPrice).toBeCloseTo(101.65, 10);
    expect(lev.worstTrade?.exitReason).toBe("stopLoss");
    expect(lev.worstTrade?.holdingBars).toBe(1);
    expect(lev.worstTrade?.unleveragedReturnPct).toBeCloseTo(
      ((1 - 4 / 107) * (100 / 107) - 1) * 100,
      10,
    );
    // Leveraged: entry cost slot and exit day each scaled by L.
    const L = lev.leverage ?? 0;
    expect(lev.worstTrade?.leveragedReturnPct).toBeCloseTo(
      ((1 + L * (-4 / 107)) * (1 + L * (100 / 107 - 1)) - 1) * 100,
      8,
    );
    expect(lev.minLeveragedTradeReturnPct).toBeCloseTo(
      lev.worstTrade?.leveragedReturnPct ?? 0,
      10,
    );
    // Comparison block mirrors the curves.
    expect(s.comparison.sharpeStrategyCostA).toBe(s.strategyCostA.sharpe);
    expect(s.comparison.sharpeBuyAndHold).toBe(s.buyAndHold.sharpe);
    expect(s.comparison.calmarCostARatioToBuyAndHold).toBeCloseTo(
      (s.strategyCostA.calmar ?? 0) / (s.buyAndHold.calmar ?? 1),
      10,
    );
  });

  test("open at data end is marked to the last close and counted", () => {
    const openSeq = daily([...signalWarmupDaily, [102, 105, 102, 105]]);
    const s = computeCapitalComparisonStats(openSeq);
    expect(s.reconciliation.trades).toBe(1);
    expect(s.reconciliation.exitReasons.endOfData).toBe(1);
    expect(s.reconciliation.openAtEndCount).toBe(1);
    expect(s.reconciliation.grossPoints).toBe(4);
    expect(s.reconciliation.netPoints).toBe(0);
    expect(s.strategyCostA.finalMultiple).toBeCloseTo(
      (1 - 4 / 101) * (105 / 101),
      12,
    );
    // Entry on the very last bar: cost slot only, no price return.
    const lastBarEntry = computeCapitalComparisonStats(
      daily(signalWarmupDaily),
    );
    expect(lastBarEntry.reconciliation.trades).toBe(1);
    expect(lastBarEntry.reconciliation.openAtEndCount).toBe(1);
    expect(lastBarEntry.reconciliation.exposedReturnDays).toBe(0);
    expect(lastBarEntry.strategyCostA.finalMultiple).toBeCloseTo(
      1 - 4 / 101,
      12,
    );
  });

  test("empty and flat inputs are well-formed; wiring matches", () => {
    const empty = computeCapitalComparisonStats([]);
    expect(empty.coverage.barCount).toBe(0);
    expect(empty.coverage.firstDate).toBeNull();
    expect(empty.coverage.returnCount).toBe(0);
    expect(empty.reconciliation.trades).toBe(0);
    expect(empty.reconciliation.meanHoldingBars).toBeNull();
    expect(empty.strategyCostA.finalCapital).toBeNull();
    expect(empty.strategyCostA.sharpe).toBeNull();
    expect(empty.buyAndHold.finalMultiple).toBeNull();
    expect(empty.leveragedStrategyCostA.leverage).toBeNull();
    expect(empty.leveragedStrategyCostA.metrics).toBeNull();
    expect(empty.leveragedStrategyCostA.worstTrade).toBeNull();
    expect(empty.comparison.strategyCostAWinsSharpe).toBeNull();

    // Flat closes: no trades, both curves stay at 100, zero
    // drawdown means no leverage solution and no Calmar/Sharpe.
    const flatSeq = computeCapitalComparisonStats(daily(flatDaily(30)));
    expect(flatSeq.reconciliation.trades).toBe(0);
    expect(flatSeq.strategyCostA.finalCapital).toBe(100);
    expect(flatSeq.buyAndHold.finalMultiple).toBe(1);
    expect(flatSeq.buyAndHold.maxDrawdownPct).toBe(0);
    expect(flatSeq.buyAndHold.sharpe).toBeNull();
    expect(flatSeq.buyAndHold.calmar).toBeNull();
    expect(flatSeq.leveragedStrategyCostA.leverage).toBeNull();

    const wired = computeCrossUpStats([], [], seq);
    expect(wired.capitalComparison).toEqual(computeCapitalComparisonStats(seq));
    expect(wired.method.capitalComparison).toBe(wired.capitalComparison.notes);
    expect(computeCrossUpStats([]).capitalComparison.coverage.barCount).toBe(0);
  });
});

describe("daily long/short symmetric (strategy1dLongShort)", () => {
  // Same daily helpers as the strategy1d tests.
  const daily = (specs: [number, number, number, number][]): CrossUpBar[] =>
    specs.map(([o, h, l, c], i) => {
      const t = new Date(Date.UTC(2026, 0, 5 + i));
      const pad = (v: number) => String(v).padStart(2, "0");
      const date = `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
      return { ts: taipeiTs(`${date} 08:45`), o, h, l, c };
    });
  const flatDaily = (n: number, c = 100): [number, number, number, number][] =>
    Array.from({ length: n }, () => [c, c, c, c] as [number, number, number, number]);
  // Long warm-up: 19 flat 100s, 99, then 101 crosses above
  // MAXMA 100 (entry 101, stop = entry MINMA 100).
  const longWarmupDaily: [number, number, number, number][] = [
    ...flatDaily(19),
    [99, 99, 99, 99],
    [101, 101, 101, 101],
  ];
  // Short mirror warm-up: 19 flat 100s, 101, then 99 crosses
  // below MINMA 100 (short entry 99, stop = entry MAXMA 100).
  const shortWarmupDaily: [number, number, number, number][] = [
    ...flatDaily(19),
    [101, 101, 101, 101],
    [99, 99, 99, 99],
  ];

  test("short warm-up 20 bars: signal needs both MINMA values defined", () => {
    const short = computeStrategy1dLongShortStats(
      daily([...flatDaily(18), [101, 101, 101, 101], [99, 99, 99, 99], [110, 111, 109, 110]]),
    );
    expect(short.shortOnly.trades).toBe(0);
    const full = computeStrategy1dLongShortStats(
      daily([...shortWarmupDaily, [110, 111, 109, 110]]),
    );
    expect(full.shortOnly.trades).toBe(1);
    expect(full.shortOnly.shortTrades).toBe(1);
    expect(full.shortOnly.longTrades).toBe(0);
  });

  test("short gap through the stop covers at the open", () => {
    const s = computeStrategy1dLongShortStats(
      daily([...shortWarmupDaily, [110, 111, 109, 110]]),
    );
    const g = s.shortOnly;
    expect(g.trades).toBe(1);
    expect(g.winCount).toBe(0);
    expect(g.lossCount).toBe(1);
    expect(g.exitReasons.stopLoss).toEqual({ count: 1, share: 1, sharePct: 100 });
    // Cover at the gap open 110, not the stop price 100:
    // points = 99 - 110, gain% = (99 - 110) / 99 * 100.
    expect(g.points.grossSum).toBe(-11);
    expect(g.points.netSumAfter4PointsCost).toBe(-15);
    expect(g.points.netMeanAfter4PointsCost).toBe(-15);
    expect(g.gainPct.mean).toBeCloseTo(((99 - 110) / 99) * 100, 10);
    expect(g.gainPct.median).toBeCloseTo(((99 - 110) / 99) * 100, 10);
    expect(g.holdingBars.median).toBe(1);
    expect(g.stopDistancePct.mean).toBeCloseTo((1 / 99) * 100, 10);
    expect(g.openAtEndCount).toBe(0);
    // Capital: entry-day cost slot then the stop-day return
    // -(110 / 99 - 1) at 1x notional.
    expect(g.capital.exposedReturnDays).toBe(1);
    expect(g.capital.finalMultiple).toBeCloseTo(
      (1 - 4 / 99) * (1 - (110 / 99 - 1)),
      12,
    );
  });

  test("short same-bar double trigger: stop takes priority over MA10", () => {
    // Bar after the short entry: high 101 >= stop 100 and close
    // 101 above MA10 100.1. Both trigger; the cover is the stop
    // fill max(100, open 99) = 100, classified stopLoss.
    const s = computeStrategy1dLongShortStats(
      daily([...shortWarmupDaily, [99, 101, 98.5, 101]]),
    );
    expect(s.shortOnly.trades).toBe(1);
    expect(s.shortOnly.exitReasons.stopLoss.count).toBe(1);
    expect(s.shortOnly.exitReasons.ma10Exit.count).toBe(0);
    expect(s.shortOnly.points.grossSum).toBe(-1);
    expect(s.shortOnly.gainPct.mean).toBeCloseTo(((99 - 100) / 99) * 100, 10);
  });

  test("short MA10 cover after a decline is a win", () => {
    // Short 99, closes fall to 90/90 (highs below the stop,
    // closes below MA10), then close 98 back above MA10 97.8
    // with high 98 below the stop: MA10 cover at 98, +1 point.
    const s = computeStrategy1dLongShortStats(
      daily([
        ...shortWarmupDaily,
        [99, 99, 90, 90],
        [90, 90, 90, 90],
        [90, 98, 90, 98],
      ]),
    );
    expect(s.shortOnly.trades).toBe(1);
    expect(s.shortOnly.exitReasons.ma10Exit.count).toBe(1);
    expect(s.shortOnly.exitReasons.stopLoss.count).toBe(0);
    expect(s.shortOnly.points.grossSum).toBe(1);
    expect(s.shortOnly.winRate).toEqual({ count: 1, share: 1, sharePct: 100 });
    expect(s.shortOnly.holdingBars.median).toBe(3);
    expect(s.shortOnly.blockedSignals.total).toBe(0);
  });

  test("short open at data end settles at the last close", () => {
    const s = computeStrategy1dLongShortStats(
      daily([...shortWarmupDaily, [98, 98, 95, 95]]),
    );
    expect(s.shortOnly.trades).toBe(1);
    expect(s.shortOnly.exitReasons.endOfData.count).toBe(1);
    expect(s.shortOnly.openAtEndCount).toBe(1);
    expect(s.shortOnly.points.grossSum).toBe(4);
    expect(s.shortOnly.winCount).toBe(1);
    // Entry on the very last bar: settled at its own close.
    const lastBarEntry = computeStrategy1dLongShortStats(
      daily(shortWarmupDaily),
    );
    expect(lastBarEntry.shortOnly.trades).toBe(1);
    expect(lastBarEntry.shortOnly.zeroCount).toBe(1);
    expect(lastBarEntry.shortOnly.points.grossSum).toBe(0);
    expect(lastBarEntry.shortOnly.holdingBars.median).toBe(0);
  });

  test("combined machine: no reverse on the exit bar, blocked counted, eras and capital", () => {
    // Long entry 101, next bar stops out at 100 and is itself a
    // short signal (close 99 < MINMA 99.8, previous close 101 >
    // previous MINMA 100): the combined machine must not reverse
    // on that bar, the signal counts as blocked. 25 flat 99s
    // reset the MAs to 99, a 101 bar then a 99 bar crosses below
    // MINMA 99.1 for a combined short entry at 99 (stop MAXMA
    // 99.4), settled at the last close 90 (+9).
    // Pure short instead takes the first short signal at 99
    // (stop 99.95), is stopped at the 101 bar's open (-2
    // points), re-enters short at 99 and settles at 90 (+9).
    const seq = daily([
      ...longWarmupDaily,
      [101, 101.5, 99, 99],
      ...flatDaily(25, 99),
      [101, 101, 101, 101],
      [99, 99, 99, 99],
      [90, 90, 90, 90],
    ]);
    const s = computeStrategy1dLongShortStats(seq);
    expect(s.coverage.barCount).toBe(seq.length);
    expect(s.costPointsPerTrade).toBe(4);

    expect(s.longOnly.trades).toBe(1);
    expect(s.longOnly.longTrades).toBe(1);
    expect(s.longOnly.points.grossSum).toBe(-1);
    expect(s.longOnly.blockedSignals).toEqual({ long: 0, short: 0, total: 0 });

    expect(s.shortOnly.trades).toBe(2);
    expect(s.shortOnly.shortTrades).toBe(2);
    expect(s.shortOnly.points.grossSum).toBe(7);
    expect(s.shortOnly.points.netSumAfter4PointsCost).toBe(-1);
    expect(s.shortOnly.winCount).toBe(1);
    expect(s.shortOnly.exitReasons.stopLoss.count).toBe(1);
    expect(s.shortOnly.exitReasons.endOfData.count).toBe(1);
    expect(s.shortOnly.openAtEndCount).toBe(1);

    expect(s.combined.trades).toBe(2);
    expect(s.combined.longTrades).toBe(1);
    expect(s.combined.shortTrades).toBe(1);
    expect(s.combined.points.grossSum).toBe(8);
    expect(s.combined.points.netSumAfter4PointsCost).toBe(0);
    expect(s.combined.blockedSignals).toEqual({ long: 0, short: 1, total: 1 });
    expect(s.combinedVsPure).toEqual({
      combinedLongTrades: 1,
      pureLongTrades: 1,
      longTradeDifference: 0,
      combinedShortTrades: 1,
      pureShortTrades: 2,
      shortTradeDifference: -1,
      blockedLongSignals: 0,
      blockedShortSignals: 1,
      blockedTotalSignals: 1,
    });

    // Both pure-short entries are in 2026: the 2024-2026 era
    // holds both trades, earlier eras are empty.
    expect(s.shortOnlyEras.map((e) => e.label)).toEqual([
      "2011-2015",
      "2016-2020",
      "2021-2023",
      "2024-2026",
    ]);
    const era = s.shortOnlyEras[3];
    expect(era?.trades).toBe(2);
    expect(era?.winCount).toBe(1);
    expect(era?.winRate.sharePct).toBe(50);
    expect(era?.grossSumPoints).toBe(7);
    expect(era?.netSumPoints).toBe(-1);
    expect(era?.netMeanPoints).toBe(-0.5);
    expect(s.shortOnlyEras[0]?.trades).toBe(0);
    expect(s.shortOnlyEras[0]?.netMeanPoints).toBeNull();
    expect(s.outsideEraShortTrades).toBe(0);
    expect(s.reconciliation.erasMatchShortOnly).toBe(true);

    // Combined capital: long (1 - 4/101) * (100/101), then the
    // short (1 - 4/99) * (1 - (90/99 - 1)); two exposed days.
    expect(s.combined.capital.exposedReturnDays).toBe(2);
    expect(s.combined.capital.finalMultiple).toBeCloseTo(
      (1 - 4 / 101) * (100 / 101) * (1 - 4 / 99) * (1 - (90 / 99 - 1)),
      12,
    );
    expect(s.combined.capital.exposureSharePct).toBeCloseTo(
      (2 / (seq.length - 1)) * 100,
      10,
    );
    expect(s.combinedVsLongOnly.netPointsDifference).toBe(
      s.combined.points.netSumAfter4PointsCost -
        s.longOnly.points.netSumAfter4PointsCost,
    );
    expect(s.combinedVsLongOnly.sharpeDifference).toBeCloseTo(
      (s.combined.capital.sharpe ?? 0) - (s.longOnly.capital.sharpe ?? 0),
      12,
    );
  });

  test("pure long reconciles with strategy1dMa10Exit; wiring matches", () => {
    // The two-trade sequence from the strategy1d tests.
    const seq = daily([
      ...longWarmupDaily,
      [108, 108, 108, 108],
      [109, 109, 109, 109],
      [104, 104, 104, 104],
      [103, 103, 103, 103],
      [102, 102, 102, 102],
      [107, 107, 107, 107],
      [100, 101, 99, 100],
    ]);
    const s = computeStrategy1dLongShortStats(seq);
    const baseline = computeStrategy1dMa10ExitStats(seq);
    expect(s.longOnly.trades).toBe(baseline.trades);
    expect(s.longOnly.winCount).toBe(baseline.winCount);
    expect(s.longOnly.gainPct.mean).toBeCloseTo(baseline.gainPct.mean ?? 0, 12);
    expect(s.longOnly.gainPct.median).toBeCloseTo(
      baseline.gainPct.median ?? 0,
      12,
    );
    expect(s.longOnly.points.grossSum).toBe(baseline.points.grossSum);
    expect(s.longOnly.points.netSumAfter4PointsCost).toBe(
      baseline.points.netSumAfter4PointsCost,
    );
    expect(s.longOnly.points.maxDrawdownGross).toBe(
      baseline.points.maxDrawdownGross,
    );
    expect(s.longOnly.points.maxDrawdownNetAfter4PointsCost).toBe(
      baseline.points.maxDrawdownNetAfter4PointsCost,
    );
    expect(s.longOnly.holdingBars.median).toBe(baseline.holdingBars.median);
    expect(s.reconciliation.tradesMatch).toBe(true);
    expect(s.reconciliation.winCountMatch).toBe(true);
    expect(s.reconciliation.gainPctMeanMatch).toBe(true);
    expect(s.reconciliation.grossPointsMatch).toBe(true);
    expect(s.reconciliation.netPointsMatch).toBe(true);
    expect(s.reconciliation.pointsMaxDrawdownGrossMatch).toBe(true);
    // Same-capital curve matches capitalComparison cost A.
    const capital = computeCapitalComparisonStats(seq);
    expect(s.longOnly.capital.finalMultiple).toBeCloseTo(
      capital.strategyCostA.finalMultiple ?? 0,
      12,
    );
    expect(s.longOnly.capital.sharpe).toBeCloseTo(
      capital.strategyCostA.sharpe ?? 0,
      12,
    );
    expect(s.longOnly.capital.maxDrawdownPct).toBeCloseTo(
      capital.strategyCostA.maxDrawdownPct ?? 0,
      12,
    );
    expect(s.longOnly.capital.exposureSharePct).toBeCloseTo(
      capital.strategyCostA.exposureSharePct ?? 0,
      12,
    );

    const wired = computeCrossUpStats([], [], seq);
    expect(wired.strategy1dLongShort).toEqual(s);
    expect(wired.method.strategy1dLongShort).toBe(s.notes);
  });

  test("empty input is well-formed", () => {
    const empty = computeStrategy1dLongShortStats([]);
    expect(empty.coverage.barCount).toBe(0);
    expect(empty.coverage.firstDate).toBeNull();
    expect(empty.coverage.returnCount).toBe(0);
    for (const group of [empty.longOnly, empty.shortOnly, empty.combined]) {
      expect(group.trades).toBe(0);
      expect(group.longTrades).toBe(0);
      expect(group.shortTrades).toBe(0);
      expect(group.gainPct.mean).toBeNull();
      expect(group.gainPct.median).toBeNull();
      expect(group.points.grossSum).toBe(0);
      expect(group.points.netSumAfter4PointsCost).toBe(0);
      expect(group.points.maxDrawdownGross).toBeNull();
      expect(group.holdingBars.median).toBeNull();
      expect(group.exitReasons.stopLoss.count).toBe(0);
      expect(group.openAtEndCount).toBe(0);
      expect(group.blockedSignals.total).toBe(0);
      expect(group.capital.finalMultiple).toBeNull();
      expect(group.capital.sharpe).toBeNull();
    }
    expect(empty.shortOnlyEras).toHaveLength(4);
    expect(empty.shortOnlyEras.every((e) => e.trades === 0)).toBe(true);
    expect(empty.combinedVsLongOnly.netPointsDifference).toBe(0);
    expect(empty.combinedVsLongOnly.sharpeDifference).toBeNull();
    expect(empty.reconciliation.tradesMatch).toBe(true);
    expect(empty.reconciliation.erasMatchShortOnly).toBe(true);
    expect(
      computeCrossUpStats([]).strategy1dLongShort.coverage.barCount,
    ).toBe(0);
  });
});

describe("previous-60m entry filter (filter60m)", () => {
  const DAY60_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const day60 = (date: string, closes: number[]): [string, number, number][] =>
    closes.map((c, i) => [`${date} ${DAY60_STARTS[i]}`, c, c]);
  const flatCloses = (n: number, c = 100): number[] =>
    Array.from({ length: n }, () => c);
  // 20 flat 60m closes over four day sessions: MAXMA60 is defined
  // (100) from the 20th bar on, so the next bars' conditions are
  // hand-computable.
  const history60 = [
    ...day60("2025-12-29", flatCloses(5)),
    ...day60("2025-12-30", flatCloses(5)),
    ...day60("2025-12-31", flatCloses(5)),
    ...day60("2026-01-02", flatCloses(5)),
  ];
  // Jan 5 60m closes [99, 101, ...]: 08:45 close 99 is below its
  // MAXMA60 99.95 (condition false); 09:45 close 101 is above its
  // MAXMA60 100 (condition true). Which bar counts as "previous"
  // therefore flips the filter outcome.
  const seq60PrevFalseThenTrue = [
    ...history60,
    ...day60("2026-01-05", [99, 101, 100, 100, 100]),
  ];

  /** 5m bars on 2026-01-05 from 08:45, one close per 5 minutes. */
  function day5(closes: number[]): CrossUpBar[] {
    return closes.map((c, i) => {
      const minute = 8 * 60 + 45 + i * 5;
      const hh = String(Math.floor(minute / 60)).padStart(2, "0");
      const mm = String(minute % 60).padStart(2, "0");
      return { ts: taipeiTs(`2026-01-05 ${hh}:${mm}`), o: c, h: c, l: c, c };
    });
  }
  // Signal at 10:40, the LAST 5m bar starting inside the
  // 09:45-10:45 60m interval: previous 60m bar is 08:45 (false).
  // Flat 100 warm-up, 99 at 10:35, 101 signal, 90 break next bar.
  const signal1040 = day5([...flatCloses(22), 99, 101, 90]);
  // Signal at 10:45, the FIRST 5m bar of the 10:45-11:45 interval:
  // previous 60m bar is 09:45 (true), not the forming 10:45 bar.
  const signal1045 = day5([...flatCloses(23), 99, 101, 90]);

  test("interval boundary: last 5m of an interval vs first 5m of the next", () => {
    const last = computeCrossUpStats(signal1040, barsAt(seq60PrevFalseThenTrue));
    expect(last.signals).toBe(1);
    expect(last.filter60m.originalSignals).toBe(1);
    expect(last.filter60m.retained.count).toBe(0);
    expect(last.filter60m.filteredOut.count).toBe(1);
    expect(last.filter60m.warmupExcludedCount).toBe(0);
    expect(last.filter60m.notRetainedCount).toBe(1);
    expect(last.filter60m.alignment.mode).toBe("ts");
    expect(last.filter60m.alignment.containing60mFoundCount).toBe(1);
    expect(last.filter60m.alignment.containingIntervalContainsSignalCount).toBe(1);
    expect(last.filter60m.alignment.containingIntervalMismatchCount).toBe(0);
    expect(last.filter60m.alignment.previousSameSessionCount).toBe(1);
    expect(last.filter60m.alignment.previousIsImmediatePrecedingBucketCount).toBe(1);
    // Filtered-out group carries the event's own statistics.
    expect(last.filter60m.filteredOut.durationBars.median).toBe(1);
    expect(last.filter60m.filteredOut.exitCloseGainPct.median).toBeCloseTo(
      (90 / 101 - 1) * 100,
      10,
    );

    const first = computeCrossUpStats(signal1045, barsAt(seq60PrevFalseThenTrue));
    expect(first.signals).toBe(1);
    expect(first.filter60m.retained.count).toBe(1);
    expect(first.filter60m.retained.shareOfOriginalSignals.sharePct).toBe(100);
    expect(first.filter60m.filteredOut.count).toBe(0);
    expect(first.filter60m.warmupExcludedCount).toBe(0);
    // Previous bar 09:45 is in the same day session; the bar
    // before it (08:45, close 99 below MAXMA60) fails the
    // two-consecutive sensitivity.
    expect(first.filter60m.sameSession.count).toBe(1);
    expect(first.filter60m.twoConsecutive.count).toBe(0);
    expect(first.filter60m.alignment.previousSameSessionCount).toBe(1);
    expect(first.filter60m.alignment.previousCrossSessionCount).toBe(0);
    expect(
      first.filter60m.alignment.previousIntervalEndsAtOrBeforeSignalStartCount,
    ).toBe(1);
    const retained = first.filter60m.retained;
    expect(retained.trueBreakdowns).toBe(1);
    expect(retained.trueBreakdownShare.sharePct).toBe(100);
    expect(retained.forcedBreakdownShare.sharePct).toBe(0);
    expect(retained.durationBars.mean).toBe(1);
    expect(retained.durationBars.max).toBe(1);
    expect(retained.durationBars.distribution).toHaveLength(11);
    expect(retained.durationBars.distribution[0]).toMatchObject({
      label: "1",
      durationBars: 1,
      count: 1,
      cumulativeCount: 1,
      cumulativeSharePct: 100,
    });
    expect(retained.durationBars.distribution[10]).toMatchObject({
      label: "11+",
      durationBars: null,
      count: 0,
      cumulativeCount: 1,
    });
    expect(retained.rangeGainPct.median).toBe(0);
    expect(retained.exitCloseGainPct.median).toBeCloseTo((90 / 101 - 1) * 100, 10);
    expect(retained.exitCloseGainPct.positive.count).toBe(0);
    // Reconciliation: retained + filteredOut + warmup = original.
    expect(
      first.filter60m.retained.count +
        first.filter60m.filteredOut.count +
        first.filter60m.warmupExcludedCount,
    ).toBe(first.filter60m.originalSignals);
  });

  test("two consecutive previous 60m bars above MAXMA60", () => {
    // Jan 5 60m [101, 102, ...]: 08:45 close 101 > MAXMA60 100.2
    // and 09:45 close 102 > MAXMA60 100.6, so a 10:45 signal
    // passes both the main filter and the two-consecutive one.
    const seq60 = [...history60, ...day60("2026-01-05", [101, 102, 100, 100, 100])];
    const stats = computeCrossUpStats(signal1045, barsAt(seq60));
    expect(stats.filter60m.retained.count).toBe(1);
    expect(stats.filter60m.twoConsecutive.count).toBe(1);
    expect(stats.filter60m.sameSession.count).toBe(1);
  });

  test("signal in a session's first 60m interval uses the previous session's last 60m bar", () => {
    // 5m warm-up in the night session (02:00-03:30 flat), then the
    // day session opens 08:45 close 99, 08:50 close 101 = signal
    // inside the first day interval (08:45-09:45), 08:55 close 90
    // breaks. Previous 60m bar is the night session's last (04:00).
    const night5: [string, number, number][] = Array.from({ length: 19 }, (_, i) => {
      const minute = 2 * 60 + i * 5;
      const hh = String(Math.floor(minute / 60)).padStart(2, "0");
      const mm = String(minute % 60).padStart(2, "0");
      return [`2026-01-05 ${hh}:${mm}`, 100, 100] as [string, number, number];
    });
    const seq5 = barsAt([
      ...night5,
      ["2026-01-05 08:45", 99, 99],
      ["2026-01-05 08:50", 101, 101],
      ["2026-01-05 08:55", 90, 90],
    ]);
    // 60m: flat history, night session flat except the last bar
    // 04:00 close 101 > MAXMA60 100.2 (true); the containing day
    // bar 08:45 close 90 would fail, proving it is not used.
    const nightStarts = [
      "2026-01-04 15:00", "2026-01-04 16:00", "2026-01-04 17:00",
      "2026-01-04 18:00", "2026-01-04 19:00", "2026-01-04 20:00",
      "2026-01-04 21:00", "2026-01-04 22:00", "2026-01-04 23:00",
      "2026-01-05 00:00", "2026-01-05 01:00", "2026-01-05 02:00",
      "2026-01-05 03:00", "2026-01-05 04:00",
    ];
    const seq60: [string, number, number][] = [
      ...history60,
      ...nightStarts.map(
        (t, i) => [t, i === nightStarts.length - 1 ? 101 : 100, i === nightStarts.length - 1 ? 101 : 100] as [string, number, number],
      ),
      ...day60("2026-01-05", [90, 90, 90, 90, 90]),
    ];
    const stats = computeCrossUpStats(seq5, barsAt(seq60));
    expect(stats.signals).toBe(1);
    expect(stats.filter60m.retained.count).toBe(1);
    expect(stats.filter60m.filteredOut.count).toBe(0);
    // Same-session sensitivity excludes the session-first signal;
    // two-consecutive fails because 03:00 close 100 equals its
    // MAXMA60 100 (strict > required).
    expect(stats.filter60m.sameSession.count).toBe(0);
    expect(stats.filter60m.twoConsecutive.count).toBe(0);
    expect(stats.filter60m.alignment.previousCrossSessionCount).toBe(1);
    expect(stats.filter60m.alignment.previousSameSessionCount).toBe(0);
    expect(stats.filter60m.alignment.previousIsEarlierBucketCount).toBe(1);
    expect(stats.filter60m.alignment.containingIntervalContainsSignalCount).toBe(1);
  });

  test("60m warm-up: previous bar before the 20th 60m bar is excluded, the 20th counts", () => {
    // Only three 60m bars: previous bar 09:45 is index 1, MAXMA60
    // undefined -> warm-up exclusion, not condition failure.
    const short = computeCrossUpStats(
      signal1045,
      barsAt(day60("2026-01-05", [99, 101, 100])),
    );
    expect(short.filter60m.retained.count).toBe(0);
    expect(short.filter60m.filteredOut.count).toBe(0);
    expect(short.filter60m.warmupExcludedCount).toBe(1);
    expect(short.filter60m.notRetainedCount).toBe(1);
    // No 60m bars at all: every signal is warm-up-excluded.
    const none = computeCrossUpStats(signal1045);
    expect(none.filter60m.warmupExcludedCount).toBe(1);
    expect(none.filter60m.alignment.noPrevious60mCount).toBe(1);
    expect(none.filter60m.alignment.containing60mMissingCount).toBe(1);
    // 18 flat history bars + [99, 101]: previous bar 09:45 close
    // 101 is the 20th 60m bar (index 19), MAXMA60 = 100 defined,
    // so the signal is retained exactly at the warm-up boundary.
    const boundary60 = [
      ...day60("2025-12-29", flatCloses(5)),
      ...day60("2025-12-30", flatCloses(5)),
      ...day60("2025-12-31", flatCloses(5)),
      ...day60("2026-01-02", flatCloses(3)),
      ...day60("2026-01-05", [99, 101, 100, 100, 100]),
    ];
    const boundary = computeCrossUpStats(signal1045, barsAt(boundary60));
    expect(boundary.filter60m.warmupExcludedCount).toBe(0);
    expect(boundary.filter60m.retained.count).toBe(1);
  });

  test("bucket-key (s) alignment matches the timestamp result", () => {
    // Attach stored bucket keys s = epochDay * 1140 + session
    // offset (day session: 08:45 is offset 840). All bars here are
    // day-session bars, so the trading day is the calendar date.
    const withS = (seq: CrossUpBar[]): CrossUpBar[] =>
      seq.map((bar) => {
        const taipei = new Date(bar.ts + 8 * 3600000);
        const epochDay = Math.floor((bar.ts + 8 * 3600000) / 86400000);
        const minute = taipei.getUTCHours() * 60 + taipei.getUTCMinutes();
        return { ...bar, s: epochDay * 1140 + 840 + (minute - 525) };
      });
    const seq60 = withS(barsAt(seq60PrevFalseThenTrue));
    const last = computeCrossUpStats(withS(signal1040), seq60);
    expect(last.filter60m.alignment.mode).toBe("s");
    expect(last.filter60m.retained.count).toBe(0);
    expect(last.filter60m.filteredOut.count).toBe(1);
    const first = computeCrossUpStats(withS(signal1045), seq60);
    expect(first.filter60m.alignment.mode).toBe("s");
    expect(first.filter60m.retained.count).toBe(1);
    expect(first.filter60m.alignment.containing60mFoundCount).toBe(1);
    expect(first.filter60m.alignment.containingIntervalContainsSignalCount).toBe(1);
    expect(first.filter60m.alignment.containingIntervalMismatchCount).toBe(0);
    expect(first.filter60m.alignment.previousIsImmediatePrecedingBucketCount).toBe(1);
    expect(first.filter60m.alignment.previousSameSessionCount).toBe(1);
  });
});

describe("previous-60m strata (prev60mStrata)", () => {
  const DAY60_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const day60 = (date: string, closes: number[]): [string, number, number][] =>
    closes.map((c, i) => [`${date} ${DAY60_STARTS[i]}`, c, c]);
  const flatCloses = (n: number, c = 100): number[] =>
    Array.from({ length: n }, () => c);
  const history60 = [
    ...day60("2025-12-29", flatCloses(5)),
    ...day60("2025-12-30", flatCloses(5)),
    ...day60("2025-12-31", flatCloses(5)),
    ...day60("2026-01-02", flatCloses(5)),
  ];
  // Signal at 10:45 on 2026-01-05 (duration 1, range gain 0,
  // exit-close gain (90/101-1)*100); its previous 60m bar is the
  // 09:45 bar, whose close is the variable under test below.
  const signal1045: CrossUpBar[] = [...flatCloses(23), 99, 101, 90].map(
    (c, i) => {
      const minute = 8 * 60 + 45 + i * 5;
      const hh = String(Math.floor(minute / 60)).padStart(2, "0");
      const mm = String(minute % 60).padStart(2, "0");
      return { ts: taipeiTs(`2026-01-05 ${hh}:${mm}`), o: c, h: c, l: c, c };
    },
  );
  const statsWithPrevClose = (prevClose: number) =>
    computeCrossUpStats(
      signal1045,
      barsAt([...history60, ...day60("2026-01-05", [100, prevClose, 100, 100, 100])]),
    );

  test("zone boundaries: close exactly on MINMA60/MAXMA60 is inBand", () => {
    expect(classifyPrev60mZone(99.999, 100, 110)).toBe("belowMin");
    expect(classifyPrev60mZone(100, 100, 110)).toBe("inBand");
    expect(classifyPrev60mZone(105, 100, 110)).toBe("inBand");
    expect(classifyPrev60mZone(110, 100, 110)).toBe("inBand");
    expect(classifyPrev60mZone(110.001, 100, 110)).toBe("aboveMax");
    // MINMA shares the 20-bar warm-up with MAXMA.
    const minMa = minMaSeries([...flatCloses(19), 99]);
    expect(minMa[18]).toBeNull();
    expect(minMa[19]).toBeCloseTo(99.8, 10);
  });

  test("distance-bin boundaries at r = -1%, -0.5%, -0.2%, 0, +0.2%", () => {
    const cases: [number, number][] = [
      [-0.02, 0],
      [-0.010001, 0],
      [-0.01, 1],
      [-0.005001, 1],
      [-0.005, 2],
      [-0.002001, 2],
      [-0.002, 3],
      [-0.000001, 3],
      [0, 3],
      [0.000001, 4],
      [0.002, 4],
      [0.002001, 5],
      [0.02, 5],
    ];
    for (const [r, bin] of cases) {
      expect(prev60mDistanceBinIndex(r)).toBe(bin);
    }
  });

  test("zones, bins and metrics over one signal; sums reconcile with filter60m", () => {
    // Previous 09:45 close 99: MINMA60 99.8, MAXMA60 99.95, so
    // belowMin and r = 99/99.95-1 ≈ -0.950% (bin 1).
    const below = statsWithPrevClose(99);
    expect(below.prev60mStrata.totalSignals).toBe(1);
    expect(below.prev60mStrata.warmupExcluded).toBe(0);
    expect(below.prev60mStrata.classified).toBe(1);
    expect(below.prev60mStrata.zones.belowMin.count).toBe(1);
    expect(below.prev60mStrata.zones.inBand.count).toBe(0);
    expect(below.prev60mStrata.zones.aboveMax.count).toBe(0);
    expect(below.prev60mStrata.distanceBins.map((b) => b.count)).toEqual([
      0, 1, 0, 0, 0, 0,
    ]);
    expect(below.filter60m.filteredOut.count).toBe(1);

    // Previous close 100: MINMA60 = MAXMA60 = 100, close exactly
    // on both boundaries -> inBand, r = 0 (bin 3), still filtered
    // out because the filter requires a strict >.
    const inBand = statsWithPrevClose(100);
    expect(inBand.prev60mStrata.zones.inBand.count).toBe(1);
    expect(inBand.prev60mStrata.distanceBins.map((b) => b.count)).toEqual([
      0, 0, 0, 1, 0, 0,
    ]);
    expect(inBand.filter60m.filteredOut.count).toBe(1);
    expect(inBand.filter60m.retained.count).toBe(0);

    // Previous close 101: MINMA60 100.05, MAXMA60 100.2, so
    // aboveMax and r = 101/100.2-1 ≈ +0.798% (bin 5).
    const above = statsWithPrevClose(101);
    const strata = above.prev60mStrata;
    expect(strata.zones.aboveMax.count).toBe(1);
    expect(strata.distanceBins.map((b) => b.count)).toEqual([0, 0, 0, 0, 0, 1]);
    expect(strata.distanceBins.map((b) => b.label)).toEqual([
      "r < -1%",
      "-1% ≤ r < -0.5%",
      "-0.5% ≤ r < -0.2%",
      "-0.2% ≤ r ≤ 0",
      "0 < r ≤ +0.2%",
      "r > +0.2%",
    ]);
    expect(above.filter60m.retained.count).toBe(1);

    // The single event's metrics, identical in its zone, its bin
    // and overallClassified.
    const exitGain = (90 / 101 - 1) * 100;
    for (const group of [
      strata.zones.aboveMax,
      strata.distanceBins[5],
      strata.overallClassified,
    ]) {
      expect(group?.count).toBe(1);
      expect(group?.shareOfClassifiedPct).toBe(100);
      expect(group?.shareOfTotalPct).toBe(100);
      expect(group?.durationMean).toBe(1);
      expect(group?.durationMedian).toBe(1);
      expect(group?.oneBarPct).toBe(100);
      expect(group?.maxGainMeanPct).toBe(0);
      expect(group?.maxGainMedianPct).toBe(0);
      expect(group?.maxGainGe05Pct).toBe(0);
      expect(group?.exitCloseGainMeanPct).toBeCloseTo(exitGain, 10);
      expect(group?.exitCloseGainMedianPct).toBeCloseTo(exitGain, 10);
      expect(group?.exitClosePositivePct).toBe(0);
      expect(group?.exitCloseGe05Pct).toBe(0);
      expect(group?.netMeanPct).toBeCloseTo(exitGain - 0.03, 10);
    }
    // Empty groups: zero shares, null means/medians.
    expect(strata.zones.belowMin.count).toBe(0);
    expect(strata.zones.belowMin.shareOfClassifiedPct).toBe(0);
    expect(strata.zones.belowMin.durationMean).toBeNull();
    expect(strata.zones.belowMin.netMeanPct).toBeNull();

    for (const stats of [below, inBand, above]) {
      const rec = stats.prev60mStrata.reconciliation;
      expect(rec.zoneTotal).toBe(stats.prev60mStrata.classified);
      expect(rec.zoneTotalMatchesClassified).toBe(true);
      expect(rec.distanceBinTotal).toBe(stats.prev60mStrata.classified);
      expect(rec.distanceBinTotalMatchesClassified).toBe(true);
      expect(rec.aboveMaxCount).toBe(stats.filter60m.retained.count);
      expect(rec.aboveMaxMatchesFilter60mRetained).toBe(true);
      expect(rec.belowMinPlusInBandCount).toBe(
        stats.filter60m.filteredOut.count,
      );
      expect(rec.belowMinPlusInBandMatchesFilter60mFilteredOut).toBe(true);
      expect(rec.positiveDistanceBinsMatchAboveMax).toBe(true);
      expect(rec.classifiedPlusWarmupExcluded).toBe(
        stats.prev60mStrata.totalSignals,
      );
      expect(rec.classifiedPlusWarmupMatchesTotalSignals).toBe(true);
    }
    expect(strata.notes).toContain("warmupExcluded");
    expect(strata.notes).toContain("-0.001%");
    expect(strata.notes).toContain("0.091%");
  });

  test("warm-up exclusion: short or missing 60m history classifies nothing", () => {
    const short = computeCrossUpStats(
      signal1045,
      barsAt(day60("2026-01-05", [100, 101, 100])),
    );
    const none = computeCrossUpStats(signal1045);
    for (const stats of [short, none]) {
      const strata = stats.prev60mStrata;
      expect(strata.totalSignals).toBe(1);
      expect(strata.warmupExcluded).toBe(1);
      expect(strata.warmupExcluded).toBe(stats.filter60m.warmupExcludedCount);
      expect(strata.classified).toBe(0);
      expect(strata.overallClassified.count).toBe(0);
      expect(strata.overallClassified.shareOfClassifiedPct).toBe(0);
      expect(strata.overallClassified.shareOfTotalPct).toBe(0);
      expect(strata.overallClassified.durationMean).toBeNull();
      expect(strata.zones.belowMin.count).toBe(0);
      expect(strata.zones.inBand.count).toBe(0);
      expect(strata.zones.aboveMax.count).toBe(0);
      expect(strata.distanceBins).toHaveLength(6);
      expect(strata.distanceBins.every((b) => b.count === 0)).toBe(true);
      expect(strata.reconciliation.zoneTotal).toBe(0);
      expect(strata.reconciliation.distanceBinTotal).toBe(0);
      expect(strata.reconciliation.classifiedPlusWarmupExcluded).toBe(1);
      expect(strata.reconciliation.classifiedPlusWarmupMatchesTotalSignals).toBe(
        true,
      );
      expect(strata.reconciliation.aboveMaxMatchesFilter60mRetained).toBe(true);
      expect(
        strata.reconciliation.belowMinPlusInBandMatchesFilter60mFilteredOut,
      ).toBe(true);
    }
  });

  test("no signals: empty strata with reconciling zeros", () => {
    const strata = computeCrossUpStats([], []).prev60mStrata;
    expect(strata.totalSignals).toBe(0);
    expect(strata.warmupExcluded).toBe(0);
    expect(strata.classified).toBe(0);
    expect(strata.distanceBins).toHaveLength(6);
    expect(strata.reconciliation.zoneTotalMatchesClassified).toBe(true);
    expect(strata.reconciliation.distanceBinTotalMatchesClassified).toBe(true);
    expect(strata.reconciliation.classifiedPlusWarmupMatchesTotalSignals).toBe(
      true,
    );
  });
});

describe("previous-60m MINMA filter and bands (filter60mMinma/filter60mBands)", () => {
  const DAY60_STARTS = ["08:45", "09:45", "10:45", "11:45", "12:45"];
  const day60 = (date: string, closes: number[]): [string, number, number][] =>
    closes.map((c, i) => [`${date} ${DAY60_STARTS[i]}`, c, c]);
  const flatCloses = (n: number, c = 100): number[] =>
    Array.from({ length: n }, () => c);
  const history60 = [
    ...day60("2025-12-29", flatCloses(5)),
    ...day60("2025-12-30", flatCloses(5)),
    ...day60("2025-12-31", flatCloses(5)),
    ...day60("2026-01-02", flatCloses(5)),
  ];
  // Same 10:45 signal as the prev60mStrata tests: previous 60m bar
  // is 09:45, duration 1, range gain 0, exit gain (90/101-1)*100.
  const signal1045: CrossUpBar[] = [...flatCloses(23), 99, 101, 90].map(
    (c, i) => {
      const minute = 8 * 60 + 45 + i * 5;
      const hh = String(Math.floor(minute / 60)).padStart(2, "0");
      const mm = String(minute % 60).padStart(2, "0");
      return { ts: taipeiTs(`2026-01-05 ${hh}:${mm}`), o: c, h: c, l: c, c };
    },
  );
  const statsWithPrevClose = (prevClose: number) =>
    computeCrossUpStats(
      signal1045,
      barsAt([...history60, ...day60("2026-01-05", [100, prevClose, 100, 100, 100])]),
    );

  test("band boundaries: MAXMA60 belongs to between, MINMA60 to belowOrEqual", () => {
    expect(classifyFilter60mBand(110.001, 100, 110)).toBe("aboveMax");
    expect(classifyFilter60mBand(110, 100, 110)).toBe("betweenMinMax");
    expect(classifyFilter60mBand(100.001, 100, 110)).toBe("betweenMinMax");
    expect(classifyFilter60mBand(100, 100, 110)).toBe("belowOrEqualMin");
    expect(classifyFilter60mBand(99.999, 100, 110)).toBe("belowOrEqualMin");
  });

  test("close exactly on MINMA60 fails the strict filter and lands in belowOrEqualMin", () => {
    // Previous close 100 with flat history: MINMA60 = MAXMA60 = 100.
    const stats = statsWithPrevClose(100);
    expect(stats.filter60mMinma.originalSignals).toBe(1);
    expect(stats.filter60mMinma.retained.count).toBe(0);
    expect(stats.filter60mMinma.filteredOut.count).toBe(1);
    expect(stats.filter60mMinma.warmupExcludedCount).toBe(0);
    expect(stats.filter60mMinma.notRetainedCount).toBe(1);
    expect(stats.filter60mBands.aboveMax.count).toBe(0);
    expect(stats.filter60mBands.betweenMinMax.count).toBe(0);
    expect(stats.filter60mBands.belowOrEqualMin.count).toBe(1);
    // Contrast with prev60mStrata, where the boundary is inBand.
    expect(stats.prev60mStrata.zones.inBand.count).toBe(1);
  });

  test("above MAXMA60 is retained by both filters; below MINMA60 by neither", () => {
    const above = statsWithPrevClose(101);
    expect(above.filter60mMinma.retained.count).toBe(1);
    expect(above.filter60mMinma.retained.shareOfOriginalSignals.sharePct).toBe(100);
    expect(above.filter60mMinma.filteredOut.count).toBe(0);
    expect(above.filter60mBands.aboveMax.count).toBe(1);
    const retained = above.filter60mMinma.retained;
    expect(retained.trueBreakdowns).toBe(1);
    expect(retained.trueBreakdownShare.sharePct).toBe(100);
    expect(retained.forcedBreakdowns).toBe(0);
    expect(retained.durationBars.mean).toBe(1);
    expect(retained.durationBars.median).toBe(1);
    expect(retained.durationBars.distribution).toHaveLength(11);
    expect(retained.durationBars.distribution[0]).toMatchObject({
      label: "1",
      count: 1,
      cumulativeSharePct: 100,
    });
    expect(retained.rangeGainPct.mean).toBe(0);
    const exitGain = (90 / 101 - 1) * 100;
    expect(retained.exitCloseGainPct.mean).toBeCloseTo(exitGain, 10);
    expect(retained.exitCloseGainPct.netMeanPct).toBeCloseTo(exitGain - 0.03, 10);

    const below = statsWithPrevClose(99);
    expect(below.filter60mMinma.retained.count).toBe(0);
    expect(below.filter60mMinma.filteredOut.count).toBe(1);
    expect(below.filter60mBands.belowOrEqualMin.count).toBe(1);
  });

  test("between MINMA60 and MAXMA60: retained by MINMA filter, filtered by MAXMA filter", () => {
    // Rising 60m history 81..100 over four day sessions, then
    // Jan 5 [101, 99, ...]: the previous 09:45 close 99 has
    // MA5 99.4 / MA10 97.2 / MA20 92.35, so MINMA60 92.35 < 99
    // <= MAXMA60 99.4.
    const rising = [81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100];
    const rising60 = [
      ...day60("2025-12-29", rising.slice(0, 5)),
      ...day60("2025-12-30", rising.slice(5, 10)),
      ...day60("2025-12-31", rising.slice(10, 15)),
      ...day60("2026-01-02", rising.slice(15, 20)),
      ...day60("2026-01-05", [101, 99, 100, 100, 100]),
    ];
    const stats = computeCrossUpStats(signal1045, barsAt(rising60));
    expect(stats.signals).toBe(1);
    expect(stats.filter60m.retained.count).toBe(0);
    expect(stats.filter60m.filteredOut.count).toBe(1);
    expect(stats.filter60mMinma.retained.count).toBe(1);
    expect(stats.filter60mMinma.filteredOut.count).toBe(0);
    expect(stats.filter60mBands.aboveMax.count).toBe(0);
    expect(stats.filter60mBands.betweenMinMax.count).toBe(1);
    expect(stats.filter60mBands.belowOrEqualMin.count).toBe(0);
    const between = stats.filter60mBands.betweenMinMax;
    expect(between.shareOfClassifiedPct).toBe(100);
    expect(between.durationMean).toBe(1);
    expect(between.durationMedian).toBe(1);
    expect(between.maxGainMeanPct).toBe(0);
    expect(between.exitCloseGainMeanPct).toBeCloseTo((90 / 101 - 1) * 100, 10);
  });

  test("warm-up counts as not retained and stays out of every band", () => {
    const short = computeCrossUpStats(
      signal1045,
      barsAt(day60("2026-01-05", [100, 101, 100])),
    );
    const none = computeCrossUpStats(signal1045);
    for (const stats of [short, none]) {
      expect(stats.filter60mMinma.retained.count).toBe(0);
      expect(stats.filter60mMinma.filteredOut.count).toBe(0);
      expect(stats.filter60mMinma.warmupExcludedCount).toBe(1);
      expect(stats.filter60mMinma.notRetainedCount).toBe(1);
      expect(stats.filter60mBands.totalSignals).toBe(1);
      expect(stats.filter60mBands.classified).toBe(0);
      expect(stats.filter60mBands.warmupExcludedCount).toBe(1);
      expect(stats.filter60mBands.aboveMax.count).toBe(0);
      expect(stats.filter60mBands.betweenMinMax.count).toBe(0);
      expect(stats.filter60mBands.belowOrEqualMin.count).toBe(0);
    }
  });

  test("reconciliation across filter60m, filter60mMinma and bands", () => {
    for (const stats of [
      statsWithPrevClose(99),
      statsWithPrevClose(100),
      statsWithPrevClose(101),
      computeCrossUpStats(signal1045),
    ]) {
      const rec = stats.filter60mBands.reconciliation;
      expect(rec.bandTotal).toBe(stats.filter60mBands.classified);
      expect(rec.bandTotalMatchesClassified).toBe(true);
      expect(rec.aboveMaxCount).toBe(stats.filter60m.retained.count);
      expect(rec.aboveMaxMatchesFilter60mRetained).toBe(true);
      expect(rec.aboveMaxPlusBetweenCount).toBe(
        stats.filter60mMinma.retained.count,
      );
      expect(rec.aboveMaxPlusBetweenMatchesFilter60mMinmaRetained).toBe(true);
      expect(rec.belowOrEqualMinCount).toBe(
        stats.filter60mMinma.filteredOut.count,
      );
      expect(rec.belowOrEqualMinMatchesFilter60mMinmaFilteredOut).toBe(true);
      expect(rec.classifiedPlusWarmupExcluded).toBe(
        stats.filter60mBands.totalSignals,
      );
      expect(rec.classifiedPlusWarmupMatchesTotalSignals).toBe(true);
      expect(
        stats.filter60mMinma.retained.count +
          stats.filter60mMinma.filteredOut.count +
          stats.filter60mMinma.warmupExcludedCount,
      ).toBe(stats.filter60mMinma.originalSignals);
    }
  });
});

describe("daily exit sweep + split exits (dailyExitSweep)", () => {
  // Same daily helpers / signal warm-up as the strategy1d tests:
  // 19 flat 100s, a 99 close, then 101 enters (index 20,
  // 2026-01-25) with MAXMA = MINMA = MA10 = 100, stop 100.
  const daily = (specs: [number, number, number, number][]): CrossUpBar[] =>
    specs.map(([o, h, l, c], i) => {
      const t = new Date(Date.UTC(2026, 0, 5 + i));
      const pad = (v: number) => String(v).padStart(2, "0");
      const date = `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
      return { ts: taipeiTs(`${date} 08:45`), o, h, l, c };
    });
  const flatDaily = (n: number, c = 100): [number, number, number, number][] =>
    Array.from({ length: n }, () => [c, c, c, c] as [number, number, number, number]);
  const signalWarmupDaily: [number, number, number, number][] = [
    ...flatDaily(19),
    [99, 99, 99, 99],
    [101, 101, 101, 101],
  ];
  const byKey = (
    s: ReturnType<typeof computeDailyExitSweepStats>,
    key: string,
  ) => {
    const variant = s.variants.find((v) => v.key === key);
    if (!variant) throw new Error(`missing variant ${key}`);
    return variant;
  };
  // Entry 101, three 120 closes (high 122), close 105 breaks
  // MA5/MA10/MAXMA but not MA20/MINMA (103.25), then close 101
  // (low 100.5, above the stop) breaks MA20/MINMA (103.3).
  const sweepSeq: [number, number, number, number][] = [
    ...signalWarmupDaily,
    [119, 122, 119, 120],
    [119, 122, 119, 120],
    [119, 122, 119, 120],
    [118, 120, 104, 105],
    [104, 106, 100.5, 101],
  ];

  test("five exit lines and two split variants re-run independently", () => {
    const s = computeDailyExitSweepStats(daily(sweepSeq));
    expect(s.variants.map((v) => v.key)).toEqual([
      "ma5",
      "ma10",
      "ma20",
      "maxma",
      "minma",
      "splitMa10Ma20",
      "splitMa10Minma",
    ]);
    expect(s.coverage).toMatchObject({
      barCount: 26,
      firstDate: "2026-01-05",
      lastDate: "2026-01-30",
    });
    // MA5/MA10/MAXMA exit at the 105 close (+4), MA20/MINMA one
    // bar later at 101 (0, a zero trade).
    for (const key of ["ma5", "ma10", "maxma"]) {
      const v = byKey(s, key);
      expect(v.trades).toBe(1);
      expect(v.points.grossSum).toBe(4);
      expect(v.points.netSumAfter4PointsCost).toBe(0);
      expect(v.points.netSumAfter6PointsCost).toBeNull();
      expect(v.exitReasons.exitLine?.count).toBe(1);
      expect(v.exitReasons.stopLoss?.count).toBe(0);
      expect(v.holdingBars.median).toBe(4);
      expect(v.openAtEnd).toBeNull();
    }
    for (const key of ["ma20", "minma"]) {
      const v = byKey(s, key);
      expect(v.trades).toBe(1);
      expect(v.zeroCount).toBe(1);
      expect(v.winRate.sharePct).toBe(0);
      expect(v.points.grossSum).toBe(0);
      expect(v.points.netSumAfter4PointsCost).toBe(-4);
      expect(v.holdingBars.median).toBe(5);
    }
    // Split: half at 105, half at 101, weighted exit 103 (+2);
    // net -2 after 4 points, -4 after 6.
    for (const key of ["splitMa10Ma20", "splitMa10Minma"]) {
      const v = byKey(s, key);
      expect(v.isSplit).toBe(true);
      expect(v.trades).toBe(1);
      expect(v.winCount).toBe(1);
      expect(v.points.grossSum).toBe(2);
      expect(v.points.netSumAfter4PointsCost).toBe(-2);
      expect(v.points.netSumAfter6PointsCost).toBe(-4);
      expect(v.points.netMeanAfter6PointsCost).toBe(-4);
      expect(v.exitReasons.bothExitLine).toEqual({
        count: 1,
        share: 1,
        sharePct: 100,
      });
      expect(v.exitReasons.fullStopLoss?.count).toBe(0);
      expect(v.exitReasons.partialThenStopLoss?.count).toBe(0);
      expect(v.exitReasons.stopLoss).toBeNull();
      expect(v.holdingBars.median).toBe(5);
      expect(v.largestTrade).toEqual({
        grossPoints: 2,
        entryDate: "2026-01-25",
        exitDate: "2026-01-30",
        firstExitDate: "2026-01-29",
        entryPrice: 101,
        weightedExitPrice: 103,
      });
      // Give-back: highest close 120 / highest high 122 minus
      // the weighted exit 103.
      expect(v.giveBack.byHighestClose.meanPoints).toBe(17);
      expect(v.giveBack.byHighestClose.meanPct).toBeCloseTo(
        (17 / 101) * 100,
        10,
      );
      expect(v.giveBack.byHighestHigh.meanPoints).toBe(19);
      expect(v.giveBack.byHighestHigh.meanPct).toBeCloseTo(
        (19 / 101) * 100,
        10,
      );
      // Exit year 2026 lands in the last era.
      expect(v.eras[3]).toEqual({
        label: "2024-2026",
        fromYear: 2024,
        toYear: 2026,
        trades: 1,
        netPointsAfter4: -2,
      });
      expect(v.outsideEraTrades).toBe(0);
    }
    // Latest bar and flat baseline state.
    expect(s.latestBar).toMatchObject({
      date: "2026-01-30",
      o: 104,
      h: 106,
      l: 100.5,
      c: 101,
    });
    expect(s.latestBar?.ma5).toBeCloseTo(113.2, 10);
    expect(s.latestBar?.ma10).toBeCloseTo(106.6, 10);
    expect(s.latestBar?.ma20).toBeCloseTo(103.3, 10);
    expect(s.latestBar?.maxMa).toBeCloseTo(113.2, 10);
    expect(s.latestBar?.minMa).toBeCloseTo(103.3, 10);
    expect(s.latestBar?.closeMinusMaxMaPoints).toBeCloseTo(-12.2, 10);
    expect(s.latestBar?.closeMinusMaxMaPct).toBeCloseTo(
      (101 / 113.2 - 1) * 100,
      10,
    );
    expect(s.baseline).toEqual({ key: "ma10", holding: false, openAtEnd: null });
  });

  test("split: both lines broken on one close exits the rest same-bar", () => {
    // Close 102 (low 100.5) is below both MA10 (106.2) and
    // MA20 (103.1): first half and remainder exit together.
    const s = computeDailyExitSweepStats(
      daily([
        ...signalWarmupDaily,
        [119, 122, 119, 120],
        [119, 122, 119, 120],
        [119, 122, 119, 120],
        [110, 112, 100.5, 102],
      ]),
    );
    const v = byKey(s, "splitMa10Ma20");
    expect(v.trades).toBe(1);
    expect(v.points.grossSum).toBe(1);
    expect(v.exitReasons.bothExitLine?.count).toBe(1);
    expect(v.largestTrade?.firstExitDate).toBe("2026-01-29");
    expect(v.largestTrade?.exitDate).toBe("2026-01-29");
    expect(v.largestTrade?.weightedExitPrice).toBe(102);
    expect(v.openAtEnd).toBeNull();
  });

  test("stop priority: full stop and partial-then-stop beat exit lines", () => {
    // Bar after entry: low 99 <= stop 100 and close 99 below
    // MA10 99.9 / MA5 99.8. Every variant exits at the stop
    // fill min(100, open 105) = 100, classified as stop.
    const full = computeDailyExitSweepStats(
      daily([...signalWarmupDaily, [105, 105, 99, 99]]),
    );
    for (const v of full.variants) {
      expect(v.trades).toBe(1);
      expect(v.points.grossSum).toBe(-1);
      if (v.isSplit) {
        expect(v.exitReasons.fullStopLoss?.count).toBe(1);
        expect(v.exitReasons.bothExitLine?.count).toBe(0);
      } else {
        expect(v.exitReasons.stopLoss?.count).toBe(1);
        expect(v.exitReasons.exitLine?.count).toBe(0);
      }
    }
    // After the first half exits at 105, a bar with low 99 and
    // close 103 (also below MA20/MINMA 103.4/103.4) stops the
    // remaining half at min(100, open 104) = 100: weighted
    // exit 102.5, +1.5 points, partialThenStopLoss.
    const partial = computeDailyExitSweepStats(
      daily([...sweepSeq.slice(0, -1), [104, 104, 99, 103]]),
    );
    for (const key of ["splitMa10Ma20", "splitMa10Minma"]) {
      const v = byKey(partial, key);
      expect(v.trades).toBe(1);
      expect(v.points.grossSum).toBe(1.5);
      expect(v.exitReasons.partialThenStopLoss?.count).toBe(1);
      expect(v.exitReasons.bothExitLine?.count).toBe(0);
    }
    // Single MA20/MINMA on the same bar: stop wins over the
    // exit line, exit at the stop fill 100 (-1).
    for (const key of ["ma20", "minma"]) {
      const v = byKey(partial, key);
      expect(v.points.grossSum).toBe(-1);
      expect(v.exitReasons.stopLoss?.count).toBe(1);
      expect(v.exitReasons.exitLine?.count).toBe(0);
    }
  });

  test("open at end is excluded from closed stats and reported", () => {
    // Entry 101, close 105, data ends while holding.
    const s = computeDailyExitSweepStats(
      daily([...signalWarmupDaily, [101, 105, 101, 105]]),
    );
    for (const v of s.variants) {
      expect(v.trades).toBe(0);
      expect(v.points.grossSum).toBe(0);
      expect(v.gainPct.mean).toBeNull();
      expect(v.maxDrawdownNetAfter4Points).toBeNull();
      expect(v.largestTrade).toBeNull();
      expect(v.openAtEnd).toMatchObject({
        entryDate: "2026-01-25",
        entryPrice: 101,
        stopPrice: 100,
        lastDate: "2026-01-26",
        lastClose: 105,
        remainingFraction: 1,
        partialExitDate: null,
        realizedPartialPoints: null,
        floatingPoints: 4,
        totalMarkToMarketPoints: 4,
      });
    }
    expect(s.baseline.holding).toBe(true);
    // strategy1dMa10Exit settles the open trade; the sweep
    // baseline excludes it, so the reconciliation differs by
    // exactly that one settled trade.
    expect(s.reconciliation.baselineTrades).toBe(0);
    expect(s.reconciliation.baselineOpenAtEndExcluded).toBe(1);
    expect(s.reconciliation.strategy1dMa10ExitTrades).toBe(1);
    expect(s.reconciliation.baselineMinusStrategy1dTrades).toBe(-1);

    // Split variant with only the first half exited at the data
    // end (sequence truncated at the 105 close): whole trade
    // stays out of the closed statistics.
    const truncated = computeDailyExitSweepStats(
      daily(sweepSeq.slice(0, -1)),
    );
    const split = byKey(truncated, "splitMa10Ma20");
    expect(split.trades).toBe(0);
    expect(split.openAtEnd).toMatchObject({
      entryDate: "2026-01-25",
      entryPrice: 101,
      stopPrice: 100,
      lastClose: 105,
      remainingFraction: 0.5,
      partialExitDate: "2026-01-29",
      partialExitPrice: 105,
      realizedPartialPoints: 2,
      floatingPoints: 2,
      totalMarkToMarketPoints: 4,
    });
    // The MA10 baseline closed that same trade at 105.
    expect(byKey(truncated, "ma10").trades).toBe(1);
    expect(truncated.baseline.holding).toBe(false);
  });

  test("baseline reconciles with strategy1dMa10Exit when flat", () => {
    // Two-trade sequence from the strategy1d tests: +1 then -7.
    const seq = daily([
      ...signalWarmupDaily,
      [108, 108, 108, 108],
      [109, 109, 109, 109],
      [104, 104, 104, 104],
      [103, 103, 103, 103],
      [102, 102, 102, 102],
      [107, 107, 107, 107],
      [100, 101, 99, 100],
    ]);
    const s = computeDailyExitSweepStats(seq);
    const baseline = byKey(s, "ma10");
    const strategy1d = computeStrategy1dMa10ExitStats(seq);
    expect(baseline.trades).toBe(strategy1d.trades);
    expect(baseline.points.grossSum).toBe(strategy1d.points.grossSum);
    expect(baseline.points.netSumAfter4PointsCost).toBe(
      strategy1d.points.netSumAfter4PointsCost,
    );
    expect(baseline.winRate).toEqual(strategy1d.winRate);
    expect(baseline.holdingBars.median).toBe(strategy1d.holdingBars.median);
    expect(s.reconciliation.baselineMinusStrategy1dTrades).toBe(0);
    expect(s.reconciliation.baselineMinusStrategy1dNetPointsAfter4).toBe(0);
    expect(s.reconciliation.baselineOpenAtEndExcluded).toBe(0);
    // Largest trade +1 (101 -> 102); removing it leaves the -7
    // trade net of its own 4 points. Net curve -3 then -14 from
    // the starting peak 0: max drawdown 14.
    expect(baseline.largestTrade).toMatchObject({
      grossPoints: 1,
      entryDate: "2026-01-25",
      exitDate: "2026-01-30",
      entryPrice: 101,
      weightedExitPrice: 102,
    });
    expect(baseline.netSumAfter4ExcludingLargestTrade).toBe(-11);
    expect(baseline.maxDrawdownNetAfter4Points).toBe(14);
    expect(baseline.eras[3]).toEqual({
      label: "2024-2026",
      fromYear: 2024,
      toYear: 2026,
      trades: 2,
      netPointsAfter4: -14,
    });
    // Cutoff reconciliation structure (synthetic dates are all
    // before the cutoff, so it covers the whole sequence and
    // does not match the real-history expectation).
    expect(s.reconciliation.dataExtendsBeyond20261214).toBe(false);
    expect(s.reconciliation.through20261214).toMatchObject({
      cutoffDate: "2026-12-14",
      barCount: seq.length,
      trades: 2,
      grossPoints: -6,
      netPointsAfter4: -14,
      openAtEndExcluded: 0,
      expectedTrades: 276,
      expectedNetPointsAfter4Rounded: 23831,
      matchesExpected: false,
    });

    // Wired into computeCrossUpStats as the third bar series.
    const wired = computeCrossUpStats([], [], seq);
    expect(wired.dailyExitSweep).toEqual(s);
    expect(wired.method.dailyExitSweep).toBe(s.notes);
  });

  test("empty input is well-formed", () => {
    const empty = computeDailyExitSweepStats([]);
    expect(empty.coverage).toEqual({
      barCount: 0,
      firstDate: null,
      lastDate: null,
      firstBar: null,
      lastBar: null,
    });
    expect(empty.latestBar).toBeNull();
    expect(empty.baseline).toEqual({
      key: "ma10",
      holding: false,
      openAtEnd: null,
    });
    expect(empty.variants).toHaveLength(7);
    for (const v of empty.variants) {
      expect(v.trades).toBe(0);
      expect(v.points.grossSum).toBe(0);
      expect(v.openAtEnd).toBeNull();
      expect(v.eras).toHaveLength(4);
    }
    expect(empty.reconciliation.through20261214.barCount).toBe(0);
    expect(empty.reconciliation.through20261214.matchesExpected).toBe(false);
    expect(computeCrossUpStats([]).dailyExitSweep.coverage.barCount).toBe(0);
  });
});

describe("previous-60m lower-wick support (prev60mLowerWickSupport)", () => {
  // One episode: prev 60m bar + episode 60m bar, with the 5m
  // observation window starting at the episode bar. Default prev
  // o110 h115 l100 c112 -> band [100, 110], L = 10.
  const episode = (
    window: [number, number, number, number][],
    opts: {
      prev?: [number, number, number, number];
      prevTime?: string;
      episodeTime?: string;
    } = {},
  ) => {
    const prevTime = opts.prevTime ?? "2026-01-05 08:45";
    const episodeTime = opts.episodeTime ?? "2026-01-05 09:45";
    const [po, ph, pl, pc] = opts.prev ?? [110, 115, 100, 112];
    const bars60m: CrossUpBar[] = [
      { ts: taipeiTs(prevTime), o: po, h: ph, l: pl, c: pc },
      { ts: taipeiTs(episodeTime), o: 112, h: 113, l: 111, c: 112 },
    ];
    const bars5m: CrossUpBar[] = window.map(([o, h, l, c], i) => ({
      ts: taipeiTs(episodeTime) + i * 5 * 60000,
      o,
      h,
      l,
      c,
    }));
    return computePrev60mLowerWickSupportStats(bars60m, bars5m);
  };

  test("classification a/b/c; low exactly at prevLow is not a break", () => {
    // (a) never touched: every low above bandTop 110.
    const a = episode([
      [115, 116, 111, 114],
      [114, 115, 112, 113],
    ]);
    expect(a.exclusions.includedEpisodes).toBe(1);
    expect(a.main.classification.aNotTouched.count).toBe(1);
    expect(a.main.touchedCount).toBe(0);
    expect(a.main.executable.version2Stop.trades).toBe(0);
    expect(a.main.executable.version2Stop.maxDrawdown.points).toBeNull();
    // (b) touched at low = bandTop, later low exactly prevLow 100
    // holds (equality is not a break, no stop exit either).
    const b = episode([
      [115, 116, 110, 112],
      [112, 113, 100, 108],
    ]);
    expect(b.main.classification.bTouchedHeld.count).toBe(1);
    expect(b.main.holdRate.sharePct).toBe(100);
    expect(b.main.touchBarOrdinal).toMatchObject({ count: 1, mean: 1, median: 1 });
    // Entry 112 (touch close), window-end exit 108: net -8 both.
    expect(b.main.executable.version1WindowEndClose.netPoints.total).toBe(-8);
    expect(b.main.executable.version2Stop.netPoints.total).toBe(-8);
    expect(b.main.executable.version2Stop.stopExit?.count).toBe(0);
    expect(b.main.executable.version2Stop.winRate.count).toBe(0);
    // (c) touched, then low 99 < prevLow breaks; stop fills at 100.
    const c = episode([
      [115, 116, 109, 112],
      [105, 106, 99, 102],
    ]);
    expect(c.main.classification.cBroken.count).toBe(1);
    expect(c.main.holdRate.sharePct).toBe(0);
    expect(c.main.executable.version2Stop.netPoints.total).toBe(-16);
    expect(c.main.executable.version2Stop.stopExit).toMatchObject({
      count: 1,
      gapOpenExitCount: 0,
    });
  });

  test("L=0 excluded, zero window excluded, short window classified", () => {
    // Prev o100 l100 c105: bandTop = 100, L = 0.
    const zeroL = episode([[110, 111, 109, 110]], { prev: [100, 110, 100, 105] });
    expect(zeroL.exclusions).toMatchObject({
      noPrevious60m: 1,
      zeroLengthWick: 1,
      includedEpisodes: 0,
    });
    expect(zeroL.reconciliation.deduplicatedMatches).toBe(true);
    expect(zeroL.reconciliation.rawMatches).toBe(true);
    // L > 0 but no 5m bar inside the window.
    const zeroWindow = episode([]);
    expect(zeroWindow.exclusions.zeroWindowBars).toBe(1);
    expect(zeroWindow.exclusions.includedEpisodes).toBe(0);
    expect(zeroWindow.windowBarCountDistribution).toMatchObject({
      candidateEpisodes: 1,
      exactly12: 0,
      fewerThan12: 0,
      zero: 1,
    });
    // Fewer than 12 window bars: classified on the actual bars.
    const short = episode([
      [115, 116, 111, 114],
      [114, 115, 112, 113],
      [113, 114, 112, 113],
    ]);
    expect(short.exclusions.includedEpisodes).toBe(1);
    expect(short.windowBarCountDistribution.fewerThan12).toBe(1);
    expect(short.windowBarCountDistribution.byCount).toEqual([
      { windowBars: 3, count: 1 },
    ]);
    expect(short.main.classification.aNotTouched.count).toBe(1);
  });

  test("stop gap exits at open; entry-bar break is flagged, not stopped", () => {
    // Touch entry 111, next bar gaps open 95 < prevLow 100.
    const gap = episode([
      [112, 113, 109, 111],
      [95, 96, 94, 95],
    ]);
    expect(gap.main.classification.cBroken.count).toBe(1);
    expect(gap.main.executable.version2Stop.netPoints.total).toBe(-20);
    expect(gap.main.executable.version2Stop.stopExit).toMatchObject({
      count: 1,
      gapOpenExitCount: 1,
    });
    expect(gap.main.executable.entryBarNotBroken.trades).toBe(1);
    expect(gap.main.executable.entryBarAlreadyBroken.trades).toBe(0);
    // Touch bar itself breaks (low 99 < 100): still entered at its
    // close 101, flagged, and the stop is not checked on the
    // entry bar, so version 2 exits at the window end 104.
    const broke = episode([
      [108, 109, 99, 101],
      [102, 103, 101, 104],
    ]);
    expect(broke.main.classification.cBroken.count).toBe(1);
    expect(broke.main.executable.version2Stop.stopExit?.count).toBe(0);
    expect(broke.main.executable.version2Stop.netPoints.total).toBe(-1);
    expect(broke.main.executable.entryBarAlreadyBroken).toMatchObject({
      trades: 1,
      version2TotalNetPoints: -1,
    });
    expect(
      broke.main.executable.entryBarAlreadyBroken.version2MeanNetPct,
    ).toBeCloseTo((-1 / 101) * 100, 10);
    expect(broke.main.executable.entryBarNotBroken.trades).toBe(0);
    // First window bar opens below prevLow: gap-open-below count.
    const gapOpen = episode([
      [99, 100, 98, 99],
      [100, 101, 99, 100],
    ]);
    expect(gapOpen.main.gapOpenBelowBandBottom.count).toBe(1);
    expect(gapOpen.main.gapOpenBelowBandBottom.classification.cBroken).toBe(1);
  });

  test("control band is the main band shifted down by one L", () => {
    // Main band [100, 110], control band [90, 100]. Lows 105/100/95:
    // main touches bar 1 and breaks (95 < 100); control touches
    // bar 2 (low = 100 = control bandTop) and holds (95 >= 90).
    const s = episode([
      [112, 113, 105, 111],
      [108, 109, 100, 107],
      [106, 107, 95, 104],
    ]);
    expect(s.main.classification.cBroken.count).toBe(1);
    expect(s.controlShiftedDownOneL.classification.bTouchedHeld.count).toBe(1);
    // Control entry is bar 2's close 107, window-end exit 104.
    expect(
      s.controlShiftedDownOneL.executable.version2Stop.netPoints.total,
    ).toBe(-7);
    expect(s.controlShiftedDownOneL.touchBarOrdinal.mean).toBe(2);
    // Main stop exit at 100 from entry 111: net -15.
    expect(s.main.executable.version2Stop.netPoints.total).toBe(-15);
    expect(s.comparison.mainMinusControl.touchRatePctPoints).toBe(0);
    expect(s.comparison.mainMinusControl.holdRatePctPoints).toBe(-100);
    // Lows stay above 100: main touched-held, control untouched.
    const held = episode([
      [112, 113, 105, 111],
      [110, 111, 104, 109],
    ]);
    expect(held.main.classification.bTouchedHeld.count).toBe(1);
    expect(held.controlShiftedDownOneL.classification.aNotTouched.count).toBe(1);
    expect(held.comparison.mainMinusControl.touchRatePctPoints).toBe(100);
  });

  test("same vs cross session by session key, night across midnight", () => {
    const window: [number, number, number, number][] = [[115, 116, 111, 114]];
    const sameDay = episode(window);
    expect(sameDay.groups.sessionRelation[0]?.episodes).toBe(1);
    expect(sameDay.groups.sessionRelation[1]?.episodes).toBe(0);
    // Day last bar 12:45 -> night first bar 15:00 is cross-session.
    const dayToNight = episode(window, {
      prevTime: "2026-01-05 12:45",
      episodeTime: "2026-01-05 15:00",
    });
    expect(dayToNight.groups.sessionRelation[1]?.episodes).toBe(1);
    // Night 23:00 -> next calendar day 00:00 is the same session.
    const acrossMidnight = episode(window, {
      prevTime: "2026-01-05 23:00",
      episodeTime: "2026-01-06 00:00",
    });
    expect(acrossMidnight.groups.sessionRelation[0]?.episodes).toBe(1);
    // Night last bar 04:00 -> day first bar 08:45 is cross-session.
    const nightToDay = episode(window, {
      prevTime: "2026-01-06 04:00",
      episodeTime: "2026-01-06 08:45",
    });
    expect(nightToDay.groups.sessionRelation[1]?.episodes).toBe(1);
  });

  test("duplicate timestamps removed keeping the first bar", () => {
    const prev: CrossUpBar = {
      ts: taipeiTs("2026-01-05 08:45"),
      o: 110,
      h: 115,
      l: 100,
      c: 112,
    };
    const current: CrossUpBar = {
      ts: taipeiTs("2026-01-05 09:45"),
      o: 112,
      h: 113,
      l: 111,
      c: 112,
    };
    const touch: CrossUpBar = {
      ts: taipeiTs("2026-01-05 09:45"),
      o: 115,
      h: 116,
      l: 110,
      c: 112,
    };
    const s = computePrev60mLowerWickSupportStats(
      [prev, current, { ...current, o: 1, h: 1, l: 1, c: 1 }],
      [touch, { ...touch, o: 1, h: 1, l: 1, c: 1 }],
    );
    expect(s.coverage.bars60m).toMatchObject({
      rawBarCount: 3,
      deduplicatedBarCount: 2,
      duplicateTimestampGroupCount: 1,
      duplicateTimestampExtraCount: 1,
    });
    expect(s.coverage.bars5m.duplicateTimestampExtraCount).toBe(1);
    expect(s.exclusions.duplicate60mRemoved).toBe(1);
    expect(s.exclusions.includedEpisodes).toBe(1);
    // The kept first copies classify as touched-held, not broken
    // by the duplicate copies' low of 1.
    expect(s.main.classification.bTouchedHeld.count).toBe(1);
    expect(s.reconciliation.rawMatches).toBe(true);
    expect(s.reconciliation.classificationMatchesIncluded).toBe(true);
  });

  test("wick-length and era group boundaries; spot check; wiring", () => {
    // prevClose 10000, bandTop 10000: L 9/10/30/31 -> 0.09% /
    // exactly 0.1% / exactly 0.3% / 0.31% (middle group inclusive).
    const window: [number, number, number, number][] = [
      [10010, 10011, 10005, 10008],
    ];
    const groupOf = (low: number) => {
      const s = episode(window, { prev: [10010, 10020, low, 10000] });
      return s.groups.wickLengthPct.map((group) => group.episodes);
    };
    expect(groupOf(9991)).toEqual([1, 0, 0]);
    expect(groupOf(9990)).toEqual([0, 1, 0]);
    expect(groupOf(9970)).toEqual([0, 1, 0]);
    expect(groupOf(9969)).toEqual([0, 0, 1]);
    // Era by episode Taipei calendar year.
    const era = episode(window, {
      prev: [10010, 10020, 9990, 10000],
      prevTime: "2013-06-03 08:45",
      episodeTime: "2013-06-03 09:45",
    });
    expect(era.groups.eras.map((group) => group.episodes)).toEqual([1, 0, 0, 0]);
    expect(era.groups.outsideEraEpisodes).toBe(0);
    // Spot check 2026-12-14 10:45, expected band [36987, 37167]:
    // touch on bar 1 (low 37161), held, entry 37209, exit 37198.
    const spotWindow: [number, number, number, number][] = [
      [37165, 37225, 37161, 37209],
      ...Array.from({ length: 10 }, () => [37200, 37210, 37190, 37200] as [number, number, number, number]),
      [37140, 37233, 37133, 37198],
    ];
    const spot = episode(spotWindow, {
      prev: [37393, 37400, 36987, 37167],
      prevTime: "2026-12-14 09:45",
      episodeTime: "2026-12-14 10:45",
    });
    expect(spot.spotChecks[0]).toMatchObject({
      found: true,
      included: true,
      matchesExpectedBand: true,
      prevOpen: 37393,
      prevClose: 37167,
      prevLow: 36987,
      bandBottom: 36987,
      bandTop: 37167,
      wickLength: 180,
      windowBarCount: 12,
      windowMinLow: 37133,
      classification: "bTouchedHeld",
      touchBarOrdinal: 1,
      entryPrice: 37209,
      entryBarAlreadyBroken: false,
      version1ExitPrice: 37198,
      version1NetPoints: -15,
      version2ExitPrice: 37198,
      version2NetPoints: -15,
      version2StopExit: false,
    });
    expect(spot.spotChecks[1]?.found).toBe(false);
    // Wired into computeCrossUpStats (5m bars first, 60m second).
    const bars60m: CrossUpBar[] = [
      { ts: taipeiTs("2026-01-05 08:45"), o: 110, h: 115, l: 100, c: 112 },
      { ts: taipeiTs("2026-01-05 09:45"), o: 112, h: 113, l: 111, c: 112 },
    ];
    const bars5m: CrossUpBar[] = [
      { ts: taipeiTs("2026-01-05 09:45"), o: 115, h: 116, l: 110, c: 112 },
    ];
    const direct = computePrev60mLowerWickSupportStats(bars60m, bars5m);
    const wired = computeCrossUpStats(bars5m, bars60m, []);
    expect(wired.prev60mLowerWickSupport).toEqual(direct);
    expect(wired.method.prev60mLowerWickSupport).toBe(direct.notes);
  });

  test("empty input is well-formed", () => {
    const empty = computePrev60mLowerWickSupportStats([], []);
    expect(empty.coverage.bars60m.rawBarCount).toBe(0);
    expect(empty.coverage.bars5m.firstBar).toBeNull();
    expect(empty.exclusions.includedEpisodes).toBe(0);
    expect(empty.main.episodes).toBe(0);
    expect(empty.main.executable.version1WindowEndClose.trades).toBe(0);
    expect(empty.main.concentrationVersion2.largestNetPoints).toBeNull();
    expect(empty.spotChecks).toHaveLength(2);
    expect(empty.spotChecks[0]?.found).toBe(false);
    expect(empty.reconciliation.deduplicatedMatches).toBe(true);
    expect(empty.reconciliation.rawMatches).toBe(true);
    expect(
      computeCrossUpStats([]).prev60mLowerWickSupport.exclusions
        .includedEpisodes,
    ).toBe(0);
  });
});
