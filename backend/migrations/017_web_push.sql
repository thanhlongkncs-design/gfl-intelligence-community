-- Batch C: delivery channel only; notification history and monitor lock protocol are unchanged.
CREATE TABLE gfl_push_subscriptions (
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES gfl_users(id),
 endpoint text NOT NULL UNIQUE CHECK(length(endpoint) <= 2048),
 keys jsonb NOT NULL CHECK(jsonb_typeof(keys)='object'),
 label text NOT NULL CHECK(length(label) BETWEEN 1 AND 80),
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 revoked_at timestamptz
);
CREATE INDEX gfl_push_user ON gfl_push_subscriptions(user_id) WHERE revoked_at IS NULL;
CREATE TABLE gfl_notification_prefs (
 user_id uuid PRIMARY KEY REFERENCES gfl_users(id),
 prefs jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(prefs)='object'),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE gfl_push_outbox (
 id uuid PRIMARY KEY,
 notification_id uuid NOT NULL REFERENCES gfl_notifications(id) ON DELETE CASCADE,
 device_id uuid NOT NULL REFERENCES gfl_push_subscriptions(id),
 device_version integer NOT NULL,
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','RUNNING','SENT','SKIPPED','FAILED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 available_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
 lease_token uuid,
 lease_until timestamptz,
 last_code text CHECK(last_code IN ('EXPIRED','INELIGIBLE','GONE','RETRY','REJECTED','EXHAUSTED')),
 created_at timestamptz NOT NULL DEFAULT now(),
 completed_at timestamptz,
 UNIQUE(notification_id,device_id),
 CHECK((state='RUNNING') = (lease_token IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX gfl_push_due ON gfl_push_outbox(data_kind,available_at) WHERE state='PENDING';
CREATE INDEX gfl_push_leased ON gfl_push_outbox(lease_until) WHERE state='RUNNING';
