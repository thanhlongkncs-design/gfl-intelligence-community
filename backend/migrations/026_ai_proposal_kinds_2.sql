-- GFL AI Agent Đợt 2: customer/contact CRUD, hide/restore a record, manual T&T refresh and
-- marking a request reviewed, all already open in the chat — always staff-confirmed.
ALTER TABLE gfl_ai_proposals DROP CONSTRAINT gfl_ai_proposals_kind_check;
ALTER TABLE gfl_ai_proposals ADD CONSTRAINT gfl_ai_proposals_kind_check
 CHECK(kind IN (
   'SEARCH_OPTIONS','WATCH_OPTION','WATCH_EDIT','RFQ_ASSIGN_CUSTOMER','RFQ_EDIT','ALERT_RESOLVE',
   'CUSTOMER_CREATE','CUSTOMER_EDIT','CONTACT_CREATE','RECORD_VISIBILITY','TRACKING_REFRESH','RFQ_REVIEW_CONFIRM'
 ));
