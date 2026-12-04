-- Preserve 009 and its append-only records/checksum. An attempt is not proof of
-- complete membership: retain the last verified observation time independently.
ALTER TABLE gfl_tracking_refreshes DROP CONSTRAINT gfl_tracking_refreshes_http_status_check;
ALTER TABLE gfl_tracking_refreshes ALTER COLUMN http_status DROP NOT NULL;
ALTER TABLE gfl_tracking_refreshes ADD CONSTRAINT gfl_tracking_refreshes_http_status_check
 CHECK(http_status BETWEEN 100 AND 599);
ALTER TABLE gfl_tracking_refreshes ADD COLUMN outcome text NOT NULL DEFAULT 'COMPLETE'
 CHECK(outcome IN ('COMPLETE','NO_NEW_DATA','PARTIAL','FAILED'));
ALTER TABLE gfl_tracking_refreshes ADD COLUMN message text;
ALTER TABLE gfl_tracking_refreshes ADD COLUMN evidence_observed_at timestamptz;
-- Old 204/404 full refreshes may already have discarded membership. Do not rewrite
-- immutable history or retroactively call those empty responses authoritative.
ALTER TABLE gfl_tracking_refreshes ALTER COLUMN outcome DROP DEFAULT;
