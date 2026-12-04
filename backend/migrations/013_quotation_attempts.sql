-- Ledger for Hapag-Lloyd POST /quotations. One row per staff review ("PREPARED") and, once the
-- staff member confirms, the carrier outcome. Each review can be confirmed exactly once (a
-- double click never sends twice); staff may deliberately repeat a quotation for the same offer
-- after a new review, and earlier attempts are shown to them as a warning, not enforced as a block.
-- The carrier acknowledgement itself is additionally stored as immutable evidence in
-- gfl_carrier_quotations by the same transaction.
CREATE TABLE gfl_quotation_attempts (
 id uuid PRIMARY KEY,
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source_mode text NOT NULL CHECK(source_mode IN ('MOCK','LIVE')),
 carrier_code text NOT NULL DEFAULT 'HLCU',
 offer_key text NOT NULL,
 requested_by uuid NOT NULL REFERENCES gfl_users(id),
 status text NOT NULL CHECK(status IN ('PREPARED','IN_PROGRESS','CREATED','UNKNOWN','REJECTED')),
 request jsonb NOT NULL CHECK(jsonb_typeof(request)='object'),
 preview jsonb NOT NULL CHECK(jsonb_typeof(preview)='object'),
 expires_at timestamptz NOT NULL,
 claimed_at timestamptz,
 completed_at timestamptz,
 quotation_number text,
 acknowledgement jsonb,
 error_code text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(data_kind<>'TEST' OR source_mode='MOCK'),
 CHECK(status<>'CREATED' OR (quotation_number IS NOT NULL AND acknowledgement IS NOT NULL))
);
CREATE INDEX gfl_quotation_attempts_offer ON gfl_quotation_attempts(data_kind, carrier_code, offer_key, created_at DESC);
