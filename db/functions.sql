-- 布料备货 · 云端工作区函数
-- 来源：WorkBuddy 云数据库实际定义导出。原 15 个函数中 kucun_merge_orders 已废弃（无调用），
--       故本文件收录在用的 14 个 + 新增的 kucun_merge_order_data（订单并发合并），共 15 个；废弃那个可直接在库里 DROP。
--
-- 设计约定（改之前先看）：
--   1. 每个写函数末尾都要把 kucun_version.version + 1 —— 客户端靠它判断「有没有新数据」。
--   2. 一个业务动作对应一个函数，禁止整份文档覆盖：
--      采纳/撤销 → kucun_set_plans；确认下单 → kucun_submit_order；
--      订单增删改/到货 → kucun_patch_orders；草稿 → kucun_set_drafts；
--      设置/导入/报表 → kucun_batch；快照字节 → kucun_blob_*。
--   3. 函数体里不写鉴权（不自带 auth.uid() 校验）。平台上靠 RLS + anon 策略，
--      自建服务器由 API 层鉴权后再以普通连接调用。
--   4. 执行顺序无关，全部是 CREATE OR REPLACE；但需先跑 schema.sql。

-- 服务器时间。导入的数据日校验用它，避免各台电脑时钟不一致导致有人被误拒、有人写入脏数据。
CREATE OR REPLACE FUNCTION kucun_now() RETURNS timestamptz
LANGUAGE sql STABLE AS $$ SELECT now() $$;

-- 只抬版本号、不改数据。
CREATE OR REPLACE FUNCTION kucun_touch(actor text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE v BIGINT;
BEGIN
  UPDATE kucun_version SET version = version + 1, updated_at = now(), last_actor = actor
  WHERE id = 1 RETURNING version INTO v;
  RETURN v;
END $$;

-- 通用批处理：设置、导入状态、差异报表、分表快照、快照元数据、明细湖、清空。
CREATE OR REPLACE FUNCTION kucun_batch(ops jsonb, actor text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE op JSONB; v BIGINT; meta JSONB;
BEGIN
  FOR op IN SELECT * FROM jsonb_array_elements(ops) LOOP
    IF op->>'kind' = 'kv' THEN
      INSERT INTO kucun_kv(scope, key, value, rev, updated_at, updated_by) VALUES (op->>'scope', op->>'key', op->'value', 1, now(), actor)
      ON CONFLICT (scope, key) DO UPDATE SET value = EXCLUDED.value, rev = kucun_kv.rev + 1, updated_at = now(), updated_by = actor;
    ELSIF op->>'kind' = 'delete_kv' THEN
      DELETE FROM kucun_kv WHERE scope = op->>'scope' AND key = op->>'key';
    ELSIF op->>'kind' = 'snapshot' THEN
      meta := op->'record';
      INSERT INTO kucun_snapshots(id, hash, created_at, updated_at, source, item_count, sku_count, sale_sku_count, size, bytes, rev)
      VALUES (
        meta->>'id', meta->>'hash',
        COALESCE((meta->>'createdAt')::timestamptz, (meta->>'created_at')::timestamptz, now()),
        COALESCE((meta->>'updatedAt')::timestamptz, (meta->>'updated_at')::timestamptz, now()),
        meta->>'source',
        COALESCE((meta->>'itemCount')::int, (meta->>'item_count')::int, 0),
        COALESCE((meta->>'skuCount')::int, (meta->>'sku_count')::int, 0),
        COALESCE((meta->>'saleSkuCount')::int, (meta->>'sale_sku_count')::int, 0),
        COALESCE((meta->>'size')::bigint, 0),
        NULLIF(meta->>'bytes', ''), 1)
      ON CONFLICT (id) DO UPDATE SET hash = EXCLUDED.hash, updated_at = EXCLUDED.updated_at, source = EXCLUDED.source,
        item_count = EXCLUDED.item_count, sku_count = EXCLUDED.sku_count, sale_sku_count = EXCLUDED.sale_sku_count,
        size = EXCLUDED.size, bytes = COALESCE(EXCLUDED.bytes, kucun_snapshots.bytes), rev = kucun_snapshots.rev + 1;
    ELSIF op->>'kind' = 'delete_snapshot' THEN
      DELETE FROM kucun_snapshots WHERE id = op->>'id';
      DELETE FROM kucun_blobs WHERE kind = 'snapshot' AND id = op->>'id';
    ELSIF op->>'kind' = 'shard' THEN
      meta := op->'record';
      INSERT INTO kucun_shards(month, rows, row_count, days, min_day, max_day, bytes, origin, updated_at)
      VALUES (
        meta->>'month',
        COALESCE(NULLIF(meta->>'rows', ''), ''),
        COALESCE((meta->>'rowCount')::int, (meta->>'row_count')::int, 0),
        COALESCE(meta->'days', '[]'::jsonb),
        COALESCE(meta->>'minDay', meta->>'min_day', ''),
        COALESCE(meta->>'maxDay', meta->>'max_day', ''),
        COALESCE((meta->>'bytes')::bigint, 0),
        COALESCE(NULLIF(meta->>'origin', ''), 'import'), now())
      ON CONFLICT (month) DO UPDATE SET rows = EXCLUDED.rows, row_count = EXCLUDED.row_count, days = EXCLUDED.days,
        min_day = EXCLUDED.min_day, max_day = EXCLUDED.max_day, bytes = EXCLUDED.bytes,
        origin = EXCLUDED.origin, updated_at = now();
    ELSIF op->>'kind' = 'seed_shard' THEN
      -- 内置种子层（只读）：清空数据不动它，任何时候都能把湖重建回种子。
      meta := op->'record';
      INSERT INTO kucun_seed_shards(month, rows, row_count, days, min_day, max_day, bytes, updated_at)
      VALUES (
        meta->>'month',
        COALESCE(NULLIF(meta->>'rows', ''), ''),
        COALESCE((meta->>'rowCount')::int, (meta->>'row_count')::int, 0),
        COALESCE(meta->'days', '[]'::jsonb),
        COALESCE(meta->>'minDay', meta->>'min_day', ''),
        COALESCE(meta->>'maxDay', meta->>'max_day', ''),
        COALESCE((meta->>'bytes')::bigint, 0), now())
      ON CONFLICT (month) DO UPDATE SET rows = EXCLUDED.rows, row_count = EXCLUDED.row_count, days = EXCLUDED.days,
        min_day = EXCLUDED.min_day, max_day = EXCLUDED.max_day, bytes = EXCLUDED.bytes, updated_at = now();
    ELSIF op->>'kind' = 'delete_shard' THEN
      DELETE FROM kucun_shards WHERE month = op->>'month';
      DELETE FROM kucun_blobs WHERE kind = 'shard' AND id = op->>'month';
    ELSIF op->>'kind' = 'clear_shards' THEN
      DELETE FROM kucun_shards;
      DELETE FROM kucun_blobs WHERE kind = 'shard';
    ELSIF op->>'kind' = 'clear_real_shards' THEN
      -- 团队级「清空数据」：只清真实分片，种子层一行不动。
      DELETE FROM kucun_shards;
      DELETE FROM kucun_blobs WHERE kind = 'shard';
    ELSIF op->>'kind' = 'clear_all' THEN
      -- 注意：新增表时这里必须同步补上，否则「清理存储」会漏清，重新导入后旧数据会复活。
      -- 种子是只读资产，不在清理范围内（kind='seed' 的 blob 也留着）。
      DELETE FROM kucun_kv;
      DELETE FROM kucun_snapshots;
      DELETE FROM kucun_shards;
      DELETE FROM kucun_blobs WHERE kind <> 'seed';
      DELETE FROM kucun_orders;
      DELETE FROM kucun_plans;
      DELETE FROM kucun_undo;
      DELETE FROM kucun_drafts;
    END IF;
  END LOOP;
  UPDATE kucun_version SET version = version + 1, updated_at = now(), last_actor = actor
  WHERE id = 1 RETURNING version INTO v;
  RETURN v;
END $$;

-- 采纳 / 撤销需安排。按 skuId 细粒度增删，两人改不同 SKU 不互相覆盖。
-- p_clear_skus：下单确认或撤销时要清掉的 SKU。
CREATE OR REPLACE FUNCTION kucun_set_plans(p_plans jsonb, p_undo jsonb, p_clear_skus text[], actor text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE v BIGINT; e JSONB;
BEGIN
  IF p_clear_skus IS NOT NULL AND array_length(p_clear_skus, 1) > 0 THEN
    DELETE FROM kucun_plans WHERE sku_id = ANY(p_clear_skus);
    DELETE FROM kucun_undo WHERE sku_id = ANY(p_clear_skus);
  END IF;
  FOR e IN SELECT * FROM jsonb_each(COALESCE(p_plans, '{}'::jsonb)) LOOP
    INSERT INTO kucun_plans(sku_id, kg, updated_by) VALUES (e.key, (e.value)::numeric, actor)
    ON CONFLICT (sku_id) DO UPDATE SET kg = EXCLUDED.kg, updated_at = now(), updated_by = actor;
  END LOOP;
  FOR e IN SELECT * FROM jsonb_each(COALESCE(p_undo, '{}'::jsonb)) LOOP
    INSERT INTO kucun_undo(sku_id, previous_planned, updated_by) VALUES (e.key, (e.value->>'previousPlanned')::numeric, actor)
    ON CONFLICT (sku_id) DO UPDATE SET previous_planned = EXCLUDED.previous_planned, updated_at = now(), updated_by = actor;
  END LOOP;
  UPDATE kucun_version SET version = version + 1, updated_at = now(), last_actor = actor
  WHERE id = 1 RETURNING version INTO v;
  RETURN v;
END $$;

-- 下单草稿，按 skuId 覆盖自己的那份。传 null / [] 表示删除该 SKU 的草稿。
CREATE OR REPLACE FUNCTION kucun_set_drafts(p_sku text, p_entries jsonb, actor text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE v BIGINT;
BEGIN
  IF p_entries IS NULL OR p_entries = 'null'::jsonb OR p_entries = '[]'::jsonb THEN
    DELETE FROM kucun_drafts WHERE sku_id = p_sku;
  ELSE
    INSERT INTO kucun_drafts(sku_id, entries, updated_by) VALUES (p_sku, p_entries, actor)
    ON CONFLICT (sku_id) DO UPDATE SET entries = EXCLUDED.entries, updated_at = now(), updated_by = actor;
  END IF;
  UPDATE kucun_version SET version = version + 1, updated_at = now(), last_actor = actor
  WHERE id = 1 RETURNING version INTO v;
  RETURN v;
END $$;

-- 确认下单：一次事务完成「订单入库 + 清草稿 + 清需安排 + 清锁定」。
-- 这四件事必须原子，否则别的账号会看到「单已下、待下单还在」。
CREATE OR REPLACE FUNCTION kucun_submit_order(p_orders jsonb, p_skus text[], actor text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE v BIGINT; o JSONB;
BEGIN
  FOR o IN SELECT * FROM jsonb_array_elements(COALESCE(p_orders, '[]'::jsonb)) LOOP
    INSERT INTO kucun_orders(id, data, updated_by) VALUES (o->>'id', o, actor)
    ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), updated_by = actor;
  END LOOP;
  DELETE FROM kucun_drafts WHERE sku_id = ANY(p_skus);
  DELETE FROM kucun_plans WHERE sku_id = ANY(p_skus);
  DELETE FROM kucun_undo WHERE sku_id = ANY(p_skus);
  UPDATE kucun_version SET version = version + 1, updated_at = now(), last_actor = actor
  WHERE id = 1 RETURNING version INTO v;
  RETURN v;
END $$;

-- 订单数据的并发合并：receipts / revisions 按记录 id 求并集，标量字段取 updatedAt 较新的那份。
-- 单机版是「整行覆盖也不出错」（只有一个写者）；多人下两人同时给同一单登记到货，
-- 后写者会抹掉前者那条记录，所以必须在这里合并。
-- 标量取较新者，是为了避免「B 基于旧数据提交」把 A 刚做的作废 / 改单回滚掉。
CREATE OR REPLACE FUNCTION kucun_merge_order_data(p_old jsonb, p_new jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  base JSONB; k TEXT; merged JSONB; e JSONB;
BEGIN
  IF p_old IS NULL THEN RETURN p_new; END IF;
  IF p_new IS NULL THEN RETURN p_old; END IF;
  IF COALESCE(p_new->>'updatedAt', '') >= COALESCE(p_old->>'updatedAt', '') THEN
    base := p_new;
  ELSE
    base := p_old;
  END IF;
  FOREACH k IN ARRAY ARRAY['receipts', 'revisions'] LOOP
    merged := COALESCE(p_old->k, '[]'::jsonb);
    FOR e IN SELECT * FROM jsonb_array_elements(COALESCE(p_new->k, '[]'::jsonb)) LOOP
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(merged) x WHERE x->>'id' = e->>'id') THEN
        merged := (SELECT COALESCE(jsonb_agg(CASE WHEN x->>'id' = e->>'id' THEN e ELSE x END), '[]'::jsonb)
                   FROM jsonb_array_elements(merged) x);
      ELSE
        merged := merged || jsonb_build_array(e);
      END IF;
    END LOOP;
    base := jsonb_set(base, ARRAY[k], merged);
  END LOOP;
  RETURN base;
END $$;

-- 订单按 id 更新 / 删除。删除是软删（写 deleted_at），界面过滤、留痕可追溯、旧副本也复活不了。
-- 更新走 kucun_merge_order_data，不再整行覆盖。
-- WHERE deleted_at IS NULL：已删除的订单即使收到迟到的到货 / 改单也不会被复活。
CREATE OR REPLACE FUNCTION kucun_patch_orders(p_updates jsonb, p_delete_ids text[], actor text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE v BIGINT; o JSONB;
BEGIN
  IF p_delete_ids IS NOT NULL AND array_length(p_delete_ids, 1) > 0 THEN
    UPDATE kucun_orders SET deleted_at = now(), deleted_by = actor, updated_at = now()
    WHERE id = ANY(p_delete_ids) AND deleted_at IS NULL;
  END IF;
  FOR o IN SELECT * FROM jsonb_array_elements(COALESCE(p_updates, '[]'::jsonb)) LOOP
    INSERT INTO kucun_orders(id, data, updated_by) VALUES (o->>'id', o, actor)
    ON CONFLICT (id) DO UPDATE
      SET data = kucun_merge_order_data(kucun_orders.data, EXCLUDED.data),
          updated_at = now(),
          updated_by = actor
      WHERE kucun_orders.deleted_at IS NULL;
  END LOOP;
  UPDATE kucun_version SET version = version + 1, updated_at = now(), last_actor = actor
  WHERE id = 1 RETURNING version INTO v;
  RETURN v;
END $$;

-- 把细粒度表拼回前端认识的文档结构（workspace / orders / drafts），供拉取时整体重建本机副本。
-- 只读，不改版本号。
CREATE OR REPLACE FUNCTION kucun_read_state() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'workspace', jsonb_build_object(
      'plans', COALESCE((SELECT jsonb_object_agg(sku_id, kg) FROM kucun_plans), '{}'::jsonb),
      'undoHistory', COALESCE((SELECT jsonb_object_agg(sku_id, jsonb_build_object('previousPlanned', previous_planned)) FROM kucun_undo), '{}'::jsonb)
    ),
    'orders', COALESCE((SELECT jsonb_agg(data ORDER BY data->>'submittedAt') FROM kucun_orders WHERE deleted_at IS NULL), '[]'::jsonb),
    'drafts', COALESCE((SELECT jsonb_object_agg(sku_id, entries) FROM kucun_drafts), '{}'::jsonb)
  )
$$;

-- 大块字节：重传前先清空该 id 的旧分片。
CREATE OR REPLACE FUNCTION kucun_blob_begin(p_kind text, p_id text, actor text) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM kucun_blobs WHERE kind = p_kind AND id = p_id;
  RETURN true;
END $$;

-- 逐片写入。网关对单次请求体积有上限，一两 MB 的 JSON 整体传会被静默拒掉，所以必须分片。
CREATE OR REPLACE FUNCTION kucun_blob_chunk(p_kind text, p_id text, p_seq integer, p_chunk text, actor text) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kucun_blobs(kind, id, seq, chunk) VALUES (p_kind, p_id, p_seq, p_chunk)
  ON CONFLICT (kind, id, seq) DO UPDATE SET chunk = EXCLUDED.chunk;
  RETURN true;
END $$;

-- 写「当前用哪份快照」的指针。漏了它，导入后刷新会退回种子数据。
CREATE OR REPLACE FUNCTION kucun_set_snapshot(p_id text, actor text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE v BIGINT;
BEGIN
  INSERT INTO kucun_kv(scope, key, value, rev, updated_at, updated_by)
  VALUES ('meta', 'workspace', jsonb_build_object('activeSnapshotId', p_id), 1, now(), actor)
  ON CONFLICT (scope, key) DO UPDATE
    SET value = jsonb_set(COALESCE(kucun_kv.value, '{}'::jsonb), '{activeSnapshotId}', to_jsonb(p_id)),
        rev = kucun_kv.rev + 1, updated_at = now(), updated_by = actor;
  UPDATE kucun_version SET version = version + 1, updated_at = now(), last_actor = actor
  WHERE id = 1 RETURNING version INTO v;
  RETURN v;
END $$;

-- 导入互斥锁：同一时间只允许一个人导。holder 为自己或已过期时可以抢到。
CREATE OR REPLACE FUNCTION kucun_acquire_import(actor text, actor_name text, seconds integer) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r kucun_import_lock%ROWTYPE; ok BOOLEAN := false;
BEGIN
  SELECT * INTO r FROM kucun_import_lock WHERE id = 1;
  IF r.holder IS NULL OR r.holder = actor OR r.expires_at IS NULL OR r.expires_at < now() THEN
    UPDATE kucun_import_lock SET holder = actor, holder_name = actor_name,
      expires_at = now() + (seconds || ' seconds')::interval WHERE id = 1;
    ok := true;
  END IF;
  RETURN jsonb_build_object('ok', ok, 'holder', r.holder, 'holder_name', r.holder_name, 'expires_at', r.expires_at);
END $$;

CREATE OR REPLACE FUNCTION kucun_release_import(actor text) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE kucun_import_lock SET holder = NULL, holder_name = NULL, expires_at = NULL
  WHERE id = 1 AND holder = actor;
  RETURN FOUND;
END $$;

-- 同步诊断。排查「客户端到底有没有把请求发出来」时查 kucun_diag，别靠猜。
CREATE OR REPLACE FUNCTION kucun_diag_log(p_who text, p_kind text, p_detail text) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kucun_diag(who, kind, detail)
  VALUES (left(p_who, 40), left(p_kind, 40), left(p_detail, 500));
  RETURN true;
END $$;
