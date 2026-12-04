-- Smart Alerts: job reliability and a repair for private-scope subscriptions.

-- A job whose carrier call has started is never re-run by another worker after a lease loss (a
-- re-run would spend the quota again); it fails instead and the next interval checks again.
ALTER TABLE gfl_monitor_jobs ADD COLUMN external_call_at timestamptz;

-- Repair step 2 for databases that applied the first release of 013 (see 014): a watch with no
-- request and no customer is private to its creator, and no legitimate path subscribes anyone else
-- to it (joining requires the same request/customer scope, workspace-owned monitors have no creator).
-- A non-creator subscription on such a monitor is therefore a leak from the first release's
-- context-blind merge; it is removed (the monitor, its evidence and the creator's state are untouched).
DELETE FROM gfl_watch_subscriptions w USING gfl_monitors m
WHERE m.id = w.monitor_id AND m.merged_into IS NULL AND m.fixture_origin IS NULL
  AND m.target_kind IN ('ITINERARY', 'ROUTE_REQUIREMENT')
  AND m.created_by IS NOT NULL AND m.rfq_id IS NULL AND m.customer_id IS NULL
  AND w.user_id <> m.created_by;
SELECT gfl_sync_monitor_state(m.id) FROM gfl_monitors m WHERE m.merged_into IS NULL;
