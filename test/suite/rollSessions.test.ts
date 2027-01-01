import * as assert from "assert";
import { spawn } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";

import { agentEnvMarkers } from "../../gsl/devUpload/devUpload";
import { EAccessClient } from "../../gsl/eaccessClient";
import { runRollSessions } from "../../gsl/rollSessions/rollSessions";

const SCRIPT = 12345;
const OLD_TEXT = "old first\nold second\n";
const NEW_TEXT = "new first\n\tnew second\n";
const OLD = { text: OLD_TEXT, modifier: "W_GS4-OTHER", epoch: 1_700_000_000 };
const NEW = { text: NEW_TEXT, modifier: "W_GS4-ROLLER", epoch: 1_760_000_000 };
const BUNDLE = path.resolve(
    __dirname,
    "../../gsl/rollSessions/rollSessions.bundle.js",
);

interface FakeScript {
    text: string;
    modifier: string;
    /** 0 is a number that was never used: `/ss` answers blank */
    epoch: number;
}

/** What a server does with the next `/deploy` or `/rollin` in place of it */
type Fault =
    | "frozen"
    | "no access"
    | "compile"
    | "blocked"
    | "fails"
    | "silent"
    | "cut";

/**
 * A game server with `/ss`, the script editor's listing, `/deploy` and
 * `/rollin`, answering as scripts 13937, 13938, 8425, 8428 and 15160 do. All
 * servers of one test share `staged`, the game's one staging area.
 */
class FakeServer {
    readonly server = net.createServer((socket) => this.accept(socket));
    private readonly sockets = new Set<net.Socket>();
    /** Every command this server got, after the login lines */
    readonly commands: string[] = [];
    readonly scripts = new Map<number, FakeScript>();
    fault: Fault | undefined;
    /** `/ss` never answers */
    ssSilent = false;
    /** `P` in the editor never answers */
    listSilent = false;
    /** What `/ss` answers in place of the script */
    ssAnswer: string | undefined;
    /** Runs when a script is opened, between the two `/ss` of a read */
    onOpen = () => {};

    constructor(
        /** The name the game gives this server in `/ss` */
        readonly game: string,
        private readonly staged: Map<number, FakeScript>,
        private readonly all: () => FakeServer[],
    ) {}

    get port(): number {
        return (this.server.address() as net.AddressInfo).port;
    }

    listen(): Promise<void> {
        return new Promise((resolve) =>
            this.server.listen(0, "127.0.0.1", resolve),
        );
    }

    close(): void {
        for (const socket of this.sockets) socket.destroy();
        this.server.close();
    }

    /** A line that every GM on this server sees */
    broadcast(line: string): void {
        for (const socket of this.sockets) socket.write(`${line}\r\n`);
    }

    private showScript(number: number): string {
        const script = this.scripts.get(number);
        if (!script)
            return `Game: ${this.game}\r\nScript ${number} does not exist.\r\n>`;
        const blank = script.epoch === 0;
        return (
            `Game: ${this.game}\r\nName: test\r\nScript: ${number}\r\nDesc: test\r\n` +
            `Created by: W_GS4-TEST\r\nLast modified by: ${blank ? "" : script.modifier}\r\n` +
            `Last modified: ${script.epoch}\r\n` +
            (blank
                ? "Unspecified Date (Dec 1969)\r\n>"
                : "On Tue Nov 14 22:13:20 2023\r\n>")
        );
    }

    private accept(socket: net.Socket): void {
        this.sockets.add(socket);
        socket.on("close", () => this.sockets.delete(socket));
        socket.on("error", () => {});
        const write = (text: string) => {
            if (!socket.destroyed) socket.write(text);
        };
        let loginLines = 0;
        let editing: FakeScript | undefined;
        write('<mode id="GAME"/>\n');
        setTimeout(() => write("Welcome.\r\n>"), 20);

        const mutate = (action: "deploy" | "rollin", number: number) => {
            const fault = this.fault;
            this.fault = undefined;
            const deploying = action === "deploy";
            if (fault === "no access") {
                return write(
                    `You do not have scripting access, and thus cannot ${action} scripts, verbs, tables, or mysteries.\r\n>`,
                );
            }
            if (fault === "frozen") {
                return write(
                    deploying
                        ? `That script (${number}) is frozen and cannot be deployed.\r\n>`
                        : "That resource is frozen, and cannot be rolled in.\r\n>",
                );
            }
            if (fault === "blocked") {
                return write(
                    `${deploying ? "Deploying" : "Rolling in"} script ${number} was blocked by the script 1 callback ($BREAK=1).\r\n>`,
                );
            }
            if (!deploying && !this.staged.has(number)) {
                return write(
                    `Got the command /rollin script ${number} but I could not find a deployed version of it.\r\n>`,
                );
            }
            write(`Got the command /${action} script ${number}.\r\n>`);
            if (fault === "silent") return;
            if (deploying) {
                this.broadcast(
                    `GM[$DEPLOY_SCR_CHK] Roller is deploying script ${number}` +
                        (this.game === "GS4D"
                            ? "."
                            : " from GSIV PRIME??  Shouldn't this be done in development?"),
                );
                if (fault === "compile") {
                    return write(
                        "Deploy results: -1[Failed to compile script\r\n]\r\n",
                    );
                }
                this.staged.set(number, { ...this.scripts.get(number)! });
                this.broadcast(
                    `GM[$DEPLOY_SCR_DONE] Done deploying script ${number}.`,
                );
                return write("Deploy results: 0[]\r\n");
            }
            this.broadcast(
                `GM[$RLIN_SCR_CHK] Roller is rolling in script ${number}.`,
            );
            this.broadcast(
                `GM[$RLIN_SCR_RECHK] Rechecking roll in for script ${number}.`,
            );
            if (fault === "fails") {
                write(
                    `Failed to roll in script #${number} because the compiled script was missing.\r\n`,
                );
                return this.broadcast(
                    `GM[$RLIN_SCR_FAIL] Script ${number} failled on roll in!`,
                );
            }
            this.scripts.set(number, { ...this.staged.get(number)! });
            this.broadcast(
                `GM[$RLIN_SCR_DONE] Done with roll in of script ${number}.`,
            );
            if (fault === "cut") {
                write(`Roll in of script #${number} is comp`);
                return socket.destroy();
            }
            write(`Roll in of script #${number} is completed.\r\n`);
        };

        const handle = (command: string) => {
            // The key, then the /FE: line.
            if (loginLines < 2) return void loginLines++;
            this.commands.push(command);
            let match: RegExpMatchArray | null;
            if (editing) {
                if (command === "P") {
                    if (this.listSilent) return;
                    write(editing.text.replace(/\n/g, "\r\n") + "Edt:");
                } else if (command === "Q") {
                    editing = undefined;
                    write("Script edit aborted.\r\n>");
                }
            } else if (command === "quit") {
                socket.end();
            } else if ((match = command.match(/^\/ss (\d+) (\S+) raw$/))) {
                if (this.ssSilent) return;
                if (this.ssAnswer) return write(this.ssAnswer);
                // The game asks the named server, wherever it was typed.
                const asked = this.all().find(({ game }) => game === match![2]);
                write(
                    asked
                        ? asked.showScript(Number(match[1]))
                        : "You're asking about an instance I lack knowledge of.\r\n>",
                );
            } else if ((match = command.match(/^\/ms (\d+)$/))) {
                editing = this.scripts.get(Number(match[1]));
                this.onOpen();
                write(
                    editing
                        ? `File: S${match[1]}, ${editing.text.split("\n").length - 1} lines.\r\nEdt:`
                        : `Error: Script #${match[1]} has not been created yet.\r\n>`,
                );
            } else if (
                (match = command.match(
                    /^\/(deploy|rollin) script (\d+) confirm$/,
                ))
            ) {
                mutate(match[1] as "deploy" | "rollin", Number(match[2]));
            }
        };

        let received = "";
        socket.on("data", (data) => {
            received += data.toString();
            let nl: number;
            while ((nl = received.indexOf("\n")) > -1) {
                const command = received.slice(0, nl);
                received = received.slice(nl + 1);
                handle(command);
            }
        });
    }
}

const GAME_HOST = "storm.gs4.game.play.net";
/** What EAccess says of each server: its code, port and DEVELOPMENT flag */
const LAUNCHES = {
    dev: { code: "GS4D", port: 10424, development: true },
    prime: { code: "GS3", port: 10024, development: false },
    shattered: { code: "GSF", port: 10324, development: false },
    platinum: { code: "GSX", port: 10124, development: true },
};
type Server = keyof typeof LAUNCHES;
const SERVER_NAMES = Object.keys(LAUNCHES) as Server[];

suite("Roll sessions tool", function () {
    // One test waits out the 20s that a deploy may take to answer.
    this.timeout(60_000);

    let home: string;
    let configPath: string;
    let staged: Map<number, FakeScript>;
    let dev: FakeServer;
    let prime: FakeServer;
    let shattered: FakeServer;
    let platinum: FakeServer;
    /** By the code EAccess knows each server by */
    let servers: Record<string, FakeServer>;
    /** What EAccess answers, where that isn't as it should be */
    let launch: { host?: string; port?: number; development?: boolean };
    let logins: string[];
    /** The ports of the game connections made */
    let connections: number[];
    const originalQuickLogin = EAccessClient.quickLogin;
    const originalConnect = net.Socket.prototype.connect;

    const writeConfig = (config: object) =>
        fs.writeFileSync(configPath, JSON.stringify(config));

    setup(async () => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), "gsl-roll-sessions-"));
        configPath = path.join(home, "login.json");
        writeConfig({
            account: "test",
            devInstance: "GS4D",
            devCharacter: "Roller",
            primeInstance: "GS3",
            primeCharacter: "Roller",
            shatteredInstance: "GSF",
            shatteredCharacter: "Roller",
            platinumInstance: "GSX",
            platinumCharacter: "Roller",
        });
        staged = new Map();
        const all = () => Object.values(servers);
        dev = new FakeServer("GS4D", staged, all);
        prime = new FakeServer("GS4", staged, all);
        shattered = new FakeServer("GSF", staged, all);
        platinum = new FakeServer("GS4X", staged, all);
        servers = { GS4D: dev, GS3: prime, GSF: shattered, GSX: platinum };
        dev.scripts.set(SCRIPT, { ...NEW });
        prime.scripts.set(SCRIPT, { ...OLD });
        await Promise.all(all().map((server) => server.listen()));
        launch = {};
        logins = [];
        connections = [];
        // EAccess gives the real addresses, and the connections to them land
        // on the fake servers, so nothing reaches a live one.
        net.Socket.prototype.connect = function (
            this: net.Socket,
            { host, port }: net.TcpSocketConnectOpts,
        ) {
            const server = SERVER_NAMES.find(
                (name) => LAUNCHES[name].port === port,
            );
            if (host !== GAME_HOST || !server) {
                throw new Error(`No fake server at ${host}:${port}`);
            }
            connections.push(port);
            return originalConnect.call(this, {
                host: "127.0.0.1",
                port: servers[LAUNCHES[server].code].port,
            } as any);
        } as any;
        EAccessClient.quickLogin = (async (
            _account: string,
            _password: string,
            instance: string,
        ) => {
            logins.push(instance);
            const { host, port, development } = {
                host: GAME_HOST,
                ...Object.values(LAUNCHES).find(
                    ({ code }) => code === instance,
                )!,
                ...launch,
            };
            return {
                sal: {
                    gamecode: instance,
                    gamehost: host,
                    gameport: port,
                    key: "key",
                },
                // The real client fills `game` with the code it asked for.
                loginDetails: { game: instance, development },
            };
        }) as any;
    });

    teardown(() => {
        EAccessClient.quickLogin = originalQuickLogin;
        net.Socket.prototype.connect = originalConnect;
        for (const server of Object.values(servers)) server.close();
        fs.rmSync(home, { recursive: true, force: true });
    });

    /** Starts the tool in this process and reads its lines one by one. */
    const start = (
        names: string[],
        env: NodeJS.ProcessEnv = { GSL_PASSWORD: "test-secret" },
    ) => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const lines: any[] = [];
        const waiting: ((line: any) => void)[] = [];
        let received = "";
        stdout.on("data", (data) => {
            received += data;
            const parts = received.split("\n");
            received = parts.pop()!;
            for (const part of parts) {
                assert.ok(!part.includes("test-secret"), part);
                const line = JSON.parse(part);
                const next = waiting.shift();
                if (next) next(line);
                else lines.push(line);
            }
        });
        const exit = runRollSessions(["--config", configPath, ...names], {
            env,
            stdin,
            stdout,
        });
        const next = (): Promise<any> =>
            lines.length
                ? Promise.resolve(lines.shift())
                : new Promise((resolve) => waiting.push(resolve));
        const send = (line: string) => {
            stdin.write(`${line}\n`);
            return next();
        };
        return { stdin, exit, next, send, lines };
    };
    /** A login that worked, with where EAccess sent it */
    const session = (server: Server) => ({
        server,
        character: "Roller",
        outcome: "ok",
        detail: "",
        gamecode: LAUNCHES[server].code,
        host: GAME_HOST,
        port: LAUNCHES[server].port,
    });
    const header = { tool: "gsl-roll-sessions", interface: 1 };

    test("reads the text, the author and the time on each server", async () => {
        shattered.scripts.set(SCRIPT, { ...OLD, epoch: 0 });
        const tool = start(["dev", "prime", "shattered", "platinum"]);

        assert.deepStrictEqual(await tool.next(), {
            ...header,
            outcome: "ok",
            detail: "",
            sessions: SERVER_NAMES.map(session),
        });
        assert.deepStrictEqual(logins, ["GS4D", "GS3", "GSF", "GSX"]);
        assert.deepStrictEqual(await tool.send(`read dev ${SCRIPT}`), {
            answer: "read",
            server: "dev",
            script: SCRIPT,
            outcome: "ok",
            detail: "",
            exists: true,
            text: NEW_TEXT,
            author: NEW.modifier,
            modified: NEW.epoch,
        });
        assert.deepStrictEqual(await tool.send(`read prime ${SCRIPT}`), {
            answer: "read",
            server: "prime",
            script: SCRIPT,
            outcome: "ok",
            detail: "",
            exists: true,
            text: OLD_TEXT,
            author: OLD.modifier,
            modified: OLD.epoch,
        });
        const none = {
            answer: "read",
            script: SCRIPT,
            outcome: "ok",
            detail: "",
            exists: false,
            text: null,
            author: null,
            modified: null,
        };
        // A number that was never used, then one the server never had.
        assert.deepStrictEqual(await tool.send(`read shattered ${SCRIPT}`), {
            ...none,
            server: "shattered",
        });
        assert.deepStrictEqual(await tool.send(`read platinum ${SCRIPT}`), {
            ...none,
            server: "platinum",
        });
        tool.stdin.write("quit\n");

        assert.strictEqual(await tool.exit, 0);
        // Each server is asked by the name the game gives it, and a script
        // it doesn't have is never opened.
        assert.deepStrictEqual(dev.commands, [
            `/ss ${SCRIPT} GS4D raw`,
            `/ms ${SCRIPT}`,
            "P",
            "Q",
            `/ss ${SCRIPT} GS4D raw`,
            "quit",
        ]);
        assert.deepStrictEqual(prime.commands, [
            `/ss ${SCRIPT} GS4 raw`,
            `/ms ${SCRIPT}`,
            "P",
            "Q",
            `/ss ${SCRIPT} GS4 raw`,
            "quit",
        ]);
        assert.deepStrictEqual(shattered.commands, [
            `/ss ${SCRIPT} GSF raw`,
            "quit",
        ]);
        assert.deepStrictEqual(platinum.commands, [
            `/ss ${SCRIPT} GS4X raw`,
            "quit",
        ]);
    });

    test("a deploy and a roll-in move the text, the author and the time", async () => {
        const tool = start(["dev", "prime", "shattered"]);
        await tool.next();

        // Our own deploy is passed on like any other GM's.
        assert.deepStrictEqual(await tool.send(`deploy prime ${SCRIPT}`), {
            event: "deploy",
            server: "prime",
            script: SCRIPT,
            by: "Roller",
        });
        assert.deepStrictEqual(await tool.next(), {
            answer: "deploy",
            server: "prime",
            script: SCRIPT,
            outcome: "ok",
            detail: "",
        });
        assert.deepStrictEqual(await tool.send(`rollin shattered ${SCRIPT}`), {
            answer: "rollin",
            server: "shattered",
            script: SCRIPT,
            outcome: "ok",
            detail: "",
        });
        tool.stdin.write("quit\n");

        assert.strictEqual(await tool.exit, 0);
        assert.deepStrictEqual(shattered.scripts.get(SCRIPT), OLD);
        assert.deepStrictEqual(prime.scripts.get(SCRIPT), OLD);
        assert.deepStrictEqual(prime.commands, [
            `/deploy script ${SCRIPT} confirm`,
            "quit",
        ]);
        assert.deepStrictEqual(shattered.commands, [
            `/rollin script ${SCRIPT} confirm`,
            "quit",
        ]);
        assert.deepStrictEqual(dev.commands, ["quit"]);
    });

    test("each refusal of the game is a failure, and the session goes on", async () => {
        const tool = start(["prime", "shattered"]);
        await tool.next();
        staged.set(SCRIPT, { ...NEW });

        const cases: [string, FakeServer, Fault, RegExp][] = [
            [
                "deploy prime",
                prime,
                "frozen",
                /is frozen and cannot be deployed/,
            ],
            [
                "deploy prime",
                prime,
                "no access",
                /do not have scripting access/,
            ],
            [
                "deploy prime",
                prime,
                "blocked",
                /blocked by the script 1 callback/,
            ],
            ["deploy prime", prime, "compile", /Failed to compile script/],
            [
                "rollin shattered",
                shattered,
                "frozen",
                /is frozen, and cannot be rolled in/,
            ],
            [
                "rollin shattered",
                shattered,
                "no access",
                /do not have scripting access/,
            ],
            [
                "rollin shattered",
                shattered,
                "blocked",
                /blocked by the script 1 callback/,
            ],
            [
                "rollin shattered",
                shattered,
                "fails",
                /Failed to roll in script/,
            ],
        ];
        for (const [command, server, fault, detail] of cases) {
            server.fault = fault;
            let answer = await tool.send(`${command} ${SCRIPT}`);
            // A deploy that got as far as script 8425 was announced first.
            if (answer.event) answer = await tool.next();
            assert.strictEqual(answer.outcome, "failed", `${command} ${fault}`);
            assert.match(answer.detail, detail);
        }
        // Nothing is staged for this number.
        const missing = await tool.send("rollin shattered 777");
        assert.strictEqual(missing.outcome, "failed");
        assert.match(missing.detail, /could not find a deployed version/);

        assert.strictEqual(shattered.scripts.get(SCRIPT), undefined);
        assert.deepStrictEqual(staged.get(SCRIPT), NEW);
        const after = await tool.send(`rollin shattered ${SCRIPT}`);
        assert.strictEqual(after.outcome, "ok", after.detail);
        assert.deepStrictEqual(shattered.scripts.get(SCRIPT), NEW);
        tool.stdin.write("quit\n");
        assert.strictEqual(await tool.exit, 0);
    });

    test("after a command without an answer the server takes no more", async () => {
        const tool = start(["dev", "prime"]);
        await tool.next();
        prime.fault = "silent";

        const answer = await tool.send(`deploy prime ${SCRIPT}`);

        assert.strictEqual(answer.outcome, "no_answer");
        assert.match(answer.detail, /No confirmed result; outcome unknown/);
        for (const command of ["rollin", "deploy", "read"]) {
            const next = await tool.send(`${command} prime ${SCRIPT}`);
            assert.strictEqual(next.outcome, "failed");
            assert.match(next.detail, /Nothing more is sent to prime/);
        }
        // The other servers go on.
        assert.strictEqual(
            (await tool.send(`read dev ${SCRIPT}`)).outcome,
            "ok",
        );
        tool.stdin.write("quit\n");
        assert.strictEqual(await tool.exit, 0);
        // Not even the logout: Prime's connection was dropped.
        assert.deepStrictEqual(prime.commands, [
            `/deploy script ${SCRIPT} confirm`,
        ]);
        assert.strictEqual(dev.commands.at(-1), "quit");
    });

    test("a read without an answer is no answer too", async () => {
        const tool = start(["prime"]);
        await tool.next();
        prime.ssSilent = true;

        const answer = await tool.send(`read prime ${SCRIPT}`);

        assert.strictEqual(answer.outcome, "no_answer");
        const next = await tool.send(`read prime ${SCRIPT}`);
        assert.strictEqual(next.outcome, "failed");
        assert.match(next.detail, /Nothing more is sent to prime/);
        tool.stdin.write("quit\n");
        await tool.exit;
        assert.deepStrictEqual(prime.commands, [`/ss ${SCRIPT} GS4 raw`]);
    });

    test("after a listing without an answer not even `Q` is sent", async () => {
        const tool = start(["prime"]);
        await tool.next();
        prime.listSilent = true;

        const answer = await tool.send(`read prime ${SCRIPT}`);

        assert.strictEqual(answer.outcome, "no_answer");
        assert.match(answer.detail, /Capture timed out/);
        tool.stdin.write("quit\n");
        await tool.exit;
        assert.deepStrictEqual(prime.commands, [
            `/ss ${SCRIPT} GS4 raw`,
            `/ms ${SCRIPT}`,
            "P",
        ]);
    });

    test("a script that changes while it is read is a failure", async () => {
        const tool = start(["prime"]);
        await tool.next();
        prime.onOpen = () => prime.scripts.set(SCRIPT, { ...NEW });

        const answer = await tool.send(`read prime ${SCRIPT}`);

        assert.strictEqual(answer.outcome, "failed");
        assert.match(answer.detail, /changed while it was read/);
        assert.strictEqual(answer.text, undefined);
        // The session goes on, and the next read has the new one whole.
        prime.onOpen = () => {};
        const next = await tool.send(`read prime ${SCRIPT}`);
        assert.strictEqual(next.text, NEW_TEXT);
        assert.strictEqual(next.modified, NEW.epoch);
        tool.stdin.write("quit\n");
        await tool.exit;
    });

    test("an answer to /ss that it doesn't know is a failure", async () => {
        const tool = start(["prime"]);
        await tool.next();
        prime.ssAnswer =
            "Game: GS4\r\nName: test\r\nLast modified: soon\r\nOn Tue\r\n>";

        const answer = await tool.send(`read prime ${SCRIPT}`);

        assert.strictEqual(answer.outcome, "failed");
        assert.match(answer.detail, /Unexpected answer to \/ss/);
        tool.stdin.write("quit\n");
        await tool.exit;
        assert.deepStrictEqual(prime.commands, [
            `/ss ${SCRIPT} GS4 raw`,
            "quit",
        ]);
    });

    test("a script whose text holds the password is not passed on", async () => {
        const tool = start(["prime"]);
        await tool.next();
        prime.scripts.set(SCRIPT, { ...OLD, text: "say test-secret\n" });

        const answer = await tool.send(`read prime ${SCRIPT}`);

        assert.deepStrictEqual(answer, {
            answer: "read",
            server: "prime",
            script: SCRIPT,
            outcome: "failed",
            detail: "The script's text holds the login password.",
        });
        tool.stdin.write("quit\n");
        await tool.exit;
    });

    test("a session that the game ends takes no more commands", async () => {
        const tool = start(["dev", "prime"]);
        await tool.next();
        prime.close();
        await new Promise((resolve) => setTimeout(resolve, 100));

        const answer = await tool.send(`deploy prime ${SCRIPT}`);

        assert.strictEqual(answer.outcome, "failed");
        assert.match(answer.detail, /The session ended/);
        assert.strictEqual(
            (await tool.send(`read dev ${SCRIPT}`)).outcome,
            "ok",
        );
        tool.stdin.write("quit\n");
        assert.strictEqual(await tool.exit, 0);
    });

    test("an answer cut off in the middle of its line is no answer", async () => {
        const tool = start(["prime", "shattered"]);
        await tool.next();
        staged.set(SCRIPT, { ...NEW });
        shattered.fault = "cut";

        const answer = await tool.send(`rollin shattered ${SCRIPT}`);

        assert.strictEqual(answer.outcome, "no_answer");
        assert.match(answer.detail, /outcome unknown/);
        const next = await tool.send(`read shattered ${SCRIPT}`);
        assert.strictEqual(next.outcome, "failed");
        tool.stdin.write("quit\n");
        assert.strictEqual(await tool.exit, 0);
    });

    test("passes on another GM's deploy, on any server", async () => {
        const tool = start(["dev", "prime"]);
        await tool.next();

        dev.broadcast("GM[$DEPLOY_SCR_CHK] Othergm is deploying script 777.");
        assert.deepStrictEqual(await tool.next(), {
            event: "deploy",
            server: "dev",
            script: 777,
            by: "Othergm",
        });
        // The prompt comes without a line break, so it can lead the line.
        prime.broadcast(
            `GN>GM[$DEPLOY_SCR_CHK] Thirdgm is deploying script ${SCRIPT} from GSIV PRIME??  Shouldn't this be done in development?`,
        );
        assert.deepStrictEqual(await tool.next(), {
            event: "deploy",
            server: "prime",
            script: SCRIPT,
            by: "Thirdgm",
        });
        // A roll-in or the end of a deploy is no deploy.
        dev.broadcast("GM[$DEPLOY_SCR_DONE] Done deploying script 777.");
        dev.broadcast("GM[$RLIN_SCR_CHK] Othergm is rolling in script 777.");
        assert.strictEqual(
            (await tool.send(`read dev ${SCRIPT}`)).answer,
            "read",
        );
        tool.stdin.write("quit\n");
        await tool.exit;
    });

    suite("the wrong server", () => {
        const assertRefused = async (names: string[], detail: RegExp) => {
            const tool = start(names);
            const first = await tool.next();
            assert.deepStrictEqual(
                { ...first, detail: "" },
                { ...header, outcome: "refused", detail: "", sessions: [] },
            );
            assert.match(first.detail, detail);
            assert.strictEqual(await tool.exit, 1);
            assert.deepStrictEqual(logins, []);
        };

        test("a server that the login file doesn't have is refused", async () => {
            writeConfig({
                account: "test",
                devInstance: "GS4D",
                devCharacter: "Roller",
            });
            await assertRefused(
                ["dev", "prime"],
                /must have primeInstance and exactly one prime character/,
            );
        });

        test("a server under another game's code is refused", async () => {
            writeConfig({
                account: "test",
                shatteredInstance: "GS3",
                shatteredCharacter: "Roller",
            });
            await assertRefused(
                ["shattered"],
                /Refusing GS3 as shattered: shatteredInstance must be GSF/,
            );
        });

        test("two characters, a name twice or no server are refused", async () => {
            await assertRefused(["dev", "dev"], /dev is listed twice/);
            await assertRefused(["live"], /live is not a server/);
            await assertRefused([], /Give at least one server/);
            writeConfig({
                account: "test",
                devInstance: "GS4D",
                devCharacters: ["Roller", "Other"],
            });
            await assertRefused(["dev"], /exactly one dev character/);
        });

        /** Logs in on `server` alone, which must fail before the game is connected. */
        const assertNotConnected = async (server: Server, detail: string) => {
            const tool = start([server]);
            const { sessions } = await tool.next();
            assert.deepStrictEqual(sessions, [
                { server, character: "Roller", outcome: "failed", detail },
            ]);
            const answer = await tool.send(`deploy ${server} ${SCRIPT}`);
            assert.strictEqual(answer.outcome, "failed");
            assert.match(answer.detail, new RegExp(`No session on ${server}`));
            tool.stdin.write("quit\n");
            await tool.exit;
            assert.deepStrictEqual(connections, []);
        };

        for (const server of SERVER_NAMES) {
            const { code, port, development } = LAUNCHES[server];

            test(`${server} must be ${development ? "a" : "no"} DEVELOPMENT game`, async () => {
                launch = { development: !development };
                await assertNotConnected(
                    server,
                    `Refusing to connect: EAccess reports ${code} as ${development ? "no" : "a"} DEVELOPMENT game.`,
                );
            });

            for (const other of SERVER_NAMES.filter((s) => s !== server)) {
                // The flag is as it should be, so only the address is wrong.
                test(`${server} is refused at ${other}'s address`, async () => {
                    launch = { port: LAUNCHES[other].port };
                    await assertNotConnected(
                        server,
                        `Refusing to connect: EAccess sends ${code} to ${GAME_HOST}:${LAUNCHES[other].port}, not to ${GAME_HOST}:${port}.`,
                    );
                });
            }
        }

        test("the right port on another host is refused", async () => {
            launch = { host: "storm.dr.game.play.net" };
            await assertNotConnected(
                "platinum",
                `Refusing to connect: EAccess sends GSX to storm.dr.game.play.net:10124, not to ${GAME_HOST}:10124.`,
            );
        });

        test("a server that can't be reached leaves the others open", async () => {
            platinum.close();
            const tool = start(["prime", "platinum"]);

            const { sessions } = await tool.next();

            assert.deepStrictEqual(
                sessions.map(({ outcome }: any) => outcome),
                ["ok", "failed"],
            );
            assert.strictEqual(
                (await tool.send(`read prime ${SCRIPT}`)).outcome,
                "ok",
            );
            tool.stdin.write("quit\n");
            assert.strictEqual(await tool.exit, 0);
        });

        test("a command for a server without a session sends nothing", async () => {
            const tool = start(["dev"]);
            await tool.next();

            const answer = await tool.send(`rollin prime ${SCRIPT}`);

            assert.strictEqual(answer.outcome, "failed");
            assert.match(answer.detail, /No session on prime/);
            tool.stdin.write("quit\n");
            await tool.exit;
            assert.deepStrictEqual(prime.commands, []);
        });
    });

    test("a line that is no command sends nothing", async () => {
        const tool = start(["dev", "prime"]);
        await tool.next();

        for (const line of [
            "",
            "deploy",
            `deploy prime ${SCRIPT} confirm`,
            `deploy  prime ${SCRIPT}`,
            "deploy prime 0",
            "deploy prime 1234567",
            "deploy prime -5",
            "deploy prime incant",
            `upload prime ${SCRIPT}`,
            `Deploy prime ${SCRIPT}`,
            `deploy prime ${SCRIPT}\r`,
            `deploy prime ${SCRIPT};rollin prime ${SCRIPT}`,
            ` quit`,
        ]) {
            const answer = await tool.send(line);
            assert.strictEqual(answer.outcome, "failed", line);
            assert.match(answer.detail, /Not a command/);
        }
        tool.stdin.write("quit\n");
        await tool.exit;
        assert.deepStrictEqual(prime.commands, ["quit"]);
        assert.deepStrictEqual(dev.commands, ["quit"]);
    });

    test("stdin may close right after quit", async () => {
        const tool = start(["dev", "prime"]);
        await tool.next();

        tool.stdin.end("quit\n");

        assert.strictEqual(await tool.exit, 0);
        assert.deepStrictEqual(dev.commands, ["quit"]);
        assert.deepStrictEqual(prime.commands, ["quit"]);
    });

    test("when stdin closes halfway the sessions drop with nothing more sent", async () => {
        const tool = start(["dev", "prime"]);
        await tool.next();
        prime.fault = "silent";
        tool.stdin.write(`deploy prime ${SCRIPT}\n`);
        // Our deploy is announced, so the command is with the game now.
        while (!prime.commands.length) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }

        // The last line has no line break: it was cut and must not run.
        tool.stdin.end(`read dev ${SCRIPT}\ndeploy dev ${SCRIPT}`);

        assert.strictEqual(await tool.exit, 1);
        // Nothing after the deploy, and no logout: the sockets were dropped.
        assert.deepStrictEqual(prime.commands, [
            `/deploy script ${SCRIPT} confirm`,
        ]);
        assert.deepStrictEqual(dev.commands, []);
        assert.strictEqual(staged.size, 0);
    });

    test("a cut last line is not run when stdin closes", async () => {
        const tool = start(["dev"]);
        await tool.next();

        tool.stdin.end(`deploy dev ${SCRIPT}`);

        assert.strictEqual(await tool.exit, 1);
        assert.deepStrictEqual(dev.commands, []);
    });

    test("refuses to run in an agent session", async () => {
        const tool = start(["dev"], {
            GSL_PASSWORD: "test-secret",
            CLAUDECODE: "1",
        });

        const first = await tool.next();

        assert.strictEqual(first.outcome, "refused");
        assert.match(first.detail, /agent session.*CLAUDECODE/);
        assert.strictEqual(await tool.exit, 1);
        assert.deepStrictEqual(logins, []);
    });

    test("refuses without a login file or a password", async () => {
        let tool = start(["dev"], {});
        assert.match((await tool.next()).detail, /GSL_PASSWORD/);
        assert.strictEqual(await tool.exit, 1);

        const stdout = new PassThrough();
        let printed = "";
        stdout.on("data", (data) => (printed += data));
        const code = await runRollSessions(["dev"], {
            env: {
                GSL_PASSWORD: "test-secret",
                GSL_LOGIN_CONFIG_FILE: configPath,
            },
            stdin: new PassThrough(),
            stdout,
        });
        // The environment's login file is the agents' own and is never used.
        assert.strictEqual(code, 1);
        assert.match(JSON.parse(printed).detail, /Pass --config/);
        assert.deepStrictEqual(logins, []);
    });

    suite("the bundle", () => {
        // The preload answers the play.net login for Dev alone, with its
        // own character, and points the game connection at the fake, so
        // nothing reaches a live server.
        setup(() =>
            writeConfig({
                account: "test",
                devInstance: "GS4D",
                devCharacter: "TestChar",
            }),
        );

        const spawnTool = (args: string[]) => {
            const env = { ...process.env };
            for (const name of agentEnvMarkers(env)) delete env[name];
            const child = spawn(
                process.execPath,
                [
                    "--require",
                    path.resolve(__dirname, "fakePlayNetPreload.js"),
                    BUNDLE,
                    ...args,
                ],
                {
                    env: {
                        ...env,
                        HOME: home,
                        USERPROFILE: home,
                        ELECTRON_RUN_AS_NODE: "1",
                        GSL_PASSWORD: "test-secret",
                        FAKE_GAME_PORT: String(dev.port),
                    },
                    stdio: ["pipe", "pipe", "pipe"],
                },
            );
            let stdout = "";
            child.stdout.on("data", (data) => (stdout += data));
            const closed = new Promise<number | null>((resolve) =>
                child.on("close", resolve),
            );
            const lines = () =>
                stdout
                    .split("\n")
                    .filter(Boolean)
                    .map((line) => JSON.parse(line));
            const until = async (count: number) => {
                while (lines().length < count) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                return lines();
            };
            return { child, closed, until, lines };
        };

        test("a long last answer arrives whole when quit follows at once", async () => {
            const text = `${"x".repeat(99)}\n`.repeat(10_000);
            dev.scripts.set(SCRIPT, { ...NEW, text });
            const tool = spawnTool(["--config", configPath, "dev"]);
            await tool.until(1);
            // A slow reader: the answer doesn't fit in the pipe.
            tool.child.stdout.pause();
            tool.child.stdin.write(`read dev ${SCRIPT}\nquit\n`);
            while (!dev.commands.includes("quit")) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
            tool.child.stdout.resume();

            assert.strictEqual(await tool.closed, 0);
            assert.strictEqual(tool.lines()[1].text, text);
        });

        test("serves stdin until quit and exits 0", async () => {
            const tool = spawnTool(["--config", configPath, "dev"]);
            await tool.until(1);
            tool.child.stdin.write(`read dev ${SCRIPT}\n`);
            const [first, answer] = await tool.until(2);
            tool.child.stdin.end("quit\n");

            assert.strictEqual(await tool.closed, 0);
            // The stand-in for play.net names no game code.
            assert.deepStrictEqual(first.sessions, [
                { ...session("dev"), character: "TestChar", gamecode: "" },
            ]);
            assert.strictEqual(answer.text, NEW_TEXT);
            assert.strictEqual(dev.commands.at(-1), "quit");
            assert.strictEqual(tool.lines().length, 2);
        });

        test("ends when its stdin closes, without logging out", async () => {
            const tool = spawnTool(["--config", configPath, "dev"]);
            const [first] = await tool.until(1);
            assert.strictEqual(first.sessions[0].outcome, "ok");

            tool.child.stdin.end();

            assert.strictEqual(await tool.closed, 1);
            assert.deepStrictEqual(dev.commands, []);
        });

        test("refuses a server before any login", async () => {
            const tool = spawnTool(["--config", configPath, "dev", "live"]);

            assert.strictEqual(await tool.closed, 1);
            const [first] = tool.lines();
            assert.strictEqual(first.outcome, "refused");
            assert.match(first.detail, /live is not a server/);
            assert.deepStrictEqual(dev.commands, []);
        });
    });
});
