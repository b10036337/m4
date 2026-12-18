# Data Plan

## Context provenance
- `https://github.com/b10036337/m2` / `載入這個` (verbatim user request; restore this repo into the artifact)
- `確認載入，還原程式碼與資料庫並註冊排程` (verbatim user reply settling the execution-risk ask; licenses copying/building repo code, restoring DB, registering schedules)
- README.md / EXPORT.md in repo (read as plain text): export of 台指期 Tradovate 看盤介面, slug tai-zhi-qi-tradovate-kan-pan-jie-mian, platformVersion 33; data from public Google Drive folder TaifexRPT (Daily_YYYY_MM_DD.zip tick files), aggregated to 日K/60分/5分/1分 bars in SQLite; coverage 2011-01-03～2026-12-11, 3,907 trading days; bars_1d 3,907 / bars_60m 52,236 / bars_5m 625,990 / bars_1m 3,082,363; strategy_tick_trades 1,472; checkpoint last_day 2026-12-11.
- Refresh triggers handed off (duplicated entries deduplicated): daily 07:56 Asia/Taipei importData incremental (only new trading days); every 10 minutes precomputeStrategyTicks resuming from checkpoint.

## Tested sources
### GitHub repo b10036337/m2 (user-supplied)
**Used by**: restore (code copy + DB restore, build-time only)
**Test command**: `git clone --depth 1 https://github.com/b10036337/m2 /tmp/m2 && find /tmp/m2/code -type f` 
**Sample output**: code/ 28 files (client/src App.tsx 3467 lines, chart.tsx 2395, server/src actions.ts 2245, indicators.ts, strategy.ts, schema.ts, drizzle 0001-0005, tests); data/ 17 base64 parts + manifest.json + schema.sql; package.json deps identical to scaffold (React 19.2.5, TanStack Query 5.100.10, Drizzle 0.45.2, Recharts 2.15.3, Zod 4.4.3, Tailwind 4.1.13) — no new packages needed.
**Processing**: copy code/ into artifact keeping own space.json/icon; concatenate data/database.sql.gz.b64.part01..17, base64-decode, verify SHA256 f0e4dc7c18f9e0d874fd1d124ca12699c4542fb374ecc7d701da72fbbe2d0ccf, gunzip | sqlite3 into app.db; verify bars_1d=3907, strategy_tick_trades=1472, checkpoint last_day=2026-12-11, integrity_check ok.

### Public Google Drive folder TaifexRPT (runtime, in restored actions.ts)
**Used by**: importData, getDayTicks, precomputeStrategyTicks
**Test command**: `grep -rhoE 'https://...' /tmp/m2/code/server/src/` — drive.google.com/embeddedfolderview, drive.usercontent.google.com/download, drive.google.com/uc; ROOT_FOLDER_ID 1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE (public, no credentials)
**Sample output**: per EXPORT.md/manifest.json catalog 4,794 (imported 3,907 / fake 886 / failed 1 / pending 0)
**Processing**: incremental only — catalog refresh scans current+previous year folders, imports pending new days and failed days after latest imported day; imported history never re-fetched; 2026-11-23 damaged file not auto-retried.

## Long-term data behavior
- **Refresh policy**: daily 07:56 Asia/Taipei importData {budgetMs:480000,maxFiles:5000,refreshCatalog:true} incremental; every 10m precomputeStrategyTicks from checkpoint.
- **Growth**: one trading day at a time; strategy precompute resumes from checkpoint, full rerun only on manual reset or strategy definition change.
- **Ordering**: bars keyed by s = epochDay(trading_day)*1140 + session minute offset (night session belongs to next trading day).
- **Time semantics**: Asia/Taipei trading days; night session attributed to next trading day.

## Rejected approaches
- **Tried**: rebuilding DB from Drive via importData full scan
  **Why rejected**: ~2.5GB / 20+ min and violates incremental-only preference; restored dump is exact and hash-verified.
