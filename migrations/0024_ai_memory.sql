-- What the AI assistant remembers between conversations: short notes, each approved by the owner.
CREATE TABLE ai_memories (
	-- AUTOINCREMENT: an old conversation may still name a deleted note, so its number is not used again.
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	content TEXT NOT NULL UNIQUE,
	created_at INTEGER NOT NULL
);
