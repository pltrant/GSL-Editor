import { once } from "events";
import * as path from "path";
import {
    CommandScriptErrorDetector,
    ScriptErrorPatterns,
    commandScriptError,
} from "./commandScriptError";
import { CommandTimeoutDiagnostics } from "./commandTimeoutDiagnostics";
import { executeRolloutCommand, probeSession, RolloutItem } from "./rollout";

import { describeFailure, logCallStart, logDisconnect } from "./callLog";
import { BaseGameClient, GameClientOptions } from "./gameClients";
import { EAccessClient } from "./eaccessClient";
import {
    loginAnswered,
    loginUnanswered,
    takeLogin,
    throwIfPaused,
} from "./loginPause";
import {
    connectionEnded,
    loginFailed,
    reloginReason,
    reloginWait,
} from "./loginWait";
import { TimeLimit } from "./util/timeLimit";

/** Output of `/ms` or `/mv`; captured by `modifyScript()` */
export interface ScriptProperties {
    lastModifiedDate: Date;
    name: string;
    desc: string;
    owner: string;
    modifier: string;
    path: string;
    lines: number;
    new: boolean;
    verb?: string;
}

/**
 * Output of `/ss`; captured by `checkScript()`.
 * The value of `owner` may differ from `ScriptProperties.owner`.
 */
export type ShowScriptOutput = Pick<
    ScriptProperties,
    "lastModifiedDate" | "name" | "desc" | "owner" | "modifier"
>;

/**
 * Output of `/ss N <game> raw`; captured by `showScriptRaw()`. `blank` is a
 * script with no modifier or epoch recorded, `missing` one the server says has
 * not been created, and `verb` one it answers with the verb redirect, which
 * shows no metadata.
 */
export interface ScriptMetadata {
    status: "ok" | "blank" | "missing" | "verb";
    modifier?: string;
    /** `Last modified:` in seconds since 1970 UTC; 0 when blank */
    epoch?: number;
}

export interface ScriptCompileResults {
    status: ScriptCompileStatus;
    script: number;
    path: string;
    bytes: number;
    maxBytes: number;
    errors: number;
    warnings: number;
    errorList: Array<ScriptError>;
    /** The server closed with `Compile ok.`: the new code replaced the old. */
    live?: boolean;
}

export interface ScriptError {
    line: number;
    message: string;
}

export enum ScriptCompileStatus {
    Unknown,
    Uploading,
    Uploaded,
    Compiling,
    Compiled,
    Failed,
}

const rx_login_complete =
    /^ \* (?<name>\S+) \[(?<account>\S+) \((?<client>[^\)]+)\) (?<index>\d+)] joins the adventure\.$/;

const rx_quest_status = /QUEST STATUS/;
/**
 * The editor's closing lines, `rx_aborted` and `rx_compiled`, are whole lines
 * with at most its prompt in front: a compile error can quote a script line
 * with the same words.
 */
const rx_aborted = /^(?:Edt:)?(?:Script edit|Modification) aborted\.$/;
/** Followed only for the requested script, and only ever with `/mv` */
const rx_getverb =
    /Error: Script #(?<script>\d+) is a verb\. Please use \/mv (?<verb>.+?) instead\./;
const rx_noscript = /Error\: Script \#\d+ has not been created yet\./;
const rx_noverb = /Verb not found\./;
const rx_ss_check = /\s\s+\d+\s\s+.*?\s\s+.*?\s\s+.*?/;

const rx_ready = /(?:READY FOR ASCII UPLOAD)|(?:Continuing\:)/;

const rx_compiling =
    /^Compiling GSL script\: (?<script>\d+) \[(\d+)\]\[(?<path>.*?)\]$/;
const rx_compile_ok =
    /^Compile OK\.  (?<warnings>\d+) Warnings\.  Size\: (?<bytes>[0-9,]+) bytes \(of (?<maxBytes>[0-9,]+) available\)$/;
const rx_compile_fail =
    /^Compile Failed w\/(?<errors>\d+) errors and (?<warnings>\d+) warnings\.$/;

const rx_compile_error = /^\s*(?<line>\d+)\s:\s(?<message>.*?)$/;

const rx_compiled = /^(?:Edt:)?Compile ok\.$/;

const rx_modified =
    /On\s(?<dow>\w+)\s(?<month>\w+) \s?(?<day>\d+) (?<hh>\d+)\:(?<mm>\d+)\:(?<ss>\d+) (?<year>\d+)$/;
/** Only the raw form of `/ss` prints this; the `On ...` line is in server time */
const rx_epoch = /^Last modified:\s*(?<epoch>\d*)\s*$/;
const rx_modifier_line = /^Last modified by:/;
const rx_details =
    /(?:^Name\: (?<name>.*?)$)|(?:^Desc\: (?<desc>.*?)$)|(?:^Owned by: (?<owner>.*?)$)|(?:^Last modified by: (?<modifier>.*?)$)|(?:^(New)? ?File\: (?<path>.*?)(?:, (?<lines>\d+) lines?)?\.$)/;

const monthList = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
];

const clientTimeout = 15000;
const taskQueueTimeout = 30000;
const ssCheckeditTimeout = 7500;

/** Harmless command that answers with one line and a prompt */
export const KEEPALIVE_COMMAND = "time";
/**
 * Idle game sockets can die silently (dev has dropped between 30-minute
 * polls). Three minutes stays under the 4-minute idle timeout of the
 * strictest common NATs and load balancers.
 */
export const DEFAULT_KEEPALIVE_INTERVAL_MILLIS = 180_000;
let keepAliveIntervalMillis = DEFAULT_KEEPALIVE_INTERVAL_MILLIS;
/**
 * All that is logged of a command: its name and number, or what `/agent` is
 * asked for. The rest can name a player.
 */
const rx_logged_command = /^\/(?:agent [\w/-]{1,30}|\w+(?: \d+\b)?)/;
/** The current partial line is nothing but a game prompt */
const rx_prompt_only = /^(?:GN?>|>)+$/;

/**
 * A login with `requireDevelopment` set is refused unless EAccess reports the
 * game as DEVELOPMENT. One with `requireLaunch` is refused unless EAccess
 * reports it as DEVELOPMENT exactly when `development` says so and sends it to
 * `address`, a host and port. Both are checked before any game connection is
 * made.
 */
export type InitOptions = {
    login: {
        account: string;
        instance: string;
        character: string;
        password: string;
        requireDevelopment?: boolean;
        requireLaunch?: { development: boolean; address: string };
    };
    console: { log: (...args: any[]) => void };
    downloadLocation: string;
    onCreate: (client: EditorClient) => void;
} & ({ loggingEnabled: true; logFileName: string } | { loggingEnabled: false });

/**
 * An operation requiring an editor client. If a promise is returned
 * it will be processed as if it is part of the task.
 * @see withEditorClient
 */
export type ClientTask<T> = (client: EditorClient) => T;

/**
 * Provides an `EditorClient` object that is guaranteed to be exclusively owned
 * by the caller, so long as all other callers are using this function. This
 * prevents callers from sending conflicting commands to the game.
 *
 * @returns a promise that resolves when the task has been processed
 * successfully, or rejects if the task fails.
 */
export const withEditorClient = async <T>(
    initOptions: InitOptions,
    task: ClientTask<T>,
): Promise<T> => {
    return withClientForInstance("dev", initOptions, task);
};

/**
 * Like `withEditorClient`, but connects to the prime (production) server.
 * Uses its own independent connection and task queue. Intended for
 * read-only operations such as downloading scripts for diffing.
 */
export const withPrimeEditorClient = async <T>(
    initOptions: InitOptions,
    task: ClientTask<T>,
): Promise<T> => {
    return withClientForInstance("prime", initOptions, task);
};

type TaskController<T> = {
    task: ClientTask<T>;
    initOptions: InitOptions;
    resolve: (result: T) => void;
    reject: (error: Error) => void;
};

type TaskExecution = {
    leaseId: number;
    abortController: AbortController;
};

class EditorClientTaskTimeoutError extends Error {
    constructor(timeoutMillis: number) {
        super(`Editor client task timed out after ${timeoutMillis}ms.`);
        this.name = "EditorClientTaskTimeoutError";
    }
}

class EditorClientLoginTimeoutError extends Error {
    constructor(timeoutMillis: number) {
        super(`Editor client login prompt timed out after ${timeoutMillis}ms.`);
        this.name = "EditorClientLoginTimeoutError";
    }
}

class StaleEditorClientTaskError extends Error {
    constructor() {
        super("Stale editor client task was ignored.");
        this.name = "StaleEditorClientTaskError";
    }
}

const NON_RESETTABLE_ERROR_NAMES = new Set([
    "AbortError",
    "StaleEditorClientTaskError",
    "QuickLoginCancelledError",
    "EditorClientMissingVerbError",
    "EditorClientMissingScriptError",
    // Definitive server failures can keep the connection; unknown outcomes reset.
    "RolloutCommandError",
    "CommandScriptError",
    "ServerNotAnsweringError",
]);

/** Why a failed task costs the connection, for the call log */
function resetReason({ name, message }: Error): string {
    if (name === "EditorClientTaskTimeoutError") {
        return `a call took over ${taskQueueTimeout / 1000} seconds`;
    }
    if (name === "ReplyWithoutEndError") return "a reply had no end";
    if (/timed out/.test(message)) return "no reply in time";
    return "a task failed";
}

function getErrorCode(error: Error): string | undefined {
    const code = (error as Error & { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
}

export function shouldResetClient(error: Error): boolean {
    if (NON_RESETTABLE_ERROR_NAMES.has(error.name)) {
        return false;
    }
    // Known expected quick-login failures (auth/config) should not reset.
    if (error.name === "QuickLoginError") {
        const errorCode = getErrorCode(error);
        if (errorCode === "NORECORD" || errorCode === "PASSWORD") {
            return false;
        }
    }
    // Reset for network and unexpected errors by default.
    return true;
}

function createNamedError(name: string, message: string): Error {
    const error = new Error(message);
    error.name = name;
    return error;
}

function createAbortError(message: string): Error {
    return createNamedError("AbortError", message);
}

function throwIfAborted(signal?: AbortSignal, message?: string): void {
    if (signal?.aborted) {
        throw createAbortError(message ?? "Operation cancelled.");
    }
}

function delay(millis: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, millis);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

class TaskQueueProcessor {
    /** Frequency of queue processing */
    private static FREQUENCY_MILLIS = 250;
    /** Max time a task may hold the editor client lock */
    private static TASK_TIMEOUT_MILLIS = taskQueueTimeout;
    /** First wait before logging in again after a connection failure */
    private static LOGIN_BACKOFF_MILLIS = 1_000;
    /** Longest wait; leaves room for the login inside the task timeout */
    private static MAX_LOGIN_BACKOFF_MILLIS = 8_000;
    /** Drops further apart than this start the backoff over */
    private static LOGIN_BACKOFF_RESET_MILLIS = 60_000;

    private client: EditorClient | undefined;
    private pendingClient: EditorClient | undefined;
    private taskQueue: TaskController<any>[];
    private isProcessingTask: boolean;
    private nextTaskLeaseId: number;
    private activeTaskLeaseId: number | undefined;
    private nextTick: NodeJS.Timeout | undefined;
    private keepAliveTimer: NodeJS.Timeout | undefined;
    private connectionFailures = 0;
    private closed = false;
    private lastConnectionFailureAt = 0;
    private taskLimit: TimeLimit | undefined;

    constructor() {
        this.taskQueue = [];
        this.pendingClient = undefined;
        this.isProcessingTask = false;
        this.nextTaskLeaseId = 0;
        this.activeTaskLeaseId = undefined;
        this.nextTick = undefined;
    }

    enqueueTask<T>(initOptions: InitOptions, task: ClientTask<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            this.taskQueue.push({ initOptions, task, resolve, reject });
            this.scheduleTick(0);
        });
    }

    /** Schedule the queue to be processed */
    scheduleTick(milliseconds: number): void {
        clearTimeout(this.nextTick);
        this.nextTick = setTimeout(() => this.tick(), milliseconds);
    }

    /** Process the next task in the queue, if any */
    async tick(): Promise<void> {
        clearTimeout(this.nextTick);
        if (this.taskQueue.length === 0) return;
        if (this.isProcessingTask) {
            this.scheduleTick(TaskQueueProcessor.FREQUENCY_MILLIS);
            return;
        }
        const { initOptions, task, resolve, reject } = this.taskQueue.shift()!;
        const taskExecution = this.createTaskExecution();

        this.isProcessingTask = true;
        const logEnd = logCallStart("task", initOptions.login);
        try {
            const result = await this.runTaskWithTimeout(
                async () => {
                    const client = await this.ensureClient(
                        initOptions,
                        taskExecution,
                    );
                    this.assertTaskActive(taskExecution);
                    return task(client);
                },
                () => taskExecution.abortController.abort(),
            );
            if (!this.isTaskLeaseActive(taskExecution.leaseId)) {
                throw new StaleEditorClientTaskError();
            }
            logEnd();
            resolve(result);
        } catch (e: unknown) {
            const error = e instanceof Error ? e : new Error(String(e));
            logEnd(error);
            if (shouldResetClient(error)) {
                void this.resetClients(resetReason(error));
            }
            reject(error);
        } finally {
            this.endTaskLease(taskExecution.leaseId);
            this.isProcessingTask = false;
            this.client?.commandsDone();
            if (this.taskQueue.length > 0) {
                this.scheduleTick(TaskQueueProcessor.FREQUENCY_MILLIS);
            }
            this.scheduleKeepAlive();
        }
    }

    /** Schedule a keepalive for when the client has been idle long enough */
    scheduleKeepAlive(delayMillis?: number): void {
        clearTimeout(this.keepAliveTimer);
        this.keepAliveTimer = undefined;
        const { client } = this;
        if (!client || this.closed || keepAliveIntervalMillis <= 0) return;
        const wait =
            delayMillis ??
            client.lastCommandAt + keepAliveIntervalMillis - Date.now();
        this.keepAliveTimer = setTimeout(
            () => void this.keepAlive(client),
            Math.max(0, wait),
        );
        // Don't keep a process alive just to keep a session alive.
        this.keepAliveTimer.unref();
    }

    /**
     * Sends the keepalive while holding the queue, so no task interleaves
     * with it. Skips a busy client: a task is running or queued, or the last
     * command has not returned to the game prompt (e.g. the script editor).
     */
    private async keepAlive(client: EditorClient): Promise<void> {
        this.keepAliveTimer = undefined;
        if (client !== this.client || this.closed) return;
        if (
            this.isProcessingTask ||
            this.taskQueue.length > 0 ||
            !client.isIdle()
        ) {
            this.scheduleKeepAlive(keepAliveIntervalMillis);
            return;
        }
        if (Date.now() - client.lastCommandAt < keepAliveIntervalMillis) {
            this.scheduleKeepAlive();
            return;
        }
        this.isProcessingTask = true;
        try {
            await client.keepAlive();
        } catch {
            // No answer: the session is dead. Log it out so the next task
            // signs in again instead of writing to a dead socket.
            if (this.client === client) {
                void this.disposeClient(client, "a keepalive failed");
            }
        } finally {
            this.isProcessingTask = false;
            if (this.taskQueue.length > 0) this.scheduleTick(0);
            this.scheduleKeepAlive();
        }
    }

    private runTaskWithTimeout<T>(
        task: () => Promise<T> | T,
        onTimeout: () => void,
    ): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const limit = new TimeLimit(() => {
                onTimeout();
                reject(
                    new EditorClientTaskTimeoutError(
                        TaskQueueProcessor.TASK_TIMEOUT_MILLIS,
                    ),
                );
            }, TaskQueueProcessor.TASK_TIMEOUT_MILLIS);
            this.taskLimit = limit;

            Promise.resolve()
                .then(() => task())
                .then(resolve, reject)
                .finally(() => limit.clear());
        });
    }

    private createTaskExecution(): TaskExecution {
        return {
            leaseId: this.startTaskLease(),
            abortController: new AbortController(),
        };
    }

    private assertTaskActive(taskExecution: TaskExecution): void {
        // Work that resumes after shutdown started must not log in again.
        this.throwIfClosed();
        if (!this.isTaskLeaseActive(taskExecution.leaseId)) {
            throw new StaleEditorClientTaskError();
        }
        throwIfAborted(
            taskExecution.abortController.signal,
            "Editor client task cancelled.",
        );
    }

    private clearClientRefs(client: EditorClient): void {
        if (this.pendingClient === client) {
            this.pendingClient = undefined;
        }
        if (this.client === client) {
            this.client = undefined;
            clearTimeout(this.keepAliveTimer);
            this.keepAliveTimer = undefined;
        }
    }

    private disposeClient(client: EditorClient, reason: string): Promise<void> {
        // Clear refs first so the invalidation handlers see a deliberate close.
        this.clearClientRefs(client);
        return client.destroy(reason);
    }

    /** Logs out for good: later tasks fail instead of logging in again. */
    close(): Promise<void> {
        this.closed = true;
        return this.resetClients("shutting down");
    }

    private throwIfClosed(): void {
        if (this.closed) {
            throw createAbortError("Editor clients are shutting down.");
        }
    }

    /** Logs out the cached sessions; resolves once their sockets close. */
    private async resetClients(reason: string): Promise<void> {
        const closing: Promise<void>[] = [];
        if (this.pendingClient && this.pendingClient !== this.client) {
            closing.push(this.disposeClient(this.pendingClient, reason));
        }
        if (this.client) {
            closing.push(this.disposeClient(this.client, reason));
        }
        await Promise.all(closing);
    }

    /** True if the next task needs no login */
    isConnected(): boolean {
        return this.client?.hasServerConnection() ?? false;
    }

    private pruneDisconnectedClient(): void {
        if (this.client && !this.client.hasServerConnection()) {
            void this.resetClients("the connection was lost");
        }
    }

    private createEditorClient(options: InitOptions): EditorClient {
        const { downloadLocation, console, loggingEnabled } = options;
        const logFileName = options.loggingEnabled
            ? options.logFileName
            : undefined;
        return new EditorClient({
            ...(logFileName
                ? { log: path.join(downloadLocation, logFileName) }
                : {}),
            logging: loggingEnabled,
            debug: true,
            echo: true,
            console,
        });
    }

    private attachClientInvalidationHandlers(client: EditorClient): void {
        const invalidate = () => {
            if (this.client === client || this.pendingClient === client) {
                // The connection died; the server may still hold the session.
                this.recordConnectionFailure();
                this.clearClientRefs(client);
            }
        };
        client.on("error", invalidate);
        client.on("quit", invalidate);
        client.on(
            "loginWait",
            (wait: Promise<void>) => void this.taskLimit?.pauseDuring(wait),
        );
    }

    /**
     * Each new login can kick a session the server still holds, so
     * connections that keep dropping double the wait before the next login.
     * Deliberate resets log out first and are not counted.
     */
    private recordConnectionFailure(): void {
        const now = Date.now();
        if (
            now - this.lastConnectionFailureAt >
            TaskQueueProcessor.LOGIN_BACKOFF_RESET_MILLIS
        ) {
            this.connectionFailures = 0;
        }
        this.connectionFailures++;
        this.lastConnectionFailureAt = now;
    }

    private loginBackoffMillis(): number {
        if (this.connectionFailures === 0) return 0;
        const backoff = Math.min(
            TaskQueueProcessor.LOGIN_BACKOFF_MILLIS *
                2 ** (this.connectionFailures - 1),
            TaskQueueProcessor.MAX_LOGIN_BACKOFF_MILLIS,
        );
        return Math.max(0, this.lastConnectionFailureAt + backoff - Date.now());
    }

    private startTaskLease(): number {
        const taskLeaseId = ++this.nextTaskLeaseId;
        this.activeTaskLeaseId = taskLeaseId;
        return taskLeaseId;
    }

    private isTaskLeaseActive(taskLeaseId: number): boolean {
        return this.activeTaskLeaseId === taskLeaseId;
    }

    private endTaskLease(taskLeaseId: number): void {
        if (this.activeTaskLeaseId === taskLeaseId) {
            this.activeTaskLeaseId = undefined;
        }
    }

    async ensureClient(
        options: InitOptions,
        taskExecution: TaskExecution,
    ): Promise<EditorClient> {
        this.assertTaskActive(taskExecution);
        // A login that the client has begun by itself after a reset is used.
        // One that still waits is replaced, so that only one goes out.
        if (
            this.client?.reconnecting &&
            this.client.matchesLogin(options.login) &&
            !reloginWait(options.login)
        ) {
            await this.client.reconnecting;
            this.assertTaskActive(taskExecution);
        }
        this.pruneDisconnectedClient();
        this.assertTaskActive(taskExecution);
        if (this.client) {
            if (this.client.matchesLogin(options.login)) {
                return this.client;
            }
            // The login config changed, e.g. to another game. Don't keep
            // sending work to the previous login's session.
            options.console.log(
                "[editorClient] Login changed, reconnecting with the new login",
            );
            void this.disposeClient(this.client, "the login changed");
        }

        const { login, onCreate } = options;
        // Before the backoff, so that a call in a pause fails at once.
        throwIfPaused(login);
        const attemptLogin = async (attempt?: string) => {
            if (reloginWait(login)) {
                options.console.log(
                    "[editorClient] Waiting until 5 seconds after the last disconnect before logging in again",
                );
            }
            const client = this.createEditorClient(options);
            this.pendingClient = client;
            this.attachClientInvalidationHandlers(client);
            try {
                await client.login(
                    login,
                    taskExecution.abortController.signal,
                    attempt,
                );
                // A login that finishes after shutdown started is logged out.
                this.assertTaskActive(taskExecution);
            } catch (e) {
                void this.disposeClient(client, "the login failed");
                throw e;
            }
            return client;
        };

        const backoffMillis = this.loginBackoffMillis();
        if (backoffMillis > 0) {
            options.console.log(
                `[editorClient] Waiting ${backoffMillis}ms before logging in again after a connection failure`,
            );
            await delay(backoffMillis, taskExecution.abortController.signal);
            this.assertTaskActive(taskExecution);
        }

        let createdClient: EditorClient;
        try {
            createdClient = await attemptLogin();
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            if (!shouldResetClient(error)) {
                throw e;
            }
            options.console.log(
                `[editorClient] Login failed (${error.message}), retrying once...`,
            );
            this.assertTaskActive(taskExecution);
            await delay(500, taskExecution.abortController.signal);
            this.assertTaskActive(taskExecution);
            createdClient = await attemptLogin("second try");
        }
        this.clearClientRefs(createdClient);
        this.client = createdClient;
        this.scheduleKeepAlive();
        onCreate(createdClient);
        return createdClient;
    }
}
const processorSingleton = new TaskQueueProcessor();
const primeProcessorSingleton = new TaskQueueProcessor();

const processorRegistry = new Map<string, TaskQueueProcessor>([
    ["dev", processorSingleton],
    ["prime", primeProcessorSingleton],
]);

/**
 * Provides an `EditorClient` for a named instance, using a per-instance
 * task queue. Creates a new queue on first use for instances beyond
 * the built-in "dev" and "prime".
 */
export const withClientForInstance = async <T>(
    instanceKey: string,
    initOptions: InitOptions,
    task: ClientTask<T>,
): Promise<T> => {
    let processor = processorRegistry.get(instanceKey);
    if (!processor) {
        processor = new TaskQueueProcessor();
        processorRegistry.set(instanceKey, processor);
    }
    return processor.enqueueTask(initOptions, task);
};

/** True if `withClientForInstance` has an open session for this key. */
export const isInstanceConnected = (instanceKey: string): boolean =>
    processorRegistry.get(instanceKey)?.isConnected() ?? false;

/** A login that names what EAccess must report before the game is connected */
export type GatedLogin = InitOptions["login"] &
    (
        | { requireDevelopment: true }
        | { requireLaunch: { development: boolean; address: string } }
    );

/**
 * Runs `task` on its own login, outside the task queues, for a process that
 * does one job and exits. The login must name its gate, which is checked
 * before the game is connected. Nothing logs, retries or reconnects.
 * The session logs out after the task resolves, unless the task left the script
 * editor open, in which case the socket is dropped instead: `quit` there would
 * write the buffer. If the task rejects, the connection drops or `signal`
 * aborts, the socket is dropped without logging out: see `EditorClient.drop`.
 */
export const withOneShotEditorClient = <T>(
    login: GatedLogin,
    task: ClientTask<Promise<T>>,
    signal?: AbortSignal,
): Promise<T> => new EditorClient({}).runOneShot(login, task, signal);

/** Sets how long a game connection may sit idle before a keepalive; 0 disables. */
export const setKeepAliveInterval = (millis: number): void => {
    keepAliveIntervalMillis = millis;
    for (const processor of processorRegistry.values()) {
        processor.scheduleKeepAlive();
    }
};

/**
 * Logs out every cached game session for good and resolves once their
 * sockets close. Only for process shutdown: later tasks fail.
 */
export const closeAllEditorClients = async (): Promise<void> => {
    await Promise.all(
        [...processorRegistry.values()].map((processor) => processor.close()),
    );
};

/**
 * The interface of an `EditorClient` instance. This layer of indirection
 * is necessary in order to prevent export of `EditorClient`. We want
 * to keep `EditorClient` private to this module so as to manage it as
 * a singleton.
 */
export type EditorClientInterface = InstanceType<typeof EditorClient>;

class EditorClient extends BaseGameClient {
    /** Minimum time between in-place reconnects on reset connections */
    private static AUTO_RECONNECT_INTERVAL_MILLIS = 60_000;
    private autoReconnectSuspended = false;
    private destroyed = false;
    /** What the running task last asked the game, as it may be logged */
    private runningCommand: string | undefined;
    /** Set during a reconnect after a reset; never rejects */
    reconnecting: Promise<void> | undefined;
    private replyLimit: TimeLimit | undefined;
    private lastAutoReconnectAt = 0;
    /** When the last command was sent; the server's idle clock */
    lastCommandAt = Date.now();
    /** A command was sent and the game prompt has not returned yet */
    private awaitingPrompt = true;
    private promptOutput = new OutputProcessor(() => {});
    /** Set while a keepalive's output is being swallowed */
    private endKeepAlive: (() => void) | undefined;
    /** Set while the script editor is open, where `quit` writes the buffer */
    private editorOpen = false;
    /** Where EAccess sent the last login, without its key */
    launched?: { gamecode: string; host: string; port: number };

    matchesLogin(login: InitOptions["login"]): boolean {
        return ["account", "instance", "character"].every(
            (key) =>
                String(this.loginDetails?.[key]).toLowerCase() ===
                String(login[key as keyof typeof login]).toLowerCase(),
        );
    }

    executeRollout(
        action: "deploy" | "rollin",
        item: RolloutItem,
        scriptId: number | undefined,
        signal: AbortSignal,
    ): Promise<number> {
        return this.withAutoReconnectSuspended(() =>
            executeRolloutCommand(this, action, item, scriptId, signal),
        );
    }

    destroy(reason = "closed by the editor"): Promise<void> {
        if (this.server && !this.destroyed) {
            const command = this.interactive && this.runningCommand;
            this.connectionEnded(
                command ? `${reason} during ${command}` : reason,
            );
        }
        this.destroyed = true;
        return super.destroy();
    }

    protected serverClosed(): void {
        // destroy() has already logged a deliberate close.
        if (!this.destroyed) this.connectionLost("closed by the server");
        super.serverClosed();
    }

    /** The connection ended without us, so what it was doing matters. */
    private connectionLost(reason: string): void {
        const activity = !this.interactive
            ? "the login"
            : this.endKeepAlive
              ? KEEPALIVE_COMMAND
              : this.runningCommand;
        this.connectionEnded(
            `${reason} ${activity ? `during ${activity}` : "while idle"}`,
        );
    }

    private connectionEnded(reason: string): void {
        logDisconnect(this.loginDetails, reason);
        connectionEnded(
            this.loginDetails,
            reason,
            this.server?.closed ?? Promise.resolve(),
        );
    }

    /**
     * Closes the connection without logging out. The script editor reads only
     * a command's first letter, so `quit` there acts as `Q` and writes the
     * buffer.
     */
    drop(): void {
        if (this.server && !this.destroyed) {
            this.connectionEnded("dropped without a logout");
        }
        this.destroyed = true;
        this.server?.drop();
    }

    /** @see withOneShotEditorClient */
    runOneShot<T>(
        login: GatedLogin,
        task: ClientTask<Promise<T>>,
        signal?: AbortSignal,
    ): Promise<T> {
        return this.withAutoReconnectSuspended(async () => {
            try {
                await this.login(login, signal);
                const dropped = new Promise<never>((_, reject) => {
                    this.once("quit", () =>
                        reject(new Error("The connection dropped.")),
                    );
                    this.once("error", reject);
                    signal?.addEventListener(
                        "abort",
                        () => reject(signal.reason),
                        { once: true },
                    );
                });
                const result = await Promise.race([task(this), dropped]);
                if (this.editorOpen) this.drop();
                else await this.destroy();
                return result;
            } catch (e) {
                this.drop();
                throw e;
            }
        });
    }

    /** Rejects with a StaleSessionError if the session no longer responds. */
    verifySession(signal: AbortSignal): Promise<void> {
        return this.withAutoReconnectSuspended(() =>
            probeSession(this, signal),
        );
    }

    /** True when connected, at the game prompt, and no keepalive is out. */
    isIdle(): boolean {
        return (
            this.hasServerConnection() &&
            !this.awaitingPrompt &&
            !this.endKeepAlive
        );
    }

    /**
     * Sends the keepalive command and hides its output until the prompt
     * returns. Rejects if the session does not answer.
     */
    keepAlive(timeoutMillis = clientTimeout): Promise<void> {
        return this.withAutoReconnectSuspended(
            () =>
                new Promise<void>((resolve, reject) => {
                    const settle = (error?: Error) => {
                        clearTimeout(timeout);
                        this.off("error", onError);
                        this.off("quit", onQuit);
                        this.endKeepAlive = undefined;
                        if (error) reject(error);
                        else resolve();
                    };
                    const onError = (error: Error) => settle(error);
                    const onQuit = () =>
                        settle(new Error("Disconnected during keepalive."));
                    const timeout = setTimeout(
                        () =>
                            settle(
                                new Error(
                                    `Keepalive got no answer within ${timeoutMillis}ms.`,
                                ),
                            ),
                        timeoutMillis,
                    );
                    this.on("error", onError);
                    this.on("quit", onQuit);
                    try {
                        this.send(KEEPALIVE_COMMAND, false);
                    } catch (e) {
                        settle(e instanceof Error ? e : new Error(String(e)));
                        return;
                    }
                    this.endKeepAlive = () => settle();
                }),
        );
    }

    send(command: string, echo: boolean = true): void {
        super.send(command, echo);
        this.lastCommandAt = Date.now();
        this.awaitingPrompt = true;
        this.promptOutput.flush();
        // A command typed during a keepalive owns the output that follows.
        this.endKeepAlive?.();
    }

    protected serverText(text: string): void {
        this.promptOutput.accumulate(text);
        // The prompt is not newline-terminated, so check the partial line.
        // A bare prompt, not text that happens to end in ">".
        const atPrompt = rx_prompt_only.test(
            this.promptOutput.peek().replace(rx_ansi, ""),
        );
        if (atPrompt) this.awaitingPrompt = false;
        if (this.endKeepAlive) {
            // Hide the keepalive from terminals and response parsers.
            if (atPrompt) this.endKeepAlive();
            return;
        }
        super.serverText(text);
    }

    /** No auto-reconnect or command retry: a reconnect would log in a
     * session nobody owns, and a mutation's outcome would be unknown. */
    private async withAutoReconnectSuspended<T>(
        operation: () => Promise<T>,
    ): Promise<T> {
        this.retryCommand = "";
        const wasSuspended = this.autoReconnectSuspended;
        this.autoReconnectSuspended = true;
        try {
            return await operation();
        } finally {
            this.autoReconnectSuspended = wasSuspended;
        }
    }
    private interactive: boolean;
    private loginDetails: any;
    private retryCommand: string;

    constructor(options: GameClientOptions) {
        super(options);
        this.interactive = false;
        this.retryCommand = "";
    }

    private isInteractive(abortSignal?: AbortSignal): Promise<void> {
        if (this.interactive === true) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve, reject) => {
            const output = new OutputProcessor((line: string) => {
                let match = line.match(rx_login_complete);
                if (match && match.groups) {
                    // character name, account name, index
                }
            });
            let settled = false;
            const cleanup = () => {
                this.off("text", waitForPrompt);
                clearTimeout(timeout);
                abortSignal?.removeEventListener("abort", onAbort);
            };
            const settle = (handler: () => void) => {
                if (settled) return;
                settled = true;
                cleanup();
                handler();
            };
            function onAbort() {
                settle(() =>
                    reject(createAbortError("Editor client login cancelled.")),
                );
            }
            const timeout = setTimeout(() => {
                settle(() =>
                    reject(new EditorClientLoginTimeoutError(clientTimeout)),
                );
            }, clientTimeout);
            const waitForPrompt = (text: string) => {
                output.accumulate(text);
                if (output.peek(1) === ">") {
                    this.interactive = true;
                    settle(() => resolve());
                }
            };
            this.on("text", waitForPrompt);
            if (abortSignal) {
                abortSignal.addEventListener("abort", onAbort, { once: true });
                if (abortSignal.aborted) {
                    onAbort();
                }
            }
        });
    }

    /** The task is over, so a reset must not send its last command again. */
    commandsDone(): void {
        this.retryCommand = "";
        this.runningCommand = undefined;
    }

    private trySend(command: string, echo?: boolean): void {
        this.retryCommand = command;
        // A letter for the script editor belongs to the command that opened it.
        this.runningCommand =
            rx_logged_command.exec(command)?.[0] ?? this.runningCommand;
        this.send(command, echo);
    }

    /**
     * The time limit of a command that is sent again after a reset. The wait
     * before that login doesn't count.
     */
    private limitReply(onReached: () => void, millis: number): TimeLimit {
        return (this.replyLimit = new TimeLimit(onReached, millis));
    }

    protected serverError(error: any): void {
        if (!this.destroyed) this.connectionLost(describeFailure(error));
        // A destroyed client's reconnect would log in a session nobody owns.
        if (this.autoReconnectSuspended || this.destroyed) {
            super.serverError(error);
            return;
        }
        // Attempt to reconnect on reset connections. A repeat reset is left
        // to the task queue, which backs off before logging in again.
        const now = Date.now();
        if (
            error.code === "ECONNRESET" &&
            now - this.lastAutoReconnectAt >=
                EditorClient.AUTO_RECONNECT_INTERVAL_MILLIS
        ) {
            this.lastAutoReconnectAt = now;
            this.cleanupServer();
            this.reconnecting = this.reconnect()
                .then(() => {
                    if (this.retryCommand.length > 0) {
                        this.send(this.retryCommand);
                        this.retryCommand = "";
                    }
                })
                .catch(() => {
                    // Reconnect failed; emit error so the task queue
                    // resets the client on the next operation.
                    if (this.listenerCount("error") > 0) {
                        this.emit("error", error);
                    }
                    // The failed login can have left a connection open.
                    void this.destroy("the login failed");
                })
                .finally(() => {
                    this.reconnecting = undefined;
                });
        } else {
            super.serverError(error);
        }
    }

    showScript(script: number): Promise<ShowScriptOutput> {
        const result: Partial<ShowScriptOutput> = {};
        return new Promise((resolve, reject) => {
            const output = new OutputProcessor((line: string) => {
                let match: RegExpMatchArray | null;
                match = line.match(rx_modified);
                if (match && match.groups) {
                    let { year, month, day, hh, mm, ss } = match.groups;
                    let date = new Date(
                        Number(year),
                        monthList.indexOf(month),
                        Number(day),
                        Number(hh),
                        Number(mm),
                        Number(ss),
                    );
                    result.lastModifiedDate = date;
                    this.off("text", processText);
                    timeout.clear();
                    resolve(result as ShowScriptOutput);
                    return;
                }
                match = line.match(rx_details);
                if (match && match.groups) {
                    for (let property in match.groups) {
                        if (match.groups[property]) {
                            result[property as keyof ShowScriptOutput] = match
                                .groups[property] as any;
                        }
                    }
                    return;
                }
            });
            const processText = (text: string) => output.accumulate(text);
            const timeout = this.limitReply(() => {
                this.off("text", processText);
                reject(new Error("Script check timed out."));
            }, clientTimeout);
            this.on("text", processText);
            this.trySend(`/ss ${script}`);
        });
    }

    /**
     * Reads a script's modifier and epoch with `/ss N <game> raw`, without
     * opening the editor. Rejects on a timeout or an error line, such as a
     * verb's.
     */
    showScriptRaw(script: number): Promise<ScriptMetadata> {
        const result: ScriptMetadata = { status: "ok" };
        let seenModifierLine = false;
        let settled = false;
        return new Promise((resolve, reject) => {
            const finish = (settle: () => void) => {
                settled = true;
                this.off("text", processText);
                timeout.clear();
                settle();
            };
            const done = () => {
                if (
                    result.status === "ok" &&
                    !result.modifier &&
                    !result.epoch
                ) {
                    result.status = "blank";
                }
                finish(() => resolve(result));
            };
            const output = new OutputProcessor((line: string) => {
                let match: RegExpMatchArray | null;
                if (rx_noscript.test(line)) {
                    result.status = "missing";
                    return done();
                }
                match = line.match(rx_getverb);
                if (match?.groups && Number(match.groups.script) === script) {
                    result.status = "verb";
                    return finish(() => resolve(result));
                }
                if (match || rx_noverb.test(line)) {
                    return finish(() => reject(new Error(line.trim())));
                }
                match = line.match(rx_epoch);
                if (match && match.groups) {
                    result.epoch = Number(match.groups.epoch || 0);
                    return;
                }
                if (
                    rx_modified.test(line) ||
                    line.startsWith("Unspecified Date")
                ) {
                    return done();
                }
                if (rx_modifier_line.test(line)) {
                    seenModifierLine = true;
                }
                match = line.match(rx_details);
                if (match?.groups?.modifier?.trim()) {
                    result.modifier = match.groups.modifier.trim();
                }
            });
            const processText = (text: string) => {
                output.accumulate(text);
                // Blank metadata may end with the prompt instead of a date line.
                if (!settled && seenModifierLine && output.peek(1) === ">") {
                    done();
                }
            };
            const timeout = this.limitReply(() => {
                this.off("text", processText);
                reject(
                    createNamedError(
                        "ScriptCheckTimeoutError",
                        "Script check timed out.",
                    ),
                );
            }, clientTimeout);
            this.on("text", processText);
            this.trySend(`/ss ${script} ${this.loginDetails.instance} raw`);
        });
    }

    showScriptCheckStatus(script: number): Promise<string> {
        return new Promise((resolve, reject) => {
            const output = new OutputProcessor((line) => {
                if (!line.match(rx_ss_check)) return;
                const tokens = line.split(/\s\s+/);
                timeout.clear();
                this.off("text", processText);
                resolve(tokens[tokens.length - 1]);
            });
            const processText = (text: string) => output.accumulate(text);
            const timeout = this.limitReply(() => {
                this.off("text", processText);
                reject(new Error("Script check timed out."));
            }, ssCheckeditTimeout);
            this.on("text", processText);
            this.trySend(`/ss check ${script}`);
        });
    }

    modifyScript(
        script: number | string,
        keepalive?: boolean,
    ): Promise<ScriptProperties> {
        const scriptProperties: Partial<ScriptProperties> = { new: false };
        return new Promise((resolve, reject) => {
            const modifyFailed = (reason: string, errorName?: string) => {
                timeout.clear();
                this.off("text", processText);
                reject(
                    errorName
                        ? createNamedError(errorName, reason)
                        : new Error(reason),
                );
            };
            const output = new OutputProcessor((line: string) => {
                let match: RegExpMatchArray | null;
                if (rx_noverb.test(line)) {
                    return modifyFailed(
                        `Verb '${script}' does not exist.`,
                        "EditorClientMissingVerbError",
                    );
                }
                if (rx_noscript.test(line)) {
                    return modifyFailed(
                        `Script ${script} has not yet been created.`,
                        "EditorClientMissingScriptError",
                    );
                }
                match = line.match(rx_getverb);
                if (match?.groups && Number(match.groups.script) === script) {
                    scriptProperties.verb = match.groups.verb;
                    this.send(`/mv ${match.groups.verb}`, true);
                    return;
                }
                match = line.match(rx_modified);
                if (match && match.groups) {
                    let { year, month, day, hh, mm, ss } = match.groups;
                    let date = new Date(
                        Number(year),
                        monthList.indexOf(month),
                        Number(day),
                        Number(hh),
                        Number(mm),
                        Number(ss),
                    );
                    scriptProperties.lastModifiedDate = date;
                    return;
                }
                match = line.match(rx_details);
                if (match && match.groups) {
                    for (let property in match.groups) {
                        if (match.groups[property]) {
                            scriptProperties[
                                property as keyof ScriptProperties
                            ] = match.groups[property] as any;
                        }
                    }
                    return;
                }
            });
            const timeout = this.limitReply(
                () => modifyFailed("Modification timed out."),
                clientTimeout,
            );
            const processText = async (text: string) => {
                output.accumulate(text);
                let done = false;
                if (output.peek(5) === "001] ") {
                    this.off("text", processText);
                    this.send("");
                    done = true;
                    scriptProperties.new = true;
                } else if (output.peek(4) === "Edt:") {
                    this.off("text", processText);
                    done = true;
                }
                if (done) {
                    timeout.clear();
                    this.editorOpen = true;
                    if (!keepalive) {
                        try {
                            await this.exitModifyScript();
                        } catch (e) {
                            reject(
                                e instanceof Error ? e : new Error(String(e)),
                            );
                            return;
                        }
                    }
                    resolve(scriptProperties as ScriptProperties);
                }
            };
            this.on("text", processText);
            this.trySend(
                `/${typeof script === "number" ? "ms" : "mv"} ${script}`,
            );
        });
    }

    exitModifyScript(): Promise<void> {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.off("text", processText);
                reject(new Error("Modification exit timed out."));
            }, clientTimeout);
            const processText = (text: string) => output.accumulate(text);
            const output = new OutputProcessor((line: string) => {
                if (!line.match(rx_aborted) && !line.match(rx_quest_status)) {
                    return;
                }
                this.off("text", processText);
                clearTimeout(timeout);
                this.editorOpen = false;
                resolve();
            });
            this.on("text", processText);
            this.trySend("Q");
        });
    }

    captureScript(): Promise<string> {
        return new Promise((resolve, reject) => {
            const captureFailed = (reason: string) => {
                clearTimeout(timeout);
                this.off("text", processText);
                reject(new Error(reason));
            };
            const scriptLines: Array<string> = [];
            const output = new OutputProcessor((line: string) =>
                scriptLines.push(line),
            );
            const timeout = setTimeout(
                () => captureFailed("Capture timed out."),
                clientTimeout,
            );
            const processText = async (text: string) => {
                output.accumulate(text);
                if (output.peek(4) === "Edt:") {
                    clearTimeout(timeout);
                    this.off("text", processText);
                    try {
                        await this.exitModifyScript();
                    } catch (e) {
                        reject(e instanceof Error ? e : new Error(String(e)));
                        return;
                    }
                    resolve(scriptLines.join("\r\n"));
                }
            };
            this.on("text", processText);
            this.trySend("P");
        });
    }

    sendScript(
        lines: Array<string>,
        newScript: boolean,
        timeoutMillis = clientTimeout,
    ): Promise<ScriptCompileResults> {
        return new Promise((resolve, reject) => {
            const compileResults: ScriptCompileResults = {
                script: 0,
                path: "",
                bytes: 0,
                maxBytes: 0,
                errors: 0,
                warnings: 0,
                errorList: [],
                status: ScriptCompileStatus.Unknown,
            };
            const sendFailed = (reason: string) => {
                clearTimeout(timeout);
                this.off("text", processText);
                reject(new Error(reason));
            };
            const timeout = setTimeout(
                () => sendFailed("Script upload timed out."),
                timeoutMillis,
            );
            const output = new OutputProcessor((line: string) => {
                let match: RegExpMatchArray | null;
                if (rx_aborted.test(line) || rx_compiled.test(line)) {
                    clearTimeout(timeout);
                    this.off("text", processText);
                    this.editorOpen = false;
                    compileResults.live = rx_compiled.test(line);
                    resolve(compileResults);
                    return;
                }
                // Only once: a later line with these words, such as a compile
                // error that quotes the script, would send the lines again,
                // and by then the editor takes them as commands.
                if (
                    compileResults.status === ScriptCompileStatus.Unknown &&
                    rx_ready.test(line)
                ) {
                    compileResults.status = ScriptCompileStatus.Uploading;
                    lines.forEach((line) => this.send(line));
                    compileResults.status = ScriptCompileStatus.Uploaded;
                    return;
                }
                match = line.match(rx_compiling);
                if (match && match.groups) {
                    compileResults.status = ScriptCompileStatus.Compiling;
                    compileResults.script = Number(match.groups.script);
                    compileResults.path = match.groups.path;
                    return;
                }
                match = line.match(rx_compile_error);
                if (match && match.groups) {
                    const line = Number(match.groups.line);
                    const message = match.groups.message;
                    compileResults.errorList.push({ line, message });
                    return;
                }
                match = line.match(rx_compile_ok);
                if (match && match.groups) {
                    compileResults.status = ScriptCompileStatus.Compiled;
                    compileResults.warnings = Number(match.groups.warnings);
                    compileResults.bytes = Number(
                        match.groups.bytes.replace(/,/g, ""),
                    );
                    compileResults.maxBytes = Number(
                        match.groups.maxBytes.replace(/,/g, ""),
                    );
                    return;
                }
                match = line.match(rx_compile_fail);
                if (match && match.groups) {
                    compileResults.status = ScriptCompileStatus.Failed;
                    compileResults.errors = Number(match.groups.errors);
                    compileResults.warnings = Number(match.groups.warnings);
                    return;
                }
            });
            const processText = async (text: string) => {
                output.accumulate(text);
                if (output.peek(4) === "Edt:") {
                    if (
                        compileResults.status === ScriptCompileStatus.Uploaded
                    ) {
                        this.send("G");
                    } else if (
                        compileResults.status ===
                            ScriptCompileStatus.Compiled ||
                        compileResults.status === ScriptCompileStatus.Failed
                    ) {
                        try {
                            await this.exitModifyScript();
                        } catch (e) {
                            clearTimeout(timeout);
                            this.off("text", processText);
                            reject(
                                e instanceof Error ? e : new Error(String(e)),
                            );
                            return;
                        }
                    }
                    output.flush();
                }
            };
            this.on("text", processText);
            this.trySend(newScript ? this.newLine + "C" : "Z");
        });
    }

    async reconnect(
        abortSignal?: AbortSignal,
        attempt = "again",
    ): Promise<void> {
        // Before the wait, so that a login in a pause fails at once.
        throwIfPaused(this.loginDetails);
        const wait = reloginWait(this.loginDetails);
        if (wait && !abortSignal?.aborted) {
            this.emit("loginWait", wait);
            void this.replyLimit?.pauseDuring(wait);
            // A login that is cancelled meanwhile doesn't sit out the wait.
            await Promise.race(
                abortSignal ? [wait, once(abortSignal, "abort")] : [wait],
            );
            if (this.destroyed) {
                throw createAbortError("Editor client was destroyed.");
            }
        }
        // Before the login is taken, which in a pause is this minute's.
        throwIfAborted(abortSignal, "Editor client login cancelled.");
        takeLogin(this.loginDetails);
        const reason = reloginReason(this.loginDetails);
        const logEnd = logCallStart(
            "login",
            this.loginDetails,
            reason
                ? `${attempt}: ${reason}`
                : "first login since the daemon started",
        );
        try {
            await this.startSession(abortSignal);
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            logEnd(error);
            loginFailed(
                this.loginDetails,
                ["AbortError", "QuickLoginCancelledError"].includes(error.name)
                    ? "the login was cancelled"
                    : "the login failed",
            );
            throw e;
        }
        logEnd();
    }

    private async startSession(abortSignal?: AbortSignal): Promise<void> {
        throwIfAborted(abortSignal, "Editor client login cancelled.");
        const error: any = (e: Error) => {
            error.caught = e;
        };
        const {
            account,
            password,
            instance,
            character,
            requireDevelopment,
            requireLaunch,
        } = this.loginDetails;
        const launch = await EAccessClient.quickLogin(
            account,
            password,
            instance,
            character,
            "storm",
            abortSignal,
        ).catch(error);
        if (error.caught) {
            return Promise.reject(error.caught);
        }
        const { sal } = launch;
        if (requireDevelopment && !launch.loginDetails.development) {
            throw new Error(
                `Refusing to connect: EAccess does not report ${instance} as DEVELOPMENT.`,
            );
        }
        if (
            requireLaunch &&
            launch.loginDetails.development !== requireLaunch.development
        ) {
            throw new Error(
                `Refusing to connect: EAccess reports ${instance} as ${launch.loginDetails.development ? "a" : "no"} DEVELOPMENT game.`,
            );
        }
        const address = `${sal.gamehost}:${sal.gameport}`;
        if (requireLaunch && address !== requireLaunch.address) {
            throw new Error(
                `Refusing to connect: EAccess sends ${instance} to ${address}, not to ${requireLaunch.address}.`,
            );
        }
        this.launched = {
            gamecode: sal.gamecode,
            host: sal.gamehost,
            port: sal.gameport,
        };
        throwIfAborted(abortSignal, "Editor client login cancelled.");
        // Destroyed during the play.net login, e.g. replaced by the task
        // queue: connecting now would log in over its replacement.
        if (this.destroyed) {
            throw createAbortError("Editor client was destroyed.");
        }
        this.interactive = false;
        this.connect(sal);
        try {
            await this.isInteractive(abortSignal);
        } catch (e) {
            // Only the game prompt is an answer: a server that is down can
            // still send "Please wait" and close the connection. A client that
            // was destroyed during its login no longer hears an answer.
            const deliberate =
                this.destroyed && e instanceof EditorClientLoginTimeoutError;
            if (!deliberate) loginUnanswered(this.loginDetails);
            throw e;
        }
        loginAnswered(this.loginDetails);
    }

    async login(
        loginDetails: any,
        abortSignal?: AbortSignal,
        attempt?: string,
    ): Promise<void> {
        this.loginDetails = loginDetails;
        return await this.reconnect(abortSignal, attempt);
    }

    /**
     * Executes the given `command`.
     * @returns game output lines seen between `start` and `end`
     */
    executeCommand(
        command: string,
        {
            captureStart,
            captureEnd,
            abortPattern,
            scriptError,
            timeoutMillis,
            includeStartLine,
            includeEndLine,
        }: {
            captureStart: RegExp;
            captureEnd: RegExp;
            /** If matched before captureStart, resolves immediately with that line. */
            abortPattern?: RegExp;
            /** Rejects with a traceback that ends with `end` and contains `owner`. */
            scriptError?: ScriptErrorPatterns;
            timeoutMillis: number;
            includeStartLine?: boolean;
            includeEndLine?: boolean;
        },
    ): Promise<string[]> {
        const lines: string[] = [];
        const {
            account = "",
            password = "",
            instance = "unknown",
            character = "unknown",
        } = this.loginDetails ?? {};
        const diagnostics = new CommandTimeoutDiagnostics([account, password]);
        const scriptErrors =
            scriptError && new CommandScriptErrorDetector(scriptError);

        return new Promise((resolve, reject) => {
            let seenStart = false;

            // Process game output between `start` and `end`
            const output = new OutputProcessor((line: string) => {
                diagnostics.record(line);
                line = stripGamePrompt(line);
                // Script errors can arrive before or after the start marker
                const report = scriptErrors?.record(line);
                if (report) {
                    this.off("text", processText);
                    timeout.clear();
                    reject(commandScriptError(command, report, { seenStart }));
                    return;
                }
                // Check capture start
                if (!seenStart) {
                    // Check abort pattern before start marker
                    if (abortPattern && line.match(abortPattern)) {
                        this.off("text", processText);
                        timeout.clear();
                        resolve([line]);
                        return;
                    }
                    if (line.match(captureStart)) {
                        seenStart = true;
                        if (includeStartLine) {
                            lines.push(line);
                        }
                    }
                    return;
                }

                // Check capture end
                if (line.match(captureEnd)) {
                    if (includeEndLine) lines.push(line);
                    this.off("text", processText);
                    timeout.clear();
                    resolve(lines);
                    return;
                }

                // Capture line
                lines.push(line);
            });

            // Pipe text to OutputProcessor
            const processText = (text: string) => output.accumulate(text);
            this.on("text", processText);

            // Handle timeout
            const timeout = this.limitReply(() => {
                this.off("text", processText);
                reject(
                    diagnostics.timeoutError({
                        command,
                        worker: `${instance}/${character}`,
                        seenStart,
                        pending: output.peek(),
                    }),
                );
            }, timeoutMillis);

            // Send command
            this.trySend(command);
        });
    }
}

// Matches ANSI escape sequences — CSI (e.g. "\x1b[0m"), OSC (e.g.
// "\x1b]0;title\x07"), and other ECMA-48 escapes (e.g. "\x1b=",
// "\x1b(B") — so they can be stripped before lines reach
// pattern-matching handlers.
const rx_ansi =
    /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-~])/g;

// Game prompts have no newline and can prefix the next command response.
// Keep this out of script downloads and preserve raw timeout diagnostics.
export function stripGamePrompt(line: string): string {
    return line.replace(/^(?:GN?>|>)+/, "");
}

export class OutputProcessor {
    private buffer: string;
    private handler: (text: string) => void;
    constructor(handler: (text: string) => void) {
        this.buffer = "";
        this.handler = handler;
    }
    accumulate(text: string) {
        this.buffer += text;
        let last = -2,
            nl = this.buffer.indexOf("\r\n");
        while (nl > -1) {
            let line = this.buffer.substring(last + 2, nl);
            this.handler(line.replace(rx_ansi, ""));
            last = nl;
            nl = this.buffer.indexOf("\r\n", nl + 2);
        }
        if (last !== -2) {
            this.buffer = this.buffer.substring(last + 2);
        }
    }
    peek(n: number = 0): string {
        return n <= 0
            ? this.buffer
            : this.buffer.substring(this.buffer.length - n, this.buffer.length);
    }
    flush(): string {
        return (this.buffer = "");
    }
}
