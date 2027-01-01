import * as assert from "assert";
import { AddressInfo, createServer } from "net";
import tls = require("tls");
import { format } from "util";

import { EAccessClient } from "../../gsl/eaccessClient";
import { BaseGameClient } from "../../gsl/gameClients";
import { SAL } from "../../gsl/sal";
import {
    ACCOUNT_KEY,
    FakeReplies,
    fakePlayNetConnect,
    GAME_KEY,
} from "./fakePlayNet";

suite("EAccessClient.quickLogin", () => {
    const originalConnect = EAccessClient.prototype.connect;
    const originalTimeout = EAccessClient.quickLoginTimeoutMillis;

    teardown(() => {
        EAccessClient.prototype.connect = originalConnect;
        EAccessClient.quickLoginTimeoutMillis = originalTimeout;
    });

    function quickLogin(): Promise<unknown> {
        return EAccessClient.quickLogin(
            "account",
            "password",
            "GS4D",
            "character",
            "storm",
        );
    }

    test("rejects when the connection closes before login completes", async () => {
        EAccessClient.prototype.connect = function (this: EAccessClient) {
            this.emit("close");
        };

        await assert.rejects(quickLogin(), /closed before login completed/);
    });

    test("does not let a stalled login block later logins", async () => {
        EAccessClient.quickLoginTimeoutMillis = 20;
        let attempts = 0;
        EAccessClient.prototype.connect = function (this: EAccessClient) {
            if (++attempts > 1) {
                this.emit("close");
            } // First attempt never responds
        };
        const stalled = quickLogin();
        const next = quickLogin();

        await assert.rejects(stalled, /timed out after 20ms/);
        await assert.rejects(next, /closed before login completed/);
    });
});

suite("login logging", () => {
    const originalTlsConnect = tls.connect;
    const originalConsole = EAccessClient.console;
    const originalTimeout = EAccessClient.quickLoginTimeoutMillis;
    let lines: string[];
    const capture = {
        log: (...args: unknown[]) => void lines.push(format(...args)),
    };

    setup(() => {
        lines = [];
        EAccessClient.console = capture;
    });

    teardown(() => {
        (tls as any).connect = originalTlsConnect;
        EAccessClient.console = originalConsole;
        EAccessClient.quickLoginTimeoutMillis = originalTimeout;
    });

    /** Logs in to a fake play.net */
    function login(replies?: FakeReplies) {
        (tls as any).connect = fakePlayNetConnect(replies);
        return EAccessClient.quickLogin(
            "TEST",
            "secret-password",
            "GS4D",
            "TestChar",
            "storm",
        );
    }

    async function failedLogin(
        replies: FakeReplies,
        message: RegExp,
    ): Promise<string> {
        await assert.rejects(login(replies), (error: Error) => {
            assert.match(error.message, message);
            assert.doesNotMatch(format(error), /secret-/);
            return true;
        });
        return lines.join("\n");
    }

    test("a login and its game connection log no key", async () => {
        const { sal } = await login();
        assert.strictEqual(sal.key, GAME_KEY);

        let received = "";
        const server = createServer((socket) => {
            socket.on("error", () => {});
            socket.on("data", (data) => {
                received += data.toString();
                if (received.includes("/FE:")) socket.write("welcome\n");
                // The connection breaks off before the game is ready.
                setTimeout(() => socket.resetAndDestroy(), 20);
            });
        });
        await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve),
        );
        try {
            const { port } = server.address() as AddressInfo;
            const client = new BaseGameClient({
                debug: true,
                console: capture,
            });
            const error = await new Promise<Error>((resolve) => {
                client.once("error", resolve);
                client.connect(
                    Object.assign(new SAL(), sal, { gameport: port }),
                );
            });
            assert.doesNotMatch(format(error), /secret-/);
            assert.ok(received.startsWith(`${GAME_KEY}\n/FE:`), received);

            const log = lines.join("\n");
            assert.doesNotMatch(log, /secret-/);
            // What a connection problem is diagnosed from is still there.
            assert.match(log, /A => \["A","TEST","KEY","<redacted>"/);
            assert.match(log, /L => .*GAMEHOST=127\.0\.0\.1/);
            assert.ok(
                log.includes(
                    `Connection#connect {"host":"127.0.0.1","port":${port}}`,
                ),
            );
            assert.match(log, /Connection#send .*\/FE:JAVA/);
            assert.match(log, /Connection#socketData .*welcome/);
            assert.match(log, /Connection#socketError\(\).*ECONNRESET/);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test("a refused login logs the reason and no key", async () => {
        const wrongPassword = await failedLogin(
            { A: ["A\tTEST\tPASSWORD\n"] },
            /due to PASSWORD/,
        );
        assert.doesNotMatch(wrongPassword, /secret-/);
        assert.match(wrongPassword, /A => \["A","TEST","PASSWORD"/);

        const unknown = await failedLogin(
            { A: [`A\tTEST\tLOCKED\t${ACCOUNT_KEY}\n`] },
            /due to \?/,
        );
        assert.doesNotMatch(unknown, /secret-/);
        assert.match(unknown, /"LOCKED","<redacted>"/);

        const launch = await failedLogin(
            { L: [`L\tPROBLEM\t4\tKEY=${GAME_KEY}\n`] },
            /due to L/,
        );
        assert.doesNotMatch(launch, /secret-/);
        assert.match(launch, /L => \["L","PROBLEM","4","<redacted>"/);
    });

    test("a login that breaks off inside a key logs no part of it", async () => {
        EAccessClient.quickLoginTimeoutMillis = 100;
        const log = await failedLogin(
            { A: ["A\tTEST\tKEY\tsecret-acc", "secret-ount-key"] },
            /timed out/,
        );
        assert.doesNotMatch(log, /secret-/);
        assert.match(log, /M => unexpected reply, 15 characters/);
    });

    test("an error names the login step, not what the server sent", async () => {
        for (const step of ["G", "N", "C", "L"]) {
            const log = await failedLogin(
                { [step]: [ACCOUNT_KEY] },
                new RegExp(`due to ${step}$`),
            );
            assert.doesNotMatch(log, /secret-/);
            assert.ok(
                log.includes(`${step} => unexpected reply, 18 characters`),
                log,
            );
        }
    });
});
