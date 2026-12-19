import { useEffect, useMemo, useRef, useState } from "react";
import {
dailyFractalMaskAt,
ER_TREND_THRESHOLD,
type Bar,
type DailyFractalMaskSegment,
type IndicatorSet,
type Series,
} from "../../server/src/indicators";

export interface Toggles {
  ma5: boolean;
  ma10: boolean;
  ma20: boolean;
  maMax: boolean;
  maMin: boolean;
  maMax510: boolean;
  maMin510: boolean;
  /** MAXMA/MINMA-1 sub-pane （盤整 vs 趨勢）. */
  maRatio: boolean;
  /**
   * (MAXMA/MINMA-1)*成交量/前一K成交量 sub-pane: MA band width
   * weighted by this bar's volume over the previous bar's; always
   * >= 0, near 0 = bunched MAs and/or shrinking volume.
   */
  maBandVol: boolean;
  /**
   * 前60K收盤 (5m only): the previous completed 60m bar's close
   * projected across the current 60m bucket's 12 5m bars as a white
   * dashed step line (flat within the bucket, jumping at bucket
   * boundaries). Defaults on; hidden on every other timeframe.
   */
  prevClose60: boolean;
  /**
   * 前一60K下影線區 (5m only): the previous completed 60m bar's lower
   * wick band [low, min(open, close)] projected across the current
   * 60m bucket's 12 5m bars as a translucent cyan rectangle (support
   * zone reference). Defaults on; hidden on every other timeframe.
   */
  prevWick60: boolean;
  /**
   * 當根60K開高低 (5m only): the containing 60m bucket's live
   * open/high/low accumulated up to each 5m bar, drawn as three step
   * lines — open (yellow, flat across the bucket's 12 5m bars),
   * accumulated high (red, only steps up), accumulated low (green,
   * only steps down) — evolving with every 5m bar (and with every
   * played tick on the backtest forming bar). Replaces the former
   * live-shadow bands, whose zero-length segments (price sitting at
   * the accumulated extreme) drew nothing and read as breakpoints.
   * Defaults off; hidden on every other timeframe.
   */
  liveOhl60: boolean;
  /**
   * B交易點 (5m only): entry/exit markers of the B variant (entry
   * only on a tick crossing up through the daily MAXMA), drawn at
   * the actual fill tick price. Defaults on; hidden on every
   * other timeframe.
   */
  bTrades: boolean;
  /**
   * 破前60K低+爆量 (5m only, display only — never feeds any
   * strategy): a 5m bar whose low breaks strictly below the previous
   * completed 60m bar's low while its volume ratio （本根量 / 前20根
   * 5K平均量， current bar excluded from the average) is strictly
   * above 2 gets a ▼破底爆量 marker under its low. Defaults off;
   * hidden on every other timeframe.
   */
  breakPrevLowVol60: boolean;
  /** Kaufman ER20 efficiency-ratio sub-pane with the 0.2 threshold line. */
  er: boolean;
  /**
   * ER盤整遮罩（灰）: ER <= 0.2 chop mask on the main chart (gray bands;
   * ER > 0.2 trend bars stay unshaded). Sub-toggle of `er`: defaults
   * off, check it to add the mask to the ER sub-pane; has no effect
   * while `er` is off.
   */
  erMask: boolean;
  boll: boolean;
  vmc: boolean;
  /** 分型（頂/底） markers; one of the four default-on indicators. */
  fractal: boolean;
  /** 日K分型遮罩：daily-fractal background mask (all timeframes). */
  dailyMask: boolean;
  /** 日K星號分型遮罩：same mask, but only ★-marked daily fractals switch color. */
  dailyStarMask: boolean;
  kd: boolean;
  rsi: boolean;
  macd: boolean;
}

/**
 * Apply one indicator toggle. The two daily-fractal masks （日K分型遮罩 /
 * 日K星號分型遮罩） are mutually exclusive — turning either on turns the
 * other off so their background colors never stack.
 */
export function applyIndicatorToggle(
  toggles: Toggles,
  key: keyof Toggles,
  checked: boolean,
): Toggles {
  const next = { ...toggles, [key]: checked };
  if (checked && key === "dailyMask") next.dailyStarMask = false;
  if (checked && key === "dailyStarMask") next.dailyMask = false;
  return next;
}

/**
 * Bucket key s of the 60m bar containing a 5m bar with key s. Bar keys
 * are s = epochDay(tradingDay) * 1140 + session minute offset (night
 * 15:00 = 0 … day 13:45 = 1139); 1140 is divisible by 60, so
 * floor(s / 60) * 60 is exactly the containing 60m bucket — day-session
 * buckets start 08:45/09:45/10:45/11:45/12:45, night-session buckets
 * hourly from 15:00 across midnight, matching bars_60m rows. No
 * clock-hour approximation.
 */
export function hourBucketS(s: number): number {
  return Math.floor(s / 60) * 60;
}

/** Previous completed 60m bar's lower-wick price band for one 5m bar. */
export interface PrevHourWick {
  /** Previous 60m bar's low (band bottom). */
  low: number;
  /** min(previous 60m open, close) (band top); high - low = wick length. */
  high: number;
}

/** Per-5m-bar 前60K收盤 + 前一60K下影線區， aligned with the input bars. */
export interface PrevHourSeries {
  closes: (number | null)[];
  wicks: (PrevHourWick | null)[];
}

/**
 * 前60K收盤 + 前一60K下影線區 drawn on the 5m chart, derived locally
 * from the revealed 5m bars themselves: each 60m bucket's 12 5m bars
 * aggregate to that bucket's 60m bar (open = first 5m open, close =
 * last 5m close, low = min 5m low — identical to the bars_60m row,
 * both aggregated from the same ticks), and every 5m bar shows the
 * PREVIOUS completed bucket's close and lower-wick band
 * [low, min(open, close)], flat across the bucket and stepping at
 * bucket boundaries. The previous bucket is the immediately preceding
 * traded bucket in sequence, across session boundaries and no-trade
 * gaps. No server round-trip: the line/band can never vanish behind
 * an action timeout while the 5m bars themselves are on screen.
 *
 * Only revealed bars are read, so backtest replay's forming bar shows
 * the already-completed previous 60m bar with no future data; the
 * forming bucket becomes "previous" only once a later bucket's bar
 * exists, by which time it is final in history. The first bucket in
 * `bars` is trusted as a previous bar only when the window starts at
 * its first slot — a window starting mid-bucket cannot know that
 * bucket's true open/low, so the next bucket reads null instead of a
 * guessed value (one hour at the loaded window's left edge; panning
 * further left prepends older bars and it fills in). Every later
 * bucket is complete because loading is contiguous in s: missing
 * slots inside it are no-trade slots, exactly as in bars_60m. A
 * zero-length wick (low === high) is kept as a value and still draws
 * its cyan edge line.
 */
export function buildPrevHourSeries(bars: Bar[]): PrevHourSeries {
  const closes: (number | null)[] = new Array(bars.length).fill(null);
  const wicks: (PrevHourWick | null)[] = new Array(bars.length).fill(null);
  interface BucketAgg {
    bucketS: number;
    o: number;
    c: number;
    l: number;
    trusted: boolean;
  }
  let prev: BucketAgg | null = null;
  let cur: BucketAgg | null = null;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const bucketS = hourBucketS(bar.s);
    if (!cur || bucketS !== cur.bucketS) {
      if (cur) prev = cur.trusted ? cur : null;
      cur = {
        bucketS,
        o: bar.o,
        c: bar.c,
        l: bar.l,
        // Only the window's first bucket can be partial; later
        // buckets are fully loaded (contiguous s).
        trusted: prev !== null || i > 0 || bar.s === bucketS,
      };
    } else {
      cur.c = bar.c;
      if (bar.l < cur.l) cur.l = bar.l;
    }
    if (prev) {
      closes[i] = prev.c;
      wicks[i] = { low: prev.l, high: Math.min(prev.o, prev.c) };
    }
  }
  return { closes, wicks };
}

/** 爆量門檻： volume ratio strictly above this marks 爆量. */
export const BREAK_PREV_LOW_VOL_RATIO = 2;
/** Volume-ratio baseline: average volume of this many previous 5m bars. */
export const BREAK_PREV_LOW_VOL_PERIOD = 20;

/** Per-5m-bar 破前60K低+爆量 readout/marker info, aligned with `bars`. */
export interface BreakPrevLowVolInfo {
  /** Previous completed 60m bar's low （前60K低）. */
  prevLow: number;
  /** 本根量 / 前20根5K平均量 (current bar excluded from the average). */
  volumeRatio: number;
  /** Low strictly below prevLow AND volumeRatio strictly above 2. */
  marked: boolean;
}

/**
 * 破前60K低+爆量 markers (5m only, display only): a 5m bar is marked
 * when its low breaks strictly below the previous completed 60m
 * bar's low （前60K低， from buildPrevHourSeries — the immediately
 * preceding traded bucket, flat across the current bucket) AND its
 * volume ratio — this bar's volume over the average volume of the
 * 20 previous 5m bars, current bar excluded so a volume spike never
 * dilutes its own baseline — is strictly above 2. Equality on either
 * side does not mark. Null while warming up (fewer than 20 previous
 * bars), when the previous 60m low is unknown (first / partial first
 * bucket), or when the baseline average is 0. Only revealed bars are
 * read: in backtest replay the forming bar's low only falls and its
 * volume only grows against a fixed baseline, so a marker that
 * appears intrabar never disappears and never uses future data.
 */
export function buildBreakPrevLowVolSeries(
  bars: Bar[],
): (BreakPrevLowVolInfo | null)[] {
  const { wicks } = buildPrevHourSeries(bars);
  const out: (BreakPrevLowVolInfo | null)[] = new Array(bars.length).fill(null);
  // Sliding sum of the previous BREAK_PREV_LOW_VOL_PERIOD volumes:
  // at index i it holds bars[i-20..i-1] once i >= 20.
  let volSum = 0;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (!bar) continue;
    if (i >= BREAK_PREV_LOW_VOL_PERIOD) {
      const wick = wicks[i];
      const avg = volSum / BREAK_PREV_LOW_VOL_PERIOD;
      if (wick && avg > 0) {
        const volumeRatio = bar.v / avg;
        out[i] = {
          prevLow: wick.low,
          volumeRatio,
          marked: bar.l < wick.low && volumeRatio > BREAK_PREV_LOW_VOL_RATIO,
        };
      }
    }
    volSum += bar.v;
    if (i >= BREAK_PREV_LOW_VOL_PERIOD) {
      volSum -= bars[i - BREAK_PREV_LOW_VOL_PERIOD]?.v ?? 0;
    }
  }
  return out;
}

/**
 * Containing-60m live open/high/low （當根60K開高低） for one 5m bar:
 * the 60m bucket accumulated from its first traded 5m bar up to and
 * including this bar — open = first 5m bar's open (= bars_60m open,
 * flat across the bucket), high/low = accumulated extremes (high only
 * steps up, low only steps down). On the backtest forming bar the
 * extremes follow the played ticks. Only data up to this bar is
 * used — no future data.
 */
export interface LiveHourOhl {
  /** Bucket open (first traded 5m bar's open). */
  open: number;
  /** Accumulated high from the bucket's first 5m bar through this bar. */
  high: number;
  /** Accumulated low from the bucket's first 5m bar through this bar. */
  low: number;
}

/**
 * Prefix seed for buildLiveHourOhlSeries when the loaded window starts
 * mid-bucket: the same bucket's 5m bars before the window's first bar
 * (fetched from the DB, all strictly before it, so backtest replay
 * never sees future data), plus whether the bucket start is known to
 * be reached — either a prefix bar sits at the bucket start, an
 * earlier bucket's bar precedes the prefix (so the prefix is the
 * bucket's whole traded start, missing slots = no trades), or the
 * data itself begins. `complete` with no prefix bars means the
 * window's first bar is the bucket's first traded bar even though it
 * is not at the bucket-start slot (e.g. no trades in the bucket's
 * first slots after a session open).
 */
export interface LiveHourOhlSeed {
  bars: Bar[];
  complete: boolean;
}

/**
 * Per-5m-bar containing-60m live open/high/low, aligned with `bars`:
 * accumulation resets at each 60m bucket boundary (hourBucketS), so
 * each bar's values use only its bucket's bars up to itself. In
 * backtest replay the last bar is the tick-built forming bar, so its
 * high/low evolve tick by tick; earlier bars keep the values as of
 * their own close. Missing 5m bars inside a bucket (no trades) do
 * not affect the accumulation: open/extremes come from the traded
 * bars present, which is exactly the bars_60m open/high/low as of
 * that point. The first bucket in `bars` is null only when the
 * loaded window starts mid-bucket and no complete seed is supplied
 * (the true bucket open/extremes would be a guess); once a bucket
 * boundary is crossed inside `bars`, every later bucket is complete
 * because loading is contiguous in s — a bucket whose first present
 * bar is past its start slot simply had no trades in the earlier
 * slots. Duplicate bars (same s) merge into the extremes without
 * resetting the open.
 */
export function buildLiveHourOhlSeries(
  bars: Bar[],
  seed?: LiveHourOhlSeed,
): (LiveHourOhl | null)[] {
  const out: (LiveHourOhl | null)[] = [];
  let bucket: number | null = null;
  let complete = false;
  let open = 0;
  let high = 0;
  let low = 0;
  // Seed the first bucket from its prefix bars (same bucket, strictly
  // before the window) so a window landing mid-bucket still shows the
  // true bucket open and accumulated extremes from its first bar.
  let seedPending = false;
  let seedNeedsInit = false;
  const first = bars[0];
  if (seed && first) {
    const firstBucket = hourBucketS(first.s);
    const prefix = seed.bars.filter(
      (bar) => bar.s < first.s && hourBucketS(bar.s) === firstBucket,
    );
    if (prefix.length > 0 || seed.complete) {
      bucket = firstBucket;
      complete = seed.complete;
      const seedFirst = prefix[0];
      if (seedFirst) {
        open = seedFirst.o;
        high = seedFirst.h;
        low = seedFirst.l;
        for (const bar of prefix) {
          if (bar.h > high) high = bar.h;
          if (bar.l < low) low = bar.l;
        }
        seedPending = true;
      } else {
        // Complete seed, no prefix bars: the window's first bar is
        // the bucket's first traded bar and initializes the values.
        seedNeedsInit = true;
      }
    }
  }
  for (const bar of bars) {
    const b = hourBucketS(bar.s);
    if (b !== bucket) {
      // A boundary crossed inside the array means this bucket's bars
      // are all present (loading is contiguous in s); the very first
      // bucket is complete only if it starts exactly at its bucket
      // start or a complete seed covered it, otherwise the window may
      // have cut it mid-bucket.
      complete = bucket !== null || bar.s === b;
      bucket = b;
      open = bar.o;
      high = bar.h;
      low = bar.l;
      seedPending = false;
      seedNeedsInit = false;
    } else if (seedNeedsInit) {
      open = bar.o;
      high = bar.h;
      low = bar.l;
      seedNeedsInit = false;
    } else if (seedPending) {
      // First window bar of the seeded bucket: keep the seed's open,
      // merge this bar into the accumulated extremes.
      if (bar.h > high) high = bar.h;
      if (bar.l < low) low = bar.l;
      seedPending = false;
    } else {
      if (bar.h > high) high = bar.h;
      if (bar.l < low) low = bar.l;
    }
    if (!complete) {
      out.push(null);
      continue;
    }
    out.push({ open, high, low });
  }
  return out;
}

export interface View {
  /** float index (into bars) of the rightmost visible bar slot */
  right: number;
  /** number of bar slots visible */
  count: number;
}

export type Tf = "1d" | "60m" | "5m" | "1m";

/** Strategy entry/exit marker, anchored to a bar by its key s. */
export interface TradeMarker {
  bucketS: number;
  kind: "buy" | "sell";
  price: number;
  /** Marker text: "B" for buy, "S" for sell. */
  label: string;
  /** Marker color. */
  color: string;
}

/**
 * B組交易點 marker: one actual fill tick of the B variant, anchored
 * to its 5m bar by bucket key s and drawn at the fill price (entry
 * ▲ tip up at the price, exit ▼ tip down at the price; stop /
 * giveback take-profit / day-session-end （日盤13:30強制） /
 * night-session-end （夜盤05:00強制） exits in different colors).
 */
export interface BTradeMarker {
  bucketS: number;
  kind: "entry" | "exit";
  price: number;
  /** Exit reason (exit markers only). */
  reason?: "stop" | "takeProfitGiveback" | "daySessionEnd" | "nightSessionEnd";
  /** Trade identity `${entryDay}:${entryTickIdx}` — entry and exit
   * markers of one trade share it, so clicking either jumps the
   * B交易明細表 to that trade. */
  tradeKey: string;
}

export const B_MARKER_COLORS = {
  entry: "#ff4fd8",
  stop: "#ff8c1a",
  takeProfitGiveback: "#b388ff",
  daySessionEnd: "#42a5f5",
  nightSessionEnd: "#ffee58",
} as const;

export interface PlannedBMarker extends BTradeMarker {
  /** Horizontal offset within the bar slot, as a fraction of slot width. */
  xFrac: number;
  /** "dot" when zoomed out (density management), else a triangle. */
  shape: "dot" | "triangle";
}

/**
 * Density plan for B markers at a given bar-slot width (px). B trades
 * ~46/day, so zoomed out the markers would smear into a solid band:
 * below 3px slots each bar keeps at most one entry dot and one exit
 * dot (first of each kind); 3-6px keeps one triangle per kind per
 * bar; wider slots draw every fill, spread across the slot in time
 * order so same-bar fills never stack on one x.
 */
export function planBMarkers(
  markers: BTradeMarker[],
  bw: number,
): PlannedBMarker[] {
  if (bw < 6) {
    const seen = new Set<string>();
    const out: PlannedBMarker[] = [];
    for (const m of markers) {
      const key = `${m.bucketS}:${m.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...m, xFrac: 0, shape: bw < 3 ? "dot" : "triangle" });
    }
    return out;
  }
  const groups = new Map<string, BTradeMarker[]>();
  for (const m of markers) {
    const key = `${m.bucketS}:${m.kind}`;
    const g = groups.get(key);
    if (g) g.push(m);
    else groups.set(key, [m]);
  }
  const out: PlannedBMarker[] = [];
  for (const g of groups.values()) {
    g.forEach((m, i) => {
      const xFrac =
        g.length === 1 ? 0 : (i / (g.length - 1) - 0.5) * 0.7;
      out.push({ ...m, xFrac, shape: "triangle" });
    });
  }
  return out;
}

interface Props {
  bars: Bar[];
  indicators: IndicatorSet;
  toggles: Toggles;
  /**
   * Daily-fractal mask segments （日K分型遮罩 or 日K星號分型遮罩， whichever
   * toggle is on) already in effect by the last revealed bar
   * (undefined = both toggles off). Keyed by trading day, so every
   * timeframe shows the identical daily mask; the caller filters out
   * segments effective after the current replay day so backtest never
   * looks ahead.
   */
  dailyMaskSegments?: DailyFractalMaskSegment[];
  /**
   * Previous completed 60m close per bar (see
   * buildPrevHourCloseSeries), aligned with `bars`; only supplied on
   * the 5m timeframe while the prevClose60 toggle is on and the
   * bars_60m data has loaded.
   */
  prevClose60?: (number | null)[];
  /**
   * Previous-60m lower-wick band per bar (see buildPrevHourWickSeries),
   * aligned with `bars`; only supplied on the 5m timeframe while the
   * prevWick60 toggle is on and the bars_60m data has loaded.
   */
  prevWick60?: (PrevHourWick | null)[];
  /**
   * Containing-60m live open/high/low per bar (see
   * buildLiveHourOhlSeries), aligned with `bars`; only supplied on
   * the 5m timeframe while the liveOhl60 toggle is on.
   */
  liveOhl60?: (LiveHourOhl | null)[];
  markers?: TradeMarker[];
  /** B組交易點 fill markers (5m only, supplied while the toggle is on). */
  bMarkers?: BTradeMarker[];
  /**
   * 破前60K低+爆量 info per bar (see buildBreakPrevLowVolSeries),
   * aligned with `bars`; only supplied on the 5m timeframe while the
   * breakPrevLowVol60 toggle is on.
   */
  breakPrevLowVol?: (BreakPrevLowVolInfo | null)[];
  /** Selected B trade (`${entryDay}:${entryTickIdx}`) ringed on the
   * chart; set by clicking a marker or a明細表 row. */
  selectedBTradeKey?: string | null;
  /** Click (not drag) on a B entry/exit marker: jump the明細表. */
  onBMarkerClick?: (marker: BTradeMarker) => void;
  view: View;
  onViewChange: (view: View) => void;
  crosshair: number | null;
  onCrosshair: (index: number | null) => void;
  upColor: string;
  downColor: string;
  tf: Tf;
  onNeedOlder: () => void;
  onNeedNewer: () => void;
}

const COLORS = {
  bg: "#0d1117",
  grid: "#1e2632",
  axisText: "#7d8aa0",
  ma5: "#f5c542",
  ma10: "#42a5f5",
  ma20: "#ab7df8",
  // MAX/MIN envelope: vivid orange / cyan, drawn dashed so they read as
  // thresholds rather than another MA.
  maMax: "#ff7a1a",
  maMin: "#22d3ee",
  // Two-MA envelope MAX/MIN(MA5,MA10): magenta / lime, drawn dotted so it
  // never reads as the three-MA orange/cyan dashed envelope.
  maMax510: "#ff2ea6",
  maMin510: "#a3e635",
  boll: "#5b8def",
  // Fractals: red top / green bottom, fixed regardless of the red-up toggle.
  fractalTop: "#f23645",
  fractalBottom: "#089981",
  // 量價記號 (covered volume up + more extreme vs previous same-kind
  // fractal): gold star, distinct from the plain red/green marker.
  fractalMarked: "#f5c542",
  // 日K分型遮罩：translucent pink after a confirmed daily bottom fractal,
  // translucent light green after a confirmed daily top fractal. Light
  // enough that candle up/down colors stay readable on the dark bg.
  maskPink: "rgba(255,92,138,0.16)",
  maskGreen: "rgba(61,220,151,0.14)",
  // 前一60K下影線區： translucent cyan band (fill under the candles)
  // + bright cyan top/bottom edge lines drawn OVER the candles, each
  // edge with a dark underlay so it separates from candle bodies and
  // the yellow/white step lines it often coincides with. The user
  // reported the band had no visible effect (and again on
  // 2026-12-17): the fill was faint, the edges sat under the candle
  // bodies, and a zero-length wick (previous 60m bar closing at its
  // low) drew nothing at all — so the fill is stronger, the edges
  // ride on top, even a zero-length wick draws its edge line, and
  // both band edges get cyan price tags on the right axis.
  // 前60K收盤： pure white dashed step line, drawn over the candles,
  // the 當根60K開高低 lines and the cyan 前一60K下影線 edges. It
  // systematically coincides with the yellow bucket-open line
  // (previous 60m close vs next bucket open differ by a few points,
  // ~1px at the default zoom), so a plain white dash over the solid
  // yellow read as a yellow dashed line and the user reported the
  // white line gone (2026-12-17, latest bucket: prev close 36,691
  // vs bucket open 36,697). Each dash therefore gets a dark outline
  // pass underneath (same dash pattern, wider, near-black) so the
  // white segments read as white dashes with the yellow showing
  // only in the gaps, plus a white price tag on the right axis.
  prevClose60: "#ffffff",
  prevClose60Outline: "rgba(5,8,12,0.9)",
  prevWick60Fill: "rgba(34,211,238,0.4)",
  prevWick60Edge: "rgba(34,211,238,0.98)",
  prevWick60EdgeOutline: "rgba(5,8,12,0.55)",
  prevWick60Tag: "#0e7490",
  // 當根60K開高低： yellow open step line (flat across the bucket,
  // thicker than the curvy MA5 yellow so the two never read as one),
  // red accumulated-high and green accumulated-low step lines. All
  // solid, keeping them apart from the translucent cyan
  // 前一60K下影線 band.
  liveOhlOpen: "#ffd60a",
  liveOhlHigh: "#ff3b30",
  liveOhlLow: "#2ecc71",
  // 破前60K低+爆量 marker: orange ▼ + label under the bar's low, with a
  // dark text outline so it reads over candle bodies and the cyan
  // 前一60K下影線 band; distinct from the green 底 fractal text and the
  // magenta/orange B fill triangles at their fill prices.
  breakPrevLowVol: "#ff9800",
  breakPrevLowVolOutline: "rgba(5,8,12,0.9)",
  // MAXMA/MINMA-1 sub-pane.
  maRatio: "#38bdf8",
  // (MAXMA/MINMA-1)*成交量/前一K成交量 sub-pane: orange, distinct
  // from the MAXMA/MINMA-1 pane's sky blue since it is that band
  // width reweighted by the volume ratio.
  maBandVol: "#ff7a1a",
  // ER20 efficiency ratio: amber line + bright translucent gray chop
  // mask (ER <= 0.2 盤整； ER > 0.2 trend bars unshaded), distinct from
  // the fractal mask's pink/green so both masks can show at once (the
  // gray tint stacks over pink/green). Brightened per user request so
  // the chop bands read clearly on the dark background; candles and
  // lines are drawn after the mask, so they stay fully visible.
  er: "#fbbf24",
  erMask: "rgba(203,213,225,0.34)",
  kdK: "#f5c542",
  kdD: "#42a5f5",
  rsi: "#ab7df8",
  macdDif: "#42a5f5",
  macdDea: "#f59e0b",
  crosshair: "#54657d",
  // Crosshair price tag on the right axis (Tradovate style): slate
  // gray with white text, so it never reads as the red/green last
  // price tag, the white 前60K收盤 tag or the cyan wick tags.
  crosshairTag: "#3d4b61",
};

export function fmtDay(day: string): string {
  return day.replaceAll("-", "/");
}

/** Taipei wall-clock time of day (HH:MM) for an epoch-ms instant. */
export function fmtTimeTaipei(ts: number): string {
  const d = new Date(ts + 8 * 3600_000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mi}`;
}

/** Actual Taipei calendar date (YYYY-MM-DD) of an epoch-ms instant. */
export function taipeiCalendarDay(ts: number): string {
  const d = new Date(ts + 8 * 3600_000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${d.getUTCFullYear()}-${mm}-${dd}`;
}

/**
 * X-axis / crosshair label for a bar. Daily bars show their trading
 * day (`day`). Intraday bars show the actual Taipei calendar date of
 * the bar's start (`ts`): the night session opens 15:00 on the
 * previous calendar evening and belongs to the next trading day
 * internally, but the calendar date has not rolled yet — e.g. the
 * 2026-12-11 15:00 night-session bars (trading day 2026-12-14) read
 * "12/11 15:00", and only after midnight do they read 12/12.
 * Internal trading-day grouping/strategy logic is unchanged; this is
 * display only.
 */
export function fmtBarLabel(bar: { day: string; ts: number }, tf: Tf): string {
  if (tf === "1d") return fmtDay(bar.day);
  return `${taipeiCalendarDay(bar.ts).slice(5).replace("-", "/")} ${fmtTimeTaipei(bar.ts)}`;
}

/** Full date (+ intraday time) for readouts and ranges; see fmtBarLabel. */
export function fmtBarDateTime(bar: { day: string; ts: number }, tf: Tf): string {
  if (tf === "1d") return fmtDay(bar.day);
  return `${fmtDay(taipeiCalendarDay(bar.ts))} ${fmtTimeTaipei(bar.ts)}`;
}

/** One right-axis price tag （最新價 / 前60K收盤 / 前一60K下影線上下緣）. */
export interface PriceTag {
  /** Tag center y in plot pixels (the price's y before de-overlapping). */
  y: number;
  bg: string;
  fg: string;
  text: string;
}

/**
 * De-overlap right-axis price tags: sort by y, push each tag at
 * least 19px below the previous one (tag height 18 + 1px gap), then
 * pull the stack back inside [9, mainH - 9] from the bottom so no
 * tag clips off the pane. Tag order (top to bottom = high to low
 * price) is preserved; a tag only moves as far as collisions force.
 */
export function layoutPriceTags(tags: PriceTag[], mainH: number): PriceTag[] {
  const sorted = [...tags].sort((a, b) => a.y - b.y);
  for (let i = 0; i < sorted.length; i++) {
    const tag = sorted[i];
    if (!tag) continue;
    tag.y = Math.max(9, tag.y);
    const prev = sorted[i - 1];
    if (prev && tag.y < prev.y + 19) tag.y = prev.y + 19;
  }
  for (let i = sorted.length - 1; i >= 0; i--) {
    const tag = sorted[i];
    if (!tag) continue;
    const maxY = mainH - 9 - (sorted.length - 1 - i) * 19;
    if (tag.y > maxY) tag.y = Math.max(9 + i * 19, maxY);
  }
  return sorted;
}

/**
 * Price at the crosshair's y (CSS px from the canvas top) in the
 * main price pane, inverse of the draw's y(price) mapping, rounded
 * to the nearest index point (TX tick = 1 pt). Null when the cursor
 * is outside the main pane (sub-panes / time axis show no price tag).
 */
export function crosshairPriceAtY(
  yPx: number,
  mainH: number,
  pMin: number,
  pMax: number,
): number | null {
  if (!Number.isFinite(yPx) || mainH <= 0 || yPx < 0 || yPx > mainH) return null;
  return Math.round(pMax - (yPx / mainH) * (pMax - pMin));
}

/**
 * 水平線工具 state machine: click 價位1 draws the first line, click
 * 價位2 draws the second (價差 = |p2 - p1|), a third click clears
 * both so the next click starts a fresh pair.
 */
export function nextHLinePrices(current: number[], price: number): number[] {
  if (current.length >= 2) return [];
  return [...current, price];
}

function niceStep(range: number, targetTicks: number): number {
  const raw = range / targetTicks;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (mag * m >= raw) return mag * m;
  }
  return mag * 10;
}

export function Chart(props: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{
    lastX: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  const pinchRef = useRef<{ dist: number; count: number; centerIdx: number } | null>(null);
  // Screen positions (CSS px, canvas-relative) of the B markers as
  // last drawn, for click hit-testing: a tap that is not a drag and
  // lands near a marker jumps the B交易明細表 to that trade.
  const bHitRef = useRef<{ x: number; y: number; marker: BTradeMarker }[]>([]);
  // Crosshair cursor y (CSS px from the canvas top) while the pointer
  // is over this chart, for the Tradovate-style horizontal line +
  // right-axis price tag that follow the cursor. Local to this chart
  // (the shared crosshair index lives in App): hovering the equity
  // pane or jumping from the B明細表 sets the index with no y here,
  // so only the vertical line shows there.
  const [crosshairY, setCrosshairY] = useState<number | null>(null);
  // 水平線工具：toggle on, then click 價位1 / 價位2 to draw two
  // horizontal lines with their 價差； a third click clears both.
  // While the tool is on, clicks place lines instead of panning or
  // selecting a B marker. Lines are prices, so they stay put across
  // pan/zoom/timeframe changes until cleared or the tool is switched
  // off.
  const [hlineTool, setHlineTool] = useState(false);
  const [hlines, setHlines] = useState<number[]>([]);
  const hlineToolRef = useRef(false);
  hlineToolRef.current = hlineTool;
  // Main-pane price scale from the last draw, for click -> price.
  const scaleRef = useRef<{
    mainH: number;
    pMin: number;
    pMax: number;
    plotW: number;
  } | null>(null);

  // Draw whenever inputs change or the container resizes.
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const draw = () => {
      const drawn = drawChart(canvas, wrap, propsRef.current, crosshairY, hlines);
      bHitRef.current = drawn.bHits;
      scaleRef.current = drawn.scale;
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [props, crosshairY, hlines]);

  // Wheel zoom (non-passive so the page doesn't scroll).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = propsRef.current;
      const rect = canvas.getBoundingClientRect();
      const axisW = 68;
      const plotW = rect.width - axisW;
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / plotW));
      const left = p.view.right - p.view.count + 1;
      const anchorIdx = left + frac * p.view.count;
      const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      const count = clampCount(p.view.count * factor, p.bars.length);
      const newLeft = anchorIdx - frac * count;
      p.onViewChange({ right: newLeft + count - 1, count });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  const indexAtX = (clientX: number): number => {
    const canvas = canvasRef.current;
    const p = propsRef.current;
    if (!canvas) return 0;
    const rect = canvas.getBoundingClientRect();
    const plotW = rect.width - 68;
    const left = p.view.right - p.view.count + 1;
    const idx = Math.floor(left + ((clientX - rect.left) / plotW) * p.view.count);
    return Math.min(p.bars.length - 1, Math.max(0, idx));
  };

  // Move the crosshair to the pointer: bar index (shared) + cursor y
  // (local, drives the horizontal line and right-axis price tag).
  // Over the right price axis itself there is no crosshair price.
  const updateCrosshair = (e: React.PointerEvent) => {
    propsRef.current.onCrosshair(indexAtX(e.clientX));
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    setCrosshairY(px >= 0 && px <= rect.width - 68 ? e.clientY - rect.top : null);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) {
      dragRef.current = {
        lastX: e.clientX,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
      };
      updateCrosshair(e);
    } else if (pointers.current.size === 2) {
      setCrosshairY(null);
      const pts = [...pointers.current.values()];
      const a = pts[0];
      const b = pts[1];
      if (a && b) {
        pinchRef.current = {
          dist: Math.hypot(a.x - b.x, a.y - b.y),
          count: propsRef.current.view.count,
          centerIdx: indexAtX((a.x + b.x) / 2),
        };
      }
      dragRef.current = null;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = propsRef.current;
    if (!pointers.current.has(e.pointerId)) {
      // Hover crosshair (mouse only).
      if (e.pointerType === "mouse") updateCrosshair(e);
      return;
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinchRef.current) {
      const pts = [...pointers.current.values()];
      const a = pts[0];
      const b = pts[1];
      const canvas = canvasRef.current;
      if (!a || !b || !canvas) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist <= 0) return;
      const count = clampCount(
        (pinchRef.current.count * pinchRef.current.dist) / dist,
        p.bars.length,
      );
      const rect = canvas.getBoundingClientRect();
      const plotW = rect.width - 68;
      const frac = Math.min(
        1,
        Math.max(0, ((a.x + b.x) / 2 - rect.left) / plotW),
      );
      const newLeft = pinchRef.current.centerIdx - frac * count;
      p.onViewChange({ right: newLeft + count - 1, count });
      return;
    }
    const drag = dragRef.current;
    const canvas = canvasRef.current;
    if (!drag || !canvas) return;
    const dx = e.clientX - drag.lastX;
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 5) {
      drag.moved = true;
    }
    drag.lastX = e.clientX;
    // 水平線工具開啟時不拖曳平移：點擊只放線（見 endPointer）。
    if (hlineToolRef.current) {
      updateCrosshair(e);
      return;
    }
    const plotW = canvas.getBoundingClientRect().width - 68;
    const barsShift = (dx / plotW) * p.view.count;
    if (barsShift !== 0) {
      p.onViewChange({ right: p.view.right - barsShift, count: p.view.count });
    }
    updateCrosshair(e);
  };

  const endPointer = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    const canvas = canvasRef.current;
    // 水平線工具：a click (not a drag) in the main price pane places
    // the next line at that price — 價位1, then 價位2, then a third
    // click clears both. Clicks on the price axis / sub-panes place
    // nothing, and B-marker selection is suppressed while the tool
    // is on.
    if (
      e.type === "pointerup" &&
      hlineToolRef.current &&
      drag &&
      !drag.moved &&
      pointers.current.size === 1 &&
      canvas
    ) {
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const scale = scaleRef.current;
      if (scale && px >= 0 && px <= scale.plotW) {
        const price = crosshairPriceAtY(py, scale.mainH, scale.pMin, scale.pMax);
        if (price !== null) {
          setHlines((cur) => nextHLinePrices(cur, price));
        }
      }
    }
    // Click (press + release without dragging) on a B marker: jump
    // the明細表 to that trade. Drags pan as before and never select.
    if (
      e.type === "pointerup" &&
      !hlineToolRef.current &&
      drag &&
      !drag.moved &&
      pointers.current.size === 1 &&
      canvas &&
      propsRef.current.onBMarkerClick
    ) {
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      let best: { x: number; y: number; marker: BTradeMarker } | null = null;
      let bestDist = 16;
      for (const hit of bHitRef.current) {
        const d = Math.hypot(hit.x - px, hit.y - py);
        if (d < bestDist) {
          bestDist = d;
          best = hit;
        }
      }
      if (best) propsRef.current.onBMarkerClick(best.marker);
    }
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinchRef.current = null;
    if (pointers.current.size === 0) dragRef.current = null;
  };

  const hlineDiff =
    hlines.length === 2 ? Math.abs((hlines[1] ?? 0) - (hlines[0] ?? 0)) : null;
  return (
    <div ref={wrapRef} className="relative h-full w-full overflow-hidden">
      <div className="absolute left-2 top-2 z-10 flex items-center gap-2">
        <button
          type="button"
          aria-pressed={hlineTool}
          aria-label="水平線工具開關"
          onClick={() => {
            setHlineTool((on) => !on);
            setHlines([]);
          }}
          className={
            hlineTool
              ? "whitespace-nowrap rounded border border-[#38bdf8] bg-[#0c4a6e] px-2 py-0.5 text-xs font-semibold text-white"
              : "whitespace-nowrap rounded border border-[#2a3444] bg-[#151a23]/90 px-2 py-0.5 text-xs text-[#d6deeb]"
          }
        >
          水平線
        </button>
        {hlineTool && (
          <span className="whitespace-nowrap rounded bg-[#151a23]/90 px-2 py-0.5 text-xs text-[#d6deeb]">
            {hlines.length === 0
              ? "點選價位1"
              : hlines.length === 1
                ? `價位1 ${hlines[0]}，點選價位2`
                : `1:${hlines[0]}／2:${hlines[1]} 價差${hlineDiff}點 再點清空`}
          </span>
        )}
      </div>
      <canvas
        ref={canvasRef}
        className={`block h-full w-full touch-none ${hlineTool ? "cursor-crosshair" : ""}`}
        role="img"
        aria-label="台指期K線圖"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onPointerLeave={() => {
          if (pointers.current.size === 0) {
            propsRef.current.onCrosshair(null);
            setCrosshairY(null);
          }
        }}
      />
    </div>
  );
}

function clampCount(count: number, totalBars: number): number {
  return Math.min(Math.max(count, 10), Math.max(20, totalBars + 40));
}

/** B marker screen positions from the last draw, for click hit-testing. */
export interface BMarkerHit {
  x: number;
  y: number;
  marker: BTradeMarker;
}

/** Main-pane price scale of a draw, for click -> price mapping. */
export interface ChartScale {
  mainH: number;
  pMin: number;
  pMax: number;
  plotW: number;
}

function drawChart(
  canvas: HTMLCanvasElement,
  wrap: HTMLDivElement,
  p: Props,
  crosshairY: number | null,
  hlines: number[],
): { bHits: BMarkerHit[]; scale: ChartScale | null } {
  const bHits: BMarkerHit[] = [];
  const width = wrap.clientWidth;
  const height = wrap.clientHeight;
  if (width === 0 || height === 0) return { bHits, scale: null };
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return { bHits, scale: null };
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, width, height);

  const bars = p.bars;
  if (bars.length === 0) return { bHits, scale: null };
  const axisW = 68;
  const timeH = 20;
  const plotW = width - axisW;
  const plotH = height - timeH;
  const subPanes: (
    | "kd" | "rsi" | "macd" | "maRatio" | "maBandVol" | "er"
  )[] = [];
  if (p.toggles.kd) subPanes.push("kd");
  if (p.toggles.rsi) subPanes.push("rsi");
  if (p.toggles.macd) subPanes.push("macd");
  if (p.toggles.maRatio) subPanes.push("maRatio");
  if (p.toggles.maBandVol) subPanes.push("maBandVol");
  if (p.toggles.er) subPanes.push("er");
  // Sub-panes grow with the taller chart but are capped so the price pane
  // keeps most of the extra height.
  const subH =
    subPanes.length > 0 ? Math.min(110, Math.max(64, plotH * 0.14)) : 0;
  const mainH = plotH - subH * subPanes.length;

  const { right, count } = p.view;
  const left = right - count + 1;
  const bw = plotW / count;
  const x = (i: number) => (i - left + 0.5) * bw;
  const iStart = Math.max(0, Math.floor(left));
  const iEnd = Math.min(bars.length - 1, Math.ceil(right));

  // Edge loading hints.
  if (iStart < 120) p.onNeedOlder();
  if (iEnd > bars.length - 30) p.onNeedNewer();

  // Daily-fractal mask background bands (main price pane only), under
  // the grid, candles, indicator lines and labels. The two mask toggles
  // are mutually exclusive; segments carry whichever mask is active.
  if (p.toggles.dailyMask || p.toggles.dailyStarMask) {
    drawDailyFractalMask(ctx, bars, p.dailyMaskSegments, iStart, iEnd, x, bw, plotW, mainH);
  }

  // ER <= 0.2 chop mask (main price pane only, gray), drawn after the
  // fractal mask so the gray tint stacks over pink/green when both are on.
  // Per-bar from this timeframe's ER20; warm-up bars (null) never shade,
  // and only revealed bar slots are painted, so tick replay's forming
  // bar shades by its live ER and no future bar can leak in.
  if (p.toggles.er && p.toggles.erMask) {
    drawErMask(ctx, p.indicators.er20, iStart, iEnd, x, bw, plotW, mainH);
  }

  // Price range.
  let pMin = Infinity;
  let pMax = -Infinity;
  let vMax = 0;
  const consider = (v: number | null | undefined) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return;
    if (v < pMin) pMin = v;
    if (v > pMax) pMax = v;
  };
  for (let i = iStart; i <= iEnd; i++) {
    const b = bars[i];
    if (!b) continue;
    consider(b.h);
    consider(b.l);
    if (b.v > vMax) vMax = b.v;
    if (p.toggles.ma5) consider(p.indicators.ma5[i]);
    if (p.toggles.ma10) consider(p.indicators.ma10[i]);
    if (p.toggles.ma20) consider(p.indicators.ma20[i]);
    if (p.toggles.maMax) consider(p.indicators.maMax[i]);
    if (p.toggles.maMin) consider(p.indicators.maMin[i]);
    if (p.toggles.maMax510) consider(p.indicators.maMax510[i]);
    if (p.toggles.maMin510) consider(p.indicators.maMin510[i]);
    if (p.toggles.prevClose60 && p.tf === "5m") {
      // Include the previous close in the price range so the dashed
      // step line still shows when it sits outside every visible
      // candle (e.g. after a gap into the current bucket).
      consider(p.prevClose60?.[i]);
    }
    if (p.toggles.prevWick60 && p.tf === "5m") {
      // Include the band in the price range so a support zone sitting
      // below every visible candle still shows instead of clipping off.
      consider(p.prevWick60?.[i]?.low);
      consider(p.prevWick60?.[i]?.high);
    }
    if (p.toggles.liveOhl60 && p.tf === "5m") {
      // The accumulated extremes can come from bucket bars scrolled
      // off the left edge; include them so the high/low step lines
      // are not clipped when their extreme bar is off-screen. The
      // open always lies within [low, high].
      consider(p.liveOhl60?.[i]?.high);
      consider(p.liveOhl60?.[i]?.low);
    }
    if (p.toggles.boll) {
      consider(p.indicators.boll.upper[i]);
      consider(p.indicators.boll.lower[i]);
    }
    if (p.toggles.vmc) {
      consider(p.indicators.vmc.upper[i]);
      consider(p.indicators.vmc.lower[i]);
    }
  }
  if (!Number.isFinite(pMin) || !Number.isFinite(pMax)) return { bHits, scale: null };
  if (pMax === pMin) {
    pMax += 10;
    pMin -= 10;
  }
  const pad = (pMax - pMin) * 0.06;
  pMax += pad;
  pMin -= pad;
  const y = (price: number) => ((pMax - price) / (pMax - pMin)) * mainH;

  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textBaseline = "middle";

  // Grid + price axis.
  const step = niceStep(pMax - pMin, 6);
  ctx.strokeStyle = COLORS.grid;
  ctx.fillStyle = COLORS.axisText;
  ctx.lineWidth = 1;
  for (let price = Math.ceil(pMin / step) * step; price <= pMax; price += step) {
    const yy = Math.round(y(price)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, yy);
    ctx.lineTo(plotW, yy);
    ctx.stroke();
    ctx.fillText(String(Math.round(price)), plotW + 6, yy);
  }

  // Day / month separators.
  ctx.strokeStyle = "#26303f";
  let lastSepLabelX = -Infinity;
  for (let i = Math.max(1, iStart); i <= iEnd; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    if (!cur || !prev) continue;
    const boundary =
      p.tf === "1d" ? cur.day.slice(0, 7) !== prev.day.slice(0, 7) : cur.day !== prev.day;
    if (boundary) {
      const xx = Math.round(x(i) - bw / 2) + 0.5;
      ctx.beginPath();
      ctx.moveTo(xx, 0);
      ctx.lineTo(xx, plotH);
      ctx.stroke();
      if (xx - lastSepLabelX > 64) {
        lastSepLabelX = xx;
        ctx.fillStyle = "#54657d";
        // Separator sits at the session/trading-day switch (15:00 night
        // open), but its label is that bar's actual calendar date: at
        // 2026-12-11 15:00 the date is still 12-11, not the next
        // trading day.
        ctx.fillText(
          p.tf === "1d" ? cur.day.slice(0, 7) : taipeiCalendarDay(cur.ts).slice(5),
          xx + 3,
          9,
        );
        ctx.fillStyle = COLORS.axisText;
      }
    }
  }

  // Volume (bottom strip of main pane).
  if (vMax > 0) {
    const volH = Math.min(80, mainH * 0.14);
    for (let i = iStart; i <= iEnd; i++) {
      const b = bars[i];
      if (!b) continue;
      const h = (b.v / vMax) * volH;
      ctx.fillStyle = b.c >= b.o ? hexA(p.upColor, 0.45) : hexA(p.downColor, 0.45);
      const w = Math.max(1, bw * 0.7);
      ctx.fillRect(x(i) - w / 2, mainH - h, w, h);
    }
  }

  // Bollinger fill + lines.
  if (p.toggles.boll) {
    fillBetween(ctx, p.indicators.boll.upper, p.indicators.boll.lower, iStart, iEnd, x, y, hexA(COLORS.boll, 0.08));
    drawLine(ctx, p.indicators.boll.upper, iStart, iEnd, x, y, hexA(COLORS.boll, 0.8));
    drawLine(ctx, p.indicators.boll.mid, iStart, iEnd, x, y, hexA(COLORS.boll, 0.55));
    drawLine(ctx, p.indicators.boll.lower, iStart, iEnd, x, y, hexA(COLORS.boll, 0.8));
  }
  // VuManChu bands + filter.
  if (p.toggles.vmc) {
    fillBetween(ctx, p.indicators.vmc.upper, p.indicators.vmc.lower, iStart, iEnd, x, y, "rgba(125,138,160,0.07)");
    drawLine(ctx, p.indicators.vmc.upper, iStart, iEnd, x, y, "rgba(125,138,160,0.45)");
    drawLine(ctx, p.indicators.vmc.lower, iStart, iEnd, x, y, "rgba(125,138,160,0.45)");
    const filt = p.indicators.vmc.filter;
    ctx.lineWidth = 1.6;
    for (let i = Math.max(1, iStart); i <= iEnd; i++) {
      const a = filt[i - 1];
      const b = filt[i];
      if (a === null || a === undefined || b === null || b === undefined) continue;
      const dir = p.indicators.vmc.direction[i] ?? 0;
      ctx.strokeStyle = dir > 0 ? p.upColor : dir < 0 ? p.downColor : "#7d8aa0";
      ctx.beginPath();
      ctx.moveTo(x(i - 1), y(a));
      ctx.lineTo(x(i), y(b));
      ctx.stroke();
    }
    ctx.lineWidth = 1;
  }

  // 前一60K下影線區 (5m only): translucent cyan rectangle spanning each
  // 5m bar slot at the previous completed 60m bar's lower-wick band
  // [low, min(open, close)] — the 12 slots of a 60m bucket share one
  // band, and it steps to the new previous bar at the next bucket.
  // Fill sits under the candles; the bright cyan edge step lines are
  // drawn over the candles further below. A zero-length wick
  // (previous bar opened/closed at its low) still gets a minimum-
  // height fill + edge line at that price — drawing nothing there
  // read as the toggle having no effect. Only null (no previous 60m
  // bar / bucket absent) draws nothing.
  if (p.toggles.prevWick60 && p.tf === "5m" && p.prevWick60) {
    ctx.fillStyle = COLORS.prevWick60Fill;
    for (let i = iStart; i <= iEnd; i++) {
      const wick = p.prevWick60[i];
      if (!wick) continue;
      let top = Math.max(0, y(wick.high));
      let bottom = Math.min(mainH, y(wick.low));
      // Minimum visual height: a thin or zero-length wick band can
      // shrink to nothing at wide zooms; pad the fill symmetrically
      // to at least 6px so it stays findable. The edge lines below
      // still mark the true [low, high] prices.
      if (bottom - top < 6) {
        const mid = (top + bottom) / 2;
        top = Math.max(0, mid - 3);
        bottom = Math.min(mainH, mid + 3);
      }
      if (bottom <= top) continue;
      ctx.fillRect(x(i) - bw / 2, top, bw, bottom - top);
    }
  }

  // Candles.
  const bodyW = Math.max(1, Math.min(14, bw * 0.7));
  for (let i = iStart; i <= iEnd; i++) {
    const b = bars[i];
    if (!b) continue;
    const color = b.c >= b.o ? p.upColor : p.downColor;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    const cx = x(i);
    ctx.beginPath();
    ctx.moveTo(cx, y(b.h));
    ctx.lineTo(cx, y(b.l));
    ctx.stroke();
    const top = y(Math.max(b.o, b.c));
    const bottom = y(Math.min(b.o, b.c));
    ctx.fillRect(cx - bodyW / 2, top, bodyW, Math.max(1, bottom - top));
  }

  // MA lines above candles.
  if (p.toggles.ma5) drawLine(ctx, p.indicators.ma5, iStart, iEnd, x, y, COLORS.ma5);
  if (p.toggles.ma10) drawLine(ctx, p.indicators.ma10, iStart, iEnd, x, y, COLORS.ma10);
  if (p.toggles.ma20) drawLine(ctx, p.indicators.ma20, iStart, iEnd, x, y, COLORS.ma20);
  // MAX/MIN(MA5,MA10,MA20) envelope above the MAs: dashed, slightly thicker.
  if (p.toggles.maMax) {
    drawLine(ctx, p.indicators.maMax, iStart, iEnd, x, y, COLORS.maMax, {
      dash: [6, 4],
      width: 1.6,
    });
  }
  if (p.toggles.maMin) {
    drawLine(ctx, p.indicators.maMin, iStart, iEnd, x, y, COLORS.maMin, {
      dash: [6, 4],
      width: 1.6,
    });
  }
  // MAX/MIN(MA5,MA10) two-MA envelope: dotted magenta/lime, distinct from
  // the three-MA dashed envelope above.
  if (p.toggles.maMax510) {
    drawLine(ctx, p.indicators.maMax510, iStart, iEnd, x, y, COLORS.maMax510, {
      dash: [2, 3],
      width: 1.8,
    });
  }
  if (p.toggles.maMin510) {
    drawLine(ctx, p.indicators.maMin510, iStart, iEnd, x, y, COLORS.maMin510, {
      dash: [2, 3],
      width: 1.8,
    });
  }
  // 當根60K開高低 (5m only): three solid step lines for the
  // containing 60m bucket accumulated up to each 5m bar — open
  // (yellow, flat across the bucket's 12 slots), accumulated high
  // (red, only steps up), accumulated low (green, only steps down);
  // the backtest forming bar's slot moves with every played tick.
  // Each line is one continuous path (horizontal across each slot,
  // vertical jump at the slot boundary when the value changes), so
  // there are no pixel gaps between adjacent slots, and a bar whose
  // open/high/low coincide still draws (the open line is drawn last
  // and stays visible on top). Null (unseeded partial first bucket)
  // breaks the path instead of guessing. Drawn over the candles and
  // MAs, under the cyan 前一60K下影線 edge lines below.
  if (p.toggles.liveOhl60 && p.tf === "5m" && p.liveOhl60) {
    const ohl = p.liveOhl60;
    const drawOhlStep = (
      valueOf: (s: LiveHourOhl) => number,
      color: string,
      width: number,
    ) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash([]);
      ctx.beginPath();
      let started = false;
      let prevV: number | null = null;
      for (let i = iStart; i <= iEnd; i++) {
        const s = ohl[i];
        if (!s) {
          started = false;
          prevV = null;
          continue;
        }
        const v = valueOf(s);
        const x0 = x(i) - bw / 2;
        const x1 = x(i) + bw / 2;
        if (!started) {
          ctx.moveTo(x0, y(v));
          started = true;
        } else if (prevV !== null && prevV !== v) {
          // Path sits at (x0, y(prevV)) — the previous slot's right
          // edge — so this is the vertical step to the new value.
          ctx.lineTo(x0, y(v));
        }
        ctx.lineTo(x1, y(v));
        prevV = v;
      }
      ctx.stroke();
    };
    drawOhlStep((s) => s.low, COLORS.liveOhlLow, 1.6);
    drawOhlStep((s) => s.high, COLORS.liveOhlHigh, 1.6);
    drawOhlStep((s) => s.open, COLORS.liveOhlOpen, 2);
    ctx.lineWidth = 1;
  }

  // Step-path builder shared by the 前一60K下影線 edges and the
  // 前60K收盤 line: horizontal across each 5m slot, vertical jump at
  // the slot boundary when the value changes, null breaks the path.
  // Rebuilding the identical path for an outline pass keeps dash
  // phase aligned between the outline and the colored stroke.
  const stepPath = (valueAt: (i: number) => number | null | undefined) => {
    ctx.beginPath();
    let started = false;
    let prevV: number | null = null;
    for (let i = iStart; i <= iEnd; i++) {
      const v = valueAt(i);
      if (v === null || v === undefined) {
        started = false;
        prevV = null;
        continue;
      }
      const x0 = x(i) - bw / 2;
      const x1 = x(i) + bw / 2;
      if (!started) {
        ctx.moveTo(x0, y(v));
        started = true;
      } else if (prevV !== null && prevV !== v) {
        // Path sits at (x0, y(prevV)) — the previous slot's right
        // edge — so this is the vertical step to the new value.
        ctx.lineTo(x0, y(v));
      }
      ctx.lineTo(x1, y(v));
      prevV = v;
    }
  };

  // 前一60K下影線區 band edges (5m only), drawn OVER the candles and
  // the 當根60K開高低 lines so they are never hidden behind candle
  // bodies: solid cyan step lines at top = min(prev open, close) and
  // bottom = prev low, jumping at bucket boundaries, each over a
  // dark underlay so the cyan separates from red/green bodies and
  // the yellow open line. A zero-length wick draws both edges at
  // the same price (one visible line).
  if (p.toggles.prevWick60 && p.tf === "5m" && p.prevWick60) {
    const wicks = p.prevWick60;
    ctx.setLineDash([]);
    for (const edge of ["high", "low"] as const) {
      stepPath((i) => wicks[i]?.[edge]);
      ctx.strokeStyle = COLORS.prevWick60EdgeOutline;
      ctx.lineWidth = 4.4;
      ctx.stroke();
      stepPath((i) => wicks[i]?.[edge]);
      ctx.strokeStyle = COLORS.prevWick60Edge;
      ctx.lineWidth = 2.6;
      ctx.stroke();
    }
    ctx.lineWidth = 1;
  }

  // 前60K收盤 (5m only): white dashed step line at the previous
  // completed 60m bar's close — flat across the current bucket's 12
  // 5m slots, vertical jump at the bucket boundary to the next
  // previous close. Drawn LAST among the 60K overlays, over the
  // candles, the 當根60K開高低 lines and the cyan 前一60K下影線 edges.
  // The previous close systematically coincides with the yellow
  // bucket-open line (and often the cyan band top when the previous
  // bar closed down): a plain white dash over solid yellow read as
  // yellow dashes and the user reported the white line gone, so
  // each dash is outlined — a wider near-black dashed pass under
  // the white one, same pattern and phase — leaving yellow visible
  // only in the dash gaps. Null (no previous 60m bar / bucket
  // absent) breaks the path.
  if (p.toggles.prevClose60 && p.tf === "5m" && p.prevClose60) {
    const closes = p.prevClose60;
    ctx.setLineDash([10, 6]);
    stepPath((i) => closes[i]);
    ctx.strokeStyle = COLORS.prevClose60Outline;
    ctx.lineWidth = 5;
    ctx.stroke();
    stepPath((i) => closes[i]);
    ctx.strokeStyle = COLORS.prevClose60;
    ctx.lineWidth = 2.6;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
  }

  // VuManChu Buy/Sell labels.
  if (p.toggles.vmc && bw > 2.5) {
    ctx.font = "bold 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    for (let i = iStart; i <= iEnd; i++) {
      const b = bars[i];
      if (!b) continue;
      if (p.indicators.vmc.buys.has(i)) {
        ctx.fillStyle = p.upColor;
        ctx.fillText("Buy", x(i), y(b.l) + 12);
        triangle(ctx, x(i), y(b.l) + 4, true);
      } else if (p.indicators.vmc.sells.has(i)) {
        ctx.fillStyle = p.downColor;
        ctx.fillText("Sell", x(i), y(b.h) - 12);
        triangle(ctx, x(i), y(b.h) - 4, false);
      }
    }
    ctx.textAlign = "left";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  }

  // Top/bottom fractals （頂/底分型）: text only — red 「頂」 above the
  // retained extreme bar's high, green 「底」 below its low, no triangle
  // (user 2026-12-18: 不用加三角形有文字就好了）, centered exactly on
  // that bar's center x (same vertical line as its wick). Only confirmed
  // fractals are in the list (closed bars only); during tick replay a
  // marker appears at its confirming bar's close, and the only later
  // change is the overlap merge: when an adjacent same-kind fractal
  // confirms and their ranges overlap, the weaker constituent's marker
  // is removed at that confirmation. When a same-side B/S trade marker
  // (or a VuManChu Buy/Sell label) sits on the same bar, the fractal
  // text steps further out so the two never cover each other. A marked
  // fractal （量價記號： summed covered volume larger than the previous
  // same-kind merged fractal and retained extreme more extreme) keeps
  // its gold star beyond the label, still centered on the extreme bar.
  if (p.toggles.fractal && p.indicators.fractals.length > 0) {
    const occupiedAbove = new Set<number>();
    const occupiedBelow = new Set<number>();
    if (p.markers) {
      const indexByS = new Map<number, number>();
      for (let i = iStart; i <= iEnd; i++) {
        const b = bars[i];
        if (b) indexByS.set(b.s, i);
      }
      for (const marker of p.markers) {
        const i = indexByS.get(marker.bucketS);
        if (i === undefined) continue;
        if (marker.kind === "sell") occupiedAbove.add(i);
        else occupiedBelow.add(i);
      }
    }
    if (p.toggles.vmc) {
      for (const i of p.indicators.vmc.sells) occupiedAbove.add(i);
      for (const i of p.indicators.vmc.buys) occupiedBelow.add(i);
    }
    ctx.font = "bold 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    for (const f of p.indicators.fractals) {
      if (f.index < iStart || f.index > iEnd) continue;
      const b = bars[f.index];
      if (!b) continue;
      const cx = x(f.index);
      if (f.kind === "top") {
        const dy = occupiedAbove.has(f.index) ? 22 : 0;
        ctx.fillStyle = COLORS.fractalTop;
        ctx.fillText("頂", cx, y(b.h) - 6 - dy);
        if (f.marked) {
          ctx.fillStyle = COLORS.fractalMarked;
          star(ctx, cx, y(b.h) - 22 - dy, 5);
        }
      } else {
        const dy = occupiedBelow.has(f.index) ? 22 : 0;
        ctx.fillStyle = COLORS.fractalBottom;
        ctx.fillText("底", cx, y(b.l) + 14 + dy);
        if (f.marked) {
          ctx.fillStyle = COLORS.fractalMarked;
          star(ctx, cx, y(b.l) + 22 + dy, 5);
        }
      }
    }
    ctx.textAlign = "left";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  }

  // Strategy trade markers: B below the entry bar, S above the exit bar.
  // The marker's horizontal center is
  // exactly the bar's center x(i) — the same vertical line as the candle
  // body and wick — with the label text centered on it; never the tick's
  // position within the bar and never offset sideways. Several markers
  // on the same bar and side stack vertically instead, keeping that
  // shared center x.
  if (p.markers && p.markers.length > 0) {
    const indexByS = new Map<number, number>();
    for (let i = iStart; i <= iEnd; i++) {
      const b = bars[i];
      if (b) indexByS.set(b.s, i);
    }
    ctx.font = "bold 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    const stackCount = new Map<string, number>();
    const stackStep = bw >= 6 ? 22 : 9;
    for (const marker of p.markers) {
      const i = indexByS.get(marker.bucketS);
      if (i === undefined) continue;
      const b = bars[i];
      if (!b) continue;
      const cx = x(i);
      const stackKey = `${marker.bucketS}:${marker.kind}`;
      const stack = stackCount.get(stackKey) ?? 0;
      stackCount.set(stackKey, stack + 1);
      const dy = stack * stackStep;
      ctx.fillStyle = marker.color;
      if (marker.kind === "buy") {
        triangle(ctx, cx, y(b.l) + 7 + dy, true);
        if (bw >= 6) ctx.fillText(marker.label, cx, y(b.l) + 18 + dy);
      } else {
        triangle(ctx, cx, y(b.h) - 7 - dy, false);
        if (bw >= 6) ctx.fillText(marker.label, cx, y(b.h) - 18 - dy);
      }
    }
    ctx.textAlign = "left";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  }

  // B組交易點 (5m only): ▲ entry / ▼ exit at the actual fill tick
  // price, white-outlined so they read over candles, the cyan wick
  // band and the white dashed line. Entry magenta-pink; exits orange
  // (stop), violet (giveback take-profit), blue （日盤13:30強制平倉）,
  // yellow （夜盤05:00強制平倉）. Density-managed by
  // planBMarkers: zoomed out they collapse to per-bar dots instead of
  // smearing; zoomed in every fill shows, spread within its slot.
  if (p.tf === "5m" && p.toggles.bTrades && p.bMarkers && p.bMarkers.length > 0) {
    const indexByS = new Map<number, number>();
    for (let i = iStart; i <= iEnd; i++) {
      const b = bars[i];
      if (b) indexByS.set(b.s, i);
    }
    for (const marker of planBMarkers(p.bMarkers, bw)) {
      const i = indexByS.get(marker.bucketS);
      if (i === undefined) continue;
      const cx = x(i) + marker.xFrac * bw;
      const cy = y(marker.price);
      if (cy < -8 || cy > mainH + 8) continue;
      bHits.push({ x: cx, y: cy, marker });
      ctx.fillStyle =
        marker.kind === "entry"
          ? B_MARKER_COLORS.entry
          : marker.reason === "takeProfitGiveback"
            ? B_MARKER_COLORS.takeProfitGiveback
            : marker.reason === "daySessionEnd"
              ? B_MARKER_COLORS.daySessionEnd
              : marker.reason === "nightSessionEnd"
                ? B_MARKER_COLORS.nightSessionEnd
                : B_MARKER_COLORS.stop;
      if (marker.shape === "dot") {
        ctx.beginPath();
        ctx.arc(cx, cy, 1.8, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Tip exactly at the fill price: entry ▲ points up to it from
        // below, exit ▼ points down to it from above.
        const r = bw >= 10 ? 5.5 : 4.5;
        ctx.beginPath();
        if (marker.kind === "entry") {
          ctx.moveTo(cx, cy);
          ctx.lineTo(cx - r, cy + r * 1.5);
          ctx.lineTo(cx + r, cy + r * 1.5);
        } else {
          ctx.moveTo(cx, cy);
          ctx.lineTo(cx - r, cy - r * 1.5);
          ctx.lineTo(cx + r, cy - r * 1.5);
        }
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,0.85)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      // Selected trade (clicked marker /明細表 row): white ring on
      // both its entry and exit markers.
      if (p.selectedBTradeKey && marker.tradeKey === p.selectedBTradeKey) {
        ctx.beginPath();
        ctx.arc(cx, cy, 10, 0, Math.PI * 2);
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }
  }

  // 破前60K低+爆量 (5m only, display only): orange ▼ + 破底爆量 under
  // the marked bar's low (low strictly below the previous completed
  // 60m low and volume ratio vs the previous 20 5m bars strictly
  // above 2 — buildBreakPrevLowVolSeries). Steps further down when a
  // bottom fractal / VuManChu Buy / strategy buy marker already sits
  // under the same bar, and clamps inside the price pane when the
  // marked low is the visible window's low so the label never clips
  // into the volume area. Zoomed far out only the ▼ shows.
  if (p.tf === "5m" && p.toggles.breakPrevLowVol60 && p.breakPrevLowVol) {
    const occupiedBelow = new Set<number>();
    if (p.toggles.fractal) {
      for (const f of p.indicators.fractals) {
        if (f.kind === "bottom") occupiedBelow.add(f.index);
      }
    }
    if (p.toggles.vmc) {
      for (const i of p.indicators.vmc.buys) occupiedBelow.add(i);
    }
    if (p.markers) {
      const indexByS = new Map<number, number>();
      for (let i = iStart; i <= iEnd; i++) {
        const b = bars[i];
        if (b) indexByS.set(b.s, i);
      }
      for (const marker of p.markers) {
        if (marker.kind !== "buy") continue;
        const i = indexByS.get(marker.bucketS);
        if (i !== undefined) occupiedBelow.add(i);
      }
    }
    ctx.font = "bold 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.lineWidth = 3;
    ctx.strokeStyle = COLORS.breakPrevLowVolOutline;
    ctx.fillStyle = COLORS.breakPrevLowVol;
    for (let i = iStart; i <= iEnd; i++) {
      const info = p.breakPrevLowVol[i];
      if (!info?.marked) continue;
      const b = bars[i];
      if (!b) continue;
      const cx = x(i);
      const dy = occupiedBelow.has(i) ? 18 : 0;
      const ty = Math.min(y(b.l) + 16 + dy, mainH - (bw >= 6 ? 24 : 8));
      ctx.strokeText("▼", cx, ty);
      ctx.fillText("▼", cx, ty);
      if (bw >= 6) {
        ctx.strokeText("破底爆量", cx, ty + 12);
        ctx.fillText("破底爆量", cx, ty + 12);
      }
    }
    ctx.textAlign = "left";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  }

  // Last price line + right-axis price tags. On 5m the 前60K收盤
  // (white tag, black text) and the 前一60K下影線 band edges (cyan
  // tags) of the rightmost visible bar get tags too, at the exact
  // prices the readout shows, so the dashed line and the band are
  // identifiable at the axis even where they coincide with the
  // yellow bucket-open line or each other. Tags de-overlap via
  // layoutPriceTags instead of covering one another.
  const lastBar = bars[bars.length - 1];
  const priceTags: PriceTag[] = [];
  if (p.tf === "5m" && p.toggles.prevWick60 && p.prevWick60) {
    const wick = p.prevWick60[iEnd];
    if (wick) {
      priceTags.push({
        y: y(wick.high),
        bg: COLORS.prevWick60Tag,
        fg: "#ffffff",
        text: String(wick.high),
      });
      if (wick.low !== wick.high) {
        priceTags.push({
          y: y(wick.low),
          bg: COLORS.prevWick60Tag,
          fg: "#ffffff",
          text: String(wick.low),
        });
      }
    }
  }
  if (p.tf === "5m" && p.toggles.prevClose60 && p.prevClose60) {
    const prevClose = p.prevClose60[iEnd];
    if (prevClose !== null && prevClose !== undefined) {
      priceTags.push({
        y: y(prevClose),
        bg: COLORS.prevClose60,
        fg: "#0d1117",
        text: String(prevClose),
      });
    }
  }
  if (lastBar) {
    const yy = y(lastBar.c);
    if (yy >= 0 && yy <= mainH) {
      const color = lastBar.c >= lastBar.o ? p.upColor : p.downColor;
      ctx.strokeStyle = hexA(color, 0.7);
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.setLineDash([]);
      priceTags.push({ y: yy, bg: color, fg: "#ffffff", text: String(lastBar.c) });
    }
  }
  // 水平線工具 lines: solid full-width, line 1 sky / line 2 orange,
  // each with a numbered chip at the left edge and a price tag on
  // the right axis (de-overlapped with the other tags). With both
  // lines placed, a vertical connector at the right edge joins them
  // and a chip at its midpoint reads the 價差 in points. Lines are
  // prices: pan/zoom moves them with the scale, and one pushed
  // off-pane simply clips (its tag clamps to the pane edge).
  const hlineColors = ["#38bdf8", "#fb923c"];
  hlines.forEach((price, i) => {
    const yy = y(price);
    const color = hlineColors[i] ?? "#38bdf8";
    if (yy >= 0 && yy <= mainH) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.fillStyle = color;
      ctx.fillRect(0, yy - 8, 14, 16);
      ctx.fillStyle = "#0d1117";
      ctx.font = "bold 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "center";
      ctx.fillText(String(i + 1), 7, yy);
      ctx.textAlign = "left";
    }
    priceTags.push({ y: yy, bg: color, fg: "#0d1117", text: String(price) });
  });
  if (hlines.length === 2) {
    const y1 = y(hlines[0] ?? 0);
    const y2 = y(hlines[1] ?? 0);
    const diff = Math.abs((hlines[1] ?? 0) - (hlines[0] ?? 0));
    const connX = plotW - 10;
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(connX, Math.max(0, Math.min(mainH, y1)));
    ctx.lineTo(connX, Math.max(0, Math.min(mainH, y2)));
    ctx.stroke();
    ctx.lineWidth = 1;
    const label = `價差 ${diff} 點`;
    ctx.font = "bold 12px system-ui, sans-serif";
    const w = ctx.measureText(label).width + 14;
    const midY = Math.min(mainH - 12, Math.max(12, (y1 + y2) / 2));
    ctx.fillStyle = "#e2e8f0";
    ctx.fillRect(connX - 6 - w, midY - 11, w, 22);
    ctx.fillStyle = "#0d1117";
    ctx.textAlign = "center";
    ctx.fillText(label, connX - 6 - w / 2, midY);
    ctx.textAlign = "left";
  }
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textAlign = "left";
  for (const tag of layoutPriceTags(priceTags, mainH)) {
    ctx.fillStyle = tag.bg;
    ctx.fillRect(plotW + 1, tag.y - 9, axisW - 2, 18);
    ctx.fillStyle = tag.fg;
    ctx.fillText(tag.text, plotW + 6, tag.y);
  }

  // Sub-panes.
  let paneTop = mainH;
  for (const pane of subPanes) {
    drawSubPane(ctx, p, pane, paneTop, subH, plotW, iStart, iEnd, x, bw);
    paneTop += subH;
  }

  // Time axis labels.
  ctx.fillStyle = COLORS.axisText;
  const maxLabels = Math.max(2, Math.floor(plotW / 88));
  const labelEvery = Math.max(1, Math.ceil(count / maxLabels));
  ctx.textAlign = "center";
  for (let i = iStart; i <= iEnd; i++) {
    if ((i - iStart) % labelEvery !== 0) continue;
    const b = bars[i];
    if (!b) continue;
    ctx.fillText(fmtBarLabel(b, p.tf), x(i), plotH + timeH / 2);
  }
  ctx.textAlign = "left";

  // Crosshair: vertical line at the hovered bar + time tag, and —
  // while the pointer is over this chart's main price pane — a
  // horizontal dashed line at the cursor's exact y with a slate
  // price tag on the right axis at that height (Tradovate style),
  // following the cursor up and down. Drawn last, over the
  // last-price / 前60K tags, so the cursor price is never covered;
  // the tag center clamps inside the pane at the very top/bottom
  // while the line (and the price it reads) stays at the true y.
  if (p.crosshair !== null && p.crosshair >= iStart && p.crosshair <= iEnd) {
    const b = bars[p.crosshair];
    if (b) {
      const cx = x(p.crosshair);
      ctx.strokeStyle = COLORS.crosshair;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, plotH);
      ctx.stroke();
      const cursorPrice =
        crosshairY === null
          ? null
          : crosshairPriceAtY(crosshairY, mainH, pMin, pMax);
      if (crosshairY !== null && cursorPrice !== null) {
        ctx.beginPath();
        ctx.moveTo(0, crosshairY);
        ctx.lineTo(plotW, crosshairY);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      if (crosshairY !== null && cursorPrice !== null) {
        const tagY = Math.min(mainH - 9, Math.max(9, crosshairY));
        ctx.fillStyle = COLORS.crosshairTag;
        ctx.fillRect(plotW + 1, tagY - 9, axisW - 2, 18);
        ctx.strokeStyle = "#7d8aa0";
        ctx.lineWidth = 1;
        ctx.strokeRect(plotW + 1.5, tagY - 8.5, axisW - 3, 17);
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 11px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "left";
        ctx.fillText(String(cursorPrice), plotW + 6, tagY);
        ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      }
      ctx.fillStyle = "#2a3444";
      const label = fmtBarLabel(b, p.tf);
      const w = ctx.measureText(label).width + 10;
      ctx.fillRect(Math.min(plotW - w, Math.max(0, cx - w / 2)), plotH + 1, w, timeH - 2);
      ctx.fillStyle = "#d6deeb";
      ctx.textAlign = "center";
      ctx.fillText(label, Math.min(plotW - w / 2, Math.max(w / 2, cx)), plotH + timeH / 2);
      ctx.textAlign = "left";
    }
  }
  return { bHits, scale: { mainH, pMin, pMax, plotW } };
}

function drawSubPane(
  ctx: CanvasRenderingContext2D,
  p: Props,
  pane:
    | "kd" | "rsi" | "macd" | "maRatio" | "maBandVol" | "er",
  top: number,
  height: number,
  plotW: number,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  bw: number,
) {
  ctx.strokeStyle = COLORS.grid;
  ctx.beginPath();
  ctx.moveTo(0, top + 0.5);
  ctx.lineTo(plotW, top + 0.5);
  ctx.stroke();

  const legendIdx = p.crosshair ?? p.bars.length - 1;
  const fmt = (v: number | null | undefined) =>
    v === null || v === undefined ? "—" : v.toFixed(1);
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";

  if (pane === "kd" || pane === "rsi") {
    const y = (v: number) => top + ((100 - v) / 100) * height;
    ctx.strokeStyle = "#232c3a";
    for (const level of pane === "kd" ? [20, 80] : [30, 70]) {
      ctx.beginPath();
      ctx.moveTo(0, y(level));
      ctx.lineTo(plotW, y(level));
      ctx.stroke();
      ctx.fillStyle = COLORS.axisText;
      ctx.fillText(String(level), plotW + 6, y(level));
    }
    if (pane === "kd") {
      drawLine(ctx, p.indicators.kd.k, iStart, iEnd, x, y, COLORS.kdK);
      drawLine(ctx, p.indicators.kd.d, iStart, iEnd, x, y, COLORS.kdD);
      ctx.fillStyle = COLORS.kdK;
      ctx.fillText(`KD(9,3,3) K ${fmt(p.indicators.kd.k[legendIdx])}`, 6, top + 10);
      ctx.fillStyle = COLORS.kdD;
      ctx.fillText(`D ${fmt(p.indicators.kd.d[legendIdx])}`, 150, top + 10);
    } else {
      drawLine(ctx, p.indicators.rsi, iStart, iEnd, x, y, COLORS.rsi);
      ctx.fillStyle = COLORS.rsi;
      ctx.fillText(`RSI(14) ${fmt(p.indicators.rsi[legendIdx])}`, 6, top + 10);
    }
    return;
  }

  if (pane === "maRatio") {
    // MAXMA/MINMA-1 (ratio 1.038 shows as 0.038): always >= 0,
    // autoscaled to the visible window with a zero baseline (near
    // zero = MAs bunched / 盤整， rising = spreading / 趨勢）.
    let maxV = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.maRatioMinus1[i];
      if (v !== null && v !== undefined && v > maxV) maxV = v;
    }
    const topV = Math.max(0.005, maxV * 1.15);
    const y = (v: number) => top + height - 4 - (v / topV) * (height - 14);
    const step = niceStep(topV, 3);
    // Decimal places so every tick label is exact (0.01 -> 2, 0.005 -> 3).
    let decimals = 2;
    while (decimals < 5 && Math.abs(step * 10 ** decimals - Math.round(step * 10 ** decimals)) > 1e-9)
      decimals++;
    ctx.strokeStyle = "#232c3a";
    ctx.fillStyle = COLORS.axisText;
    for (let v = 0; v <= topV + 1e-12; v += step) {
      ctx.beginPath();
      ctx.moveTo(0, y(v));
      ctx.lineTo(plotW, y(v));
      ctx.stroke();
      ctx.fillText(v.toFixed(decimals), plotW + 6, y(v));
    }
    // Area fill toward zero, then the line.
    ctx.beginPath();
    let started = false;
    let firstX = 0;
    let lastX = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.maRatioMinus1[i];
      if (v === null || v === undefined) continue;
      if (!started) {
        ctx.moveTo(x(i), y(v));
        firstX = x(i);
        started = true;
      } else {
        ctx.lineTo(x(i), y(v));
      }
      lastX = x(i);
    }
    if (started) {
      ctx.lineTo(lastX, y(0));
      ctx.lineTo(firstX, y(0));
      ctx.closePath();
      ctx.fillStyle = hexA(COLORS.maRatio, 0.14);
      ctx.fill();
    }
    drawLine(ctx, p.indicators.maRatioMinus1, iStart, iEnd, x, y, COLORS.maRatio, {
      width: 1.5,
    });
    const lv = p.indicators.maRatioMinus1[legendIdx];
    ctx.fillStyle = COLORS.maRatio;
    ctx.fillText(
      lv === null || lv === undefined
        ? "MAXMA/MINMA-1 —（MA 暖身不足）"
        : `MAXMA/MINMA-1 ${lv.toFixed(4)}`,
      6,
      top + 10,
    );
    return;
  }

  if (pane === "maBandVol") {
    // (MAXMA/MINMA-1)*成交量/前一K成交量： MA band width weighted by
    // this bar's volume over the previous bar's. Always >= 0, so
    // autoscale to the visible window with a zero baseline (same
    // scheme as the MAXMA/MINMA-1 pane); a volume spike can stretch
    // the scale well past the plain band width. Warm-up bars (null,
    // before MA20) and bars after a zero-volume bar never draw.
    let maxV = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.maBandVolRatio[i];
      if (v !== null && v !== undefined && v > maxV) maxV = v;
    }
    const topV = Math.max(0.005, maxV * 1.15);
    const y = (v: number) => top + height - 4 - (v / topV) * (height - 14);
    const step = niceStep(topV, 3);
    // Decimal places so every tick label is exact (0.01 -> 2, 0.005 -> 3).
    let decimals = 2;
    while (decimals < 5 && Math.abs(step * 10 ** decimals - Math.round(step * 10 ** decimals)) > 1e-9)
      decimals++;
    ctx.strokeStyle = "#232c3a";
    ctx.fillStyle = COLORS.axisText;
    for (let v = 0; v <= topV + 1e-12; v += step) {
      ctx.beginPath();
      ctx.moveTo(0, y(v));
      ctx.lineTo(plotW, y(v));
      ctx.stroke();
      ctx.fillText(v.toFixed(decimals), plotW + 6, y(v));
    }
    // Area fill toward zero, then the line.
    ctx.beginPath();
    let started = false;
    let firstX = 0;
    let lastX = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.maBandVolRatio[i];
      if (v === null || v === undefined) continue;
      if (!started) {
        ctx.moveTo(x(i), y(v));
        firstX = x(i);
        started = true;
      } else {
        ctx.lineTo(x(i), y(v));
      }
      lastX = x(i);
    }
    if (started) {
      ctx.lineTo(lastX, y(0));
      ctx.lineTo(firstX, y(0));
      ctx.closePath();
      ctx.fillStyle = hexA(COLORS.maBandVol, 0.14);
      ctx.fill();
    }
    drawLine(ctx, p.indicators.maBandVolRatio, iStart, iEnd, x, y, COLORS.maBandVol, {
      width: 1.5,
    });
    const lv = p.indicators.maBandVolRatio[legendIdx];
    ctx.fillStyle = COLORS.maBandVol;
    if (lv === null || lv === undefined) {
      ctx.fillText(
        "(MAXMA/MINMA-1)×量/前K量 —（暖身不足或前K量為0）",
        6,
        top + 10,
      );
    } else {
      // Two legend rows: the value on row 1, its two factors （帶寬 and
      // 量比） on row 2, so the legend never overflows at phone width.
      ctx.fillText(`(MAXMA/MINMA-1)×量/前K量 ${lv.toFixed(4)}`, 6, top + 10);
      const width = p.indicators.maRatioMinus1[legendIdx];
      const bar = p.bars[legendIdx];
      const prevBar = p.bars[legendIdx - 1];
      if (
        width !== null && width !== undefined &&
        bar && prevBar && prevBar.v > 0
      ) {
        ctx.fillStyle = COLORS.axisText;
        ctx.fillText(
          `帶寬 ${width.toFixed(4)} × 量比 ${(bar.v / prevBar.v).toFixed(2)}`,
          6,
          top + 24,
        );
      }
    }
    return;
  }

  if (pane === "er") {
    // Kaufman ER20 (0..1): autoscaled to the visible window but always
    // showing the 0.2 trend threshold; gridlines every 0.2. The chop
    // region at/below the threshold is faintly shaded gray (same tint
    // as the main-chart ER盤整遮罩） and the threshold itself is a
    // dashed amber line.
    let maxV = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.er20[i];
      if (v !== null && v !== undefined && v > maxV) maxV = v;
    }
    const topV = Math.min(1, Math.max(0.4, maxV * 1.15));
    const y = (v: number) => top + height - 4 - (v / topV) * (height - 14);
    // Chop-zone shading at/below the threshold (gray, matching the
    // main-chart mask); the trend region above stays unshaded.
    ctx.fillStyle = COLORS.erMask;
    ctx.fillRect(0, y(ER_TREND_THRESHOLD), plotW, y(0) - y(ER_TREND_THRESHOLD));
    ctx.strokeStyle = "#232c3a";
    ctx.fillStyle = COLORS.axisText;
    for (let v = 0; v <= topV + 1e-9; v += 0.2) {
      if (Math.abs(v - ER_TREND_THRESHOLD) < 1e-9) continue;
      ctx.beginPath();
      ctx.moveTo(0, y(v));
      ctx.lineTo(plotW, y(v));
      ctx.stroke();
      ctx.fillText(v.toFixed(1), plotW + 6, y(v));
    }
    // 0.2 threshold: dashed amber line + axis label.
    ctx.strokeStyle = hexA(COLORS.er, 0.85);
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(ER_TREND_THRESHOLD));
    ctx.lineTo(plotW, y(ER_TREND_THRESHOLD));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.er;
    ctx.fillText(ER_TREND_THRESHOLD.toFixed(1), plotW + 6, y(ER_TREND_THRESHOLD));
    // Area fill toward zero, then the ER line (breaks at warm-up nulls).
    ctx.beginPath();
    let started = false;
    let firstX = 0;
    let lastX = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.er20[i];
      if (v === null || v === undefined) continue;
      if (!started) {
        ctx.moveTo(x(i), y(v));
        firstX = x(i);
        started = true;
      } else {
        ctx.lineTo(x(i), y(v));
      }
      lastX = x(i);
    }
    if (started) {
      ctx.lineTo(lastX, y(0));
      ctx.lineTo(firstX, y(0));
      ctx.closePath();
      ctx.fillStyle = hexA(COLORS.er, 0.14);
      ctx.fill();
    }
    drawLine(ctx, p.indicators.er20, iStart, iEnd, x, y, COLORS.er, { width: 1.5 });
    const lv = p.indicators.er20[legendIdx];
    ctx.fillStyle = COLORS.er;
    ctx.fillText(
      lv === null || lv === undefined
        ? "ER20 —（暖身不足，需21根K）"
        : `ER20 ${lv.toFixed(3)}（${lv > ER_TREND_THRESHOLD ? ">0.2 趨勢" : "≤0.2 盤整"}）`,
      6,
      top + 10,
    );
    return;
  }

  // MACD
  let maxAbs = 0;
  for (let i = iStart; i <= iEnd; i++) {
    for (const s of [p.indicators.macd.dif, p.indicators.macd.dea, p.indicators.macd.hist]) {
      const v = s[i];
      if (v !== null && v !== undefined && Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
    }
  }
  if (maxAbs === 0) maxAbs = 1;
  const y = (v: number) => top + height / 2 - (v / maxAbs) * (height / 2 - 4);
  ctx.strokeStyle = "#232c3a";
  ctx.beginPath();
  ctx.moveTo(0, y(0));
  ctx.lineTo(plotW, y(0));
  ctx.stroke();
  const bodyW = Math.max(1, Math.min(10, bw * 0.6));
  for (let i = iStart; i <= iEnd; i++) {
    const v = p.indicators.macd.hist[i];
    if (v === null || v === undefined) continue;
    ctx.fillStyle = hexA(v >= 0 ? p.upColor : p.downColor, 0.65);
    ctx.fillRect(x(i) - bodyW / 2, Math.min(y(0), y(v)), bodyW, Math.abs(y(v) - y(0)));
  }
  drawLine(ctx, p.indicators.macd.dif, iStart, iEnd, x, y, COLORS.macdDif);
  drawLine(ctx, p.indicators.macd.dea, iStart, iEnd, x, y, COLORS.macdDea);
  ctx.fillStyle = COLORS.macdDif;
  ctx.fillText(`MACD(12,26,9) DIF ${fmt(p.indicators.macd.dif[legendIdx])}`, 6, top + 10);
  ctx.fillStyle = COLORS.macdDea;
  ctx.fillText(`DEA ${fmt(p.indicators.macd.dea[legendIdx])}`, 210, top + 10);
}

/**
 * 日K分型遮罩：one translucent background band per run of bars sharing a
 * mask color. The color comes from each bar's trading day, so intraday
 * bars of the same day are one continuous band and the daily / 60m / 5m /
 * 1m charts all show the identical daily mask. Only revealed bar slots
 * are painted (never the empty slots right of the last bar), so tick
 * replay cannot reveal a future color change.
 */
function drawDailyFractalMask(
  ctx: CanvasRenderingContext2D,
  bars: Bar[],
  segments: DailyFractalMaskSegment[] | undefined,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  bw: number,
  plotW: number,
  height: number,
) {
  if (!segments || segments.length === 0) return;
  let runStart: number | null = null;
  let runColor: string | null = null;
  const flush = (end: number) => {
    if (runStart === null || runColor === null) return;
    const x0 = Math.max(0, x(runStart) - bw / 2);
    const x1 = Math.min(plotW, x(end) + bw / 2);
    if (x1 > x0) {
      ctx.fillStyle = runColor;
      ctx.fillRect(x0, 0, x1 - x0, height);
    }
  };
  for (let i = iStart; i <= iEnd; i++) {
    const bar = bars[i];
    const seg = bar ? dailyFractalMaskAt(segments, bar.day) : null;
    const color = seg ? (seg.color === "pink" ? COLORS.maskPink : COLORS.maskGreen) : null;
    if (color !== runColor) {
      flush(i - 1);
      runStart = color === null ? null : i;
      runColor = color;
    }
  }
  flush(iEnd);
}

/**
 * ER盤整遮罩（灰）: one translucent gray band per run of bars whose ER20
 * (this timeframe's closes, forming bar included) is at or below the
 * 0.2 threshold （盤整）. Warm-up bars (null ER) and trend bars
 * (ER > 0.2) stay unshaded. Stacks over the daily-fractal pink/green
 * mask when both are on; only revealed bar slots are painted.
 */
function drawErMask(
  ctx: CanvasRenderingContext2D,
  er20: Series,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  bw: number,
  plotW: number,
  height: number,
) {
  let runStart: number | null = null;
  const flush = (end: number) => {
    if (runStart === null) return;
    const x0 = Math.max(0, x(runStart) - bw / 2);
    const x1 = Math.min(plotW, x(end) + bw / 2);
    if (x1 > x0) {
      ctx.fillStyle = COLORS.erMask;
      ctx.fillRect(x0, 0, x1 - x0, height);
    }
    runStart = null;
  };
  for (let i = iStart; i <= iEnd; i++) {
    const v = er20[i];
    const chop = v !== null && v !== undefined && v <= ER_TREND_THRESHOLD;
    if (chop && runStart === null) runStart = i;
    if (!chop && runStart !== null) flush(i - 1);
  }
  flush(iEnd);
}

function drawLine(
  ctx: CanvasRenderingContext2D,
  series: Series,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  y: (v: number) => number,
  color: string,
  opts?: { dash?: number[]; width?: number },
) {
  ctx.strokeStyle = color;
  ctx.lineWidth = opts?.width ?? 1.2;
  ctx.setLineDash(opts?.dash ?? []);
  ctx.beginPath();
  let started = false;
  for (let i = iStart; i <= iEnd; i++) {
    const v = series[i];
    if (v === null || v === undefined || !Number.isFinite(v)) {
      started = false;
      continue;
    }
    if (!started) {
      ctx.moveTo(x(i), y(v));
      started = true;
    } else {
      ctx.lineTo(x(i), y(v));
    }
  }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
}

function fillBetween(
  ctx: CanvasRenderingContext2D,
  upper: Series,
  lower: Series,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  y: (v: number) => number,
  color: string,
) {
  ctx.fillStyle = color;
  let segmentStart: number | null = null;
  const flush = (end: number) => {
    if (segmentStart === null || end - segmentStart < 1) return;
    ctx.beginPath();
    for (let i = segmentStart; i <= end; i++) {
      const v = upper[i];
      if (v === null || v === undefined) continue;
      if (i === segmentStart) ctx.moveTo(x(i), y(v));
      else ctx.lineTo(x(i), y(v));
    }
    for (let i = end; i >= segmentStart; i--) {
      const v = lower[i];
      if (v === null || v === undefined) continue;
      ctx.lineTo(x(i), y(v));
    }
    ctx.closePath();
    ctx.fill();
  };
  for (let i = iStart; i <= iEnd; i++) {
    const ok =
      upper[i] !== null && upper[i] !== undefined && lower[i] !== null && lower[i] !== undefined;
    if (ok && segmentStart === null) segmentStart = i;
    if (!ok && segmentStart !== null) {
      flush(i - 1);
      segmentStart = null;
    }
  }
  if (segmentStart !== null) flush(iEnd);
}

function triangle(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  up: boolean,
  scale = 1,
) {
  ctx.beginPath();
  if (up) {
    ctx.moveTo(cx, cy - 4 * scale);
    ctx.lineTo(cx - 4 * scale, cy + 3 * scale);
    ctx.lineTo(cx + 4 * scale, cy + 3 * scale);
  } else {
    ctx.moveTo(cx, cy + 4 * scale);
    ctx.lineTo(cx - 4 * scale, cy - 3 * scale);
    ctx.lineTo(cx + 4 * scale, cy - 3 * scale);
  }
  ctx.closePath();
  ctx.fill();
}

/** Five-pointed star centered at (cx, cy), for marked fractals. */
function star(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 === 0 ? r : r * 0.45;
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const px = cx + rad * Math.cos(angle);
    const py = cy + rad * Math.sin(angle);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

function hexA(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m || !m[1]) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

// ---------------------------------------------------------------------------
// Cumulative equity pane (累積績效), directly below the main chart.
//
// It shares the main chart's exact view (right/count in bar-index space),
// axis width (68px) and crosshair index, so pan/zoom/timeframe/history
// loading stay perfectly time-aligned between the two panes, and moving the
// crosshair in either pane shows the same vertical line in both.
//
// The curve is derived from the very same trades array that feeds the trade
// list and the performance summary, so its tail value always equals the
// list's cumulative P&L and the summary total:
//   - main line is mark-to-market （盯市）: while holding, each bar's value is
//     realized cumulative before entry + (bar close - entry price), so the
//     curve moves with price through every historical holding, not only
//     the still-open one; while flat it is the realized cumulative (flat
//     segments therefore mean "no position", shaded/labelled as such).
//     At the exit bar the value is the realized cumulative after exit, so
//     the curve joins the realized level exactly with no jump. The open
//     tail uses the current tick price and is drawn dashed.
//   - realized cumulative P&L stays as a faint dashed auxiliary step line.
// The strategy draws its curve in its color (legend in the header),
// shown/hidden by the strategy toggle; holding shading is tinted with
// the strategy color and the value axis auto-scales to the curve.
//   - the value axis auto-scales to the visible window only (zero is drawn
//     only when it falls inside that window), so zooming into an early
//     segment is not flattened by later cumulative extremes.
// In backtest replay the trades only ever contain exits up to the current
// tick, so the curve can never show future performance.
export interface EquityTrade {
  entryBucketS: number;
  entryPrice: number;
  exitBucketS: number | null;
  exitPrice: number | null;
  /** Position direction; absent = long. Shorts value P&L entry − price. */
  side?: "long" | "short";
}

/** The strategy's equity curve (shown/hidden by its toggle). */
export interface EquitySeries {
  id: string;
  /** Legend label, e.g. 策略一. */
  label: string;
  color: string;
  trades: EquityTrade[];
}

interface EquityProps {
  bars: Bar[];
  series: EquitySeries[];
  /**
   * Daily-fractal mask segments (same list as the main chart, whichever
   * mask toggle is on; undefined = both off). The equity pane shares
   * the main chart's time axis, so it shows the same daily mask
   * background under its holding shading.
   */
  dailyMaskSegments?: DailyFractalMaskSegment[];
  /** Current tick price (backtest) or last close (live); tail floating P&L. */
  currentPrice: number | null;
  view: View;
  onViewChange: (view: View) => void;
  crosshair: number | null;
  onCrosshair: (index: number | null) => void;
  upColor: string;
  downColor: string;
  tf: Tf;
  /** Strategy trades are being recomputed (seek / TF switch): curve redraws after. */
  computing?: boolean;
  /**
   * Partial tick-precompute cap: bars after this bucket keep the capped
   * value (realized + floating at the cap day's close, passed as
   * currentPrice) instead of marking across the uncomputed period.
   */
  capBucketS?: number | null;
}

// TX 每點 NT$200, 1 口 (same as the trade list; before fees/tax).
const EQUITY_POINT_VALUE = 200;

function fmtEquitySigned(value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(Math.round(value)).toLocaleString()}`;
}

function fmtEquityMoney(points: number): string {
  const amount = Math.round(points) * EQUITY_POINT_VALUE;
  return `${amount < 0 ? "-" : ""}NT$${Math.abs(amount).toLocaleString()}`;
}

interface EquityModel {
  /** Realized cumulative P&L at each bar (exits in buckets <= bar.s). */
  realized: number[];
  /**
   * Mark-to-market cumulative P&L at each bar: while holding, realized
   * before entry + (bar close - entry price); while flat, realized.
   * The last bar uses the current tick price while a position is open.
   */
  mtm: number[];
  /** True when a position was held during that bar (entry..exit inclusive). */
  holding: boolean[];
  /** Holding spans in bar-index space, for background shading. */
  intervals: { start: number; end: number; open: boolean }[];
  /** Realized cumulative before the first loaded bar (trimmed history). */
  baseline: number;
  realizedTotal: number;
  open: EquityTrade | null;
  /** First bar index of the open holding span, -1 when not in loaded bars. */
  openStartIdx: number;
  /** Realized total + floating P&L at currentPrice. */
  total: number;
}

export function buildEquityModel(
  bars: Bar[],
  trades: EquityTrade[],
  currentPrice: number | null,
  capBucketS: number | null = null,
): EquityModel {
  const exits: { bucketS: number; pnl: number }[] = [];
  // Realized cumulative before each trade (trades are chronological and
  // never overlap: at most one position, no re-entry on the exit tick).
  const cumBefore: number[] = [];
  let open: EquityTrade | null = null;
  let realizedTotal = 0;
  for (const t of trades) {
    cumBefore.push(realizedTotal);
    if (t.exitBucketS !== null && t.exitPrice !== null) {
      const pnl = (t.exitPrice - t.entryPrice) * (t.side === "short" ? -1 : 1);
      exits.push({ bucketS: t.exitBucketS, pnl });
      realizedTotal += pnl;
    } else {
      open = t;
    }
  }
  exits.sort((a, b) => a.bucketS - b.bucketS);
  const realized = new Array<number>(bars.length);
  let baseline = 0;
  let cum = 0;
  let p = 0;
  const firstS = bars[0]?.s;
  if (firstS !== undefined) {
    while (p < exits.length && (exits[p]?.bucketS ?? Infinity) < firstS) {
      cum += exits[p]?.pnl ?? 0;
      p++;
    }
    baseline = cum;
  }
  for (let i = 0; i < bars.length; i++) {
    const s = bars[i]?.s ?? 0;
    while (p < exits.length && (exits[p]?.bucketS ?? Infinity) <= s) {
      cum += exits[p]?.pnl ?? 0;
      p++;
    }
    realized[i] = cum;
  }

  // Mark-to-market per bar. The candidate trade for a bar is the last one
  // entered at or before it: still holding (exit after this bar, or open)
  // values the bar at cumBefore + close - entry; exited in this bar (or
  // earlier) values it at the realized cumulative, which already includes
  // that exit, so the curve joins the realized level at the exit bar.
  // A re-entry in the same bucket as the previous exit becomes the
  // candidate instead, valued off its own entry.
  const mtm = new Array<number>(bars.length);
  const holding = new Array<boolean>(bars.length).fill(false);
  const lastIdx = bars.length - 1;
  let ti = -1;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (!bar) continue;
    while (ti + 1 < trades.length && (trades[ti + 1]?.entryBucketS ?? Infinity) <= bar.s) {
      ti++;
    }
    const t = ti >= 0 ? trades[ti] : undefined;
    if (t && (t.exitBucketS === null || t.exitBucketS > bar.s)) {
      const price =
        i === lastIdx && t.exitBucketS === null && currentPrice !== null
          ? currentPrice
          : bar.c;
      mtm[i] =
        (cumBefore[ti] ?? 0) + (price - t.entryPrice) * (t.side === "short" ? -1 : 1);
      holding[i] = true;
    } else {
      mtm[i] = realized[i] ?? baseline;
      // The exit bar itself was held during the bar, even though its
      // end-of-bar value is already realized.
      holding[i] = t !== undefined && t.exitBucketS === bar.s;
    }
  }

  // Partial-precompute cap: beyond the cap bucket the curve stays at
  // the capped total (realized + floating at the cap close) and no
  // holding shading extends into the uncomputed period.
  if (capBucketS !== null) {
    const capFloating =
      open !== null && currentPrice !== null
        ? (currentPrice - open.entryPrice) * (open.side === "short" ? -1 : 1)
        : 0;
    const capValue = realizedTotal + capFloating;
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (bar && bar.s > capBucketS) {
        mtm[i] = capValue;
        holding[i] = false;
      }
    }
  }

  // Holding spans in bar-index space for shading (entry..exit inclusive;
  // the open span runs to the last revealed bar, never into the future).
  const lowerBound = (bucketS: number): number => {
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((bars[mid]?.s ?? Infinity) < bucketS) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const upperBound = (bucketS: number): number => lowerBound(bucketS + 1) - 1;
  const intervals: EquityModel["intervals"] = [];
  let openStartIdx = -1;
  for (const t of trades) {
    const isOpen = t.exitBucketS === null;
    const start = lowerBound(t.entryBucketS);
    const end = isOpen
      ? capBucketS !== null
        ? Math.min(lastIdx, upperBound(capBucketS))
        : lastIdx
      : upperBound(t.exitBucketS ?? t.entryBucketS);
    if (start > lastIdx || end < 0 || end < start) continue;
    const clippedStart = Math.max(0, start);
    const clippedEnd = Math.min(lastIdx, end);
    if (isOpen) openStartIdx = clippedStart;
    const prev = intervals[intervals.length - 1];
    if (prev && clippedStart <= prev.end) {
      // Exit and re-entry share a bar: one span, no double shading.
      prev.end = Math.max(prev.end, clippedEnd);
      prev.open = prev.open || isOpen;
    } else {
      intervals.push({ start: clippedStart, end: clippedEnd, open: isOpen });
    }
  }

  const floating =
    open !== null && currentPrice !== null
      ? (currentPrice - open.entryPrice) * (open.side === "short" ? -1 : 1)
      : 0;
  return {
    realized,
    mtm,
    holding,
    intervals,
    baseline,
    realizedTotal,
    open,
    openStartIdx,
    total: realizedTotal + floating,
  };
}

/** Mark-to-market equity value at a bar (realized while flat). */
function equityValueAt(model: EquityModel, i: number): number {
  return model.mtm[i] ?? model.baseline;
}

export function EquityChart(props: EquityProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{ lastX: number } | null>(null);
  const pinchRef = useRef<{ dist: number; count: number; centerIdx: number } | null>(null);

  // One mark-to-market model per visible strategy, each derived from the
  // same trades array that feeds that strategy's list and summary.
  const models = useMemo(
    () =>
      props.series.map((s) => ({
        series: s,
        model: buildEquityModel(props.bars, s.trades, props.currentPrice, props.capBucketS ?? null),
      })),
    [props.bars, props.series, props.currentPrice, props.capBucketS],
  );
  const modelsRef = useRef(models);
  modelsRef.current = models;

  // Visible-range extremes across the shown curves (header + markers).
  const stats = useMemo(() => {
    const { bars, view } = props;
    if (bars.length === 0 || models.length === 0) return null;
    const left = view.right - view.count + 1;
    const iStart = Math.max(0, Math.floor(left));
    const iEnd = Math.min(bars.length - 1, Math.ceil(view.right));
    let hi = -Infinity;
    let lo = Infinity;
    for (const { model } of models) {
      for (let i = iStart; i <= iEnd; i++) {
        const v = equityValueAt(model, i);
        if (v > hi) hi = v;
        if (v < lo) lo = v;
      }
    }
    if (!Number.isFinite(hi)) {
      hi = 0;
      lo = 0;
    }
    return { hi, lo };
  }, [props, models]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const draw = () => drawEquity(canvas, wrap, propsRef.current, modelsRef.current);
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [props, models]);

  // Wheel zoom anchored at the cursor, same math as the main chart.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = propsRef.current;
      const rect = canvas.getBoundingClientRect();
      const plotW = rect.width - 68;
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / plotW));
      const left = p.view.right - p.view.count + 1;
      const anchorIdx = left + frac * p.view.count;
      const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      const count = clampCount(p.view.count * factor, p.bars.length);
      const newLeft = anchorIdx - frac * count;
      p.onViewChange({ right: newLeft + count - 1, count });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  const indexAtX = (clientX: number): number => {
    const canvas = canvasRef.current;
    const p = propsRef.current;
    if (!canvas || p.bars.length === 0) return 0;
    const rect = canvas.getBoundingClientRect();
    const plotW = rect.width - 68;
    const left = p.view.right - p.view.count + 1;
    const idx = Math.floor(left + ((clientX - rect.left) / plotW) * p.view.count);
    return Math.min(p.bars.length - 1, Math.max(0, idx));
  };

  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) {
      dragRef.current = { lastX: e.clientX };
      propsRef.current.onCrosshair(indexAtX(e.clientX));
    } else if (pointers.current.size === 2) {
      const pts = [...pointers.current.values()];
      const a = pts[0];
      const b = pts[1];
      if (a && b) {
        pinchRef.current = {
          dist: Math.hypot(a.x - b.x, a.y - b.y),
          count: propsRef.current.view.count,
          centerIdx: indexAtX((a.x + b.x) / 2),
        };
      }
      dragRef.current = null;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = propsRef.current;
    if (!pointers.current.has(e.pointerId)) {
      if (e.pointerType === "mouse") p.onCrosshair(indexAtX(e.clientX));
      return;
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinchRef.current) {
      const pts = [...pointers.current.values()];
      const a = pts[0];
      const b = pts[1];
      const canvas = canvasRef.current;
      if (!a || !b || !canvas) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist <= 0) return;
      const count = clampCount(
        (pinchRef.current.count * pinchRef.current.dist) / dist,
        p.bars.length,
      );
      const rect = canvas.getBoundingClientRect();
      const plotW = rect.width - 68;
      const frac = Math.min(1, Math.max(0, ((a.x + b.x) / 2 - rect.left) / plotW));
      const newLeft = pinchRef.current.centerIdx - frac * count;
      p.onViewChange({ right: newLeft + count - 1, count });
      return;
    }
    const drag = dragRef.current;
    const canvas = canvasRef.current;
    if (!drag || !canvas) return;
    const dx = e.clientX - drag.lastX;
    drag.lastX = e.clientX;
    const plotW = canvas.getBoundingClientRect().width - 68;
    const barsShift = (dx / plotW) * p.view.count;
    if (barsShift !== 0) {
      p.onViewChange({ right: p.view.right - barsShift, count: p.view.count });
    }
    p.onCrosshair(indexAtX(e.clientX));
  };

  const endPointer = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinchRef.current = null;
    if (pointers.current.size === 0) dragRef.current = null;
  };

  const crossIdx =
    props.crosshair !== null && props.crosshair < props.bars.length
      ? props.crosshair
      : null;
  const crossBar = crossIdx !== null ? props.bars[crossIdx] : undefined;
  const anyTrades = props.series.some((s) => s.trades.length > 0);
  const ariaTotals = models
    .map(({ series, model }) => `${series.label} ${fmtEquitySigned(model.total)} 點`)
    .join("，");

  return (
    <section
      aria-label="累積績效"
      className="shrink-0 border-t border-[#232a36] bg-[#0d1117]"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 pt-1.5 font-mono text-xs text-[#aeb9cc]">
        <h2 className="font-sans text-sm font-semibold text-[#d6deeb]">累積績效（盯市）</h2>
        {models.map(({ series, model }) => (
          <span key={series.id} className="inline-flex items-baseline gap-1.5">
            <span
              className="inline-block h-[3px] w-4 self-center rounded"
              style={{ backgroundColor: series.color }}
            />
            <span style={{ color: series.color }}>{series.label}</span>
            <span
              className="text-sm font-semibold"
              style={{
                color:
                  model.total > 0
                    ? props.upColor
                    : model.total < 0
                      ? props.downColor
                      : "#d6deeb",
              }}
            >
              {fmtEquitySigned(model.total)} 點
            </span>
            <span>({fmtEquityMoney(model.total)})</span>
            {model.open !== null ? (
              <span className="text-[#f5c542]">持倉中（含浮動）</span>
            ) : (
              <span className="text-[#7d8aa0]">空手</span>
            )}
          </span>
        ))}
        <span className="text-[#7d8aa0]">底紋＝持倉 · 淡虛線＝已實現</span>
        {props.dailyMaskSegments !== undefined && (
          <span className="inline-flex items-center gap-1 text-[#7d8aa0]">
            <span
              className="inline-block h-3 w-3 self-center rounded-sm"
              style={{ backgroundColor: COLORS.maskPink }}
            />
            粉紅＝日K底分型後
            <span
              className="ml-1 inline-block h-3 w-3 self-center rounded-sm"
              style={{ backgroundColor: COLORS.maskGreen }}
            />
            粉綠＝日K頂分型後
          </span>
        )}
        {stats && (
          <>
            <span>
              區間最高{" "}
              <span style={{ color: stats.hi > 0 ? props.upColor : "#aeb9cc" }}>
                {fmtEquitySigned(stats.hi)}
              </span>
            </span>
            <span>
              區間最低{" "}
              <span style={{ color: stats.lo < 0 ? props.downColor : "#aeb9cc" }}>
                {fmtEquitySigned(stats.lo)}
              </span>
            </span>
          </>
        )}
        {crossBar && crossIdx !== null && (
          <span className="text-[#d6deeb]">
            游標 {fmtBarDateTime(crossBar, props.tf)}{" "}
            {models.map(({ series, model }) => {
              const value = equityValueAt(model, crossIdx);
              const holding = model.holding[crossIdx] ?? false;
              return (
                <span key={series.id} className="mr-2">
                  <span style={{ color: series.color }}>{series.label}</span>{" "}
                  <span
                    style={{
                      color:
                        value > 0
                          ? props.upColor
                          : value < 0
                            ? props.downColor
                            : "#d6deeb",
                    }}
                  >
                    {fmtEquitySigned(value)} 點 ({fmtEquityMoney(value)})
                  </span>{" "}
                  <span className={holding ? "text-[#f5c542]" : "text-[#7d8aa0]"}>
                    {holding ? "持倉" : "空手"}
                  </span>
                </span>
              );
            })}
          </span>
        )}
        {props.computing && <span className="text-[#f5c542]">策略重新計算中…</span>}
        {!anyTrades && !props.computing && (
          <span className="text-[#7d8aa0]">尚無交易，曲線為 0</span>
        )}
      </div>
      <div ref={wrapRef} className="relative h-[104px] w-full overflow-hidden sm:h-[124px]">
        <canvas
          ref={canvasRef}
          className="block h-full w-full touch-none"
          role="img"
          aria-label={`策略累積績效曲線，目前 ${ariaTotals}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onPointerLeave={() => {
            if (pointers.current.size === 0) propsRef.current.onCrosshair(null);
          }}
        />
      </div>
    </section>
  );
}

function drawEquity(
  canvas: HTMLCanvasElement,
  wrap: HTMLDivElement,
  p: EquityProps,
  models: { series: EquitySeries; model: EquityModel }[],
) {
  const width = wrap.clientWidth;
  const height = wrap.clientHeight;
  if (width === 0 || height === 0) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, width, height);

  const bars = p.bars;
  const axisW = 68; // identical to the main chart: plot areas align exactly
  const plotW = width - axisW;
  const plotH = height;
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textBaseline = "middle";

  if (bars.length === 0 || models.length === 0) {
    ctx.fillStyle = COLORS.axisText;
    ctx.fillText("尚無資料", 6, plotH / 2);
    return;
  }

  const { right, count } = p.view;
  const left = right - count + 1;
  const bw = plotW / count;
  const x = (i: number) => (i - left + 0.5) * bw;
  const iStart = Math.max(0, Math.floor(left));
  const iEnd = Math.min(bars.length - 1, Math.ceil(right));
  const lastIdx = bars.length - 1;

  // 日K分型遮罩 background, identical to the main chart's and under the
  // holding shading / curve drawn below.
  drawDailyFractalMask(ctx, bars, p.dailyMaskSegments, iStart, iEnd, x, bw, plotW, plotH);

  // Value range from the visible window's mark-to-market values across all
  // shown curves. Zero is NOT forced into the range, and the realized
  // auxiliary lines are excluded from scaling (they may clip).
  let vMin = Infinity;
  let vMax = -Infinity;
  let hiVal = -Infinity;
  let loVal = Infinity;
  let hiIdx = iStart;
  let loIdx = iStart;
  let hiColor = "#aeb9cc";
  let loColor = "#aeb9cc";
  for (const { series, model } of models) {
    for (let i = iStart; i <= iEnd; i++) {
      const v = equityValueAt(model, i);
      if (v > vMax) vMax = v;
      if (v < vMin) vMin = v;
      if (v > hiVal) {
        hiVal = v;
        hiIdx = i;
        hiColor = series.color;
      }
      if (v < loVal) {
        loVal = v;
        loIdx = i;
        loColor = series.color;
      }
    }
  }
  if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
    vMin = -10;
    vMax = 10;
    hiVal = 0;
    loVal = 0;
  }
  if (vMax - vMin < 20) {
    const mid = (vMax + vMin) / 2;
    vMax = mid + 10;
    vMin = mid - 10;
  }
  const pad = (vMax - vMin) * 0.12;
  vMax += pad;
  vMin -= pad;
  const y = (v: number) => ((vMax - v) / (vMax - vMin)) * plotH;

  // Holding background shading per strategy, tinted with its curve color
  // (flat = no shading), under everything else. Overlaps stack alpha.
  for (const { series, model } of models) {
    for (const span of model.intervals) {
      if (span.end < iStart || span.start > iEnd) continue;
      const s0 = Math.max(iStart, span.start);
      const s1 = Math.min(iEnd, span.end);
      const x0 = Math.max(0, x(s0) - bw / 2);
      const x1 = Math.min(plotW, x(s1) + bw / 2);
      ctx.fillStyle = hexA(series.color, 0.07);
      ctx.fillRect(x0, 0, Math.max(0, x1 - x0), plotH);
      ctx.fillStyle = hexA(series.color, 0.25);
      if (x0 > 0) ctx.fillRect(x0, 0, 1, plotH);
      if (x1 < plotW) ctx.fillRect(x1 - 1, 0, 1, plotH);
    }
  }

  // Grid + right axis (signed points). Zero gets the emphasized gridline
  // only when it falls inside the visible value range.
  const step = niceStep(vMax - vMin, 4);
  ctx.lineWidth = 1;
  for (let v = Math.ceil(vMin / step) * step; v <= vMax; v += step) {
    const yy = Math.round(y(v)) + 0.5;
    ctx.strokeStyle = Math.abs(v) < 1e-9 ? "#3a465c" : COLORS.grid;
    ctx.beginPath();
    ctx.moveTo(0, yy);
    ctx.lineTo(plotW, yy);
    ctx.stroke();
    ctx.fillStyle = COLORS.axisText;
    ctx.fillText(fmtEquitySigned(Math.abs(v) < 1e-9 ? 0 : v), plotW + 6, yy);
  }

  // Day / month separators, same positions as the main chart.
  ctx.strokeStyle = "#26303f";
  for (let i = Math.max(1, iStart); i <= iEnd; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    if (!cur || !prev) continue;
    const boundary =
      p.tf === "1d" ? cur.day.slice(0, 7) !== prev.day.slice(0, 7) : cur.day !== prev.day;
    if (boundary) {
      const xx = Math.round(x(i) - bw / 2) + 0.5;
      ctx.beginPath();
      ctx.moveTo(xx, 0);
      ctx.lineTo(xx, plotH);
      ctx.stroke();
    }
  }

  // Holding / flat span labels where a span is wide enough.
  ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
  models.forEach(({ series, model }) => {
    const labelY = 9;
    const visibleSpans: { start: number; end: number; holding: boolean }[] = [];
    let spanCursor = iStart;
    for (const span of model.intervals) {
      if (span.end < iStart || span.start > iEnd) continue;
      const s0 = Math.max(iStart, span.start);
      const s1 = Math.min(iEnd, span.end);
      if (s0 > spanCursor) {
        visibleSpans.push({ start: spanCursor, end: s0 - 1, holding: false });
      }
      visibleSpans.push({ start: s0, end: s1, holding: true });
      spanCursor = Math.max(spanCursor, s1 + 1);
    }
    if (spanCursor <= iEnd) {
      visibleSpans.push({ start: spanCursor, end: iEnd, holding: false });
    }
    for (const span of visibleSpans) {
      const x0 = Math.max(0, x(span.start) - bw / 2);
      const x1 = Math.min(plotW, x(span.end) + bw / 2);
      if (x1 - x0 < 64) continue;
      if (span.holding) {
        ctx.fillStyle = hexA(series.color, 0.9);
        ctx.fillText("持倉", x0 + 4, labelY);
      } else {
        ctx.fillStyle = "rgba(125,138,160,0.8)";
        ctx.fillText("空手", x0 + 4, labelY);
      }
    }
  });
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";

  const zeroY = Math.min(plotH, Math.max(0, y(0)));

  for (const { series, model } of models) {
    // Realized cumulative: faint dashed auxiliary step line in the
    // strategy's color (jumps at each exit bar).
    // Per-bar step: horizontal across the bar's exact slot (same slot
    // as the candle above), vertical jump at the slot boundary, so an
    // exit's realized jump lands on the exit bar's slot, never half a
    // bar early/late.
    const rpts: { x: number; v: number }[] = [];
    for (let i = iStart; i <= iEnd; i++) {
      const v = model.realized[i] ?? model.baseline;
      rpts.push({ x: x(i) - bw / 2, v });
      rpts.push({ x: x(i) + bw / 2, v });
    }
    ctx.strokeStyle = hexA(series.color, 0.4);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    rpts.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt.x, y(pt.v));
      else ctx.lineTo(pt.x, y(pt.v));
    });
    ctx.stroke();
    ctx.setLineDash([]);

    // Mark-to-market main line as a per-bar step: each bar's value
    // (holding = that bar's close, exit bar = realized) is drawn
    // horizontally across the bar's exact slot — the same slot the
    // candle occupies in the main chart — and jumps vertically at
    // slot boundaries. The entry bar's slot therefore starts exactly
    // under the entry candle/marker and the exit bar's slot exactly
    // under the exit candle/marker; no diagonal interpolation can
    // shift a peak/trough half a bar away from its candle. Point i is
    // the bar index so the still-open segment can be drawn dashed.
    const pts: { x: number; v: number; i: number }[] = [];
    for (let i = iStart; i <= iEnd; i++) {
      const v = equityValueAt(model, i);
      pts.push({ x: x(i) - bw / 2, v, i });
      pts.push({ x: x(i) + bw / 2, v, i });
    }

    // Area fill toward the zero line, clamped to the plot edge when zero
    // is outside the visible range, in the strategy's color.
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1];
      const b = pts[k];
      if (!a || !b || a.x === b.x) continue;
      ctx.fillStyle = hexA(series.color, 0.07);
      ctx.beginPath();
      ctx.moveTo(a.x, zeroY);
      ctx.lineTo(a.x, y(a.v));
      ctx.lineTo(b.x, y(b.v));
      ctx.lineTo(b.x, zeroY);
      ctx.closePath();
      ctx.fill();
    }

    // Main line in the strategy's color; the still-open holding segment
    // (entry bar to the current tick tail) is dashed.
    const openStart = model.open !== null ? model.openStartIdx : -1;
    ctx.lineWidth = 1.8;
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1];
      const b = pts[k];
      if (!a || !b) continue;
      const dashed = openStart >= 0 && b.i > openStart;
      ctx.strokeStyle = series.color;
      ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath();
      ctx.moveTo(a.x, y(a.v));
      ctx.lineTo(b.x, y(b.v));
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.lineWidth = 1;

    if (iEnd === lastIdx) {
      ctx.fillStyle = series.color;
      ctx.beginPath();
      ctx.arc(x(lastIdx), y(model.total), 3, 0, Math.PI * 2);
      ctx.fill();
      if (model.open !== null) {
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
      }
    }
  }

  // Visible high / low markers (across shown curves, colored by owner).
  const markExtreme = (idx: number, value: number, isHi: boolean, color: string) => {
    const cx = x(idx);
    const cy = y(value);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
    ctx.fill();
    const label = fmtEquitySigned(value);
    const w = ctx.measureText(label).width;
    const lx = Math.min(plotW - w - 2, Math.max(2, cx - w / 2));
    const ly = isHi ? Math.max(8, cy - 10) : Math.min(plotH - 8, cy + 10);
    ctx.fillText(label, lx, ly);
  };
  if (hiVal !== loVal) {
    markExtreme(hiIdx, hiVal, true, hiColor);
    markExtreme(loIdx, loVal, false, loColor);
  }

  // Current cumulative value tags on the right axis, one per shown curve
  // in its color, only when inside the visible value range (the header
  // always shows them); nudged apart when they would overlap.
  const tags = models
    .filter(({ model }) => model.total >= vMin && model.total <= vMax)
    .map(({ series, model }) => ({
      color: series.color,
      total: model.total,
      tagY: Math.min(plotH - 9, Math.max(9, y(model.total))),
    }))
    .sort((a, b) => a.tagY - b.tagY);
  for (let i = 1; i < tags.length; i++) {
    const prev = tags[i - 1];
    const cur = tags[i];
    if (prev && cur && cur.tagY - prev.tagY < 19) {
      cur.tagY = Math.min(plotH - 9, prev.tagY + 19);
    }
  }
  for (const tag of tags) {
    ctx.fillStyle = tag.color;
    ctx.fillRect(plotW + 1, tag.tagY - 9, axisW - 2, 18);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(fmtEquitySigned(tag.total), plotW + 6, tag.tagY);
  }

  // Crosshair: same bar index as the main chart, one dot per curve.
  if (p.crosshair !== null && p.crosshair >= iStart && p.crosshair <= iEnd) {
    const cx = x(p.crosshair);
    ctx.strokeStyle = COLORS.crosshair;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const { series, model } of models) {
      const value = equityValueAt(model, p.crosshair);
      ctx.fillStyle = series.color;
      ctx.beginPath();
      ctx.arc(cx, y(value), 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#0d1117";
      ctx.stroke();
    }
  }
}
