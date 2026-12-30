import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** Starts the process of the plugin and talks to it like Conduit does. */
export function startPlugin() {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  const waiting = new Map();
  let nextId = 1;
  let output = "";
  child.stderr.on("data", (chunk) => (output += chunk));
  createInterface({ input: child.stdout }).on("line", (line) => {
    output += line;
    const { id, result, error } = JSON.parse(line);
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error.message));
    else resolve(result);
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  return {
    child,
    /** Everything the process ever wrote. */
    output: () => output,
    call(method, params, signal) {
      const id = nextId++;
      signal?.addEventListener("abort", () => send({ method: "$/cancel", params: { id } }));
      send({ id, method, params });
      return new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
    },
    open(name, access, fields) {
      return this.call("connections.open", { id: `id-${name}`, name, access, fields });
    },
    /** Stops every call that did not end yet. */
    cancelAll() {
      for (const id of waiting.keys()) send({ method: "$/cancel", params: { id } });
    },
    async stop() {
      child.stdin.end();
      if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
    },
  };
}

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
