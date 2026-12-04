-- Saved carrier quotations can now be removed from a staff member's own list (soft delete, like the other
-- record types). The Hapag-Lloyd ledger itself is never changed. Forward-only: widens one CHECK.
ALTER TABLE gfl_record_visibility DROP CONSTRAINT gfl_record_visibility_entity_type_check;
ALTER TABLE gfl_record_visibility ADD CONSTRAINT gfl_record_visibility_entity_type_check
 CHECK(entity_type IN ('REQUEST','QUOTE','SHIPMENT','WATCH','NOTIFICATION','CARRIER_QUOTATION'));
