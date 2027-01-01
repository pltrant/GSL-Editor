import * as assert from "assert";
import * as fs from "fs";
import { mock } from "node:test";
import { AddressInfo, createServer, Server, Socket } from "net";
import * as os from "os";
import * as path from "path";
import { describeFailure, setCallLogDirectory } from "../../gsl/callLog";
import { EAccessClient } from "../../gsl/eaccessClient";
import { withClientForInstance } from "../../gsl/editorClient";
import { enableFakeClock } from "./fakeClock";

suite("Daemon call log", () => {
    const originalQuickLogin = EAccessClient.quickLogin;
    // VS Code's extension host ignores an assignment to `console.error`.
    const consoleError = Object.getOwnPropertyDescriptor(console, "error")!;
    let gameServer: Server;
    const gameSockets: Socket[] = [];
    let root: string;
    let directory: string;
    /** What play.net answers to the next logins; none left means a login */
    let loginErrors: Error[];

    suiteSetup(async () => {
        gameServer = createServer((socket) => {
            gameSockets.push(socket);
            socket.write('<mode id="GAME"/>\n');
            setTimeout(() => socket.write("Welcome.\r\n>"), 20);
        });
        await new Promise<void>((resolve) => gameServer.listen(0, resolve));
    });
    suiteTeardown(async () => {
        gameSockets.forEach((socket) => socket.destroy());
        await new Promise((resolve) => gameServer.close(resolve));
    });
    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "gsl-call-log-"));
        directory = path.join(root, "calls");
        setCallLogDirectory(directory);
        loginErrors = [];
        EAccessClient.quickLogin = (async () => {
            const error = loginErrors.shift();
            if (error) throw error;
            const { port } = gameServer.address() as AddressInfo;
            return {
                sal: {
                    gamehost: "127.0.0.1",
                    gameport: port,
                    key: "secret-key",
                },
                loginDetails: {},
            };
        }) as any;
    });
    teardown(() => {
        mock.timers.reset();
        EAccessClient.quickLogin = originalQuickLogin;
        Object.defineProperty(console, "error", consoleError);
        setCallLogDirectory(undefined);
        fs.rmSync(root, { recursive: true, force: true });
    });

    // Each test uses its own queue and character, so that each one logs in
    // and none waits for the last one's connection.
    const run = <T>(queue: string, task: (client: any) => T) =>
        withClientForInstance(
            queue,
            {
                login: {
                    account: "W_TEST",
                    instance: "GS4D",
                    character: queue,
                    password: "secret-password",
                },
                console: { log: () => {} },
                downloadLocation: os.tmpdir(),
                loggingEnabled: false,
                onCreate: () => {},
            },
            task,
        );
    const readLog = () =>
        fs
            .readdirSync(directory)
            .map((day) => fs.readFileSync(path.join(directory, day), "utf8"))
            .join("");
    /** Each line without its time, ID and duration */
    const logged = () =>
        readLog()
            .trim()
            .split("\n")
            .map((line) => {
                const { at, id, ms, character, ...rest } = JSON.parse(line);
                assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
                return rest;
            });
    const on = { from: "daemon", instance: "GS4D" };
    const first = "first login since the daemon started";

    test("logs a task, its login and a drop by the server", async () => {
        const client = await run("callLogTaskTest", (client) => client);
        const closed = new Promise((resolve) => client.once("quit", resolve));
        gameSockets.at(-1)!.end();
        await closed;

        assert.deepStrictEqual(logged(), [
            { event: "start", action: "task", ...on },
            { event: "start", action: "login", detail: first, ...on },
            { event: "end", result: "ok" },
            { event: "end", result: "ok" },
            {
                event: "disconnect",
                reason: "closed by the server while idle",
                ...on,
            },
        ]);
    });

    test("logs a failed login and the second try", async () => {
        loginErrors = [
            new Error("Quick login timed out after 20000ms."),
            new Error("Unexpected reply: KEY secret-key"),
        ];
        await assert.rejects(run("callLogLoginTest", () => {}));

        assert.deepStrictEqual(logged(), [
            { event: "start", action: "task", ...on },
            { event: "start", action: "login", detail: first, ...on },
            { event: "end", result: "failed: timed out after 20000ms" },
            {
                event: "start",
                action: "login",
                detail: "second try: the login failed",
                ...on,
            },
            { event: "end", result: "failed: Error" },
            { event: "end", result: "failed: Error" },
        ]);
    });

    test("logs why a connection was closed, without a script or a login", async () => {
        let client: any;
        await assert.rejects(
            run("callLogFailureTest", (c) => {
                client = c;
                throw new Error("line 3: secret-script text timed out");
            }),
        );
        // An error while the closed connection winds down is not a second one.
        client.serverError(new Error("read ECONNRESET"));

        assert.deepStrictEqual(logged().slice(-2), [
            { event: "end", result: "failed: timed out" },
            { event: "disconnect", reason: "no reply in time", ...on },
        ]);
        assert.doesNotMatch(readLog(), /secret|W_TEST/);
    });

    test("an error without a message is logged by its code", () => {
        const refused = Object.assign(new AggregateError([], ""), {
            code: "ECONNREFUSED",
        });
        assert.strictEqual(describeFailure(refused), "failed: ECONNREFUSED");
        // Of a code too, only words from the list are kept.
        const other = Object.assign(new Error(""), { code: "secret-key" });
        assert.strictEqual(describeFailure(other), "failed: Error");
    });

    test("a reset connection is logged with the login that replaces it", async () => {
        const client = await run("callLogResetTest", (client) => client);
        enableFakeClock({ apis: ["setTimeout"] });
        client.server.socket.emit(
            "error",
            Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        );
        await new Promise((resolve) => setImmediate(resolve));
        mock.timers.tick(5_000);
        await new Promise((resolve) => setImmediate(resolve));
        client.destroy();

        assert.deepStrictEqual(logged().slice(4, 6), [
            {
                event: "disconnect",
                reason: "failed: ECONNRESET while idle",
                ...on,
            },
            {
                event: "start",
                action: "login",
                detail: "again: failed: ECONNRESET while idle",
                ...on,
            },
        ]);
    });

    test("a task still runs when its lines cannot be written", async () => {
        const warnings: unknown[] = [];
        Object.defineProperty(console, "error", {
            value: (...args: unknown[]) => warnings.push(args),
            configurable: true,
        });
        fs.writeFileSync(directory, "a file where the folder should be");

        const result = await run("callLogUnwritableTest", (client) => {
            setImmediate(() => client.destroy());
            return 5;
        });

        assert.strictEqual(result, 5);
        assert.strictEqual(warnings.length, 1);
    });

    test("writes nothing without a directory", async () => {
        setCallLogDirectory(undefined);
        const client = await run("callLogOffTest", (client) => client);
        client.destroy();
        assert.deepStrictEqual(fs.readdirSync(root), []);
    });
});
