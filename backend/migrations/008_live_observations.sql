-- B2: manual LIVE schedule checks may store observations. Source mode must stay
-- consistent with the monitor's data kind (same rule as the carrier evidence
-- tables in 006): TEST monitors only ever observe MOCK sources; LIVE monitors
-- may observe MOCK or LIVE. The background worker remains TEST-only.
ALTER TABLE gfl_observations DROP CONSTRAINT gfl_observations_source_mode_check;
ALTER TABLE gfl_observations ADD CONSTRAINT gfl_observations_source_mode_check
  CHECK(source_mode IN ('MOCK','LIVE'));
CREATE FUNCTION gfl_observation_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_mode='LIVE' AND NOT EXISTS(
    SELECT 1 FROM gfl_monitors WHERE id=NEW.monitor_id AND data_kind='LIVE'
  ) THEN
    RAISE EXCEPTION 'LIVE observation requires a LIVE monitor' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gfl_observation_source_guard BEFORE INSERT ON gfl_observations
  FOR EACH ROW EXECUTE FUNCTION gfl_observation_source_guard();
-- Provenance is per source: a LIVE check on a LIVE monitor that publishes the
-- same content as an earlier MOCK observation (e.g. an empty list) is its own
-- append-only record, never the MOCK row. Dedup stays per (monitor, baseline,
-- source mode, content hash).
ALTER TABLE gfl_observations DROP CONSTRAINT gfl_observations_monitor_id_baseline_version_source_hash_key;
ALTER TABLE gfl_observations ADD CONSTRAINT gfl_observations_source_content_key
  UNIQUE(monitor_id,baseline_version,source_mode,source_hash);
