-- Audit 20: drop redundant/dead indexes and add targeted covering/partial indexes for hot D1 queries.

-- Drop redundant or unused indexes to reduce D1 write cost and storage.
DROP INDEX IF EXISTS contacts_alias_idx;
DROP INDEX IF EXISTS mailbox_messages_created_idx;
DROP INDEX IF EXISTS mail_passwords_username_idx;
DROP INDEX IF EXISTS idx_forwards_status;
DROP INDEX IF EXISTS forwards_updated_idx;
DROP INDEX IF EXISTS mailbox_messages_folder_idx;

-- Partial index for skipped-forward totals (replaces full forwards(status) index).
CREATE INDEX IF NOT EXISTS forwards_skipped_idx ON forwards (status) WHERE status = 'skipped';

-- Covering index for 7-day overview status aggregation and activity timeline by updated_at.
CREATE INDEX IF NOT EXISTS forwards_updated_idx ON forwards (updated_at, status);

-- Partial index for per-alias SimpleLogin activity pagination (avoids scanning/sorting on IN ('sent', 'skipped')).
CREATE INDEX IF NOT EXISTS forwards_alias_sent_skipped_created_idx ON forwards (alias_address, created_at DESC) WHERE status IN ('sent', 'skipped');

-- Covering composite indexes for reply threading Message-ID maps.
CREATE INDEX IF NOT EXISTS forwards_alias_fmid_idx ON forwards (alias_address, forwarded_message_id, created_at, original_message_id) WHERE original_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS forwards_alias_omid_idx ON forwards (alias_address, original_message_id, created_at, forwarded_message_id) WHERE forwarded_message_id IS NOT NULL;

-- Folder listing with uid DESC tie-breaker (replaces mailbox_messages(folder, created_at DESC)).
CREATE INDEX IF NOT EXISTS mailbox_messages_folder_created_uid_idx ON mailbox_messages (folder, created_at DESC, uid DESC);

-- Quota eviction scans per folder in priority order without ORDER BY CASE temp sort.
CREATE INDEX IF NOT EXISTS mailbox_messages_evict_idx ON mailbox_messages (folder, created_at ASC, size_bytes) WHERE storage_kind != 'headers_only';

-- Blocklist listing and pagination ordered by created_at DESC, value.
CREATE INDEX IF NOT EXISTS blocklist_created_idx ON blocklist (created_at DESC, value);

-- AI chat listing and retention cleanup ordered by updated_at.
CREATE INDEX IF NOT EXISTS ai_chats_updated_idx ON ai_chats (updated_at DESC);

-- Sibling mailbox_id lookup during alias creation and active alias compose suggestions.
CREATE INDEX IF NOT EXISTS aliases_mailbox_updated_idx ON aliases (substr(address, instr(address, '@') + 1), updated_at DESC) WHERE mailbox_id != '';
CREATE INDEX IF NOT EXISTS aliases_active_created_idx ON aliases (created_at DESC) WHERE deleted_at IS NULL AND forward_mode != 'none';
CREATE INDEX IF NOT EXISTS aliases_catchall_created_idx ON aliases (created_at) WHERE note = 'Created by catchall option';
