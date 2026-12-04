-- Smart Alerts batch B: scheduler state, per-user price state, notifications.

-- Scheduling and health of a shared monitor (mutable runtime state, not baseline evidence).
ALTER TABLE gfl_monitors
  ADD COLUMN next_check_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN last_check_status text CHECK(last_check_status IN ('OK','FAILED')),
  ADD COLUMN last_error_code text,
  ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0 CHECK(consecutive_failures >= 0),
  ADD COLUMN watch_state jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(watch_state) = 'object');
CREATE INDEX gfl_monitors_due ON gfl_monitors(next_check_at) WHERE state = 'ACTIVE' AND merged_into IS NULL;

-- Each user's own reference price/state for a watch (thresholds are per user).
ALTER TABLE gfl_watch_subscriptions
  ADD COLUMN watch_state jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(watch_state) = 'object');

-- A price request is part of what is watched: the same sailing priced for another cargo, equipment,
-- DG declaration or product is another watch. Watches without a request keep their key unchanged.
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
   upper(coalesce(b->>'podCode', '')) || '|' || trim(coalesce(b->>'baselineEtd', '')) ||
   CASE WHEN b ? 'request' THEN '|q:' || md5((b->'request')::text) ELSE '' END
 END
$$;

CREATE TABLE gfl_notifications (
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES gfl_users(id),
 monitor_id uuid REFERENCES gfl_monitors(id),
 alert_id uuid REFERENCES gfl_alerts(id),
 type text NOT NULL,
 severity text NOT NULL CHECK(severity IN ('info','warning','critical')),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 body text NOT NULL DEFAULT '' CHECK(length(body) <= 1000),
 deep_link text NOT NULL CHECK(deep_link ~ '^#[a-z]+=[0-9a-f-]{36}$'),
 dedupe_key text NOT NULL CHECK(length(dedupe_key) BETWEEN 1 AND 300),
 data jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(data) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 read_at timestamptz,
 UNIQUE(user_id, dedupe_key)
);
CREATE INDEX gfl_notifications_user ON gfl_notifications(user_id, created_at DESC);
CREATE INDEX gfl_notifications_unread ON gfl_notifications(user_id) WHERE read_at IS NULL;
