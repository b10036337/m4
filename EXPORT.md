# EXPORT — 還原說明

匯出時間（UTC）：2026-12-19T05:54:55.858802+00:00
來源 DB 快照：508,682,240 bytes，SHA256 `32b317eabb4b1f88507b1522ac81c8c0673028020ce846a056a384729b92fe57`（快照本體未上傳，內容以 data/ 下 dump 形式保存）

## 資料表筆數

- __drizzle_migrations: 39
- b_trade_coverage: 3,912
- b_trade_points: 2,523
- bars_1d: 3,912
- bars_1m: 3,088,033
- bars_5m: 627,127
- bars_60m: 52,331
- catalog: 4,799
- dashed_cross_checkpoint: 1
- strategy_tick_checkpoint: 1
- strategy_tick_trades: 1,473
- tick_cache: 3,912
- turtle_checkpoint: 0

tick_cache：3,912 日（2011-01-03 ～ 2026-12-18），
payload 合計 213,485,946 bytes，逐日存於 data/tick/。

## 還原步驟

1. 建空 DB 並套 schema：`sqlite3 app.db < data/schema.sql`
2. 還原各表（bars_1m 先串接 part）：
   - 一般表：`base64 -d data/<table>.sql.gz.b64 | gunzip | sqlite3 app.db`
   - bars_1m：`cat data/bars_1m.sql.gz.b64.part* | base64 -d | gunzip | sqlite3 app.db`
3. tick_cache：先還原 meta（INSERT 不含 payload，payload 欄位 NOT NULL，
   需先以空 blob 佔位或改用下方腳本逐日 INSERT），再逐日把
   `data/tick/YYYY-MM-DD.bin.b64` base64 解碼寫回該日 payload。
   建議用 Python sqlite3 讀 tick_cache_meta 的 INSERT 值與逐日檔案組裝，
   寫入後以 data/tick-manifest.json 的 SHA256 逐日驗證。
4. 程式碼在 `code/`，即 Space 原始碼目錄結構（client/、server/、drizzle/）。

## 未包含

- `node_modules/`、建置輸出（.space-build、client/dist-cvm）、audits/ 截圖
- `icon.webp`（二進位圖示，由 Space shell 管理）
- app.db 原始二進位檔（內容已以 schema + dump + 逐日 tick 檔完整保存）
- 任何金鑰、token、排程設定
