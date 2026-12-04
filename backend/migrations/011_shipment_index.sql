-- Shipment Index: keyset pages per data kind and the joins its attention fact and
-- the batched T&T summary read use. Indexes only; no data or constraint changes.
CREATE INDEX gfl_shipments_created_page ON gfl_shipments(data_kind, created_at DESC, id DESC);
CREATE INDEX gfl_shipments_updated_page ON gfl_shipments(data_kind, updated_at DESC, id DESC);
CREATE INDEX gfl_shipments_reference_page ON gfl_shipments(data_kind, reference, id);
CREATE INDEX gfl_monitors_shipment ON gfl_monitors(shipment_id) WHERE shipment_id IS NOT NULL;
CREATE INDEX gfl_alerts_monitor_open ON gfl_alerts(monitor_id) WHERE state<>'RESOLVED';
CREATE INDEX gfl_tracking_refreshes_latest ON gfl_tracking_refreshes(shipment_id, source_mode, id DESC);
