import { describe, expect, test } from "bun:test";
import {
  TICK_CACHE_FILE_NAME_PATTERN,
  decodeTickColumnsRaw,
  decodeTickDay,
  encodeTickColumnsRaw,
  encodeTickDay,
  tickCacheFileName,
  tickDayMeta,
  verifyTickColumns,
  verifyTickMeta,
  type TickColumns,
} from "./tickcache";

// Deterministic pseudo-random day resembling a real TX session:
// centisecond times, small price steps, mostly 1-lot quantities.
function syntheticDay(n: number, seed = 42): TickColumns {
  let s = seed;
  const rand = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
  const tickTs: number[] = [];
  const tickP: number[] = [];
  const tickQ: number[] = [];
  let ts = Date.UTC(2026, 11, 16, 7, 0, 0); // 15:00 Taipei night open
  let price = 36896;
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      const r = rand();
      ts += r < 0.7 ? 0 : r < 0.9 ? 1000 : Math.floor(rand() * 50) * 10;
      price += Math.floor(rand() * 5) - 2;
    }
    tickTs.push(ts);
    tickP.push(price);
    tickQ.push(rand() < 0.85 ? 1 : 1 + Math.floor(rand() * 40));
  }
  return { tickTs, tickP, tickQ };
}

describe("tick cache codec", () => {
  test("raw varint round-trip is lossless (order/time/price/qty)", () => {
    const cols = syntheticDay(5000);
    const decoded = decodeTickColumnsRaw(encodeTickColumnsRaw(cols));
    expect(verifyTickColumns(cols, decoded)).toEqual([]);
    expect(decoded).toEqual(cols);
  });

  test("deflated round-trip is lossless and compresses", async () => {
    const cols = syntheticDay(79629);
    const payload = await encodeTickDay(cols);
    const decoded = await decodeTickDay(payload);
    expect(verifyTickColumns(cols, decoded)).toEqual([]);
    // Real 2026-12-17 measured 0.95B/tick; synthetic must be in the
    // same ballpark, far below the ~3.1B/tick raw varint form.
    expect(payload.length / cols.tickTs.length).toBeLessThan(1.6);
    expect(payload.length).toBeLessThan(encodeTickColumnsRaw(cols).length / 2);
  });

  test("single tick and out-of-order rows survive", async () => {
    const one: TickColumns = { tickTs: [1797404400000], tickP: [36896], tickQ: [31] };
    expect(await decodeTickDay(await encodeTickDay(one))).toEqual(one);
    const shuffled: TickColumns = {
      tickTs: [1000, 3000, 2000, 2000, 9000],
      tickP: [100, 101, 99, 99, 105],
      tickQ: [1, 2, 3, 1, 50],
    };
    expect(await decodeTickDay(await encodeTickDay(shuffled))).toEqual(shuffled);
  });

  test("meta verification catches count/OHLC/first-last mismatch", async () => {
    const cols = syntheticDay(100);
    const meta = tickDayMeta(cols);
    expect(meta.ticks).toBe(100);
    expect(meta.open).toBe(cols.tickP[0] ?? -1);
    expect(meta.close).toBe(cols.tickP[99] ?? -1);
    expect(meta.high).toBe(Math.max(...cols.tickP));
    expect(meta.low).toBe(Math.min(...cols.tickP));
    expect(verifyTickMeta(meta, cols)).toEqual([]);
    const tampered = { ...cols, tickP: [...cols.tickP] };
    tampered.tickP[50] = (tampered.tickP[50] ?? 0) + 500;
    expect(verifyTickMeta(meta, tampered).length).toBeGreaterThan(0);
    expect(verifyTickColumns(cols, tampered).length).toBeGreaterThan(0);
  });

  test("per-day storage: one independent YYYY-MM-DD.bin per trading day, never merged", async () => {
    // Canonical naming: one date = one file.
    expect(TICK_CACHE_FILE_NAME_PATTERN).toBe("YYYY-MM-DD.bin");
    expect(tickCacheFileName("2026-12-17")).toBe("2026-12-17.bin");
    expect(tickCacheFileName("2011-01-03")).toBe("2011-01-03.bin");
    expect(() => tickCacheFileName("2026")).toThrow(/invalid trading day/);
    expect(() => tickCacheFileName("2026-12")).toThrow(/invalid trading day/);
    // Each day encodes/decodes as a standalone payload: two days'
    // files are independent (neither needs the other, contents do
    // not bleed across dates).
    const dayA = syntheticDay(2000, 7);
    const dayB = syntheticDay(3000, 99);
    const fileA = await encodeTickDay(dayA);
    const fileB = await encodeTickDay(dayB);
    expect(await decodeTickDay(fileA)).toEqual(dayA);
    expect(await decodeTickDay(fileB)).toEqual(dayB);
    expect(fileA).not.toEqual(fileB);
  });

  test("rejects non-centisecond deltas and truncated payloads", async () => {
    expect(() =>
      encodeTickColumnsRaw({ tickTs: [1000, 1005], tickP: [1, 1], tickQ: [1, 1] }),
    ).toThrow(/multiple of 10ms/);
    const payload = await encodeTickDay(syntheticDay(100));
    await expect(decodeTickDay(payload.subarray(0, payload.length - 3))).rejects.toThrow();
    const raw = encodeTickColumnsRaw(syntheticDay(10));
    expect(() => decodeTickColumnsRaw(raw.subarray(0, raw.length - 1))).toThrow();
    expect(() =>
      decodeTickColumnsRaw(Uint8Array.from([...raw, 0])),
    ).toThrow(/trailing/);
  });
});
