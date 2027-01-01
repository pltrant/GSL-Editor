import { EventEmitter } from "events";
import { Socket } from "net";

const NO_BUFFERING = 0;
const LINE_BUFFERING = 1;

const DEFAULT_BUFFER_SIZE = 8192;
// DR Prime embeds the GAME mode tag at the start of its settings XML line,
// while other instances may send the tag on a line by itself.
const rx_connection_mode = /<mode\s+id=(["'])(?<mode>GAME|CMGR)\1\s*\/>/;

export enum ServerConnectionMode {
    None,
    Unbuffered,
    LineBuffered,
}

export enum ServerConnectionState {
    Initialized,
    Connecting,
    Connected,
    Closed,
    Error,
}

export interface ServerConnectionOptions {
    debug?: boolean;
    console?: { log: (...args: any) => void };
    mode?: ServerConnectionMode;
    key: string;
    host: string;
    port: number;
}

export class ServerConnection extends EventEmitter {
    /** How long close() waits for the server to close the socket before destroying it. */
    static closeGraceMillis: number = 2_000;

    private socket: Socket;
    /** Resolves once the socket has closed, errored, or been destroyed. */
    readonly closed: Promise<void>;
    private resolveClosed!: () => void;

    private debug: boolean;
    private console: { log: (...args: any) => void };

    private key: string;
    private host: string;
    private port: number;

    private connectionMode: ServerConnectionMode;
    private gameMode: ServerConnectionMode;

    private writeBuffer: string;
    private receiveBuffer: string;

    // private lineBuffer: Array<string>

    private bufferSize: number;
    private bufferStart: number;
    private bufferLength: number;
    private buffer: Buffer;

    state: ServerConnectionState;

    constructor(options: any) {
        super();

        this.state = ServerConnectionState.Initialized;

        this.socket = new Socket();
        this.closed = new Promise((resolve) => (this.resolveClosed = resolve));

        this.debug = options.debug === true ? true : false;
        this.console = options.console || global.console;

        this.key = options.key;

        this.host = options.host;
        this.port = options.port;

        this.connectionMode = ServerConnectionMode.None;
        this.gameMode = options.mode ?? ServerConnectionMode.Unbuffered;

        this.writeBuffer = "";
        this.receiveBuffer = "";

        // this.lineBuffer = []

        this.bufferSize = DEFAULT_BUFFER_SIZE;
        this.bufferStart = 0;
        this.bufferLength = 0;

        this.buffer = Buffer.alloc(DEFAULT_BUFFER_SIZE);
    }

    /* public api */

    connect() {
        if (this.state !== ServerConnectionState.Initialized) {
            return;
        }
        if (this.debug === true) {
            this.console.log(
                "Connection#connect",
                JSON.stringify({ host: this.host, port: this.port }),
            );
        }
        if (this.key === null) {
            throw new Error("Cannot connect with null key.");
        }

        this.socket.once("connect", () => {
            this.state = ServerConnectionState.Connected;
            // Not send(), which logs what it writes.
            this.socket.write(this.key + "\n");
            this.emit("connect");
        });

        this.socket.on("error", (error: Error) => void this.socketError(error));
        this.socket.on("close", () => void this.socketClose());
        this.socket.on("data", (data: Buffer) => void this.socketData(data));
        this.socket.on("end", () => void this.socketEnd());

        let { host, port } = this,
            options = { host, port };
        this.socket.connect(options);

        this.state = ServerConnectionState.Connecting;
    }

    send(data: string) {
        if (this.debug === true) {
            this.console.log("Connection#send", JSON.stringify(data));
        }
        if (this.state === ServerConnectionState.Connected) {
            if (this.socket.writable === true) {
                if (this.writeBuffer.length > 0) {
                    this.socket.write(this.writeBuffer);
                    this.writeBuffer = "";
                }
                this.socket.write(data);
            } else {
                this.writeBuffer += data;
            }
        } else {
            this.writeBuffer += data;
        }
    }

    /** Resolves once the socket is closed. */
    close(quit?: string): Promise<void> {
        if (this.state === ServerConnectionState.Closed) {
            return this.closed;
        }
        if (typeof quit === "string") {
            this.send(quit);
        }
        if (this.debug === true) {
            this.console.log("Connection#close");
        }
        this.socketEnd();
        // Ending only half-closes the socket. If the server never closes its
        // side, the connection (and game session) would stay open, so force it.
        setTimeout(() => {
            this.socket.destroy();
            this.resolveClosed();
        }, ServerConnection.closeGraceMillis).unref();
        return this.closed;
    }

    /** Closes the socket at once, writing nothing first. */
    drop(): void {
        this.socket.destroy();
    }

    /* private */

    private bufferText(text: string) {
        this.receiveBuffer += text;
    }

    private processBuffer(newLine: string) {
        let eol = this.receiveBuffer.indexOf(newLine, 0),
            last = newLine.length * -1;
        while (eol > -1) {
            let line = this.receiveBuffer.substring(last + newLine.length, eol);
            // this.lineBuffer.push(line)
            this.processLine(line);
            last = eol;
            eol = this.receiveBuffer.indexOf(newLine, last + newLine.length);
        }
        if (last > -1) {
            this.receiveBuffer = this.receiveBuffer.substring(
                last + newLine.length,
            );
        }
    }

    // private processLines () {
    //     const lines = this.lineBuffer
    //     while (lines.length > 0) {
    //         const line = lines.shift()!
    //         this.processLine(line)
    //     }
    // }

    private processLine(line: string) {
        const mode = line.match(rx_connection_mode)?.groups?.mode;
        if (mode === "GAME") {
            this.setConnectionMode(this.gameMode);
        } else if (mode === "CMGR") {
            this.setConnectionMode(ServerConnectionMode.Unbuffered);
        } else {
            this.emit("line", line);
        }
    }

    private setConnectionMode(mode: ServerConnectionMode) {
        if (this.debug === true) {
            this.console.log("Connection#setConnectionMode()", mode.toString());
        }
        this.emit("mode", mode);
        this.connectionMode = mode;
    }

    /* socket handlers and helpers */

    private socketCleanup() {
        if (this.debug === true) {
            this.console.log("Connection#socketCleanup()");
        }
        this.socket.removeAllListeners("error");
        this.socket.removeAllListeners("close");
        this.socket.removeAllListeners("data");
        this.socket.removeAllListeners("end");
        // A late error on a dead socket must not become an uncaught exception.
        this.socket.on("error", () => {});
    }
    private socketError(error: Error) {
        if (this.debug === true) {
            this.console.log("Connection#socketError()", error);
        }
        this.socketCleanup();
        this.socket.destroy();
        this.state = ServerConnectionState.Error;
        this.resolveClosed();
        if (this.listenerCount("error") > 0) {
            this.emit("error", error);
        }
    }
    private socketClose() {
        if (this.debug === true) {
            this.console.log("Connection#socketClose()");
        }
        this.socketCleanup();
        this.state = ServerConnectionState.Closed;
        this.resolveClosed();
        this.emit("close");
    }
    private socketData(data: Buffer) {
        let text: string = data.toString("ascii");
        if (this.debug === true) {
            this.console.log("Connection#socketData", JSON.stringify(text));
        }
        switch (this.connectionMode) {
            case ServerConnectionMode.None:
                this.bufferText(text);
                this.processBuffer("\n");
                // this.processLines()
                break;
            case ServerConnectionMode.LineBuffered:
                this.bufferText(text);
                this.processBuffer("\r\n");
                // this.processLines()
                break;
            case ServerConnectionMode.Unbuffered:
                this.emit("text", text);
                break;
        }
    }
    private socketEnd() {
        if (this.debug === true) {
            this.console.log("Connection#socketEnd()");
        }
        if (this.socket.writable === true) {
            this.socket.end();
        }
    }
}
