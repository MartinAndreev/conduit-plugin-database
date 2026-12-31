import { createInterface } from "node:readline";
import { describeKinds, driverOf } from "./databases/kinds.mjs";
import { closeIdle, forget, forgetAll } from "./databases/pool.mjs";

const MAX_ANSWER_BYTES = 4_000_000;
const BROWSE_MS = 60_000;
const QUERY_MS = 300_000;

/** A panel of Conduit takes up to 2 MB. */
const PANEL = { rows: 500, cells: 15000, chars: 300, bytes: 1_000_000, tables: 1000, statement: 20_000 };
const PANEL_PAGE = { ...PANEL, rows: 100 };
/** A diagram shows up to 200 tables. The names for completion need less room for each table, so there can be more of them. */
const DIAGRAM = { ...PANEL, tables: 200, columns: 60 };
const NAMES = { ...PANEL, tables: 400, columns: 60 };
const AGENT = { rows: 100, cells: 4000, chars: 200, bytes: 30_000, tables: 200 };

const connections = new Map();
/** Calls that did not end yet, by the id of the request. */
const running = new Map();

const methods = {
  "health.ping": () => ({ ok: true }),
  "connections.open": (connection) => {
    forget(connections.get(connection.id)?.fields);
    connections.set(connection.id, connection);
    return {};
  },
  "connections.close": ({ id }) => {
    forget(connections.get(id)?.fields);
    connections.delete(id);
    return {};
  },
  "databases.kinds": describeKinds,
  "databases.list": () => [...connections.values()].map(({ id, name, fields, access }) => ({ id, name, kind: fields.kind, access })),

  "tables.list": (params, signal) => call("tables", params, PANEL, BROWSE_MS, signal),
  "tables.describe": (params, signal) => call("describe", params, PANEL, BROWSE_MS, signal),
  "tables.rows": (params, signal) => call("rows", params, PANEL_PAGE, BROWSE_MS, signal),
  "tables.cell": (params, signal) => call("cell", params, PANEL, BROWSE_MS, signal),
  "schemas.objects": (params, signal) => call("objects", params, PANEL, BROWSE_MS, signal),
  "schemas.diagram": (params, signal) => call("schema", params, DIAGRAM, BROWSE_MS, signal),
  "schemas.names": (params, signal) => call("schema", { ...params, schema: undefined }, NAMES, BROWSE_MS, signal),
  "changes.preview": (params, signal) => call("preview", params, PANEL, BROWSE_MS, signal),
  "changes.save": (params, signal) => call("save", params, PANEL, QUERY_MS, signal),
  "sql.read": (params, signal) => call("read", params, PANEL, QUERY_MS, signal),
  "sql.write": (params, signal) => call("write", params, PANEL, QUERY_MS, signal),

  "agent.tables": (params, signal) => call("tables", params, AGENT, BROWSE_MS, signal),
  "agent.describe": (params, signal) => call("describe", params, { ...PANEL, statement: 4000 }, BROWSE_MS, signal),
  "agent.read": (params, signal) => call("read", params, AGENT, BROWSE_MS, signal),
  "agent.write": (params, signal) => call("write", params, AGENT, QUERY_MS, signal),
};

const WRITING = ["write", "save"];

async function call(action, params, limits, ms, stopped) {
  const { name, fields, access } = find(params.connection);
  if (WRITING.includes(action) && access !== "write") {
    throw new Error(`“${name}” is only for reading. The user can allow changes in Settings → Plugins → Database.`);
  }
  if (["read", "write"].includes(action) && !String(params.sql ?? "").trim()) throw new Error("There is no SQL or command to run");
  const driver = await driverOf(fields.kind);
  if (!driver[action]) throw new Error("This kind of database cannot do that");
  const timeout = AbortSignal.timeout(ms);
  if (action === "write") closeIdle();
  try {
    return await driver[action](fields, params, limits, AbortSignal.any([stopped, timeout]));
  } catch (error) {
    if (stopped.aborted) throw new Error("Stopped");
    if (timeout.aborted) throw new Error(`Stopped, because it took longer than ${ms / 1000} seconds`);
    throw error;
  }
}

/** Agents know a connection by its name, which is also easier to read when the user has to agree. */
function find(nameOrId) {
  if (connections.has(nameOrId)) return connections.get(nameOrId);
  const found = [...connections.values()].filter(({ name }) => name === nameOrId);
  if (found.length > 1) throw new Error(`There are ${found.length} connections with the name “${nameOrId}”. Use the id.`);
  if (!found.length) throw new Error(`There is no connection “${nameOrId}”`);
  return found[0];
}

async function answer({ id, method, params }) {
  const stop = new AbortController();
  running.set(id, stop);
  let reply;
  try {
    if (!Object.hasOwn(methods, method)) throw new Error(`unknown method ${method}`);
    reply = { result: await methods[method](params ?? {}, stop.signal) };
  } catch (error) {
    reply = { error: { code: -32000, message: error.message } };
  }
  running.delete(id);
  let line = JSON.stringify({ jsonrpc: "2.0", id, ...reply });
  if (Buffer.byteLength(line) > MAX_ANSWER_BYTES) {
    line = JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "The answer is too big" } });
  }
  process.stdout.write(`${line}\n`);
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const request = JSON.parse(line);
  if (request.method === "$/cancel") running.get(request.params?.id)?.abort();
  else if (request.id !== undefined) answer(request);
}

// Conduit has gone. The queries that still run have to stop too, and the process ends after the last one.
for (const stop of running.values()) stop.abort();
forgetAll();
