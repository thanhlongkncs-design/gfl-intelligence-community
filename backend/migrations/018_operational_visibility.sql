-- Personal list cleanup never deletes operational or immutable audit evidence.
CREATE TABLE gfl_record_visibility (
 user_id uuid NOT NULL REFERENCES gfl_users(id),
 entity_type text NOT NULL CHECK(entity_type IN ('REQUEST','QUOTE','SHIPMENT','WATCH','NOTIFICATION')),
 entity_id uuid NOT NULL,
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 hidden_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,entity_type,entity_id,data_kind)
);
ALTER TABLE gfl_shipments
 ADD COLUMN expected_equipment_count integer CHECK(expected_equipment_count BETWEEN 1 AND 10000),
 ADD COLUMN expected_equipment_source text CHECK(expected_equipment_source='STAFF_INPUT'),
 ADD COLUMN expected_equipment_confirmed_by uuid REFERENCES gfl_users(id),
 ADD COLUMN expected_equipment_confirmed_at timestamptz,
 ADD CONSTRAINT gfl_expected_equipment_attestation CHECK(
   (expected_equipment_count IS NULL AND expected_equipment_source IS NULL AND expected_equipment_confirmed_by IS NULL AND expected_equipment_confirmed_at IS NULL)
   OR (expected_equipment_count IS NOT NULL AND expected_equipment_source='STAFF_INPUT' AND expected_equipment_source IS NOT NULL AND expected_equipment_confirmed_by IS NOT NULL AND expected_equipment_confirmed_at IS NOT NULL));
