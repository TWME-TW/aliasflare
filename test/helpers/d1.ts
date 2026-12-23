/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Value = string | number | bigint | null | Uint8Array;

/** The database after the real migrations, made once for each test file: running them takes longer than most tests do. */
let migrated: Uint8Array | undefined;
let migrations: string[] | undefined;

/** A new database of its own with every migration applied. */
function migratedDb(): DatabaseSync {
	const sqlite = new DatabaseSync(":memory:");
	if (migrated) {
		sqlite.deserialize(migrated);
		return sqlite;
	}
	const dir = join(__dirname, "..", "..", "migrations");
	migrations ??= readdirSync(dir).filter((name) => name.endsWith(".sql")).sort().map((file) => readFileSync(join(dir, file), "utf8"));
	for (const sql of migrations) sqlite.exec(sql);
	// Node versions without serialize() run the migrations every time.
	if (typeof sqlite.serialize === "function" && typeof sqlite.deserialize === "function") migrated = sqlite.serialize();
	return sqlite;
}

/**
 * A D1Database backed by Node's built-in SQLite, with the real migrations applied, so
 * route tests run the same SQL the Worker does.
 */
export function testDb(): D1Database {
	const sqlite = migratedDb();

	const statement = (sql: string, params: Value[] = []) => {
		const run = () => {
			const prepared = sqlite.prepare(sql);
			return prepared;
		};
		const self = {
			bind: (...values: unknown[]) => statement(sql, values.map((value) => (value === undefined ? null : typeof value === "boolean" ? Number(value) : value)) as Value[]),
			all: async <T>() => ({ results: run().all(...params) as T[], success: true, meta: {} }),
			first: async <T>(column?: string) => {
				const row = run().get(...params) as Record<string, unknown> | undefined;
				if (!row) return null;
				return (column ? row[column] : { ...row }) as T;
			},
			run: async () => {
				const prepared = run();
				// Like D1, a query run on its own or in a batch still returns its rows.
				if (/\bRETURNING\b/i.test(sql) || /^\s*(SELECT|WITH)\b/i.test(sql)) {
					const results = prepared.all(...params);
					return { results, success: true, meta: { changes: results.length } };
				}
				const result = prepared.run(...params);
				return { results: [], success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
			},
			raw: async () => run().all(...params).map((row) => Object.values(row as object)),
		};
		return self;
	};
	// Real D1 serializes batches on one database; queue concurrent batch() calls on this in-memory connection.
	let batchChain = Promise.resolve();
	return {
		prepare: (sql: string) => statement(sql),
		batch: (statements: { run: () => Promise<unknown> }[]) => {
			const next = batchChain.then(async () => {
				sqlite.exec("BEGIN");
				try {
					const results = [];
					for (const item of statements) results.push(await item.run());
					sqlite.exec("COMMIT");
					return results;
				} catch (error) {
					sqlite.exec("ROLLBACK");
					throw error;
				}
			});
			batchChain = next.then(
				() => undefined,
				() => undefined,
			);
			return next;
		},
		exec: async (sql: string) => {
			sqlite.exec(sql);
			return { count: 0, duration: 0 };
		},
		dump: async () => new ArrayBuffer(0),
	} as unknown as D1Database;
}
