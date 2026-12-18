# EXPORT — 還原說明

匯出時間（UTC）：2026-12-18T23:23:00.266061+00:00
來源 DB 快照：499,511,296 bytes，SHA256 `f6a4673536cb6633ddb8b2766abf2870528f024d02c70e159624928220c0b4ad`（快照本體未上傳）

## 資料表筆數（來源 DB）

- __drizzle_migrations: 30
- b_trade_coverage: 3,911
- b_trade_points: 6,017
- bars_1d: 3,911
- bars_1m: 3,086,896
- bars_5m: 626,899
- bars_60m: 52,312
- catalog: 4,798
- dashed_cross_checkpoint: 1
- strategy_tick_checkpoint: 1
- strategy_tick_trades: 1,472
- tick_cache: 3,911
- turtle_checkpoint: 0

tick_cache：3,911 日（2011-01-03 ～ 2026-12-17），
payload 合計 213,403,886 bytes。

## 本 repo 包含的 dump

__drizzle_migrations, b_trade_coverage, b_trade_points, bars_1d, bars_60m, catalog, dashed_cross_checkpoint, strategy_tick_checkpoint, strategy_tick_trades, tick_cache_meta, turtle_checkpoint（`data/<table>.sql.gz.b64`，tick_cache_meta 為 tick_cache 除 payload 外欄位）

## 還原步驟

1. 建空 DB 並套 schema：`sqlite3 app.db < data/schema.sql`
2. 還原各表：`base64 -d data/<table>.sql.gz.b64 | gunzip | sqlite3 app.db`
3. tick_cache payload 與 bars_1m/bars_5m 尚未上傳（見 README「尚未上傳」）；
   補齊後 tick 逐日檔為 `data/tick/YYYY-MM-DD.bin.b64`，base64 解碼即原 payload blob，
   以 `data/tick-manifest.json` 的 SHA256 逐日驗證；bars_1m 為
   `data/bars_1m.sql.gz.b64.part01..05` 依序串接後 base64 解碼。
4. 程式碼在 `code/`，即 Space 原始碼目錄結構（client/、server/、drizzle/）。

## 未包含

- tick_cache payload、bars_1m、bars_5m dump（通道大小限制，完整匯出包在本機 m4-export/）
- `node_modules/`、建置輸出（.space-build、client/dist-cvm）、audits/ 截圖
- `icon.webp`（二進位圖示，由 Space shell 管理）
- app.db 原始二進位檔
- 任何金鑰、token、排程設定
