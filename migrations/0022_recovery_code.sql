-- The optional recovery code, which registers a new passkey when all others are lost. There is at
-- most one row: none while the feature is off (the default). hash is the SHA-256 of the code, and
-- NULL once the code was used or ended, until the owner makes a new one.
CREATE TABLE recovery_code (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	hash TEXT,
	created_at INTEGER NOT NULL
);
