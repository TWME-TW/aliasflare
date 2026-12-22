-- The optional AI assistant (off by default): its conversation, and the changes it proposed.
CREATE TABLE ai_chats (
	id TEXT PRIMARY KEY,
	-- While a turn runs, until when at most: a second request must not interleave its messages.
	busy_until INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

-- Append-only: a provider may refuse a history that was edited.
CREATE TABLE ai_messages (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_id TEXT NOT NULL REFERENCES ai_chats(id) ON DELETE CASCADE,
	content TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX ai_messages_chat_idx ON ai_messages (chat_id, seq);

-- One row per tool call that waits for the owner ("pending"), or that was answered while another
-- call of the same message waits ("auto"). input is exactly what runs once approved.
CREATE TABLE ai_actions (
	id TEXT PRIMARY KEY,
	chat_id TEXT NOT NULL REFERENCES ai_chats(id) ON DELETE CASCADE,
	message_seq INTEGER NOT NULL,
	call_id TEXT NOT NULL,
	tool TEXT NOT NULL,
	input TEXT NOT NULL,
	status TEXT NOT NULL,
	result TEXT,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX ai_actions_message_idx ON ai_actions (chat_id, message_seq);
