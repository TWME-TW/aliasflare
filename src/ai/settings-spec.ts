/**
 * The settings the assistant may propose to change, with how each is checked and shown. Every key of
 * Settings is either here or in Excluded, so a new setting does not compile until someone decides.
 */
import { SPAM_ACTIONS } from "../categories";
import { clashingDomain, isOwnAddress } from "../domains";
import { DOMAIN_PATTERN, extractEmail, SENDER_FORMATS } from "../format";
import { LOCALE_LIST, LOCALE_NAMES, type Locale, type MessageKey, type Translate } from "../i18n";
import {
	ALIAS_SEPARATORS,
	BANNER_LOCATIONS,
	FORWARD_METHODS,
	MAX_ALIAS_DOMAINS,
	MAX_NEW_ALIASES_SETTING,
	MAX_WEBHOOKS_PER_MINUTE_SETTING,
	normalizeSettings,
	POP3_DELETE_ACTIONS,
	QUOTA_POLICIES,
	RANDOM_ALIAS_FORMATS,
	SMTP_FROM_POLICIES,
	SPAM_WARNING_BEHAVIOURS,
	UNSUBSCRIBE_BEHAVIORS,
	UNSUBSCRIBE_FALLBACKS,
	type Settings,
} from "../settings";
import { STORAGE_BACKENDS } from "../storage";

/**
 * Not offered: the assistant's own switch, keys (encryption), a legacy copy of bannerLocation, a value
 * no page shows, and the per-domain unsubscribe table and the mail categories, which a from → to line cannot show well.
 */
type Excluded = "aiAssistant" | "aiChatRetentionDays" | "aiInstructions" | "aiMemory" | "pgpRecipients" | "showBanner" | "wkdAutoEncrypt" | "unsubscribeDomains" | "mailCategories";
export type SettingKey = Exclude<keyof Settings, Excluded>;

type Spec = {
	label: MessageKey;
	/** Decides where mail goes, who gets in or when stored mail is deleted: approving it takes a fresh passkey confirmation. */
	sensitive?: true;
} & (
	| { kind: "boolean" }
	| { kind: "number"; min: number; max: number }
	| { kind: "text"; max: number }
	| { kind: "email" }
	| { kind: "domains" }
	| { kind: "choice" | "choices"; values: readonly string[]; show: (t: Translate, value: string) => string }
);

const flag = (label: MessageKey, sensitive?: true): Spec => ({ kind: "boolean", label, ...(sensitive ? { sensitive } : {}) });
const number = (label: MessageKey, min: number, max: number, sensitive?: true): Spec => ({ kind: "number", label, min, max, ...(sensitive ? { sensitive } : {}) });
/** A choice whose options are named by the messages `<prefix>.<value>`. */
const choice = (label: MessageKey, values: readonly string[], prefix: string): Spec => ({ kind: "choice", label, values, show: (t, value) => t(`${prefix}.${value}` as MessageKey) });
const FOLDERS = ["INBOX", "Skipped", "Failed", "Sent", "Trash"] as const;

export const SETTING_SPECS: Record<SettingKey, Spec> = {
	forwardMethod: { ...choice("settings.forwardMethod", FORWARD_METHODS, "forwardMethod"), sensitive: true },
	senderFormat: {
		kind: "choice",
		label: "settings.senderFormat",
		values: SENDER_FORMATS.map((format) => format.value),
		show: (t, value) => (value === "NO_NAME" ? t("settings.noName") : (SENDER_FORMATS.find((format) => format.value === value)?.label ?? value)),
	},
	reverseAliasReplacement: flag("settings.replacement", true),
	sendAutoReplies: flag("settings.autoReplies"),
	includeSenderInReverseAlias: flag("settings.includeSender"),
	unsubscribeBehavior: { ...choice("settings.unsubscribe", UNSUBSCRIBE_BEHAVIORS, "unsub"), sensitive: true },
	unsubscribeFallback: { ...choice("settings.unsubFallback", UNSUBSCRIBE_FALLBACKS, "unsubFallback"), sensitive: true },
	unsubscribeRedirect: { kind: "email", label: "settings.unsubRedirect", sensitive: true },
	defaultDestination: { kind: "email", label: "settings.destination", sensitive: true },
	autoForwardNewAliases: flag("settings.autoForward"),
	createAliasesFromMail: flag("settings.createFromMail", true),
	newAliasesPerDay: number("settings.newAliasesPerDay", 0, MAX_NEW_ALIASES_SETTING),
	newAliasesPerSender: number("settings.newAliasesPerSender", 0, MAX_NEW_ALIASES_SETTING),
	aliasesFromMailOff: { kind: "domains", label: "ai.fromMailOff", sensitive: true },
	removeTrackers: flag("settings.trackers"),
	webhooksPerMinute: number("settings.webhooksPerMinute", 0, MAX_WEBHOOKS_PER_MINUTE_SETTING),
	bannerLocation: { ...choice("settings.bannerLocation", BANNER_LOCATIONS, "bannerLoc"), sensitive: true },
	defaultFromName: { kind: "text", label: "settings.defaultFromName", max: 100 },
	defaultEmailSubject: { kind: "text", label: "settings.defaultEmailSubject", max: 200 },
	spamWarningBehaviour: { ...choice("settings.spamWarning", SPAM_WARNING_BEHAVIOURS, "spamWarn"), sensitive: true },
	aliasSeparator: { kind: "choice", label: "settings.aliasSeparator", values: ALIAS_SEPARATORS, show: (_t, value) => value },
	language: { kind: "choice", label: "settings.mailLanguage", values: LOCALE_LIST, show: (_t, value) => LOCALE_NAMES[value as Locale] ?? value },
	simpleloginApi: flag("set.simpleloginApi", true),
	addyApi: flag("set.addyApi", true),
	mcpServer: flag("set.mcpServer", true),
	aliasDomains: { kind: "domains", label: "set.aliasDomains", sensitive: true },
	randomAliasFormat: choice("set.randomFormat", RANDOM_ALIAS_FORMATS, "set.format"),
	appSettings: flag("set.appSettings", true),
	appSensitive: flag("set.appSensitive", true),
	categorizeMail: flag("cat.enable", true),
	categorizeSpam: flag("cat.spamOn"),
	categorizeMarketing: flag("cat.marketingOn"),
	categorySpamAction: { ...choice("cat.spamAction", SPAM_ACTIONS, "cat.action"), sensitive: true },
	categorySubject: flag("cat.subject"),
	mailboxEnabled: flag("mb.enable", true),
	storeFailed: flag("mb.storeFailed"),
	storeSkippedAliasOff: flag("mb.storeSkippedAliasOff"),
	storeSkippedPromotions: flag("mb.storeSkippedPromotions"),
	storeSkippedRuleBlock: flag("mb.storeSkippedRuleBlock"),
	storeSkippedBlockedSender: flag("mb.storeSkippedBlockedSender"),
	storeSkippedUnknownAlias: flag("mb.storeSkippedUnknownAlias", true),
	storeForwardedCopy: flag("mb.storeForwardedCopy"),
	storeSentCopy: flag("mb.storeSentCopy"),
	mailboxRetentionDays: number("mb.retentionDays", 0, 3650, true),
	mailboxMaxMessageKb: number("mb.maxMessageKb", 64, 25600),
	mailboxQuotaMb: number("mb.quotaMb", 10, 102400, true),
	mailboxQuotaPolicy: { ...choice("mb.quotaPolicy", QUOTA_POLICIES, "mb.quota"), sensitive: true },
	mailboxStorageBackend: { ...choice("mb.storageBackend", STORAGE_BACKENDS, "mb.backend"), sensitive: true },
	mailboxMailflareIntegration: flag("mb.mailflareIntegration"),
	imapEnabled: flag("proto.imapEnable", true),
	pop3Enabled: flag("proto.pop3Enable", true),
	smtpEnabled: flag("proto.smtpEnable", true),
	pop3Folders: { kind: "choices", label: "proto.pop3Folders", values: FOLDERS, show: (t, value) => t(`mb.folder.${value}` as MessageKey), sensitive: true },
	pop3DeleteAction: { ...choice("proto.pop3Delete", POP3_DELETE_ACTIONS, "proto.pop3Del"), sensitive: true },
	smtpFromPolicy: { ...choice("proto.smtpFromPolicy", SMTP_FROM_POLICIES, "proto.smtpFrom"), sensitive: true },
	smtpRateLimitPerHour: number("proto.smtpRateLimit", 1, 1000),
};

export const isSettingKey = (key: string): key is SettingKey => Object.hasOwn(SETTING_SPECS, key);

export type SettingChange = { key: SettingKey; before: unknown; after: unknown };

export const sameValue = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** What is wrong with a value for this setting, for the model to correct, or null. */
function valueProblem(spec: Spec, value: unknown): string | null {
	switch (spec.kind) {
		case "boolean":
			return typeof value === "boolean" ? null : "must be true or false";
		case "number":
			return Number.isInteger(value) && (value as number) >= spec.min && (value as number) <= spec.max ? null : `must be a whole number from ${spec.min} to ${spec.max}`;
		case "text":
			return typeof value === "string" && value.length <= spec.max ? null : `must be text of at most ${spec.max} characters`;
		case "email":
			return typeof value === "string" && (value === "" || extractEmail(value.trim())) ? null : 'must be an email address, or "" for none';
		case "choice":
			return typeof value === "string" && spec.values.includes(value) ? null : `must be one of: ${spec.values.join(", ")}`;
		case "choices":
			return Array.isArray(value) && value.every((entry) => spec.values.includes(entry as string)) ? null : `must be a list of: ${spec.values.join(", ")}`;
		case "domains":
			return Array.isArray(value) && value.length <= MAX_ALIAS_DOMAINS && value.every((entry) => typeof entry === "string" && DOMAIN_PATTERN.test(entry.trim().toLowerCase()))
				? null
				: `must be the whole list of domain names, at most ${MAX_ALIAS_DOMAINS}`;
	}
}

/** The settings after these values are applied, cleaned the way saving them does. */
function applied(settings: Settings, values: Record<string, unknown>): Settings {
	const next: Record<string, unknown> = { ...settings, ...values };
	next.showBanner = next.bannerLocation !== "off";
	return normalizeSettings(next);
}

/** Rules between settings, as on the Settings page. */
export function settingsProblem(settings: Settings): { key: MessageKey; params?: Record<string, string> } | null {
	const clash = clashingDomain(settings.aliasDomains);
	if (clash) return { key: "notice.badAliasDomain", params: { value: clash } };
	const domainRules = Object.values(settings.unsubscribeDomains);
	if (
		[settings.defaultDestination, settings.unsubscribeRedirect, ...domainRules.map((rule) => rule.redirect)].some(
			(address) => address && isOwnAddress(address, settings.aliasDomains),
		)
	) {
		return { key: "notice.destinationOnReverse" };
	}
	const rules = [
		{ behavior: settings.unsubscribeBehavior, fallback: settings.unsubscribeFallback, redirect: settings.unsubscribeRedirect },
		...domainRules.map((rule) => ({
			behavior: rule.behavior ?? settings.unsubscribeBehavior,
			fallback: rule.fallback ?? settings.unsubscribeFallback,
			redirect: rule.redirect,
		})),
	];
	if (rules.some((rule) => (rule.behavior === "redirect_contact" || rule.fallback === "redirect_contact") && !rule.redirect && !settings.unsubscribeRedirect)) {
		return { key: "notice.unsubRedirectMissing" };
	}
	return null;
}

/** Checks what the model asked for and pairs each new value with the current one. */
export function settingChanges(settings: Settings, values: Record<string, unknown>): { changes: SettingChange[] } | { error: string } {
	for (const [key, value] of Object.entries(values)) {
		if (!isSettingKey(key)) return { error: `Unknown or protected setting: ${key.slice(0, 60)}. Call get_settings for the list.` };
		const problem = valueProblem(SETTING_SPECS[key], value);
		if (problem) return { error: `${key} ${problem}.` };
	}
	const next = applied(settings, values);
	const off = values.aliasesFromMailOff as string[] | undefined;
	if (off?.some((domain) => !next.aliasesFromMailOff.includes(domain.trim().toLowerCase()))) return { error: "aliasesFromMailOff may only hold domains that are in aliasDomains." };
	const changes = (Object.keys(values) as SettingKey[]).map((key) => ({ key, before: settings[key] as unknown, after: next[key] as unknown })).filter((change) => !sameValue(change.before, change.after));
	// The ones that need care are at the top of the card, not lost in a long list.
	changes.sort((left, right) => Number(!!SETTING_SPECS[right.key].sensitive) - Number(!!SETTING_SPECS[left.key].sensitive));
	return changes.length ? { changes } : { error: "Those settings already have these values." };
}

/**
 * Applies approved changes. Each is refused when its setting no longer has the value the owner saw,
 * so an approval never overwrites something newer.
 */
export function applyChanges(settings: Settings, changes: SettingChange[]): { values: Partial<Settings> } | { stale: true } | { problem: { key: MessageKey; params?: Record<string, string> } } {
	if (changes.some((change) => !sameValue(settings[change.key], change.before))) return { stale: true };
	const next = applied(settings, Object.fromEntries(changes.map((change) => [change.key, change.after])));
	const problem = settingsProblem(next);
	if (problem) return { problem };
	// A value may count on another change that was not ticked. What is saved is what the card showed, or nothing.
	if (changes.some((change) => !sameValue(next[change.key], change.after))) return { problem: { key: "ai.err.depends" } };
	return { values: Object.fromEntries(changes.map((change) => [change.key, next[change.key]])) };
}

/** A value as the owner reads it. */
export function showSetting(t: Translate, key: SettingKey, value: unknown): string {
	const spec = SETTING_SPECS[key];
	if (spec.kind === "boolean") return t(value ? "ai.on" : "ai.off");
	if (spec.kind === "choice") return spec.show(t, String(value));
	if (Array.isArray(value)) return value.map((entry) => (spec.kind === "choices" ? spec.show(t, String(entry)) : String(entry))).join(", ") || "—";
	return String(value ?? "") || "—";
}

/** The settings with their values and what each may be, for the model. */
export function describeSettings(t: Translate, settings: Settings) {
	return (Object.entries(SETTING_SPECS) as [SettingKey, Spec][]).map(([key, spec]) => ({
		key,
		meaning: t(spec.label),
		value: settings[key],
		allowed: spec.kind === "choice" || spec.kind === "choices" ? spec.values : spec.kind === "number" ? `${spec.min}-${spec.max}` : spec.kind,
	}));
}
