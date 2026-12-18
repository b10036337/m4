import { blob, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// One row per Daily_YYYY_MM_DD.zip found in the public TaifexRPT Drive folder,
// keyed by the filename (trading) date. status: pending | imported | fake | failed.
export const catalog = sqliteTable("catalog", {
  date: text("date").primaryKey(),
  fileId: text("file_id").notNull(),
  status: text("status", { enum: ["pending", "imported", "fake", "failed"] })
    .notNull()
    .default("pending"),
  contract: text("contract"),
  ticks: integer("ticks").notNull().default(0),
  bars1m: integer("bars_1m").notNull().default(0),
  volume: integer("volume").notNull().default(0),
  error: text("error"),
  updatedAt: integer("updated_at").notNull().default(0),
});

// Aggregated TX near-month bars. s = epochDay(trading_day) * 1140 + session
// minute offset (night 0-839, day 840-1139); 1140 is divisible by 5 and 60 so
// 5m/60m buckets stay session-aligned. ts = epoch ms of the bar's actual
// calendar start (Asia/Taipei wall clock). Prices are index points (integers).
function barTable(name: string) {
  return sqliteTable(name, {
    s: integer("s").primaryKey(),
    tradingDay: text("trading_day").notNull(),
    ts: integer("ts").notNull(),
    contract: text("contract").notNull(),
    o: integer("o").notNull(),
    h: integer("h").notNull(),
    l: integer("l").notNull(),
    c: integer("c").notNull(),
    v: integer("v").notNull(),
  });
}

export const bars1m = barTable("bars_1m");
export const bars5m = barTable("bars_5m");
export const bars60m = barTable("bars_60m");
export const bars1d = barTable("bars_1d");

// Precomputed tick-by-tick strategy trades for live daily mode: five
// combinations simulated server-side over every imported trading
// day's ticks against fixed daily thresholds (MAX/MIN = max/min of
// the means of the last 4/9/19 completed daily closes, close = that
// day's last near-month tick price, known before the day starts;
// strategy 1 state-triggered, strategy 2 crossing-triggered with
// previous/current tick compared to the same fixed threshold), so
// live markers/list/stats are real-tick-judged （站上/跌破以 TICK
// 判定） instead of a bar-close simulation. entry/exit_threshold
// store the fixed threshold in effect on that trading day.
// masked codes: 0 = no mask, 1 = ER mask (variant 1/2,
// long only, entries allowed only when the previous trading day's
// daily ER20 > 0.2, stored per trade in entry_er), 2 = combo mask
// （策略二 only: previous day's ER20 > 0.2 AND CHOP14 < 50 AND 5-bar
// overlap < 0.6, stored in entry_er/entry_chop/entry_overlap),
// 3 = 策略一+ER+停損300 (same ER gate as code 1 variant 1, plus a
// fixed stop: holding tick <= entry_price - 300 exits, whichever of
// the stop and tick < MIN comes first; exit_reason "stopLoss" with
// exit_threshold = entry_price - 300). Other exits follow the plain
// variant rules. trade_no is the simulator's
// trade id within its combination; the open trade's row has null exit
// fields until it closes.
export const strategyTickTrades = sqliteTable(
  "strategy_tick_trades",
  {
    variant: integer("variant").notNull(),
    masked: integer("masked").notNull(),
    tradeNo: integer("trade_no").notNull(),
    entryTs: integer("entry_ts").notNull(),
    entryDay: text("entry_day").notNull(),
    entryPrice: integer("entry_price").notNull(),
    entryBucketS: integer("entry_bucket_s").notNull(),
    entryThreshold: real("entry_threshold").notNull(),
    side: text("side", { enum: ["long", "short"] }).notNull(),
    // ER-masked trades only: previous trading day's daily ER20 at entry
    // (always > 0.2); null for the unmasked combinations.
    entryEr: real("entry_er"),
    // Combo-masked （策略二 ER+CHOP+重疊） trades only: previous trading
    // day's daily CHOP14 (always < 50) and overlap rate (always < 0.6)
    // at entry; null for every other combination.
    entryChop: real("entry_chop"),
    entryOverlap: real("entry_overlap"),
    exitTs: integer("exit_ts"),
    exitDay: text("exit_day"),
    exitPrice: integer("exit_price"),
    exitBucketS: integer("exit_bucket_s"),
    exitThreshold: real("exit_threshold"),
    exitReason: text("exit_reason", { enum: ["signal", "stopLoss"] }),
  },
  (t) => [primaryKey({ columns: [t.variant, t.masked, t.tradeNo] })],
);

// Resumable precompute checkpoint (single row, id = 1): the last trading
// day fully simulated and the simulators' serialized state after it
// (state_json carries a format version; a stale version clears all
// six combinations and reruns from the first trading day), so
// chunked precompute calls continue exactly where they stopped and
// new trading days append without recomputing history. state_json
// also carries the 全期回測對照 panel pass (16 rows across
// 日K/60K/5K, own lastDay, closed-trade statistics net of 2 pts/side)
// fed by the same tick stream.
export const strategyTickCheckpoint = sqliteTable("strategy_tick_checkpoint", {
  id: integer("id").primaryKey(),
  lastDay: text("last_day"),
  stateJson: text("state_json").notNull(),
  updatedAt: integer("updated_at").notNull().default(0),
});

// B組交易點 (prev60WickTop key-bar variant, entry corrected
// 2026-12-17, key bar also requires close > open, since
// 2026-12-18 the signal is only accepted when the previous 60m
// bar's close < the low of the 60m bar before it and the
// distance （前前60K最低價 − 前60K收盤價） exceeds the previous
// bar's lower-wick length min（前60K開，收）− 前60K低， relative
// to the key bar's 60m bucket), take-profit
// changed 2026-12-17 to profit giveback: a 5m key bar crosses up
// through the previous completed 60m bar's lower-wick top
// min(open, close) intraday, closes above it, and closes above its
// own open; confirmation arms a pending signal, entry is the first
// tick from the next bar on crossing up through the key bar's close
// price (key_close_price), a tick at/below the key bar's full low
// before entry cancels, stop initially the low of the most
// recent confirmed bottom fractal （底分型， chart fractal
// definition incl. overlap merge, on the continuous completed
// 5m sequence) before the entry-trigger tick's bar when that
// low is at/below the entry price (changed 2026-12-18,
// replacing the previous 5m bar's low; changed 2026-12-19: a
// fractal low strictly above the entry price uses the key
// bar's full low instead, equality keeps the fractal low; key
// bar low fallback when no bottom fractal has confirmed yet;
// never above the entry price), raised to the entry price itself
// (breakeven, changed
// 2026-12-18 replacing the +300 raise to entry + 100) once a
// holding tick's profit reaches +100 (tick >= entry price + 100,
// when higher; never lowered),
// take-profit = ladder giveback (changed 2026-12-18, replacing
// the single +300 / shrink-to-70% rule): once the maximum tick
// profit since entry (highest tick - entry price) reaches +200,
// a tick whose profit shrinks to <= the retained fraction for
// the maximum's tier exits (maximum >= 600 keeps 90%, >= 400
// keeps 70%, >= 200 keeps 50%) — dashedcross.ts), simulated
// tick by tick in
// original file row order with the same download/parse pipeline as
// the strategy precompute, for drawing entry/exit markers on the 5m
// chart. Because an unknown pre-segment position can stay open
// through any bounded warm-up under the giveback rule, trades are
// computed by the full-history stream from the first trading day
// forward (runDashedCrossBacktest writes coverage + trades per
// day, chunked and resumable) and cached here; the chart only ever
// queries the visible bucket range, and a range the stream has not
// reached yet advances the stream instead of approximating from a
// warm-up. A trade is identified by (entry_day, entry_tick_idx) —
// the entry tick's index in its day's tick stream. Exit fields are
// null while open and fill in when a later segment extends past
// the exit. exit_reason: "stop" | "takeProfitGiveback" |
// "daySessionEnd" | "nightSessionEnd" (session-end forced close,
// 2026-12-18: still holding at night 05:00 / day 13:30 exits at
// that session's last tick, day = last tick before 13:30; after
// 13:30 the rest of the day session arms no signal and takes no
// entry until the next session, pending signals keep across
// sessions). stop_price is the current (open) / final (closed)
// stop, updated when the +100 raise lifts it to the entry price.
// max_profit （出場前最高獲利/浮盈， migration 0026) is the maximum
// tick profit while holding (highest holding tick price - entry
// price, entry tick included so >= 0; the same maxProfit the
// ladder giveback take-profit tracks, so takeProfitGiveback
// rows are always >= 200), current while open / final once
// closed. Rows
// written before 0026 have max_profit null until the background
// backfill recomputes them from the tick cache (per exit day:
// resume the B simulator from the previous day's b_trade_coverage
// checkpoint, replay that day's cached ticks, verify the simulated
// trade matches the stored row, update max_profit only — the trade
// itself is never rewritten).
// Migration 0025 purged the previous-definition cache
// (initial stop entry - 300) so rows never mix; migration 0027
// purged the +300-raise-to-entry+100 cache for the +100
// breakeven raise; migration 0028 purged the single-tier
// giveback cache for the ladder giveback; migration 0029
// purged the previous-5m-bar-low initial-stop cache for the
// bottom-fractal-low initial stop; migration 0030 purged that
// cache for the key-bar-low initial stop when the fractal low
// is above the entry price.
export const bTradePoints = sqliteTable(
  "b_trade_points",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    entryTs: integer("entry_ts").notNull(),
    entryDay: text("entry_day").notNull(),
    entryTickIdx: integer("entry_tick_idx").notNull(),
    entryBucketS: integer("entry_bucket_s").notNull(),
    entryPrice: integer("entry_price").notNull(),
    stopPrice: integer("stop_price").notNull(),
    level: integer("level").notNull(),
    keyClosePrice: integer("key_close_price").notNull().default(0),
    exitTs: integer("exit_ts"),
    exitDay: text("exit_day"),
    exitBucketS: integer("exit_bucket_s"),
    exitPrice: integer("exit_price"),
    exitReason: text("exit_reason", {
      enum: ["stop", "takeProfitGiveback", "daySessionEnd", "nightSessionEnd"],
    }),
    gross: integer("gross"),
    maxProfit: integer("max_profit"),
  },
  (t) => [
    uniqueIndex("b_trade_points_entry_day_tick_idx").on(t.entryDay, t.entryTickIdx),
    index("b_trade_points_entry_bucket_idx").on(t.entryBucketS),
    index("b_trade_points_exit_bucket_idx").on(t.exitBucketS),
  ],
);

// Trading days whose B trades above are exact (computed by the
// full-history stream from the first trading day, or resumed from
// the previous covered day's checkpoint), with the simulator state
// after that day's last tick so extending into newer days resumes
// exactly.
export const bTradeCoverage = sqliteTable("b_trade_coverage", {
  day: text("day").primaryKey(),
  stateJson: text("state_json").notNull(),
  updatedAt: integer("updated_at").notNull().default(0),
});

// Durable checkpoint for the prev-60m dashed-cross backtest
// (runPrev60DashedCrossBacktest, single row id = 1): the A/B
// simulators' serialized state after the last fully processed
// trading day, so chunked full-history runs survive server restarts
// and new trading days append without recomputing history. The
// checkpoint JSON carries its own format version; a stale version
// is ignored and the run starts over.
export const dashedCrossCheckpoint = sqliteTable("dashed_cross_checkpoint", {
  id: integer("id").primaryKey(),
  stateJson: text("state_json").notNull(),
  updatedAt: integer("updated_at").notNull().default(0),
});

// Durable checkpoint for the Turtle Donchian+CCI two-variant backtest
// (runTurtleBacktest, single row id = 1): both simulators' serialized
// state after the last fully processed trading day, so chunked
// full-history runs survive server restarts and new trading days
// append without recomputing history. Read-only analysis; the
// checkpoint JSON carries its own format version and a stale version
// is ignored (run starts over).
export const turtleCheckpoint = sqliteTable("turtle_checkpoint", {
  id: integer("id").primaryKey(),
  stateJson: text("state_json").notNull(),
  updatedAt: integer("updated_at").notNull().default(0),
});

// Persistent TX near-month tick cache （使用者規定 2026-12-18「不要重新
// 下載，存起來」只存台指期 TX 近月，不存其他商品/遠月/價差；「個別檔案
// 分日期儲存不要併成一個」): exactly one row per trading day — each
// row is that date's own independent compressed file/record
// (canonical name `YYYY-MM-DD.bin`, tickCacheFileName in
// tickcache.ts), never merged into a yearly or full-history blob,
// here or in any future GitHub export (one date = one file). The row
// holds that day's TX near-month ticks (smallest
// plain expiry >= trading month, spread rows excluded, original file
// row order, night session attributed to the trading day — exactly
// the parseRpt extraction) in the lossless compressed codec of
// server/src/tickcache.ts (codec 1 = deflate-raw columnar varints:
// centisecond time deltas, price deltas, quantities; ~0.74-0.95
// bytes/tick measured, full history 297.4M ticks ~260-290MB).
// Single pipeline: import/backfill/B追算/strategy precompute/
// backtests/getDayTicks all read through loadDayCached — cache hit
// decodes locally, miss downloads the raw Daily zip once, extracts,
// verifies (tick count/first/last/OHLC/volume + full round-trip),
// stores, and that day is never downloaded again. Meta columns
// (ticks/volume/first/last/OHLC) let every cache read verify the
// decoded day without trusting the payload. If the extraction
// caliber ever changes, purge this table by migration (like the B
// trade cache) so rows never mix calibers.
export const tickCache = sqliteTable("tick_cache", {
  date: text("date").primaryKey(),
  contract: text("contract").notNull(),
  ticks: integer("ticks").notNull(),
  volume: integer("volume").notNull(),
  codec: integer("codec").notNull(),
  payload: blob("payload", { mode: "buffer" }).notNull(),
  bytes: integer("bytes").notNull(),
  firstTs: integer("first_ts").notNull(),
  lastTs: integer("last_ts").notNull(),
  firstPrice: integer("first_price").notNull(),
  lastPrice: integer("last_price").notNull(),
  open: integer("open").notNull(),
  high: integer("high").notNull(),
  low: integer("low").notNull(),
  close: integer("close").notNull(),
  // Where the raw file came from on the one download: drive | taifex.
  source: text("source", { enum: ["drive", "taifex"] }).notNull(),
  updatedAt: integer("updated_at").notNull().default(0),
});
