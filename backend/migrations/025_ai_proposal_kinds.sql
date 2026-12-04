-- GFL AI Agent extension: watches, requests and alerts already open in a chat can also be
-- proposed as an action (always staff-confirmed, same as SEARCH_OPTIONS/WATCH_OPTION).
ALTER TABLE gfl_ai_proposals DROP CONSTRAINT gfl_ai_proposals_kind_check;
ALTER TABLE gfl_ai_proposals ADD CONSTRAINT gfl_ai_proposals_kind_check
 CHECK(kind IN ('SEARCH_OPTIONS','WATCH_OPTION','WATCH_EDIT','RFQ_ASSIGN_CUSTOMER','RFQ_EDIT','ALERT_RESOLVE'));
