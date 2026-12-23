/** Turns of the event loop without a change after which nothing is going on any more. */
const QUIET_TURNS = 30;

/**
 * Waits until a session that runs in this process has nothing left to do: `state` is looked at after every turn
 * of the event loop, and is final when it has stayed the same for many of them. Counting turns instead of
 * milliseconds is as short as it can be, and just as right on a slow or busy machine. It sees only work that goes
 * on turn by turn, as with a stand-in for the Worker; for anything else, wait for the result (`vi.waitFor`).
 */
export async function quiet(state: () => unknown): Promise<void> {
	let last = state();
	for (let same = 0; same < QUIET_TURNS; same += 1) {
		await new Promise((resolve) => setImmediate(resolve));
		const now = state();
		if (now !== last) same = 0;
		last = now;
	}
}
