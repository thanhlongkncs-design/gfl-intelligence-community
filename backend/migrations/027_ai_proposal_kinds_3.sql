-- GFL AI Agent Đợt 3: create/issue a customer quote from an option already shown in this
-- chat, and record/update a shipment — always staff-confirmed.
ALTER TABLE gfl_ai_proposals DROP CONSTRAINT gfl_ai_proposals_kind_check;
ALTER TABLE gfl_ai_proposals ADD CONSTRAINT gfl_ai_proposals_kind_check
 CHECK(kind IN (
   'SEARCH_OPTIONS','WATCH_OPTION','WATCH_EDIT','RFQ_ASSIGN_CUSTOMER','RFQ_EDIT','ALERT_RESOLVE',
   'CUSTOMER_CREATE','CUSTOMER_EDIT','CONTACT_CREATE','RECORD_VISIBILITY','TRACKING_REFRESH','RFQ_REVIEW_CONFIRM',
   'QUOTE_CUSTOMER','SHIPMENT_CREATE','SHIPMENT_UPDATE'
 ));
