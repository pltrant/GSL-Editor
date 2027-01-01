import { logCallStart, Login } from "./callLog";

/**
 * Pauses the logins to a game server that doesn't answer them. After three
 * unanswered logins in a row, whichever characters made them, that server
 * gets one login a minute until it answers one. Servers are told apart by
 * game code, as those of one game share a host.
 */
const UNANSWERED_LOGINS = 3;
const RETRY_MILLIS = 60_000;

type Silence = {
    logins: number;
    since: number;
    pause?: { nextLoginAt: number; logEnd: () => void };
};
const silences = new Map<string, Silence>();

const serverOf = ({ instance }: Login) => instance.trim().toUpperCase();

/**
 * Thrown instead of a login, so nothing has reached the game. Callers take
 * "timed out" in the text as a sign that the server gave no answer.
 */
export class ServerNotAnsweringError extends Error {
    constructor(server: string, since: number, nextLoginAt: number) {
        const time = {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
            timeZoneName: "short",
        } as const;
        const from = new Date(since).toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            ...time,
        });
        const next = new Date(nextLoginAt).toLocaleTimeString("en-US", time);
        super(
            `The ${server} game server isn't answering: logins have timed out since ${from}. The next login is possible at ${next}.`,
        );
        this.name = "ServerNotAnsweringError";
    }
}

export function isPaused(login: Login): boolean {
    const pause = silences.get(serverOf(login))?.pause;
    return pause !== undefined && Date.now() < pause.nextLoginAt;
}

export function throwIfPaused(login: Login): void {
    const server = serverOf(login);
    const silence = silences.get(server);
    if (silence?.pause && isPaused(login)) {
        throw new ServerNotAnsweringError(
            server,
            silence.since,
            silence.pause.nextLoginAt,
        );
    }
}

/** Called right before a login. In a pause, it takes this minute's login. */
export function takeLogin(login: Login): void {
    throwIfPaused(login);
    const pause = silences.get(serverOf(login))?.pause;
    if (pause) pause.nextLoginAt = Date.now() + RETRY_MILLIS;
}

export function loginAnswered(login: Login): void {
    const server = serverOf(login);
    silences.get(server)?.pause?.logEnd();
    silences.delete(server);
}

export function loginUnanswered(login: Login): void {
    const server = serverOf(login);
    const silence = silences.get(server) ?? { logins: 0, since: Date.now() };
    silences.set(server, silence);
    silence.logins++;
    if (silence.pause || silence.logins < UNANSWERED_LOGINS) return;
    silence.pause = {
        nextLoginAt: Date.now() + RETRY_MILLIS,
        logEnd: logCallStart(
            "login pause",
            login,
            `after ${UNANSWERED_LOGINS} logins without an answer`,
        ),
    };
}
