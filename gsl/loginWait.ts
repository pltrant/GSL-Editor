import { Login } from "./callLog";

/**
 * Keeps a character off a server for 5 seconds after its connection there has
 * closed, whoever closed it, and remembers why it closed. The server kicks a
 * session it still holds when the same character logs in again.
 */
const RELOGIN_WAIT_MILLIS = 5_000;

type LastSession = {
    /** Why its next login is needed */
    reason: string;
    /** Until the next login is allowed; undefined once it is */
    wait?: Promise<void>;
};
const lastSessions = new Map<string, LastSession>();

const keyOf = ({ instance, character }: Login) =>
    JSON.stringify([instance, character].map((s) => s.trim().toLowerCase()));

/** @param closed resolves once the socket has closed */
export function connectionEnded(
    login: Login,
    reason: string,
    closed: Promise<void>,
): void {
    const session: LastSession = { reason };
    session.wait = closed
        .then(
            () =>
                new Promise<void>((resolve) => {
                    setTimeout(resolve, RELOGIN_WAIT_MILLIS);
                }),
        )
        .then(() => {
            session.wait = undefined;
        });
    lastSessions.set(keyOf(login), session);
}

/** Starts no wait: a login can fail before it has a game connection. */
export function loginFailed(login: Login, reason: string): void {
    const session = lastSessions.get(keyOf(login));
    if (session) session.reason = reason;
    else lastSessions.set(keyOf(login), { reason });
}

/** Resolves when this character may log in; undefined if it may now. */
export function reloginWait(login: Login): Promise<void> | undefined {
    return lastSessions.get(keyOf(login))?.wait;
}

/** Why this character has to log in again; undefined for its first login. */
export function reloginReason(login: Login): string | undefined {
    return lastSessions.get(keyOf(login))?.reason;
}
