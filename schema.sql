-- D1 (SQLite) schema for O9ZqtLA- Polymarket weather trading bot
-- Apply via: wrangler d1 execute o9zqtla-trades --file schema.sql

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS polymarket_events (
  condition_id TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  description TEXT,
  token_ids TEXT NOT NULL,             -- JSON array of token IDs
  resolution_status TEXT NOT NULL DEFAULT 'unresolved',
  resolved_at TEXT,
  resolved_outcome TEXT
);

CREATE TABLE IF NOT EXISTS trade_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  condition_id TEXT NOT NULL,
  token_id TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  quantity REAL NOT NULL CHECK (quantity > 0),
  target_price_usdc REAL NOT NULL CHECK (target_price_usdc BETWEEN 0 AND 1),
  edge REAL NOT NULL,
  weather_probability REAL NOT NULL,
  market_price REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','filled','cancelled','expired')),
  FOREIGN KEY (condition_id) REFERENCES polymarket_events(condition_id)
);

CREATE INDEX IF NOT EXISTS idx_intents_condition ON trade_intents(condition_id);
CREATE INDEX IF NOT EXISTS idx_intents_created ON trade_intents(created_at);
CREATE INDEX IF NOT EXISTS idx_intents_status ON trade_intents(status);

CREATE TABLE IF NOT EXISTS actual_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id INTEGER NOT NULL,
  filled_shares REAL NOT NULL,
  actual_price_usdc REAL NOT NULL,
  fees_usdc REAL NOT NULL DEFAULT 0,
  fill_time TEXT NOT NULL DEFAULT (datetime('now')),
  is_dry_run INTEGER NOT NULL DEFAULT 1,  -- 1=dry run, 0=live
  outcome TEXT CHECK (outcome IN ('win','loss',NULL)),
  pl_usdc REAL,
  FOREIGN KEY (intent_id) REFERENCES trade_intents(id)
);

CREATE INDEX IF NOT EXISTS idx_trades_intent ON actual_trades(intent_id);
CREATE INDEX IF NOT EXISTS idx_trades_fill_time ON actual_trades(fill_time);

CREATE TABLE IF NOT EXISTS weather_event_data (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  condition_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('open-meteo','nws','ecmwf')),
  forecast_value REAL NOT NULL,
  probability REAL NOT NULL CHECK (probability BETWEEN 0 AND 1),
  snapshotted_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (condition_id) REFERENCES polymarket_events(condition_id)
);

CREATE INDEX IF NOT EXISTS idx_weather_condition ON weather_event_data(condition_id);
CREATE INDEX IF NOT EXISTS idx_weather_snapshot ON weather_event_data(snapshotted_at);

CREATE TABLE IF NOT EXISTS hot_path_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  condition_id TEXT,
  event_received_at TEXT NOT NULL,
  intent_written_at TEXT,
  order_attempted_at TEXT,
  order_confirmed_at TEXT,
  latency_ms_total REAL,
  step TEXT NOT NULL CHECK (step IN ('intent_only','order_placed','order_failed','edge_miss'))
);

CREATE INDEX IF NOT EXISTS idx_hotpath_received ON hot_path_log(event_received_at);
