-- 0002：写入侧（步骤 3）
-- 订单按单据一行、到货追加式、修订留痕、草稿按 SKU 一行；批次号按「日 + 序号」发号。
-- 迁移只做加法：0001 已建的表不动。

CREATE TABLE IF NOT EXISTS order_drafts (
  workspace_id TEXT NOT NULL,
  sku_id       TEXT NOT NULL,
  entries_json TEXT NOT NULL,
  revision     INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL,
  updated_by   TEXT,
  PRIMARY KEY (workspace_id, sku_id)
);

CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  batch_id      TEXT NOT NULL,
  batch_code    TEXT,
  sku_id        TEXT NOT NULL,
  product       TEXT,
  color         TEXT,
  factory_id    TEXT,
  factory_name  TEXT,
  assignee      TEXT,
  quantity      REAL NOT NULL,
  quantity_mode TEXT,
  vat_count     INTEGER,
  kg_per_vat    REAL,
  note          TEXT,
  status        TEXT NOT NULL,
  submitted_at  TEXT NOT NULL,
  month         TEXT,
  cancelled_at  TEXT,
  updated_at    TEXT NOT NULL,
  updated_by    TEXT,
  revision      INTEGER NOT NULL DEFAULT 0,
  payload_json  TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_sku ON orders(workspace_id, sku_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_batch ON orders(workspace_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_orders_submitted ON orders(workspace_id, submitted_at);

CREATE TABLE IF NOT EXISTS order_receipts (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  qty         REAL NOT NULL,
  at          TEXT NOT NULL,
  by          TEXT,
  voided_at   TEXT,
  restored_at TEXT,
  note        TEXT
);
CREATE INDEX IF NOT EXISTS idx_receipts_order ON order_receipts(order_id);

CREATE TABLE IF NOT EXISTS order_revisions (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  at          TEXT NOT NULL,
  by          TEXT,
  before_json TEXT,
  after_json  TEXT,
  note        TEXT
);
CREATE INDEX IF NOT EXISTS idx_revisions_order ON order_revisions(order_id);

-- 批次号按天递增：PO-YYYYMMDD-NN。用独立计数器，避免「删了单号就回收」造成重号。
CREATE TABLE IF NOT EXISTS batch_counters (
  workspace_id TEXT NOT NULL,
  day          TEXT NOT NULL,
  seq          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, day)
);

-- 确认下单的幂等键：同一 key 重复提交返回第一次结果，防双击 / 重试重复建单。
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key           TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
