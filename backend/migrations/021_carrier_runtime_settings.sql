-- Admin-managed Hapag-Lloyd runtime settings. Forward-only: adds tables, touches no business record.
-- NULL mode / account = "follow the environment". LIVE can never be stored for TEST data.
CREATE TABLE gfl_carrier_runtime_settings (
 carrier_code text NOT NULL CHECK(carrier_code ~ '^[A-Z0-9]{2,8}$'),
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 schedules_mode text CHECK(schedules_mode IN ('MOCK','LIVE')),
 prices_mode text CHECK(prices_mode IN ('MOCK','LIVE')),
 tracking_mode text CHECK(tracking_mode IN ('MOCK','LIVE')),
 account_email text CHECK(account_email IS NULL OR (length(account_email)<=254 AND account_email ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$')),
 version integer NOT NULL CHECK(version > 0),
 updated_by uuid NOT NULL REFERENCES gfl_users(id),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(data_kind<>'TEST' OR (coalesce(schedules_mode,'MOCK')='MOCK' AND coalesce(prices_mode,'MOCK')='MOCK' AND coalesce(tracking_mode,'MOCK')='MOCK')),
 PRIMARY KEY(carrier_code,data_kind)
);
-- Credentials are stored only as AES-256-GCM ciphertext (key held outside the database). No API ever returns them.
CREATE TABLE gfl_carrier_credentials (
 carrier_code text NOT NULL CHECK(carrier_code ~ '^[A-Z0-9]{2,8}$'),
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 scope text NOT NULL CHECK(scope IN ('SHARED','SCHEDULES','PRICES','TRACKING')),
 client_id_enc bytea NOT NULL,
 client_secret_enc bytea NOT NULL,
 version integer NOT NULL CHECK(version > 0),
 updated_by uuid NOT NULL REFERENCES gfl_users(id),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(data_kind<>'TEST'),
 PRIMARY KEY(carrier_code,data_kind,scope)
);
-- Append-only trail of who changed which setting. Never holds a secret or a credential value.
CREATE TABLE gfl_carrier_setting_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 carrier_code text NOT NULL,
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 actor_id uuid NOT NULL REFERENCES gfl_users(id),
 action text NOT NULL CHECK(action IN ('RUNTIME','CREDENTIALS')),
 detail jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION gfl_carrier_setting_events_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Carrier setting history is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER gfl_carrier_setting_events_immutable BEFORE UPDATE OR DELETE ON gfl_carrier_setting_events
 FOR EACH ROW EXECUTE FUNCTION gfl_carrier_setting_events_guard();
