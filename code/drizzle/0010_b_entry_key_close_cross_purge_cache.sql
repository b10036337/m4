DELETE FROM b_trade_points;
--> statement-breakpoint
DELETE FROM b_trade_coverage;
--> statement-breakpoint
DELETE FROM dashed_cross_checkpoint;
--> statement-breakpoint
ALTER TABLE b_trade_points ADD COLUMN key_close_price INTEGER NOT NULL DEFAULT 0;
