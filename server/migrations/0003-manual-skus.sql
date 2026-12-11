-- 手工层：手动添加的 SKU 单独存，不写进快照。
-- 快照是「导入的产物」，导入/切快照都会整份替换；手工数据放进快照必然被覆盖。
CREATE TABLE IF NOT EXISTS manual_skus (
  workspace_id TEXT NOT NULL,
  sku_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT,
  PRIMARY KEY (workspace_id, sku_id)
);
