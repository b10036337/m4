// Unit tests for the Turtle Donchian+CCI two-variant backtest
// (turtle.ts): original breakout state-triggered long/short with
// 10-day channel exit + 0.25*ATR14 stop; improved false-breakout
// reversal (breakout crossing arms, CCI14 extreme then fade, mid
// crossing enters the reverse side, phase-1 pullback through mid
// cancels, fresh breakout re-arms).
// Run: bun test server/src/turtle.test.ts
import { describe, expect, test } from "bun:test";
import {
  applyTurtleTick,
  createTurtleState,
  summarizeTurtle,
  type TurtleState,
  type TurtleTick,
} from "./turtle";

let seq = 0;
function tick(day: string, price: number): TurtleTick {
  seq++;
  return { ts: seq * 60000, day, price };
}

function dayStr(i: number): string {
  return `2020-01-${String(i).padStart(2, "0")}`;
}

/** 20 completed days, each H=110 L=90 C=100 (TP=100, TR=20, ATR14=20). */
function warmedState(): TurtleState {
  const s = createTurtleState();
  for (let d = 1; d <= 20; d++) {
    for (const p of [100, 110, 90, 100]) applyTurtleTick(s, tick(dayStr(d), p));
  }
  return s;
}

describe("turtle original", () => {
  test("warm-up: no entry before 20 completed days", () => {
    const s = createTurtleState();
    for (let d = 1; d <= 19; d++) {
      for (const p of [100, 110, 90, 100]) applyTurtleTick(s, tick(dayStr(d), p));
    }
    applyTurtleTick(s, tick(dayStr(20), 500));
    expect(s.original.entries).toBe(0);
    expect(s.improved.entries).toBe(0);
  });

  test("long breakout, stop exit; short breakout, stop exit", () => {
    const s = warmedState();
    // Day 21 thresholds: H20=110 L20=90 mid=100 ATR14=20 stopDist=5.
    applyTurtleTick(s, tick(dayStr(21), 100));
    expect(s.thresholds).toEqual({
      h20: 110,
      l20: 90,
      h10: 110,
      l10: 90,
      mid: 100,
      atr14: 20,
    });
    applyTurtleTick(s, tick(dayStr(21), 111)); // long @111, stop 106
    expect(s.original.open?.side).toBe("long");
    expect(s.original.open?.stopPrice).toBe(106);
    applyTurtleTick(s, tick(dayStr(21), 107)); // still holding
    expect(s.original.closed).toBe(0);
    applyTurtleTick(s, tick(dayStr(21), 105)); // stop exit, gross -6
    expect(s.original.closed).toBe(1);
    expect(s.original.byReason.stop.closed).toBe(1);
    expect(s.original.grossPnl).toBe(-6);
    // Next tick below L20 enters short (state trigger).
    applyTurtleTick(s, tick(dayStr(21), 89)); // short @89, stop 94
    expect(s.original.open?.side).toBe("short");
    applyTurtleTick(s, tick(dayStr(21), 95)); // stop exit, gross -6
    const sum = summarizeTurtle(s).original;
    expect(sum.closed).toBe(2);
    expect(sum.closedLong).toBe(1);
    expect(sum.closedShort).toBe(1);
    expect(sum.grossPnl).toBe(-12);
    expect(sum.netPnl).toBe(-20); // 4 pts round trip each
    expect(sum.openTrade).toBeNull();
  });

  test("channel exit when 10-day level is hit before the stop", () => {
    const s = createTurtleState();
    s.currentDay = dayStr(21);
    s.completedDays = 20;
    // Wide ATR -> stop far below L10, so the channel names the exit.
    s.thresholds = { h20: 110, l20: 90, h10: 105, l10: 95, mid: 100, atr14: 400 };
    s.cciSortedTp = Array(13).fill(100);
    s.cciPrefixTp = s.cciSortedTp.map((_, i) => 100 * (i + 1));
    s.cciSumTp = 1300;
    applyTurtleTick(s, tick(dayStr(21), 111)); // long @111, stop 11
    applyTurtleTick(s, tick(dayStr(21), 94)); // < L10=95 channel exit
    expect(s.original.byReason.channel.closed).toBe(1);
    expect(s.original.byReason.stop.closed).toBe(0);
    expect(s.original.grossPnl).toBe(-17);
  });
});

describe("turtle improved", () => {
  test("upside breakout arms; phase-1 pullback below mid cancels", () => {
    const s = warmedState();
    applyTurtleTick(s, tick(dayStr(21), 100));
    applyTurtleTick(s, tick(dayStr(21), 111)); // cross H20: arm up
    expect(s.improved.signal?.dir).toBe("up");
    expect(s.improved.entries).toBe(0);
    applyTurtleTick(s, tick(dayStr(21), 99)); // below mid, CCI not faded
    expect(s.improved.signal).toBeNull();
    expect(s.improved.signalsCancelled).toBe(1);
    expect(s.improved.entries).toBe(0);
  });

  test("CCI extreme then fade, mid cross enters short; stop exit", () => {
    const s = warmedState();
    applyTurtleTick(s, tick(dayStr(21), 100));
    applyTurtleTick(s, tick(dayStr(21), 111)); // arm up
    // Formed H rises: TP far above the flat 100 history -> CCI > 100.
    applyTurtleTick(s, tick(dayStr(21), 130));
    expect(s.improved.signal?.cciExtremeSeen).toBe(true);
    expect(s.improved.signal?.phase).toBe(1);
    // Simulate later days' TP history so CCI can fade while price is
    // still above mid (in the real stream this happens as formed
    // H/L reset on following days): shift fixed TPs up.
    const tps = Array.from({ length: 13 }, (_, i) => 118 + i);
    s.cciSortedTp = tps;
    s.cciPrefixTp = tps.map((_, i) =>
      tps.slice(0, i + 1).reduce((a, b) => a + b, 0),
    );
    s.cciSumTp = tps.reduce((a, b) => a + b, 0);
    applyTurtleTick(s, tick(dayStr(21), 102)); // CCI <= 100 -> phase 2
    expect(s.improved.signal?.phase).toBe(2);
    expect(s.improved.entries).toBe(0);
    applyTurtleTick(s, tick(dayStr(21), 99)); // cross mid down: short @99
    expect(s.improved.open?.side).toBe("short");
    expect(s.improved.open?.entryPrice).toBe(99);
    expect(s.improved.open?.stopPrice).toBe(104); // 99 + 0.25*20
    applyTurtleTick(s, tick(dayStr(21), 105)); // stop exit, gross -6
    const sum = summarizeTurtle(s).improved;
    expect(sum.closed).toBe(1);
    expect(sum.closedShort).toBe(1);
    expect(sum.byReason.stop.closed).toBe(1);
    expect(sum.grossPnl).toBe(-6);
    expect(sum.netPnl).toBe(-10);
  });

  test("fresh breakout while armed re-arms and resets CCI phase", () => {
    const s = warmedState();
    applyTurtleTick(s, tick(dayStr(21), 100));
    applyTurtleTick(s, tick(dayStr(21), 111)); // arm
    applyTurtleTick(s, tick(dayStr(21), 130)); // CCI extreme seen
    expect(s.improved.signal?.cciExtremeSeen).toBe(true);
    applyTurtleTick(s, tick(dayStr(21), 109)); // back below H20, above mid
    applyTurtleTick(s, tick(dayStr(21), 112)); // fresh cross up: re-arm
    expect(s.improved.signalsRearmed).toBe(1);
    expect(s.improved.signal?.phase).toBe(1);
    expect(s.improved.signal?.cciExtremeSeen).toBe(false);
  });

  test("downside mirror: arm, CCI fade, mid cross enters long", () => {
    const s = warmedState();
    applyTurtleTick(s, tick(dayStr(21), 100));
    applyTurtleTick(s, tick(dayStr(21), 89)); // cross L20 down: arm down
    expect(s.improved.signal?.dir).toBe("down");
    applyTurtleTick(s, tick(dayStr(21), 70)); // CCI < -100
    expect(s.improved.signal?.cciExtremeSeen).toBe(true);
    const tps = Array.from({ length: 13 }, (_, i) => 70 + i);
    s.cciSortedTp = tps;
    s.cciPrefixTp = tps.map((_, i) =>
      tps.slice(0, i + 1).reduce((a, b) => a + b, 0),
    );
    s.cciSumTp = tps.reduce((a, b) => a + b, 0);
    applyTurtleTick(s, tick(dayStr(21), 98)); // CCI >= -100 -> phase 2
    expect(s.improved.signal?.phase).toBe(2);
    applyTurtleTick(s, tick(dayStr(21), 101)); // cross mid up: long @101
    expect(s.improved.open?.side).toBe("long");
    expect(s.improved.open?.stopPrice).toBe(96);
  });
});

describe("turtle checkpoint", () => {
  test("JSON round-trip resume equals uninterrupted run", () => {
    const days: Array<[string, number[]]> = [];
    for (let d = 1; d <= 20; d++) days.push([dayStr(d), [100, 110, 90, 100]]);
    days.push([dayStr(21), [100, 111, 130, 102, 99, 105, 89, 70, 98, 101, 90]]);
    days.push([dayStr(22), [95, 115, 120, 80, 85, 100]]);
    const run = (splitAt: number | null) => {
      seq = 0;
      let s = createTurtleState();
      days.forEach(([day, prices], idx) => {
        if (splitAt === idx) {
          s = JSON.parse(JSON.stringify(s)) as TurtleState;
        }
        for (const p of prices) applyTurtleTick(s, tick(day, p));
      });
      return summarizeTurtle(s);
    };
    expect(run(21)).toEqual(run(null));
  });
});
