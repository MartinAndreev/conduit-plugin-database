import { readFileSync } from "node:fs";

export const CONNECT_MS = 10_000;
/** The server stops a query by itself after this time, also when this process is gone. */
export const SERVER_LIMIT_MS = 310_000;
/** A single batch of an answer may not be bigger. */
export const MAX_BYTES = 64_000_000;
export const TOO_BIG = "The answer is too big. Select fewer columns or shorter values.";

/** Runs `work` and asks the server to stop it when `signal` aborts. The connection is cut when that does not help. */
export async function stoppable(signal, { cancel, destroy }, work) {
  let cutting;
  const stop = () => {
    cutting = setTimeout(destroy, 3000);
    cancel().catch(destroy);
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", stop);
  try {
    const result = await work();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(cutting);
  }
}

/** The settings of `node:tls`, or false for a connection without encryption. */
export function tls(fields) {
  const mode = !fields.tls || fields.tls === "auto" ? (isThisComputer(fields.host) ? "disable" : "verify") : fields.tls;
  if (mode === "disable") return false;
  if (mode === "require") return { rejectUnauthorized: false };
  if (mode !== "verify") throw new Error("The connection has an unknown setting for TLS");
  return { rejectUnauthorized: true, ca: fields.ca_file ? certificate(fields.ca_file) : undefined };
}

export const isThisComputer = (host) => host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("/");

function certificate(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error("The file with the CA certificate cannot be read");
  }
}

const NOT_TRUSTED = "The certificate of the server is not trusted. Add the file with its CA certificate";

export const WRONG_PASSWORD = "The user or the password is wrong";
export const NO_DATABASE = "There is no such database on the server";
export const NO_TLS = "The server has no encryption (TLS). Change the connection if you trust the network";

const PROBLEMS = {
  ECONNREFUSED: "The server does not accept connections at this address and port",
  ECONNRESET: "The server closed the connection",
  ENOTFOUND: "There is no server with this name",
  EHOSTUNREACH: "The server cannot be reached",
  ETIMEDOUT: "The server does not answer",
  CERT_HAS_EXPIRED: "The certificate of the server has expired",
  ERR_TLS_CERT_ALTNAME_INVALID: "The certificate belongs to a server with another name",
  DEPTH_ZERO_SELF_SIGNED_CERT: NOT_TRUSTED,
  SELF_SIGNED_CERT_IN_CHAIN: NOT_TRUSTED,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: NOT_TRUSTED,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: NOT_TRUSTED,
};

/** The text of the original error can have the address and the user in it, so only known problems get a text. */
export const connectProblem = (code, more = {}) => more[code] ?? PROBLEMS[code] ?? `Could not connect${code ? ` (${code})` : ""}`;
