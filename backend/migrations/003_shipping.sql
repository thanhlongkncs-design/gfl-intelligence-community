CREATE TABLE gfl_bookings (
 id uuid PRIMARY KEY, customer_id uuid NOT NULL, reference text NOT NULL CHECK(length(trim(reference))>0),
 quote_revision_id uuid REFERENCES gfl_quote_revisions(id), quote_snapshot jsonb,
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')), fixture_origin text UNIQUE,
 created_by uuid REFERENCES gfl_users(id), created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,customer_id,data_kind), FOREIGN KEY(customer_id,data_kind) REFERENCES gfl_customers(id,data_kind),
 CHECK((quote_revision_id IS NULL)=(quote_snapshot IS NULL))
);
CREATE TABLE gfl_shipments (
 id uuid PRIMARY KEY, customer_id uuid NOT NULL, booking_id uuid, reference text NOT NULL CHECK(length(trim(reference))>0),
 quote_revision_id uuid REFERENCES gfl_quote_revisions(id), quote_snapshot jsonb,
 pol_code text NOT NULL, pod_code text NOT NULL, cargo text NOT NULL DEFAULT '',
 status text NOT NULL DEFAULT 'BOOKED' CHECK(status IN ('BOOKED','IN_TRANSIT','ARRIVED','DELIVERED','COMPLETED','CANCELLED')),
 version integer NOT NULL DEFAULT 1, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 fixture_origin text UNIQUE, created_by uuid REFERENCES gfl_users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,data_kind), FOREIGN KEY(customer_id,data_kind) REFERENCES gfl_customers(id,data_kind),
 FOREIGN KEY(booking_id,customer_id,data_kind) REFERENCES gfl_bookings(id,customer_id,data_kind),
 CHECK((quote_revision_id IS NULL)=(quote_snapshot IS NULL))
);
CREATE TABLE gfl_shipment_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, shipment_id uuid NOT NULL REFERENCES gfl_shipments(id),
 version integer NOT NULL, actor_id uuid REFERENCES gfl_users(id), action text NOT NULL,
 snapshot jsonb NOT NULL, note text NOT NULL, source text NOT NULL DEFAULT 'USER_ACTION' CHECK(source IN ('USER_ACTION','TEST_SEED')),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(shipment_id,version)
);
CREATE TABLE gfl_monitors (
 id uuid PRIMARY KEY, shipment_id uuid, rfq_id uuid, baseline jsonb NOT NULL,
 state text NOT NULL DEFAULT 'ACTIVE' CHECK(state IN ('ACTIVE','PAUSED','CLOSED')),
 version integer NOT NULL DEFAULT 1, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source text NOT NULL CHECK(source IN ('STAFF_INPUT','SAVED_EVIDENCE','TEST_FIXTURE')), fixture_origin text UNIQUE,
 created_by uuid REFERENCES gfl_users(id), created_at timestamptz NOT NULL DEFAULT now(), last_checked_at timestamptz,
 UNIQUE(id,data_kind), FOREIGN KEY(shipment_id,data_kind) REFERENCES gfl_shipments(id,data_kind), FOREIGN KEY(rfq_id,data_kind) REFERENCES gfl_rfqs(id,data_kind),
 CHECK(NOT(shipment_id IS NOT NULL AND rfq_id IS NOT NULL))
);
CREATE TABLE gfl_monitor_jobs (
 id uuid PRIMARY KEY, monitor_id uuid NOT NULL REFERENCES gfl_monitors(id), baseline_version integer NOT NULL,
 request_key uuid NOT NULL, state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','RUNNING','SUCCEEDED','FAILED','CANCELLED')),
 attempts integer NOT NULL DEFAULT 0, max_attempts integer NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 5),
 available_at timestamptz NOT NULL DEFAULT now(), lease_token uuid, lease_until timestamptz, error text,
 created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz, UNIQUE(monitor_id,request_key)
);
CREATE INDEX gfl_jobs_claim ON gfl_monitor_jobs(state,available_at,lease_until);
CREATE TABLE gfl_observations (
 id uuid PRIMARY KEY, monitor_id uuid NOT NULL REFERENCES gfl_monitors(id), baseline_version integer NOT NULL,
 source_hash text NOT NULL, baseline jsonb NOT NULL, published jsonb NOT NULL, result jsonb NOT NULL,
 source_mode text NOT NULL CHECK(source_mode='MOCK'), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(monitor_id,baseline_version,source_hash)
);
CREATE TABLE gfl_alerts (
 id uuid PRIMARY KEY, monitor_id uuid NOT NULL REFERENCES gfl_monitors(id), observation_id uuid NOT NULL REFERENCES gfl_observations(id),
 baseline_version integer NOT NULL, result_hash text NOT NULL, result jsonb NOT NULL,
 state text NOT NULL DEFAULT 'OPEN' CHECK(state IN ('OPEN','REVIEWED','RESOLVED')), version integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(monitor_id,baseline_version,result_hash)
);
CREATE TABLE gfl_alert_actions (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, alert_id uuid NOT NULL REFERENCES gfl_alerts(id), version integer NOT NULL,
 actor_id uuid NOT NULL REFERENCES gfl_users(id), state text NOT NULL CHECK(state IN ('OPEN','REVIEWED','RESOLVED')),
 note text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(alert_id,version)
);
CREATE TABLE gfl_quota_buckets (api text PRIMARY KEY);
CREATE TABLE gfl_quota_calls (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, api text NOT NULL REFERENCES gfl_quota_buckets(api), at_ms bigint NOT NULL, purpose text NOT NULL CHECK(purpose IN ('MANUAL','MONITORING')), import_key text UNIQUE);
CREATE INDEX gfl_quota_window ON gfl_quota_calls(api,at_ms);
CREATE FUNCTION gfl_shipping_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND current_setting('gfl.test_reset',true)='true' THEN
  IF TG_TABLE_NAME='gfl_shipment_events' AND EXISTS(SELECT 1 FROM gfl_shipments WHERE id=(to_jsonb(OLD)->>'shipment_id')::uuid AND data_kind='TEST') THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME='gfl_observations' AND EXISTS(SELECT 1 FROM gfl_monitors WHERE id=(to_jsonb(OLD)->>'monitor_id')::uuid AND data_kind='TEST') THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME='gfl_alert_actions' AND EXISTS(SELECT 1 FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id WHERE a.id=(to_jsonb(OLD)->>'alert_id')::uuid AND m.data_kind='TEST') THEN RETURN OLD; END IF;
 END IF;
 RAISE EXCEPTION 'Shipping history is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER gfl_shipment_events_guard BEFORE UPDATE OR DELETE ON gfl_shipment_events FOR EACH ROW EXECUTE FUNCTION gfl_shipping_history_guard();
CREATE TRIGGER gfl_observations_guard BEFORE UPDATE OR DELETE ON gfl_observations FOR EACH ROW EXECUTE FUNCTION gfl_shipping_history_guard();
CREATE TRIGGER gfl_alert_actions_guard BEFORE UPDATE OR DELETE ON gfl_alert_actions FOR EACH ROW EXECUTE FUNCTION gfl_shipping_history_guard();
CREATE FUNCTION gfl_shipping_link_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE q record;
BEGIN
 IF TG_OP='UPDATE' AND (NEW.quote_revision_id IS DISTINCT FROM OLD.quote_revision_id OR NEW.quote_snapshot IS DISTINCT FROM OLD.quote_snapshot OR NEW.customer_id<>OLD.customer_id OR (TG_TABLE_NAME='gfl_shipments' AND to_jsonb(NEW)->'booking_id' IS DISTINCT FROM to_jsonb(OLD)->'booking_id')) THEN RAISE EXCEPTION 'Historical links are immutable' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' AND NEW.quote_revision_id IS NOT NULL THEN
  SELECT r.*,t.customer_id,t.data_kind,t.evidence INTO q FROM gfl_quote_revisions r JOIN gfl_quotes t ON t.id=r.quote_id WHERE r.id=NEW.quote_revision_id;
  IF NOT FOUND OR q.issued_at IS NULL OR q.customer_id<>NEW.customer_id OR q.data_kind<>NEW.data_kind THEN RAISE EXCEPTION 'Invalid issued quotation link' USING ERRCODE='23514'; END IF;
  NEW.quote_snapshot=jsonb_build_object('revision',to_jsonb(q),'evidence',q.evidence);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER gfl_booking_link_guard BEFORE INSERT OR UPDATE ON gfl_bookings FOR EACH ROW EXECUTE FUNCTION gfl_shipping_link_guard();
CREATE TRIGGER gfl_shipment_link_guard BEFORE INSERT OR UPDATE ON gfl_shipments FOR EACH ROW EXECUTE FUNCTION gfl_shipping_link_guard();
