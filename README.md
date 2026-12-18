# 台指期 Tradovate 看盤介面 m3 — 備份（m4）

匯出時間（UTC）：2026-12-18T23:23:00.266061+00:00
來源 Space slug：`tai-zhi-qi-tradovate-kan-pan-jie-mian-m3`
資料範圍：2011-01-03 ～ 2026-12-17，3,911 個交易日，tick 共 297,408,820 筆。

## 本 repo 目前包含

- `code/` — 介面原始碼（client/src、server/src、drizzle migrations、package.json、bun.lock、space.json、DATA-PLAN 等）
- `data/schema.sql` — 資料庫 schema（全部 table/index）
- `data/manifest.json` — 各表筆數、dump 清單、DB 快照 SHA256
- `data/<table>.sql.gz.b64` — 下列表的資料 dump（SQL INSERT → gzip → base64）：
  __drizzle_migrations, b_trade_coverage, b_trade_points, bars_1d, bars_60m, catalog, dashed_cross_checkpoint, strategy_tick_checkpoint, strategy_tick_trades, tick_cache_meta, turtle_checkpoint
- `data/tick-manifest.json` — tick_cache 逐日清單（日期、bytes、SHA256），共 3,911 日
- `SHA256SUMS` — 本 repo 內檔案的 SHA256（不含自身）
- `EXPORT.md` — 還原步驟與未包含項目

## 尚未上傳（通道限制）

tick_cache 逐日 payload（213,403,886 bytes，base64 後約 284MB）、
bars_1m dump（base64 約 51.6MB）、bars_5m dump（base64 約 12.3MB）因 GitHub connector
單次請求大小上限（實測 7.3MiB 回 HTTP 413）未上傳；完整匯出包保留在本機
`~/workspace/taifex/m4-export/`。在 m4 加上 deploy key 後可用 SSH git push 一次補齊
（比照 m2 做法），或分批上傳。bars_1m/bars_5m 可由 tick 重算，tick 逐日 SHA256 已在
`data/tick-manifest.json` 保存可驗證完整性。

還原方式見 EXPORT.md。
