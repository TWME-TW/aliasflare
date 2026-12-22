/** Rules in words, for the dashboard and the assistant's cards. */
import type { MessageKey, Translate } from "./i18n";
import { MAX_CONDITIONS, MAX_RULES, MAX_VALUE_LENGTH, MAX_VALUES, type Action, type Condition, type RuleError } from "./rules";

export function conditionText(t: Translate, condition: Condition): string {
	return `${t(`rules.type.${condition.type}`)} ${t(`rules.match.${condition.match}`)} “${condition.values.join("”, “")}”`;
}

export function actionText(t: Translate, action: Action): string {
	if (action.type === "block" || action.type === "removeAttachments" || action.type === "store" || action.type === "quarantine") return t(`rules.action.${action.type}`);
	if (action.type === "banner") return `${t("rules.action.banner")} (${action.value})`;
	// Only the host: a webhook address often carries a token of its own.
	if (action.type === "webhook") return `${t("rules.action.webhook")} (${URL.canParse(action.value) ? new URL(action.value).host : "?"})`;
	return `${t(`rules.action.${action.type}`)} “${action.value}”`;
}

const RULE_NOTICES: Record<RuleError["reason"], MessageKey> = {
	invalid: "notice.ruleInvalid",
	limit: "notice.ruleLimit",
	missing: "notice.ruleMissing",
	forwardTo: "notice.ruleForwardTo",
	webhook: "notice.ruleWebhook",
	unsupported: "notice.ruleUnsupported",
};

/** What is wrong with a rule, as a message for the owner. */
export const ruleNotice = (error: RuleError): { key: MessageKey; params: Record<string, string> } => ({
	key: RULE_NOTICES[error.reason],
	params: { max: String(MAX_RULES), conditions: String(MAX_CONDITIONS), values: String(MAX_VALUES), length: String(MAX_VALUE_LENGTH) },
});
