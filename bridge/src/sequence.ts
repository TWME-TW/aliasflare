/** Parses an IMAP sequence set like "1,3:5,10:*" against available sequence numbers or UIDs. */
export function matchSequenceSet<T extends { seq: number; uid: number }>(setStr: string, items: T[], isUid: boolean): T[] {
	if (!items.length) return [];
	const maxVal = isUid ? items[items.length - 1]!.uid : items.length;
	const ranges = setStr.split(",").map((part) => part.trim()).filter(Boolean);
	const intervals: [number, number][] = [];
	for (const range of ranges) {
		const [rawStart, rawEnd] = range.split(":");
		const parseVal = (v: string) => (v === "*" ? maxVal : Number.parseInt(v, 10));
		const start = parseVal(rawStart!);
		const end = rawEnd !== undefined ? parseVal(rawEnd) : start;
		if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
		intervals.push([Math.min(start, end), Math.max(start, end)]);
	}
	if (!intervals.length) return [];
	// Merge overlapping intervals so matching is O((R + N) log R) instead of O(R * N).
	intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: [number, number][] = [];
	for (const [lo, hi] of intervals) {
		const prev = merged[merged.length - 1];
		if (prev && lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi);
		else merged.push([lo, hi]);
	}
	const out: T[] = [];
	let idx = 0;
	for (const item of items) {
		const v = isUid ? item.uid : item.seq;
		while (idx < merged.length && merged[idx]![1] < v) idx += 1;
		if (idx < merged.length && v >= merged[idx]![0] && v <= merged[idx]![1]) out.push(item);
	}
	return out;
}
