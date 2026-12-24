/** The made-up owner, mail and settings in the demo. All names and addresses are reserved for examples. */
import { loadConfig, saveConfig } from "../src/config";
import { storeMailboxMessage, type MailboxFolder } from "../src/mailbox";
import { forwardToStatements } from "../src/recipients";
import { loadSettings, saveSettings } from "../src/settings";

const MIN = 60;
const H = 3600;
const D = 86400;
export const DEMO_ORIGIN = "https://alias.example.com";

export async function fillDemo(env: Env, now: number): Promise<void> {
	const db = env.DB;
	const add = (table: string, values: Record<string, string | number | null>) =>
		db
			.prepare(`INSERT INTO ${table} (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`)
			.bind(...Object.values(values))
			.run();

	await saveSettings(db, { ...(await loadSettings(db)), defaultDestination: "me@example.net", aliasDomains: ["mail.example", "shop.example"], aiAssistant: true, simpleloginApi: true, addyApi: true, mcpServer: true, imapEnabled: true, smtpEnabled: true });
	await saveConfig(db, { siteOrigin: DEMO_ORIGIN });

	for (const [name, colour] of Object.entries({ Banks: "#f59e0b", Newsletters: "#10b981", Shopping: "#0ea5e9", Work: "#f43f5e" })) await add("labels", { id: labelId(name), name, colour, created_at: now - 40 * D, updated_at: now - 40 * D });
	const aliases: [address: string, note: string | null, mode: string, used: number, created: number, label?: string, pinned?: number][] = [
		["amazon@shop.example", "Online orders", "all", H, 21 * D, "Shopping", 1],
		["github@mail.example", "Code hosting", "all", 2 * H, 40 * D, "Work", 1],
		["netflix@mail.example", "Streaming", "no_promotions", 5 * H, 45 * D],
		["bank@shop.example", "Statements", "none", 8 * H, 70 * D, "Banks"],
		["newsletter@mail.example", "Weekly reads", "all", 10 * H, 33 * D, "Newsletters"],
		["linkedin@mail.example", "Network", "no_promotions", 13 * H, 90 * D, "Work"],
		["spotify@mail.example", "Music", "all", 20 * H, 64 * D],
		["airbnb@shop.example", "Trips", "all", 26 * H, 50 * D],
		["dropbox@shop.example", "Files", "all", 2 * D, 80 * D],
		["steam@mail.example", "Games", "no_promotions", 3 * D, 100 * D],
		...["bookshop", "gym", "library", "tickets", "travel", "forum", "photos", "hotel"].map((name, i): [string, null, string, number, number] => [`${name}@${i % 2 ? "mail" : "shop"}.example`, null, "all", (4 + i) * D, (60 + i * 4) * D]),
	];
	for (const [index, [address, note, mode, used, created, label, pinned]] of aliases.entries()) {
		await add("aliases", { address, num_id: index + 1, uid: `demo-${index + 1}`, note, forward_mode: mode, forward_enabled: mode === "none" ? 0 : 1, pinned: pinned ?? 0, last_used_at: now - used, created_at: now - created, updated_at: now - created });
		if (label) await add("alias_labels", { alias_address: address, label_id: labelId(label) });
	}

	const madeAt = (alias: string) => aliases.find(([address]) => address === alias)![4];

	// Trips go to two people.
	await db.batch(forwardToStatements(db, ["airbnb@shop.example"], "me@example.net", ["me@example.net", "partner@example.net"], now - 50 * D));

	const contacts: [alias: string, email: string, name: string, reverse: string, blocked?: number][] = [
		["amazon@shop.example", "order-update@store.example", "Order updates", "k7m2xq9p"],
		["amazon@shop.example", "support@store.example", "Store Support", "w3fz8hcn"],
		["amazon@shop.example", "ship-confirm@store.example", "Shipping", "p5dt2vya"],
		["github@mail.example", "noreply@code.example", "Code Hosting", "h4rn7sbe"],
		["newsletter@mail.example", "hello@reads.example", "Weekly Reads", "t9wc3mku"],
		["linkedin@mail.example", "updates@network.example", "Network", "z6ga5pxd"],
		["spotify@mail.example", "no-reply@music.example", "Music", "b8ye2vjq"],
		["airbnb@shop.example", "host@stays.example", "Mountain Stays", "n5kd9fhs"],
		["dropbox@shop.example", "no-reply@files.example", "Files", "c2tm6rwa"],
		["forum@mail.example", "digest@forum.example", "Forum digest", "q7xp4zge", 1],
	];
	for (const [index, [alias_address, email, name, reverse_local, blocked]] of contacts.entries())
		await add("contacts", { id: `ct_${index}`, num_id: index + 1, alias_address, email, name, reverse_local, blocked: blocked ?? 0, created_at: now - madeAt(alias_address) + H + index });

	const mail: [alias: string, subject: string, status: string, error: string | null, trackers: number, ago: number][] = [
		["amazon@shop.example", "Your order is on its way", "sent", null, 3, H],
		["github@mail.example", "A new sign-in to your account", "sent", null, 0, 2 * H],
		["netflix@mail.example", "New this week: twelve films to watch", "skipped", "promotional mail is blocked for this alias", 0, 5 * H],
		["bank@shop.example", "Your statement for November", "skipped", "forwarding is off for this alias", 0, 8 * H],
		["newsletter@mail.example", "Five long reads for a slow Sunday", "sent", null, 5, 10 * H],
		["linkedin@mail.example", "You appeared in nine searches", "sent", null, 2, 13 * H],
		["airbnb@shop.example", "How to find the cabin", "sent", null, 1, 26 * H],
		["dropbox@shop.example", "A shared folder was changed", "failed", "Email Sending refused the message", 0, 2 * D],
		["steam@mail.example", "Your crypto airdrop is waiting", "skipped", "blocked by the rule Block crypto spam", 0, 3 * D],
	];
	// And three months before that, for the statistics: what each alias gets in a week.
	const promotions = "promotional mail is blocked for this alias";
	const weekly: [alias: string, messages: number, status: string, error: string | null, trackers: number, subjects: string[]][] = [
		["amazon@shop.example", 23, "sent", null, 2, ["Your order is confirmed", "Your parcel was delivered", "Your receipt", "How was your order?"]],
		["github@mail.example", 11, "sent", null, 0, ["New comment on your issue", "All checks have passed", "A review was requested from you"]],
		["linkedin@mail.example", 6, "sent", null, 2, ["You have a new message", "Someone looked at your profile"]],
		["newsletter@mail.example", 5, "sent", null, 5, ["Three essays for the train", "What we read this week"]],
		["forum@mail.example", 4, "skipped", "sender is blocked", 0, ["Your daily digest"]],
		["netflix@mail.example", 4, "skipped", promotions, 0, ["New this week", "Picked for you"]],
		["linkedin@mail.example", 3, "skipped", promotions, 0, ["Grow your network"]],
		["spotify@mail.example", 2, "sent", null, 1, ["Your week in music"]],
		["airbnb@shop.example", 2, "sent", null, 1, ["A message from your host"]],
		["steam@mail.example", 2, "skipped", "blocked by the rule Block crypto spam", 0, ["Claim your crypto bonus"]],
		["bank@shop.example", 1, "skipped", "forwarding is off for this alias", 0, ["A payment was made"]],
		["dropbox@shop.example", 1, "sent", null, 0, ["Your storage this month"]],
		["dropbox@shop.example", 0.5, "failed", "Email Sending refused the message", 0, ["A file was shared with you"]],
	];
	/** Not evenly, and the same on every build. */
	const uneven = (n: number) => 0.4 + 1.2 * Math.abs((Math.sin(n) * 10_000) % 1);
	for (const [alias, messages, status, error, trackers, subjects] of weekly)
		for (let n = 1, ago = 3 * H + (aliases.find(([address]) => address === alias)![3] ?? 0); (ago += ((7 * D) / messages) * uneven(n + messages)) < Math.min(madeAt(alias), 92 * D); n += 1)
			mail.push([alias, subjects[n % subjects.length]!, status, error, trackers && 1 + (n % (2 * trackers)), Math.round(ago)]);
	const contactIds = (alias: string) => contacts.flatMap(([address], index) => (address === alias ? [`ct_${index}`] : []));
	for (const [index, [alias_address, subject, status, error, trackers_removed, ago]] of mail.entries()) {
		const known = contactIds(alias_address);
		await add("forwards", { id: `fw_${index}`, inbound_id: `demo-${index}`, alias_address, contact_id: known[index % known.length] ?? null, subject, status, error, trackers_removed, created_at: now - ago, updated_at: now - ago });
	}
	await add("events", { id: "ev_0", kind: "reply", contact_id: "ct_1", alias_address: "amazon@shop.example", status: "sent", detail: null, created_at: now - H - 9 * MIN });
	await add("events", { id: "ev_1", kind: "reply", contact_id: "ct_6", alias_address: "spotify@mail.example", status: "rejected", detail: "Not sent: automatic reply", created_at: now - 20 * H });
	for (let n = 0; n < 30; n += 1) {
		const [contact_id, alias_address] = n % 3 ? ["ct_1", "amazon@shop.example"] : ["ct_7", "airbnb@shop.example"];
		await add("events", { id: `ev_${n + 2}`, kind: "reply", contact_id, alias_address, status: "sent", detail: null, created_at: Math.round(now - 2 * D - n * uneven(n) * D) });
		if (n % 5 === 0) await add("events", { id: `ev_s${n}`, kind: "send", contact_id: null, alias_address: "github@mail.example", status: "sent", detail: "Sent to maintainer@code.example from the dashboard", created_at: Math.round(now - 3 * D - n * 2 * D) });
	}
	await db.batch([
		db.prepare("UPDATE contacts SET (forward_count, last_forward_at) = (SELECT COUNT(*), MAX(created_at) FROM forwards WHERE contact_id = contacts.id AND status = 'sent')"),
		db.prepare("UPDATE contacts SET (reply_count, last_reply_at) = (SELECT COUNT(*), MAX(created_at) FROM events WHERE contact_id = contacts.id AND kind = 'reply' AND status = 'sent')"),
	]);

	const rules: [name: string, conditions: object[], actions: object[], applied: number, last: number][] = [
		["Block crypto spam", [{ type: "subject", match: "contains", values: ["crypto", "airdrop"] }], [{ type: "block", value: "true" }], 12, 3 * D],
		["Mark work mail", [{ type: "sender", match: "ends with", values: ["@company.example"] }], [{ type: "addLabel", value: "Work" }], 31, 13 * H],
		["No attachments in newsletters", [{ type: "alias", match: "starts with", values: ["newsletter"] }], [{ type: "removeAttachments", value: "true" }], 8, 10 * H],
	];
	for (const [index, [name, conditions, actions, applied, last]] of rules.entries()) await add("rules", { id: `rl_${index}`, name, position: index, conditions: JSON.stringify(conditions), actions: JSON.stringify(actions), applied, last_applied: now - last, created_at: now - 30 * D, updated_at: now - 30 * D });
	await add("blocklist", { id: "bl_0", kind: "domain", value: "coins.example", hits: 17, created_at: now - 25 * D, last_blocked_at: now - 2 * D });
	await add("blocklist", { id: "bl_1", kind: "address", value: "win@prize.example", hits: 4, created_at: now - 12 * D, last_blocked_at: now - 6 * D });

	const config = await loadConfig(env);
	const settings = await loadSettings(db);
	const messages: [folder: MailboxFolder, alias: string, from: string, name: string, subject: string, text: string, ago: number, seen: boolean, reason?: string, detail?: string][] = [
		["INBOX", "amazon@shop.example", "order-update@store.example", "Order updates", "Your order is on its way", "Your parcel left our warehouse this morning and arrives on Thursday.", H, false],
		["INBOX", "github@mail.example", "noreply@code.example", "Code Hosting", "A new sign-in to your account", "We noticed a sign-in from a new device. If this was you, there is nothing to do.", 2 * H, false],
		["INBOX", "newsletter@mail.example", "hello@reads.example", "Weekly Reads", "Five long reads for a slow Sunday", "On lighthouses, night trains and the people who still repair typewriters.", 10 * H, true],
		["INBOX", "airbnb@shop.example", "host@stays.example", "Mountain Stays", "How to find the cabin", "Take the second road after the bridge. The key is in the box by the door.", 26 * H, true],
		["Skipped", "netflix@mail.example", "news@films.example", "Films Weekly", "New this week: twelve films to watch", "Hand-picked films and series for the weekend, from quiet dramas to space adventures.", 5 * H, false, "promotions", "promotional mail is blocked for this alias"],
		["Skipped", "bank@shop.example", "statements@bank.example", "Example Bank", "Your statement for November", "Your monthly statement is ready. Sign in to online banking to read it.", 8 * H, true, "alias_off", "forwarding is off for this alias"],
		["Skipped", "steam@mail.example", "drop@coins.example", "Coin Drop", "Your crypto airdrop is waiting", "Claim your tokens before midnight. This offer is only for selected players.", 3 * D, true, "rule_block", "blocked by the rule Block crypto spam"],
		["Failed", "dropbox@shop.example", "no-reply@files.example", "Files", "A shared folder was changed", "Three files were added to the folder Holiday photos.", 2 * D, true, "failed", "Email Sending refused the message"],
	];
	for (const [folder, alias, from, name, subject, text, ago, seen, reason, detail] of messages) {
		const html = `<div style="font:16px/1.6 sans-serif;max-width:560px;margin:auto;padding:24px"><h2 style="margin:0 0 12px">${subject}</h2><p>${text}</p><p style="color:#777">${name}</p></div>`;
		const raw = [`From: ${name} <${from}>`, `To: ${alias}`, `Subject: ${subject}`, "MIME-Version: 1.0", 'Content-Type: multipart/alternative; boundary="b"', "", "--b", "Content-Type: text/plain; charset=utf-8", "", text, "--b", "Content-Type: text/html; charset=utf-8", "", html, "--b--", ""].join("\r\n");
		const stored = await storeMailboxMessage(env, config, settings, { folder, aliasAddress: alias, toAddress: alias, raw: new TextEncoder().encode(raw), flags: seen ? ["\\Seen"] : [], reason: reason ?? null, reasonDetail: detail ?? null });
		await db.prepare("UPDATE mailbox_messages SET created_at = ?, updated_at = ? WHERE id = ?").bind(now - ago, now - ago, stored!.id).run();
	}

	await add("passkeys", { id: "demo-phone", public_key: "", name: "Phone", created_at: now - 120 * D, last_used_at: now - 3 * D });
	await add("api_keys", { id: "ak_0", name: "Phone app", prefix: "demo1234", hash: "demo", created_at: now - 60 * D, last_used_at: now - 2 * H, scope: "apps", last_used_country: "TW" });
	await add("mail_passwords", { id: "mp_0", name: "Mail app", username: "aliasflare", prefix: "demo5678", hash: "demo", allow_imap: 1, allow_pop3: 0, allow_smtp: 1, created_at: now - 30 * D, last_used_at: now - 3 * H });

	await add("ai_chats", { id: "ch_0", busy_until: 0, created_at: now - 2 * H, updated_at: now - 2 * H });
	const chat = [
		{ role: "user", text: "Which aliases got the most mail this week?", at: now - 2 * H },
		{ role: "assistant", text: "These three were the busiest:\n\n| Alias | Messages |\n| --- | --- |\n| `amazon@shop.example` | 23 |\n| `github@mail.example` | 11 |\n| `newsletter@mail.example` | 5 |\n\n`bank@shop.example` is turned off, and **one message** was skipped because of that. Shall I turn it on again?", calls: [], stats: { seconds: 3, output: 96, exact: true } },
	];
	for (const [seq, message] of chat.entries()) await add("ai_messages", { chat_id: "ch_0", seq: seq + 1, content: JSON.stringify(message), created_at: now - 2 * H });
}

const labelId = (name: string) => `lb_${[...name].map((letter) => letter.charCodeAt(0).toString(16)).join("").padEnd(32, "0").slice(0, 32)}`;
