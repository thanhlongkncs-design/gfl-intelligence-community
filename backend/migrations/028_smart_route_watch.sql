CREATE OR REPLACE FUNCTION gfl_watch_identity(kind text, shipment uuid, scope text, b jsonb) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE kind
  WHEN 'SHIPMENT' THEN 'S|' || coalesce(shipment::text, '')
  WHEN 'ROUTE_REQUIREMENT' THEN 'R|' || scope || '|' || upper(coalesce(b->>'polCode', '')) || '|' ||
   upper(coalesce(b->>'podCode', '')) || '|' || coalesce(b->>'etdFrom', '') || '|' || coalesce(b->>'etdTo', '') || '|' ||
   coalesce(b->>'latestEta', '') || '|' || coalesce(b->>'maxTransshipments', '') || '|' || upper(coalesce(b->>'carrierCode', 'ALL')) ||
   CASE WHEN b ? 'rule' THEN '|smart:' || md5((b->'rule')::text) ELSE '' END
  ELSE 'I|' || scope || '|' || upper(coalesce(b->>'carrierCode', '')) || '|' ||
   upper(coalesce(b->>'carrierServiceCode', '')) || '|' || lower(trim(coalesce(b->>'vesselName', ''))) || '|' ||
   lower(trim(coalesce(b->>'voyage', ''))) || '|' || upper(coalesce(b->>'polCode', '')) || '|' ||
   upper(coalesce(b->>'podCode', '')) || '|' || trim(coalesce(b->>'baselineEtd', '')) ||
   CASE WHEN b ? 'request' THEN '|q:' || md5((b->'request')::text) ELSE '' END
 END
$$;

ALTER TABLE gfl_ai_proposals DROP CONSTRAINT gfl_ai_proposals_kind_check;
ALTER TABLE gfl_ai_proposals ADD CONSTRAINT gfl_ai_proposals_kind_check
 CHECK(kind IN (
   'SEARCH_OPTIONS','WATCH_OPTION','WATCH_EDIT','WATCH_ROUTE','RFQ_ASSIGN_CUSTOMER','RFQ_EDIT','ALERT_RESOLVE',
   'CUSTOMER_CREATE','CUSTOMER_EDIT','CONTACT_CREATE','RECORD_VISIBILITY','TRACKING_REFRESH','RFQ_REVIEW_CONFIRM',
   'QUOTE_CUSTOMER','SHIPMENT_CREATE','SHIPMENT_UPDATE'
 ));
