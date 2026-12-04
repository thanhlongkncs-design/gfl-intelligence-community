-- Smart Alerts batch A: one shared monitor per watched target (identity_key) plus a
-- per-user subscription that owns state (ACTIVE/PAUSED/CLOSED) and settings.
-- Lifecycle reuses CLOSED: "unwatch" closes the caller's subscription, History is the CLOSED view.
-- Duplicates are merged without erasing evidence: the extra rows stay (append-only guards
-- remain valid), point at the survivor via merged_into and are shown through its history.

-- Identity of a watch = WHAT it watches + WHOSE context it belongs to. The scope keeps watches
-- of different requests/customers apart (their pinned search evidence is never shared); a watch
-- with neither request nor customer is private to its creator.
CREATE FUNCTION gfl_watch_identity(kind text, shipment uuid, scope text, b jsonb) RETURNS text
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

-- The stored key: fixtures are keyed by origin; a watch that names no ports cannot be
-- identified, so it stays unique by id instead of colliding with other empty watches.
CREATE FUNCTION gfl_monitor_key(monitor uuid, kind text, shipment uuid, rfq uuid, customer uuid, owner uuid, b jsonb, fixture text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE
  WHEN fixture IS NOT NULL THEN 'F|' || fixture
  WHEN kind <> 'SHIPMENT' AND (coalesce(b->>'polCode', '') = '' OR coalesce(b->>'podCode', '') = '') THEN 'U|' || monitor::text
  ELSE gfl_watch_identity(kind, shipment,
   'r:' || coalesce(rfq::text, '') || '|c:' || coalesce(customer::text, '') ||
   CASE WHEN rfq IS NULL AND customer IS NULL THEN '|u:' || coalesce(owner::text, '') ELSE '' END, b) END
$$;

ALTER TABLE gfl_monitors ADD COLUMN identity_key text;
ALTER TABLE gfl_monitors ADD COLUMN merged_into uuid REFERENCES gfl_monitors(id);
UPDATE gfl_monitors SET identity_key = gfl_monitor_key(id, target_kind, shipment_id, rfq_id, customer_id, created_by, baseline, fixture_origin);

CREATE TABLE gfl_watch_subscriptions (
 monitor_id uuid NOT NULL REFERENCES gfl_monitors(id),
 user_id uuid NOT NULL REFERENCES gfl_users(id),
 state text NOT NULL DEFAULT 'ACTIVE' CHECK(state IN ('ACTIVE','PAUSED','CLOSED')),
 settings jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(settings)='object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 closed_at timestamptz,
 PRIMARY KEY(monitor_id, user_id)
);
CREATE INDEX gfl_watch_subscriptions_user ON gfl_watch_subscriptions(user_id, state);

-- Backfill subscriptions from the legacy single-owner state, before duplicates are merged.
-- The survivor is the newest row; every user keeps the state of THEIR latest row (a newer
-- unwatch is never overridden by an older active record).
CREATE TEMP TABLE gfl_watch_dedupe ON COMMIT DROP AS
SELECT id, state, created_by, created_at,
  first_value(id) OVER w survivor,
  row_number() OVER w rn
FROM gfl_monitors
WHERE fixture_origin IS NULL
WINDOW w AS (PARTITION BY data_kind, identity_key ORDER BY created_at DESC, id DESC);

INSERT INTO gfl_watch_subscriptions(monitor_id, user_id, state, closed_at)
SELECT DISTINCT ON (d.survivor, d.created_by) d.survivor, d.created_by, d.state,
  CASE WHEN d.state='CLOSED' THEN now() END
FROM gfl_watch_dedupe d WHERE d.created_by IS NOT NULL
ORDER BY d.survivor, d.created_by, d.created_at DESC, d.id DESC;

-- Workspace-owned monitors (no creator: fixtures, seeds, legacy rows) belong to every staff account.
INSERT INTO gfl_watch_subscriptions(monitor_id, user_id, state, closed_at)
SELECT DISTINCT ON (d.survivor, u.id) d.survivor, u.id, d.state,
  CASE WHEN d.state='CLOSED' THEN now() END
FROM gfl_watch_dedupe d CROSS JOIN gfl_users u WHERE d.created_by IS NULL
ORDER BY d.survivor, u.id, d.created_at DESC, d.id DESC
ON CONFLICT DO NOTHING;
INSERT INTO gfl_watch_subscriptions(monitor_id, user_id, state, closed_at)
SELECT m.id, u.id, m.state, CASE WHEN m.state='CLOSED' THEN now() END
FROM gfl_monitors m CROSS JOIN gfl_users u WHERE m.fixture_origin IS NOT NULL
ON CONFLICT DO NOTHING;

UPDATE gfl_monitors m SET merged_into = d.survivor, identity_key = NULL, state = 'CLOSED'
FROM gfl_watch_dedupe d WHERE d.id = m.id AND d.rn > 1;

ALTER TABLE gfl_monitors ADD CONSTRAINT gfl_monitors_identity_key UNIQUE(data_kind, identity_key);
ALTER TABLE gfl_monitors ADD CONSTRAINT gfl_monitors_merged_shape
  CHECK(merged_into IS NULL OR (identity_key IS NULL AND state = 'CLOSED' AND merged_into <> id));

-- Shared monitor state is derived from its subscriptions: ACTIVE if anyone is actively
-- watching, else PAUSED if anyone has it paused, else CLOSED (the worker skips it).
CREATE FUNCTION gfl_sync_monitor_state(target uuid) RETURNS void LANGUAGE sql AS $$
 UPDATE gfl_monitors m SET state = s.derived
 FROM (SELECT CASE WHEN bool_or(state='ACTIVE') THEN 'ACTIVE' WHEN bool_or(state='PAUSED') THEN 'PAUSED' ELSE 'CLOSED' END derived
       FROM gfl_watch_subscriptions WHERE monitor_id = target HAVING count(*) > 0) s
 WHERE m.id = target AND m.state IS DISTINCT FROM s.derived
$$;
SELECT gfl_sync_monitor_state(monitor_id) FROM (SELECT DISTINCT monitor_id FROM gfl_watch_subscriptions) x;

CREATE FUNCTION gfl_subscription_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM gfl_sync_monitor_state(NEW.monitor_id);
 RETURN NULL;
END $$;
CREATE TRIGGER gfl_subscription_sync AFTER INSERT OR UPDATE OF state ON gfl_watch_subscriptions
 FOR EACH ROW EXECUTE FUNCTION gfl_subscription_sync();

-- A new monitor gets its identity and its first subscribers: the creator, or every staff
-- account when it is workspace-owned (no creator).
CREATE FUNCTION gfl_monitor_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.identity_key IS NULL AND NEW.merged_into IS NULL THEN
  NEW.identity_key := gfl_monitor_key(NEW.id, NEW.target_kind, NEW.shipment_id, NEW.rfq_id, NEW.customer_id, NEW.created_by, NEW.baseline, NEW.fixture_origin);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER gfl_monitor_before_insert BEFORE INSERT ON gfl_monitors
 FOR EACH ROW EXECUTE FUNCTION gfl_monitor_before_insert();

CREATE FUNCTION gfl_monitor_subscribe_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.merged_into IS NOT NULL THEN RETURN NULL; END IF;
 IF NEW.created_by IS NOT NULL THEN
  INSERT INTO gfl_watch_subscriptions(monitor_id, user_id, state, closed_at)
  VALUES(NEW.id, NEW.created_by, NEW.state, CASE WHEN NEW.state='CLOSED' THEN now() END)
  ON CONFLICT DO NOTHING;
 ELSE
  INSERT INTO gfl_watch_subscriptions(monitor_id, user_id, state, closed_at)
  SELECT NEW.id, u.id, NEW.state, CASE WHEN NEW.state='CLOSED' THEN now() END FROM gfl_users u
  ON CONFLICT DO NOTHING;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER gfl_monitor_subscribe_owner AFTER INSERT ON gfl_monitors
 FOR EACH ROW EXECUTE FUNCTION gfl_monitor_subscribe_owner();

CREATE FUNCTION gfl_user_subscribe_shared() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO gfl_watch_subscriptions(monitor_id, user_id, state, closed_at)
 SELECT m.id, NEW.id, m.state, CASE WHEN m.state='CLOSED' THEN now() END FROM gfl_monitors m
 WHERE m.created_by IS NULL AND m.merged_into IS NULL
 ON CONFLICT DO NOTHING;
 RETURN NULL;
END $$;
CREATE TRIGGER gfl_user_subscribe_shared AFTER INSERT ON gfl_users
 FOR EACH ROW EXECUTE FUNCTION gfl_user_subscribe_shared();
