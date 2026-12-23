/**
 * Email tracker removal, in the spirit of Firefox Relay and DuckDuckGo Email Protection:
 * drop tracking pixels and strip tracking parameters from links. It is deliberately
 * conservative; it never rewrites link destinations, so nothing breaks beyond a missing pixel.
 */

/** Query parameters that only identify the recipient or the campaign. */
const TRACKING_PARAMS = new Set([
	"fbclid", "gclid", "dclid", "gbraid", "wbraid", "msclkid", "yclid", "twclid", "ttclid", "igshid", "li_fat_id",
	"mc_cid", "mc_eid", "_hsenc", "_hsmi", "__hssc", "__hstc", "__hsfp", "hsctatracking", "mkt_tok", "vero_id", "vero_conv",
	"oly_anon_id", "oly_enc_id", "rb_clickid", "s_cid", "ml_subscriber", "ml_subscriber_hash", "wickedid", "_kx", "ck_subscriber_id",
	"sc_cid", "trk", "trkcampaign", "mbid", "cmpid", "elqtrackid", "elqtrack", "elq", "elqaid", "elqat", "spm", "ref_src", "_ga",
]);
const TRACKING_PARAM_PREFIXES = ["utm_", "pk_", "mtm_", "hmb_", "ga_", "_ga_"];

const MAX_SRC_LENGTH = 2048;

/** URL patterns of known open-tracking pixels, whatever their declared size. */
const TRACKER_URL_PATTERNS: RegExp[] = [
	/list-manage\.com\/track\/open/i,
	/\/wf\/open\?/i, // SendGrid
	/mandrillapp\.com\/track\/open/i,
	/\/track\/open(\.php)?\b/i,
	/\.hubspotemail\.net\//i,
	/hubspotlinks\.com\/[^?#\s]{0,300}\/(e|o)\b/i,
	/\bopen\.convertkit-mail\d*\.com\//i,
	/\bmktoresp\.com\//i,
	/\bexct\.net\/open/i,
	/\brs6\.net\/on\.jsp/i,
	/\bmailtrack\.io\//i,
	/\bmltrk\.io\//i,
	/\bstreak\.com\/[^?#\s]{0,300}\/(pixel|open)/i,
	/\bt\.yesware\.com\//i,
	/\bbl-1\.com\//i, // Bananatag
	/\bmixmax\.com\/(api\/)?track/i,
	/\bsuperhuman\.com\/[^?#\s]{0,300}\.(gif|png)/i,
	/\bemltrk\.com\//i,
	/\bpixel\.(mailchimp|wp|facebook)\.com\//i,
	/\bopen\.substack\.com\//i,
	/\bemail\.mg\.[^/]+\/o\//i, // Mailgun
	/\bsparkpostmail\.com\/q\//i,
	/\bpostmarkapp\.com\/[^?#\s]{0,300}\/open/i,
	/\bcustomeriomail\.com\/e\/o\//i,
	/\bklclick\d*\.com\/[^?#\s]{0,300}\/open/i,
	/\/(open|opened|pixel|beacon)\.(gif|png|jpg)\b/i,
];

export function isTrackingParam(name: string): boolean {
	const lower = name.toLowerCase();
	return TRACKING_PARAMS.has(lower) || TRACKING_PARAM_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** "&" as an attribute of an HTML page may hold it. */
const HTML_AMPERSAND = /(&(?:amp;|#0*38;|#x0*26;)?)/i;

/**
 * Removes tracking query parameters from an http(s) link while preserving raw encoding of unrelated params.
 * `inHtml`: the link is as written in the page, which is how HTMLRewriter gives and takes attributes, so its
 * "&" is mostly "&amp;". What is kept stays exactly as it was written.
 */
export function cleanLink(href: string, inHtml = false): { href: string; changed: boolean } {
	const same = { href, changed: false };
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return same;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return same;
	// The "#" of an entity such as &#38; does not start the fragment.
	const fragment = href.search(inHtml ? /(?<!&)#/ : /#/);
	const end = fragment < 0 ? href.length : fragment;
	const start = href.indexOf("?");
	if (start < 0 || start + 1 >= end) return same;
	// Parameters at even places, what separates them at odd ones.
	const parts = href.slice(start + 1, end).split(inHtml ? HTML_AMPERSAND : /(&)/);
	let changed = false;
	let query = "";
	for (let i = 0; i < parts.length; i += 2) {
		const part = parts[i]!;
		const eq = part.indexOf("=");
		const rawName = (eq >= 0 ? part.slice(0, eq) : part).replace(/[\t\r\n]+/g, "");
		let decodedName = rawName.replace(/\+/g, " ");
		try {
			decodedName = decodeURIComponent(decodedName);
		} catch {
			// Keep undecodable key as-is.
		}
		if (rawName && isTrackingParam(decodedName)) changed = true;
		else query += `${query ? parts[i - 1] : "?"}${part}`;
	}
	return changed ? { href: `${href.slice(0, start)}${query}${href.slice(end)}`, changed } : same;
}

function pixelSize(value: string | null): number | null {
	if (value === null) return null;
	const match = value.trim().match(/^(\d+(?:\.\d+)?)(px)?$/i);
	return match ? Number(match[1]) : null;
}

/** True for an image that exists only to report an open. */
export function isTrackerImage(attributes: { src: string | null; width: string | null; height: string | null; style: string | null }): boolean {
	const { width, height, style } = attributes;
	// Patterns only look at the start of the address, which keeps a huge src cheap to test.
	const src = attributes.src?.slice(0, MAX_SRC_LENGTH) ?? null;
	if (src && TRACKER_URL_PATTERNS.some((pattern) => pattern.test(src))) return true;
	const w = pixelSize(width);
	const h = pixelSize(height);
	if (w !== null && h !== null && w <= 2 && h <= 2) return true;
	if (style) {
		const css = style.slice(0, MAX_SRC_LENGTH).toLowerCase().replace(/\s+/g, "");
		if (/display:none|visibility:hidden/.test(css) && src) return true;
		const cw = css.match(/(?:^|;)width:(\d+(?:\.\d+)?)px/)?.[1];
		const ch = css.match(/(?:^|;)height:(\d+(?:\.\d+)?)px/)?.[1];
		if (cw !== undefined && ch !== undefined && Number(cw) <= 2 && Number(ch) <= 2) return true;
	}
	return false;
}

/** Plain-text links: strip tracking parameters from every http(s) URL. */
export function cleanText(text: string): { text: string; removed: number } {
	let removed = 0;
	const out = text.replace(/https?:\/\/[^\s<>"')\]]+/gi, (match) => {
		let end = match.length;
		while (end > 0 && ".,;:!?".includes(match[end - 1]!)) end -= 1;
		const trail = match.slice(end);
		const link = end < match.length ? match.slice(0, end) : match;
		const cleaned = cleanLink(link);
		if (cleaned.changed) removed += 1;
		return cleaned.href + trail;
	});
	return { text: out, removed };
}
