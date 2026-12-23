/**
 * HTTPS client for aliasflare's Worker Mail Gateway API (/mail-api/v1).
 * The Bridge stores zero credentials and zero emails on disk; every protocol command proxies
 * directly to the Worker authenticated with the user's Mail App Password.
 */

export type GatewayCredentials = {
	username: string;
	password: string;
};

export type GatewayStatus = {
	ok: boolean;
	username: string;
	mailboxEnabled: boolean;
	protocols: { imap: boolean; pop3: boolean; smtp: boolean };
	pop3Folders?: string[];
	pop3DeleteAction?: "trash" | "archive" | "expunge";
	smtpFromPolicy?: "existing_aliases" | "auto_create";
	smtpRateLimitPerHour?: number;
};

export type ImapFolderInfo = {
	name: string;
	specialUse: string | null;
	uidvalidity: number;
	uidnext: number;
	exists: number;
	unseen: number;
};

export type ImapMessageSummary = {
	id: string;
	uid: number;
	flags: string[];
	size: number;
	internalDate: string;
	createdAt: number;
	subject: string;
	from: string;
	fromName: string | null;
	to: string;
	alias: string | null;
	snippet: string;
	reason: string | null;
};

export type Pop3MessageSummary = {
	id: string;
	uidl: string;
	folder: string;
	size: number;
	createdAt: number;
};

/** A folder listing of 1000 messages with long subjects and previews takes a few MB. */
const MAX_GATEWAY_JSON_BYTES = 16 * 1024 * 1024;
const MAX_GATEWAY_RAW_BYTES = 26 * 1024 * 1024;

export function cleanProtocolText(value: string, maxLen = 512): string {
	return value.replace(/[\r\n\0]+/g, " ").trim().slice(0, maxLen);
}

async function readResponseBounded(res: Response, maxBytes: number): Promise<Buffer> {
	const declared = Number(res.headers.get("Content-Length") ?? 0);
	if (Number.isFinite(declared) && declared > maxBytes) {
		await res.body?.cancel().catch(() => undefined);
		throw new GatewayError(502, "Gateway response too large");
	}
	if (!res.body) {
		const buf = Buffer.from(await res.arrayBuffer());
		if (buf.byteLength > maxBytes) throw new GatewayError(502, "Gateway response too large");
		return buf;
	}
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new GatewayError(502, "Gateway response too large");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total);
}

export class GatewayError extends Error {
	constructor(
		public readonly status: number,
		message: string,
	) {
		super(cleanProtocolText(message) || `Gateway HTTP ${status}`);
	}
}

/** Most requests are answered from the database. */
const REQUEST_TIMEOUT_MS = 25_000;
/**
 * A message goes to one recipient after another, or to other storage. Given up on too early it goes out all the
 * same, and the mail app, told that it failed, sends it once more.
 */
const SEND_TIMEOUT_MS = 5 * 60_000;

const notFound = (error: unknown) => error instanceof GatewayError && error.status === 404;

/** One request for many messages, or one for each where the Worker is from before it had that route. */
async function orOneByOne<T>(together: () => Promise<T[]>, ids: string[], one: (id: string) => Promise<T>): Promise<T[]> {
	try {
		return await together();
	} catch (error) {
		if (!notFound(error)) throw error;
	}
	const done: T[] = [];
	for (const id of ids) {
		try {
			done.push(await one(id));
		} catch (error) {
			// That message is gone, as the batch route leaves it out too.
			if (!notFound(error)) throw error;
		}
	}
	return done;
}

export class MailGatewayClient {
	private readonly baseUrl: string;
	private readonly fetcher: typeof fetch;

	constructor(baseUrl: string, fetcher: typeof fetch = fetch) {
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.fetcher = fetcher;
	}

	private authHeader(creds: GatewayCredentials): string {
		const token = Buffer.from(`${creds.username}:${creds.password}`, "utf8").toString("base64");
		return `Basic ${token}`;
	}

	private async requestJson<T>(creds: GatewayCredentials, path: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
		const hasCustomContentType =
			init.headers instanceof Headers
				? init.headers.has("Content-Type")
				: Array.isArray(init.headers)
					? init.headers.some(([k]) => k.toLowerCase() === "content-type")
					: !!init.headers && Object.keys(init.headers).some((k) => k.toLowerCase() === "content-type");
		const res = await this.fetcher(`${this.baseUrl}/mail-api/v1${path}`, {
			...init,
			redirect: "manual",
			headers: {
				Authorization: this.authHeader(creds),
				Accept: "application/json",
				...(init.body && !hasCustomContentType ? { "Content-Type": "application/json" } : {}),
				...(init.headers ?? {}),
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
		const buf = await readResponseBounded(res, MAX_GATEWAY_JSON_BYTES);
		if (!res.ok) {
			let detail = "";
			try {
				const data = JSON.parse(buf.toString("utf8")) as { error?: unknown } | null;
				if (typeof data?.error === "string") detail = data.error;
			} catch {
				// ignore malformed error body
			}
			throw new GatewayError(res.status, detail || `Gateway HTTP ${res.status}`);
		}
		return JSON.parse(buf.toString("utf8")) as T;
	}

	private async requestBytes(creds: GatewayCredentials, path: string): Promise<Buffer> {
		const res = await this.fetcher(`${this.baseUrl}/mail-api/v1${path}`, {
			method: "GET",
			redirect: "manual",
			headers: { Authorization: this.authHeader(creds) },
			signal: AbortSignal.timeout(30_000),
		});
		if (!res.ok) {
			await res.body?.cancel().catch(() => undefined);
			throw new GatewayError(res.status, `Gateway HTTP ${res.status}`);
		}
		return readResponseBounded(res, MAX_GATEWAY_RAW_BYTES);
	}

	async status(creds: GatewayCredentials): Promise<GatewayStatus> {
		return this.requestJson<GatewayStatus>(creds, "/status");
	}

	/** The folders' names alone, without counting what is in them (a Worker from before that counts all the same). */
	async imapFolderNames(creds: GatewayCredentials): Promise<Pick<ImapFolderInfo, "name" | "specialUse">[]> {
		return (await this.requestJson<{ folders: ImapFolderInfo[] }>(creds, "/imap/folders?counts=0")).folders;
	}

	/** The folders with their counts, or just the one named (a Worker from before that answers with all). */
	async imapFolders(creds: GatewayCredentials, only?: string): Promise<ImapFolderInfo[]> {
		const res = await this.requestJson<{ folders: ImapFolderInfo[] }>(creds, `/imap/folders${only ? `?folder=${encodeURIComponent(only)}` : ""}`);
		return res.folders;
	}

	/** Whether new mail came in: the next UID alone, which costs the Worker one row. */
	async imapFolderState(creds: GatewayCredentials, folder: string): Promise<{ uidnext: number; exists?: number } | undefined> {
		try {
			return await this.requestJson<{ uidnext: number }>(creds, `/imap/folders/${encodeURIComponent(folder)}/state`);
		} catch (error) {
			// A Worker from before this route.
			if (!notFound(error)) throw error;
			return (await this.imapFolders(creds, folder)).find((info) => info.name === folder);
		}
	}

	async imapMessages(
		creds: GatewayCredentials,
		folder: string,
		sinceUid = 0,
	): Promise<{ folder: string; uidvalidity: number; uidnext: number; messages: ImapMessageSummary[] }> {
		const q = sinceUid > 0 ? `?sinceUid=${sinceUid}` : "";
		return this.requestJson(creds, `/imap/folders/${encodeURIComponent(folder)}/messages${q}`);
	}

	/** A message as it came, or with `headersOnly` just its header section (a Worker from before that sends all of it). */
	async imapRaw(creds: GatewayCredentials, id: string, headersOnly = false): Promise<Buffer> {
		return this.requestBytes(creds, `/imap/messages/${encodeURIComponent(id)}/raw${headersOnly ? "?part=headers" : ""}`);
	}

	async imapFlags(creds: GatewayCredentials, id: string, body: { add?: string[]; remove?: string[]; set?: string[] }): Promise<string[]> {
		const res = await this.requestJson<{ flags: string[] }>(creds, `/imap/messages/${encodeURIComponent(id)}/flags`, {
			method: "PATCH",
			body: JSON.stringify(body),
		});
		return res.flags;
	}

	async imapFlagsBatch(
		creds: GatewayCredentials,
		ids: string[],
		body: { add?: string[]; remove?: string[]; set?: string[] },
	): Promise<Record<string, string[]>> {
		const saved = await orOneByOne(
			() =>
				this.requestJson<{ updated: { id: string; flags: string[] }[] }>(creds, "/imap/messages/flags", {
					method: "PATCH",
					body: JSON.stringify({ ids, ...body }),
				}).then((res) => res.updated),
			ids,
			async (id) => ({ id, flags: await this.imapFlags(creds, id, body) }),
		);
		return Object.fromEntries(saved.map((item) => [item.id, item.flags]));
	}

	async imapMove(creds: GatewayCredentials, id: string, folder: string): Promise<{ id: string; folder: string; uid: number }> {
		return this.requestJson(creds, `/imap/messages/${encodeURIComponent(id)}/move`, {
			method: "POST",
			body: JSON.stringify({ folder }),
		});
	}

	async imapMoveBatch(creds: GatewayCredentials, ids: string[], folder: string): Promise<string[]> {
		return orOneByOne(
			() => this.requestJson<{ moved: string[] }>(creds, "/imap/messages/move", { method: "POST", body: JSON.stringify({ ids, folder }) }).then((res) => res.moved),
			ids,
			async (id) => (await this.imapMove(creds, id, folder)).id,
		);
	}

	async imapCopy(creds: GatewayCredentials, id: string, folder: string): Promise<{ id: string; folder: string; uid: number }> {
		return this.requestJson(creds, `/imap/messages/${encodeURIComponent(id)}/copy`, {
			method: "POST",
			body: JSON.stringify({ folder }),
		});
	}

	/** Removes every message marked as deleted. The Worker does so many at a time, few of them where each is a request to S3. */
	async imapExpunge(creds: GatewayCredentials, folder: string): Promise<number[]> {
		const gone: number[] = [];
		for (;;) {
			const res = await this.requestJson<{ expunged: number[]; more?: boolean }>(creds, `/imap/folders/${encodeURIComponent(folder)}/expunge`, { method: "POST" });
			gone.push(...res.expunged);
			// A Worker from before `more` removes 500 at most.
			if (!res.expunged.length || !(res.more ?? res.expunged.length >= 500)) return gone;
		}
	}

	async imapAppend(creds: GatewayCredentials, folder: string, raw: Buffer, flags: string[] = []): Promise<{ id: string; uid: number }> {
		const safeFlags = flags
			.map((f) => f.replace(/[^\x21-\x7e]+/g, ""))
			.filter(Boolean)
			.slice(0, 32);
		const headers = { "Content-Type": "message/rfc822", ...(safeFlags.length ? { "X-Mail-Flags": safeFlags.join(" ") } : {}) };
		return this.requestJson(creds, `/imap/folders/${encodeURIComponent(folder)}/append`, { method: "POST", headers, body: new Uint8Array(raw) }, SEND_TIMEOUT_MS);
	}

	async pop3Messages(creds: GatewayCredentials): Promise<Pop3MessageSummary[]> {
		const res = await this.requestJson<{ messages: Pop3MessageSummary[] }>(creds, "/pop3/messages");
		return res.messages;
	}

	async pop3Raw(creds: GatewayCredentials, id: string): Promise<Buffer> {
		return this.requestBytes(creds, `/pop3/messages/${encodeURIComponent(id)}/raw`);
	}

	async pop3Delete(creds: GatewayCredentials, id: string): Promise<void> {
		await this.requestJson(creds, `/pop3/messages/${encodeURIComponent(id)}`, { method: "DELETE" });
	}

	/** Deletes messages, however many. The Worker takes 100 at a time and answers with those it got to. */
	async pop3DeleteBatch(creds: GatewayCredentials, ids: string[]): Promise<void> {
		for (let i = 0; i < ids.length; i += 100) {
			let left = ids.slice(i, i + 100);
			while (left.length) {
				const some = left;
				const done = new Set(
					await orOneByOne(
						() => this.requestJson<{ deleted: string[] }>(creds, "/pop3/messages/delete", { method: "POST", body: JSON.stringify({ ids: some }) }).then((res) => res.deleted),
						some,
						async (id) => {
							await this.pop3Delete(creds, id).catch((error) => {
								if (!notFound(error)) throw error;
							});
							return id;
						},
					),
				);
				// What is left when none was deleted is not there any more.
				if (!done.size) break;
				left = some.filter((id) => !done.has(id));
			}
		}
	}

	async smtpSend(creds: GatewayCredentials, mailFrom: string, rcptTo: string[], raw: Buffer): Promise<{ ok: boolean; messageIds: string[] }> {
		return this.requestJson(creds, "/smtp/send", { method: "POST", body: JSON.stringify({ mailFrom, rcptTo, raw: raw.toString("base64") }) }, SEND_TIMEOUT_MS);
	}
}
