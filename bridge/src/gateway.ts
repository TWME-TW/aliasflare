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
/** Messages asked for at a time (the Worker allows 2000), and the most one folder shows. */
const LIST_PAGE = 1000;
const MAX_LISTED_MESSAGES = 100_000;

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

	private async requestJson<T>(creds: GatewayCredentials, path: string, init: RequestInit = {}): Promise<T> {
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
			signal: AbortSignal.timeout(25_000),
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

	async imapFolders(creds: GatewayCredentials): Promise<ImapFolderInfo[]> {
		const res = await this.requestJson<{ folders: ImapFolderInfo[] }>(creds, "/imap/folders");
		return res.folders;
	}

	/** Whether new mail came in: the next UID alone, which costs the Worker one row. */
	async imapFolderState(creds: GatewayCredentials, folder: string): Promise<{ uidnext: number; exists?: number } | undefined> {
		try {
			return await this.requestJson<{ uidnext: number }>(creds, `/imap/folders/${encodeURIComponent(folder)}/state`);
		} catch (error) {
			// A Worker from before this route.
			if (!(error instanceof GatewayError) || error.status !== 404) throw error;
			return (await this.imapFolders(creds)).find((info) => info.name === folder);
		}
	}

	/** The whole folder, oldest first. The Worker lists it in pages: the first alone would hide the newest mail. */
	async imapMessages(
		creds: GatewayCredentials,
		folder: string,
	): Promise<{ folder: string; uidvalidity: number; uidnext: number; messages: ImapMessageSummary[] }> {
		const path = `/imap/folders/${encodeURIComponent(folder)}/messages?limit=${LIST_PAGE}`;
		type Page = { folder: string; uidvalidity: number; uidnext: number; messages: ImapMessageSummary[] };
		const first = await this.requestJson<Page>(creds, path);
		const messages = [...first.messages];
		let page = first;
		while (page.messages.length >= LIST_PAGE && messages.length < MAX_LISTED_MESSAGES) {
			page = await this.requestJson<Page>(creds, `${path}&sinceUid=${messages[messages.length - 1]!.uid}`);
			messages.push(...page.messages);
		}
		return { ...first, uidnext: page.uidnext, messages };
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

	async imapMove(creds: GatewayCredentials, id: string, folder: string): Promise<{ id: string; folder: string; uid: number }> {
		return this.requestJson(creds, `/imap/messages/${encodeURIComponent(id)}/move`, {
			method: "POST",
			body: JSON.stringify({ folder }),
		});
	}

	async imapCopy(creds: GatewayCredentials, id: string, folder: string): Promise<{ id: string; folder: string; uid: number }> {
		return this.requestJson(creds, `/imap/messages/${encodeURIComponent(id)}/copy`, {
			method: "POST",
			body: JSON.stringify({ folder }),
		});
	}

	async imapExpunge(creds: GatewayCredentials, folder: string): Promise<number[]> {
		const res = await this.requestJson<{ expunged: number[] }>(creds, `/imap/folders/${encodeURIComponent(folder)}/expunge`, {
			method: "POST",
		});
		return res.expunged;
	}

	async imapAppend(creds: GatewayCredentials, folder: string, raw: Buffer, flags: string[] = []): Promise<{ id: string; uid: number }> {
		const safeFlags = flags
			.map((f) => f.replace(/[^\x21-\x7e]+/g, ""))
			.filter(Boolean)
			.slice(0, 32);
		return this.requestJson(creds, `/imap/folders/${encodeURIComponent(folder)}/append`, {
			method: "POST",
			headers: {
				"Content-Type": "message/rfc822",
				...(safeFlags.length ? { "X-Mail-Flags": safeFlags.join(" ") } : {}),
			},
			body: new Uint8Array(raw),
		});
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

	async smtpSend(creds: GatewayCredentials, mailFrom: string, rcptTo: string[], raw: Buffer): Promise<{ ok: boolean; messageIds: string[] }> {
		return this.requestJson(creds, "/smtp/send", {
			method: "POST",
			body: JSON.stringify({ mailFrom, rcptTo, raw: raw.toString("base64") }),
		});
	}
}
