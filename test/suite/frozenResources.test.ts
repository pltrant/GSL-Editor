import * as assert from "assert";

import { EditorClientInterface } from "../../gsl/editorClient";
import { fetchFrozenResources } from "../../gsl/frozenResources";

const HEADER = "type,id,status,gm,access";
const SCRIPT = 'script,17323,FROZEN,"W_GS4-A",4';
const VERB = 'verb,/scache,FROZEN,"W_GS4-B",4';
const VERB_SCRIPT = 'verb_script,19377,FROZEN,"W_GS4-B",4';
const SEGMENT = 'segment,501,LOCKED,"W_GS4-C",5';
const MESSAGE = "The sun rises.";
const CLEAN = [HEADER, SCRIPT, VERB, VERB_SCRIPT, SEGMENT];
const CLOSING = ["", "3 frozen resource(s)."];

suite("fetchFrozenResources", () => {
    /** Reads with one reply per expected `/freeze list csv` */
    const read = async (...replies: string[][]) => {
        const log: string[] = [];
        const timeouts: number[] = [];
        const client = {
            executeCommand: async (
                _command: string,
                { timeoutMillis }: { timeoutMillis: number },
            ) => {
                timeouts.push(timeoutMillis);
                const reply = replies.shift();
                assert.ok(reply, "an unexpected extra read");
                return [...reply];
            },
        } as unknown as EditorClientInterface;
        const result = await fetchFrozenResources(client, (message) =>
            log.push(message),
        ).catch((e: Error) => e);
        assert.strictEqual(replies.length, 0, "a read did not happen");
        const scripts =
            result instanceof Error
                ? result.message
                : Object.keys(result.script ?? {});
        return { result, scripts, log, timeouts };
    };

    test("a clean list, with a verb converted to its script", async () => {
        const { result, log } = await read([...CLEAN, ...CLOSING]);

        assert.deepStrictEqual(result, {
            script: {
                17323: {
                    type: "script",
                    id: "17323",
                    status: "FROZEN",
                    gm: "W_GS4-A",
                    access: "4",
                },
                19377: {
                    type: "script",
                    id: "19377",
                    status: "FROZEN",
                    gm: "W_GS4-B",
                    access: "4",
                },
            },
            segment: {
                501: {
                    type: "segment",
                    id: "501",
                    status: "LOCKED",
                    gm: "W_GS4-C",
                    access: "5",
                },
            },
        });
        assert.deepStrictEqual(log, []);
    });

    test("an empty list", async () => {
        const { result, log } = await read([
            HEADER,
            "",
            "0 frozen resource(s).",
        ]);

        assert.deepStrictEqual(result, {});
        assert.deepStrictEqual(log, []);
    });

    test("a verb that has no script is left out", async () => {
        const { scripts } = await read([
            HEADER,
            'verb,curtsey,FROZEN,"W_GS4-B",5',
            'verb_script,0,FROZEN,"W_GS4-B",5',
            "",
            "1 frozen resource(s).",
        ]);

        assert.deepStrictEqual(scripts, []);
    });

    test("a message on its own line is skipped and logged, wherever it lands", async () => {
        for (let at = 0; at <= CLEAN.length; at++) {
            const { scripts, log } = await read([
                ...CLEAN.slice(0, at),
                MESSAGE,
                ...CLEAN.slice(at),
                ...CLOSING,
            ]);

            assert.deepStrictEqual(scripts, ["17323", "19377"]);
            assert.strictEqual(log.length, 1);
            assert.match(log[0], /"The sun rises\."/);
        }
    });

    // Every reply here hides a row, so none may count as a complete list.
    const incomplete: { [name: string]: string[] } = {
        "a missing row": [HEADER, VERB, VERB_SCRIPT, SEGMENT, ...CLOSING],
        "a missing verb row": [
            HEADER,
            SCRIPT,
            VERB_SCRIPT,
            SEGMENT,
            ...CLOSING,
        ],
        "a missing verb_script row": [
            HEADER,
            SCRIPT,
            VERB,
            SEGMENT,
            ...CLOSING,
        ],
        "a missing verb_script row at the end": [
            HEADER,
            SCRIPT,
            SEGMENT,
            VERB,
            ...CLOSING,
        ],
        "a message before a row": [
            HEADER,
            MESSAGE + SCRIPT,
            ...CLEAN.slice(2),
            ...CLOSING,
        ],
        "a message after a row": [
            HEADER,
            SCRIPT + MESSAGE,
            ...CLEAN.slice(2),
            ...CLOSING,
        ],
        "a message before the count": [
            ...CLEAN,
            "",
            MESSAGE + "3 frozen resource(s).",
        ],
        "a message that ends the list early": [
            ...CLEAN.slice(0, 2),
            'Bob says, "1 frozen resource(s)."',
        ],
    };
    // Cut the script row, and the verb_script row, at every character.
    for (const row of [SCRIPT, VERB_SCRIPT]) {
        for (let at = 1; at < row.length; at++) {
            for (const [how, cut] of [
                ["cut", [row.slice(0, at)]],
                ["split by a newline", [row.slice(0, at), row.slice(at)]],
                [
                    "split by a message",
                    [row.slice(0, at) + MESSAGE, row.slice(at)],
                ],
            ] as const) {
                incomplete[`${row} ${how} at ${at}`] = [
                    ...CLEAN.flatMap((line) => (line === row ? cut : [line])),
                    ...CLOSING,
                ];
            }
        }
    }

    test("an incomplete list is read once more", async () => {
        for (const [name, reply] of Object.entries(incomplete)) {
            const { scripts, log, timeouts } = await read(reply, [
                ...CLEAN,
                ...CLOSING,
            ]);

            assert.deepStrictEqual(scripts, ["17323", "19377"], name);
            assert.match(log[log.length - 1], /is incomplete/, name);
            assert.strictEqual(timeouts[0], 15_000);
            assert.ok(timeouts[1] <= 15_000, "both reads share the 15s");
        }
    });

    test("the second read gets what is left of the 15s", async () => {
        const originalNow = performance.now;
        let calls = 0;
        performance.now = () => (calls++ === 0 ? 0 : 5_000);
        try {
            const { timeouts } = await read(incomplete["a missing row"], [
                ...CLEAN,
                ...CLOSING,
            ]);

            assert.deepStrictEqual(timeouts, [15_000, 10_000]);
        } finally {
            performance.now = originalNow;
        }
    });

    test("an incomplete list is not read again once the 15s are over", async () => {
        // As when the first read had to wait for a login.
        const originalNow = performance.now;
        let calls = 0;
        performance.now = () => (calls++ === 0 ? 0 : 15_001);
        try {
            const { scripts, timeouts } = await read(
                incomplete["a missing row"],
            );

            assert.match(String(scripts), /did not match/);
            assert.deepStrictEqual(timeouts, [15_000]);
        } finally {
            performance.now = originalNow;
        }
    });

    test("a list that is incomplete twice is an error", async () => {
        for (const [name, reply] of Object.entries(incomplete)) {
            const { scripts } = await read(reply, reply);

            assert.match(String(scripts), /did not match/, name);
        }
    });
});
