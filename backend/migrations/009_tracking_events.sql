-- T&T observations retain revisions: provider IDs identify events, NOT immutable
-- content. Full refresh membership preserves removals without deleting evidence.
ALTER TABLE gfl_shipments ADD COLUMN tracking_references jsonb NOT NULL DEFAULT '[]'
 CHECK(jsonb_typeof(tracking_references)='array');
ALTER TABLE gfl_shipments ADD COLUMN tracking_baseline jsonb;
ALTER TABLE gfl_shipments ADD COLUMN tracking_baseline_captured boolean NOT NULL DEFAULT false;
ALTER TABLE gfl_shipment_events DROP CONSTRAINT gfl_shipment_events_source_check;
ALTER TABLE gfl_shipment_events ADD CONSTRAINT gfl_shipment_events_source_check
 CHECK(source IN ('USER_ACTION','TEST_SEED','CARRIER_TNT'));
CREATE FUNCTION gfl_tracking_baseline_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.tracking_baseline_captured AND (NEW.tracking_baseline IS DISTINCT FROM OLD.tracking_baseline OR NOT NEW.tracking_baseline_captured) THEN
  RAISE EXCEPTION 'Tracking baseline is immutable' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER gfl_tracking_baseline_guard BEFORE UPDATE ON gfl_shipments
 FOR EACH ROW EXECUTE FUNCTION gfl_tracking_baseline_guard();
CREATE TABLE gfl_tracking_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 shipment_id uuid NOT NULL, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source_mode text NOT NULL CHECK(source_mode IN ('MOCK','LIVE')), carrier_code text NOT NULL CHECK(carrier_code='HLCU'),
 identity_key text NOT NULL, provider_event_id text, content_hash text NOT NULL,
 milestone_key text NOT NULL, classifier text NOT NULL CHECK(classifier IN ('ACT','EST','PLN')),
 event_time timestamptz NOT NULL, event_offset text NOT NULL, event_created_at timestamptz NOT NULL,
 received_at timestamptz NOT NULL, normalized jsonb NOT NULL, raw_payload jsonb NOT NULL,
 FOREIGN KEY(shipment_id,data_kind) REFERENCES gfl_shipments(id,data_kind) ON DELETE CASCADE,
 CHECK(data_kind<>'TEST' OR source_mode='MOCK'),
 UNIQUE(shipment_id,source_mode,carrier_code,identity_key,content_hash)
);
CREATE INDEX gfl_tracking_events_history ON gfl_tracking_events(shipment_id,source_mode,id);
CREATE TABLE gfl_tracking_refreshes (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 shipment_id uuid NOT NULL, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source_mode text NOT NULL CHECK(source_mode IN ('MOCK','LIVE')), reference jsonb NOT NULL,
 full_refresh boolean NOT NULL, incremental_since timestamptz, received_at timestamptz NOT NULL,
 http_status integer NOT NULL CHECK(http_status IN (200,204,404)), config_fingerprint text NOT NULL,
 current_events jsonb NOT NULL, schedule_estimates jsonb NOT NULL DEFAULT '[]',
 FOREIGN KEY(shipment_id,data_kind) REFERENCES gfl_shipments(id,data_kind) ON DELETE CASCADE,
 CHECK(data_kind<>'TEST' OR source_mode='MOCK')
);
CREATE FUNCTION gfl_tracking_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND OLD.data_kind='TEST' AND current_setting('gfl.test_reset',true)='true' THEN RETURN OLD; END IF;
 RAISE EXCEPTION 'Tracking history is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER gfl_tracking_events_guard BEFORE UPDATE OR DELETE ON gfl_tracking_events
 FOR EACH ROW EXECUTE FUNCTION gfl_tracking_history_guard();
CREATE TRIGGER gfl_tracking_refreshes_guard BEFORE UPDATE OR DELETE ON gfl_tracking_refreshes
 FOR EACH ROW EXECUTE FUNCTION gfl_tracking_history_guard();
