-- Security and performance indexes + explicit claim token for AI assistant turns.
CREATE INDEX IF NOT EXISTS contacts_destination_idx ON contacts (destination) WHERE destination IS NOT NULL;
CREATE INDEX IF NOT EXISTS auth_challenges_expires_idx ON auth_challenges (expires_at);
CREATE INDEX IF NOT EXISTS aliases_domain_active_idx ON aliases (substr(address, instr(address, '@') + 1)) WHERE deleted_at IS NULL;
ALTER TABLE ai_chats ADD COLUMN claim_id TEXT;
