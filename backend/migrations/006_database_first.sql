-- Additive carrier evidence and import provenance. Existing histories are unchanged.
CREATE TABLE gfl_schedule_snapshots (
 id uuid PRIMARY KEY, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source_mode text NOT NULL CHECK(source_mode IN ('MOCK','LIVE')),
 provider text NOT NULL, original_id text NOT NULL, origin_key text NOT NULL UNIQUE,
 variant text NOT NULL DEFAULT 'current', payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 raw_payload jsonb, context jsonb NOT NULL DEFAULT '{}', payload_hash text NOT NULL,
 published_at timestamptz, imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,data_kind), CHECK(data_kind<>'TEST' OR source_mode='MOCK'),
 CHECK(NOT(payload ? 'sourceMode') OR payload->>'sourceMode'=source_mode)
);
CREATE INDEX gfl_schedule_snapshots_lookup ON gfl_schedule_snapshots(data_kind,source_mode,variant,provider);
CREATE TRIGGER gfl_schedule_snapshots_immutable BEFORE UPDATE OR DELETE ON gfl_schedule_snapshots
 FOR EACH ROW EXECUTE FUNCTION gfl_immutable_evidence();
CREATE TABLE gfl_vessel_publications (
 id uuid PRIMARY KEY, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source_mode text NOT NULL CHECK(source_mode IN ('MOCK','LIVE')),
 provider text NOT NULL, original_id text NOT NULL, origin_key text NOT NULL UNIQUE,
 variant text NOT NULL DEFAULT 'current', payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 raw_payload jsonb, context jsonb NOT NULL DEFAULT '{}', payload_hash text NOT NULL,
 published_at timestamptz, imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,data_kind), CHECK(data_kind<>'TEST' OR source_mode='MOCK'),
 CHECK(NOT(payload ? 'sourceMode') OR payload->>'sourceMode'=source_mode)
);
CREATE INDEX gfl_vessel_publications_lookup ON gfl_vessel_publications(data_kind,source_mode,variant,provider);
CREATE TRIGGER gfl_vessel_publications_immutable BEFORE UPDATE OR DELETE ON gfl_vessel_publications
 FOR EACH ROW EXECUTE FUNCTION gfl_immutable_evidence();
CREATE TABLE gfl_rate_offers (
 id uuid PRIMARY KEY, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source_mode text NOT NULL CHECK(source_mode IN ('MOCK','LIVE')),
 provider text NOT NULL, original_id text NOT NULL, origin_key text NOT NULL UNIQUE,
 variant text NOT NULL DEFAULT 'current', payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 raw_payload jsonb, context jsonb NOT NULL DEFAULT '{}', payload_hash text NOT NULL,
 published_at timestamptz, imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,data_kind), CHECK(data_kind<>'TEST' OR source_mode='MOCK'),
 CHECK(NOT(payload ? 'sourceMode') OR payload->>'sourceMode'=source_mode)
);
CREATE INDEX gfl_rate_offers_lookup ON gfl_rate_offers(data_kind,source_mode,variant,provider);
CREATE TRIGGER gfl_rate_offers_immutable BEFORE UPDATE OR DELETE ON gfl_rate_offers
 FOR EACH ROW EXECUTE FUNCTION gfl_immutable_evidence();
CREATE TABLE gfl_carrier_quotations (
 id uuid PRIMARY KEY, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source_mode text NOT NULL CHECK(source_mode IN ('MOCK','LIVE')),
 provider text NOT NULL, original_id text NOT NULL, origin_key text NOT NULL UNIQUE,
 variant text NOT NULL DEFAULT 'current', payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 raw_payload jsonb, context jsonb NOT NULL DEFAULT '{}', payload_hash text NOT NULL,
 published_at timestamptz, imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,data_kind), CHECK(data_kind<>'TEST' OR source_mode='MOCK'),
 CHECK(NOT(payload ? 'sourceMode') OR payload->>'sourceMode'=source_mode)
);
CREATE INDEX gfl_carrier_quotations_lookup ON gfl_carrier_quotations(data_kind,source_mode,variant,provider);
CREATE TRIGGER gfl_carrier_quotations_immutable BEFORE UPDATE OR DELETE ON gfl_carrier_quotations
 FOR EACH ROW EXECUTE FUNCTION gfl_immutable_evidence();
CREATE TABLE gfl_import_manifests (
 version text PRIMARY KEY, checksum text NOT NULL, reconciliation jsonb NOT NULL, source_archive jsonb,
 imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE gfl_monitors ADD COLUMN target_kind text NOT NULL DEFAULT 'ITINERARY'
 CHECK(target_kind IN ('SHIPMENT','ITINERARY','ROUTE_REQUIREMENT'));
UPDATE gfl_monitors SET target_kind='SHIPMENT' WHERE shipment_id IS NOT NULL;
ALTER TABLE gfl_monitors ADD COLUMN customer_id uuid;
UPDATE gfl_monitors m SET customer_id=s.customer_id FROM gfl_shipments s WHERE m.shipment_id=s.id;
UPDATE gfl_monitors m SET customer_id=r.customer_id FROM gfl_rfqs r WHERE m.rfq_id=r.id;
ALTER TABLE gfl_monitors ADD CONSTRAINT gfl_monitor_customer_fk FOREIGN KEY(customer_id,data_kind) REFERENCES gfl_customers(id,data_kind);
ALTER TABLE gfl_monitors ADD COLUMN source_search_id uuid;
ALTER TABLE gfl_monitors ADD CONSTRAINT gfl_monitor_search_fk FOREIGN KEY(source_search_id,data_kind) REFERENCES gfl_searches(id,data_kind);
ALTER TABLE gfl_monitors ADD COLUMN source_schedule_id uuid;
ALTER TABLE gfl_monitors ADD CONSTRAINT gfl_monitor_schedule_fk FOREIGN KEY(source_schedule_id,data_kind) REFERENCES gfl_schedule_snapshots(id,data_kind);
ALTER TABLE gfl_monitors ADD COLUMN legacy_snapshot jsonb;
ALTER TABLE gfl_monitors ADD CONSTRAINT gfl_monitor_target_shape CHECK(
 (target_kind='SHIPMENT' AND shipment_id IS NOT NULL) OR
 (target_kind IN ('ITINERARY','ROUTE_REQUIREMENT') AND shipment_id IS NULL));
CREATE FUNCTION gfl_monitor_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.shipment_id IS DISTINCT FROM OLD.shipment_id
 OR NEW.rfq_id IS DISTINCT FROM OLD.rfq_id OR NEW.source_search_id IS DISTINCT FROM OLD.source_search_id
 OR NEW.source_schedule_id IS DISTINCT FROM OLD.source_schedule_id OR NEW.target_kind IS DISTINCT FROM OLD.target_kind
 OR NEW.legacy_snapshot IS DISTINCT FROM OLD.legacy_snapshot OR NEW.data_kind<>OLD.data_kind THEN
  RAISE EXCEPTION 'Monitoring source identity is immutable' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER gfl_monitor_source_immutable BEFORE UPDATE ON gfl_monitors
 FOR EACH ROW EXECUTE FUNCTION gfl_monitor_source_guard();
