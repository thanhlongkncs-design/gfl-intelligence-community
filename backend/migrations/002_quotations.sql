CREATE TABLE gfl_searches (
 id uuid PRIMARY KEY, rfq_id uuid REFERENCES gfl_rfqs(id), rfq_version integer, rfq_snapshot jsonb,
 filters jsonb NOT NULL, context jsonb NOT NULL, schedules jsonb NOT NULL, offers jsonb NOT NULL,
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')), created_by uuid REFERENCES gfl_users(id),
 created_at timestamptz NOT NULL DEFAULT now(), fixture_origin text UNIQUE,
 CHECK ((rfq_id IS NULL) = (rfq_version IS NULL))
);
CREATE TABLE gfl_quotes (
 id uuid PRIMARY KEY, customer_id uuid NOT NULL REFERENCES gfl_customers(id), search_id uuid NOT NULL REFERENCES gfl_searches(id),
 schedule_id text NOT NULL, evidence jsonb NOT NULL, data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 created_by uuid REFERENCES gfl_users(id), created_at timestamptz NOT NULL DEFAULT now(), fixture_origin text UNIQUE
);
CREATE TABLE gfl_quote_revisions (
 id uuid PRIMARY KEY, quote_id uuid NOT NULL REFERENCES gfl_quotes(id), revision integer NOT NULL CHECK(revision>0),
 version integer NOT NULL DEFAULT 1, markup numeric(18,2) NOT NULL CHECK(markup>=0), notes text NOT NULL DEFAULT '',
 calculation jsonb NOT NULL, issued_at timestamptz, issued_by uuid REFERENCES gfl_users(id),
 created_by uuid REFERENCES gfl_users(id), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(quote_id,revision), CHECK((issued_at IS NULL) = (issued_by IS NULL))
);
CREATE TABLE gfl_quote_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, revision_id uuid NOT NULL REFERENCES gfl_quote_revisions(id),
 actor_id uuid REFERENCES gfl_users(id), action text NOT NULL, snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION gfl_immutable_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND current_setting('gfl.test_reset',true)='true' AND OLD.data_kind='TEST' THEN RETURN OLD; END IF;
 RAISE EXCEPTION 'Saved evidence is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER gfl_search_immutable BEFORE UPDATE OR DELETE ON gfl_searches FOR EACH ROW EXECUTE FUNCTION gfl_immutable_evidence();
CREATE TRIGGER gfl_quote_immutable BEFORE UPDATE OR DELETE ON gfl_quotes FOR EACH ROW EXECUTE FUNCTION gfl_immutable_evidence();
CREATE FUNCTION gfl_issued_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND current_setting('gfl.test_reset',true)='true' AND EXISTS(SELECT 1 FROM gfl_quotes WHERE id=OLD.quote_id AND data_kind='TEST') THEN RETURN OLD; END IF;
 IF OLD.issued_at IS NOT NULL THEN RAISE EXCEPTION 'Issued revision is immutable' USING ERRCODE='23514'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER gfl_revision_immutable BEFORE UPDATE OR DELETE ON gfl_quote_revisions FOR EACH ROW EXECUTE FUNCTION gfl_issued_immutable();
CREATE FUNCTION gfl_event_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND current_setting('gfl.test_reset',true)='true' AND EXISTS(SELECT 1 FROM gfl_quote_revisions r JOIN gfl_quotes q ON q.id=r.quote_id WHERE r.id=OLD.revision_id AND q.data_kind='TEST') THEN RETURN OLD; END IF;
 RAISE EXCEPTION 'Quotation history is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER gfl_event_immutable BEFORE UPDATE OR DELETE ON gfl_quote_events FOR EACH ROW EXECUTE FUNCTION gfl_event_immutable();
ALTER TABLE gfl_searches ADD CONSTRAINT gfl_search_kind_key UNIQUE(id,data_kind);
ALTER TABLE gfl_rfqs ADD CONSTRAINT gfl_rfq_kind_key UNIQUE(id,data_kind);
ALTER TABLE gfl_searches ADD CONSTRAINT gfl_search_rfq_kind_fk FOREIGN KEY(rfq_id,data_kind) REFERENCES gfl_rfqs(id,data_kind);
ALTER TABLE gfl_quotes ADD CONSTRAINT gfl_quote_customer_kind_fk FOREIGN KEY(customer_id,data_kind) REFERENCES gfl_customers(id,data_kind);
ALTER TABLE gfl_quotes ADD CONSTRAINT gfl_quote_search_kind_fk FOREIGN KEY(search_id,data_kind) REFERENCES gfl_searches(id,data_kind);
