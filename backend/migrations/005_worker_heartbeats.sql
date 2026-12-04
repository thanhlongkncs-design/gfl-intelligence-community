-- Runtime diagnostics only; no copied business facts or lifecycle state.
CREATE TABLE gfl_worker_heartbeats (
 worker_id uuid PRIMARY KEY,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 state text NOT NULL CHECK(state IN ('RUNNING','STOPPED'))
);
