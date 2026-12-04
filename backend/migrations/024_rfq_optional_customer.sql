-- A request can be saved before staff know the customer (e.g. from GFL AI chat);
-- the customer is assigned later, and a quotation still always names one.
ALTER TABLE gfl_rfqs ALTER COLUMN customer_id DROP NOT NULL;
