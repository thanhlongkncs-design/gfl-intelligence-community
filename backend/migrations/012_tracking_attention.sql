-- Evidence-derived "needs attention" fact per shipment and tracking mode, written by the
-- T&T write paths (manual refresh, reference changes) so the Shipment Index filter never
-- evaluates stored events. A derived cache, not evidence: the immutable refresh/event
-- history stays the authority and `db:migrate` re-derives missing rows.
CREATE TABLE gfl_shipment_tracking_attention (
 shipment_id uuid NOT NULL, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 source_mode text NOT NULL CHECK(source_mode IN ('MOCK','LIVE')),
 exceptions text[] NOT NULL DEFAULT '{}',
 attention_at timestamptz,
 evaluated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(shipment_id, source_mode),
 FOREIGN KEY(shipment_id,data_kind) REFERENCES gfl_shipments(id,data_kind) ON DELETE CASCADE,
 CHECK(data_kind<>'TEST' OR source_mode='MOCK')
);
