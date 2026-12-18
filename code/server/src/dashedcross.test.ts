// Unit tests for the prev-60m level cross strategies
// (dashedcross.ts): A組 entry on tick crossing up through the
// previous completed 60m close, stop at the entry 5m bar's formed
// low, exit at the next tick after a 5m close below
// MIN(MA5,MA10,MA20); B組 key bar (crossed up through the prev-60m
// lower-wick top intraday, closed above it and above its open, and
// 前60K收盤價 < 前前60K最低價且距離 > 前60K下影線） arms a pending
// signal, entry on a later tick crossing up through the key close,
// cancellation at/below the key low, stop initially the low of
// the most recent confirmed bottom fractal （底分型， chart
// fractal definition) before the entry bar (key bar low
// fallback when none yet), raised to the entry price
// (breakeven) once tick profit reaches +100 (when higher),
// ladder giveback take-profit: maximum tick profit >= 600 keeps
// 90%, >= 400 keeps 70%, >= 200 keeps 50% (current tick profit
// shrunk to <= that fraction of the maximum exits); B組
// session-end forced close at night 05:00 / day 13:30 (last tick
// before 13:30), no B signal/entry in the 13:30-13:45 tail.
// Run: bun test server/src/dashedcross.test.ts
import { describe, expect, test } from "bun:test";
import {
  applyDashedCrossTick,
  createDashedCrossState,
  flushDashedCrossSessionEnd,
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

function feed(s: DashedCrossState, ticks: DashedCrossTick[]) {
  return ticks.map((t) => applyDashedCrossTick(s, t));
}

/** 20 flat 5m closes at `price` (bars 0..19), completing on bar 20's tick. */
function warmup(s: DashedCrossState, price: number) {
  for (let i = 0; i < 20; i++) applyDashedCrossTick(s, tick(i, price));
}

/**
 * One full 60m bucket before bar 0 (bars -12..-1) flat at
 * `price`, so B組 setups have a 前前60K low (= price) to compare
 * against.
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

describe("B組 key-bar pending entry (prev60WickTop, entry corrected 2026-12-17)", () => {
  // 60m bucket -1 flat 120 （前前60K低 120), bucket 0: open 90,
  // low 90, close 110 （前60K下影線 0, 距離 120-110=10 > 0, signal
  // accepted) -> wick top = min(90, 110) = 90 for bars 12..23.
  function wickSetup(s: DashedCrossState) {
    prevPrevBucket(s, 120);
    applyDashedCrossTick(s, tick(0, 90));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, 110));
  }
  // Bar 12 key bar: dip 89, cross up through 90 at 91, close 95.
  function keyBar12(s: DashedCrossState) {
    expect(applyDashedCrossTick(s, tick(12, 89))).toBeNull();
    expect(applyDashedCrossTick(s, tick(12, 91))).toBeNull();
    expect(applyDashedCrossTick(s, tick(12, 95))).toBeNull();
    expect(s.open).toBeNull();
    expect(s.pending).toBeNull(); // not confirmed until the next tick
  }

  test("key bar arms pending; entry only on tick crossing up through key close", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    keyBar12(s);
    // Bar 13 first tick 94 (<= key close 95): signal armed, no entry
    // at the key close itself.
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull();
    expect(s.open).toBeNull();
    expect(s.pending?.keyClosePrice).toBe(95);
    expect(s.pending?.stopPrice).toBe(89);
    expect(s.pending?.level).toBe(90);
    expect(s.pending?.keyBucketS).toBe(12 * 5);
    expect(s.signalsArmed).toBe(1);
    // Touching the key close is not a cross; crossing it enters at
    // that tick's price, in that tick's bar.
    expect(applyDashedCrossTick(s, tick(13, 95))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 97))).toBe("entry");
    expect(s.open?.entryPrice).toBe(97); // cross tick, not key close 95
    expect(s.open?.keyClosePrice).toBe(95);
    // No bottom fractal has confirmed yet in this setup, so the
    // initial stop falls back to the key bar low 89.
    expect(s.open?.stopPrice).toBe(89);
    expect(s.open?.initialStopPrice).toBe(89);
    expect(s.open?.levelAtEntry).toBe(90);
    expect(s.open?.entryBucketS).toBe(13 * 5);
    expect(s.pending).toBeNull();
    // Above the fallback stop: still holding.
    expect(applyDashedCrossTick(s, tick(13, 90))).toBeNull();
    expect(s.open?.entryPrice).toBe(97);
    // Stop exit at tick <= fallback stop 89.
    expect(applyDashedCrossTick(s, tick(13, 89))).toBe("exit");
    const sum = summarizeDashedCross(s);
    expect(sum.byReason.stop.closed).toBe(1);
    expect(sum.grossPnl).toBe(-8);
    expect(sum.avgInitialStopDistance).toBe(8); // 97 - 89
    expect(sum.initialStopAtOrAboveEntry).toBe(0);
    expect(sum.signalsArmed).toBe(1);
    expect(sum.signalsCancelled).toBe(0);
    expect(s.lastExit?.entryPrice).toBe(97);
    expect(s.lastExit?.keyClosePrice).toBe(95);
    expect(s.lastExit?.reason).toBe("stop");
  });

  test("revealing tick above key close enters at that tick (prev = key close)", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    keyBar12(s);
    // Bar 13 first tick 96: prev tick is the key close 95, so
    // 95 <= 95 < 96 crosses up through the key close.
    expect(applyDashedCrossTick(s, tick(13, 96))).toBe("entry");
    expect(s.open?.entryPrice).toBe(96);
    expect(s.open?.entryBucketS).toBe(13 * 5);
    expect(s.open?.stopPrice).toBe(89); // fallback: key bar low
  });

  test("no confirmed bottom fractal yet: initial stop falls back to the key bar low", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    keyBar12(s); // key close 95, key low 89
    // Bar 13 (low 93) and bar 14: pending survives above 89 and
    // never crosses the key close 95.
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull(); // armed
    expect(applyDashedCrossTick(s, tick(13, 93))).toBeNull();
    expect(applyDashedCrossTick(s, tick(14, 94))).toBeNull();
    // Entry in bar 14: no bottom fractal has confirmed before
    // bar 14 (the bar-12 candidate needs H > 110), so the stop
    // is the key bar low 89 — not bar 13's low 93.
    expect(applyDashedCrossTick(s, tick(14, 96))).toBe("entry");
    expect(s.open?.stopPrice).toBe(89);
    expect(s.open?.initialStopPrice).toBe(89);
    expect(s.initialStopFallbackEntries).toBe(1);
    expect(summarizeDashedCross(s).initialStopFallbackEntries).toBe(1);

    // Empty 5m buckets between the key bar and the entry bar
    // change nothing: still the fallback key bar low.
    const s2 = createDashedCrossState("prev60WickTop");
    wickSetup(s2);
    keyBar12(s2);
    expect(applyDashedCrossTick(s2, tick(15, 94))).toBeNull(); // armed
    expect(applyDashedCrossTick(s2, tick(15, 96))).toBe("entry");
    expect(s2.open?.stopPrice).toBe(89); // fallback key low, bars 13-14 empty
    expect(s2.initialStopFallbackEntries).toBe(1);
  });

  test("tick at/below key low before entry cancels; later cross does not enter", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    keyBar12(s);
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull(); // armed
    expect(applyDashedCrossTick(s, tick(13, 89))).toBeNull(); // cancel
    expect(s.pending).toBeNull();
    expect(s.signalsCancelled).toBe(1);
    expect(applyDashedCrossTick(s, tick(13, 96))).toBeNull(); // no entry
    expect(s.open).toBeNull();
    expect(s.entries).toBe(0);
  });

  test("revealing tick at/below key low cancels immediately, no entry", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    keyBar12(s);
    expect(applyDashedCrossTick(s, tick(13, 89))).toBeNull();
    expect(s.open).toBeNull();
    expect(s.pending).toBeNull();
    expect(s.signalsArmed).toBe(1);
    expect(s.signalsCancelled).toBe(1);
    expect(s.entries).toBe(0);
  });

  test("cross up but close at/below level: no signal", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    applyDashedCrossTick(s, tick(12, 89));
    applyDashedCrossTick(s, tick(12, 91)); // cross up
    applyDashedCrossTick(s, tick(12, 90)); // close == level, not above
    expect(applyDashedCrossTick(s, tick(13, 88))).toBeNull();
    expect(s.pending).toBeNull();
    expect(s.signalsArmed).toBe(0);
    expect(s.entries).toBe(0);
  });

  test("key bar close <= open: no signal even with cross and close above level", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    // Bar 12: open 94, dip 89, cross up through 90 at 91, close 93
    // (above level 90 but below open 94) -> not a key bar.
    applyDashedCrossTick(s, tick(12, 94));
    applyDashedCrossTick(s, tick(12, 89));
    applyDashedCrossTick(s, tick(12, 91));
    applyDashedCrossTick(s, tick(12, 93));
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull();
    expect(s.pending).toBeNull();
    expect(s.signalsArmed).toBe(0);
    expect(s.entries).toBe(0);
  });

  test("key bar close == open: no signal; close > open arms", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    // Bar 12: open 93, dip 89, cross 91, close 93 == open -> no.
    applyDashedCrossTick(s, tick(12, 93));
    applyDashedCrossTick(s, tick(12, 89));
    applyDashedCrossTick(s, tick(12, 91));
    applyDashedCrossTick(s, tick(12, 93));
    expect(applyDashedCrossTick(s, tick(13, 89))).toBeNull();
    expect(s.pending).toBeNull();
    expect(s.signalsArmed).toBe(0);
    // Bar 13: open 89, cross 91, close 92 > open -> key bar.
    applyDashedCrossTick(s, tick(13, 91));
    applyDashedCrossTick(s, tick(13, 92));
    expect(applyDashedCrossTick(s, tick(14, 91))).toBeNull();
    expect(s.pending?.keyClosePrice).toBe(92);
    expect(s.signalsArmed).toBe(1);
    expect(applyDashedCrossTick(s, tick(14, 93))).toBe("entry");
  });

  test("close above level without an intraday cross: no signal", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    // Price already above 90 (prev tick 110) all bar, closes 96.
    applyDashedCrossTick(s, tick(12, 95));
    applyDashedCrossTick(s, tick(12, 96));
    expect(applyDashedCrossTick(s, tick(13, 97))).toBeNull();
    expect(s.pending).toBeNull();
    expect(s.open).toBeNull();
  });

  test("down 60m bar: wick top equals its close", () => {
    const s = createDashedCrossState("prev60WickTop");
    prevPrevBucket(s, 120); // 前前60K低 120, 前60K收 90, 下影線 0, 距離 30
    applyDashedCrossTick(s, tick(0, 110));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, 90)); // level = min(110, 90) = 90
    applyDashedCrossTick(s, tick(12, 89));
    applyDashedCrossTick(s, tick(12, 91));
    applyDashedCrossTick(s, tick(12, 95)); // key close 95
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull(); // armed
    expect(s.pending?.level).toBe(90);
    expect(applyDashedCrossTick(s, tick(13, 96))).toBe("entry");
    expect(s.open?.levelAtEntry).toBe(90);
    expect(s.open?.entryPrice).toBe(96);
  });

  test("new key bar while pending is not accepted; original signal stands", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    keyBar12(s); // key close 95, low 89
    expect(applyDashedCrossTick(s, tick(13, 90))).toBeNull(); // armed, survives
    // Bar 13 is itself a key bar (90 -> 91 cross, close 93).
    expect(applyDashedCrossTick(s, tick(13, 91))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 93))).toBeNull();
    expect(applyDashedCrossTick(s, tick(14, 94))).toBeNull();
    // Still the original signal: crossing 93 does not enter.
    expect(s.pending?.keyClosePrice).toBe(95);
    expect(s.signalsArmed).toBe(1);
    expect(applyDashedCrossTick(s, tick(14, 96))).toBe("entry");
    expect(s.open?.stopPrice).toBe(89); // fallback key low (no bottom fractal yet)
  });

  test("recross after a cancellation in the same bar arms a new signal", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    keyBar12(s); // key close 95, low 89
    expect(applyDashedCrossTick(s, tick(13, 90))).toBeNull(); // armed
    expect(applyDashedCrossTick(s, tick(13, 91))).toBeNull(); // level cross
    expect(applyDashedCrossTick(s, tick(13, 89))).toBeNull(); // cancel
    expect(s.pending).toBeNull();
    // Rising back to close 92 crosses the level again after the
    // cancellation, so bar 13 is a new key bar (close 92, low 89).
    applyDashedCrossTick(s, tick(13, 92));
    expect(applyDashedCrossTick(s, tick(14, 92))).toBeNull(); // armed
    expect(s.pending?.keyClosePrice).toBe(92);
    expect(s.signalsArmed).toBe(2);
    expect(s.signalsCancelled).toBe(1);
    expect(applyDashedCrossTick(s, tick(14, 93))).toBe("entry");
    expect(s.open?.entryPrice).toBe(93);
    expect(s.open?.stopPrice).toBe(89); // fallback: new key bar low
  });

  test("pending signal survives JSON round-trip (checkpoint resume)", () => {
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    keyBar12(s);
    applyDashedCrossTick(s, tick(13, 94)); // armed
    const revived = JSON.parse(JSON.stringify(s)) as DashedCrossState;
    expect(revived.pending?.keyClosePrice).toBe(95);
    expect(applyDashedCrossTick(revived, tick(13, 96))).toBe("entry");
    expect(revived.open?.entryPrice).toBe(96);
  });

  // 前60K收 < 前前60K低且距離 > 前60K下影線 filter (2026-12-18):
  // bucket 0 is the 前60K for a key bar in bars 12..23 (open 90,
  // low 90, close 110, wick top 90, lower wick 0); bucket -1 is
  // flat at prevPrevLow, so the distance is prevPrevLow - 110.
  function prevCloseSetup(s: DashedCrossState, prevPrevLow: number) {
    prevPrevBucket(s, prevPrevLow);
    applyDashedCrossTick(s, tick(0, 90));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, 110)); // 前60K收 = 110
    keyBar12(s);
  }

  test("前60K收 >= 前前60K低 (above or equal): key bar signal rejected", () => {
    for (const prevPrevLow of [100, 110]) {
      const s = createDashedCrossState("prev60WickTop");
      prevCloseSetup(s, prevPrevLow); // distance -10 / 0, wick 0
      expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull();
      expect(s.pending).toBeNull();
      expect(s.signalsArmed).toBe(0);
      expect(s.keyBarsRejectedPrev60Filter).toBe(1);
      // Crossing the would-be key close does not enter.
      expect(applyDashedCrossTick(s, tick(13, 96))).toBeNull();
      expect(s.open).toBeNull();
      expect(s.entries).toBe(0);
    }
  });

  test("no 前前60K yet (key bar in the second 60m bucket): rejected", () => {
    const s = createDashedCrossState("prev60WickTop");
    applyDashedCrossTick(s, tick(0, 90));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, 110));
    keyBar12(s);
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull();
    expect(s.pending).toBeNull();
    expect(s.signalsArmed).toBe(0);
    expect(s.keyBarsRejectedPrev60Filter).toBe(1);
  });

  test("rejected key bar does not block a later key bar passing the filter", () => {
    const s = createDashedCrossState("prev60WickTop");
    prevCloseSetup(s, 100); // 前60K收 110 >= 前前60K低 100: rejected
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull();
    expect(s.keyBarsRejectedPrev60Filter).toBe(1);
    // Finish bucket 1 (bars 13..23) at open 89, low 80, close 84:
    // for bars 24..35 the 前60K下影線 is min(89, 84) - 80 = 4 and
    // the distance to the 前前60K低 90 is 6 > 4; wick top 84.
    for (let i = 14; i < 23; i++) applyDashedCrossTick(s, tick(i, 80));
    applyDashedCrossTick(s, tick(23, 84));
    // Bar 24 key bar: dip 83, cross up through 84, close 88.
    applyDashedCrossTick(s, tick(24, 83));
    applyDashedCrossTick(s, tick(24, 85));
    applyDashedCrossTick(s, tick(24, 88));
    expect(applyDashedCrossTick(s, tick(25, 87))).toBeNull(); // armed
    expect(s.pending?.keyClosePrice).toBe(88);
    expect(s.pending?.level).toBe(84);
    expect(s.signalsArmed).toBe(1);
    expect(applyDashedCrossTick(s, tick(25, 89))).toBe("entry");
  });

  // Distance vs lower-wick boundary: 前前60K flat 120 (low 120);
  // 前60K open 100, low 90, close C -> wick top 100, lower wick
  // min(100, C) - 90 = 10 for C >= 100, distance 120 - C.
  function wickFilterSetup(s: DashedCrossState, prevClose: number) {
    prevPrevBucket(s, 120);
    applyDashedCrossTick(s, tick(0, 100));
    applyDashedCrossTick(s, tick(1, 90));
    for (let i = 2; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, prevClose));
    // Bar 12 key bar: dip 99, cross up through 100, close 105.
    applyDashedCrossTick(s, tick(12, 99));
    applyDashedCrossTick(s, tick(12, 101));
    applyDashedCrossTick(s, tick(12, 105));
  }

  test("distance == 前60K下影線 or distance < wick: rejected; distance > wick: accepted", () => {
    // Close 110: distance 10 == wick 10 -> rejected (strict >).
    // Close 115: close < 前前低 120 but distance 5 < wick 10.
    // Close 120: close == 前前低, distance 0.
    for (const prevClose of [110, 115, 120]) {
      const s = createDashedCrossState("prev60WickTop");
      wickFilterSetup(s, prevClose);
      expect(applyDashedCrossTick(s, tick(13, 104))).toBeNull();
      expect(s.pending).toBeNull();
      expect(s.signalsArmed).toBe(0);
      expect(s.keyBarsRejectedPrev60Filter).toBe(1);
      expect(applyDashedCrossTick(s, tick(13, 106))).toBeNull();
      expect(s.entries).toBe(0);
    }
    // Close 109: distance 11 > wick 10 -> accepted.
    const s = createDashedCrossState("prev60WickTop");
    wickFilterSetup(s, 109);
    expect(applyDashedCrossTick(s, tick(13, 104))).toBeNull(); // armed
    expect(s.pending?.keyClosePrice).toBe(105);
    expect(s.pending?.level).toBe(100);
    expect(s.keyBarsRejectedPrev60Filter).toBe(0);
    expect(applyDashedCrossTick(s, tick(13, 106))).toBe("entry");
  });

  test("down 前60K: wick = close - low (min(open, close) = close)", () => {
    // 前60K open 110, low 90, close 95: wick top 95, lower wick 5.
    // 前前60K低 100 -> distance 5 == wick: rejected.
    // 前前60K低 101 -> distance 6 > wick: accepted.
    for (const [prevPrevLow, accepted] of [
      [100, false],
      [101, true],
    ] as const) {
      const s = createDashedCrossState("prev60WickTop");
      prevPrevBucket(s, prevPrevLow);
      applyDashedCrossTick(s, tick(0, 110));
      applyDashedCrossTick(s, tick(1, 90));
      for (let i = 2; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
      applyDashedCrossTick(s, tick(11, 95));
      // Bar 12 key bar: dip 94, cross up through 95, close 99.
      applyDashedCrossTick(s, tick(12, 94));
      applyDashedCrossTick(s, tick(12, 96));
      applyDashedCrossTick(s, tick(12, 99));
      expect(applyDashedCrossTick(s, tick(13, 98))).toBeNull();
      expect(s.signalsArmed).toBe(accepted ? 1 : 0);
      expect(s.keyBarsRejectedPrev60Filter).toBe(accepted ? 0 : 1);
      if (accepted) {
        expect(s.pending?.keyClosePrice).toBe(99);
        expect(applyDashedCrossTick(s, tick(13, 100))).toBe("entry");
      }
    }
  });

  test("key bar in last 5m of its 60K: judged vs bars before ITS bucket", () => {
    // Bucket -1 flat 120, bucket 0 open/low 90 close 110: for a
    // key bar in bucket 1 (bars 12..23) distance 10 > wick 0
    // passes, even though bucket 1 itself closes at 130 — the
    // revealing tick is in bucket 2 and must not shift the pair.
    const s = createDashedCrossState("prev60WickTop");
    wickSetup(s);
    for (let i = 12; i < 23; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(23, 89)); // key bar open/dip
    applyDashedCrossTick(s, tick(23, 91)); // cross up through 90
    applyDashedCrossTick(s, tick(23, 130)); // key close 130
    expect(applyDashedCrossTick(s, tick(24, 129))).toBeNull(); // armed
    expect(s.pending?.keyClosePrice).toBe(130);
    expect(s.signalsArmed).toBe(1);
    expect(s.keyBarsRejectedPrev60Filter).toBe(0);

    // Mirror: bucket -1 flat 100, bucket 0 close 110 (distance
    // -10): key bar in bucket 1's last 5m is rejected even
    // though bucket 1 closes at 95.
    const s2 = createDashedCrossState("prev60WickTop");
    prevPrevBucket(s2, 100);
    applyDashedCrossTick(s2, tick(0, 90));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s2, tick(i, 100));
    applyDashedCrossTick(s2, tick(11, 110));
    for (let i = 12; i < 23; i++) applyDashedCrossTick(s2, tick(i, 100));
    applyDashedCrossTick(s2, tick(23, 89));
    applyDashedCrossTick(s2, tick(23, 91));
    applyDashedCrossTick(s2, tick(23, 95)); // key close 95
    expect(applyDashedCrossTick(s2, tick(24, 94))).toBeNull();
    expect(s2.pending).toBeNull();
    expect(s2.signalsArmed).toBe(0);
    expect(s2.keyBarsRejectedPrev60Filter).toBe(1);
  });
});

describe("B組 ladder giveback take-profit (200 keep 50% / 400 keep 70% / 600 keep 90%)", () => {
  // 20 warm-up closes at 100 (bars 0..19); level for bars 12..23 is
  // min(100, 100) = 100. Bar 20 key bar: 99 -> 105 cross -> close
  // 110, low 99. Entry on a tick crossing up through the key close
  // 110 at 111; no bottom fractal confirmed yet, so the
  // initial stop falls back to the key bar low = 99.
  function tpSetup(s: DashedCrossState) {
    prevPrevBucket(s, 110); // 前前60K低 110, 前60K flat 100, 下影線 0, 距離 10
    warmup(s, 100);
    applyDashedCrossTick(s, tick(20, 99));
    applyDashedCrossTick(s, tick(20, 105));
    applyDashedCrossTick(s, tick(20, 110));
    expect(applyDashedCrossTick(s, tick(21, 105))).toBeNull(); // signal armed
    expect(s.pending?.keyClosePrice).toBe(110);
    expect(applyDashedCrossTick(s, tick(21, 111))).toBe("entry");
    expect(s.open?.entryPrice).toBe(111);
    expect(s.open?.stopPrice).toBe(99); // fallback key bar low
    expect(s.open?.maxProfit).toBe(0);
  }

  test("max profit below +100: deep pullback above stop does not exit", () => {
    const s = createDashedCrossState("prev60WickTop");
    tpSetup(s);
    // +99 max profit: giveback not armed (< 200) and the breakeven
    // raise not triggered (< 100), stop still the fallback low.
    expect(applyDashedCrossTick(s, tick(21, 210))).toBeNull();
    expect(s.open?.maxProfit).toBe(99);
    expect(s.open?.stopPrice).toBe(99);
    // Profit shrinks to -10 but max < 200: no giveback exit.
    expect(applyDashedCrossTick(s, tick(21, 101))).toBeNull();
    expect(s.open?.entryPrice).toBe(111);
    expect(summarizeDashedCross(s).closed).toBe(0);
  });

  test("max profit exactly +200: profit at 50% exits, above 50% holds", () => {
    const s = createDashedCrossState("prev60WickTop");
    tpSetup(s);
    expect(applyDashedCrossTick(s, tick(21, 311))).toBeNull(); // max +200
    expect(s.open?.maxProfit).toBe(200);
    // Profit 101 > 100 (50% of 200): hold.
    expect(applyDashedCrossTick(s, tick(21, 212))).toBeNull();
    // Profit 100 == 50% of 200: exit at this tick.
    expect(applyDashedCrossTick(s, tick(21, 211))).toBe("exit");
    const sum = summarizeDashedCross(s);
    expect(sum.byReason.takeProfitGiveback.closed).toBe(1);
    expect(sum.byReason.stop.closed).toBe(0);
    expect(sum.grossPnl).toBe(211 - 111);
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    // 出場前最高獲利（浮盈） recorded on the closed trade.
    expect(s.lastExit?.maxProfit).toBe(200);
  });

  test("max profit +199 not armed; +300 tier keeps 50%, not 70%", () => {
    const s = createDashedCrossState("prev60WickTop");
    tpSetup(s);
    expect(applyDashedCrossTick(s, tick(21, 310))).toBeNull(); // max +199
    // Profit 99 (below 50% of 199) but max < 200 and above the
    // breakeven stop (entry 111): hold.
    expect(applyDashedCrossTick(s, tick(21, 210))).toBeNull();
    expect(s.open?.entryPrice).toBe(111);

    const s2 = createDashedCrossState("prev60WickTop");
    tpSetup(s2);
    applyDashedCrossTick(s2, tick(21, 411)); // max +300, keep 50% = 150
    // Profit 210 (70% of 300, the old rule) still holds now.
    expect(applyDashedCrossTick(s2, tick(21, 321))).toBeNull();
    expect(applyDashedCrossTick(s2, tick(21, 262))).toBeNull(); // 151 > 150
    expect(applyDashedCrossTick(s2, tick(21, 261))).toBe("exit"); // 150 == 50%
    expect(s2.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s2.lastExit?.gross).toBe(150);
    expect(s2.lastExit?.maxProfit).toBe(300);
  });

  test("max profit exactly +600 keeps 90%; tier steps up as max grows", () => {
    const s = createDashedCrossState("prev60WickTop");
    tpSetup(s);
    applyDashedCrossTick(s, tick(21, 510)); // max +399, keep 50% = 199.5
    // Profit 200 > 199.5: hold in the 200 tier.
    expect(applyDashedCrossTick(s, tick(21, 311))).toBeNull();
    applyDashedCrossTick(s, tick(21, 711)); // max +600, keep 90% = 540
    expect(s.open?.maxProfit).toBe(600);
    // Profit 541 > 540: hold. 540 == 90%: exit.
    expect(applyDashedCrossTick(s, tick(21, 652))).toBeNull();
    expect(applyDashedCrossTick(s, tick(21, 651))).toBe("exit");
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s.lastExit?.gross).toBe(540);
    expect(s.lastExit?.maxProfit).toBe(600);
  });

  test("maximum profit keeps updating; tier fraction of the new maximum exits", () => {
    const s = createDashedCrossState("prev60WickTop");
    tpSetup(s);
    applyDashedCrossTick(s, tick(21, 411)); // max +300, keep 50% = 150
    applyDashedCrossTick(s, tick(21, 350)); // profit 239 > 150, hold
    expect(s.open?.entryPrice).toBe(111);
    applyDashedCrossTick(s, tick(21, 511)); // max +400
    expect(s.open?.maxProfit).toBe(400);
    // Profit 281 > 280 (70% of 400): hold. 280 == 70%: exit.
    expect(applyDashedCrossTick(s, tick(21, 392))).toBeNull();
    expect(applyDashedCrossTick(s, tick(21, 391))).toBe("exit");
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s.lastExit?.gross).toBe(280);
    expect(s.lastExit?.maxProfit).toBe(400);
  });

  test("stop exits while max profit < 200; gap through both names giveback", () => {
    const s = createDashedCrossState("prev60WickTop");
    tpSetup(s);
    // Above the fallback stop 99: still holding.
    expect(applyDashedCrossTick(s, tick(21, 100))).toBeNull();
    expect(applyDashedCrossTick(s, tick(21, 99))).toBe("exit"); // tick <= stop
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(-12);
    // Never above entry: highest floating profit is the entry
    // tick's 0, not a negative number.
    expect(s.lastExit?.maxProfit).toBe(0);

    const s2 = createDashedCrossState("prev60WickTop");
    tpSetup(s2);
    applyDashedCrossTick(s2, tick(21, 411)); // max +300, giveback level 261
    // Falls straight through the giveback level 261 and the stop
    // 99; the higher giveback level names the exit.
    expect(applyDashedCrossTick(s2, tick(21, 99))).toBe("exit");
    expect(s2.lastExit?.reason).toBe("takeProfitGiveback");
  });

  test("max profit survives JSON round-trip (checkpoint resume)", () => {
    const s = createDashedCrossState("prev60WickTop");
    tpSetup(s);
    applyDashedCrossTick(s, tick(21, 411)); // max +300, keep 50% = 150
    const revived = JSON.parse(JSON.stringify(s)) as DashedCrossState;
    expect(revived.open?.maxProfit).toBe(300);
    expect(applyDashedCrossTick(revived, tick(21, 261))).toBe("exit");
    expect(revived.lastExit?.reason).toBe("takeProfitGiveback");
  });

  test("after giveback exit, a new key bar in the same 5m bar arms and enters", () => {
    const s = createDashedCrossState("prev60WickTop");
    tpSetup(s);
    applyDashedCrossTick(s, tick(21, 411)); // max +300, keep 50% = 150
    expect(applyDashedCrossTick(s, tick(21, 261))).toBe("exit"); // giveback
    // Same bar 21: dip to 99, cross up through level 100 after the
    // exit, close 108 (bar open 105, close > open) -> key bar,
    // signal armed at bar 22's first tick 107, entry on crossing
    // the key close 108 at 109. Stop = fallback key low = 99.
    applyDashedCrossTick(s, tick(21, 99));
    applyDashedCrossTick(s, tick(21, 105));
    applyDashedCrossTick(s, tick(21, 108));
    expect(applyDashedCrossTick(s, tick(22, 107))).toBeNull(); // signal armed
    expect(s.pending?.keyClosePrice).toBe(108);
    expect(applyDashedCrossTick(s, tick(22, 109))).toBe("entry");
    expect(s.open?.entryPrice).toBe(109);
    expect(s.open?.stopPrice).toBe(99); // fallback key bar low
    expect(s.open?.maxProfit).toBe(0);
  });

  test("pending signal inside its band survives and still enters", () => {
    const s = createDashedCrossState("prev60WickTop");
    prevPrevBucket(s, 110); // 前前60K低 110, 前60K flat 100, 下影線 0, 距離 10
    warmup(s, 100);
    // Bar 20 key bar: 99 -> 105 cross -> close 110, low 99.
    applyDashedCrossTick(s, tick(20, 99));
    applyDashedCrossTick(s, tick(20, 105));
    applyDashedCrossTick(s, tick(20, 110));
    expect(applyDashedCrossTick(s, tick(21, 105))).toBeNull(); // armed
    expect(applyDashedCrossTick(s, tick(21, 101))).toBeNull(); // in band
    expect(s.pending?.keyClosePrice).toBe(110);
    // B組 never certifies idle mid-history under the giveback rule.
    expect(s.lastCertifiedFlatTickNo).toBeNull();
    expect(applyDashedCrossTick(s, tick(21, 111))).toBe("entry");
  });
});

describe("B組 stop raise （底分型低/關鍵K低退用，浮盈+100拉不賠）", () => {
  // Warm-up flat 100 (bars 0..19), key bar 20 (99 -> 105 cross ->
  // close 110), entry bar 21 at 111 (initial stop = fallback
  // key bar low 99; no bottom fractal confirmed in this setup).
  function entrySetup(s: DashedCrossState) {
    prevPrevBucket(s, 110); // 前前60K低 110, 前60K flat 100, 下影線 0, 距離 10
    warmup(s, 100);
    applyDashedCrossTick(s, tick(20, 99));
    applyDashedCrossTick(s, tick(20, 105));
    applyDashedCrossTick(s, tick(20, 110));
    expect(applyDashedCrossTick(s, tick(21, 105))).toBeNull(); // armed
    expect(applyDashedCrossTick(s, tick(21, 111))).toBe("entry");
    expect(s.open?.stopPrice).toBe(99); // fallback key bar low
  }

  test("profit +99 does not raise; exactly +100 raises stop to entry price", () => {
    const s = createDashedCrossState("prev60WickTop");
    entrySetup(s);
    expect(applyDashedCrossTick(s, tick(21, 210))).toBeNull(); // +99
    expect(s.open?.stopPrice).toBe(99);
    expect(s.stopRaises).toBe(0);
    expect(applyDashedCrossTick(s, tick(21, 211))).toBeNull(); // +100
    expect(s.open?.stopPrice).toBe(111); // entry price (breakeven)
    expect(s.stopRaises).toBe(1);
    // Further highs (even past +300) do not re-raise or move it.
    expect(applyDashedCrossTick(s, tick(21, 511))).toBeNull(); // +400
    expect(s.open?.stopPrice).toBe(111);
    expect(s.stopRaises).toBe(1);
  });

  test("before the raise, only the initial stop stops", () => {
    const s = createDashedCrossState("prev60WickTop");
    entrySetup(s);
    // Profit +99, then fall through the entry price: no exit,
    // stop still 99 and giveback not armed (max < 200).
    applyDashedCrossTick(s, tick(21, 210));
    expect(applyDashedCrossTick(s, tick(21, 111))).toBeNull();
    expect(applyDashedCrossTick(s, tick(21, 99))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(-12);
    expect(s.raisedStopExits).toBe(0);
  });

  test("breakeven exit: max profit in [+100, +200), fall to entry exits at entry", () => {
    const s = createDashedCrossState("prev60WickTop");
    entrySetup(s);
    applyDashedCrossTick(s, tick(21, 211)); // +100: stop -> 111
    expect(s.open?.stopPrice).toBe(111);
    // Above entry: hold. At entry (tick <= stop): breakeven exit.
    expect(applyDashedCrossTick(s, tick(21, 112))).toBeNull();
    expect(applyDashedCrossTick(s, tick(21, 111))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(0);
    expect(s.lastExit?.stopPrice).toBe(111);
    expect(s.lastExit?.maxProfit).toBe(100);
    expect(s.raisedStopExits).toBe(1);
    expect(s.raisedStopGross).toBe(0);
  });

  test("gap straight through the breakeven stop fills below entry", () => {
    const s = createDashedCrossState("prev60WickTop");
    entrySetup(s);
    applyDashedCrossTick(s, tick(21, 250)); // +139: stop -> 111
    expect(applyDashedCrossTick(s, tick(21, 105))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(-6);
    expect(s.raisedStopExits).toBe(1);
    expect(s.raisedStopGross).toBe(-6);
  });

  test("after max profit +200, giveback level (>= entry + 100) exits before breakeven stop", () => {
    const s = createDashedCrossState("prev60WickTop");
    entrySetup(s);
    // Profit exactly +200: stop already at entry 111 (raised at
    // +100), giveback armed with level 111 + 100 = 211. Falling
    // to profit +100 (price 211) exits as takeProfitGiveback,
    // never reaching the breakeven stop.
    applyDashedCrossTick(s, tick(21, 311));
    expect(s.open?.stopPrice).toBe(111);
    expect(applyDashedCrossTick(s, tick(21, 212))).toBeNull();
    expect(applyDashedCrossTick(s, tick(21, 211))).toBe("exit");
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s.lastExit?.gross).toBe(100);
    expect(s.lastExit?.stopPrice).toBe(111);
    expect(s.raisedStopExits).toBe(0);
  });

  test("gap through breakeven stop and giveback level names giveback (higher level)", () => {
    const s = createDashedCrossState("prev60WickTop");
    entrySetup(s);
    applyDashedCrossTick(s, tick(21, 412)); // +301: giveback level 261.5
    expect(s.open?.stopPrice).toBe(111);
    // Tick gaps straight to the entry price, through both levels;
    // the giveback level (261.5) is higher and names the exit.
    expect(applyDashedCrossTick(s, tick(21, 111))).toBe("exit");
    expect(s.lastExit?.reason).toBe("takeProfitGiveback");
    expect(s.lastExit?.stopPrice).toBe(111);
    expect(s.lastExit?.gross).toBe(0);
    const sum = summarizeDashedCross(s);
    expect(sum.stopRaises).toBe(1);
    expect(sum.byReason.takeProfitGiveback.closed).toBe(1);
  });

  test("raised breakeven stop survives JSON round-trip (checkpoint resume)", () => {
    const s = createDashedCrossState("prev60WickTop");
    entrySetup(s);
    applyDashedCrossTick(s, tick(21, 211)); // +100: raise to entry
    const revived = JSON.parse(JSON.stringify(s)) as DashedCrossState;
    expect(revived.open?.stopPrice).toBe(111);
    expect(revived.stopRaises).toBe(1);
    expect(applyDashedCrossTick(revived, tick(21, 111))).toBe("exit");
    expect(revived.lastExit?.reason).toBe("stop");
    expect(revived.raisedStopExits).toBe(1);
  });
});

describe("B組 session-end forced close （夜盤05:00/日盤13:30, 2026-12-18)", () => {
  // Real session offsets: night 0..839, day 840..1139 (13:30 = 1125).
  const EPOCH_DAY = Math.floor(Date.UTC(2026, 0, 5) / 86400000);
  function tickAt(
    offset: number,
    price: number,
    dayOffset = 0,
  ): DashedCrossTick {
    seq++;
    const base = (EPOCH_DAY + dayOffset) * 1140;
    return {
      ts: seq * 60000,
      day: dayOffset === 0 ? "2026-01-05" : "2026-01-06",
      price,
      bucketS5: base + Math.floor(offset / 5) * 5,
      bucketS60: base + Math.floor(offset / 60) * 60,
    };
  }
  // Night entry: 60m bucket0 flat 120 （前前低120), bucket60 open
  // 90 low 90 close 110 （下影線0, 距離10>0, wick top 90), key bar
  // at offset120
  // (89 -> 91 cross -> close 95), entry crossing key close 95 at 96.
  function nightEntry(s: DashedCrossState, keyLow = 89) {
    applyDashedCrossTick(s, tickAt(0, 120));
    applyDashedCrossTick(s, tickAt(60, 90));
    applyDashedCrossTick(s, tickAt(115, 110));
    applyDashedCrossTick(s, tickAt(120, keyLow));
    applyDashedCrossTick(s, tickAt(120, 91));
    applyDashedCrossTick(s, tickAt(120, 95));
    expect(applyDashedCrossTick(s, tickAt(125, 94))).toBeNull(); // armed
    expect(applyDashedCrossTick(s, tickAt(125, 96))).toBe("entry");
    expect(s.open?.entryPrice).toBe(96);
  }

  test("night position force-closed at last night tick when day session starts", () => {
    const s = createDashedCrossState("prev60WickTop");
    nightEntry(s);
    applyDashedCrossTick(s, tickAt(130, 140)); // last night tick
    // First day-session tick reveals the night session ended.
    expect(applyDashedCrossTick(s, tickAt(840, 150))).toBe("exit");
    expect(s.open).toBeNull();
    expect(s.lastExit?.reason).toBe("nightSessionEnd");
    expect(s.lastExit?.exitPrice).toBe(140);
    expect(s.lastExit?.gross).toBe(44);
    // Highest holding tick 140 - entry 96; the revealing day tick
    // at 150 is after the forced exit and must not count.
    expect(s.lastExit?.maxProfit).toBe(44);
    expect(s.lastExit?.exitBucketS).toBe(EPOCH_DAY * 1140 + 130);
    const sum = summarizeDashedCross(s);
    expect(sum.byReason.nightSessionEnd.closed).toBe(1);
    expect(sum.byReason.nightSessionEnd.grossPnl).toBe(44);
    expect(sum.closed).toBe(1);
  });

  test("day position force-closed at last tick before 13:30; tail arms no signal; night resumes", () => {
    const s = createDashedCrossState("prev60WickTop");
    nightEntry(s);
    applyDashedCrossTick(s, tickAt(130, 140));
    expect(applyDashedCrossTick(s, tickAt(840, 150))).toBe("exit"); // night forced
    // Rewind that revealing tick's bar effect by using a fresh day
    // key bar in the next 5m bar is not possible (bar840 open is
    // 150); instead verify the day forced close on a second state
    // whose day entry follows the same path.
    const s2 = createDashedCrossState("prev60WickTop");
    // Key low 70 -> initial stop 70, so the last night tick at 80
    // holds instead of stopping out.
    nightEntry(s2, 70);
    // Last night tick 80 closes bucket120 at open 70 low 70 close
    // 80 （下影線 0); day key bar: 前前60K低 90, 距離 10 > 0, level 70.
    applyDashedCrossTick(s2, tickAt(130, 80));
    // Day first tick reveals the night session ended: forced exit
    // stamped at 80; this tick opens the day key bar (dip 69).
    expect(applyDashedCrossTick(s2, tickAt(840, 69))).toBe("exit");
    expect(s2.lastExit?.reason).toBe("nightSessionEnd");
    applyDashedCrossTick(s2, tickAt(840, 71));
    applyDashedCrossTick(s2, tickAt(840, 95));
    expect(applyDashedCrossTick(s2, tickAt(845, 94))).toBeNull(); // armed
    expect(applyDashedCrossTick(s2, tickAt(845, 96))).toBe("entry");
    applyDashedCrossTick(s2, tickAt(1120, 150)); // 13:25 bar, last before 13:30
    // First 13:30 tail tick reveals the boundary: exit at 150.
    expect(applyDashedCrossTick(s2, tickAt(1125, 160))).toBe("exit");
    expect(s2.lastExit?.reason).toBe("daySessionEnd");
    expect(s2.lastExit?.exitPrice).toBe(150);
    expect(s2.lastExit?.gross).toBe(54);
    expect(s2.lastExit?.exitBucketS).toBe(EPOCH_DAY * 1140 + 1120);
    const armedBefore = s2.signalsArmed;
    // Tail bar (level 69): dip 68, cross 70, close 94 > open 68 —
    // a key bar, but in the tail it never arms.
    applyDashedCrossTick(s2, tickAt(1130, 68));
    applyDashedCrossTick(s2, tickAt(1130, 70));
    applyDashedCrossTick(s2, tickAt(1130, 94));
    // Revealing tick still in the tail: tail key bar never arms.
    // It also closes the 1080 bucket at open 150, low 60, close 60
    // （下影線 0), so the night key bar below passes the filter
    // （前前60K低 69, 距離 9 > 0, level 60).
    expect(applyDashedCrossTick(s2, tickAt(1135, 60))).toBeNull();
    expect(s2.pending).toBeNull();
    expect(s2.signalsArmed).toBe(armedBefore);
    // Night session accepts signals again. Key bar: dip 59, cross
    // up through 60, close 85.
    applyDashedCrossTick(s2, tickAt(0, 59, 1));
    applyDashedCrossTick(s2, tickAt(0, 61, 1));
    applyDashedCrossTick(s2, tickAt(0, 85, 1));
    expect(applyDashedCrossTick(s2, tickAt(5, 84, 1))).toBeNull();
    expect(s2.pending?.keyClosePrice).toBe(85);
    const sum = summarizeDashedCross(s2);
    expect(sum.byReason.daySessionEnd.closed).toBe(1);
    expect(sum.byReason.nightSessionEnd.closed).toBe(1);
    expect(sum.closed).toBe(2);
  });

  test("pending signal kept across 13:30 tail (no tail entry), enters next session on a fresh cross", () => {
    const s = createDashedCrossState("prev60WickTop");
    nightEntry(s, 70); // initial stop 70: last night tick 80 holds
    applyDashedCrossTick(s, tickAt(130, 80)); // day key bar filter: 距離 10 > 下影線 0, level 70
    expect(applyDashedCrossTick(s, tickAt(840, 69))).toBe("exit");
    applyDashedCrossTick(s, tickAt(840, 71));
    applyDashedCrossTick(s, tickAt(840, 95));
    expect(applyDashedCrossTick(s, tickAt(845, 94))).toBeNull(); // armed, key close 95, key low 69
    applyDashedCrossTick(s, tickAt(1120, 94)); // still pending before 13:30
    // Tail tick crosses the key close: no entry in the tail, and
    // the pending signal is kept (not cancelled above the key low).
    expect(applyDashedCrossTick(s, tickAt(1125, 96))).toBeNull();
    expect(s.open).toBeNull();
    expect(s.pending?.keyClosePrice).toBe(95);
    // Next night session: dip below the key close, then cross up.
    expect(applyDashedCrossTick(s, tickAt(0, 94, 1))).toBeNull();
    expect(applyDashedCrossTick(s, tickAt(0, 96, 1))).toBe("entry");
    expect(s.open?.entryPrice).toBe(96);
    // No bottom fractal has confirmed in this setup, so the
    // initial stop falls back to the key bar low 69 (not the
    // 13:30 tail bar's 96): a tick at the entry price holds, a
    // tick at/below 69 stops out.
    expect(s.open?.stopPrice).toBe(69);
    expect(s.initialStopAtOrAboveEntry).toBe(0);
    expect(s.initialStopFallbackEntries).toBe(2); // night + this entry
    expect(applyDashedCrossTick(s, tickAt(0, 96, 1))).toBeNull();
    expect(applyDashedCrossTick(s, tickAt(0, 69, 1))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(-27);
  });

  test("flush at end of data force-closes; stop on last tick keeps stop reason", () => {
    const s = createDashedCrossState("prev60WickTop");
    nightEntry(s);
    applyDashedCrossTick(s, tickAt(130, 140));
    expect(flushDashedCrossSessionEnd(s)).toBe("exit");
    expect(s.lastExit?.reason).toBe("nightSessionEnd");
    expect(s.lastExit?.exitPrice).toBe(140);
    expect(flushDashedCrossSessionEnd(s)).toBeNull();

    const s2 = createDashedCrossState("prev60WickTop");
    nightEntry(s2); // entry 96, stop = key bar low 89
    expect(applyDashedCrossTick(s2, tickAt(130, 89))).toBe("exit");
    expect(s2.lastExit?.reason).toBe("stop");
    expect(applyDashedCrossTick(s2, tickAt(840, 150))).toBeNull();
    expect(summarizeDashedCross(s2).closed).toBe(1);
  });

  test("A組 never force-closes at session end", () => {
    const s = createDashedCrossState("prev60Close");
    for (let i = 0; i < 12; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(12, 99));
    expect(applyDashedCrossTick(s, tick(12, 101))).toBe("entry"); // stop 99
    // Jump to the day segment (offset 840) above the stop.
    expect(applyDashedCrossTick(s, tickAt(840, 150))).toBeNull();
    expect(s.open?.entryPrice).toBe(101);
    expect(flushDashedCrossSessionEnd(s)).toBeNull();
    expect(s.open).not.toBeNull();
  });
});

describe("B組 initial stop = most recent confirmed bottom fractal low （底分型；高於進場價改關鍵K低）", () => {
  // 前前60K flat 200 (low 200); bucket 0 (bars 0..11) opens 150
  // and closes 110, so the level for bars 12..23 is
  // min(150, 110) = 110, 下影線 = 110 - bucket low, 距離 = 90
  // (passes the filter for every setup below). Key bar 12:
  // 108 -> 107 dip -> 112 cross -> close 114 (key low 107);
  // bar 13 tick 113 arms, tick 115 crosses the key close and
  // enters at 115. Only the bucket-0 bars differ per test.
  function fractalEntry(bucket0: number[][]): DashedCrossState {
    const s = createDashedCrossState("prev60WickTop");
    prevPrevBucket(s, 200);
    bucket0.forEach((prices, i) => {
      for (const p of prices) applyDashedCrossTick(s, tick(i, p));
    });
    applyDashedCrossTick(s, tick(12, 108));
    applyDashedCrossTick(s, tick(12, 107));
    applyDashedCrossTick(s, tick(12, 112));
    applyDashedCrossTick(s, tick(12, 114));
    expect(applyDashedCrossTick(s, tick(13, 113))).toBeNull(); // armed
    expect(s.pending?.keyClosePrice).toBe(114);
    expect(applyDashedCrossTick(s, tick(13, 115))).toBe("entry");
    expect(s.open?.entryPrice).toBe(115);
    return s;
  }

  test("confirmed bottom fractal low is the stop, not the key/previous bar low", () => {
    // Decline to bar 5 low 100 (candidate, 前H 110), bar 6
    // H 120 > 110 confirms the bottom fractal at 100.
    const s = fractalEntry([
      [150], [140], [130], [120], [110], [105, 100],
      [115, 120], [115], [115], [115], [115], [110],
    ]);
    expect(s.open?.stopPrice).toBe(100);
    expect(s.open?.initialStopPrice).toBe(100);
    expect(s.initialStopFallbackEntries).toBe(0);
    expect(s.initialStopKeyLowAboveEntryEntries).toBe(0);
    const sum = summarizeDashedCross(s);
    expect(sum.avgInitialStopDistance).toBe(15); // 115 - 100
    expect(sum.initialStopFallbackEntries).toBe(0);
    expect(sum.initialStopKeyLowAboveEntryEntries).toBe(0);
    // Above the fractal low (below the key low 107): holding.
    expect(applyDashedCrossTick(s, tick(13, 101))).toBeNull();
    // Tick <= fractal low 100: stop exit.
    expect(applyDashedCrossTick(s, tick(13, 100))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(-15);
  });

  test("the most recently confirmed bottom fractal wins over an earlier one", () => {
    // Bottom 80 confirms at bar 4 (H 115 > 前H 110); a second
    // bottom 95 confirms at bar 9 (H 104 > 前H 100).
    const s = fractalEntry([
      [150], [130], [110], [85, 80], [112, 115], [116, 114],
      [108, 105], [100, 98], [96, 95], [102, 104], [108], [110],
    ]);
    expect(s.open?.stopPrice).toBe(95); // not 80, not key low 107
    expect(s.initialStopFallbackEntries).toBe(0);
  });

  test("adjacent overlapping bottoms merge, retaining the lower low", () => {
    // Bottom 90 confirms at bar 4; the next candidate's extreme
    // bar 5 immediately follows the confirming bar, and bottom
    // 92 confirms at bar 6 — ranges overlap, so they merge and
    // retain 90 (the chart shows one 「底」 at 90, not 92).
    const s = fractalEntry([
      [150], [130], [110], [95, 90], [112, 115], [100, 92],
      [116, 118], [112], [113], [114], [112], [110],
    ]);
    expect(s.open?.stopPrice).toBe(90); // merged, not raw latest 92
    expect(s.initialStopFallbackEntries).toBe(0);
  });

  test("scan-back abandon: a replaced candidate with no higher H behind it never confirms", () => {
    // Bottom 80 confirms at bar 4. Bar 5 forms a candidate
    // (low 98, 前H 115); bar 6 breaks its low (70) with
    // H 120 > prev H 100, and no bar back to the confirming
    // bar 4 has H > 120, so the candidate is abandoned — the
    // 70 low is not a bottom fractal even after price recovers.
    const s = fractalEntry([
      [150], [130], [110], [85, 80], [112, 115], [100, 98],
      [120, 70], [121, 119], [115], [112], [111], [110],
    ]);
    expect(s.open?.stopPrice).toBe(80); // not 70
    expect(s.initialStopFallbackEntries).toBe(0);
  });

  test("a bottom fractal confirming on the key bar itself counts (before the entry bar)", () => {
    // Bottom 80 confirms at bar 4; candidate low 90 （前H 112)
    // forms at bar 6 and is confirmed by the key bar 12 itself
    // (H 114 > 112, L 107 > 90) — confirmed before entry bar
    // 13, so the stop is 90, not the earlier 80 or key low 107.
    const s = fractalEntry([
      [150], [130], [110], [85, 80], [112, 115], [112],
      [95, 90], [108], [109], [110], [108], [110],
    ]);
    expect(s.open?.stopPrice).toBe(90);
    expect(s.initialStopFallbackEntries).toBe(0);
  });

  test("fractal low above the entry price: initial stop uses the key bar low", () => {
    // Bottom 120 confirms at bar 5 (H 145 > 前H 140); price
    // then falls to the 110 close without confirming a newer
    // bottom. The fractal low 120 is above the 115 entry, so
    // the initial stop is the key bar low 107 instead.
    const s = fractalEntry([
      [170], [160], [150], [140], [125, 120], [142, 145],
      [130], [120], [115], [112], [111], [110],
    ]);
    expect(s.open?.stopPrice).toBe(107);
    expect(s.open?.initialStopPrice).toBe(107);
    expect(s.initialStopAtOrAboveEntry).toBe(0);
    expect(s.initialStopFallbackEntries).toBe(0);
    expect(s.initialStopKeyLowAboveEntryEntries).toBe(1);
    const sum = summarizeDashedCross(s);
    expect(sum.avgInitialStopDistance).toBe(8); // 115 - key low 107
    expect(sum.initialStopKeyLowAboveEntryEntries).toBe(1);
    // At the entry price and just above the key low: holding.
    expect(applyDashedCrossTick(s, tick(13, 115))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 108))).toBeNull();
    // Tick <= key bar low 107: stop exit.
    expect(applyDashedCrossTick(s, tick(13, 107))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(-8);
  });

  test("fractal low exactly at the entry price: keep the fractal low", () => {
    // Bottom 115 confirms at bar 5 (H 145 > 前H 140); price
    // then falls to the 110 close without confirming a newer
    // bottom. The fractal low equals the 115 entry, so it
    // remains the stop (not the key bar low 107).
    const s = fractalEntry([
      [170], [160], [150], [140], [130, 115], [142, 145],
      [130], [120], [115], [112], [111], [110],
    ]);
    expect(s.open?.stopPrice).toBe(115);
    expect(s.open?.initialStopPrice).toBe(115);
    expect(s.initialStopAtOrAboveEntry).toBe(1);
    expect(s.initialStopFallbackEntries).toBe(0);
    expect(s.initialStopKeyLowAboveEntryEntries).toBe(0);
    expect(summarizeDashedCross(s).avgInitialStopDistance).toBe(0);
    // Entry tick itself held; the next tick at the stop exits.
    expect(applyDashedCrossTick(s, tick(13, 115))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.gross).toBe(0);
  });

  test("bottom-fractal tracking matches the chart's computeFractals on every prefix", () => {
    // Deterministic pseudo-random 5m bars; after each bar
    // completes, the simulator's most recent merged bottom
    // must equal the chart fractal computation over exactly
    // the completed prefix (same definition, no look-ahead).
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
    let s = createDashedCrossState("prev60WickTop");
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
  });
});

describe("B組 initial-stop analysis variants (2026-12-19, test-only)", () => {
  // Same setup as the key-bar tests: 前前60K flat 120, 前60K open
  // 90 / low 90 / close 110 (wick top 90, filter passes), key bar
  // 12 dip 89 cross 91 close 95, entry bar 13 cross key close at
  // 97, baseline initial stop = key bar low 89 (no bottom fractal
  // confirmed yet), baseline distance 8.
  function variantEntry(variant: Parameters<typeof createDashedCrossState>[1]) {
    const s = createDashedCrossState("prev60WickTop", variant);
    prevPrevBucket(s, 120);
    applyDashedCrossTick(s, tick(0, 90));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, 110));
    applyDashedCrossTick(s, tick(12, 89));
    applyDashedCrossTick(s, tick(12, 91));
    applyDashedCrossTick(s, tick(12, 95));
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull(); // armed
    expect(applyDashedCrossTick(s, tick(13, 97))).toBe("entry");
    return s;
  }

  test("baseline (default) stop unchanged: key bar low 89, tick <= stop exits", () => {
    const s = variantEntry(undefined);
    expect(s.open?.stopPrice).toBe(89);
    expect(applyDashedCrossTick(s, tick(13, 89))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
  });

  test("floor60/floor100 widen the initial stop distance to at least 60/100", () => {
    const s60 = variantEntry("floor60");
    expect(s60.open?.stopPrice).toBe(37); // 97 - 60, below baseline 89
    expect(s60.open?.initialStopPrice).toBe(37);
    // A tick through the baseline stop 89 no longer exits.
    expect(applyDashedCrossTick(s60, tick(13, 89))).toBeNull();
    expect(applyDashedCrossTick(s60, tick(13, 37))).toBe("exit");
    expect(summarizeDashedCross(s60).avgInitialStopDistance).toBe(60);

    const s100 = variantEntry("floor100");
    expect(s100.open?.stopPrice).toBe(-3); // 97 - 100
    expect(applyDashedCrossTick(s100, tick(13, 37))).toBeNull();
  });

  test("floor never raises the stop when the baseline distance is already wider", () => {
    const s = createDashedCrossState("prev60WickTop", "floor60");
    prevPrevBucket(s, 120);
    applyDashedCrossTick(s, tick(0, 90));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, 110));
    // Key bar dips to 20 (distance 77 > 60): floor60 keeps 20.
    applyDashedCrossTick(s, tick(12, 20));
    applyDashedCrossTick(s, tick(12, 91));
    applyDashedCrossTick(s, tick(12, 95));
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 97))).toBe("entry");
    expect(s.open?.stopPrice).toBe(20);
  });

  test("buffer30 lowers the initial stop by exactly 30", () => {
    const s = variantEntry("buffer30");
    expect(s.open?.stopPrice).toBe(59); // 89 - 30
    expect(applyDashedCrossTick(s, tick(13, 89))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 59))).toBe("exit");
    expect(summarizeDashedCross(s).avgInitialStopDistance).toBe(38);
  });

  test("closeConfirm: intraday tick through stop holds; 5m close <= stop exits next tick", () => {
    const s = variantEntry("closeConfirm");
    expect(s.open?.stopPrice).toBe(89); // same stop price as baseline
    // Tick through the stop inside bar 13, bar closes back above.
    expect(applyDashedCrossTick(s, tick(13, 88))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 92))).toBeNull(); // bar 13 close 92
    expect(applyDashedCrossTick(s, tick(14, 91))).toBeNull(); // no exit
    expect(s.open).not.toBeNull();
    // Bar 14 closes at 89 (<= stop 89): exit fills at bar 15's
    // first tick whatever its price (90, back above the stop).
    expect(applyDashedCrossTick(s, tick(14, 89))).toBeNull();
    expect(applyDashedCrossTick(s, tick(15, 90))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.lastExit?.exitPrice).toBe(90);
    expect(s.lastExit?.gross).toBe(-7);
  });

  test("closeConfirm: breakeven stop also needs a close <= entry", () => {
    const s = variantEntry("closeConfirm");
    // Profit +100 raises the stop to the entry price 97.
    expect(applyDashedCrossTick(s, tick(13, 197))).toBeNull();
    expect(s.open?.stopPrice).toBe(97);
    expect(s.stopRaises).toBe(1);
    // Tick at/below entry inside the bar does not exit...
    expect(applyDashedCrossTick(s, tick(13, 96))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 99))).toBeNull(); // close 99 > 97
    expect(applyDashedCrossTick(s, tick(14, 98))).toBeNull();
    expect(s.open).not.toBeNull();
    // ...but a bar closing at 97 (<= raised stop) exits next tick.
    expect(applyDashedCrossTick(s, tick(14, 97))).toBeNull();
    expect(applyDashedCrossTick(s, tick(15, 96))).toBe("exit");
    expect(s.lastExit?.reason).toBe("stop");
    expect(s.raisedStopExits).toBe(1);
  });

  test("atrFloor: stop distance floored at 0.5 x Wilder ATR14 of 60m bars", () => {
    const s = createDashedCrossState("prev60WickTop", "atrFloor");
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
    applyDashedCrossTick(s, tick(12, 89));
    applyDashedCrossTick(s, tick(12, 91));
    applyDashedCrossTick(s, tick(12, 95));
    expect(applyDashedCrossTick(s, tick(13, 94))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 97))).toBe("entry");
    expect(s.atr60).toBeCloseTo(11720 / 343, 10);
    // Floor 0.5 * ATR ~= 17.08 > baseline distance 8, so the stop
    // drops from 89 to 97 - 5860/343 ~= 79.92.
    expect(s.open?.stopPrice).toBeCloseTo(97 - 5860 / 343, 10);
    expect(applyDashedCrossTick(s, tick(13, 89))).toBeNull();
    expect(applyDashedCrossTick(s, tick(13, 79))).toBe("exit");
  });

  test("atrFloor before 14 completed 60m bars: no floor, baseline stop", () => {
    const s = variantEntry("atrFloor");
    expect(s.atr60).toBeNull();
    expect(s.open?.stopPrice).toBe(89);
  });
});

describe("B組 trend-filter analysis variants (2026-12-19, test-only)", () => {
  // Same key-bar setup as the stop variants （前前60K flat 120,
  // 前60K open 90 / low 90 / close 110, key bar 12 dip 89 cross
  // 91 close 95), with the completed daily closes before the key
  // bar's trading day preset directly. Ends on bar 13's first
  // tick (94), which finalises the key bar: armed iff the trend
  // gate is open.
  function trendSetup(
    filter: Parameters<typeof createDashedCrossState>[2],
    closes: number[],
  ) {
    const s = createDashedCrossState("prev60WickTop", "baseline", filter);
    s.trendCloses = [...closes];
    s.trendDay = "2026-01-05";
    prevPrevBucket(s, 120);
    applyDashedCrossTick(s, tick(0, 90));
    for (let i = 1; i < 11; i++) applyDashedCrossTick(s, tick(i, 100));
    applyDashedCrossTick(s, tick(11, 110));
    applyDashedCrossTick(s, tick(12, 89));
    applyDashedCrossTick(s, tick(12, 91));
    applyDashedCrossTick(s, tick(12, 95));
    applyDashedCrossTick(s, tick(13, 94));
    return s;
  }
  const up21 = Array.from({ length: 21 }, (_, i) => 100 + i); // 100..120
  const down21 = Array.from({ length: 21 }, (_, i) => 120 - i); // 120..100
  const flat21 = Array.from({ length: 21 }, () => 100);

  test("steady uptrend opens all four gates; entry unchanged", () => {
    for (const f of [
      "er20",
      "closeAboveMa20",
      "er20AndCloseAboveMa20",
      "bullishMaAlignment",
    ] as const) {
      const s = trendSetup(f, up21);
      expect(s.signalsArmed).toBe(1);
      expect(s.keyBarsRejectedTrendFilter).toBe(0);
      expect(applyDashedCrossTick(s, tick(13, 97))).toBe("entry");
      expect(s.open?.stopPrice).toBe(89); // baseline stop untouched
    }
  });

  test("flat closes reject all four gates (equality rejects)", () => {
    for (const f of [
      "er20",
      "closeAboveMa20",
      "er20AndCloseAboveMa20",
      "bullishMaAlignment",
    ] as const) {
      const s = trendSetup(f, flat21);
      expect(s.signalsArmed).toBe(0);
      expect(s.pending).toBeNull();
      expect(s.keyBarsRejectedTrendFilter).toBe(1);
      // Crossing the would-be key close enters nothing.
      expect(applyDashedCrossTick(s, tick(13, 97))).toBeNull();
      expect(s.open).toBeNull();
    }
  });

  test("steady downtrend: ER20 alone opens (directionless), T2/T3/T4 reject", () => {
    const t1 = trendSetup("er20", down21);
    expect(t1.signalsArmed).toBe(1);
    for (const f of [
      "closeAboveMa20",
      "er20AndCloseAboveMa20",
      "bullishMaAlignment",
    ] as const) {
      const s = trendSetup(f, down21);
      expect(s.signalsArmed).toBe(0);
      expect(s.keyBarsRejectedTrendFilter).toBe(1);
    }
  });

  test("ER20 exactly 0.2 rejects; just above opens", () => {
    // Moves +6/-6/+6/-2 then flat: net +4, path 20, ER = 0.2.
    const exact = [100, 106, 100, 106, 104, ...Array(16).fill(104)];
    expect(exact.length).toBe(21);
    expect(trendSetup("er20", exact).signalsArmed).toBe(0);
    // Same shape ending 105: net +5, path 21, ER = 5/21 > 0.2.
    const above = [100, 106, 100, 106, 105, ...Array(16).fill(105)];
    expect(trendSetup("er20", above).signalsArmed).toBe(1);
  });

  test("warm-up rejects: T1/T3 need 21 closes, T2/T4 need 20", () => {
    const up20 = up21.slice(1); // 101..120
    expect(trendSetup("er20", up20).signalsArmed).toBe(0);
    expect(trendSetup("er20AndCloseAboveMa20", up20).signalsArmed).toBe(0);
    expect(trendSetup("closeAboveMa20", up20).signalsArmed).toBe(1);
    expect(trendSetup("bullishMaAlignment", up20).signalsArmed).toBe(1);
    expect(trendSetup("closeAboveMa20", up20.slice(1)).signalsArmed).toBe(0);
  });

  test("daily closes tracked from the tick stream across day rollover", () => {
    const s = createDashedCrossState("prev60WickTop", "baseline", "er20");
    applyDashedCrossTick(s, tick(0, 100, "2026-01-05"));
    applyDashedCrossTick(s, tick(0, 103, "2026-01-05")); // day close 103
    expect(s.trendCloses).toEqual([]);
    applyDashedCrossTick(s, tick(1, 104, "2026-01-06"));
    expect(s.trendCloses).toEqual([103]);
    expect(s.trendDay).toBe("2026-01-06");
    // Baseline tracks nothing.
    const b = createDashedCrossState("prev60WickTop");
    applyDashedCrossTick(b, tick(0, 100, "2026-01-05"));
    applyDashedCrossTick(b, tick(1, 104, "2026-01-06"));
    expect(b.trendCloses).toEqual([]);
    expect(b.trendDay).toBeNull();
  });

  test("armed pending survives into a gate-closed next day and still enters", () => {
    const s = trendSetup("bullishMaAlignment", up21);
    expect(s.pending).not.toBeNull();
    // Next trading day: gate now judged on closes incl. 94 (the
    // setup day's last tick) would close, but the accepted
    // signal is kept and the key-close cross still enters.
    expect(applyDashedCrossTick(s, tick(13, 97, "2026-01-06"))).toBe(
      "entry",
    );
  });

  test("JSON checkpoint round-trip keeps filter and closes", () => {
    const s = trendSetup("er20", up21);
    const restored = JSON.parse(JSON.stringify(s)) as DashedCrossState;
    expect(restored.trendFilter).toBe("er20");
    expect(restored.trendCloses).toEqual(up21);
    expect(applyDashedCrossTick(restored, tick(13, 97))).toBe("entry");
  });
});
