// Unit tests for the prev-60m level cross strategies
// (dashedcross.ts): A組 entry on tick crossing up through the
// previous completed 60m close, stop at the entry 5m bar's formed
// low, exit at the next tick after a 5m close below
// MIN(MA5,MA10,MA20); B組 entry ONLY on a tick crossing up
// through the daily MAXMA (previous tick <= MAXMA and this tick
// > MAXMA, both against that trading day's MAXMA =
// max(MA5,MA10,MA20) over the last completed trading-day closes
// before the day, previous trading day included, fixed within
// the day, warm-up < 20 trading days blocks — key bar / entry
// filter / average-price entry / pending signal all removed
// 2026-12-19), stop initially the low of the most recent
// confirmed bottom fractal （底分型， chart fractal definition)
// confirmed strictly before the entry bar (entry bar's formed
// low fallback when none yet or the fractal low is above the
// entry price), raised to the entry price (breakeven) once tick
// profit reaches +100 (when higher), ladder giveback
// take-profit: maximum tick profit >= 200 keeps 25%, every
// further +100 keeps 5 points more (>= 300: 30%, >= 400: 35%,
// >= 500: 40%, >= 600: 45%, ...), capped at 95% from >= 1600
// (current tick profit shrunk to <= that percentage of the
// maximum exits); B組 no session-end forced close: positions
// carry across night 05:00 / day 13:30 boundaries （跨盤續抱）.
// Run: bun test server/src/dashedcross.test.ts
import { describe, expect, test } from "bun:test";
import {
  applyDashedCrossTick,
  bGivebackRetainPct,
  createDashedCrossState,
  summarizeDashedCross,
  type DashedCrossState,
  type DashedCrossTick,
} from "./dashedcross";
import { computeFractals, type Bar } from "./indicators";

// Synthetic buckets: 5m bucket = index*5, 60m bucket = floor(i/12)*60,
// one tick per 5m bar unless a test feeds extra ticks in a bar.
let seq = 0;
function tick(
  bar5: number,
  price: number,
  day = "2026-01-05",
): DashedCrossTick {
  seq++;
  return {
    ts: seq * 60000,
    day,
    price,
    bucketS5: bar5 * 5,
    bucketS60: Math.floor(bar5 / 12) * 60,
  };
}

/**
 * B組 state with the daily MAXMA seeded flat at `maxma`: 20
 * completed trading-day closes all at `maxma`, so MAXMA =
 * maxma for the first trading day fed (real daily closes push
 * the seeds out only as new trading days arrive). Gate-specific
 * tests override dailyCloses (or use a raw
 * createDashedCrossState for the warm-up case).
 */
function bState(
  maxma = 100,
  stopVariant?: Parameters<typeof createDashedCrossState>[1],
  trendFilter?: Parameters<typeof createDashedCrossState>[2],
  maxMaGate?: Parameters<typeof createDashedCrossState>[3],
  analysis?: Parameters<typeof createDashedCrossState>[4],
): DashedCrossState {
  const s = createDashedCrossState(
    "prev60WickTop",
    stopVariant,
    trendFilter,
    maxMaGate,
    analysis,
  );
  s.dailyCloses = Array(20).fill(maxma);
  return s;
}

function feed(s: DashedCrossState, ticks: DashedCrossTick[]) {
  return ticks.map((t) => applyDashedCrossTick(s, t));
}

/** 20 flat 5m closes at `price` (bars 0..19), completing on bar 20's tick. */
function warmup(s: DashedCrossState, price: number) {
  for (let i = 0; i < 20; i++) applyDashedCrossTick(s, tick(i, price));
}

/**
 * One full 60m bucket before bar 0 (bars -12..-1) flat at
 * `price`, giving B組 setups an extra completed 60m bucket of
 * history before the 前60K bucket.
 */
function prevPrevBucket(s: DashedCrossState, price: number) {
  for (let i = -12; i < 0; i++) applyDashedCrossTick(s, tick(i, price));
}

describe("dashed cross entry", () => {
  test("no entry in the first 60m bucket (no dashed line yet)", () => {
    const s = createDashedCrossState();
    const r = feed(s, [tick(0, 100), tick(1, 101), tick(2, 102)]);
    expect(r).toEqual([null, null, null]);
    expect(s.open).toBeNull();
  });

  test("crossing up through prev 60m close enters; stop = entry bar low", () => {
    const s = createDashedCrossState();
    // Bars 0..11 in 60m bucket 0, last tick (bar 11) closes it at 100.
    for (let i = 0; i < 11; i++) applyDashedCrossTick(s, tick(i, 99));
    applyDashedCrossTick(s, tick(11, 100));
    // Bar 12: new 60m bucket, dashed = 100. Tick at 98 (below), then
    // 97 (bar low), then 101 crosses up -> entry, stop = 97.
    expect(applyDashedCrossTick(s, tick(12, 98))).toBeNull();
    expect(applyDashedCrossTick(s, tick(12, 97))).toBeNull();
    expect(applyDashedCrossTick(s, tick(12, 101))).toBe("entry");
    expect(s.open?.entryPrice).toBe(101);
    expect(s.open?.stopPrice).toBe(97);
    expect(s.open?.levelAtEntry).toBe(100);
  });

  test("prev tick equal to dashed counts; merely being above does not", () => {
    const s = createDashedCrossState();
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100));
    // dashed = 100 from bar 12. First tick 100 (equal, no cross),
    // next 101: prev == dashed -> entry.
    expect(applyDashedCrossTick(s, tick(12, 100))).toBeNull();
    expect(applyDashedCrossTick(s, tick(12, 101))).toBe("entry");
  });

  test("dashed stepping down below price is not a cross", () => {
    const s = createDashedCrossState();
    // 60m bucket 0 closes at 100; bucket 1 (bars 12..23) dashed = 100,
    // price stays at 105 without ever crossing from below in-bucket
    // (prev tick 100 at bar 11 -> 105 at bar 12 IS a cross, so first
    // enter and stop out to get flat above the line).
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100));
    expect(applyDashedCrossTick(s, tick(12, 105))).toBe("entry"); // stop 105
    expect(applyDashedCrossTick(s, tick(12, 105))).toBe("exit"); // tick <= stop
    // Price rises to 110 by bucket 1 close; bucket 2 dashed = 110.
    for (let i = 13; i < 24; i++) applyDashedCrossTick(s, tick(i, 110));
    // Bucket 2 first tick 111: prev 110 <= dashed 110 -> cross, entry.
    expect(applyDashedCrossTick(s, tick(24, 111))).toBe("entry");
  });

  test("after stop-out above the line, re-entry needs a fresh cross", () => {
    const s = createDashedCrossState();
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100));
    // Entry tick is the bar low: entry 105, stop 105 (above dashed 100).
    expect(applyDashedCrossTick(s, tick(12, 105))).toBe("entry");
    expect(applyDashedCrossTick(s, tick(13, 105))).toBe("exit"); // stop hit
    // Still above dashed with prev > dashed: no re-entry.
    expect(applyDashedCrossTick(s, tick(13, 106))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 107))).toBeNull();
    // Dip to dashed then cross again: entry.
    expect(applyDashedCrossTick(s, tick(13, 100))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 101))).toBe("entry");
  });
});

describe("stop exit", () => {
  test("tick equal to stop exits; entry tick itself never stops", () => {
    const s = createDashedCrossState();
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100));
    // Entry tick is the bar low (101 > dashed 100, stop = 101).
    expect(applyDashedCrossTick(s, tick(12, 101))).toBe("entry");
    expect(s.open?.stopPrice).toBe(101);
    expect(applyDashedCrossTick(s, tick(12, 102))).toBeNull();
    expect(applyDashedCrossTick(s, tick(12, 101))).toBe("exit");
    const sum = summarizeDashedCross(s);
    expect(sum.byReason.stop.closed).toBe(1);
    expect(sum.grossPnl).toBe(0);
    expect(sum.netPnl).toBe(-4);
    expect(sum.winsGross).toBe(0);
  });
});

describe("close below MIN exit", () => {
  test("5m close < MIN(MA5,MA10,MA20) exits at next tick", () => {
    const s = createDashedCrossState();
    warmup(s, 100); // bars 0..19 at 100; dashed from bar 12 = 100
    // Bar 20 tick at 100 completes bar 19 (20th close, MIN = 100,
    // close 100 not < MIN). Then cross up: entry at 110, stop 100.
    expect(applyDashedCrossTick(s, tick(20, 100))).toBeNull();
    expect(applyDashedCrossTick(s, tick(20, 110))).toBe("entry");
    // Bars 21..24 close at 110 (rising MAs). Bar 25 closes at 105:
    // closes last20 = 15x100 + 4x110 + 105 -> MA20 = 102.25,
    // MA10 = (5x100+4x110+105)/10 = 104.5, MA5 = (4x110+105)/5 = 109.
    // MIN = 102.25; close 105 not below. No exit yet.
    for (let i = 21; i <= 24; i++) applyDashedCrossTick(s, tick(i, 110));
    applyDashedCrossTick(s, tick(25, 105));
    expect(s.open).not.toBeNull();
    // Bar 26 closes at 101: MA20 = (14x100+4x110+105+101)/20 = 102.3,
    // MA10 = (4x100+4x110+105+101)/10 = 104.6, MA5 = 107.2.
    // MIN = 102.3; close 101 < MIN -> exit at bar 27's first tick.
    applyDashedCrossTick(s, tick(26, 101));
    expect(s.open).not.toBeNull(); // close not revealed until next tick
    expect(applyDashedCrossTick(s, tick(27, 103))).toBe("exit");
    const sum = summarizeDashedCross(s);
    expect(sum.byReason.closeBelowMin.closed).toBe(1);
    expect(sum.grossPnl).toBe(103 - 110);
    expect(sum.netPnl).toBe(103 - 110 - 4);
  });

  test("close-exit wins over stop on the revealing tick; no same-tick re-entry", () => {
    const s = createDashedCrossState();
    warmup(s, 100);
    applyDashedCrossTick(s, tick(20, 100));
    expect(applyDashedCrossTick(s, tick(20, 110))).toBe("entry"); // stop 100
    for (let i = 21; i <= 24; i++) applyDashedCrossTick(s, tick(i, 110));
    applyDashedCrossTick(s, tick(25, 105));
    applyDashedCrossTick(s, tick(26, 101)); // closes below MIN (see above)
    // Revealing tick at 99 is also <= stop 100: close-exit reason wins,
    // and even though prev 101 > dashed... use a price above dashed to
    // prove no same-tick entry: dashed now = bar23 close 110? Bars
    // 24..35 are 60m bucket 2, dashed = close of bucket 1 (bar 23) =
    // 110. Revealing tick 99 <= stop; reason must be closeBelowMin.
    expect(applyDashedCrossTick(s, tick(27, 99))).toBe("exit");
    const sum = summarizeDashedCross(s);
    expect(sum.byReason.closeBelowMin.closed).toBe(1);
    expect(sum.byReason.stop.closed).toBe(0);
    expect(s.open).toBeNull();
  });

  test("no close-exit during 20-bar warm-up, stop still active", () => {
    const s = createDashedCrossState();
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(12, 99));
    expect(applyDashedCrossTick(s, tick(12, 101))).toBe("entry"); // stop 99
    expect(s.entriesBeforeWarmup).toBe(1);
    // Bars close lower and lower but above stop; no MA exit yet.
    for (let i = 13; i < 20; i++) applyDashedCrossTick(s, tick(i, 100));
    expect(s.open).not.toBeNull();
    expect(applyDashedCrossTick(s, tick(20, 99))).toBe("exit"); // stop
  });
});

describe("summary statistics", () => {
  test("year/segment attribution by exit day, drawdown on net curve", () => {
    const s = createDashedCrossState();
    // Trade 1 (2026): entry 101 stop 99, exit by stop at 99 -> -2 gross.
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100, "2026-01-05"));
    applyDashedCrossTick(s, tick(12, 99, "2026-01-05"));
    applyDashedCrossTick(s, tick(12, 101, "2026-01-05"));
    applyDashedCrossTick(s, tick(13, 99, "2026-01-05"));
    const sum = summarizeDashedCross(s);
    expect(sum.closed).toBe(1);
    expect(sum.grossPnl).toBe(-2);
    expect(sum.netPnl).toBe(-6);
    expect(sum.maxDrawdownNet).toBe(6);
    expect(sum.years).toEqual([
      expect.objectContaining({ year: "2026", closed: 1, grossPnl: -2 }),
    ]);
    expect(
      sum.segments.find((x) => x.label === "2024-2026")?.closed,
    ).toBe(1);
    expect(sum.openTrade).toBeNull();
  });

  test("open trade at end reported with floating P&L, not counted", () => {
    const s = createDashedCrossState();
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(12, 99));
    applyDashedCrossTick(s, tick(12, 101));
    applyDashedCrossTick(s, tick(13, 115));
    const sum = summarizeDashedCross(s);
    expect(sum.closed).toBe(0);
    expect(sum.openTrade?.entryPrice).toBe(101);
    expect(sum.openTrade?.floatingGross).toBe(14);
  });

  test("state survives JSON round-trip (checkpoint resume)", () => {
    const s = createDashedCrossState();
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(12, 99));
    applyDashedCrossTick(s, tick(12, 101));
    const revived = JSON.parse(JSON.stringify(s)) as DashedCrossState;
    expect(applyDashedCrossTick(revived, tick(13, 99))).toBe("exit");
    expect(summarizeDashedCross(revived).grossPnl).toBe(-2);
  });
});

describe("B組 entry: tick cross up through daily MAXMA only (2026-12-19)", () => {
  test("previous tick <= MAXMA and this tick > MAXMA buys at that tick", () => {
    const s = bState(100); // daily MAXMA = 100
    expect(applyDashedCrossTick(s, tick(0, 99))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 100))).toBeNull(); // == MAXMA
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    expect(s.open?.entryPrice).toBe(101);
    expect(s.open?.levelAtEntry).toBe(100); // that day's daily MAXMA
    expect(s.open?.keyClosePrice).toBeNull(); // legacy field
    expect(s.open?.entryAvgPrice).toBeNull();
    expect(s.pending).toBeNull(); // no signal is ever armed
    expect(s.signalsArmed).toBe(0);
    expect(s.entries).toBe(1);
  });

  test("merely being above MAXMA never enters; a fresh cross is required", () => {
    const s = bState(100);
    // First tick already above MAXMA: no previous tick at/below.
    expect(applyDashedCrossTick(s, tick(0, 150))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 160))).toBeNull();
    expect(applyDashedCrossTick(s, tick(1, 140))).toBeNull();
    expect(s.open).toBeNull();
    // Dip to MAXMA then cross up: entry.
    expect(applyDashedCrossTick(s, tick(1, 100))).toBeNull();
    expect(applyDashedCrossTick(s, tick(1, 101))).toBe("entry");
  });

  test("crossing other levels below MAXMA enters nothing (no key bar/filter/average)", () => {
    const s = bState(100);
    // A strong intraday run that crosses every former key-bar /
    // key-close / average level but stays at/below MAXMA.
    for (const p of [50, 60, 70, 80, 90, 99, 100]) {
      expect(applyDashedCrossTick(s, tick(0, p))).toBeNull();
    }
    expect(s.open).toBeNull();
    expect(s.pending).toBeNull();
    expect(s.keyBarsRejectedPrev60Filter).toBe(0);
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
  });

  test("MAXMA is max(MA5, MA10, MA20) of completed daily closes", () => {
    // Last 5 closes 200, earlier 15 closes 100:
    // MA5 = 200, MA10 = 150, MA20 = 125 -> MAXMA 200.
    const s = bState();
    s.dailyCloses = [...Array(15).fill(100), ...Array(5).fill(200)];
    expect(applyDashedCrossTick(s, tick(0, 199))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 200))).toBeNull(); // == MA5
    expect(applyDashedCrossTick(s, tick(0, 201))).toBe("entry");
    expect(s.open?.levelAtEntry).toBe(200);

    // First 15 closes 200, last 5 closes 100:
    // MA5 = 100, MA10 = 150, MA20 = 175 -> MAXMA 175.
    const s2 = bState();
    s2.dailyCloses = [...Array(15).fill(200), ...Array(5).fill(100)];
    expect(applyDashedCrossTick(s2, tick(0, 174))).toBeNull();
    expect(applyDashedCrossTick(s2, tick(0, 175))).toBeNull(); // == MA20
    expect(applyDashedCrossTick(s2, tick(0, 176))).toBe("entry");
    expect(s2.open?.levelAtEntry).toBe(175);
  });

  test("warm-up (< 20 completed trading days) blocks entry", () => {
    const s = createDashedCrossState("prev60WickTop");
    // 20 trading days closing at 100; on day 20 only 19 closes
    // are completed before the day, so the cross cannot enter.
    for (let d = 1; d <= 19; d++) {
      const day = `2026-01-${String(d).padStart(2, "0")}`;
      expect(applyDashedCrossTick(s, tick(d, 100, day))).toBeNull();
    }
    expect(
      applyDashedCrossTick(s, tick(20, 99, "2026-01-20")),
    ).toBeNull();
    expect(
      applyDashedCrossTick(s, tick(20, 101, "2026-01-20")),
    ).toBeNull(); // warm-up: 19 completed closes
    expect(s.open).toBeNull();
    // Day 21: the 20th close (day 20's last tick 101) joins at
    // rollover. MAXMA = max(MA5 100.2, MA10 100.1, MA20 100.05).
    expect(
      applyDashedCrossTick(s, tick(21, 100, "2026-01-21")),
    ).toBeNull();
    expect(
      applyDashedCrossTick(s, tick(21, 101, "2026-01-21")),
    ).toBe("entry");
  });

  test("previous trading day close joins at rollover; MAXMA fixed within the day", () => {
    // Closes [100 x19, 300]: MA5 = 140, MA10 = 120, MA20 = 110.
    const s = bState();
    s.dailyCloses = [...Array(19).fill(100), 300];
    expect(applyDashedCrossTick(s, tick(0, 139))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 140))).toBeNull(); // == MAXMA
    expect(applyDashedCrossTick(s, tick(0, 139))).toBeNull();
    // Intraday ticks never move today's threshold: still 140.
    expect(applyDashedCrossTick(s, tick(0, 140))).toBeNull();
    expect(s.open).toBeNull();
    // Next trading day: yesterday's close 140 joins, the oldest
    // 100 drops: closes [100 x18, 300, 140], MA5 = 148.
    expect(
      applyDashedCrossTick(s, tick(1, 147, "2026-01-06")),
    ).toBeNull(); // prev 140 <= 148 but tick 147 <= 148
    expect(
      applyDashedCrossTick(s, tick(1, 149, "2026-01-06")),
    ).toBe("entry");
    expect(s.open?.levelAtEntry).toBe(148);
  });

  test("cross across a day boundary counts (prev tick vs new day's MAXMA)", () => {
    const s = bState(100);
    expect(applyDashedCrossTick(s, tick(0, 99, "2026-01-05"))).toBeNull();
    // Day 2 MAXMA = max(99.8, 99.9, 99.95) = 99.95 after the 99
    // close joins; prev tick 99 <= 99.95 < 100: entry on the
    // new day's first tick.
    expect(applyDashedCrossTick(s, tick(1, 100, "2026-01-06"))).toBe(
      "entry",
    );
    expect(s.open?.entryDay).toBe("2026-01-06");
  });

  test("after an exit, re-entry needs a fresh cross", () => {
    const s = bState(100);
    applyDashedCrossTick(s, tick(0, 99));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    expect(s.open?.stopPrice).toBe(99); // entry bar formed low
    // Profit +100 raises the stop to the entry price; falling
    // back to it exits above MAXMA.
    applyDashedCrossTick(s, tick(0, 201));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    // Still above MAXMA: no re-entry without a fresh cross.
    expect(applyDashedCrossTick(s, tick(0, 105))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 110))).toBeNull();
    expect(s.entries).toBe(1);
    // Dip to MAXMA and cross again: re-entry. The same tick
    // never both exits and enters (exit tick above did not).
    expect(applyDashedCrossTick(s, tick(0, 100))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 102))).toBe("entry");
    expect(s.entries).toBe(2);
  });

  test("crosses while holding do not add entries", () => {
    const s = bState(100);
    applyDashedCrossTick(s, tick(0, 90));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    // Dip below MAXMA but above the stop (90), cross again.
    expect(applyDashedCrossTick(s, tick(0, 95))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 105))).toBeNull();
    expect(s.entries).toBe(1);
    expect(s.open?.entryPrice).toBe(101);
  });

  test("state survives JSON round-trip (checkpoint resume)", () => {
    const s = bState(100);
    applyDashedCrossTick(s, tick(0, 99));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    const revived = JSON.parse(JSON.stringify(s)) as DashedCrossState;
    expect(revived.version).toBe(29);
    expect(applyDashedCrossTick(revived, tick(1, 99))).toBe("exit");
    expect(summarizeDashedCross(revived).grossPnl).toBe(-2);
    expect(summarizeDashedCross(revived).pendingSignal).toBeNull();
  });

  test("60m MAXMA variant (test-only): cross of the bucket MAXMA enters, daily ignored", () => {
    const s = bState(10000, "baseline", "none", "60m");
    // 20 single-tick 60m buckets at 100; bucket 20's first tick
    // completes the 20th close, so its MAXMA60 = 100.
    for (let k = 0; k < 20; k++) {
      expect(applyDashedCrossTick(s, tick(k * 12, 100))).toBeNull();
    }
    expect(applyDashedCrossTick(s, tick(20 * 12, 99))).toBeNull();
    // Daily MAXMA is 10000 and irrelevant; crossing 100 enters.
    expect(applyDashedCrossTick(s, tick(20 * 12, 101))).toBe("entry");
    expect(s.open?.levelAtEntry).toBe(100);
  });

  test("60m MAXMA variant: warm-up (< 20 completed 60m bars) blocks", () => {
    const s = bState(0, "baseline", "none", "60m");
    for (let k = 0; k < 5; k++) {
      applyDashedCrossTick(s, tick(k * 12, 100));
    }
    expect(applyDashedCrossTick(s, tick(5 * 12, 99))).toBeNull();
    expect(applyDashedCrossTick(s, tick(5 * 12, 101))).toBeNull();
    expect(s.open).toBeNull();
  });
});

describe("B組 initial stop = most recent confirmed bottom fractal low （底分型；高於進場價改進場當根5K低）", () => {
  test("no confirmed bottom fractal yet: stop falls back to the entry bar formed low", () => {
    const s = bState(100);
    applyDashedCrossTick(s, tick(0, 95));
    applyDashedCrossTick(s, tick(0, 99));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    expect(s.open?.stopPrice).toBe(95);
    expect(s.initialStopFallbackEntries).toBe(1);
    expect(s.initialStopKeyLowAboveEntryEntries).toBe(0);
    expect(applyDashedCrossTick(s, tick(0, 96))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 95))).toBe("exit"); // <= stop
    expect(s.lastExit?.gross).toBe(-6);
  });

  test("entry tick is the entry bar low: stop equals entry, next tick at stop exits", () => {
    const s = bState(100);
    applyDashedCrossTick(s, tick(0, 100));
    // Entry on the first tick of bar 1: formed low = entry price.
    expect(applyDashedCrossTick(s, tick(1, 101))).toBe("entry");
    expect(s.open?.stopPrice).toBe(101);
    expect(s.initialStopAtOrAboveEntry).toBe(1);
    expect(applyDashedCrossTick(s, tick(1, 101))).toBe("exit");
    expect(s.lastExit?.gross).toBe(0);
  });

  test("confirmed bottom fractal low is the stop", () => {
    const s = bState(112);
    // Bar 0 high 110, bar 1 low 100 (candidate, 前H 110),
    // bar 2 high 111 confirms when it completes.
    applyDashedCrossTick(s, tick(0, 110));
    applyDashedCrossTick(s, tick(1, 100));
    applyDashedCrossTick(s, tick(2, 111));
    // Bar 3 first tick completes bar 2 (fractal confirmed
    // strictly before the entry bar) and sits at MAXMA.
    expect(applyDashedCrossTick(s, tick(3, 112))).toBeNull();
    expect(applyDashedCrossTick(s, tick(3, 113))).toBe("entry");
    expect(s.open?.stopPrice).toBe(100);
    expect(s.initialStopFallbackEntries).toBe(0);
    expect(s.initialStopKeyLowAboveEntryEntries).toBe(0);
    expect(summarizeDashedCross(s).avgInitialStopDistance).toBe(13);
    expect(applyDashedCrossTick(s, tick(3, 101))).toBeNull();
    expect(applyDashedCrossTick(s, tick(3, 100))).toBe("exit");
    expect(s.lastExit?.gross).toBe(-13);
  });

  test("a bottom fractal confirming on the entry bar does not count", () => {
    const s = bState(112);
    applyDashedCrossTick(s, tick(0, 110));
    applyDashedCrossTick(s, tick(1, 100)); // candidate low 100
    // Bar 2 would confirm the bottom at its close (H 113 > 110),
    // but the entry tick is inside bar 2, before confirmation:
    // stop is the entry bar formed low 111, not the fractal 100.
    applyDashedCrossTick(s, tick(2, 111));
    expect(applyDashedCrossTick(s, tick(2, 113))).toBe("entry");
    expect(s.open?.stopPrice).toBe(111);
    expect(s.initialStopFallbackEntries).toBe(1);
  });

  // Fractal geometry setups: bars fed one array per 5m bar with
  // MAXMA seeded above every setup price, then a cross entry.
  function fractalEntry(
    bars: number[][],
    maxma: number,
  ): DashedCrossState {
    const s = bState(maxma);
    bars.forEach((prices, i) => {
      for (const p of prices) applyDashedCrossTick(s, tick(i, p));
    });
    const bar = bars.length;
    expect(applyDashedCrossTick(s, tick(bar, maxma))).toBeNull();
    expect(applyDashedCrossTick(s, tick(bar, maxma + 1))).toBe("entry");
    return s;
  }

  test("the most recently confirmed bottom fractal wins over an earlier one", () => {
    // Bottom 80 confirms at bar 4 (H 115 > 前H 110); a second
    // bottom 95 confirms at bar 9 (H 104 > 前H 100).
    const s = fractalEntry(
      [
        [150], [130], [110], [85, 80], [112, 115], [116, 114],
        [108, 105], [100, 98], [96, 95], [102, 104], [108], [110],
      ],
      120,
    );
    expect(s.open?.stopPrice).toBe(95); // not 80
    expect(s.initialStopFallbackEntries).toBe(0);
  });

  test("adjacent overlapping bottoms merge, retaining the lower low", () => {
    // Bottom 90 confirms at bar 4; the next candidate's extreme
    // bar 5 immediately follows the confirming bar, and bottom
    // 92 confirms at bar 6 — ranges overlap, so they merge and
    // retain 90 (the chart shows one 「底」 at 90, not 92).
    const s = fractalEntry(
      [
        [150], [130], [110], [95, 90], [112, 115], [100, 92],
        [116, 118], [112], [113], [114], [112], [110],
      ],
      120,
    );
    expect(s.open?.stopPrice).toBe(90); // merged, not raw latest 92
    expect(s.initialStopFallbackEntries).toBe(0);
  });

  test("scan-back abandon: a replaced candidate with no higher H behind it never confirms", () => {
    // Bottom 80 confirms at bar 4. Bar 5 forms a candidate
    // (low 98, 前H 115); bar 6 breaks its low (70) with
    // H 120 > prev H 100, and no bar back to the confirming
    // bar 4 has H > 120, so the candidate is abandoned — the
    // 70 low is not a bottom fractal even after price recovers.
    const s = fractalEntry(
      [
        [150], [130], [110], [85, 80], [112, 115], [100, 98],
        [120, 70], [121, 119], [115], [112], [111], [110],
      ],
      125,
    );
    expect(s.open?.stopPrice).toBe(80); // not 70
    expect(s.initialStopFallbackEntries).toBe(0);
  });

  test("fractal low above the entry price: stop uses the entry bar formed low", () => {
    const s = bState(102);
    // Bottom 105 confirms at bar 2 (H 111 > 前H 110).
    applyDashedCrossTick(s, tick(0, 110));
    applyDashedCrossTick(s, tick(1, 105));
    applyDashedCrossTick(s, tick(2, 111));
    // Price falls back to MAXMA; entry bar low forms at 101,
    // entry at 103 — fractal low 105 is above the entry price.
    expect(applyDashedCrossTick(s, tick(3, 102))).toBeNull();
    expect(applyDashedCrossTick(s, tick(3, 101))).toBeNull();
    expect(applyDashedCrossTick(s, tick(3, 103))).toBe("entry");
    expect(s.open?.stopPrice).toBe(101); // entry bar low, not 105
    expect(s.initialStopKeyLowAboveEntryEntries).toBe(1);
    expect(s.initialStopFallbackEntries).toBe(0);
    expect(applyDashedCrossTick(s, tick(3, 102))).toBeNull();
    expect(applyDashedCrossTick(s, tick(3, 101))).toBe("exit");
    expect(s.lastExit?.gross).toBe(-2);
  });

  test("fractal low exactly at the entry price: keep the fractal low", () => {
    const s = bState(102);
    // Bottom 103 confirms at bar 2 (H 111 > 前H 110).
    applyDashedCrossTick(s, tick(0, 110));
    applyDashedCrossTick(s, tick(1, 103));
    applyDashedCrossTick(s, tick(2, 111));
    expect(applyDashedCrossTick(s, tick(3, 102))).toBeNull();
    expect(applyDashedCrossTick(s, tick(3, 103))).toBe("entry");
    expect(s.open?.stopPrice).toBe(103); // fractal low, not bar low 102
    expect(s.initialStopAtOrAboveEntry).toBe(1);
    expect(s.initialStopKeyLowAboveEntryEntries).toBe(0);
    expect(s.initialStopFallbackEntries).toBe(0);
    expect(applyDashedCrossTick(s, tick(3, 103))).toBe("exit");
    expect(s.lastExit?.gross).toBe(0);
  });

  test("bottom-fractal tracking matches the chart's computeFractals on every prefix", () => {
    // Deterministic pseudo-random 5m bars; after each bar
    // completes, the simulator's most recent merged bottom
    // must equal the chart fractal computation over exactly
    // the completed prefix (same definition, no look-ahead).
    // MAXMA seeded far above prices so no entry interferes.
    let seed = 123456789;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const bars: Bar[] = [];
    let price = 20000;
    for (let i = 0; i < 600; i++) {
      price += Math.round((rand() - 0.5) * 120);
      const h = price + Math.round(rand() * 40);
      const l = price - Math.round(rand() * 40);
      bars.push({
        s: i * 5, day: "2026-01-05", ts: i, contract: "TX",
        o: price, h, l, c: price, v: 1,
      });
    }
    let s = bState(1000000000);
    const expectMatches = (completed: number) => {
      const bottoms = computeFractals(bars.slice(0, completed)).filter(
        (f) => f.kind === "bottom",
      );
      const last = bottoms[bottoms.length - 1];
      expect(s.lastMergedBottom?.price ?? null).toBe(last?.price ?? null);
      expect(s.lastMergedBottom?.index ?? null).toBe(last?.index ?? null);
      expect(s.lastMergedBottom?.rangeRightIndex ?? null).toBe(
        last?.rangeRightIndex ?? null,
      );
      const stops = s.bottomFractalStops;
      expect(stops[stops.length - 1]?.price ?? null).toBe(
        last?.price ?? null,
      );
    };
    bars.forEach((bar, i) => {
      // First tick of bar i completes bar i-1.
      applyDashedCrossTick(s, tick(i, bar.h));
      if (i > 0) expectMatches(i);
      applyDashedCrossTick(s, tick(i, bar.l));
      if (i === 300) {
        // Checkpoint resume mid-stream keeps fractal state exact.
        s = JSON.parse(JSON.stringify(s)) as DashedCrossState;
      }
    });
    applyDashedCrossTick(s, tick(bars.length, price)); // completes last bar
    expectMatches(bars.length);
    // The random walk really produced bottom fractals to compare.
    expect(
      computeFractals(bars).filter((f) => f.kind === "bottom").length,
    ).toBeGreaterThan(20);
    expect(s.entries).toBe(0);
  });
});

describe("B組 exits: +100 breakeven raise + ladder giveback, no forced close", () => {
  // Entry 101 over MAXMA 100, entry bar low 95 (initial stop).
  function entered(): DashedCrossState {
    const s = bState(100);
    applyDashedCrossTick(s, tick(0, 95));
    applyDashedCrossTick(s, tick(0, 99));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    expect(s.open?.stopPrice).toBe(95);
    return s;
  }

  test("profit +99 does not raise; exactly +100 raises stop to entry price", () => {
    const s = entered();
    expect(applyDashedCrossTick(s, tick(0, 200))).toBeNull(); // +99
    expect(s.open?.stopPrice).toBe(95);
    expect(s.stopRaises).toBe(0);
    expect(applyDashedCrossTick(s, tick(0, 201))).toBeNull(); // +100
    expect(s.open?.stopPrice).toBe(101);
    expect(s.stopRaises).toBe(1);
  });

  test("breakeven exit: max profit in [+100, +200), fall to entry exits at entry", () => {
    const s = entered();
    applyDashedCrossTick(s, tick(0, 201)); // raise to 101
    expect(applyDashedCrossTick(s, tick(1, 102))).toBeNull();
    expect(applyDashedCrossTick(s, tick(1, 101))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(0);
    expect(s.raisedStopExits).toBe(1);
  });

  test("gap straight through the breakeven stop fills below entry", () => {
    const s = entered();
    applyDashedCrossTick(s, tick(0, 201));
    expect(applyDashedCrossTick(s, tick(1, 90))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(-11);
  });

  test("retained percentage tiers: 200->25% ... 1600->95% cap", () => {
    expect(bGivebackRetainPct(0)).toBe(0);
    expect(bGivebackRetainPct(199)).toBe(0);
    expect(bGivebackRetainPct(200)).toBe(25);
    expect(bGivebackRetainPct(299)).toBe(25);
    expect(bGivebackRetainPct(300)).toBe(30);
    expect(bGivebackRetainPct(400)).toBe(35);
    expect(bGivebackRetainPct(500)).toBe(40);
    expect(bGivebackRetainPct(600)).toBe(45);
    expect(bGivebackRetainPct(1600)).toBe(95);
    expect(bGivebackRetainPct(5000)).toBe(95);
  });

  test("max profit exactly +200: profit at 25% exits, above 25% holds", () => {
    const s = entered();
    applyDashedCrossTick(s, tick(0, 301)); // max profit 200
    expect(applyDashedCrossTick(s, tick(1, 152))).toBeNull(); // +51 > 50
    expect(applyDashedCrossTick(s, tick(1, 151))).toBe("exit"); // +50 = 25%
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s.lastExit?.gross).toBe(50);
    expect(s.lastExit?.maxProfit).toBe(200);
  });

  test("max profit +199 not armed; +300 tier keeps 30%", () => {
    const s = entered();
    applyDashedCrossTick(s, tick(0, 300)); // max +199, stop raised
    expect(applyDashedCrossTick(s, tick(1, 120))).toBeNull(); // no giveback
    applyDashedCrossTick(s, tick(1, 401)); // max +300, keep 30% -> 191
    expect(applyDashedCrossTick(s, tick(2, 192))).toBeNull();
    expect(applyDashedCrossTick(s, tick(2, 191))).toBe("exit");
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s.lastExit?.gross).toBe(90);
  });

  test("gap through breakeven stop and giveback level names giveback (higher level)", () => {
    const s = entered();
    applyDashedCrossTick(s, tick(0, 401)); // max +300, giveback level 191
    expect(applyDashedCrossTick(s, tick(1, 90))).toBe("exit");
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
  });

  test("position carries across sessions/days; only stop/giveback exits", () => {
    const s = entered();
    // Next trading days: no 05:00 / 13:30 forced close.
    expect(
      applyDashedCrossTick(s, tick(10, 110, "2026-01-06")),
    ).toBeNull();
    expect(
      applyDashedCrossTick(s, tick(20, 105, "2026-01-07")),
    ).toBeNull();
    expect(s.open).not.toBeNull();
    expect(
      applyDashedCrossTick(s, tick(21, 95, "2026-01-07")),
    ).toBe("exit"); // initial stop 95
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.byReason.daySessionEnd.closed).toBe(0);
    expect(s.byReason.nightSessionEnd.closed).toBe(0);
  });

  test("open trade at end stays open with floating P&L", () => {
    const s = entered();
    applyDashedCrossTick(s, tick(1, 150));
    const sum = summarizeDashedCross(s);
    expect(sum.closed).toBe(0);
    expect(sum.openTrade?.entryPrice).toBe(101);
    expect(sum.openTrade?.floatingGross).toBe(49);
    expect(sum.pendingSignal).toBeNull();
  });
});

describe("B組 initial-stop analysis variants (2026-12-19, test-only)", () => {
  // Entry 101 over MAXMA 100, entry bar low 95: baseline
  // initial stop 95, distance 6.
  function variantEntry(variant: Parameters<typeof createDashedCrossState>[1]) {
    const s = bState(100, variant);
    applyDashedCrossTick(s, tick(0, 95));
    applyDashedCrossTick(s, tick(0, 99));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    return s;
  }

  test("baseline (default) stop: entry bar low 95, tick <= stop exits", () => {
    const s = variantEntry(undefined);
    expect(s.open?.stopPrice).toBe(95);
    expect(applyDashedCrossTick(s, tick(0, 95))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
  });

  test("floor60/floor100 widen the initial stop distance to at least 60/100", () => {
    const s60 = variantEntry("floor60");
    expect(s60.open?.stopPrice).toBe(41); // 101 - 60, below baseline 95
    expect(applyDashedCrossTick(s60, tick(0, 95))).toBeNull();
    expect(applyDashedCrossTick(s60, tick(0, 41))).toBe("exit");
    expect(summarizeDashedCross(s60).avgInitialStopDistance).toBe(60);

    const s100 = variantEntry("floor100");
    expect(s100.open?.stopPrice).toBe(1); // 101 - 100
    expect(applyDashedCrossTick(s100, tick(0, 41))).toBeNull();
  });

  test("floor never raises the stop when the baseline distance is already wider", () => {
    const s = bState(100, "floor60");
    applyDashedCrossTick(s, tick(0, 20)); // entry bar low 20, distance 81
    applyDashedCrossTick(s, tick(0, 99));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    expect(s.open?.stopPrice).toBe(20);
  });

  test("buffer30 lowers the initial stop by exactly 30", () => {
    const s = variantEntry("buffer30");
    expect(s.open?.stopPrice).toBe(65); // 95 - 30
    expect(applyDashedCrossTick(s, tick(0, 95))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 65))).toBe("exit");
    expect(summarizeDashedCross(s).avgInitialStopDistance).toBe(36);
  });

  test("closeConfirm: intraday tick through stop holds; 5m close <= stop exits next tick", () => {
    const s = variantEntry("closeConfirm");
    expect(s.open?.stopPrice).toBe(95);
    expect(applyDashedCrossTick(s, tick(0, 94))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 98))).toBeNull(); // bar 0 close 98
    expect(applyDashedCrossTick(s, tick(1, 97))).toBeNull();
    expect(s.open).not.toBeNull();
    // Bar 1 closes at 95 (<= stop): exit fills at bar 2's first
    // tick whatever its price (96, back above the stop).
    expect(applyDashedCrossTick(s, tick(1, 95))).toBeNull();
    expect(applyDashedCrossTick(s, tick(2, 96))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.exitPrice).toBe(96);
    expect(s.lastExit?.gross).toBe(-5);
  });

  test("closeConfirm: breakeven stop also needs a close <= entry", () => {
    const s = variantEntry("closeConfirm");
    expect(applyDashedCrossTick(s, tick(0, 201))).toBeNull(); // +100 raise
    expect(s.open?.stopPrice).toBe(101);
    expect(applyDashedCrossTick(s, tick(0, 100))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 103))).toBeNull(); // close 103
    expect(applyDashedCrossTick(s, tick(1, 102))).toBeNull();
    expect(s.open).not.toBeNull();
    expect(applyDashedCrossTick(s, tick(1, 101))).toBeNull(); // close 101
    expect(applyDashedCrossTick(s, tick(2, 100))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.raisedStopExits).toBe(1);
  });

  test("atrFloor: stop distance floored at 0.5 x Wilder ATR14 of 60m bars", () => {
    const s = bState(100000, "atrFloor");
    // 14 single-tick 60m buckets alternating 80/120 (last 120):
    // TRs are 0 (first bar H-L) then 13 x 40, seed ATR = 520/14.
    for (let k = 16; k >= 3; k--) {
      applyDashedCrossTick(s, tick(-12 * k, k % 2 === 1 ? 120 : 80));
    }
    // 前前60K flat 120: TR 0 -> ATR = (520/14 * 13) / 14.
    prevPrevBucket(s, 120);
    // 前60K open 90 / low 90 / high 110 / close 110, prevC 120:
    // TR = max(20, 10, 30) = 30 -> ATR = 11720/343 ~= 34.169.
    applyDashedCrossTick(s, tick(0, 90));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, 110));
    // Entry over a daily MAXMA of 96 (seeded directly; the
    // threshold itself is not under test here).
    s.dailyCloses = Array(20).fill(96);
    applyDashedCrossTick(s, tick(12, 95));
    expect(applyDashedCrossTick(s, tick(12, 97))).toBe("entry");
    expect(s.atr60).toBeCloseTo(11720 / 343, 10);
    // Floor 0.5 * ATR ~= 17.08 > baseline distance 2 (entry bar
    // low 95), so the stop drops to 97 - 5860/343 ~= 79.92.
    expect(s.open?.stopPrice).toBeCloseTo(97 - 5860 / 343, 10);
    expect(applyDashedCrossTick(s, tick(12, 95))).toBeNull();
    expect(applyDashedCrossTick(s, tick(12, 79))).toBe("exit");
  });

  test("atrFloor before 14 completed 60m bars: no floor, baseline stop", () => {
    const s = variantEntry("atrFloor");
    expect(s.atr60).toBeNull();
    expect(s.open?.stopPrice).toBe(95);
  });

  test("floor50 widens the initial stop distance to at least 50", () => {
    const s = variantEntry("floor50");
    expect(s.open?.stopPrice).toBe(51); // min(95, 101 - 50)
    expect(applyDashedCrossTick(s, tick(0, 95))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 52))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 51))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(summarizeDashedCross(s).avgInitialStopDistance).toBe(50);
  });
});

describe("B組 exit/entry analysis variants (2026-12-19, test-only)", () => {
  // Entry 101 over MAXMA 100, entry bar low 95 (initial stop),
  // unless a variant changes the entry threshold itself.
  function enteredWith(
    analysis: Parameters<typeof createDashedCrossState>[4],
  ): DashedCrossState {
    const s = bState(100, "baseline", "none", "daily", analysis);
    applyDashedCrossTick(s, tick(0, 95));
    applyDashedCrossTick(s, tick(0, 99));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBe("entry");
    expect(s.open?.stopPrice).toBe(95);
    return s;
  }

  test("defaults equal baseline: no analysis fields carried", () => {
    const s = bState(100);
    expect(s.ladderVariant).toBeUndefined();
    expect(s.breakevenTrigger).toBeUndefined();
    expect(s.entryBufferPoints).toBeUndefined();
    expect(s.exitVariant).toBeUndefined();
    const explicit = bState(100, "baseline", "none", "daily", {
      ladderVariant: "baseline",
      breakevenTrigger: 100,
      entryBufferPoints: 0,
      exitVariant: "baseline",
    });
    expect(explicit.ladderVariant).toBeUndefined();
    expect(explicit.breakevenTrigger).toBeUndefined();
    expect(explicit.entryBufferPoints).toBeUndefined();
    expect(explicit.exitVariant).toBeUndefined();
  });

  test("early100 ladder tiers: 100->25% 200->30% 300->35% cap 95% at 1500", () => {
    expect(bGivebackRetainPct(99, "early100")).toBe(0);
    expect(bGivebackRetainPct(100, "early100")).toBe(25);
    expect(bGivebackRetainPct(199, "early100")).toBe(25);
    expect(bGivebackRetainPct(200, "early100")).toBe(30);
    expect(bGivebackRetainPct(300, "early100")).toBe(35);
    expect(bGivebackRetainPct(1499, "early100")).toBe(90);
    expect(bGivebackRetainPct(1500, "early100")).toBe(95);
    expect(bGivebackRetainPct(5000, "early100")).toBe(95);
  });

  test("early150 ladder tiers: 150->25% 250->30% cap 95% at 1550", () => {
    expect(bGivebackRetainPct(149, "early150")).toBe(0);
    expect(bGivebackRetainPct(150, "early150")).toBe(25);
    expect(bGivebackRetainPct(249, "early150")).toBe(25);
    expect(bGivebackRetainPct(250, "early150")).toBe(30);
    expect(bGivebackRetainPct(350, "early150")).toBe(35);
    expect(bGivebackRetainPct(1550, "early150")).toBe(95);
  });

  test("early100: +100 arms ladder (level entry+25) and raises breakeven together", () => {
    const s = enteredWith({ ladderVariant: "early100" });
    expect(applyDashedCrossTick(s, tick(0, 201))).toBeNull(); // max +100
    expect(s.open?.stopPrice).toBe(101); // breakeven raise, unchanged
    expect(s.stopRaises).toBe(1);
    expect(applyDashedCrossTick(s, tick(1, 127))).toBeNull(); // +26 > 25
    expect(applyDashedCrossTick(s, tick(1, 126))).toBe("exit"); // +25 = 25%
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s.lastExit?.gross).toBe(25);
    expect(s.lastExit?.maxProfit).toBe(100);
  });

  test("early100: max +99 not armed; fall to entry is breakeven stop only after +100", () => {
    const s = enteredWith({ ladderVariant: "early100" });
    applyDashedCrossTick(s, tick(0, 200)); // max +99, no raise, no ladder
    expect(s.open?.stopPrice).toBe(95);
    expect(applyDashedCrossTick(s, tick(1, 101))).toBeNull();
    expect(applyDashedCrossTick(s, tick(1, 95))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
  });

  test("early150: max +150 keeps 25%; max +149 holds through giveback zone", () => {
    const s = enteredWith({ ladderVariant: "early150" });
    applyDashedCrossTick(s, tick(0, 250)); // max +149, breakeven raised
    expect(applyDashedCrossTick(s, tick(1, 120))).toBeNull(); // no ladder yet
    applyDashedCrossTick(s, tick(1, 251)); // max +150, keep 25% -> 37.5
    expect(applyDashedCrossTick(s, tick(2, 139))).toBeNull(); // +38 > 37.5
    expect(applyDashedCrossTick(s, tick(2, 138))).toBe("exit"); // +37 <= 37.5
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s.lastExit?.gross).toBe(37);
  });

  test("breakeven +50: exactly +50 raises; +49 does not; ladder still arms at +200", () => {
    const s = enteredWith({ breakevenTrigger: 50 });
    expect(applyDashedCrossTick(s, tick(0, 150))).toBeNull(); // +49
    expect(s.open?.stopPrice).toBe(95);
    expect(applyDashedCrossTick(s, tick(0, 151))).toBeNull(); // +50
    expect(s.open?.stopPrice).toBe(101);
    expect(applyDashedCrossTick(s, tick(1, 120))).toBeNull(); // no ladder
    expect(applyDashedCrossTick(s, tick(1, 101))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.raisedStopExits).toBe(1);
  });

  test("breakeven +150: +100 does not raise; exactly +150 raises", () => {
    const s = enteredWith({ breakevenTrigger: 150 });
    expect(applyDashedCrossTick(s, tick(0, 201))).toBeNull(); // +100
    expect(s.open?.stopPrice).toBe(95);
    expect(s.stopRaises).toBe(0);
    expect(applyDashedCrossTick(s, tick(0, 250))).toBeNull(); // +149
    expect(s.open?.stopPrice).toBe(95);
    expect(applyDashedCrossTick(s, tick(0, 251))).toBeNull(); // +150
    expect(s.open?.stopPrice).toBe(101);
    expect(s.stopRaises).toBe(1);
  });

  test("entry buffer +20: crosses MAXMA+20, merely crossing MAXMA does not enter", () => {
    const s = bState(100, "baseline", "none", "daily", {
      entryBufferPoints: 20,
    });
    applyDashedCrossTick(s, tick(0, 99));
    expect(applyDashedCrossTick(s, tick(0, 101))).toBeNull(); // > MAXMA only
    expect(applyDashedCrossTick(s, tick(0, 120))).toBeNull(); // = MAXMA+20
    expect(s.open).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 121))).toBe("entry");
    expect(s.open?.entryPrice).toBe(121);
    expect(s.open?.levelAtEntry).toBe(120);
  });

  test("entry buffer +50: previous tick above MAXMA+50 blocks a fresh cross", () => {
    const s = bState(100, "baseline", "none", "daily", {
      entryBufferPoints: 50,
    });
    // First tick already above MAXMA+50: no previous tick, no entry;
    // staying above never enters without a fresh cross.
    expect(applyDashedCrossTick(s, tick(0, 151))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 160))).toBeNull();
    expect(applyDashedCrossTick(s, tick(0, 150))).toBeNull(); // = MAXMA+50
    expect(applyDashedCrossTick(s, tick(0, 151))).toBe("entry");
    expect(s.open?.levelAtEntry).toBe(150);
  });

  test("minMaOnly: no stop/ladder; tick below daily MINMA exits, at MINMA holds", () => {
    // Daily closes all 100: MAXMA = MINMA = 100.
    const s = enteredWith({ exitVariant: "minMaOnly" });
    // Through the baseline initial stop (95) would exit, but
    // 96..100 are at/above MINMA: hold. (95 itself is < 100.)
    expect(applyDashedCrossTick(s, tick(1, 100))).toBeNull(); // = MINMA
    expect(s.open).not.toBeNull();
    expect(applyDashedCrossTick(s, tick(1, 99))).toBe("exit"); // < MINMA
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(-2);
    expect(s.byReason.takeProfitGiveback.closed).toBe(0);
  });

  test("minMaOnly: big winner held past ladder zone until MINMA break", () => {
    const s = enteredWith({ exitVariant: "minMaOnly" });
    applyDashedCrossTick(s, tick(0, 401)); // max +300, no ladder exit
    expect(applyDashedCrossTick(s, tick(1, 150))).toBeNull(); // giveback zone
    expect(applyDashedCrossTick(s, tick(1, 101))).toBeNull(); // breakeven zone
    expect(s.stopRaises).toBe(0);
    expect(applyDashedCrossTick(s, tick(2, 99))).toBe("exit");
    expect(s.lastExit?.gross).toBe(-2);
    expect(s.lastExit?.maxProfit).toBe(300);
  });

  test("minMaOnly: MINMA is min(MA5,MA10,MA20), fixed within the day", () => {
    const s = bState(100, "baseline", "none", "daily", {
      exitVariant: "minMaOnly",
    });
    // Last 20 closes: oldest 15 at 100, newest 5 at 120 ->
    // MA5=120, MA10=110, MA20=105; MAXMA=120, MINMA=105.
    s.dailyCloses = [...Array(15).fill(100), ...Array(5).fill(120)];
    applyDashedCrossTick(s, tick(0, 119));
    expect(applyDashedCrossTick(s, tick(0, 121))).toBe("entry");
    expect(applyDashedCrossTick(s, tick(1, 106))).toBeNull(); // > MINMA 105
    expect(applyDashedCrossTick(s, tick(1, 105))).toBeNull(); // = MINMA
    expect(applyDashedCrossTick(s, tick(1, 104))).toBe("exit"); // < MINMA
    expect(s.lastExit?.gross).toBe(-17);
  });
});

describe("B組 trend-filter analysis variants (2026-12-19, test-only)", () => {
  // Daily MAXMA 100; the cross tick enters only when the trend
  // gate from completed daily closes before today is open.
  function trendCross(
    filter: Parameters<typeof createDashedCrossState>[2],
    closes: number[],
  ) {
    const s = bState(100, "baseline", filter);
    s.trendCloses = [...closes];
    s.trendDay = "2026-01-05";
    applyDashedCrossTick(s, tick(0, 99));
    const r = applyDashedCrossTick(s, tick(0, 101));
    return { s, r };
  }
  const up21 = Array.from({ length: 21 }, (_, i) => 100 + i); // 100..120
  const down21 = Array.from({ length: 21 }, (_, i) => 120 - i); // 120..100
  const flat21 = Array.from({ length: 21 }, () => 100);
  const filters = [
    "er20",
    "closeAboveMa20",
    "er20AndCloseAboveMa20",
    "bullishMaAlignment",
  ] as const;

  test("steady uptrend opens all four gates; entry unchanged", () => {
    for (const f of filters) {
      const { s, r } = trendCross(f, up21);
      expect(r).toBe("entry");
      expect(s.keyBarsRejectedTrendFilter).toBe(0);
      expect(s.open?.stopPrice).toBe(99); // entry bar low
    }
  });

  test("flat closes reject all four gates (equality rejects)", () => {
    for (const f of filters) {
      const { s, r } = trendCross(f, flat21);
      expect(r).toBeNull();
      expect(s.open).toBeNull();
      expect(s.keyBarsRejectedTrendFilter).toBe(1);
      // A later fresh cross is judged again and still blocked.
      applyDashedCrossTick(s, tick(0, 100));
      expect(applyDashedCrossTick(s, tick(0, 102))).toBeNull();
      expect(s.keyBarsRejectedTrendFilter).toBe(2);
    }
  });

  test("steady downtrend: ER20 alone opens (directionless), T2/T3/T4 reject", () => {
    expect(trendCross("er20", down21).r).toBe("entry");
    for (const f of [
      "closeAboveMa20",
      "er20AndCloseAboveMa20",
      "bullishMaAlignment",
    ] as const) {
      const { s, r } = trendCross(f, down21);
      expect(r).toBeNull();
      expect(s.keyBarsRejectedTrendFilter).toBe(1);
    }
  });

  test("ER20 exactly 0.2 rejects; just above opens", () => {
    // Moves +6/-6/+6/-2 then flat: net +4, path 20, ER = 0.2.
    const exact = [100, 106, 100, 106, 104, ...Array(16).fill(104)];
    expect(exact.length).toBe(21);
    expect(trendCross("er20", exact).r).toBeNull();
    // Same shape ending 105: net +5, path 21, ER = 5/21 > 0.2.
    const above = [100, 106, 100, 106, 105, ...Array(16).fill(105)];
    expect(trendCross("er20", above).r).toBe("entry");
  });

  test("warm-up rejects: T1/T3 need 21 closes, T2/T4 need 20", () => {
    const up20 = up21.slice(1); // 101..120
    expect(trendCross("er20", up20).r).toBeNull();
    expect(trendCross("er20AndCloseAboveMa20", up20).r).toBeNull();
    expect(trendCross("closeAboveMa20", up20).r).toBe("entry");
    expect(trendCross("bullishMaAlignment", up20).r).toBe("entry");
    expect(trendCross("closeAboveMa20", up20.slice(1)).r).toBeNull();
  });

  test("daily closes tracked from the tick stream across day rollover", () => {
    const s = bState(100, "baseline", "er20");
    applyDashedCrossTick(s, tick(0, 100, "2026-01-05"));
    applyDashedCrossTick(s, tick(0, 103, "2026-01-05")); // day close 103
    expect(s.trendCloses).toEqual([]);
    applyDashedCrossTick(s, tick(1, 104, "2026-01-06"));
    expect(s.trendCloses).toEqual([103]);
    expect(s.trendDay).toBe("2026-01-06");
    // Baseline tracks no trend closes, but the daily MAXMA
    // threshold still tracks completed trading-day closes.
    const b = bState();
    b.dailyCloses = [];
    applyDashedCrossTick(b, tick(0, 100, "2026-01-05"));
    applyDashedCrossTick(b, tick(1, 104, "2026-01-06"));
    expect(b.trendCloses).toEqual([]);
    expect(b.trendDay).toBeNull();
    expect(b.dailyCloses).toEqual([100]);
    expect(b.dailyDay).toBe("2026-01-06");
  });

  test("JSON checkpoint round-trip keeps filter and closes", () => {
    const s = bState(100, "baseline", "er20");
    s.trendCloses = [...up21];
    s.trendDay = "2026-01-05";
    const restored = JSON.parse(JSON.stringify(s)) as DashedCrossState;
    expect(restored.trendFilter).toBe("er20");
    expect(restored.trendCloses).toEqual(up21);
    applyDashedCrossTick(restored, tick(0, 99));
    expect(applyDashedCrossTick(restored, tick(0, 101))).toBe("entry");
  });
});
