CREATE TABLE b_trade_points (
  entry_ts INTEGER PRIMARY KEY,
  entry_day TEXT NOT NULL,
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
);
--> statement-breakpoint
CREATE INDEX b_trade_points_entry_bucket_idx ON b_trade_points (entry_bucket_s);
--> statement-breakpoint
CREATE INDEX b_trade_points_exit_bucket_idx ON b_trade_points (exit_bucket_s);
--> statement-breakpoint
CREATE TABLE b_trade_coverage (
  day TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
