import net from "node:net";
import tls from "node:tls";
import { CONNECT_MS, MAX_BYTES, TOO_BIG } from "./network.mjs";

/** An answer of Redis that says what is wrong. `code` is its first word, like NOPERM. */
export class RedisError extends Error {
  constructor(text) {
    super(text);
    this.code = text.split(" ", 1)[0];
  }
}

/**
 * A connection that speaks RESP2, the protocol of Redis. Commands go as a list of texts with their length, so nothing in
 * a value can become another command. Texts come back as Buffers, because Redis takes any bytes, and numbers as BigInt.
 */
export class RedisClient {
  #waiting = [];
  #chunks = [];
  #size = 0;
  /** How many bytes the next try to read an answer needs, so that a big one is not read again with every chunk. */
  #needed = 0;
  #problem = null;

  constructor(socket) {
    this.socket = socket;
    socket.setNoDelay(true);
    socket.on("data", (chunk) => this.#receive(chunk));
    socket.on("error", (error) => this.#fail(error));
    socket.on("close", () => this.#fail(Object.assign(new Error("The server closed the connection"), { code: "ECONNRESET" })));
  }

  /** Resolves with the connection when the server can be reached. `security` are settings of `node:tls` or false. */
  static connect({ host, port }, security, signal) {
    return new Promise((resolve, reject) => {
      const servername = net.isIP(host) ? undefined : host;
      const socket = security ? tls.connect({ host, port, servername, ...security }) : net.connect({ host, port });
      const end = (settle, value) => {
        socket.setTimeout(0);
        signal.removeEventListener("abort", stop);
        socket.off("error", failed);
        settle(value);
      };
      const failed = (error) => {
        socket.on("error", () => {});
        socket.destroy();
        end(reject, error);
      };
      const stop = () => failed(signal.reason);
      signal.addEventListener("abort", stop);
      // Without TLS the server waits for the rest of a command, and never answers the greeting.
      socket.setTimeout(CONNECT_MS, () => failed(Object.assign(new Error("timeout"), { code: security && !socket.connecting ? "NOTLSANSWER" : "ETIMEDOUT" })));
      socket.on("error", failed);
      socket.once(security ? "secureConnect" : "connect", () => end(resolve, new RedisClient(socket)));
    });
  }

  call(...words) {
    return new Promise((resolve, reject) => {
      if (this.#problem) return reject(this.#problem);
      this.#waiting.push({ resolve, reject });
      const parts = [Buffer.from(`*${words.length}\r\n`)];
      for (const word of words) {
        const bytes = Buffer.isBuffer(word) ? word : Buffer.from(String(word));
        parts.push(Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from("\r\n"));
      }
      this.socket.write(Buffer.concat(parts));
    });
  }

  destroy() {
    this.#fail(new Error("The connection is closed"));
  }

  #fail(error) {
    this.#problem ??= error;
    this.#chunks = [];
    this.socket.destroy();
    for (const { reject } of this.#waiting.splice(0)) reject(this.#problem);
  }

  #receive(chunk) {
    if (this.#problem) return;
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    if (this.#size > MAX_BYTES) return this.#fail(new Error(TOO_BIG));
    if (this.#size < this.#needed) return;
    let data = Buffer.concat(this.#chunks);
    try {
      while (data.length && this.#waiting.length) {
        const reader = new Reader(data);
        const answer = reader.read();
        data = data.subarray(reader.at);
        const { resolve, reject } = this.#waiting.shift();
        if (answer instanceof RedisError) reject(answer);
        else resolve(answer);
      }
      this.#needed = 0;
    } catch (error) {
      if (!(error instanceof Incomplete)) return this.#fail(error);
      this.#needed = error.needed;
    }
    this.#chunks = [data];
    this.#size = data.length;
  }
}

class Incomplete extends Error {
  constructor(needed) {
    super("incomplete");
    this.needed = needed;
  }
}

const MAX_DEPTH = 32;

class Reader {
  at = 0;

  constructor(data) {
    this.data = data;
  }

  read(depth = 0) {
    const line = this.#line();
    const rest = line.subarray(1).toString();
    switch (String.fromCharCode(line[0])) {
      case "+":
        return Buffer.from(rest);
      case "-":
        return new RedisError(rest);
      case ":":
        return BigInt(rest);
      case "$":
        return this.#bytes(this.#length(rest));
      case "*": {
        const count = this.#length(rest);
        if (count < 0) return null;
        if (depth >= MAX_DEPTH) throw new Error(NOT_REDIS);
        const list = [];
        for (let i = 0; i < count; i++) list.push(this.read(depth + 1));
        return list;
      }
      default:
        throw new Error(NOT_REDIS);
    }
  }

  #line() {
    const end = this.data.indexOf("\r\n", this.at);
    if (end < 0) throw new Incomplete(this.data.length + 1);
    if (end === this.at) throw new Error(NOT_REDIS);
    const line = this.data.subarray(this.at, end);
    this.at = end + 2;
    return line;
  }

  #length(text) {
    if (!/^(-1|\d{1,10})$/.test(text)) throw new Error(NOT_REDIS);
    return Number(text);
  }

  #bytes(length) {
    if (length < 0) return null;
    if (length > MAX_BYTES) throw new Error(TOO_BIG);
    const end = this.at + length + 2;
    if (this.data.length < end) throw new Incomplete(end);
    const bytes = this.data.subarray(this.at, end - 2);
    this.at = end;
    return bytes;
  }
}

const NOT_REDIS = "The answer is not from a Redis server";
