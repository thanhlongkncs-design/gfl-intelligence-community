-- GFL AI Agent: an AI suggestion becomes a durable, single-use proposal. Staff edits create
-- revisions; confirmation is an atomic claim (one execution even for simultaneous clicks).
-- Proposals never carry business values the server trusts: execution re-validates everything.
CREATE TABLE gfl_ai_proposals (
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES gfl_users(id),
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 thread_id uuid NOT NULL REFERENCES gfl_chat_threads(id) ON DELETE CASCADE,
 message_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('SEARCH_OPTIONS','WATCH_OPTION')),
 revision integer NOT NULL DEFAULT 1 CHECK(revision > 0),
 params jsonb NOT NULL CHECK(jsonb_typeof(params)='object'),
 evidence jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(evidence)='object'),
 status text NOT NULL DEFAULT 'PROPOSED'
  CHECK(status IN ('PROPOSED','EXECUTING','CONFIRMED','FAILED','UNCERTAIN','EXPIRED','DISMISSED')),
 result jsonb, error text, history jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(history)='array'),
 expires_at timestamptz NOT NULL, lease_until timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(message_id)
);
CREATE INDEX gfl_ai_proposal_thread ON gfl_ai_proposals(thread_id,created_at DESC);
-- Admin decision for background LIVE monitoring. NULL = follow MONITOR_LIVE_ENABLED.
-- TEST data never reads LIVE carriers (the worker uses MOCK for TEST monitors).
ALTER TABLE gfl_carrier_runtime_settings ADD COLUMN background_monitoring boolean;
ALTER TABLE gfl_carrier_runtime_settings ADD CONSTRAINT gfl_runtime_background_live
 CHECK(data_kind<>'TEST' OR background_monitoring IS NOT TRUE);
