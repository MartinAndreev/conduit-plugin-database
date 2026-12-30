import { fork } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * Every call runs in a process of its own. SQLite works without a pause until it has an answer, so a query can be
 * stopped only from outside, and a worker thread does not end while SQLite works.
 */
const run = (method) => async (fields, params, limits, signal) => {
  const file = path(fields);
  try {
    return await ask({ method, file, params, limits }, signal);
  } catch (error) {
    // A stopped change can leave a journal, and SQLite can undo it only when it opens the file for writing.
    if (["write", "save"].includes(method) && signal.aborted) await ask({ method: "recover", file }, AbortSignal.timeout(10_000)).catch(() => {});
    throw error;
  }
};

export const tables = run("tables");
export const describe = run("describe");
export const objects = run("objects");
export const schema = run("schema");
export const rows = run("rows");
export const cell = run("cell");
export const preview = run("preview");
export const save = run("save");
export const read = run("read");
export const write = run("write");

function ask(request, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = fork(new URL("sqlite-query.mjs", import.meta.url), {
      execArgv: ["--disable-warning=ExperimentalWarning", "--max-old-space-size=512"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const stop = () => child.kill("SIGKILL");
    signal.addEventListener("abort", stop);
    let answer = { error: "SQLite ended without an answer. The query may need too much memory." };
    child.on("message", (message) => (answer = message));
    child.on("error", reject);
    child.on("close", () => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(signal.reason);
      else if (answer.error) reject(new Error(answer.error));
      else resolve(answer.result);
    });
    child.send(request);
  });
}

function path({ file }) {
  if (!file) throw new Error("The connection has no file. Change it in Settings → Plugins.");
  const full = file.startsWith("~/") ? join(homedir(), file.slice(2)) : file;
  if (!isAbsolute(full)) throw new Error("The connection needs the full path of the file");
  // SQLite would make an empty database in place of a missing file.
  if (!statSync(full, { throwIfNoEntry: false })?.isFile()) throw new Error("The file of this connection does not exist");
  return full;
}
