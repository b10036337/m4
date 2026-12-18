// Persistent TX near-month tick cache codec (使用者規定 2026-12-18:
// 「不要重新下載，存起來」只存台指期 TX 近月，不存其他商品/遠月/價差；
// 「個別檔案分日期儲存不要併成一個」).
//
// Storage unit is ONE trading day, always separate: each day is its
// own independent compressed payload/record keyed by its date
// (tick_cache primary key `date`, canonical file name
// `YYYY-MM-DD.bin` — see tickCacheFileName below). Days are never
// merged into a yearly or full-history blob, in the DB or in any
// future GitHub export (one date = one file there too).
//
// Single pipeline for every tick use (import, backfill, B追算，
// strategy precompute, backtests, getDayTicks replay): download the
// raw Daily_YYYY_MM_DD.zip once -> extract TX near-month ticks in
// original file row order (parseRpt in actions.ts: smallest plain
// expiry >= trading month, spread rows excluded, night session
// attributed to the trading day) -> encode here -> store as that
// date's own tick_cache record. Every later use decodes that date's
// record from the cache; a cached trading day is never downloaded
// again.
//
// Format v1 (lossless: original row order, exact tick time to the
// centisecond, price, quantity):
//   payload = deflate-raw(columnar varints)
//   header:  count, t0 (epoch ms of first tick), first price
//   column 1: zigzag varint of (ts[i]-ts[i-1])/10 ms — tick times
//             are whole seconds plus centiseconds, so deltas are
//             always a multiple of 10ms; zigzag keeps even a
//             hypothetical out-of-order row lossless.
//   column 2: zigzag varint of price[i]-price[i-1]
//   column 3: varint of quantity[i] ((B+S)/2, same as bar volume)
// Columnar layout deflates far better than interleaved rows
// (measured 2026-12-17, 79,629 ticks: 249,938B varint -> ~75.8KB
// deflate, 0.95B/tick; 2011-01-03, 30,068 ticks: ~22.2KB,
// 0.74B/tick). Full history 297.4M ticks estimates ~260-290MB,
// ~65-75KB per trading day average.

export const TICK_CACHE_CODEC = 1;

/**
 * Canonical per-day file name for one trading day's compressed tick
 * payload: `YYYY-MM-DD.bin` (e.g. `2026-12-17.bin`). This is the
 * naming for the individual per-date record in tick_cache and for
 * any future GitHub export — one trading day per file, never merged
 * into a yearly/full-history file.
 */
export const TICK_CACHE_FILE_NAME_PATTERN = "YYYY-MM-DD.bin";

export function tickCacheFileName(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`tick cache file name: invalid trading day ${date}`);
  }
  return `${date}.bin`;
}

export interface TickColumns {
  tickTs: number[];
  tickP: number[];
  tickQ: number[];
}

export interface TickDayMeta {
  ticks: number;
  volume: number;
  firstTs: number;
  lastTs: number;
  firstPrice: number;
  lastPrice: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export function tickDayMeta(cols: TickColumns): TickDayMeta {
  const { tickTs, tickP, tickQ } = cols;
  let volume = 0;
  let high = -Infinity;
  let low = Infinity;
  for (let i = 0; i < tickP.length; i++) {
    const p = tickP[i] ?? 0;
    if (p > high) high = p;
    if (p < low) low = p;
    volume += tickQ[i] ?? 0;
  }
  return {
    ticks: tickTs.length,
    volume,
    firstTs: tickTs[0] ?? 0,
    lastTs: tickTs[tickTs.length - 1] ?? 0,
    firstPrice: tickP[0] ?? 0,
    lastPrice: tickP[tickP.length - 1] ?? 0,
    open: tickP[0] ?? 0,
    high: tickP.length ? high : 0,
    low: tickP.length ? low : 0,
    close: tickP[tickP.length - 1] ?? 0,
  };
}

function pushVarint(out: number[], value: number): void {
  let v = value;
  // Values stay well below 2^53 (epoch ms ~1.8e12); use arithmetic
  // instead of bitwise ops, which truncate to 32 bits.
  while (v >= 0x80) {
    out.push((v % 0x80) + 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
}

function zigzag(n: number): number {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

function unzigzag(v: number): number {
  return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
}

export function encodeTickColumnsRaw(cols: TickColumns): Uint8Array {
  const { tickTs, tickP, tickQ } = cols;
  const n = tickTs.length;
  if (tickP.length !== n || tickQ.length !== n) {
    throw new Error("tick cache encode: column length mismatch");
  }
  if (n === 0) throw new Error("tick cache encode: no ticks");
  const out: number[] = [];
  pushVarint(out, n);
  pushVarint(out, tickTs[0] ?? 0);
  pushVarint(out, tickP[0] ?? 0);
  for (let i = 1; i < n; i++) {
    const dt = (tickTs[i] ?? 0) - (tickTs[i - 1] ?? 0);
    if (dt % 10 !== 0) {
      throw new Error(`tick cache encode: tick time delta ${dt}ms not a multiple of 10ms`);
    }
    pushVarint(out, zigzag(dt / 10));
  }
  for (let i = 1; i < n; i++) {
    pushVarint(out, zigzag((tickP[i] ?? 0) - (tickP[i - 1] ?? 0)));
  }
  for (let i = 0; i < n; i++) {
    const q = tickQ[i] ?? 0;
    if (!Number.isInteger(q) || q <= 0) {
      throw new Error(`tick cache encode: invalid quantity ${q}`);
    }
    pushVarint(out, q);
  }
  return Uint8Array.from(out);
}

export function decodeTickColumnsRaw(raw: Uint8Array): TickColumns {
  let pos = 0;
  const readVarint = (): number => {
    let value = 0;
    let shift = 1;
    for (;;) {
      const byte = raw[pos++];
      if (byte === undefined) throw new Error("tick cache decode: truncated payload");
      value += (byte % 0x80) * shift;
      if (byte < 0x80) return value;
      shift *= 0x80;
      if (shift > 2 ** 56) throw new Error("tick cache decode: varint too large");
    }
  };
  const n = readVarint();
  if (!Number.isInteger(n) || n <= 0 || n > 2_000_000) {
    throw new Error(`tick cache decode: implausible tick count ${n}`);
  }
  const tickTs = new Array<number>(n);
  const tickP = new Array<number>(n);
  const tickQ = new Array<number>(n);
  tickTs[0] = readVarint();
  tickP[0] = readVarint();
  for (let i = 1; i < n; i++) {
    tickTs[i] = (tickTs[i - 1] ?? 0) + unzigzag(readVarint()) * 10;
  }
  for (let i = 1; i < n; i++) {
    tickP[i] = (tickP[i - 1] ?? 0) + unzigzag(readVarint());
  }
  for (let i = 0; i < n; i++) {
    tickQ[i] = readVarint();
  }
  if (pos !== raw.length) {
    throw new Error(`tick cache decode: ${raw.length - pos} trailing bytes`);
  }
  for (let i = 0; i < n; i++) {
    if ((tickP[i] ?? 0) <= 0 || (tickQ[i] ?? 0) <= 0) {
      throw new Error("tick cache decode: non-positive price/quantity");
    }
  }
  return { tickTs, tickP, tickQ };
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  void writer.write(bytes.slice()).catch(() => undefined);
  void writer.close().catch(() => undefined);
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  void writer.write(bytes.slice()).catch(() => undefined);
  void writer.close().catch(() => undefined);
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

export async function encodeTickDay(cols: TickColumns): Promise<Uint8Array> {
  return deflateRaw(encodeTickColumnsRaw(cols));
}

export async function decodeTickDay(payload: Uint8Array): Promise<TickColumns> {
  return decodeTickColumnsRaw(await inflateRaw(payload));
}

/**
 * Lossless verification: decoded columns must reproduce the source
 * exactly — tick count, first/last tick (time/price), OHLC, volume,
 * and every individual tick in original row order. Returns a list of
 * mismatches (empty = exact).
 */
export function verifyTickColumns(
  expected: TickColumns,
  actual: TickColumns,
): string[] {
  const problems: string[] = [];
  const e = tickDayMeta(expected);
  const a = tickDayMeta(actual);
  const check = (label: string, ev: number, av: number) => {
    if (ev !== av) problems.push(`${label}: expected ${ev}, got ${av}`);
  };
  check("tick count", e.ticks, a.ticks);
  check("volume", e.volume, a.volume);
  check("first tick time", e.firstTs, a.firstTs);
  check("last tick time", e.lastTs, a.lastTs);
  check("first price", e.firstPrice, a.firstPrice);
  check("last price", e.lastPrice, a.lastPrice);
  check("open", e.open, a.open);
  check("high", e.high, a.high);
  check("low", e.low, a.low);
  check("close", e.close, a.close);
  if (problems.length === 0) {
    for (let i = 0; i < e.ticks; i++) {
      if (
        expected.tickTs[i] !== actual.tickTs[i] ||
        expected.tickP[i] !== actual.tickP[i] ||
        expected.tickQ[i] !== actual.tickQ[i]
      ) {
        problems.push(`tick ${i} differs`);
        break;
      }
    }
  }
  return problems;
}

/** Verify decoded columns against stored day metadata (cache read path). */
export function verifyTickMeta(meta: TickDayMeta, actual: TickColumns): string[] {
  const a = tickDayMeta(actual);
  const problems: string[] = [];
  const check = (label: string, ev: number, av: number) => {
    if (ev !== av) problems.push(`${label}: stored ${ev}, decoded ${av}`);
  };
  check("tick count", meta.ticks, a.ticks);
  check("volume", meta.volume, a.volume);
  check("first tick time", meta.firstTs, a.firstTs);
  check("last tick time", meta.lastTs, a.lastTs);
  check("first price", meta.firstPrice, a.firstPrice);
  check("last price", meta.lastPrice, a.lastPrice);
  check("open", meta.open, a.open);
  check("high", meta.high, a.high);
  check("low", meta.low, a.low);
  check("close", meta.close, a.close);
  return problems;
}
