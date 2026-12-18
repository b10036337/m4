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
