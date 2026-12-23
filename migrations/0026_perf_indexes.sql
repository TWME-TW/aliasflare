-- Indexes for hot cleanup, session lookup, AI chat listing, mailbox list/POP3 ordering, and stats queries.
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_challenges_purpose_expires ON auth_challenges (purpose, expires_at);
CREATE INDEX IF NOT EXISTS idx_ai_chats_updated ON ai_chats (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_forwards_status ON forwards (status);
CREATE INDEX IF NOT EXISTS idx_mailbox_messages_created_uid ON mailbox_messages (created_at DESC, uid DESC);
CREATE INDEX IF NOT EXISTS idx_contacts_alias_created ON contacts (alias_address, created_at DESC);
