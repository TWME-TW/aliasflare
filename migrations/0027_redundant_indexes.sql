-- Each is the start of a later index (idx_contacts_alias_created, idx_mailbox_messages_created_uid), which answers the
-- same queries. Every message written paid for both.
DROP INDEX IF EXISTS contacts_alias_idx;
DROP INDEX IF EXISTS mailbox_messages_created_idx;
