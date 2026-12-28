// Preloaded into a spawned daemon or CLI: answers the play.net login
// in-process with Dev's real address, and sends the game connection to
// FAKE_GAME_PORT instead, so no test reaches a live server. FAKE_GAME_TYPE
// replaces DEVELOPMENT in the N reply.
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import tls = require("tls");
import { Duplex } from "stream";

// The client checks the server's pinned public key.
const [, pubkey] = /const PUBKEY =\s*"([0-9a-f]+)"/.exec(
    fs.readFileSync(
        path.resolve(__dirname, "../../gsl/eaccessClient.ts"),
        "utf8",
    ),
)!;

function reply(command: string): string {
    switch (command[0]) {
        case "K":
            return "hashhashhashhashhashhashhashhash";
        case "A":
            return "A\tTEST\tKEY\tkey\towner\n";
        case "M":
            return "M\tGS4D\tGemStone IV Development\n";
        case "F":
            return "F\tNORMAL\n";
        case "G":
            return "G\tGemStone IV Development\t0\n";
        case "N":
            return `N\t${process.env.FAKE_GAME_TYPE ?? "DEVELOPMENT"}\n`;
        case "C":
            return "C\t1\t1\t0\t0\tW_TEST_000\tTestChar\n";
        case "L":
            return "L\tOK\tGAMEHOST=storm.gs4.game.play.net\tGAMEPORT=10424\tKEY=key\n";
        default:
            throw new Error(`Unexpected play.net command: ${command}`);
    }
}

const connect = net.Socket.prototype.connect as (...args: any[]) => net.Socket;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
    // net.connect() wraps the options in an array.
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (options?.host) {
        options.host = "127.0.0.1";
        options.port = Number(process.env.FAKE_GAME_PORT);
    } else if (!options?.path) {
        // Neither the game nor the daemon's own socket
        throw new Error("Unexpected connection");
    }
    return connect.apply(this, args);
} as any;

(tls as any).connect = (...args: unknown[]) => {
    console.error("fake play.net connect");
    const socket = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
            socket.push(reply(chunk.toString()));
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
