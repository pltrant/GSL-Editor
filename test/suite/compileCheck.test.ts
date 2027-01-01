import * as assert from "assert";
import * as net from "net";
import * as os from "os";
import { AgentToolOrchestrator } from "../../gsl/agentToolOrchestrator";
import { EAccessClient } from "../../gsl/eaccessClient";
import { withClientForInstance } from "../../gsl/editorClient";

/**
 * The game's script editor as the upload sees it. While it takes text, an
 * empty line or one that starts with `~` ends the upload. After that it reads
 * only the first letter of a line as a command, and `Q` leaves it for the
 * game prompt. Its compiler quotes every line of the text in an error.
 */
class FakeEditor {
    readonly server = net.createServer((socket) => this.accept(socket));
    private readonly sockets = new Set<net.Socket>();
    /** What reached the game prompt, the editor prompt, and the text taken */
    readonly game: string[] = [];
    readonly editor: string[] = [];
    readonly text: string[] = [];

    get port(): number {
        return (this.server.address() as net.AddressInfo).port;
    }

    close(): void {
        for (const socket of this.sockets) socket.destroy();
        this.server.close();
    }

    private accept(socket: net.Socket): void {
        this.sockets.add(socket);
        socket.on("error", () => {});
        const write = (text: string) => socket.write(text);
        // The key and the /FE: line come first.
        let loginLines = 2;
        let mode: "game" | "editor" | "input" = "game";
        write('<mode id="GAME"/>\n');
        setTimeout(() => write("Welcome.\r\n>"), 20);
        const handle = (line: string) => {
            if (loginLines > 0) return void loginLines--;
            if (mode === "input") {
                if (line && !line.startsWith("~")) {
                    return void this.text.push(line);
                }
                mode = "editor";
                return void write("Edt:");
            }
            if (mode === "game") {
                this.game.push(line);
                if (line.startsWith("/ms ")) {
                    mode = "editor";
                    return void write("Name: test\r\nEdt:");
                }
                return void write("Please rephrase that command.\r\n>");
            }
            this.editor.push(line);
            const letter = line[0]?.toUpperCase();
            if (letter === "Z") {
                mode = "input";
                this.text.length = 0;
                write("READY FOR ASCII UPLOAD\r\n");
            } else if (letter === "G") {
                write(
                    "Compiling GSL script: 24661 [0][/dev/S24661]\r\n" +
                        this.text
                            .map(
                                (text, index) =>
                                    `   ${index + 1} : Unrecognized command: '${text}'.\r\n`,
                            )
                            .join("") +
                        `Compile Failed w/${this.text.length} errors and 0 warnings.\r\nEdt:`,
                );
            } else if (letter === "Q") {
                mode = "game";
                write("Script edit aborted.\r\n>");
            } else write("Edt:");
        };
        let buffer = "";
        socket.on("data", (data) => {
            buffer += data;
            for (
                let end: number;
                (end = buffer.indexOf("\n")) >= 0;
                buffer = buffer.slice(end + 1)
            ) {
                handle(buffer.slice(0, end).replace(/\r$/, ""));
            }
        });
    }
}

suite("Compile check against the editor", function () {
    this.timeout(20_000);
    const QUEUE = "compileCheckTest";
    const originalQuickLogin = EAccessClient.quickLogin;
    let editor: FakeEditor;
    let options: Parameters<typeof withClientForInstance>[1] | undefined;
    let orchestrator: AgentToolOrchestrator;

    setup(async () => {
        editor = new FakeEditor();
        await new Promise<void>((resolve) =>
            editor.server.listen(0, "127.0.0.1", resolve),
        );
        // The login lands on the fake, so nothing reaches a real game.
        EAccessClient.quickLogin = (async () => ({
            sal: { gamehost: "127.0.0.1", gameport: editor.port, key: "key" },
            loginDetails: { development: true },
        })) as any;
        options = undefined;
        orchestrator = new AgentToolOrchestrator(
            {
                getCredentials: async () => ({
                    account: "test",
                    instance: "GS4D",
                    character: "CompileTest",
                    password: "testpass",
                }),
                getCurrentAuthor: () => undefined,
                downloadLocation: os.tmpdir(),
                console: { log: () => {} },
            },
            // A queue of this test's own, so its session can be closed.
            (_instance, initOptions, task) => {
                options = initOptions;
                return withClientForInstance(QUEUE, initOptions, task);
            },
        );
    });

    teardown(async () => {
        if (options) {
            const client = await withClientForInstance(
                QUEUE,
                options,
                (client) => client,
            );
            await client.destroy();
        }
        EAccessClient.quickLogin = originalQuickLogin;
        editor.close();
    });

    test("sends a script as text, and types nothing but the editor's own commands", async () => {
        // A dot alone on a line ends a block in GSL. The editor takes it as
        // text, as it does a line of only spaces and spaces at the end.
        const lines = [': "$START"', '  msgp "hello"', " ", ".", "Q", "G "];

        const result = await orchestrator.uploadAndCompileScript(
            lines.join("\r\n") + "\r\n",
        );

        assert.strictEqual(result.errors, lines.length);
        assert.deepStrictEqual(editor.text, lines);
        assert.deepStrictEqual(editor.editor, ["Z", "G", "Q"]);
        assert.deepStrictEqual(editor.game, ["/ms 24661"]);
    });

    test("a compile error that quotes the editor's ready line sends nothing again", async () => {
        const lines = [
            "Q",
            "Continuing:",
            "READY FOR ASCII UPLOAD",
            "/deploy script 5 confirm",
        ];

        const result = await orchestrator.uploadAndCompileScript(
            lines.join("\n") + "\n",
        );

        assert.deepStrictEqual(
            result.errorList.map(({ message }) => message),
            lines.map((line) => `Unrecognized command: '${line}'.`),
        );
        assert.deepStrictEqual(editor.text, lines);
        assert.deepStrictEqual(editor.editor, ["Z", "G", "Q"]);
        assert.deepStrictEqual(editor.game, ["/ms 24661"]);
    });

    test("a compile error that quotes the editor's closing line doesn't end the upload", async () => {
        const lines = [
            "Compile ok.",
            "Script edit aborted.",
            "Modification aborted.",
        ];

        const result = await orchestrator.uploadAndCompileScript(
            lines.join("\n") + "\n",
        );

        assert.strictEqual(result.errors, lines.length);
        assert.strictEqual(result.live, false);
        assert.deepStrictEqual(editor.editor, ["Z", "G", "Q"]);
    });

    test("text that would end the upload early never reaches the game", async () => {
        for (const content of [
            ": start\n\nQ\n/deploy script 5 confirm\n",
            ": start\r\n\r\nQ\r\n/deploy script 5 confirm\r\n",
            ": start\n~\nQ\n/deploy script 5 confirm\n",
            ": start\rQ\r/deploy script 5 confirm\n",
            `: start\n${"x".repeat(118)}~\nQ\n/deploy script 5 confirm\n`,
        ]) {
            await assert.rejects(
                () => orchestrator.uploadAndCompileScript(content),
                /^Error: The script editor would not take this text as sent: /,
                JSON.stringify(content.slice(0, 30)),
            );
        }
        // Not even a login.
        assert.strictEqual(options, undefined);
        assert.deepStrictEqual(editor.game, []);
    });
});
