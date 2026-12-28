import * as fs from "fs";
import * as path from "path";
import { Duplex } from "stream";

/** Every login key the fake sends contains "secret-". */
export const HASH_KEY = "secret-hash-key-0123456789abcdef";
export const ACCOUNT_KEY = "secret-account-key";
export const GAME_KEY = "secret-game-key";

/** Replies by command letter; one reply can come in parts */
export type FakeReplies = Record<string, string[]>;

// The client checks the server's pinned public key.
const [, pubkey] = /const PUBKEY =\s*"([0-9a-f]+)"/.exec(
    fs.readFileSync(
        path.resolve(__dirname, "../../gsl/eaccessClient.ts"),
        "utf8",
    ),
)!;

/** Stands in for `tls.connect` and answers the play.net login in-process. */
export const fakePlayNetConnect =
    (overrides: FakeReplies = {}) =>
    (...args: unknown[]) => {
        const replies: FakeReplies = {
            K: [HASH_KEY],
            A: [`A\tTEST\tKEY\t${ACCOUNT_KEY}\towner\n`],
            M: ["M\tGS4D\tGemStone IV Development\n"],
            F: ["F\tNORMAL\n"],
            G: ["G\tGemStone IV Development\t0\n"],
            N: ["N\tDEVELOPMENT\n"],
            C: ["C\t1\t1\t0\t0\tW_TEST_000\tTestChar\n"],
            L: [`L\tOK\tGAMEHOST=127.0.0.1\tGAMEPORT=1\tKEY=${GAME_KEY}\n`],
            ...overrides,
        };
        const socket = new Duplex({
            read() {},
            write(chunk, _encoding, callback) {
                const reply = replies[chunk.toString()[0]];
                if (!reply) {
                    throw new Error(`Unexpected play.net command: ${chunk}`);
                }
                reply.forEach((part) => socket.push(part));
                callback();
            },
        });
        Object.assign(socket, {
            getPeerCertificate: () => ({ pubkey: Buffer.from(pubkey, "hex") }),
        });
        const onSecureConnect = args.find((arg) => typeof arg === "function");
        process.nextTick(onSecureConnect as () => void);
        return socket;
    };
