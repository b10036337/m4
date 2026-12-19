// Regression tests for date display: daily bars show their trading
// day (`day`); intraday bars show the actual Taipei calendar date of
// ts. The night session opens 15:00 on the previous calendar evening
// and belongs to the next trading day internally, but the calendar
// date has not rolled — 2026-12-11 15:00 bars read 12/11, not the
// 12/14 trading day, and only after midnight read 12/12.
// Run: bun test client/src/chart.test.ts
import { describe, expect, test } from "bun:test";
import {
applyIndicatorToggle,
buildBreakPrevLowVolSeries,
buildEquityModel,
buildLiveHourOhlSeries,
buildPrevHourSeries,
crosshairPriceAtY,
fmtBarDateTime,
fmtBarLabel,
hourBucketS,
layoutPriceTags,
nextHLinePrices,
planBMarkers,
type BTradeMarker,
type Toggles,
} from "./chart";
import type { Bar } from "../../server/src/indicators";

// Epoch ms of a Taipei wall-clock time.
function taipei(y: number, mo: number, d: number, hh: number, mi: number): number {
  return Date.UTC(y, mo - 1, d, hh - 8, mi);
}

describe("fmtBarLabel: daily = trading day, intraday = actual calendar date", () => {
  test("daily bottom-fractal bar 2024-02-20 (ts = 02-19 15:00 night open)", () => {
    const bar = { day: "2024-02-20", ts: taipei(2024, 2, 19, 15, 0) };
    expect(fmtBarLabel(bar, "1d")).toBe("2024/02/20");
  });

  test("daily top-fractal bar 2024-02-27 (ts = 02-26 15:00 night open)", () => {
    const bar = { day: "2024-02-27", ts: taipei(2024, 2, 26, 15, 0) };
    expect(fmtBarLabel(bar, "1d")).toBe("2024/02/27");
  });

  test("latest daily bar 2026-12-11 (ts = 12-10 15:00), not 12-10", () => {
    const bar = { day: "2026-12-11", ts: taipei(2026, 12, 10, 15, 0) };
    expect(fmtBarLabel(bar, "1d")).toBe("2026/12/11");
    expect(fmtBarDateTime(bar, "1d")).toBe("2026/12/11");
  });

  test("intraday night session 15:00: still that calendar date, not next trading day", () => {
    // 2026-12-11 (Fri) 15:00 night open belongs to trading day
    // 2026-12-14 (Mon), but the calendar date is still 12/11.
    const bar = { day: "2026-12-14", ts: taipei(2026, 12, 11, 15, 0) };
    expect(fmtBarLabel(bar, "60m")).toBe("12/11 15:00");
    expect(fmtBarLabel(bar, "5m")).toBe("12/11 15:00");
    expect(fmtBarDateTime(bar, "1m")).toBe("2026/12/11 15:00");
    expect(fmtBarLabel({ day: "2026-12-14", ts: taipei(2026, 12, 11, 23, 55) }, "5m")).toBe(
      "12/11 23:55",
    );
  });

  test("intraday date rolls at midnight 00:00, day session keeps its date", () => {
    expect(fmtBarLabel({ day: "2026-12-14", ts: taipei(2026, 12, 12, 0, 0) }, "5m")).toBe(
      "12/12 00:00",
    );
    expect(fmtBarLabel({ day: "2026-12-14", ts: taipei(2026, 12, 12, 4, 55) }, "5m")).toBe(
      "12/12 04:55",
    );
    expect(fmtBarLabel({ day: "2026-12-14", ts: taipei(2026, 12, 14, 8, 45) }, "60m")).toBe(
      "12/14 08:45",
    );
  });
});

// 日K分型遮罩 and 日K星號分型遮罩 are mutually exclusive: turning either
// on turns the other off so their background colors never stack.
describe("applyIndicatorToggle: mask mutual exclusion", () => {
  const base: Toggles = {
    ma5: false,
    ma10: false,
    ma20: false,
    maMax: false,
    maMin: false,
    maMax510: false,
    maMin510: false,
    maRatio: false,
    maBandVol: false,
    er: false,
    erMask: true,
    prevClose60: false,
    prevWick60: false,
    liveOhl60: false,
    bTrades: true,
    breakPrevLowVol60: false,
    boll: false,
    vmc: false,
    fractal: false,
    dailyMask: false,
    dailyStarMask: false,
    kd: false,
    rsi: false,
    macd: false,
  };

  test("turning on the star mask turns off the plain mask, and vice versa", () => {
    const plain = applyIndicatorToggle(base, "dailyMask", true);
    expect(plain.dailyMask).toBe(true);
    expect(plain.dailyStarMask).toBe(false);

    const star = applyIndicatorToggle(plain, "dailyStarMask", true);
    expect(star.dailyStarMask).toBe(true);
    expect(star.dailyMask).toBe(false);

    const plainAgain = applyIndicatorToggle(star, "dailyMask", true);
    expect(plainAgain.dailyMask).toBe(true);
    expect(plainAgain.dailyStarMask).toBe(false);
  });

  test("turning a mask off does not turn the other on; other toggles are unaffected", () => {
    const star = applyIndicatorToggle(base, "dailyStarMask", true);
    const off = applyIndicatorToggle(star, "dailyStarMask", false);
    expect(off.dailyStarMask).toBe(false);
    expect(off.dailyMask).toBe(false);

    const withMa = applyIndicatorToggle(star, "ma5", true);
    expect(withMa.ma5).toBe(true);
    expect(withMa.dailyStarMask).toBe(true);
    expect(withMa.dailyMask).toBe(false);
  });
});


// Equity (盯市) alignment: the model is indexed by the same bar array
// as the main chart; a trade's entry/exit bucketS selects exactly the
// bar whose close marks it, holding shading spans entry..exit bars
// inclusive, and the exit bar's value is the realized cumulative.
describe("buildEquityModel: per-bar alignment with candles", () => {
  const bar = (i: number, c: number): Bar => ({
    s: 1000 + i * 1140,
    day: `2026-01-${String(5 + i).padStart(2, "0")}`,
    ts: i * 86400000,
    contract: "202601",
    o: c,
    h: c,
    l: c,
    c,
    v: 1,
  });
  const bars = [100, 110, 120, 90, 95, 130].map((c, i) => bar(i, c));

  test("entry bar marks at its own close, holding bars follow closes, exit bar is realized", () => {
    // Enter bar 1 @105, exit bar 3 @92 (realized -13).
    const model = buildEquityModel(
      bars,
      [{ entryBucketS: bars[1]!.s, entryPrice: 105, exitBucketS: bars[3]!.s, exitPrice: 92 }],
      null,
    );
    expect(model.mtm).toEqual([0, 5, 15, -13, -13, -13]);
    expect(model.holding).toEqual([false, true, true, true, false, false]);
    expect(model.intervals).toEqual([{ start: 1, end: 3, open: false }]);
    expect(model.total).toBe(-13);
  });

  test("same-bar entry+exit and same-bar re-entry stay on that bar", () => {
    const model = buildEquityModel(
      bars,
      [
        { entryBucketS: bars[2]!.s, entryPrice: 115, exitBucketS: bars[2]!.s, exitPrice: 118 },
        { entryBucketS: bars[2]!.s, entryPrice: 119, exitBucketS: null, exitPrice: null },
      ],
      130,
    );
    // Bar 2 is valued off the re-entry (close 120 - 119 + realized 3),
    // the open tail at the current price (130 - 119 + 3).
    expect(model.mtm[2]).toBe(4);
    expect(model.mtm[5]).toBe(14);
    expect(model.holding[2]).toBe(true);
    expect(model.intervals).toEqual([{ start: 2, end: 5, open: true }]);
    expect(model.total).toBe(14);
  });

  test("trimmed history: baseline and an entry before the first loaded bar", () => {
    const model = buildEquityModel(
      bars.slice(3),
      [
        { entryBucketS: bars[0]!.s, entryPrice: 100, exitBucketS: bars[1]!.s, exitPrice: 108 },
        { entryBucketS: bars[2]!.s, entryPrice: 115, exitBucketS: null, exitPrice: null },
      ],
      130,
    );
    expect(model.baseline).toBe(8);
    // First loaded bar (close 90): 8 + (90 - 115) = -17, still holding.
    expect(model.mtm[0]).toBe(-17);
    expect(model.holding).toEqual([true, true, true]);
    expect(model.intervals).toEqual([{ start: 0, end: 2, open: true }]);
  });
});

// 60m bucket alignment for the 5m 前一60K下影線區 / 當根60K開高低： a
// 5m bar's containing 60m bucket is floor(s/60)*60 in bar-key space
// (s = epochDay*1140 + session minute offset; night 15:00 = 0, day
// 08:45 = 840). Day-session 60m buckets start 08:45/09:45/… (offsets
// 840/900/…), night buckets hourly from 15:00 across midnight
// (23:00 = 480, 00:00 = 540, 04:00 = 780) — never a clock-hour guess.
describe("hourBucketS: 5m → containing 60m bucket", () => {
  const DAY = 20000; // arbitrary epochDay
  const sAt = (offset: number) => DAY * 1140 + offset;
  test("day session: 08:45–09:40 5m bars share the 08:45 bucket, 09:45 starts the next", () => {
    expect(hourBucketS(sAt(840))).toBe(sAt(840)); // 08:45
    expect(hourBucketS(sAt(845))).toBe(sAt(840)); // 08:50
    expect(hourBucketS(sAt(895))).toBe(sAt(840)); // 09:40, last 5m of the bucket
    expect(hourBucketS(sAt(900))).toBe(sAt(900)); // 09:45
    expect(hourBucketS(sAt(1080))).toBe(sAt(1080)); // 12:45, last day bucket
    expect(hourBucketS(sAt(1135))).toBe(sAt(1080)); // 13:40
  });

  test("night session across midnight stays in the same trading day's buckets", () => {
    expect(hourBucketS(sAt(0))).toBe(sAt(0)); // 15:00
    expect(hourBucketS(sAt(535))).toBe(sAt(480)); // 23:55 → 23:00 bucket
    expect(hourBucketS(sAt(540))).toBe(sAt(540)); // 00:00
    expect(hourBucketS(sAt(835))).toBe(sAt(780)); // 04:55 → 04:00 bucket
  });

});

// 前60K收盤 + 前一60K下影線區： derived locally from the revealed 5m
// bars — each bucket's 12 5m bars aggregate to its 60m bar and every
// 5m bar shows the PREVIOUS completed bucket's close and lower-wick
// band [low, min(open, close)] （是前60K的畫在5K上）, flat across the
// bucket, stepping at the next. Null = no previous traded bucket in
// the window, or the window started mid-bucket so that bucket's true
// open/low are unknown. A zero-length wick stays a value.
describe("buildPrevHourSeries: previous 60m close/wick from 5m bars", () => {
  const DAY = 20000;
  const sAt = (offset: number) => DAY * 1140 + offset;
  const barAt = (
    offset: number,
    o: number,
    l: number,
    c: number,
  ): Bar => ({
    s: sAt(offset),
    day: "2024-10-04",
    ts: 0,
    contract: "TX",
    o,
    h: Math.max(o, c),
    l,
    c,
    v: 1,
  });

  test("12 5m bars share the previous bucket's close/wick; next bucket steps", () => {
    const bars = [
      // 08:45 bucket (offset 840): 60m o=22000, l=21950, c=22010.
      barAt(840, 22000, 21980, 22005),
      ...Array.from({ length: 10 }, (_, i) =>
        barAt(845 + i * 5, 22005, 21960, 22005),
      ),
      barAt(895, 22005, 21950, 22010),
      // 09:45 bucket: shows the 08:45 bucket's close 22010 and wick
      // [21950, min(22000, 22010)=22000] on all its 5m bars.
      barAt(900, 22010, 21990, 22030),
      barAt(955, 22030, 22020, 22040),
      // 10:45 bucket: steps to the 09:45 bucket (o=22010, l=21990,
      // c=22040) — wick [21990, 22010].
      barAt(960, 22040, 22035, 22050),
    ];
    const { closes, wicks } = buildPrevHourSeries(bars);
    expect(closes.slice(0, 12)).toEqual(Array.from({ length: 12 }, () => null));
    expect(closes.slice(12, 14)).toEqual([22010, 22010]);
    expect(closes[14]).toBe(22040);
    expect(wicks.slice(12, 14)).toEqual([
      { low: 21950, high: 22000 },
      { low: 21950, high: 22000 },
    ]);
    expect(wicks[14]).toEqual({ low: 21990, high: 22010 });
  });

  test("no-trade gap bucket: previous is the last traded bucket; zero-length wick kept", () => {
    const bars = [
      barAt(0, 22000, 22000, 22010), // bucket 0: low = min(o, c) side
      // bucket 60 absent (no trades); bucket 120 still references 0.
      barAt(120, 22010, 22005, 22020),
    ];
    const { closes, wicks } = buildPrevHourSeries(bars);
    expect(closes).toEqual([null, 22010]);
    expect(wicks).toEqual([null, { low: 22000, high: 22000 }]);
  });

  test("window starting mid-bucket: next bucket null, bucket after recovers", () => {
    const bars = [
      barAt(845, 22000, 21980, 22005), // partial first bucket
      barAt(900, 22010, 21990, 22030), // prev unknown -> null
      barAt(960, 22040, 22035, 22050), // prev = 09:45 bucket, known
    ];
    const { closes, wicks } = buildPrevHourSeries(bars);
    expect(closes).toEqual([null, null, 22030]);
    expect(wicks[2]).toEqual({ low: 21990, high: 22010 });
  });
});

// 破前60K低+爆量 (5m only, display only): marked when the 5m low is
// strictly below the previous completed 60m low AND the volume ratio
// （本根量 / 前20根5K平均量， current bar excluded) is strictly above
// 2; equality on either side never marks; null while warming up.
describe("buildBreakPrevLowVolSeries: break prev 60m low + volume ratio > 2", () => {
  const DAY = 20000;
  const sAt = (offset: number) => DAY * 1140 + offset;
  const barAt = (offset: number, l: number, v: number): Bar => ({
    s: sAt(offset),
    day: "2024-10-04",
    ts: 0,
    contract: "TX",
    o: 110,
    h: 115,
    l,
    c: 110,
    v,
  });
  // 20 prefix bars, all volume 10: the 08:45 bucket (12 bars, 60m low
  // 100) plus 8 bars of the 09:45 bucket (low 105, above the previous
  // low). The candidate at offset 940 is index 20, still in the 09:45
  // bucket, so its 前60K低 is 100 and its baseline average is 10.
  const prefix = [
    ...Array.from({ length: 12 }, (_, i) => barAt(840 + i * 5, 100, 10)),
    ...Array.from({ length: 8 }, (_, i) => barAt(900 + i * 5, 105, 10)),
  ];

  test("low below prev 60m low and ratio > 2 marks; warm-up bars are null", () => {
    const series = buildBreakPrevLowVolSeries([...prefix, barAt(940, 99, 21)]);
    expect(series[0]).toBeNull(); // no previous 60m bucket yet
    expect(series[19]).toBeNull(); // only 19 previous bars
    expect(series[20]).toEqual({ prevLow: 100, volumeRatio: 2.1, marked: true });
  });

  test("equality never marks: ratio exactly 2, or low exactly at prev low", () => {
    expect(
      buildBreakPrevLowVolSeries([...prefix, barAt(940, 99, 20)])[20],
    ).toEqual({ prevLow: 100, volumeRatio: 2, marked: false });
    expect(
      buildBreakPrevLowVolSeries([...prefix, barAt(940, 100, 30)])[20],
    ).toEqual({ prevLow: 100, volumeRatio: 3, marked: false });
  });

  test("break without 爆量 does not mark, and the baseline window slides", () => {
    expect(
      buildBreakPrevLowVolSeries([...prefix, barAt(940, 99, 15)])[20],
    ).toEqual({ prevLow: 100, volumeRatio: 1.5, marked: false });
    // After a 210-volume bar the next bar's baseline includes it:
    // (19*10 + 210) / 20 = 20, so volume 30 is only ratio 1.5.
    const series = buildBreakPrevLowVolSeries([
      ...prefix,
      barAt(940, 99, 210),
      barAt(945, 99, 30),
    ]);
    expect(series[20]?.marked).toBe(true);
    expect(series[21]).toEqual({ prevLow: 100, volumeRatio: 1.5, marked: false });
  });
});

// 當根60K開高低： each 5m bar shows its containing 60m bucket's live
// open/high/low accumulated from the bucket's first traded 5m bar
// through itself — open flat across the bucket, high only steps up,
// low only steps down, reset at the next bucket, never using later
// bars. A window starting mid-bucket is null until the first full
// bucket unless a complete prefix seed fills the bucket start.
describe("buildLiveHourOhlSeries: containing 60m live open/high/low from 5m bars", () => {
  const DAY = 20000;
  const sAt = (offset: number) => DAY * 1140 + offset;
  const barAt = (
    offset: number,
    o: number,
    h: number,
    l: number,
    c: number,
  ): Bar => ({
    s: sAt(offset),
    day: "2024-10-04",
    ts: 0,
    contract: "TX",
    o,
    h,
    l,
    c,
    v: 1,
  });

  test("open stays flat, high/low step outward, accumulation resets at the next bucket", () => {
    const bars = [
      barAt(840, 100, 110, 95, 105), // 08:45 bucket opens 100
      barAt(845, 105, 108, 90, 92), // new low 90
      barAt(850, 92, 120, 92, 118), // new high 120
      barAt(855, 118, 119, 115, 116), // inside range: nothing moves
      barAt(900, 118, 119, 115, 116), // 09:45 bucket: fresh accumulation
    ];
    expect(buildLiveHourOhlSeries(bars)).toEqual([
      { open: 100, high: 110, low: 95 },
      { open: 100, high: 110, low: 90 },
      { open: 100, high: 120, low: 90 },
      { open: 100, high: 120, low: 90 },
      { open: 118, high: 119, low: 115 },
    ]);
  });

  test("zero-range bucket still yields values (open = high = low, no breakpoint)", () => {
    const bars = [
      barAt(840, 100, 100, 100, 100),
      barAt(845, 100, 105, 100, 105), // closes at the high
      barAt(850, 105, 105, 98, 98), // closes at the low
    ];
    expect(buildLiveHourOhlSeries(bars)).toEqual([
      { open: 100, high: 100, low: 100 },
      { open: 100, high: 105, low: 100 },
      { open: 100, high: 105, low: 98 },
    ]);
  });

  test("window starting mid-bucket is null until the first full bucket", () => {
    const bars = [
      barAt(855, 100, 110, 95, 105), // mid 08:45 bucket, start cut off
      barAt(895, 105, 112, 100, 110), // still the partial bucket
      barAt(900, 110, 115, 108, 112), // 09:45 bucket, complete
      barAt(905, 112, 113, 104, 106),
    ];
    const series = buildLiveHourOhlSeries(bars);
    expect(series[0]).toBeNull();
    expect(series[1]).toBeNull();
    expect(series[2]).toEqual({ open: 110, high: 115, low: 108 });
    expect(series[3]).toEqual({ open: 110, high: 115, low: 104 });
  });

  test("complete prefix seed fills a mid-bucket window start with the true bucket open/extremes", () => {
    // Window starts at 09:10 (offset 865) inside the 08:45 bucket;
    // the seed carries the bucket's earlier bars (08:45 open 100,
    // extremes 112/94) fetched from before the window.
    const bars = [barAt(865, 106, 109, 101, 108), barAt(870, 108, 113, 107, 112)];
    const seed = {
      bars: [barAt(840, 100, 112, 98, 104), barAt(845, 104, 106, 94, 95)],
      complete: true,
    };
    expect(buildLiveHourOhlSeries(bars, seed)).toEqual([
      { open: 100, high: 112, low: 94 },
      { open: 100, high: 113, low: 94 },
    ]);
  });

  test("complete seed with no prefix bars: first window bar is the bucket's first traded bar", () => {
    // No trades in the bucket's first slots (e.g. session open), so
    // the first present bar at offset 855 is the bucket open.
    const bars = [barAt(855, 100, 110, 95, 105), barAt(860, 105, 108, 90, 92)];
    expect(buildLiveHourOhlSeries(bars, { bars: [], complete: true })).toEqual([
      { open: 100, high: 110, low: 95 },
      { open: 100, high: 110, low: 90 },
    ]);
  });

  test("incomplete seed stays null for the partial bucket", () => {
    const bars = [barAt(865, 106, 109, 101, 108), barAt(900, 110, 115, 108, 112)];
    const seed = { bars: [barAt(855, 100, 112, 94, 104)], complete: false };
    const series = buildLiveHourOhlSeries(bars, seed);
    expect(series[0]).toBeNull();
    expect(series[1]).toEqual({ open: 110, high: 115, low: 108 });
  });

  test("missing 5m bars inside a bucket and duplicate bars do not disturb accumulation", () => {
    const bars = [
      barAt(840, 100, 110, 95, 105),
      // 845/850 slots missing (no trades).
      barAt(855, 105, 108, 90, 92),
      barAt(855, 105, 111, 91, 109), // duplicate s: extremes merge, open kept
      barAt(900, 109, 112, 107, 110), // next bucket after a gap
    ];
    expect(buildLiveHourOhlSeries(bars)).toEqual([
      { open: 100, high: 110, low: 95 },
      { open: 100, high: 110, low: 90 },
      { open: 100, high: 111, low: 90 },
      { open: 109, high: 112, low: 107 },
    ]);
  });

  test("session boundary: night last bucket and day first bucket accumulate separately", () => {
    const bars = [
      barAt(780, 100, 105, 98, 102), // 04:00 night bucket
      barAt(835, 102, 104, 97, 103), // 04:55, same bucket
      barAt(840, 110, 112, 108, 111), // 08:45 day bucket, gap across sessions
      barAt(845, 111, 111, 106, 107),
    ];
    expect(buildLiveHourOhlSeries(bars)).toEqual([
      { open: 100, high: 105, low: 98 },
      { open: 100, high: 105, low: 97 },
      { open: 110, high: 112, low: 108 },
      { open: 110, high: 112, low: 106 },
    ]);
  });

  test("forming bar (last bar) high/low follow its live extremes only", () => {
    // Backtest replay: history bars are closed 5m bars, the last bar
    // is the tick-built forming bar; a new tick high moves only the
    // last bar's high, earlier bars keep their as-of values.
    const history = [barAt(840, 100, 104, 98, 102), barAt(845, 102, 103, 99, 101)];
    const formingA = barAt(850, 101, 106, 100, 106);
    const formingB = barAt(850, 101, 109, 97, 103); // ticks pushed both extremes
    const a = buildLiveHourOhlSeries([...history, formingA]);
    const b = buildLiveHourOhlSeries([...history, formingB]);
    expect(a[2]).toEqual({ open: 100, high: 106, low: 98 });
    expect(b[2]).toEqual({ open: 100, high: 109, low: 97 });
    expect(a[0]).toEqual(b[0]);
    expect(a[1]).toEqual(b[1]);
  });

  test("empty input yields empty series", () => {
    expect(buildLiveHourOhlSeries([])).toEqual([]);
  });
});

// B交易點 density: zoomed out, per-bar dots (one entry + one exit per
// bar) instead of a smeared band; zoomed in, every fill as a triangle
// spread within its slot.
describe("planBMarkers: density management", () => {
  const markers: BTradeMarker[] = [
    { bucketS: 100, kind: "entry", price: 101, tradeKey: "2026-01-05:1" },
    { bucketS: 100, kind: "exit", price: 99, reason: "stop", tradeKey: "2026-01-05:1" },
    { bucketS: 100, kind: "entry", price: 102, tradeKey: "2026-01-05:2" },
    { bucketS: 100, kind: "exit", price: 103, reason: "takeProfitGiveback", tradeKey: "2026-01-05:2" },
    { bucketS: 105, kind: "entry", price: 104, tradeKey: "2026-01-05:3" },
  ];

  test("bw < 3: one dot per kind per bar", () => {
    const planned = planBMarkers(markers, 2);
    expect(planned).toHaveLength(3);
    expect(planned.every((m) => m.shape === "dot" && m.xFrac === 0)).toBe(true);
    expect(planned.map((m) => m.price)).toEqual([101, 99, 104]);
  });

  test("3 <= bw < 6: one triangle per kind per bar", () => {
    const planned = planBMarkers(markers, 4);
    expect(planned).toHaveLength(3);
    expect(planned.every((m) => m.shape === "triangle")).toBe(true);
  });

  test("bw >= 6: every fill, spread within the slot", () => {
    const planned = planBMarkers(markers, 12);
    expect(planned).toHaveLength(5);
    const entries100 = planned.filter((m) => m.bucketS === 100 && m.kind === "entry");
    expect(entries100.map((m) => m.xFrac)).toEqual([-0.35, 0.35]);
    const single = planned.find((m) => m.bucketS === 105);
    expect(single?.xFrac).toBe(0);
  });
});

// Right-axis price tags （最新價 / 前60K收盤白標 / 前一60K下影線青標）:
// coincident prices (prev close vs band top vs last price within a
// few points) must stack instead of covering each other, staying
// inside the pane and in price order.
describe("layoutPriceTags: axis tags de-overlap", () => {
  const tag = (y: number, text: string) => ({ y, bg: "#000", fg: "#fff", text });

  test("coincident tags stack 19px apart in price order", () => {
    const laid = layoutPriceTags(
      [tag(100, "36615"), tag(102, "36691"), tag(101, "36826"), tag(130, "36515")],
      500,
    );
    expect(laid.map((t) => t.text)).toEqual(["36615", "36826", "36691", "36515"]);
    for (let i = 1; i < laid.length; i++) {
      expect((laid[i]?.y ?? 0) - (laid[i - 1]?.y ?? 0)).toBeGreaterThanOrEqual(19);
    }
  });

  test("stack near the bottom is pulled back inside the pane", () => {
    const laid = layoutPriceTags([tag(495, "a"), tag(496, "b"), tag(497, "c")], 500);
    expect(laid[laid.length - 1]?.y).toBeLessThanOrEqual(491);
    for (let i = 1; i < laid.length; i++) {
      expect((laid[i]?.y ?? 0) - (laid[i - 1]?.y ?? 0)).toBeGreaterThanOrEqual(19);
    }
  });

  test("well-separated tags keep their exact price y", () => {
    const laid = layoutPriceTags([tag(50, "a"), tag(200, "b")], 500);
    expect(laid.map((t) => t.y)).toEqual([50, 200]);
  });
});

// Crosshair right-axis price tag (Tradovate style): the tag reads
// the price at the cursor's exact y in the main pane (inverse of
// y(price)), rounded to whole points; outside the main pane (sub-
// panes / time axis) there is no tag.
describe("crosshairPriceAtY: cursor y to right-axis price", () => {
  test("top = pMax, bottom = pMin, middle interpolates", () => {
    expect(crosshairPriceAtY(0, 500, 36000, 38000)).toBe(38000);
    expect(crosshairPriceAtY(500, 500, 36000, 38000)).toBe(36000);
    expect(crosshairPriceAtY(250, 500, 36000, 38000)).toBe(37000);
    expect(crosshairPriceAtY(125, 500, 36000, 38000)).toBe(37500);
  });

  test("rounds to the nearest point", () => {
    // 1px of 500 over a 2000-pt range = 4 pts; y=1 -> 37996.
    expect(crosshairPriceAtY(1, 500, 36000, 38000)).toBe(37996);
    expect(crosshairPriceAtY(333, 500, 36000, 38000)).toBe(36668);
  });

  test("outside the main pane is null", () => {
    expect(crosshairPriceAtY(-1, 500, 36000, 38000)).toBeNull();
    expect(crosshairPriceAtY(501, 500, 36000, 38000)).toBeNull();
    expect(crosshairPriceAtY(100, 0, 36000, 38000)).toBeNull();
  });
});

// 水平線工具：click 價位1, click 價位2 （價差 = |p2-p1|), third click
// clears both.
describe("nextHLinePrices: two clicks draw, third clears", () => {
  test("first and second clicks accumulate, third clears", () => {
    expect(nextHLinePrices([], 38123)).toEqual([38123]);
    expect(nextHLinePrices([38123], 37900)).toEqual([38123, 37900]);
    expect(nextHLinePrices([38123, 37900], 38000)).toEqual([]);
    // After clearing, the next click starts a fresh pair.
    expect(nextHLinePrices([], 38000)).toEqual([38000]);
  });
});
