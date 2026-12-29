import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";

/**
 * Optional log of what the MCP daemon does on its game connections: tasks,
 * logins, login pauses and closed connections. One JSON object per line, in
 * one file per UTC day. The program that starts the daemon reads it.
 */
let logDirectory: string | undefined;
let warned = false;

/** Only the MCP daemon calls this. Without a directory nothing is written. */
export function setCallLogDirectory(directory: string | undefined): void {
    logDirectory = directory;
}

/** All that is ever logged of a login, which has the password too. */
export type Login = { instance: string; character: string };

/**
 * Never throws. Synchronous, so that a crash cannot lose the last line, and
 * one append per line, as other processes can add to the same file.
 */
function write(line: object): void {
    if (!logDirectory) return;
    try {
        const at = new Date().toISOString();
        fs.mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
        fs.appendFileSync(
            path.join(logDirectory, `${at.slice(0, 10)}.jsonl`),
            JSON.stringify({ at, ...line }) + "\n",
            { mode: 0o600 },
        );
    } catch (e) {
        if (!warned) console.error("[gsl-mcp] Call log write failed:", e);
        warned = true;
    }
}

const rx_known_failure =
    /isn't answering|timed out(?: after \d+ms)?|cancelled|shutting down|was destroyed|no answer within \d+ms|not connected|disconnected|connection closed|due to (?:NORECORD|PASSWORD)|character '\w+' not found|\bE(?:CONN[A-Z]+|PIPE|TIMEDOUT|HOSTUNREACH|NETUNREACH|NOTFOUND|AI_AGAIN)\b/i;

/** Only words from the list: an error can quote a script or a login key. */
export function describeFailure(error: Error): string {
    // A connection that every address of a host refused has only a code.
    const { code = "" } = error as NodeJS.ErrnoException;
    const reason = rx_known_failure.exec(`${error.message} ${code}`)?.[0];
    return `failed: ${reason ?? error.name}`;
}

/**
 * Logs the start of a task, a login or a login pause.
 * @returns a function that logs its end, with the error if it failed
 */
export function logCallStart(
    action: "task" | "login" | "login pause",
    login: Login,
    detail?: string,
): (error?: Error) => void {
    const id = randomUUID();
    const startedAt = Date.now();
    write({
        event: "start",
        id,
        from: "daemon",
        instance: login.instance,
        action,
        detail,
        character: login.character,
    });
    return (error) =>
        write({
            event: "end",
            id,
            ms: Date.now() - startedAt,
            result: error ? describeFailure(error) : "ok",
        });
}

/** Logs that a game connection closed. An error is reduced to known words. */
export function logDisconnect(login: Login, reason: string | Error): void {
    write({
        event: "disconnect",
        reason: typeof reason === "string" ? reason : describeFailure(reason),
        from: "daemon",
        instance: login.instance,
        character: login.character,
    });
}
