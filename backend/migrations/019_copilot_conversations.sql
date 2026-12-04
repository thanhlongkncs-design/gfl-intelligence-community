-- Staff-private conversations; business record context is explicitly attached.
CREATE TABLE gfl_chat_threads (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES gfl_users(id),
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 context jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(context)='object'),
 archived boolean NOT NULL DEFAULT false,
 draft jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(draft)='object'),
 draft_version integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gfl_chat_thread_owner ON gfl_chat_threads(user_id,data_kind,updated_at DESC,id);
CREATE TABLE gfl_ai_attachments (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES gfl_users(id),
 data_kind text NOT NULL CHECK(data_kind IN ('TEST','LIVE')),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
 mime text NOT NULL CHECK(mime IN ('image/png','image/jpeg','image/webp','application/pdf')),
 sha256 text NOT NULL CHECK(length(sha256)=64),
 bytes bytea NOT NULL CHECK(octet_length(bytes) BETWEEN 1 AND 5242880),
 pages integer CHECK(pages BETWEEN 1 AND 12),
 extracted_text text CHECK(length(extracted_text)<=6000), extracted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz DEFAULT now()+interval '24 hours'
);
CREATE INDEX gfl_ai_attachment_owner ON gfl_ai_attachments(user_id,data_kind,expires_at);
CREATE TABLE gfl_chat_messages (
 id uuid PRIMARY KEY, seq bigint GENERATED ALWAYS AS IDENTITY, thread_id uuid NOT NULL REFERENCES gfl_chat_threads(id) ON DELETE CASCADE,
 turn_id uuid NOT NULL, sender text NOT NULL CHECK(sender IN ('user','assistant')),
 text text NOT NULL DEFAULT '', attachment_ids uuid[] NOT NULL DEFAULT '{}',
 status text NOT NULL CHECK(status IN ('pending','complete','failed')),
 response jsonb, attempt integer NOT NULL DEFAULT 1 CHECK(attempt BETWEEN 1 AND 2),
 lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(thread_id,turn_id,sender)
);
CREATE UNIQUE INDEX gfl_chat_one_pending ON gfl_chat_messages(thread_id) WHERE sender='assistant' AND status='pending';
CREATE INDEX gfl_chat_message_history ON gfl_chat_messages(thread_id,seq);
CREATE INDEX gfl_chat_message_search ON gfl_chat_messages USING gin(to_tsvector('simple',text));
ALTER TABLE gfl_rfqs ADD COLUMN attachment_ids uuid[] NOT NULL DEFAULT '{}';
