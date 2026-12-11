-- 0001：服务端最小骨架（步骤 2）
-- 只建「读取 + 登录」需要的东西：工作区、用户会话、文档、计划、快照、明细湖索引、审计、导入锁。
-- 订单按单据拆表、到货、修订留到步骤 3 的 0002（迁移只做加法）。

CREATE TABLE IF NOT EXISTS workspaces (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  fact_version       INTEGER NOT NULL DEFAULT 0,
  active_snapshot_id TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'admin',
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,
  expires_at   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT,
  ip           TEXT,
  user_agent   TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 登录限流：key = ip|username；count / first_at 是 1 分钟窗口内的尝试次数，fails 是连续失败次数
CREATE TABLE IF NOT EXISTS login_attempts (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  fails        INTEGER NOT NULL DEFAULT 0,
  first_at     TEXT NOT NULL,
  locked_until TEXT
);

-- 事实层快照：正文放 data/snapshots/<id>.json.gz，这里只留元信息
CREATE TABLE IF NOT EXISTS snapshots (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL,
  hash           TEXT NOT NULL,
  file_path      TEXT NOT NULL,
  item_count     INTEGER,
  sku_count      INTEGER,
  sale_sku_count INTEGER,
  size           INTEGER,
  source         TEXT,
  created_at     TEXT NOT NULL,
  created_by     TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_workspace ON snapshots(workspace_id, created_at DESC);

-- 整份文档：导入状态 / 变动报表 / 清洗字典覆盖 / 明细湖索引与忽略清单 / 分表快照 / 订单文档（步骤 3 前）
CREATE TABLE IF NOT EXISTS documents (
  workspace_id TEXT NOT NULL,
  key          TEXT NOT NULL,
  value_json   TEXT NOT NULL,
  revision     INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL,
  updated_by   TEXT,
  PRIMARY KEY (workspace_id, key)
);

-- 计划层：按 SKU 一行，避免整份覆盖
CREATE TABLE IF NOT EXISTS plans (
  workspace_id TEXT NOT NULL,
  sku_id       TEXT NOT NULL,
  quantity     REAL NOT NULL,
  revision     INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL,
  updated_by   TEXT,
  PRIMARY KEY (workspace_id, sku_id)
);
CREATE INDEX IF NOT EXISTS idx_plans_workspace_rev ON plans(workspace_id, revision);

CREATE TABLE IF NOT EXISTS plan_undo (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  sku_id       TEXT NOT NULL,
  previous_qty REAL,
  at           TEXT NOT NULL,
  used_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_plan_undo_user ON plan_undo(workspace_id, user_id, at DESC);

-- 明细湖分片：正文放 data/ledger/<YYYY-MM>.json.gz
CREATE TABLE IF NOT EXISTS ledger_shards (
  workspace_id TEXT NOT NULL,
  month        TEXT NOT NULL,
  file_path    TEXT NOT NULL,
  row_count    INTEGER,
  days_json    TEXT,
  min_day      TEXT,
  max_day      TEXT,
  bytes        INTEGER,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, month)
);

CREATE TABLE IF NOT EXISTS import_locks (
  workspace_id  TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  owner_name    TEXT,
  started_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  phase         TEXT,
  progress      REAL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT,
  user_id      TEXT,
  user_name    TEXT,
  action       TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  detail_json  TEXT,
  ip           TEXT,
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(workspace_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(workspace_id, user_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(workspace_id, target_type, target_id);
