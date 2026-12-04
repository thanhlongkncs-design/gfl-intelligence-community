-- Apply as migration owner AFTER migrations. Provision login secrets separately.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO gfl_runtime, gfl_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO gfl_runtime, gfl_backup;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gfl_runtime;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO gfl_backup;
GRANT INSERT, UPDATE ON gfl_sessions, gfl_customers, gfl_contacts, gfl_rfqs,
 gfl_quote_revisions, gfl_bookings, gfl_shipments, gfl_monitors, gfl_monitor_jobs,
 gfl_alerts, gfl_worker_heartbeats, gfl_quota_buckets TO gfl_runtime;
GRANT INSERT ON gfl_history, gfl_searches, gfl_quotes, gfl_quote_events,
 gfl_shipment_events, gfl_observations, gfl_alert_actions, gfl_quota_calls TO gfl_runtime;
-- Parent quotation row locks require UPDATE privilege; the immutable trigger
-- still forbids changing historical evidence. No history DELETE is granted.
GRANT UPDATE ON gfl_quotes TO gfl_runtime;
GRANT DELETE ON gfl_sessions, gfl_worker_heartbeats TO gfl_runtime;
-- Runtime is not an owner/superuser and cannot ALTER/DROP history triggers.
-- Migration ledger and users are read-only; staff provisioning/reset uses owner CLI.
-- Reapply after each migration/restore under the same object owner.

-- Carrier evidence is append-only. Imports use the owner CLI; runtime never changes imported rows.
GRANT INSERT ON gfl_schedule_snapshots,gfl_vessel_publications,gfl_rate_offers,gfl_carrier_quotations TO gfl_runtime;

-- Manual Track & Trace refreshes append observations; triggers forbid edits/deletes.
GRANT INSERT ON gfl_tracking_events,gfl_tracking_refreshes TO gfl_runtime;
-- Derived "needs attention" fact per shipment and tracking mode (migration 012): the same
-- T&T write paths upsert it. Derived data only, so no DELETE; `db:migrate` re-derives it.
GRANT INSERT, UPDATE ON gfl_shipment_tracking_attention TO gfl_runtime;

-- Per-user watch state (migration 013): runtime changes a user's own subscription; no DELETE (CLOSED keeps history).
GRANT INSERT, UPDATE ON gfl_watch_subscriptions TO gfl_runtime;

-- Watch engine (migration 015): runtime writes notifications (INSERT) and marks them read (UPDATE); never DELETE.
GRANT INSERT, UPDATE ON gfl_notifications TO gfl_runtime;
-- Batch C device/preferences and durable delivery state; history remains append-only.
GRANT INSERT, UPDATE ON gfl_push_subscriptions,gfl_notification_prefs,gfl_push_outbox TO gfl_runtime;

-- Authenticated carrier settings; allowlist and runtime gates remain server-enforced.
GRANT INSERT, UPDATE ON gfl_carrier_settings TO gfl_runtime;
-- Admin runtime settings and write-only credentials (ciphertext); history is append-only (no UPDATE/DELETE).
GRANT INSERT, UPDATE ON gfl_carrier_runtime_settings TO gfl_runtime;
GRANT INSERT, UPDATE ON gfl_carrier_credentials TO gfl_runtime;
GRANT INSERT ON gfl_carrier_setting_events TO gfl_runtime;
-- Staff-reviewed prepare/confirm must be able to append/settle the existing quotation ledger.
GRANT INSERT, UPDATE ON gfl_quotation_attempts TO gfl_runtime;
