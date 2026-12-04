-- Keep booked identity/quotation links fixed; allow audited corrections to the
-- manually entered reference through the existing shipment aggregate.
ALTER TABLE gfl_bookings ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK(version>0);
ALTER TABLE gfl_bookings ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
