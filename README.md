# 台指期 Tradovate 看盤介面 m3 — 完整備份（m4）

匯出時間（UTC）：2026-12-19T05:54:55.858802+00:00
來源 Space slug：`tai-zhi-qi-tradovate-kan-pan-jie-mian-m3`
資料範圍：2011-01-03 ～ 2026-12-18，3,912 個交易日，tick 共 297,494,883 筆。

## 內容

- `code/` — 介面原始碼（client/src、server/src、drizzle migrations、package.json、bun.lock、space.json、DATA-PLAN 等）
- `data/schema.sql` — 資料庫 schema（全部 table/index）
- `data/manifest.json` — 各表筆數、dump 清單、DB 快照 SHA256
- `data/<table>.sql.gz.b64` — 各表資料 dump（SQL INSERT → gzip → base64；bars_1m 分 part01～part05，依序串接）
- `data/tick/YYYY-MM-DD.bin.b64` — tick_cache 逐日 payload（TX 近月逐筆 tick 壓縮 blob 的 base64，一日一檔）
- `data/tick_cache_meta.sql.gz.b64` — tick_cache 除 payload 外的欄位
- `data/tick-manifest.json` — 每日 tick 檔 bytes 與 SHA256
- `SHA256SUMS` — 全部檔案 SHA256（不含自身）
- `EXPORT.md` — 還原步驟與未包含項目

還原方式見 EXPORT.md。
