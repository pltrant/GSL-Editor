import * as assert from "assert";
import { agentScriptErrorPatterns } from "../../gsl/commandScriptError";
import {
    ClientTask,
    EditorClientInterface,
    InitOptions,
} from "../../gsl/editorClient";
import {
    AgentToolOrchestrator,
    AgentToolOrchestratorDeps,
    LoginCredentials,
    GameInstance,
} from "../../gsl/agentToolOrchestrator";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DEV_CREDS: LoginCredentials = {
    account: "testaccount",
    instance: "GS4D",
    character: "OrchestratorTest",
    password: "testpass",
};

const PRIME_CREDS: LoginCredentials = {
    account: "testaccount",
    instance: "GS3",
    character: "OrchestratorTest",
    password: "testpass",
};

const ALL_CREDS: Record<string, LoginCredentials> = {
    dev: DEV_CREDS,
    prime: PRIME_CREDS,
};

function makeDeps(
    overrides: Partial<AgentToolOrchestratorDeps> = {},
): AgentToolOrchestratorDeps {
    return {
        getCredentials: async (instance: GameInstance) =>
            ALL_CREDS[instance] as LoginCredentials | undefined,
        getCurrentAuthor: () => "AlexB/Nyxus",
        downloadLocation: "/tmp/gsl-test",
        console: { log: () => {} },
        ...overrides,
    };
}

function depsWithout(
    ...instances: GameInstance[]
): Partial<AgentToolOrchestratorDeps> {
    const excluded = new Set(instances);
    return {
        getCredentials: async (instance: GameInstance) =>
            excluded.has(instance) ? undefined : ALL_CREDS[instance],
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

suite("ToolOrchestrator", () => {
    // -- getCurrentAuthor --------------------------------------------------

    test("getCurrentAuthor returns configured author", () => {
        const orch = new AgentToolOrchestrator(makeDeps());
        assert.strictEqual(orch.getCurrentAuthor(), "AlexB/Nyxus");
    });

    test("getCurrentAuthor returns undefined when not configured", () => {
        const orch = new AgentToolOrchestrator(
            makeDeps({ getCurrentAuthor: () => undefined }),
        );
        assert.strictEqual(orch.getCurrentAuthor(), undefined);
    });

    // -- credential error handling -----------------------------------------

    test("getRoomData throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(() => orch.getRoomData(100, "dev"), {
            message: /dev server not configured/,
        });
    });

    test("getRoomData on prime throws when prime credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("prime")));
        await assert.rejects(() => orch.getRoomData(100, "prime"), {
            message: /prime server not configured/,
        });
    });

    test("getRoomData loads the room segment before showing it", async () => {
        const commands: string[] = [];
        const client = {
            executeCommand: async (command: string) => {
                commands.push(command);
                return command.startsWith("/agent")
                    ? ["Segment 1 loaded."]
                    : ["Showing room #100", "Flags: none"];
            },
        } as unknown as EditorClientInterface;
        const runWithClient = async <T>(
            _instance: string,
            _options: InitOptions,
            task: ClientTask<T>,
        ): Promise<T> => task(client);
        const orch = new AgentToolOrchestrator(makeDeps(), runWithClient);

        const result = await orch.getRoomData(100, "dev");

        assert.deepStrictEqual(commands, ["/agent /load room 100", "/sr 100"]);
        assert.strictEqual(result, "Showing room #100\nFlags: none");
    });

    test("executeAgentCommand anchors output delimiters", async () => {
        // ANSI prefixes are stripped by the client's OutputProcessor before
        // lines are matched, so the delimiters stay anchored and reject
        // delimiter text appearing mid-line.
        const client = {
            executeCommand: async (command: string, options: any) => {
                assert.strictEqual(command, "/agent /example");
                assert.ok(
                    options.captureStart.test("<<<beginning of output>>>"),
                );
                assert.ok(
                    !options.captureStart.test("see <<<beginning of output>>>"),
                );
                assert.ok(options.captureEnd.test("<<<end of output>>>"));
                assert.ok(!options.captureEnd.test("see <<<end of output>>>"));
                return ["example rows"];
            },
        } as unknown as EditorClientInterface;
        const runWithClient = async <T>(
            _instance: string,
            _options: InitOptions,
            task: ClientTask<T>,
        ): Promise<T> => task(client);
        const orch = new AgentToolOrchestrator(makeDeps(), runWithClient);

        const result = await orch.executeAgentCommand("/example", "dev");

        assert.strictEqual(result, "example rows");
    });

    test("executeAgentCommand passes script-error patterns and rethrows", async () => {
        const client = {
            executeCommand: async (_command: string, options: any) => {
                assert.deepStrictEqual(
                    options.scriptError,
                    agentScriptErrorPatterns("/agent /staff list"),
                );
                const error = new Error("script error");
                error.name = "CommandScriptError";
                throw error;
            },
        } as unknown as EditorClientInterface;
        const runWithClient = async <T>(
            _instance: string,
            _options: InitOptions,
            task: ClientTask<T>,
        ): Promise<T> => task(client);
        const orch = new AgentToolOrchestrator(makeDeps(), runWithClient);

        await assert.rejects(
            () => orch.executeAgentCommand("/staff list", "dev"),
            {
                name: "CommandScriptError",
            },
        );
    });

    test("getExistenceData throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(() => orch.getExistenceData(200, "dev"), {
            message: /dev server not configured/,
        });
    });

    test("getPlayerVarfields throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(
            () => orch.getPlayerVarfields("TestPlayer", "Full", "dev"),
            { message: /dev server not configured/ },
        );
    });

    test("getVerbData throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(() => orch.getVerbData("sit"), {
            message: /dev server not configured/,
        });
    });

    test("getScriptData throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(() => orch.getScriptData(123, "dev"), {
            message: /dev server not configured/,
        });
    });

    test("getGlobalTableData throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(() => orch.getGlobalTableData(5), {
            message: /dev server not configured/,
        });
    });

    test("executeAgentCommand throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(() => orch.executeAgentCommand("testcmd", "dev"), {
            message: /dev server not configured/,
        });
    });

    test("fetchScript throws when prime credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("prime")));
        await assert.rejects(() => orch.fetchScript(100, "prime"), {
            message: /prime server not configured/,
        });
    });

    test("fetchScript throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(() => orch.fetchScript(100, "dev"), {
            message: /dev server not configured/,
        });
    });

    test("uploadAndCompileScript throws when dev credentials missing", async () => {
        const orch = new AgentToolOrchestrator(makeDeps(depsWithout("dev")));
        await assert.rejects(
            () => orch.uploadAndCompileScript("some content"),
            { message: /dev server not configured/ },
        );
    });

    // -- input validation --------------------------------------------------

    test("getPlayerVarfields rejects control characters in playerName", async () => {
        const orch = new AgentToolOrchestrator(makeDeps());
        await assert.rejects(
            () => orch.getPlayerVarfields("bad\x00name", "Full", "dev"),
            { message: /control characters/ },
        );
    });

    test("executeAgentCommand rejects control characters in command", async () => {
        const orch = new AgentToolOrchestrator(makeDeps());
        await assert.rejects(
            () => orch.executeAgentCommand("bad\x01cmd", "dev"),
            { message: /control characters/ },
        );
    });

    test("getVerbData rejects control characters in verb", async () => {
        const orch = new AgentToolOrchestrator(makeDeps());
        await assert.rejects(() => orch.getVerbData("bad\x02verb"), {
            message: /control characters/,
        });
    });

    test("uploadAndCompileScript rejects empty content", async () => {
        const orch = new AgentToolOrchestrator(makeDeps());
        await assert.rejects(() => orch.uploadAndCompileScript(""), {
            message: /empty script/,
        });
    });

    test("uploadAndCompileScript rejects whitespace-only content", async () => {
        const orch = new AgentToolOrchestrator(makeDeps());
        await assert.rejects(() => orch.uploadAndCompileScript("   \n  "), {
            message: /empty script/,
        });
    });

    test("uploadAndCompileScript refuses text that would leave the editor", async () => {
        // No login is asked for: nothing may reach the game.
        const orch = new AgentToolOrchestrator(
            makeDeps({
                getCredentials: async () => {
                    throw new Error("asked for a login");
                },
            }),
        );
        for (const [content, problem] of [
            // A blank line ends the upload, and the rest are commands.
            [": start\n\nQ\n/deploy script 5 confirm\n", /line 2: blank line/],
            [": start\r\n\r\nQ\r\n", /line 2: blank line/],
            [": start\n~\nQ\n", /line 2: starts with ~/],
            [": start\rQ\n", /line 1: character U\+000D/],
            [": start\n\x00\n", /line 2: character U\+0000/],
            // A long line is split, and its tail can start with `~`.
            [`: start\n${"x".repeat(119)}\n`, /line 2: 119 characters/],
            // A full buffer ends the upload too.
            ["!\n".repeat(39_999), /39999 lines, limit 39998/],
            [": start\n" + "\n".repeat(21), /line 21: blank line; 1 more$/],
        ] as const) {
            await assert.rejects(
                () => orch.uploadAndCompileScript(content),
                (error: Error) =>
                    error.message.startsWith(
                        "The script editor would not take this text as sent: ",
                    ) && problem.test(error.message),
                JSON.stringify(content.slice(0, 40)),
            );
        }
        // Text as a download has it gets as far as the login.
        await assert.rejects(
            () =>
                orch.uploadAndCompileScript(': start\r\n\tmsgp "x"\r\n \r\n. '),
            { message: "asked for a login" },
        );
    });
});
