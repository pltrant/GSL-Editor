import * as assert from "assert";
import { mock } from "node:test";
import { TimeLimit } from "../../../gsl/util/timeLimit";
import { enableFakeClock } from "../fakeClock";

suite("Time limit that can stand still", () => {
    let reached: number[];
    let limit: TimeLimit;
    const after = (millis: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, millis));
    /** A millisecond at a time, so that what a timer resolved runs first */
    const tick = async (millis: number) => {
        for (let i = 0; i < millis; i++) {
            mock.timers.tick(1);
            await Promise.resolve();
            await Promise.resolve();
        }
    };

    setup(() => {
        enableFakeClock({ apis: ["setTimeout", "Date"], now: 0 });
        reached = [];
        limit = new TimeLimit(() => reached.push(Date.now()), 3_000);
    });

    teardown(() => mock.timers.reset());

    test("a wait doesn't count", async () => {
        await tick(1_000);
        void limit.pauseDuring(after(1_000));

        await tick(2_999);
        assert.deepStrictEqual(reached, []);
        await tick(1);
        assert.deepStrictEqual(reached, [4_000]);
    });

    test("pausing twice for one wait counts it once", async () => {
        await tick(1_000);
        const wait = after(1_000);
        void limit.pauseDuring(wait);
        await tick(400);
        void limit.pauseDuring(wait);

        await tick(2_599);
        assert.deepStrictEqual(reached, []);
        await tick(1);
        assert.deepStrictEqual(reached, [4_000]);
        await tick(10_000);
        assert.deepStrictEqual(reached, [4_000]);
    });

    test("a cleared limit stays cleared after its wait", async () => {
        void limit.pauseDuring(after(1_000));
        limit.clear();

        await tick(10_000);
        assert.deepStrictEqual(reached, []);
    });
});
