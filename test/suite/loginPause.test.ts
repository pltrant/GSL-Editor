import * as assert from "assert";
import * as fs from "fs";
import { mock } from "node:test";
import * as os from "os";
import * as path from "path";
import { AgentToolOrchestrator } from "../../gsl/agentToolOrchestrator";
import { setCallLogDirectory } from "../../gsl/callLog";
import { EAccessClient } from "../../gsl/eaccessClient";
import {
    withClientForInstance,
    withOneShotEditorClient,
} from "../../gsl/editorClient";
import { BaseGameClient } from "../../gsl/gameClients";
import { enableFakeClock } from "./fakeClock";

suite("Login pause", () => {
    const originalQuickLogin = EAccessClient.quickLogin;
    const originalConnect = BaseGameClient.prototype.connect;
    const START = Date.parse("2026-12-29T17:00:00Z");
    const PAUSED =
        /^The \S+ game server isn't answering: logins have timed out since \w+ \d+, \d\d:\d\d:\d\d \S+\. The next login is possible at \d\d:\d\d:\d\d \S+\.$/;

    /**
     * What each fake server does with a login: "down" sends what Dev's front
     * server does when the game behind it is down, "silent" sends nothing.
     */
    let servers: Record<string, "up" | "down" | "silent" | "refuses">;
    /** Every login sent, as "character@server seconds" */
    let logins: string[];
    /** Servers and queues live as long as the process, so each test has its own */
    let testNumber = 0;
    let dev: string;

    setup(() => {
        enableFakeClock({ apis: ["setTimeout", "Date"], now: START });
        dev = `DEV${++testNumber}`;
        servers = { [dev]: "down" };
        logins = [];
        EAccessClient.quickLogin = (async (
            _account: string,
            _password: string,
            server: string,
            character: string,
        ) => {
            logins.push(`${character}@${server} ${seconds()}`);
            if (servers[server] === "refuses") {
                throw Object.assign(
                    new Error("Quick login failed due to PASSWORD"),
                    { name: "QuickLoginError", code: "PASSWORD" },
                );
            }
            return { sal: { gamehost: server }, loginDetails: {} };
        }) as any;
        BaseGameClient.prototype.connect = function (this: any, sal: any) {
            const server = servers[sal.gamehost];
            this.server = {
                send: () => {},
                close: async () => {},
                removeAllListeners: () => {},
            };
            if (server === "silent") return;
            setTimeout(() => {
                if (server === "up") return this.serverText("Welcome.\r\n>");
                this.serverText("Please wait for connection to game server.\n");
                this.serverClosed();
            }, 1_000);
        };
    });
    teardown(() => {
        mock.timers.reset();
        EAccessClient.quickLogin = originalQuickLogin;
        BaseGameClient.prototype.connect = originalConnect;
        setCallLogDirectory(undefined);
    });

    const seconds = () => Math.floor((Date.now() - START) / 1_000);
    const pass = async (millis: number, step = 250) => {
        for (let passed = 0; passed < millis; passed += step) {
            mock.timers.tick(step);
            await new Promise((resolve) => setImmediate(resolve));
        }
    };
    /** Sends a call and notes how it ended, as "answer" or the error, and when */
    const call = (
        character: string,
        server = dev,
        task: (client: any) => unknown = () => "ok",
    ) => {
        const result: { text?: string; at?: number } = {};
        const end = (text: string) =>
            Object.assign(result, { text, at: seconds() });
        withClientForInstance(
            `${character}@${server}`,
            {
                login: {
                    account: "W_TEST",
                    instance: server,
                    character,
                    password: "secret-password",
                },
                console: { log: () => {} },
                downloadLocation: os.tmpdir(),
                loggingEnabled: false,
                onCreate: () => {},
            },
            task,
        ).then(
            (value) => end(String(value)),
            (error: Error) => end(error.message),
        );
        return result;
    };
    /** Three characters log in at once and get no answer */
    const startPause = async () => {
        const calls = ["A", "B", "C"].map((name) => call(name));
        await pass(16_000);
        assert.strictEqual(logins.length, 3);
        calls.forEach(({ text }) => assert.match(text!, PAUSED));
        logins = [];
    };

    const localTime = (second: number, date = {}) =>
        new Date(START + second * 1_000).toLocaleString("en-US", {
            ...date,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
            timeZoneName: "short",
        });

    for (const kind of ["down", "silent"] as const) {
        test(`the third login in a row at a ${kind} server starts the pause`, async () => {
            servers[dev] = kind;
            // A silent server leaves it to us to close the connection, so the
            // second try waits 5 seconds. It is cut off by the task's limit.
            const wait = kind === "silent" ? 5 : 0;
            const first = call("A");
            await pass(31_000 + wait * 1_000);
            assert.match(first.text!, /task timed out after 30000ms/);
            const second = call("B");
            await pass(15_000);
            assert.strictEqual(second.text, undefined);
            await pass(1_000);

            assert.strictEqual(
                second.text,
                `The ${dev} game server isn't answering: logins have timed out since ` +
                    `${localTime(15, { month: "short", day: "numeric" })}. ` +
                    `The next login is possible at ${localTime(46 + wait + 60)}.`,
            );
            assert.strictEqual(logins.length, 3);
        });
    }

    test("a pause allows one login a minute, by any character", async () => {
        await startPause();
        for (let second = 16; second < 16 + 200; second += 5) {
            call("A");
            call("B");
            call("C");
            await pass(5_000);
        }
        const times = logins.map((login) => Number(login.split(" ")[1]));
        assert.strictEqual(times.length, 3, logins.join(", "));
        assert.ok(times[0] >= 75, logins.join(", "));
        assert.ok(times[1] - times[0] >= 60, logins.join(", "));
        assert.ok(times[2] - times[1] >= 60, logins.join(", "));
    });

    test("calls that wait or arrive in a pause fail at once", async () => {
        const orchestrator = new AgentToolOrchestrator({
            getCredentials: async () =>
                ["A", "B", "C"].map((character) => ({
                    account: "W_TEST",
                    instance: dev,
                    character,
                    password: "secret-password",
                })),
            getCurrentAuthor: () => undefined,
            downloadLocation: os.tmpdir(),
            console: { log: () => {} },
        });
        const errors: string[] = [];
        const send = () =>
            void orchestrator
                .getVerbData("look")
                .catch((error: Error) => errors.push(error.message));
        for (let n = 0; n < 40; n++) send();
        await pass(15_000);
        assert.deepStrictEqual(errors, []);
        await pass(1_000);
        // Each call takes a few timers of 0 ms.
        await pass(50, 1);
        assert.strictEqual(errors.length, 40);
        send();
        await pass(5, 1);
        assert.strictEqual(errors.length, 41);
        errors.forEach((error) => assert.match(error, PAUSED));
        assert.strictEqual(logins.length, 3);
    });

    test("an answered login ends the pause for every character", async () => {
        await startPause();
        servers[dev] = "up";
        await pass(60_000);
        const first = call("B");
        await pass(2_000);
        assert.strictEqual(first.text, "ok");

        const others = [call("A"), call("C")];
        await pass(10_000);
        others.forEach(({ text }) => assert.strictEqual(text, "ok"));

        // The count starts over.
        servers[dev] = "down";
        const next = call("D");
        await pass(16_000);
        assert.strictEqual(next.text, undefined);
        assert.strictEqual(logins.length, 5);
    });

    test("a cancelled login doesn't take the minute's one login", async () => {
        await startPause();
        servers[dev] = "up";
        await pass(60_000);
        await assert.rejects(
            withOneShotEditorClient(
                {
                    account: "W_TEST",
                    instance: dev,
                    character: "A",
                    password: "secret-password",
                    requireDevelopment: true,
                },
                async () => {},
                AbortSignal.abort(),
            ),
            /login cancelled/,
        );

        const next = call("B");
        await pass(2_000);
        assert.strictEqual(next.text, "ok");
    });

    test("a refused login doesn't count", async () => {
        servers[dev] = "refuses";
        for (let n = 0; n < 5; n++) {
            const refused = call("A");
            await pass(1_000);
            assert.match(refused.text!, /due to PASSWORD/);
        }
        assert.strictEqual(logins.length, 5);
    });

    test("another server isn't affected", async () => {
        const prime = `PRIME${testNumber}`;
        servers[prime] = "up";
        await startPause();
        const other = call("A", prime);
        await pass(2_000);
        assert.strictEqual(other.text, "ok");
    });

    test("a connected character goes on in a pause", async () => {
        servers[dev] = "up";
        const connected = call("Working", dev, (client) => client);
        await pass(2_000);
        assert.strictEqual(connected.text, "[object Object]");
        servers[dev] = "down";
        logins = [];
        await startPause();

        const next = call("Working");
        await pass(250);
        assert.strictEqual(next.text, "ok");
        assert.deepStrictEqual(logins, []);
    });

    test("a connected character that loses its connection waits too", async () => {
        servers[dev] = "up";
        let working: any;
        call("Working", dev, (client) => void (working = client));
        await pass(2_000);
        servers[dev] = "down";
        logins = [];
        await startPause();

        working.serverError(
            Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        );
        await new Promise((resolve) => setImmediate(resolve));
        // Not even the backoff after a lost connection holds this one up.
        const atOnce = call("Working");
        await pass(250);
        assert.match(atOnce.text!, PAUSED);
        await pass(1_000);
        assert.deepStrictEqual(logins, []);
        const next = call("Working");
        await pass(250);
        assert.match(next.text!, PAUSED);
    });

    test("a client destroyed during its login doesn't count", async () => {
        servers[dev] = "up";
        const clients: any[] = [];
        for (const name of ["A", "B", "C"]) {
            call(name, dev, (client) => void clients.push(client));
        }
        await pass(2_000);
        servers[dev] = "silent";
        for (const client of clients) {
            client.serverError(
                Object.assign(new Error("read ECONNRESET"), {
                    code: "ECONNRESET",
                }),
            );
        }
        await pass(6_000);
        assert.strictEqual(logins.length, 6);
        clients.forEach((client) => client.destroy());
        await pass(16_000);

        servers[dev] = "up";
        const next = call("D");
        await pass(2_000);
        assert.strictEqual(next.text, "ok");
    });

    test("the call log has the start and the end of a pause", async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gsl-pause-"));
        try {
            setCallLogDirectory(directory);
            await startPause();
            servers[dev] = "up";
            await pass(60_000);
            call("A");
            await pass(2_000);

            const lines = fs
                .readdirSync(directory)
                .flatMap((day) =>
                    fs
                        .readFileSync(path.join(directory, day), "utf8")
                        .trim()
                        .split("\n"),
                )
                .map((line) => JSON.parse(line));
            const start = lines.find(({ action }) => action === "login pause");
            const { at, id, ...rest } = start;
            assert.deepStrictEqual(rest, {
                event: "start",
                from: "daemon",
                instance: dev,
                action: "login pause",
                detail: "after 3 logins without an answer",
                character: "C",
            });
            const end = lines.find(
                (line) => line.event === "end" && line.id === id,
            );
            assert.strictEqual(end.result, "ok");
            assert.ok(end.ms >= 60_000);
            assert.ok(
                lines.some(
                    ({ result }) => result === "failed: isn't answering",
                ),
            );
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});
