import { readFileSync } from "node:fs";
import { Page, quote } from "./page.mjs";
import pg from "./vendor/pg.cjs";

const CONNECT_MS = 10_000;
/** The server stops a query by itself after this time, also when this process is gone. */
const SERVER_LIMIT_MS = 310_000;
/** Enough rows for a page are read when they weigh this much, whatever the limit of rows is. */
const READ_BYTES = 4_000_000;
/** A single batch may not be bigger. */
const MAX_BYTES = 64_000_000;

const BOOL = 16;
/** Values stay as PostgreSQL writes them, so that big numbers and dates lose nothing. */
const types = {
  getTypeParser: (oid) => (oid === BOOL ? (value) => (value === "t" ? "true" : "false") : (value) => value),
};

export async function read(fields, { sql, explain }, limits, signal) {
  return session(fields, signal, async (client) => {
    await beginReadOnly(client);
    return explain ? plan(client, sql, limits) : select(client, sql, [], limits);
  });
}

export async function write(fields, { sql }, limits, signal) {
  return session(fields, signal, async (client) => {
    const command = client.query(new Command(sql, [], { rowMode: "array", types }));
    const page = new Page(limits);
    let result;
    try {
      await fetchInto(page, client, async (count) => {
        result = await nextRows(command, count);
        return result.rows;
      });
    } catch (error) {
      throw explainError(error, "");
    }
    // Without this the server would undo a command whose rows were not all read.
    await command.close();
    const columns = result.fields.map((field) => field.name);
    return page.answer(columns, { command: result.command, changed: columns.length ? null : result.rowCount });
  });
}

export async function tables(fields, { filter = "" }, limits, signal) {
  return session(fields, signal, async (client) => {
    await beginReadOnly(client);
    const found = await rowsOf(
      client,
      `SELECT n.nspname AS schema, c.relname AS name, CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END AS kind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
         AND position(lower($1) IN lower(c.relname)) > 0
       ORDER BY 1, 2 LIMIT $2`,
      [filter, limits.tables + 1],
    );
    return { tables: found.slice(0, limits.tables), more: found.length > limits.tables };
  });
}

export async function describe(fields, { schema = null, table }, limits, signal) {
  return session(fields, signal, async (client) => {
    await beginReadOnly(client);
    const { oid } = await findTable(client, schema, table);
    const cut = (text) => `left(${text}, ${limits.chars})`;
    return {
      columns: (
        await rowsOf(
          client,
          `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
             ${cut("pg_get_expr(d.adbin, d.adrelid)")} AS default
           FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
          [oid],
        )
      ).map((column) => ({ ...column, nullable: column.nullable === "true" })),
      keys: await rowsOf(
        client,
        `SELECT conname AS name, ${cut("pg_get_constraintdef(oid)")} AS definition
         FROM pg_constraint WHERE conrelid = $1 AND contype IN ('p', 'u', 'f', 'c', 'x')
         ORDER BY position(contype::text IN 'pufcx'), conname`,
        [oid],
      ),
      indexes: await rowsOf(
        client,
        `SELECT c.relname AS name, ${cut("pg_get_indexdef(i.indexrelid)")} AS definition
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = $1 ORDER BY 1`,
        [oid],
      ),
    };
  });
}

export async function rows(fields, { schema = null, table, offset = 0, sort }, limits, signal) {
  return session(fields, signal, async (client) => {
    await beginReadOnly(client);
    const found = await findTable(client, schema, table);
    const columns = await rowsOf(
      client,
      `SELECT a.attname AS name, array_position(i.indkey::int2[], a.attnum) AS key
       FROM pg_attribute a LEFT JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary
       WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [found.oid],
    );
    // Pages need a stable order: the primary key, or the place of the row in the table.
    const order = columns
      .filter((column) => column.key !== null)
      .sort((a, b) => a.key - b.key)
      .map((column) => `t.${quote(column.name)}`);
    if (!order.length && ["r", "m"].includes(found.kind)) order.push("t.ctid");
    if (sort) order.unshift(`t.${quote(sort.column)} ${sort.direction === "desc" ? "DESC" : "ASC"}`);
    const values = columns.map(({ name }) => `left(t.${quote(name)}::text, ${limits.chars + 1}) AS ${quote(name)}`);
    return select(
      client,
      `SELECT ${values.join(", ")} FROM ${quote(found.schema)}.${quote(found.name)} AS t
       ${order.length ? `ORDER BY ${order.join(", ")}` : ""} LIMIT $1 OFFSET $2`,
      [limits.rows + 1, offset],
      limits,
    );
  });
}

/**
 * The order matters. An open transaction stops DO and CALL from ending it and starting one that writes, and after the
 * first query PostgreSQL refuses to turn a read-only transaction into a writing one.
 */
async function beginReadOnly(client) {
  await client.query("BEGIN TRANSACTION READ ONLY");
  await client.query("SELECT 1");
}

/**
 * DECLARE CURSOR takes only a query, so the server itself refuses COPY … TO PROGRAM, DO, CALL, SET and COMMIT. They are
 * not all stopped by a read-only transaction.
 */
async function select(client, sql, values, limits) {
  const declare = "DECLARE answer NO SCROLL CURSOR FOR ";
  try {
    await oneCommand(client, declare + sql, values);
  } catch (error) {
    throw explainError(error, declare, "Only one SELECT, VALUES or WITH … SELECT can run here.");
  }
  const page = new Page(limits);
  let columns = [];
  await fetchInto(page, client, async (count) => {
    const result = await client.query({ text: `FETCH ${count} FROM answer`, rowMode: "array", types });
    columns = result.fields.map((field) => field.name);
    return result.rows;
  }).catch((error) => {
    throw explainError(error, declare);
  });
  return page.answer(columns);
}

async function plan(client, sql, limits) {
  try {
    const result = await oneCommand(client, `EXPLAIN ${sql}`, []);
    const page = new Page({ ...limits, chars: 1000 });
    result.rows.every((row) => page.add(row));
    return page.answer(["plan"]);
  } catch (error) {
    throw explainError(error, "EXPLAIN ");
  }
}

/** The extended protocol: the server refuses a text with more than one command. */
const oneCommand = (client, text, values) => client.query({ text, values, queryMode: "extended", rowMode: "array", types });

const rowsOf = async (client, text, values) => (await client.query({ text, values, types })).rows;

async function findTable(client, schema, table) {
  const [found] = await rowsOf(
    client,
    `SELECT c.oid, c.relkind AS kind, n.nspname AS schema, c.relname AS name
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND CASE WHEN $2::text IS NULL THEN pg_table_is_visible(c.oid) ELSE n.nspname = $2 END`,
    [table, schema],
  );
  if (!found) throw new Error(`There is no table ${schema ? `${schema}.` : ""}${table}`);
  return found;
}

/** Reads small batches first, so that rows with huge values do not come all together. */
async function fetchInto(page, client, fetch) {
  const { stream } = client.connection;
  let bytes = 0;
  const count = (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) stream.destroy(new Error("The answer is too big. Select fewer columns or shorter values."));
  };
  stream.on("data", count);
  try {
    for (let size = 10; ; size *= 4) {
      const rows = await fetch(size);
      if (!rows.every((row) => page.add(row)) || rows.length < size) return;
      if (bytes > READ_BYTES) {
        page.more = true;
        return;
      }
    }
  } finally {
    stream.off("data", count);
  }
}

class Command extends pg.Cursor {
  handleCopyInResponse(connection) {
    connection.sendCopyFail("COPY FROM STDIN does not work here");
  }

  handleCopyData() {}
}

const nextRows = (command, count) =>
  new Promise((resolve, reject) => {
    command.read(count, (error, rows, result) => {
      if (error) reject(error);
      else resolve({ rows, fields: result.fields, command: result.command, rowCount: result.rowCount });
    });
  });

/**
 * Every call has a connection of its own: nothing that a query sets can stay for the next one, and the end of the
 * connection undoes a read-only transaction.
 */
async function session(fields, signal, work) {
  signal.throwIfAborted();
  const client = await connect(fields, signal);
  let stopping;
  const stop = () => {
    stopping = setTimeout(() => client.connection.stream.destroy(), 3000);
    cancel(fields, client.serverPid).catch(() => client.connection.stream.destroy());
  };
  try {
    const { rows } = await client.query(
      `SELECT pg_backend_pid() AS pid, CASE current_setting('statement_timeout')
         WHEN '0' THEN set_config('statement_timeout', '${SERVER_LIMIT_MS}', false) END`,
    );
    client.serverPid = rows[0].pid;
    signal.throwIfAborted();
    signal.addEventListener("abort", stop);
    return await work(client);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(stopping);
    client.end().catch(() => {});
  }
}

/** A second connection and not the cancel message of the protocol, because the driver sends that one without TLS. */
async function cancel(fields, pid) {
  const client = await connect(fields, AbortSignal.timeout(CONNECT_MS));
  try {
    await client.query("SELECT pg_cancel_backend($1)", [pid]);
  } finally {
    client.end().catch(() => {});
  }
}

async function connect(fields, signal) {
  if (!fields.host || !fields.user) throw new Error("The connection needs a server and a user. Change it in Settings → Plugins.");
  const client = new pg.Client({
    host: fields.host,
    port: fields.port || 5432,
    database: fields.database || fields.user,
    user: fields.user,
    // As a function, or the driver would look for a password in ~/.pgpass.
    password: () => fields.password ?? "",
    ssl: tls(fields),
    connectionTimeoutMillis: CONNECT_MS,
    application_name: "Conduit",
  });
  // A lost connection also rejects the running query. Without a listener it would end the process.
  client.on("error", () => {});
  const stop = () => client.connection.stream.destroy();
  signal.addEventListener("abort", stop);
  try {
    await client.connect();
    return client;
  } catch (error) {
    client.end().catch(() => {});
    signal.throwIfAborted();
    throw new Error(connectProblem(error));
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function tls(fields) {
  const mode = !fields.tls || fields.tls === "auto" ? (isThisComputer(fields.host) ? "disable" : "verify") : fields.tls;
  if (mode === "disable") return false;
  if (mode === "require") return { rejectUnauthorized: false };
  if (mode !== "verify") throw new Error("The connection has an unknown setting for TLS");
  return { rejectUnauthorized: true, ca: fields.ca_file ? certificate(fields.ca_file) : undefined };
}

const isThisComputer = (host) => host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("/");

function certificate(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error("The file with the CA certificate cannot be read");
  }
}

const PROBLEMS = {
  ECONNREFUSED: "The server does not accept connections at this address and port",
  ENOTFOUND: "There is no server with this name",
  EHOSTUNREACH: "The server cannot be reached",
  ETIMEDOUT: "The server does not answer",
  "28P01": "The user or the password is wrong",
  28000: "The server refuses this user, this database or a connection without encryption",
  "3D000": "There is no such database on the server",
  53300: "The server has too many connections",
  CERT_HAS_EXPIRED: "The certificate of the server has expired",
  ERR_TLS_CERT_ALTNAME_INVALID: "The certificate belongs to a server with another name",
  DEPTH_ZERO_SELF_SIGNED_CERT: "The certificate of the server is not trusted. Add the file with its CA certificate",
  SELF_SIGNED_CERT_IN_CHAIN: "The certificate of the server is not trusted. Add the file with its CA certificate",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "The certificate of the server is not trusted. Add the file with its CA certificate",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "The certificate of the server is not trusted. Add the file with its CA certificate",
};

/** The text of the original error can have the address and the user in it, so only known problems get a text. */
function connectProblem(error) {
  if (error.message.includes("timeout")) return PROBLEMS.ETIMEDOUT;
  if (error.message.includes("does not support SSL")) return "The server has no encryption (TLS). Change the connection if you trust the network";
  if (error.message.includes("password must be")) return "The server wants a password";
  return PROBLEMS[error.code] ?? `Could not connect${error.code ? ` (${error.code})` : ""}`;
}

const SYNTAX_ERROR = "42601";

/** `prefix` is what was put before the text of the user, which moves the position of the mistake. */
function explainError(error, prefix, hint) {
  if (error.message.includes("cannot insert multiple commands")) return new Error("Only one command can run at a time");
  const place = Number(error.position) - prefix.length;
  const parts = [place > 0 ? `${error.message} (character ${place})` : error.message, error.detail, error.hint];
  if (error.code === SYNTAX_ERROR) parts.push(hint);
  return new Error(parts.filter(Boolean).join("\n"));
}
