/**
 * The game sessions for one roll job, the bundle `rollSessions.bundle.js`.
 * It logs in once on each server it is given and then takes one command per
 * line on stdin: `read`, `deploy` or `rollin` with a server and a script
 * number, or `quit`. Each gets one JSON line on stdout. It knows nothing
 * about the order of a roll or its rules: the caller decides what to send.
 * See the README section "Roll Sessions Tool" for the interface.
 */

import { Readable, Writable } from "stream";
import { parseArgs } from "util";
import {
    GameInstance,
    GS_GAME_CODES,
    LoginCredentials,
    normalizeText,
    rx_missing_script,
    rx_show_script_end,
} from "../agentToolOrchestrator";
import {
    agentEnvMarkers,
    errorMessage,
    makeScrub,
    scrubDeep,
} from "../devUpload/devUpload";
import {
    EditorClientInterface,
    OutputProcessor,
    stripGamePrompt,
    withOneShotEditorClient,
} from "../editorClient";
import { loadLoginConfig } from "../mcp/mcpConfig";

/** Bumped when the JSON shape or a command changes incompatibly */
const INTERFACE_VERSION = 1;
const SHOW_SCRIPT_TIMEOUT_MILLIS = 15_000;

const GAME_HOST = "storm.gs4.game.play.net";

/**
 * The servers a job may open: the code EAccess knows each by, its port, and
 * whether EAccess calls it DEVELOPMENT, which it also does for Platinum. In
 * what EAccess answers, only the port tells every server apart. They stay in
 * code, because a code read from the login file would let that file pass its
 * own check. Test's flag is a guess: no login has shown yet what EAccess
 * calls it.
 */
const SERVERS: Record<
    GameInstance,
    { eaccess: string; port: number; development: boolean }
> = {
    dev: { eaccess: "GS4D", port: 10424, development: true },
    prime: { eaccess: "GS3", port: 10024, development: false },
    shattered: { eaccess: "GSF", port: 10324, development: false },
    platinum: { eaccess: "GSX", port: 10124, development: true },
    test: { eaccess: "GST", port: 10624, development: false },
};

const isServer = (name: string): name is GameInstance =>
    Object.hasOwn(SERVERS, name);

/**
 * The login of each server, from the roller's login file. Any server that
 * the file doesn't have, or has under another game code, refuses the run.
 */
export function rollLogins(
    servers: string[],
    configPath: string | undefined,
    env: NodeJS.ProcessEnv,
): Map<GameInstance, LoginCredentials> {
    if (servers.length === 0) throw new Error("Give at least one server.");
    if (!configPath) throw new Error("Pass --config <loginConfig.json>.");
    const { credentials, configError } = loadLoginConfig({
        ...env,
        GSL_LOGIN_CONFIG_FILE: configPath,
    });
    if (configError) throw new Error(configError);
    const logins = new Map<GameInstance, LoginCredentials>();
    for (const server of servers) {
        if (!isServer(server)) throw new Error(`${server} is not a server.`);
        if (logins.has(server)) {
            throw new Error(`${server} is listed twice.`);
        }
        const [login, ...others] = credentials.get(server) ?? [];
        if (!login || others.length > 0) {
            throw new Error(
                `The login file must have ${server}Instance and exactly one ${server} character.`,
            );
        }
        // Login would crash on anything else, outside any promise.
        if (typeof login.account !== "string") {
            throw new Error("account must be a string.");
        }
        if (login.instance !== SERVERS[server].eaccess) {
            throw new Error(
                `Refusing ${login.instance} as ${server}: ${server}Instance must be ${SERVERS[server].eaccess}.`,
            );
        }
        logins.set(server, login);
    }
    return logins;
}

/** `ok`, a clear `failed` with the reason, or `no_answer`: it may still go through */
type Outcome = "ok" | "failed" | "no_answer";

interface Session {
    server: GameInstance;
    client: EditorClientInterface;
    /** Why nothing more is sent here: the session ended, or a command got no answer */
    closed?: string;
    /** Resolves once the socket has closed, with the reason */
    ended: Promise<string>;
}

/**
 * Logs in on one server and keeps the session until `job` resolves, which
 * logs it out, or `signal` aborts, which drops it. A session that is closed
 * by then is dropped too. Rejects if the login fails.
 */
function openSession(
    server: GameInstance,
    login: LoginCredentials,
    job: Promise<void>,
    signal: AbortSignal,
    onDeploy: (script: number, by: string) => void,
): Promise<Session> {
    const { port, development } = SERVERS[server];
    return new Promise((resolve, reject) => {
        let session: Session | undefined;
        const ended = withOneShotEditorClient(
            {
                ...login,
                requireLaunch: { development, address: `${GAME_HOST}:${port}` },
            },
            (client) => {
                // Script 8425 tells every GM on the server who deploys what.
                const output = new OutputProcessor((line) => {
                    const deploy = stripGamePrompt(line).match(
                        /^GM\[\$DEPLOY_SCR_CHK\] (\S+) is deploying script (\d+)\b/,
                    );
                    if (deploy) onDeploy(Number(deploy[2]), deploy[1]);
                });
                client.on("text", (text) => output.accumulate(text));
                const opened: Session = { server, client, ended };
                session = opened;
                resolve(opened);
                // After a command without an answer even `quit` is too much:
                // rejecting drops the connection, where resolving logs out.
                return job.then(() => {
                    if (opened.closed) throw new Error(opened.closed);
                });
            },
            signal,
        ).then(
            () => "It was logged out.",
            (e) => errorMessage(e),
        );
        ended.then((reason) => {
            if (session) session.closed ??= `The session ended: ${reason}`;
            else reject(new Error(reason));
        });
    });
}

/** A failure that leaves no doubt: the session can go on */
class ClearFailure extends Error {}

/**
 * The text of a script with who changed it last and when, or that the server
 * has no such script. A number that was never used answers blank, with the
 * time 0, and counts as none.
 */
async function read({ server, client }: Session, script: number) {
    const none = { exists: false, text: null, author: null, modified: null };
    const show = async () => {
        const lines = await client.executeCommand(
            `/ss ${script} ${GS_GAME_CODES[server]} raw`,
            {
                captureStart: /^Game: /,
                captureEnd: rx_show_script_end,
                abortPattern: new RegExp(
                    `${rx_missing_script.source}|^Error: Script #\\d+ is a verb\\.`,
                ),
                timeoutMillis: SHOW_SCRIPT_TIMEOUT_MILLIS,
                includeEndLine: true,
            },
        );
        if (lines.some((line) => rx_missing_script.test(line)))
            return undefined;
        const field = (name: string) =>
            lines
                .find((line) => line.startsWith(`${name}:`))
                ?.slice(name.length + 1)
                .trim();
        const author = field("Last modified by");
        const modified = Number(field("Last modified"));
        if (author === undefined || !Number.isSafeInteger(modified)) {
            throw new ClearFailure(
                `Unexpected answer to /ss: ${lines.join(" ")}`,
            );
        }
        return modified === 0 ? undefined : { author, modified };
    };
    const before = await show();
    if (!before) return none;
    // Not `fetchScriptContent`: after a listing without an answer it sends
    // `Q`, and here nothing more may be sent.
    const { new: isNew } = await client.modifyScript(script, true);
    if (isNew) {
        await client.exitModifyScript();
        throw new ClearFailure("/ss shows the script, but /ms has no text.");
    }
    const text = normalizeText(await client.captureScript());
    // Asked again, or a save in between would pair the new text with the
    // old author and time.
    const after = await show();
    if (after?.author !== before.author || after.modified !== before.modified) {
        throw new ClearFailure("The script changed while it was read.");
    }
    return { exists: true, text, ...before };
}

type Command = {
    action: "read" | "deploy" | "rollin";
    server: string;
    script: number;
};

function parseCommand(line: string): Command | "quit" | null {
    if (line === "quit") return "quit";
    const match = line.match(/^(read|deploy|rollin) ([a-z]+) ([1-9]\d{0,5})$/);
    return (
        match && {
            action: match[1] as Command["action"],
            server: match[2],
            script: Number(match[3]),
        }
    );
}

/** Runs one command. After one without an answer, the server takes no more. */
async function execute(
    { action, server, script }: Command,
    sessions: Map<string, Session>,
    signal: AbortSignal,
): Promise<{ outcome: Outcome; detail: string }> {
    const session = sessions.get(server);
    if (!session) {
        return { outcome: "failed", detail: `No session on ${server}.` };
    }
    if (session.closed) return { outcome: "failed", detail: session.closed };
    try {
        if (action === "read") {
            // A dropped session ends the read at once, not after its timeout.
            const result = await Promise.race([
                read(session, script),
                session.ended.then((reason) => {
                    throw new Error(reason);
                }),
            ]);
            return { outcome: "ok", detail: "", ...result };
        }
        await session.client.executeRollout(
            action,
            { kind: "script", id: String(script) },
            undefined,
            signal,
        );
        return { outcome: "ok", detail: "" };
    } catch (e) {
        const detail = errorMessage(e);
        const clear =
            e instanceof ClearFailure ||
            (e instanceof Error &&
                [
                    "RolloutCommandError",
                    "EditorClientMissingScriptError",
                    "EditorClientMissingVerbError",
                ].includes(e.name));
        if (clear) return { outcome: "failed", detail };
        // A late answer could be taken for the next command's.
        session.closed ??= `Nothing more is sent to ${server}: an earlier command got no answer.`;
        return { outcome: "no_answer", detail };
    }
}

/**
 * Opens the sessions and serves stdin until `quit`, which logs them out, or
 * until stdin closes, which drops them with nothing more sent. Only a line
 * that ended in a newline is a command, so a cut one is never run. Resolves
 * to the exit code: 0 after `quit`.
 */
export async function runRollSessions(
    args: string[],
    {
        env,
        stdin,
        stdout,
    }: { env: NodeJS.ProcessEnv; stdin: Readable; stdout: Writable },
): Promise<number> {
    const scrub = makeScrub(env.GSL_PASSWORD);
    const print = (line: object) =>
        stdout.write(`${JSON.stringify(scrubDeep(line, scrub))}\n`);
    const header = { tool: "gsl-roll-sessions", interface: INTERFACE_VERSION };
    let logins: Map<GameInstance, LoginCredentials>;
    try {
        // Agents never roll; an automation around this tool clears its env.
        const markers = agentEnvMarkers(env);
        if (markers.length > 0) {
            throw new Error(
                `Refusing to run in an agent session: environment variables ${markers.join(", ")} are set.`,
            );
        }
        const { values, positionals } = parseArgs({
            args,
            options: { config: { type: "string" } },
            allowPositionals: true,
        });
        logins = rollLogins(positionals, values.config, env);
    } catch (e) {
        print({
            ...header,
            outcome: "refused",
            detail: errorMessage(e),
            sessions: [],
        });
        return 1;
    }

    const abort = new AbortController();
    const lines: string[] = [];
    let wake = () => {};
    let pending = "";
    stdin.on("data", (chunk) => {
        const parts = (pending + chunk).split("\n");
        pending = parts.pop()!;
        lines.push(...parts);
        wake();
    });
    const closed = () => {
        abort.abort(new Error("stdin closed."));
        wake();
    };
    // After `quit` the caller has nothing more to say and may close stdin.
    let quitting = false;
    const stdinClosed = () => {
        if (!quitting) closed();
    };
    stdin.on("end", stdinClosed);
    stdin.on("error", stdinClosed);
    // A caller that is gone can't be answered either.
    stdout.on("error", closed);

    let quit!: () => void;
    const job = new Promise<void>((resolve) => (quit = resolve));
    const sessions = new Map<string, Session>();
    const opened: object[] = [];
    for (const [server, login] of logins) {
        const result = { server, character: login.character };
        try {
            const session = await openSession(
                server,
                login,
                job,
                abort.signal,
                (script, by) => print({ event: "deploy", server, script, by }),
            );
            sessions.set(server, session);
            opened.push({
                ...result,
                outcome: "ok",
                detail: "",
                ...session.client.launched,
            });
        } catch (e) {
            opened.push({
                ...result,
                outcome: "failed",
                detail: errorMessage(e),
            });
        }
    }
    if (!abort.signal.aborted) {
        print({ ...header, outcome: "ok", detail: "", sessions: opened });
    }

    while (!abort.signal.aborted) {
        const line = lines.shift();
        if (line === undefined) {
            await new Promise<void>((resolve) => (wake = resolve));
            continue;
        }
        const command = parseCommand(line);
        if (command === "quit") {
            quitting = true;
            break;
        }
        if (!command) {
            print({
                answer: null,
                outcome: "failed",
                detail: "Not a command: send read, deploy or rollin with a server and a script number, or quit.",
            });
            continue;
        }
        const { action: answer, server, script } = command;
        const result = await execute(command, sessions, abort.signal);
        // Scrubbed, the text would be another one and still look read.
        const changed =
            "text" in result &&
            typeof result.text === "string" &&
            scrub(result.text) !== result.text;
        print({
            answer,
            server,
            script,
            ...(changed
                ? {
                      outcome: "failed",
                      detail: "The script's text holds the login password.",
                  }
                : result),
        });
    }
    quit();
    await Promise.all([...sessions.values()].map(({ ended }) => ended));
    return abort.signal.aborted ? 1 : 0;
}
