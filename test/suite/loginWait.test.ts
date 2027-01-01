import * as assert from "assert";
import * as fs from "fs";
import { mock } from "node:test";
import * as os from "os";
import * as path from "path";
import { AgentToolOrchestrator } from "../../gsl/agentToolOrchestrator";
import { setCallLogDirectory } from "../../gsl/callLog";
import { EAccessClient } from "../../gsl/eaccessClient";
import {
    DEFAULT_KEEPALIVE_INTERVAL_MILLIS,
    withClientForInstance,
    withOneShotEditorClient,
} from "../../gsl/editorClient";
import { BaseGameClient } from "../../gsl/gameClients";
import { enableFakeClock } from "./fakeClock";

suite("Wait before the same character logs in again", () => {
    const originalQuickLogin = EAccessClient.quickLogin;
    const originalConnect = BaseGameClient.prototype.connect;
    const START = Date.parse("2026-12-29T17:00:00Z");

    /** How the fake server treats a connection */
    type Server = {
        /** Until the game prompt; undefined for a login without an answer */
        promptAfter?: number;
        /** Closes a new connection after this time, before the prompt */
        closesAfter?: number;
        /** Until it closes a connection that we end */
        closesIn: number;
        /** The answer to a command; undefined for none */
        answer: (command: string, client: any) => string | undefined;
    };
    let server: Server;
    /** Errors of the next play.net logins */
    let refusals: Error[];
    /** Every login that reached play.net, and every game socket that closed */
    let logins: { character: string; server: string; at: number }[];
    let closings: { character: string; at: number }[];
    /** Every line sent to the game */
    let sent: string[];
    /** How long play.net takes */
    let playNetMillis: number;
    /** The latest client of each character */
    let clients: Record<string, any>;
    let directory: string;
    let testNumber = 0;
    let dev: string;

    const START_LINE = "Information about the verb look:";
    const END_LINE = "On Mon Sep 07 20:56:37 2026";
    const ANSWER = `${START_LINE}\n${END_LINE}`;
    const answer = (command: string) =>
        command.startsWith("/sv")
            ? `${START_LINE}\r\n${END_LINE}\r\n>`
            : "Done.\r\n>";

    setup(() => {
        enableFakeClock({ apis: ["setTimeout", "Date"], now: START });
        dev = `WAIT${++testNumber}`;
        server = { promptAfter: 1_000, closesIn: 0, answer };
        refusals = [];
        logins = [];
        closings = [];
        sent = [];
        playNetMillis = 0;
        clients = {};
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "gsl-wait-"));
        setCallLogDirectory(directory);
        EAccessClient.quickLogin = (async (
            _account: string,
            _password: string,
            name: string,
            character: string,
        ) => {
            logins.push({ character, server: name, at: now() });
            if (playNetMillis > 0) {
                await new Promise((resolve) =>
                    setTimeout(resolve, playNetMillis),
                );
            }
            const refusal = refusals.shift();
            if (refusal) throw refusal;
            return { sal: { character }, loginDetails: {} };
        }) as any;
        BaseGameClient.prototype.connect = function (
            this: any,
            { character }: any,
        ) {
            clients[character] = this;
            let close!: () => void;
            const closed = new Promise<void>((resolve) => {
                close = () => {
                    closings.push({ character, at: now() });
                    close = () => {};
                    resolve();
                };
            });
            this.server = {
                closed,
                send: (command: string) => {
                    sent.push(command.trim());
                    const text = server.answer(command.trim(), this);
                    if (text !== undefined) {
                        setTimeout(() => this.serverText(text), 100);
                    }
                },
                close: () => {
                    if (server.closesIn === 0) close();
                    else setTimeout(() => close(), server.closesIn);
                    return closed;
                },
                drop: () => close(),
                removeAllListeners: () => {},
            };
            this.closeSocket = () => close();
            const { promptAfter, closesAfter } = server;
            if (closesAfter !== undefined) {
                setTimeout(() => serverCloses(character), closesAfter);
            } else if (promptAfter !== undefined) {
                setTimeout(() => this.serverText("Hi.\r\n>"), promptAfter);
            }
        };
    });
    teardown(() => {
        // The fake clock of the next test must not get a timer of this one.
        Object.values(clients).forEach((client) => client.destroy());
        mock.timers.reset();
        EAccessClient.quickLogin = originalQuickLogin;
        BaseGameClient.prototype.connect = originalConnect;
        setCallLogDirectory(undefined);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    const now = () => Date.now() - START;
    const pass = async (millis: number, step = 50) => {
        for (let passed = 0; passed < millis; passed += step) {
            mock.timers.tick(step);
            await new Promise((resolve) => setImmediate(resolve));
        }
    };
    const serverCloses = (character: string) => {
        clients[character].closeSocket();
        clients[character].serverClosed();
    };
    const reset = (character: string) => {
        clients[character].closeSocket();
        clients[character].serverError(
            Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        );
    };
    const loginOf = (character: string, instance = dev) => ({
        account: "W_TEST",
        instance,
        character,
        password: "secret-password",
    });
    type Result = { text?: string; at?: number };
    const settle = (promise: Promise<unknown>): Result => {
        const result: Result = {};
        const end = (text: string) =>
            void Object.assign(result, { text, at: now() });
        promise.then(
            (value) => end(String(value)),
            (error: Error) => end(`failed: ${error.message}`),
        );
        return result;
    };
    const verb = async (client: any) => {
        const reply = await client.executeCommand("/sv look", {
            captureStart: /^Information/,
            captureEnd: /^On /,
            timeoutMillis: 15_000,
            includeStartLine: true,
            includeEndLine: true,
        });
        return reply.join("\n");
    };
    /** Sends a call to one character's queue */
    const call = (
        character = "A",
        task: (client: any) => unknown = verb,
        instance = dev,
        queue = `${character}@${instance}`,
    ) =>
        settle(
            withClientForInstance(
                queue,
                {
                    login: loginOf(character, instance),
                    console: { log: () => {} },
                    downloadLocation: os.tmpdir(),
                    loggingEnabled: false,
                    onCreate: () => {},
                },
                task,
            ),
        );
    /** Calls that any of these characters can take */
    const pool = (...characters: string[]) => {
        const orchestrator = new AgentToolOrchestrator({
            getCredentials: async () => characters.map((name) => loginOf(name)),
            getCurrentAuthor: () => undefined,
            downloadLocation: os.tmpdir(),
            console: { log: () => {} },
        });
        return () => settle(orchestrator.getVerbData("look"));
    };
    const lines = (): any[] =>
        fs
            .readdirSync(directory)
            .flatMap((day) =>
                fs
                    .readFileSync(path.join(directory, day), "utf8")
                    .trim()
                    .split("\n"),
            )
            .map((line) => JSON.parse(line));
    const loginLines = () =>
        lines().filter(
            ({ event, action }) => event === "start" && action === "login",
        );
    const reasons = () =>
        lines()
            .filter(({ event }) => event === "disconnect")
            .map(({ reason }) => reason);
    /** Milliseconds between a character's last closing and its next login */
    const waits = (character = "A") =>
        closings
            .filter((closing) => closing.character === character)
            .flatMap(({ at }) => {
                const next = logins.find(
                    (login) => login.character === character && login.at >= at,
                );
                return next ? [next.at - at] : [];
            });
    const assertWaited = (character = "A") => {
        const [wait, ...more] = waits(character);
        assert.deepStrictEqual(more, []);
        assert.ok(wait >= 5_000 && wait <= 5_300, `waited ${wait}ms`);
    };

    // Each ends A's connection, and the next call has to log in again.
    const kinds: {
        name: string;
        end: () => Promise<unknown>;
        reason: string;
    }[] = [
        {
            name: "an idle logout by the server",
            end: async () => serverCloses("A"),
            reason: "closed by the server while idle",
        },
        {
            name: "a reply without an end",
            end: async () => {
                server.answer = () => `${START_LINE}\r\n>`;
                call();
                await pass(15_400);
            },
            reason: "a reply had no end during /sv",
        },
        {
            name: "no reply in time",
            end: async () => {
                server.answer = () => undefined;
                call("A", (client) => client.showScriptRaw(5313));
                await pass(15_400);
            },
            reason: "no reply in time during /ss 5313",
        },
        {
            name: "a call over its time limit",
            end: async () => {
                call("A", () => new Promise(() => {}));
                await pass(30_400);
            },
            reason: "a call took over 30 seconds",
        },
        {
            name: "an unexpected error",
            end: async () => {
                call("A", () => Promise.reject(new Error("unexpected")));
                await pass(400);
            },
            reason: "a task failed",
        },
        {
            name: "a keepalive without an answer",
            end: async () => {
                server.answer = () => undefined;
                await pass(DEFAULT_KEEPALIVE_INTERVAL_MILLIS + 14_300);
            },
            reason: "a keepalive failed",
        },
    ];
    for (const { name, end, reason } of kinds) {
        test(`waits 5 seconds after ${name}, and logs why`, async () => {
            call();
            await pass(2_000);
            await end();
            server.answer = answer;

            const next = call();
            await pass(8_000);

            assert.strictEqual(next.text, ANSWER);
            assertWaited();
            assert.deepStrictEqual(reasons(), [reason]);
            assert.deepStrictEqual(
                loginLines().map(({ detail }) => detail),
                ["first login since the daemon started", `again: ${reason}`],
            );
        });
    }

    test("waits after a connection that was dropped without a logout", async () => {
        call();
        await pass(2_000);
        clients.A.drop();
        clients.A.serverClosed();
        const next = call();
        await pass(6_500);

        assert.strictEqual(next.text, ANSWER);
        assertWaited();
    });

    test("counts from the moment the socket is really closed", async () => {
        server.closesIn = 1_500;
        call();
        await pass(2_000);
        call("A", () => Promise.reject(new Error("unexpected")));
        await pass(100);
        const next = call();
        await pass(8_000);

        assert.strictEqual(next.text, ANSWER);
        assert.ok(closings[0].at >= 3_500);
        assertWaited();
    });

    test("the second try of a failed login waits, and so does the next call", async () => {
        server.promptAfter = undefined;
        const first = call();
        await pass(42_000);

        assert.match(first.text!, /task timed out after 30000ms/);
        assert.strictEqual(logins.length, 2);
        server.promptAfter = 1_000;
        const next = call();
        await pass(8_000);
        assert.strictEqual(next.text, ANSWER);
        waits().forEach((wait) => assert.ok(wait >= 5_000, `${waits()}`));
        assert.deepStrictEqual(
            loginLines().map(({ detail }) => detail),
            [
                "first login since the daemon started",
                "second try: the login failed",
                "again: the login was cancelled",
            ],
        );
    });

    test("a login that the server closes is a failed login", async () => {
        server.closesAfter = 500;
        call();
        await pass(15_400);
        server.closesAfter = undefined;
        await pass(3_000);

        assert.deepStrictEqual(reasons(), [
            "closed by the server during the login",
        ]);
        assert.strictEqual(
            loginLines()[1].detail,
            "second try: the login failed",
        );
    });

    test("a login that play.net refuses had no connection to wait for", async () => {
        refusals = [new Error("connection closed")];
        const only = call();
        await pass(2_000);

        assert.strictEqual(only.text, ANSWER);
        assert.deepStrictEqual(
            logins.map(({ at }) => at < 1_000),
            [true, true],
        );
    });

    test("a login that is cancelled doesn't sit out the wait", async () => {
        call();
        await pass(2_000);
        serverCloses("A");
        const abort = new AbortController();
        const login = settle(
            withOneShotEditorClient(
                { ...loginOf("A"), requireDevelopment: true },
                async () => "ok",
                abort.signal,
            ),
        );
        await pass(1_000);
        assert.strictEqual(login.text, undefined);

        abort.abort();
        await pass(100);

        assert.match(login.text!, /login cancelled/);
        assert.strictEqual(loginLines().length, 1);
    });

    test("another character or server doesn't wait", async () => {
        const other = `OTHER${testNumber}`;
        call();
        await pass(2_000);
        serverCloses("A");
        const calls = [call("B"), call("A", verb, other)];
        await pass(1_500);

        calls.forEach(({ text }) => assert.strictEqual(text, ANSWER));
    });

    test("the same character waits in another queue too", async () => {
        call();
        await pass(2_000);
        serverCloses("A");
        call("a", verb, dev, "another queue");
        await pass(4_900);
        assert.strictEqual(logins.length, 1);
        await pass(500);
        assert.strictEqual(logins.length, 2);
    });

    test("the wait doesn't count against the limits of the call and the login", async () => {
        server.closesIn = 1_900;
        call();
        await pass(2_000);
        call("A", () => Promise.reject(new Error("unexpected")));
        await pass(100);

        // 14 seconds for the login and 14 for the answer: 28 of the 30.
        server.promptAfter = 14_000;
        server.answer = () => undefined;
        const next = call();
        await pass(34_500);
        assert.strictEqual(next.text, undefined);
        clients.A.serverText(answer("/sv look"));
        await pass(100);

        assert.strictEqual(next.text, ANSWER);
        assert.ok(next.at! - 2_100 > 34_000);
    });

    test("a call still runs into its limit after a wait", async () => {
        call();
        await pass(2_000);
        serverCloses("A");
        const next = call("A", () => new Promise(() => {}));
        await pass(34_000);
        assert.strictEqual(next.text, undefined);
        await pass(1_500);
        assert.match(next.text!, /task timed out after 30000ms/);
    });

    test("a command that a reset interrupts is answered after the wait", async () => {
        call();
        await pass(2_000);
        server.answer = () => undefined;
        const interrupted = call();
        await pass(1_000);
        reset("A");
        server.answer = answer;
        // With the wait, the reply takes longer than the command may.
        server.promptAfter = 12_000;
        await pass(18_500);

        assert.strictEqual(interrupted.text, ANSWER);
        assertWaited();
        assert.strictEqual(
            loginLines()[1].detail,
            "again: failed: ECONNRESET during /sv",
        );
    });

    test("a call in the wait after an idle reset logs in only once", async () => {
        call();
        await pass(2_000);
        reset("A");
        await pass(1_000);
        const next = call();
        await pass(6_000);

        assert.strictEqual(next.text, ANSWER);
        assertWaited();
        assert.strictEqual(logins.length, 2);
    });

    for (const millis of [0, 400]) {
        test(`a pooled call in that wait uses the login of the reset (play.net takes ${millis}ms)`, async () => {
            const send = pool("A");
            send();
            await pass(2_000);
            playNetMillis = millis;
            reset("A");
            await pass(1_000);
            const next = send();
            const more = send();
            await pass(6_500);

            assert.strictEqual(next.text, ANSWER);
            assert.strictEqual(more.text, ANSWER);
            assertWaited();
            assert.strictEqual(logins.length, 2);
            assert.strictEqual(loginLines().length, 2);
            // Nothing is sent before the prompt, or sent again.
            assert.strictEqual(sent.length, 3);
        });
    }

    test("a changed login doesn't wait for the last one's reconnect", async () => {
        call();
        await pass(2_000);
        server.promptAfter = undefined;
        reset("A");
        await pass(6_000);
        assert.strictEqual(logins.length, 2);
        server.promptAfter = 1_000;
        const next = call("B", verb, dev, `A@${dev}`);
        await pass(1_500);

        assert.strictEqual(next.text, ANSWER);
    });

    test("an idle reset doesn't send the last command again", async () => {
        call();
        await pass(2_000);
        reset("A");
        await pass(8_000);

        assert.strictEqual(logins.length, 2);
        assert.deepStrictEqual(sent, ["/sv look"]);
    });

    test("a failed login after a reset closes its connection", async () => {
        call();
        await pass(2_000);
        server.promptAfter = undefined;
        reset("A");
        await pass(20_500);
        assert.strictEqual(closings.length, 2);
        assert.strictEqual(reasons()[1], "the login failed");

        server.promptAfter = 1_000;
        await pass(5_000);
        const next = call();
        await pass(8_000);
        assert.strictEqual(next.text, ANSWER);
        assert.ok(waits().every((wait) => wait >= 5_000));
        assert.strictEqual(loginLines()[2].detail, "again: the login failed");
    });

    test("another character takes the calls of one that waits", async () => {
        const send = pool("A", "B");
        send();
        send();
        await pass(2_000);
        assert.deepStrictEqual(Object.keys(clients), ["A", "B"]);

        // A is the first free one, but B needs no login.
        serverCloses("A");
        const idle = send();
        await pass(300);
        assert.strictEqual(idle.text, ANSWER);

        // B is busy for 3 seconds, and still sooner free than A.
        server.answer = () => undefined;
        const busy = send();
        const waiting = send();
        await pass(3_000);
        assert.strictEqual(logins.length, 2);
        server.answer = answer;
        clients.B.serverText(answer("/sv look"));
        await pass(700);
        assert.strictEqual(busy.text, ANSWER);
        assert.strictEqual(waiting.text, ANSWER);
        assert.strictEqual(logins.length, 2);
    });

    test("a call goes to the character that waits if no other is free", async () => {
        const send = pool("A", "B");
        send();
        send();
        await pass(2_000);
        serverCloses("A");
        server.answer = () => undefined;
        const busy = send();
        const waiting = send();
        await pass(4_900);
        assert.strictEqual(logins.length, 2);
        server.answer = answer;
        await pass(1_500);

        assert.strictEqual(busy.text, undefined);
        assert.strictEqual(waiting.text, ANSWER);
        assertWaited();
    });

    test("in a login pause, calls fail at once and don't sit out the wait", async () => {
        server.promptAfter = undefined;
        const send = pool("A", "B", "C");
        const calls = Array.from({ length: 12 }, send);
        await pass(16_500);

        calls.forEach(({ text }) => assert.match(text!, /isn't answering/));
        assert.strictEqual(logins.length, 3);
        const late = send();
        await pass(100);
        assert.match(late.text!, /isn't answering/);
        // The pause goes on for its minute, and then one login ends it.
        server.promptAfter = 1_000;
        await pass(59_000);
        const next = send();
        await pass(2_000);
        assert.strictEqual(next.text, ANSWER);
        assert.strictEqual(logins.length, 4);
    });

    test("the log names a command without its text", async () => {
        const dropped = async (command: string) => {
            server.answer = () => undefined;
            call("A", async (client) => {
                client.trySend(command);
                await new Promise((resolve) => setTimeout(resolve, 200));
                serverCloses("A");
            });
            await pass(8_000);
            return reasons().at(-1);
        };
        const during = "closed by the server during";
        assert.strictEqual(
            await dropped("/svf Bob NoTables"),
            `${during} /svf`,
        );
        assert.strictEqual(
            await dropped("/agent callmatch check Bob"),
            `${during} /agent callmatch`,
        );
        assert.strictEqual(await dropped("/ms 24661"), `${during} /ms 24661`);
        // The editor's letters and a script's lines aren't commands.
        assert.strictEqual(
            await dropped("secret"),
            "closed by the server while idle",
        );
        assert.doesNotMatch(JSON.stringify(lines()), /Bob|secret|W_TEST/);
    });
});
