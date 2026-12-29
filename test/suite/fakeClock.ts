import { mock } from "node:test";

/**
 * Starts node:test's fake clock, for a test that lets other code run while
 * the clock is on. When VS Code runs the tests, VS Code and its extensions
 * use the same `setTimeout` and `clearTimeout`. If one of them cancels a
 * timer that it set during an earlier test, node:test removes a timer of the
 * current test in its place. So only timers of this clock are cancelled in it.
 */
export function enableFakeClock(
    options: Parameters<typeof mock.timers.enable>[0],
): void {
    const realClearTimeout = clearTimeout;
    mock.timers.enable(options);
    const fakeSetTimeout = setTimeout;
    const fakeClearTimeout = clearTimeout;
    const timers = new WeakSet<object>();
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
        const timer = fakeSetTimeout(...args);
        timers.add(timer);
        return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer) => {
        if (typeof timer === "object" && timer && timers.has(timer)) {
            fakeClearTimeout(timer);
        } else {
            realClearTimeout(timer);
        }
    }) as typeof clearTimeout;
}
