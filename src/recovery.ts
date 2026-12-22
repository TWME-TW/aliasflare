/**
 * The optional recovery code. Off until the owner turns it on; then one code can register a new
 * passkey when all others are lost, or when the dashboard moved to another address (passkeys belong
 * to one). It never signs in by itself, and only its SHA-256 hash is stored.
 */
import { sha256Hex } from "./apikeys";
import { safeEqual } from "./crypto";
import { now, recordEvent } from "./db";
import { reverseDomainFor } from "./domains";
import { loadLocale, translator } from "./i18n";
import { deviceLabel, requestCountry } from "./sessions";
import type { Settings } from "./settings";

/** `on`: the owner turned the feature on. `ready`: there is a code that works right now. */
export type RecoveryState = { on: boolean; ready: boolean; createdAt: number | null };

// Crockford's Base32: no I, L, O or U, so a code copied from paper is read the same way.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 28 characters of 5 bits: 140 random bits. */
const CODE_LENGTH = 28;

function randomCode(): string {
	// 256 is a multiple of 32, so every symbol is equally likely.
	const symbols = [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH))].map((byte) => ALPHABET[byte & 31]!).join("");
	return symbols.match(/.{4}/g)!.join("-");
}

/** The code as it is hashed: spaces, dashes and case do not matter, and look-alikes count as the digit. */
function normalizeCode(code: string): string {
	return code
		.toUpperCase()
		.replace(/[^0-9A-Z]/g, "")
		.replace(/O/g, "0")
		.replace(/[IL]/g, "1");
}

export const recoveryCodeHash = (code: string): Promise<string> => sha256Hex(`recovery|${normalizeCode(code)}`);

export async function recoveryState(db: D1Database): Promise<RecoveryState> {
	const row = await db.prepare("SELECT hash, created_at FROM recovery_code WHERE id = 1").first<{ hash: string | null; created_at: number }>();
	return { on: !!row, ready: !!row?.hash, createdAt: row?.hash ? row.created_at : null };
}

/** Turns the feature on, or replaces the code. The code is returned once and cannot be read again. */
export async function makeRecoveryCode(db: D1Database): Promise<string> {
	const code = randomCode();
	await db
		.prepare("INSERT INTO recovery_code (id, hash, created_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at")
		.bind(await recoveryCodeHash(code), now())
		.run();
	return code;
}

export async function turnOffRecovery(db: D1Database): Promise<void> {
	await db.prepare("DELETE FROM recovery_code").run();
}

/** Ends the current code, if there is one. The feature stays on, waiting for a new code. */
export async function endRecoveryCode(db: D1Database): Promise<void> {
	await db.prepare("UPDATE recovery_code SET hash = NULL").run();
}

/**
 * The hash of an entered code when it is the current one, otherwise null. With no passkey at all the
 * code does nothing: the owner is setting up again, with the setup code.
 */
export async function checkRecoveryCode(db: D1Database, code: unknown): Promise<string | null> {
	if (typeof code !== "string" || normalizeCode(code).length !== CODE_LENGTH) return null;
	const hash = await recoveryCodeHash(code);
	const row = await db.prepare("SELECT hash FROM recovery_code WHERE id = 1 AND EXISTS (SELECT 1 FROM passkeys)").first<{ hash: string | null }>();
	return row?.hash && safeEqual(hash, row.hash) ? hash : null;
}

/** The browser and country of a request, for the activity log and the notice. */
function describeDevice(request: Request): string {
	return [deviceLabel(request.headers.get("User-Agent")), requestCountry(request)].filter(Boolean).join(", ");
}

/** Records a change to who can sign in. Never fails the change itself. */
export async function recordSecurityEvent(db: D1Database, request: Request, what: string): Promise<void> {
	const device = describeDevice(request);
	await recordEvent(db, { kind: "security", status: "done", detail: device ? `${what} (${device})` : what }).catch((error) => {
		console.error("Security event not recorded:", error instanceof Error ? error.message : error);
	});
}

/**
 * Tells the owner by mail that the recovery code was used. It only informs: it carries no link, so
 * reading it gives nobody access. Goes out like forwarded mail, from the first alias domain's own
 * reverse-alias domain. A failure is logged, and the activity log has the event either way.
 */
export async function mailRecoveryNotice(env: Env, settings: Settings, request: Request): Promise<void> {
	const domain = settings.aliasDomains[0];
	if (!domain || !settings.defaultDestination || !env.EMAIL) return;
	try {
		const t = translator(await loadLocale(settings.language));
		await env.EMAIL.send({
			from: { name: "aliasflare", email: `aliasflare@${reverseDomainFor(domain)}` },
			to: settings.defaultDestination,
			subject: t("rec.mailSubject"),
			text: t("rec.mailText", {
				host: new URL(request.url).hostname,
				time: `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
				device: describeDevice(request) || "—",
			}),
		});
	} catch (error) {
		console.error("Recovery notice not sent:", error instanceof Error ? error.message : error);
	}
}
