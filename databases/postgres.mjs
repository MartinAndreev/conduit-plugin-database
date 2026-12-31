import { changeProblem, conflict, currentRow, inOrder, NO_KEY, NOTHING_SAVED, statement } from "./changes.mjs";
import { CONNECT_MS, connectProblem, MAX_BYTES, NO_DATABASE, NO_TLS, SERVER_LIMIT_MS, stoppable, tls, TOO_BIG, WRONG_PASSWORD } from "./network.mjs";
import { reuse } from "./pool.mjs";
import { DEFAULT, Page, placeOf, quote, wholeValue } from "./page.mjs";
import pg from "../vendor/pg.cjs";

/** Enough rows for a page are read when they weigh this much, whatever the limit of rows is. */
const READ_BYTES = 4_000_000;
const FIRST_ROWS = 10;
const MAX_CHAR_BYTES = 4;

const BOOL = 16;
/** Values stay as PostgreSQL writes them, so that big numbers and dates lose nothing. */
const types = {
  getTypeParser: (oid) => (oid === BOOL ? (value) => (value === "t" ? "true" : "false") : (value) => value),
};

export async function read(fields, { sql, explain }, limits, signal) {
  return session(fields, signal, beginReadOnly, async (client) => {
    return explain ? plan(client, sql, limits) : select(client, sql, [], limits);
  });
}

export async function write(fields, { sql }, limits, signal) {
  return session(fields, signal, begin, async (client) => {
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

const NO_SYSTEM = "n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'";

export async function tables(fields, { filter = "" }, limits, signal) {
  return browse(fields, signal, async (client, { current }) => {
    const found = await rowsOf(
      client,
      `SELECT n.nspname AS schema, c.relname AS name, CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END AS kind,
         CASE WHEN c.relkind = 'm' THEN 'materialized' END AS detail
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${NO_SYSTEM} AND position(lower($1) IN lower(c.relname)) > 0
       ORDER BY 1, 2 LIMIT $2`,
      [filter, limits.tables + 1],
    );
    return {
      tables: found.slice(0, limits.tables).map(({ detail, ...table }) => (detail ? { ...table, detail } : table)),
      more: found.length > limits.tables,
      current,
    };
  });
}

/** What a schema has besides tables, by name only. */
export async function objects(fields, { schema }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const found = await rowsOf(
      client,
      `SELECT 'enum' AS kind, t.typname::text AS name, (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)::text AS values
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' AND n.nspname = $1
       UNION ALL
       SELECT 'sequence', c.relname::text, NULL FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'S' AND n.nspname = $1
       UNION ALL
       SELECT CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END,
         left(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', ${limits.chars}), NULL
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = $1 AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
       ORDER BY 1, 2 LIMIT $2`,
      [schema, limits.tables + 1],
    );
    return {
      objects: found.slice(0, limits.tables).map((object) => ({ ...object, values: JSON.parse(object.values) ?? undefined })),
      more: found.length > limits.tables,
    };
  });
}

export async function describe(fields, { schema = null, table }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const found = await findTable(client, schema, table);
    const { oid, kind } = found;
    const cut = (text) => `left(${text}, ${limits.chars})`;
    const [[facts], columns, keys, indexes, links] = await together(
      client,
      [
        `SELECT CASE WHEN reltuples >= 0 THEN reltuples::bigint::text END AS rows, pg_size_pretty(pg_total_relation_size(oid)) AS size,
           ${cut("obj_description(oid, 'pg_class')")} AS comment,
           CASE WHEN relkind IN ('v', 'm') THEN left(pg_get_viewdef(oid, true), ${limits.statement}) END AS definition
         FROM pg_class WHERE oid = $1`,
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
           ${cut("pg_get_expr(d.adbin, d.adrelid)")} AS default
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        `SELECT conname AS name, ${cut("pg_get_constraintdef(oid)")} AS definition
         FROM pg_constraint WHERE conrelid = $1 AND contype IN ('p', 'u', 'f', 'c', 'x')
         ORDER BY position(contype::text IN 'pufcx'), conname`,
        `SELECT c.relname AS name, ${cut("pg_get_indexdef(i.indexrelid)")} AS definition
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = $1 ORDER BY 1`,
        foreignKeys("$1 IN (c.conrelid, c.confrelid)"),
      ],
      [oid],
    );
    return {
      columns,
      keys,
      indexes,
      links,
      facts: [
        { label: "Rows, about", value: facts.rows },
        { label: "Size with indexes", value: kind === "v" ? null : facts.size },
        { label: "Comment", value: facts.comment },
      ].filter((fact) => fact.value !== null),
      create: facts.definition && `CREATE ${kind === "m" ? "MATERIALIZED " : ""}VIEW ${nameOf(found)} AS\n${facts.definition}`,
    };
  });
}

function foreignKeys(condition) {
  const side = (table, columns) => `(SELECT json_build_object('schema', n.nspname, 'table', t.relname, 'columns',
      (SELECT json_agg(a.attname ORDER BY k.place) FROM unnest(${columns}) WITH ORDINALITY k (attnum, place)
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum))
    FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace WHERE t.oid = ${table})`;
  // The parts of a partitioned table repeat its keys.
  return `SELECT c.conname AS name, ${side("c.conrelid", "c.conkey")} AS from, ${side("c.confrelid", "c.confkey")} AS to
    FROM pg_constraint c WHERE c.contype = 'f' AND c.conparentid = 0 AND ${condition} ORDER BY c.conname LIMIT 2000`;
}

/** Tables with their columns and the foreign keys between them, of one schema or of all. */
export async function schema(fields, { schema: name = null }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const found = await rowsOf(
      client,
      `SELECT c.oid, n.nspname AS schema, c.relname AS name, (SELECT json_agg(json_build_array(f.name, f.type, f.key) ORDER BY f.number) FROM (
           SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnum AS number,
             (SELECT CASE min(position(k.contype::text IN 'pf')) WHEN 1 THEN 'primary' WHEN 2 THEN 'foreign' END
              FROM pg_constraint k WHERE k.conrelid = a.attrelid AND k.contype IN ('p', 'f') AND a.attnum = ANY (k.conkey)) AS key
           FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum LIMIT ${limits.columns}
         ) f) AS columns
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition AND ${NO_SYSTEM} AND ($1::text IS NULL OR n.nspname = $1)
       ORDER BY c.relkind IN ('v', 'm'), 2, 3 LIMIT $2`,
      [name, limits.tables + 1],
    );
    const shown = found.slice(0, limits.tables);
    const oids = `{${shown.map((table) => table.oid).join()}}`;
    const [links] = await together(client, [foreignKeys("c.conrelid = ANY ($1::oid[]) AND c.confrelid = ANY ($1::oid[])")], [oids]);
    return {
      tables: shown.map((table) => ({
        schema: table.schema,
        name: table.name,
        columns: (JSON.parse(table.columns) ?? []).map(([column, type, key]) => ({ name: column, type, key: key ?? undefined })),
      })),
      links,
      more: found.length > limits.tables,
    };
  });
}

export async function rows(fields, { schema = null, table, offset, sort }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const found = await findTable(client, schema, table, EDITING);
    const edit = editing(found);
    // Pages need a stable order: the key, or the place of the row in the table.
    const order = (edit.key ?? []).map((name) => `t.${quote(name)}`);
    if (!order.length && ["r", "m"].includes(found.kind)) order.push("t.ctid");
    if (sort) order.unshift(`t.${quote(sort.column)} ${sort.direction === "desc" ? "DESC" : "ASC"}`);
    const values = edit.fields.map(({ name }) => `left(t.${quote(name)}::text, ${limits.chars + 1}) AS ${quote(name)}`);
    const keys = (edit.key ?? []).map((name) => `t.${quote(name)}::text`);
    const page = await select(
      client,
      `SELECT ${[...values, ...keys].join(", ") || "1"} FROM ${nameOf(found)} AS t
       ${order.length ? `ORDER BY ${order.join(", ")}` : ""} LIMIT $1 OFFSET $2`,
      [limits.rows + 1, placeOf(offset)],
      limits,
      edit.fields.length,
      // All rows come at once when even the longest values fit.
      Math.max(FIRST_ROWS, Math.floor(READ_BYTES / ((edit.fields.length || 1) * limits.chars * MAX_CHAR_BYTES))),
    );
    return { ...page, next: placeOf(offset) + page.rows.length, edit };
  });
}

/** The whole value of one cell. */
export async function cell(fields, { schema = null, table, key, column }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const { text, values } = currentRow(dialect, nameOf(await findTable(client, schema, table)), [`${quote(column)}::text`], { key });
    const [row] = (await oneCommand(client, text, values)).rows;
    if (!row) throw conflict({ key }, null, "");
    return wholeValue(row[0]);
  });
}

const dialect = {
  quote,
  placeholder: (number) => `$${number}`,
  literal: (value) => `'${value.replaceAll("'", "''")}'`,
  emptyRow: "DEFAULT VALUES",
  // Without a cast, so that PostgreSQL refuses a text that is too long. A cast would cut it.
  value: (column, value, param) => param(value),
  isKey: (column, value, param) => `${quote(column)} = ${param(value)}`,
  isSame: (column, value, param) => (value === null ? `${quote(column)} IS NULL` : `${quote(column)}::text = ${param(value)}`),
};

export async function preview(fields, { schema, table, changes }) {
  return { statements: inOrder(changes).map((change) => statement(dialect, nameOf({ schema, name: table }), change).shown), note: "" };
}

export async function save(fields, { schema, table, changes }, limits, signal) {
  return session(fields, signal, begin, async (client) => {
    await client.query("BEGIN");
    await exactTexts(client);
    const target = nameOf({ schema, name: table });
    for (const change of inOrder(changes)) {
      const { text, values } = statement(dialect, target, change);
      const { rowCount } = await oneCommand(client, text, values).catch((error) => {
        signal.throwIfAborted();
        throw changeProblem(change, explainError(error, "").message);
      });
      if (rowCount !== 1) throw conflict(change, await now(client, target, change));
    }
    await client.query("COMMIT").catch((error) => {
      signal.throwIfAborted();
      // Without a code the answer did not come from the server.
      if (!error.severity) throw new Error("The connection was lost while saving. Refresh the table and check if the changes are there.");
      throw new Error(`${explainError(error, "").message}\n${NOTHING_SAVED}`);
    });
    return { saved: changes.length };
  });
}

async function now(client, target, change) {
  const columns = Object.keys(change.old ?? {});
  const { text, values } = currentRow(dialect, target, ["1", ...columns.map((column) => `${quote(column)}::text`)], change);
  const [row] = (await oneCommand(client, text, values)).rows;
  return row ? Object.fromEntries(columns.map((column, index) => [column, row[index + 1]])) : null;
}

const nameOf = ({ schema, name }) => `${quote(schema)}.${quote(name)}`;

const EDITORS = {
  bool: "boolean", date: "date", time: "time", timetz: "time", timestamp: "datetime", timestamptz: "datetime", json: "json", jsonb: "json",
  text: "multiline", xml: "multiline", uuid: "text", macaddr: "text", macaddr8: "text", interval: "text", money: "text",
  int2: "number", int4: "number", int8: "number", float4: "number", float8: "number", numeric: "number", oid: "number",
};
/** Arrays, geometry, network addresses, ranges, texts and bits: PostgreSQL reads them back just as it writes them. */
const TEXT_CATEGORIES = "AGIRSV";

/** Which column tells the rows apart, and what each column needs to be edited. For the table `c`. */
const EDITING = `(
    SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'nullable', NOT (a.attnotnull OR t.typnotnull),
      'generated', a.attgenerated <> '' OR a.attidentity = 'a', 'filled', a.atthasdef OR a.attidentity <> '', 'base', b.typname, 'category', b.typcategory,
      'options', CASE b.typtype WHEN 'e' THEN (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = b.oid) END) ORDER BY a.attnum)
    FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
    JOIN pg_type b ON b.oid = CASE t.typtype WHEN 'd' THEN t.typbasetype ELSE t.oid END
    WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  ) AS columns, (
    SELECT k.names FROM pg_index i, LATERAL (
      SELECT json_agg(a.attname ORDER BY k.place) AS names, bool_and(a.attnotnull) AS filled
      FROM unnest(i.indkey::int2[]) WITH ORDINALITY k (attnum, place) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE k.place <= i.indnkeyatts) k
    WHERE i.indrelid = c.oid AND i.indisunique AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL AND k.filled
    ORDER BY i.indisprimary DESC, i.indnkeyatts, i.indexrelid LIMIT 1
  ) AS key`;

function editing({ kind, columns, key }) {
  const why = ["v", "m"].includes(kind) ? "A view cannot be edited here. Edit its tables." : key ? undefined : NO_KEY;
  return { key: key ? JSON.parse(key) : undefined, why, fields: (JSON.parse(columns) ?? []).map(field) };
}

function field({ name, type, nullable, generated, filled, base, category, options }) {
  const editor = options
    ? { type: "select", options: options.map((value) => ({ value, label: value })) }
    : { type: EDITORS[base] ?? (TEXT_CATEGORIES.includes(category) ? "text" : undefined) };
  const column = { name, type, unset: filled ? DEFAULT : null };
  if (generated) return { ...column, why: "The database makes this value" };
  if (!editor.type) return { ...column, why: base === "bytea" ? "Binary values cannot be edited here" : `Values of the type ${type} cannot be edited here` };
  return { ...column, editor: { ...editor, nullable } };
}

/** The same value always has the same text, which can be compared and written back without a loss. */
const EXACT_TEXTS = "SET LOCAL datestyle = 'ISO, YMD'; SET LOCAL intervalstyle = 'postgres'; SET LOCAL bytea_output = 'hex'; SET LOCAL extra_float_digits = 1";
const exactTexts = (client) => client.query(EXACT_TEXTS);

/** `local` is true for a setting that ends with the transaction. */
const factsOf = (local) => `SELECT pg_backend_pid() AS pid, current_schema() AS current,
  CASE current_setting('statement_timeout') WHEN '0' THEN set_config('statement_timeout', '${SERVER_LIMIT_MS}', ${local}) END`;

const begin = async (client) => (await client.query(factsOf(false))).rows[0];

/**
 * The order matters. An open transaction stops DO and CALL from ending it and starting one that writes, and after the
 * first query PostgreSQL refuses to turn a read-only transaction into a writing one. It is one text, for one trip to the server.
 */
async function beginReadOnly(client, more = "") {
  const [, facts] = await client.query(`BEGIN TRANSACTION READ ONLY; ${factsOf(true)}; ${more}`);
  return facts.rows[0];
}

/**
 * DECLARE CURSOR takes only a query, so the server itself refuses COPY … TO PROGRAM, DO, CALL, SET and COMMIT. They are
 * not all stopped by a read-only transaction.
 */
async function select(client, sql, values, limits, shown, first) {
  const declare = "DECLARE answer NO SCROLL CURSOR FOR ";
  try {
    await oneCommand(client, declare + sql, values);
  } catch (error) {
    throw explainError(error, declare, "Only one SELECT, VALUES or WITH … SELECT can run here.");
  }
  const page = new Page(limits, shown);
  let columns = [];
  await fetchInto(page, client, async (count) => {
    const result = await client.query({ text: `FETCH ${count} FROM answer`, rowMode: "array", types });
    columns = result.fields.map((field) => field.name);
    return result.rows;
  }, first).catch((error) => {
    throw explainError(error, declare);
  });
  return page.answer(columns.slice(0, shown), shown === undefined ? {} : { keys: page.keys, cuts: page.cuts });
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

/** Asks several things in one trip to the server. The rows come as JSON, so numbers that can be big have to be texts. */
async function together(client, texts, values) {
  const lists = texts.map((text, index) => `(SELECT json_agg(q) FROM (${text}) q) AS list${index}`);
  const [row] = await rowsOf(client, `SELECT ${lists.join(", ")}`, values);
  return texts.map((_, index) => JSON.parse(row[`list${index}`]) ?? []);
}

/** `more` are other columns to select for the table. */
async function findTable(client, schema, table, more) {
  const [found] = await rowsOf(
    client,
    `SELECT c.oid, c.relkind AS kind, n.nspname AS schema, c.relname AS name${more ? `, ${more}` : ""}
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND CASE WHEN $2::text IS NULL THEN pg_table_is_visible(c.oid) ELSE n.nspname = $2 END`,
    [table, schema],
  );
  if (!found) throw new Error(`There is no table ${schema ? `${schema}.` : ""}${table}`);
  return found;
}

/** Reads small batches first, so that rows with huge values do not come all together. */
async function fetchInto(page, client, fetch, first = FIRST_ROWS) {
  const { stream } = client.connection;
  let bytes = 0;
  const count = (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) stream.destroy(new Error(TOO_BIG));
  };
  stream.on("data", count);
  try {
    for (let size = first; ; size *= 4) {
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
 * A command of the user or of an agent has a connection of its own: nothing that it sets can stay for the next one, and
 * the end of the connection undoes a read-only transaction.
 */
async function session(fields, signal, start, work) {
  signal.throwIfAborted();
  const client = await connect(fields, signal);
  try {
    return await inSession(fields, signal, client, await start(client), work);
  } finally {
    close(client);
  }
}

/** For queries of the plugin, which only read: with a connection that is used again. */
const browse = (fields, signal, work) => reuse(server, fields, signal, (client, facts) => inSession(fields, signal, client, facts, work));

const inSession = (fields, signal, client, facts, work) =>
  stoppable(signal, { cancel: () => cancel(fields, facts.pid), destroy: () => client.connection.stream.destroy() }, () => work(client, facts));

const server = {
  connect,
  close,
  begin: (client) => beginReadOnly(client, EXACT_TEXTS),
  // A function in a view can leave something too, like a lock. DISCARD ALL does not run inside of a transaction.
  async reset(client) {
    await client.query("ROLLBACK");
    await client.query("DISCARD ALL");
  },
};

/** The driver would wait for the server to say goodbye, and a dead one never does. */
function close(client) {
  client.end().catch(() => {});
  setTimeout(() => client.connection.stream.destroy(), 1000).unref();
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
    throw new Error(problem(error));
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

const PROBLEMS = {
  "28P01": WRONG_PASSWORD,
  28000: "The server refuses this user, this database or a connection without encryption",
  "3D000": NO_DATABASE,
  53300: "The server has too many connections",
};

function problem(error) {
  if (error.message.includes("timeout")) return connectProblem("ETIMEDOUT");
  if (error.message.includes("does not support SSL")) return NO_TLS;
  if (error.message.includes("password must be")) return "The server wants a password";
  return connectProblem(error.code, PROBLEMS);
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
