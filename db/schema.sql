-- 布料备货 · 云端工作区表结构
-- 来源：WorkBuddy 云数据库（应用 wbapp_dIly5SxBcC7zWw364bipvl）实际结构导出。
--
-- 用途：
--   ① 备份 —— 表的定义原本只存在于云端控制台，本地没有可执行文本；
--   ② 迁移 —— 换成自建 Postgres 时直接 `psql -f db/schema.sql`。
--
-- 三点注意：
--   1. 本文件不含 RLS / GRANT 语句。平台侧策略依赖 auth.uid()，自建服务器**不要照搬**；
--      自建时鉴权由 API 层负责，数据库只监听内网。
--   2. kucun_members.user_uid 在平台上是 DEFAULT auth.uid()，这里去掉了默认值，
--      自建时由应用写入登录用户标识。
--   3. 快照与明细湖目前用 base64 文本存（bytes / rows / chunk）。自建时若改 bytea，
--      体积约省 1/3，但要同步改 kucun_batch 与 kucun_blob_* 的实现。

CREATE TABLE IF NOT EXISTS kucun_members (
  user_uid text NOT NULL,
  display_name text,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_uid)
);

-- 通用键值：设置、导入状态、差异报表、分表快照、当前快照指针（meta.workspace）。
CREATE TABLE IF NOT EXISTS kucun_kv (
  scope text NOT NULL,
  key text NOT NULL,
  value jsonb NOT NULL,
  rev bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (scope, key)
);

-- 快照元数据。字节走 kucun_blobs，这里只放索引与统计。
CREATE TABLE IF NOT EXISTS kucun_snapshots (
  id text NOT NULL,
  hash text,
  created_at timestamptz,
  updated_at timestamptz,
  source text,
  item_count integer DEFAULT 0,
  sku_count integer DEFAULT 0,
  sale_sku_count integer DEFAULT 0,
  size bigint DEFAULT 0,
  bytes text,
  rev bigint DEFAULT 1,
  PRIMARY KEY (id)
);

-- 销售明细湖，按月一片（rows 是 base64 的 gzip 字节）。
CREATE TABLE IF NOT EXISTS kucun_shards (
  month text NOT NULL,
  rows text NOT NULL,
  row_count integer DEFAULT 0,
  days jsonb,
  min_day text,
  max_day text,
  bytes bigint DEFAULT 0,
  -- 'import' = 真实导入；'seed' = 内置演示种子。
  -- 种子也上云（否则每台设备各灌一份，销售日历永远对不上），
  -- 但来源要留着：界面标注「含 N 个月内置演示数据」，真实导入会按同名月覆盖它。
  origin text DEFAULT 'import',
  updated_at timestamptz DEFAULT now(),
  PRIMARY KEY (month)
);

-- 内置销售明细种子：只读资产，2025-09 ~ 2026-12-02 共 16 个月演示明细。
-- 湖（kucun_shards）= 这份种子 ⊕ 真实导入，由客户端合成。
-- 分成两张表的理由：kucun_shards 以 month 为主键，真实数据一覆盖同一个月，
-- 种子那一版就永久没了，「清空数据」也就回不到 2025-09~2026-12-02。
-- 字节仍放 kucun_blobs（kind='seed'）。
CREATE TABLE IF NOT EXISTS kucun_seed_shards (
  month text NOT NULL,
  rows text NOT NULL DEFAULT '',
  row_count integer DEFAULT 0,
  days jsonb,
  min_day text,
  max_day text,
  bytes bigint DEFAULT 0,
  updated_at timestamptz DEFAULT now(),
  PRIMARY KEY (month)
);

-- 大块字节分片。快照和明细湖的一次上传会被拆成若干 200KB 片。
-- kind: 'snapshot' | 'shard'（真实分片） | 'seed'（内置种子）；id: 快照 id 或月份。
CREATE TABLE IF NOT EXISTS kucun_blobs (
  kind text NOT NULL,
  id text NOT NULL,
  seq integer NOT NULL,
  chunk text NOT NULL,
  PRIMARY KEY (kind, id, seq)
);

-- 需安排（待下单列表的数据源），按 skuId 一行。细粒度存储是为了两人改不同 SKU 不互相覆盖。
CREATE TABLE IF NOT EXISTS kucun_plans (
  sku_id text NOT NULL,
  kg numeric NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (sku_id)
);

-- 撤销快照：存在即表示「该 SKU 已采纳锁定」，主面板据此显示「下单中」。
CREATE TABLE IF NOT EXISTS kucun_undo (
  sku_id text NOT NULL,
  previous_planned numeric,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (sku_id)
);

-- 下单草稿：按 skuId 一行。
CREATE TABLE IF NOT EXISTS kucun_drafts (
  sku_id text NOT NULL,
  entries jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (sku_id)
);

-- 分订单，一行一张。整份订单对象存 data，按 id 定位更新。
-- 删除是软删：写 deleted_at/deleted_by，界面与统计都过滤掉，但留痕可追溯、也不会被旧副本复活。
CREATE TABLE IF NOT EXISTS kucun_orders (
  id text NOT NULL,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  deleted_at timestamptz,
  deleted_by text,
  PRIMARY KEY (id)
);

-- 全局数据版本号，只有一行（id=1）。任何写入都 +1，客户端 2 秒轮询它判断要不要重新拉取。
CREATE TABLE IF NOT EXISTS kucun_version (
  id integer NOT NULL DEFAULT 1,
  version bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_actor text,
  PRIMARY KEY (id)
);

-- 导入互斥锁，只有一行（id=1）。holder 为空或已过期即可抢锁。
CREATE TABLE IF NOT EXISTS kucun_import_lock (
  id integer NOT NULL DEFAULT 1,
  holder text,
  holder_name text,
  expires_at timestamptz,
  PRIMARY KEY (id)
);

-- 同步诊断日志（技术排查用，不是业务审计）。排查「客户端到底有没有发出请求」时查这张表。
CREATE TABLE IF NOT EXISTS kucun_diag (
  id bigserial NOT NULL,
  who text,
  kind text,
  detail text,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);

-- 单行表必须先有那一行，后面的 UPSERT 才成立。
INSERT INTO kucun_version (id, version) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
INSERT INTO kucun_import_lock (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
