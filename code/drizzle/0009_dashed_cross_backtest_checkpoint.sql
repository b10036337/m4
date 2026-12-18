CREATE TABLE dashed_cross_checkpoint (
  id INTEGER PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
