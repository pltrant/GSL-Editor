// Preloaded into a spawned daemon or CLI: answers the play.net login
// in-process with Dev's real address, and sends the game connection to
// FAKE_GAME_PORT instead, so no test reaches a live server. FAKE_GAME_TYPE
// replaces DEVELOPMENT in the N reply.
import * as net from "net";
import tls = require("tls");

import { fakePlayNetConnect, GAME_KEY } from "./fakePlayNet";

const { FAKE_GAME_PORT, FAKE_GAME_TYPE = "DEVELOPMENT" } = process.env;
const playNetConnect = fakePlayNetConnect({
    N: [`N\t${FAKE_GAME_TYPE}\n`],
    L: [
        `L\tOK\tGAMEHOST=storm.gs4.game.play.net\tGAMEPORT=10424\tKEY=${GAME_KEY}\n`,
    ],
});

const connect = net.Socket.prototype.connect as (...args: any[]) => net.Socket;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
    // net.connect() wraps the options in an array.
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (options?.host) {
        options.host = "127.0.0.1";
        options.port = Number(FAKE_GAME_PORT);
    } else if (!options?.path) {
        // Neither the game nor the daemon's own socket
        throw new Error("Unexpected connection");
    }
    return connect.apply(this, args);
} as any;

(tls as any).connect = (...args: unknown[]) => {
    console.error("fake play.net connect");
    return playNetConnect(...args);
};
