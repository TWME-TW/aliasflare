-- What made an alias that nobody created by hand: the verified envelope sender domain of the mail
-- ("example.com"), an unverified one ("?example.com" or "?"), or "smtp" for SMTP submission.
-- The daily creation caps count by it. NULL for aliases the owner made, imported, or older ones.
ALTER TABLE aliases ADD COLUMN auto_source TEXT;
CREATE INDEX IF NOT EXISTS aliases_auto_source_idx ON aliases (auto_source, created_at) WHERE auto_source IS NOT NULL;
