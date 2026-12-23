CREATE TABLE IF NOT EXISTS tapd_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  tapd_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  module TEXT NOT NULL DEFAULT '未归类',
  stage TEXT NOT NULL DEFAULT '其他',
  status TEXT NOT NULL DEFAULT '',
  begin_date TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  effort TEXT,
  remain TEXT,
  progress TEXT,
  parent_id TEXT NOT NULL DEFAULT '',
  modified TEXT NOT NULL DEFAULT '',
  tapd_url TEXT NOT NULL DEFAULT '',
  raw_json TEXT NOT NULL DEFAULT '{}',
  synced_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(workspace_id, tapd_id)
);
CREATE INDEX IF NOT EXISTS idx_tapd_items_owner ON tapd_items(owner);
CREATE INDEX IF NOT EXISTS idx_tapd_items_module ON tapd_items(module);
CREATE INDEX IF NOT EXISTS idx_tapd_items_stage ON tapd_items(stage);
CREATE INDEX IF NOT EXISTS idx_tapd_items_dates ON tapd_items(begin_date, due_date);
CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  item_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  finished_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);
