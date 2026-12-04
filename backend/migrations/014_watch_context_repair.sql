-- Repair for databases that applied the FIRST release of 013 (context-blind identity, ACTIVE-wins
-- dedupe). Those databases are never reset: migrate() accepts that exact earlier 013 (see
-- SUPERSEDED_CHECKSUMS in backend/db.ts) and this migration brings their data in line with the
-- current 013. It is a no-op on databases created with the current 013.
-- Not recoverable: the per-user ACTIVE/CLOSED intent the first release overwrote while merging.
-- Un-merged watches therefore start CLOSED (visible in History, one click to watch again).

-- Same bodies as 013 (kept in sync); OR REPLACE swaps the old trigger function before the old
-- signatures are dropped.
CREATE OR REPLACE FUNCTION gfl_watch_identity(kind text, shipment uuid, scope text, b jsonb) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE kind
  WHEN 'SHIPMENT' THEN 'S|' || coalesce(shipment::text, '')
  WHEN 'ROUTE_REQUIREMENT' THEN 'R|' || scope || '|' || upper(coalesce(b->>'polCode', '')) || '|' ||
   upper(coalesce(b->>'podCode', '')) || '|' || coalesce(b->>'etdFrom', '') || '|' || coalesce(b->>'etdTo', '') || '|' ||
   coalesce(b->>'latestEta', '') || '|' || coalesce(b->>'maxTransshipments', '') || '|' || upper(coalesce(b->>'carrierCode', 'ALL'))
  ELSE 'I|' || scope || '|' || upper(coalesce(b->>'carrierCode', '')) || '|' ||
   upper(coalesce(b->>'carrierServiceCode', '')) || '|' || lower(trim(coalesce(b->>'vesselName', ''))) || '|' ||
   lower(trim(coalesce(b->>'voyage', ''))) || '|' || upper(coalesce(b->>'polCode', '')) || '|' ||
   upper(coalesce(b->>'podCode', '')) || '|' || trim(coalesce(b->>'baselineEtd', ''))
 END
$$;
CREATE OR REPLACE FUNCTION gfl_monitor_key(monitor uuid, kind text, shipment uuid, rfq uuid, customer uuid, owner uuid, b jsonb, fixture text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE
  WHEN fixture IS NOT NULL THEN 'F|' || fixture
  WHEN kind <> 'SHIPMENT' AND (coalesce(b->>'polCode', '') = '' OR coalesce(b->>'podCode', '') = '') THEN 'U|' || monitor::text
  ELSE gfl_watch_identity(kind, shipment,
   'r:' || coalesce(rfq::text, '') || '|c:' || coalesce(customer::text, '') ||
   CASE WHEN rfq IS NULL AND customer IS NULL THEN '|u:' || coalesce(owner::text, '') ELSE '' END, b) END
$$;
CREATE OR REPLACE FUNCTION gfl_monitor_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.identity_key IS NULL AND NEW.merged_into IS NULL THEN
  NEW.identity_key := gfl_monitor_key(NEW.id, NEW.target_kind, NEW.shipment_id, NEW.rfq_id, NEW.customer_id, NEW.created_by, NEW.baseline, NEW.fixture_origin);
 END IF;
 RETURN NEW;
END $$;
DROP FUNCTION IF EXISTS gfl_monitor_key(uuid, text, uuid, uuid, jsonb, text);
DROP FUNCTION IF EXISTS gfl_watch_identity(text, uuid, uuid, jsonb);

-- Re-key every live monitor with its request/customer/owner scope.
UPDATE gfl_monitors m
SET identity_key = gfl_monitor_key(m.id, m.target_kind, m.shipment_id, m.rfq_id, m.customer_id, m.created_by, m.baseline, m.fixture_origin)
WHERE m.merged_into IS NULL
  AND m.identity_key IS DISTINCT FROM gfl_monitor_key(m.id, m.target_kind, m.shipment_id, m.rfq_id, m.customer_id, m.created_by, m.baseline, m.fixture_origin);

-- Rows the first release merged across contexts (other customer/request, or another user's private
-- watch) are separated again; rows still in their survivor's context stay merged. Nothing is deleted
-- and no evidence moves: observations/alerts stay on the row they were recorded for.
CREATE TEMP TABLE gfl_unmerge_plan ON COMMIT DROP AS
SELECT x.*,
  row_number() OVER (PARTITION BY x.data_kind, x.k ORDER BY x.created_at DESC, x.id DESC) rn,
  first_value(x.id) OVER (PARTITION BY x.data_kind, x.k ORDER BY x.created_at DESC, x.id DESC) head
FROM (
  SELECT m.id, m.data_kind, m.created_by, m.created_at, m.merged_into survivor,
    gfl_monitor_key(m.id, m.target_kind, m.shipment_id, m.rfq_id, m.customer_id, m.created_by, m.baseline, m.fixture_origin) k,
    s.identity_key survivor_key
  FROM gfl_monitors m JOIN gfl_monitors s ON s.id = m.merged_into
) x
WHERE x.k IS DISTINCT FROM x.survivor_key;

UPDATE gfl_monitors m SET identity_key = p.k, merged_into = NULL FROM gfl_unmerge_plan p WHERE m.id = p.id AND p.rn = 1;
UPDATE gfl_monitors m SET merged_into = p.head FROM gfl_unmerge_plan p WHERE m.id = p.id AND p.rn > 1;

-- A user who only reached the survivor through a row that now lives elsewhere loses that
-- subscription (it exposed another context's monitor); users who created a row still in the group,
-- or who joined later, keep theirs.
DELETE FROM gfl_watch_subscriptions w USING gfl_unmerge_plan p
WHERE p.created_by IS NOT NULL AND w.user_id = p.created_by AND w.monitor_id = p.survivor
  AND NOT EXISTS (SELECT 1 FROM gfl_monitors r WHERE r.created_by = w.user_id AND (r.id = p.survivor OR r.merged_into = p.survivor));
INSERT INTO gfl_watch_subscriptions(monitor_id, user_id, state, closed_at)
SELECT p.id, p.created_by, 'CLOSED', now() FROM gfl_unmerge_plan p WHERE p.rn = 1 AND p.created_by IS NOT NULL
ON CONFLICT DO NOTHING;
INSERT INTO gfl_watch_subscriptions(monitor_id, user_id, state, closed_at)
SELECT p.id, u.id, 'CLOSED', now() FROM gfl_unmerge_plan p CROSS JOIN gfl_users u WHERE p.rn = 1 AND p.created_by IS NULL
ON CONFLICT DO NOTHING;
SELECT gfl_sync_monitor_state(m.id) FROM gfl_monitors m WHERE m.merged_into IS NULL;
