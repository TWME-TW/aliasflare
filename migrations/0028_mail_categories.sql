-- What a model found a forwarded message to be (spam, marketing, the owner's own categories), as JSON. NULL: not asked.
ALTER TABLE forwards ADD COLUMN categories TEXT;
ALTER TABLE mailbox_messages ADD COLUMN categories TEXT;

-- Counts the messages asked about in the last day, for the daily limit.
CREATE INDEX IF NOT EXISTS forwards_categories_idx ON forwards (created_at) WHERE categories IS NOT NULL;
