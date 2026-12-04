CREATE TABLE gfl_users (
  id uuid PRIMARY KEY, email text NOT NULL UNIQUE CHECK(email = lower(email)),
  password_hash text NOT NULL, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE gfl_sessions (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp NOT NULL);
CREATE INDEX gfl_sessions_expire ON gfl_sessions(expire);
CREATE TABLE gfl_customers (
  id uuid PRIMARY KEY, name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 200), notes text NOT NULL DEFAULT '',
  data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')), fixture_origin text UNIQUE,
  version integer NOT NULL DEFAULT 1 CHECK(version > 0), created_by uuid REFERENCES gfl_users(id), updated_by uuid REFERENCES gfl_users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id, data_kind)
);
CREATE TABLE gfl_contacts (
  id uuid PRIMARY KEY, customer_id uuid NOT NULL, name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 200), email text NOT NULL DEFAULT '',
  data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')), fixture_origin text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id, customer_id, data_kind),
  FOREIGN KEY(customer_id, data_kind) REFERENCES gfl_customers(id, data_kind)
);
CREATE INDEX gfl_contacts_customer ON gfl_contacts(customer_id);
CREATE TABLE gfl_rfqs (
  id uuid PRIMARY KEY, customer_id uuid NOT NULL, contact_id uuid,
  subject text NOT NULL CHECK(length(trim(subject)) BETWEEN 1 AND 500), original_text text NOT NULL,
  status text NOT NULL CHECK(status IN ('UNANALYZED','ANALYZED','SAVED')), extracted jsonb NOT NULL CHECK(jsonb_typeof(extracted) = 'object'),
  confirmations jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(confirmations) = 'object'),
  data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')), fixture_origin text UNIQUE,
  version integer NOT NULL DEFAULT 1 CHECK(version > 0), created_by uuid REFERENCES gfl_users(id), updated_by uuid REFERENCES gfl_users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(customer_id, data_kind) REFERENCES gfl_customers(id, data_kind),
  FOREIGN KEY(contact_id, customer_id, data_kind) REFERENCES gfl_contacts(id, customer_id, data_kind)
);
CREATE INDEX gfl_rfqs_customer ON gfl_rfqs(customer_id);
CREATE TABLE gfl_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, entity_id uuid NOT NULL, entity_type text NOT NULL CHECK(entity_type IN ('customer','contact','rfq')),
  actor_id uuid REFERENCES gfl_users(id), version integer NOT NULL, snapshot jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(), UNIQUE(entity_type, entity_id, version)
);
