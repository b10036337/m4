CREATE TABLE "__drizzle_migrations" (
			id SERIAL PRIMARY KEY,
			hash text NOT NULL,
			created_at numeric
		);
CREATE TABLE b_trade_coverage (
  day TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE b_trade_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_ts INTEGER NOT NULL,
  entry_day TEXT NOT NULL,
  entry_tick_idx INTEGER NOT NULL,
  entry_bucket_s INTEGER NOT NULL,
  entry_price INTEGER NOT NULL,
  stop_price INTEGER NOT NULL,
  level INTEGER NOT NULL,
  exit_ts INTEGER,
  exit_day TEXT,
  exit_bucket_s INTEGER,
  exit_price INTEGER,
  exit_reason TEXT,
  gross INTEGER
, key_close_price INTEGER NOT NULL DEFAULT 0, max_profit integer);
CREATE TABLE bars_1d (
  s INTEGER PRIMARY KEY,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  o INTEGER NOT NULL,
  h INTEGER NOT NULL,
  l INTEGER NOT NULL,
  c INTEGER NOT NULL,
  v INTEGER NOT NULL
);
CREATE TABLE bars_1m (
  s INTEGER PRIMARY KEY,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  o INTEGER NOT NULL,
  h INTEGER NOT NULL,
  l INTEGER NOT NULL,
  c INTEGER NOT NULL,
  v INTEGER NOT NULL
);
CREATE TABLE bars_5m (
  s INTEGER PRIMARY KEY,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  o INTEGER NOT NULL,
  h INTEGER NOT NULL,
  l INTEGER NOT NULL,
  c INTEGER NOT NULL,
  v INTEGER NOT NULL
);
CREATE TABLE bars_60m (
  s INTEGER PRIMARY KEY,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  o INTEGER NOT NULL,
  h INTEGER NOT NULL,
  l INTEGER NOT NULL,
  c INTEGER NOT NULL,
  v INTEGER NOT NULL
);
CREATE TABLE catalog (
  date TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  contract TEXT,
  ticks INTEGER NOT NULL DEFAULT 0,
  bars_1m INTEGER NOT NULL DEFAULT 0,
  volume INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE dashed_cross_checkpoint (
  id INTEGER PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE sqlite_sequence(name,seq);
CREATE TABLE strategy_tick_checkpoint (
  id INTEGER PRIMARY KEY,
  last_day TEXT,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE strategy_tick_trades (
  variant INTEGER NOT NULL,
  masked INTEGER NOT NULL,
  trade_no INTEGER NOT NULL,
  entry_ts INTEGER NOT NULL,
  entry_day TEXT NOT NULL,
  entry_price INTEGER NOT NULL,
  entry_bucket_s INTEGER NOT NULL,
  entry_threshold REAL NOT NULL,
  side TEXT NOT NULL,
  exit_ts INTEGER,
  exit_day TEXT,
  exit_price INTEGER,
  exit_bucket_s INTEGER,
  exit_threshold REAL,
  exit_reason TEXT, entry_er REAL, entry_chop REAL, entry_overlap REAL,
  PRIMARY KEY (variant, masked, trade_no)
);
CREATE TABLE `tick_cache` (
	`date` text PRIMARY KEY NOT NULL,
	`contract` text NOT NULL,
	`ticks` integer NOT NULL,
	`volume` integer NOT NULL,
	`codec` integer NOT NULL,
	`payload` blob NOT NULL,
	`bytes` integer NOT NULL,
	`first_ts` integer NOT NULL,
	`last_ts` integer NOT NULL,
	`first_price` integer NOT NULL,
	`last_price` integer NOT NULL,
	`open` integer NOT NULL,
	`high` integer NOT NULL,
	`low` integer NOT NULL,
	`close` integer NOT NULL,
	`source` text NOT NULL,
	`updated_at` integer DEFAULT 0 NOT NULL
);
CREATE TABLE turtle_checkpoint (
  id INTEGER PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX b_trade_points_entry_bucket_idx ON b_trade_points (entry_bucket_s);
CREATE UNIQUE INDEX b_trade_points_entry_day_tick_idx ON b_trade_points (entry_day, entry_tick_idx);
CREATE INDEX b_trade_points_exit_bucket_idx ON b_trade_points (exit_bucket_s);
CREATE INDEX bars_1d_day ON bars_1d (trading_day);
CREATE INDEX bars_1m_day ON bars_1m (trading_day);
CREATE INDEX bars_5m_day ON bars_5m (trading_day);
CREATE INDEX bars_60m_day ON bars_60m (trading_day);
