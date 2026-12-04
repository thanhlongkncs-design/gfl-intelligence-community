-- Operator consent is independent of environment authorization. No row means OFF.
CREATE TABLE gfl_carrier_settings (
 carrier_code text NOT NULL CHECK(carrier_code ~ '^[A-Z0-9]{2,8}$'),
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 live_quotations_enabled boolean NOT NULL DEFAULT false,
 version integer NOT NULL CHECK(version > 0),
 updated_by uuid NOT NULL REFERENCES gfl_users(id),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(data_kind<>'TEST' OR NOT live_quotations_enabled),
 PRIMARY KEY(carrier_code,data_kind)
);
