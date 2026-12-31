import { isIP } from "node:net";
import { changeProblem, conflict, currentRow, inOrder, NO_KEY, NOTHING_SAVED, statement } from "./changes.mjs";
import { CONNECT_MS, connectProblem, isThisComputer, MAX_BYTES, NO_DATABASE, NO_TLS, SERVER_LIMIT_MS, stoppable, tls, TOO_BIG, WRONG_PASSWORD } from "./network.mjs";
import { reuse } from "./pool.mjs";
import { DEFAULT, Page, placeOf, wholeValue } from "./page.mjs";
import mysql from "../vendor/mysql2.cjs";

const NO_SYSTEM = "TABLE_SCHEMA NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys')";

export async function read(fields, { sql, explain }, limits, signal) {
  return session(fields, signal, async (connection) => {
    await beginReadOnly(connection);
    await onlyQuery(connection, sql);
    const page = new Page(explain ? { ...limits, chars: 20_000 } : limits);
    const { columns } = await run(connection, explain ? `EXPLAIN FORMAT=TREE ${sql}` : sql, (row) => page.add(row));
    if (!explain) return page.answer(columns);
    return { ...page.answer(["plan"]), rows: page.rows.flatMap(([plan]) => plan.trimEnd().split("\n").map((line) => [line])) };
  });
}

export async function write(fields, { sql }, limits, signal) {
  return session(fields, signal, async (connection) => {
    const page = new Page(limits);
    // To the end, also when the page is full, because a procedure goes on after its first rows.
    const { columns, changed } = await run(connection, sql, (row) => page.add(row) || true);
    return page.answer(columns, { command: "", changed: columns.length ? null : changed });
  });
}

export async function tables(fields, { filter = "" }, limits, signal) {
  return browse(fields, signal, async (connection) => {
    const found = await rowsOf(
      connection,
      `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, IF(TABLE_TYPE LIKE '%VIEW', 'view', 'table') AS kind
       FROM information_schema.TABLES WHERE ${NO_SYSTEM} AND LOCATE(LOWER(?), LOWER(TABLE_NAME)) > 0
       ORDER BY 1, 2 LIMIT ${limits.tables + 1}`,
      [filter],
    );
    const [{ current }] = await rowsOf(connection, "SELECT DATABASE() AS current");
    return { tables: found.slice(0, limits.tables), more: found.length > limits.tables, current };
  });
}

/** What a schema has besides tables, by name only. */
export async function objects(fields, { schema }, limits, signal) {
  return browse(fields, signal, async (connection) => {
    const found = await rowsOf(
      connection,
      `SELECT LOWER(ROUTINE_TYPE) AS kind, ROUTINE_NAME AS name FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?
       UNION ALL SELECT 'trigger', TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?
       UNION ALL SELECT 'event', EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?
       ORDER BY 1, 2 LIMIT ${limits.tables + 1}`,
      [schema, schema, schema],
    );
    return { objects: found.slice(0, limits.tables), more: found.length > limits.tables };
  });
}

export async function describe(fields, { schema = null, table }, limits, signal) {
  return browse(fields, signal, async (connection) => {
    const found = await findTable(connection, schema, table);
    const where = [found.schema, found.name];
    const cut = (text) => text?.slice(0, limits.chars) ?? null;
    const list = (names) => names.map((name) => name ?? "(expression)").join(", ");
    const keys = await rowsOf(
      connection,
      `SELECT c.CONSTRAINT_NAME AS name, c.CONSTRAINT_TYPE AS type, k.COLUMN_NAME AS col
       FROM information_schema.TABLE_CONSTRAINTS c LEFT JOIN information_schema.KEY_COLUMN_USAGE k
         ON k.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = c.CONSTRAINT_NAME AND k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME
       WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ? AND c.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE')
       ORDER BY c.CONSTRAINT_TYPE, 1, k.ORDINAL_POSITION`,
      where,
    );
    const indexes = await rowsOf(
      connection,
      `SELECT INDEX_NAME AS name, NON_UNIQUE AS many, INDEX_TYPE AS type, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY 1, SEQ_IN_INDEX`,
      where,
    );
    const links = await foreignKeys(connection, "(TABLE_SCHEMA = ? AND TABLE_NAME = ?) OR (REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?)", [...where, ...where]);
    const own = links.filter(({ from }) => from.schema === found.schema && from.table === found.name);
    return {
      columns: found.columns.map(({ name, type, nullable, preset }) => ({ name, type, nullable, default: cut(preset) })),
      keys: [
        ...groups(keys, "name").map(([{ name, type }, ...rest]) => ({
          name: type === "PRIMARY KEY" ? "" : name,
          definition: `${type} (${list(keys.filter((key) => key.name === name).map((key) => key.col))})`,
        })),
        ...own.map(({ name, from, to }) => ({
          name,
          definition: `FOREIGN KEY (${list(from.columns)}) REFERENCES ${to.schema === found.schema ? "" : `${to.schema}.`}${to.table} (${list(to.columns)})`,
        })),
      ],
      indexes: groups(indexes, "name").map((parts) => ({
        name: parts[0].name,
        definition: `${Number(parts[0].many) ? "" : "UNIQUE "}${parts[0].type} (${list(parts.map((part) => part.col))})`,
      })),
      links,
      facts: [
        { label: "Rows, about", value: found.count },
        { label: "Size with indexes", value: found.size && `${Math.ceil(found.size / 1024)} kB` },
        { label: "Engine", value: found.engine },
        { label: "Comment", value: (found.kind === "table" && found.comment) || null },
      ].filter((fact) => fact.value !== null),
      create: await createStatement(connection, found, limits),
    };
  });
}

async function createStatement(connection, table, limits) {
  let text = null;
  await run(connection, `SHOW CREATE ${table.kind === "view" ? "VIEW" : "TABLE"} ${nameOf(table)}`, (row) => {
    text = String(row[1]).slice(0, limits.statement);
  }).catch(() => {}); // A view needs a right that a user for reading may not have.
  return text;
}

const groups = (rows, by) => Object.values(Object.groupBy(rows, (row) => row[by]));

async function foreignKeys(connection, condition, values) {
  const parts = await rowsOf(
    connection,
    `SELECT CONSTRAINT_NAME AS name, TABLE_SCHEMA AS from_schema, TABLE_NAME AS from_table, COLUMN_NAME AS from_column,
       REFERENCED_TABLE_SCHEMA AS to_schema, REFERENCED_TABLE_NAME AS to_table, REFERENCED_COLUMN_NAME AS to_column
     FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_NAME IS NOT NULL AND (${condition})
     ORDER BY 2, 1, ORDINAL_POSITION LIMIT 4000`,
    values,
  );
  const keys = Object.values(Object.groupBy(parts, (part) => JSON.stringify([part.from_schema, part.from_table, part.name])));
  const side = (key, end) => ({ schema: key[0][`${end}_schema`], table: key[0][`${end}_table`], columns: key.map((part) => part[`${end}_column`]) });
  return keys.map((key) => ({ name: key[0].name, from: side(key, "from"), to: side(key, "to") }));
}

/** Tables with their columns and the foreign keys between them, of one schema or of all. */
export async function schema(fields, { schema: name = null }, limits, signal) {
  return browse(fields, signal, async (connection) => {
    const found = await rowsOf(
      connection,
      `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name FROM information_schema.TABLES
       WHERE ${NO_SYSTEM} AND (? IS NULL OR TABLE_SCHEMA = ?) ORDER BY TABLE_TYPE LIKE '%VIEW', 1, 2 LIMIT ${limits.tables + 1}`,
      [name, name],
    );
    const shown = found.slice(0, limits.tables).map((table) => ({ ...table, columns: [] }));
    if (!shown.length) return { tables: [], links: [], more: false };
    const id = (schema, table) => JSON.stringify([schema, table]);
    const byId = new Map(shown.map((table) => [id(table.schema, table.name), table]));
    const links = (await foreignKeys(connection, "? IS NULL OR TABLE_SCHEMA = ?", [name, name])).filter(
      ({ from, to }) => byId.has(id(from.schema, from.table)) && byId.has(id(to.schema, to.table)),
    );
    const foreign = new Set(links.flatMap(({ from }) => from.columns.map((column) => id(id(from.schema, from.table), column))));
    const columns = await rowsOf(
      connection,
      `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS tab, COLUMN_NAME AS name, COLUMN_TYPE AS type, COLUMN_KEY AS col_key
       FROM information_schema.COLUMNS WHERE (TABLE_SCHEMA, TABLE_NAME) IN (${shown.map(() => "(?, ?)").join(", ")}) AND ORDINAL_POSITION <= ${limits.columns}
       ORDER BY 1, 2, ORDINAL_POSITION`,
      shown.flatMap((table) => [table.schema, table.name]),
    );
    for (const column of columns) {
      const table = id(column.schema, column.tab);
      const key = column.col_key === "PRI" ? "primary" : foreign.has(id(table, column.name)) ? "foreign" : undefined;
      byId.get(table)?.columns.push({ name: column.name, type: column.type.slice(0, 60), key });
    }
    return { tables: shown, links, more: found.length > limits.tables };
  });
}

export async function rows(fields, { schema = null, table, offset, sort }, limits, signal) {
  return browse(fields, signal, async (connection) => {
    const found = await findTable(connection, schema, table);
    const { columns } = found;
    const { key, why } = keyOf(found);
    const byName = Object.fromEntries(columns.map((column) => [column.name, column]));
    const order = (key ?? []).map(quote);
    if (sort) order.unshift(`${quote(sort.column)} ${sort.direction === "desc" ? "DESC" : "ASC"}`);
    const page = new Page(limits, columns.length);
    await run(
      connection,
      `SELECT ${[...columns.map((column) => shownText(column, limits.chars + 1)), ...(key ?? []).map((name) => keyText(byName[name]))].join(", ")}
       FROM ${nameOf(found)} ${order.length ? `ORDER BY ${order.join(", ")}` : ""} LIMIT ${limits.rows + 1} OFFSET ${placeOf(offset)}`,
      (row) => page.add(row.map((value, index) => (columns[index]?.base === "float" ? shortFloat(value) : value))),
    );
    return page.answer(
      columns.map((column) => column.name),
      { keys: page.keys, cuts: page.cuts, next: placeOf(offset) + page.rows.length, edit: { key, why, fields: columns.map(field) } },
    );
  });
}

/** The whole value of one cell. */
export async function cell(fields, { schema = null, table, key, column }, limits, signal) {
  return browse(fields, signal, async (connection) => {
    const found = await findTable(connection, schema, table);
    const now = await currentValues(connection, found, dialectOf(found.columns), { key, old: { [column]: null } });
    if (!now) throw conflict({ key }, null, "");
    return wholeValue(now[column]);
  });
}

export async function preview(fields, { schema, table, changes }, limits, signal) {
  return browse(fields, signal, async (connection) => {
    const found = await findTable(connection, schema, table);
    const dialect = dialectOf(found.columns);
    return { statements: inOrder(changes).map((change) => statement(dialect, nameOf(found), change).shown), note: "" };
  });
}

export async function save(fields, { schema, table, changes }, limits, signal) {
  return session(fields, signal, async (connection) => {
    const found = await findTable(connection, schema, table);
    // Checked again, because without transactions a conflict could not take back the changes before it.
    const { why } = keyOf(found);
    if (why) throw new Error(why);
    const dialect = dialectOf(found.columns);
    // Or MySQL would cut a text that is too long and save the rest.
    await command(connection, "SET SESSION sql_mode = CONCAT(@@sql_mode, ',STRICT_ALL_TABLES')");
    await command(connection, "START TRANSACTION");
    for (const change of inOrder(changes)) {
      const { text, values } = statement(dialect, nameOf(found), change);
      const { affectedRows } = await execute(connection, text, values).catch((error) => {
        signal.throwIfAborted();
        throw changeProblem(change, error.sqlMessage ?? error.message);
      });
      if (affectedRows !== 1) throw conflict(change, await currentValues(connection, found, dialect, change));
    }
    await command(connection, "COMMIT").catch((error) => {
      signal.throwIfAborted();
      if (!error.sqlState) throw new Error("The connection was lost while saving. Refresh the table and check if the changes are there.");
      throw new Error(`${error.sqlMessage}\n${NOTHING_SAVED}`);
    });
    return { saved: changes.length };
  });
}

async function currentValues(connection, table, dialect, change) {
  const columns = Object.keys(change.old ?? {});
  const { text, values } = currentRow(dialect, nameOf(table), ["1", ...columns.map((name) => dialect.text(name))], change);
  const [row] = await execute(connection, text, values, true);
  return row ? Object.fromEntries(columns.map((name, index) => [name, dialect.read(name, row[index + 1])])) : null;
}

const quote = (name) => `\`${name.replaceAll("`", "``")}\``;
const nameOf = ({ schema, name }) => `${quote(schema)}.${quote(name)}`;

const INTEGERS = ["tinyint", "smallint", "mediumint", "int", "bigint"];
const EDITORS = {
  ...Object.fromEntries(INTEGERS.map((type) => [type, "number"])),
  decimal: "number", float: "number", double: "number", year: "number", bit: "number", date: "date", time: "time", datetime: "datetime", timestamp: "datetime",
  char: "text", varchar: "text", set: "text", uuid: "text", tinytext: "multiline", text: "multiline", mediumtext: "multiline", longtext: "multiline", json: "json",
};
const WORDS = Object.keys(EDITORS).filter((type) => ["text", "multiline", "json"].includes(EDITORS[type]));
const YES_OR_NO = [
  { value: "1", label: "1 (true)" },
  { value: "0", label: "0 (false)" },
];

function field({ name, type, base, nullable, generated, filled }) {
  const column = { name, type, unset: filled ? DEFAULT : null };
  if (generated) return { ...column, why: "The database makes this value" };
  if (isBinary(base)) return { ...column, why: "Binary values cannot be edited here" };
  const options =
    base === "enum" ? [...type.matchAll(/'((?:[^']|'')*)'/g)].map(([, value]) => value.replaceAll("''", "'")).map((value) => ({ value, label: value })) : type === "tinyint(1)" ? YES_OR_NO : undefined;
  const editor = options ? "select" : EDITORS[base];
  if (!editor) return { ...column, why: `Values of the type ${type} cannot be edited here` };
  return { ...column, editor: { type: editor, options, nullable } };
}

const isBinary = (base) => /binary$|blob$/.test(base) || ["geometry", "point", "linestring", "polygon", "multipoint", "multilinestring", "multipolygon", "geomcollection", "geometrycollection", "vector"].includes(base);

/** The text of a value, without a loss. */
function wholeText({ name, base }) {
  if (base === "bit") return `CAST(${quote(name)} AS UNSIGNED)`;
  // MySQL itself writes a FLOAT with only 6 digits.
  if (base === "float") return `${quote(name)} + 0e0`;
  return `CAST(${quote(name)} AS CHAR)`;
}

function shownText(column, chars) {
  if (isBinary(column.base)) return `CONCAT('(', LENGTH(${quote(column.name)}), ' bytes)')`;
  return ["bit", "float"].includes(column.base) ? wholeText(column) : `LEFT(${wholeText(column)}, ${chars})`;
}

const keyText = (column) => (isBinary(column.base) ? `HEX(${quote(column.name)})` : wholeText(column));

/** The shortest text that gives the same FLOAT, like 0.1 for 0.10000000149011612. */
function shortFloat(value) {
  if (value === null) return null;
  const number = Number(value);
  for (let digits = 6; digits < 9; digits++) {
    const text = Number(number.toPrecision(digits));
    if (Math.fround(text) === number) return String(text);
  }
  return String(Number(number.toPrecision(9)));
}

function dialectOf(columns) {
  const byName = new Map(columns.map((column) => [column.name, column]));
  const find = (name) => {
    if (!byName.has(name)) throw new Error(`The table has no column ${name} any more`);
    return byName.get(name);
  };
  return {
    quote,
    placeholder: () => "?",
    literal: (value) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`,
    emptyRow: "() VALUES ()",
    text: (name) => wholeText(find(name)),
    read: (name, value) => (value === null ? null : find(name).base === "float" ? shortFloat(value) : String(value)),
    value: (name, value, param) => (find(name).base === "bit" && value !== null ? `CAST(${param(value)} AS UNSIGNED)` : param(value)),
    isKey: (name, value, param) => `${quote(name)} = ${isBinary(find(name).base) ? `UNHEX(${param(value)})` : param(value)}`,
    isSame(name, value, param) {
      if (value === null) return `${quote(name)} IS NULL`;
      const column = find(name);
      if (column.base === "float") return `${quote(name)} = CAST(${param(value)} AS FLOAT)`;
      if (!WORDS.includes(column.base)) return `${wholeText(column)} = ${param(value)}`;
      // As bytes, because the rules of most collations take a for A and é for e.
      const bytes = column.charset?.startsWith("utf8") ? quote(name) : wholeText(column);
      return `CAST(${bytes} AS BINARY) = CAST(${param(value)} AS BINARY)`;
    },
  };
}

/** The table with its columns and unique keys, in one trip to the server. */
async function findTable(connection, schema, table) {
  const of = "WHERE x.TABLE_SCHEMA = t.TABLE_SCHEMA AND x.TABLE_NAME = t.TABLE_NAME";
  const [found] = await rowsOf(
    connection,
    `SELECT t.TABLE_SCHEMA AS \`schema\`, t.TABLE_NAME AS name, IF(t.TABLE_TYPE LIKE '%VIEW', 'view', 'table') AS kind, t.ENGINE AS engine,
       e.TRANSACTIONS AS transactions, CAST(t.TABLE_ROWS AS CHAR) AS count, CAST(t.DATA_LENGTH + t.INDEX_LENGTH AS CHAR) AS size, t.TABLE_COMMENT AS comment,
       (SELECT JSON_ARRAYAGG(JSON_OBJECT('place', ORDINAL_POSITION, 'name', COLUMN_NAME, 'base', DATA_TYPE, 'type', COLUMN_TYPE, 'nullable', IS_NULLABLE,
          'preset', COLUMN_DEFAULT, 'extra', EXTRA, 'charset', CHARACTER_SET_NAME)) FROM information_schema.COLUMNS x ${of}) AS columns,
       (SELECT JSON_ARRAYAGG(JSON_OBJECT('place', SEQ_IN_INDEX, 'name', INDEX_NAME, 'col', COLUMN_NAME, 'nullable', NULLABLE, 'part', SUB_PART))
          FROM information_schema.STATISTICS x ${of} AND NON_UNIQUE = 0) AS parts
     FROM information_schema.TABLES t LEFT JOIN information_schema.ENGINES e ON e.ENGINE = t.ENGINE
     WHERE t.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND t.TABLE_NAME = ?`,
    [schema, table],
  );
  if (!found) throw new Error(`There is no table ${schema ? `${schema}.` : ""}${table}`);
  // MySQL makes these lists in any order.
  const list = (text) => (JSON.parse(text) ?? []).sort((a, b) => a.place - b.place);
  const columns = list(found.columns).map(({ nullable, extra, ...column }) => ({
    ...column,
    base: column.base.toLowerCase(),
    nullable: nullable === "YES",
    generated: / GENERATED\b/i.test(extra),
    filled: column.preset !== null || /auto_increment|DEFAULT_GENERATED/i.test(extra),
  }));
  return { ...found, columns, parts: list(found.parts) };
}

/** Which columns tell the rows apart, or why the rows cannot be edited. */
function keyOf({ kind, engine, transactions, parts }) {
  if (kind === "view") return { why: "A view cannot be edited here. Edit its tables." };
  const usable = groups(parts, "name").filter((index) => index.every((part) => part.col !== null && part.nullable !== "YES" && part.part === null));
  usable.sort((a, b) => (b[0].name === "PRIMARY") - (a[0].name === "PRIMARY") || a.length - b.length || (a[0].name < b[0].name ? -1 : 1));
  const key = usable[0]?.map((part) => part.col);
  if (!key) return { why: NO_KEY };
  if (transactions !== "YES") return { key, why: `Rows cannot be edited here, because the engine ${engine} has no transactions.` };
  return { key };
}

const LIMIT_TIME = `SESSION max_execution_time = ${SERVER_LIMIT_MS}`;

async function beginReadOnly(connection) {
  await command(connection, `SET ${LIMIT_TIME}`);
  await command(connection, "START TRANSACTION READ ONLY");
}

/**
 * A read-only transaction does not stop COMMIT, SET GLOBAL, FLUSH, KILL, SELECT … INTO OUTFILE, or a procedure that ends
 * the transaction. So the server first only prepares the text, which runs nothing, and says how many columns the result
 * will have. All of those have none.
 */
function onlyQuery(connection, sql) {
  const hint = "Only one SELECT, VALUES, TABLE or WITH … SELECT can run here, and some SHOW commands.";
  return new Promise((resolve, reject) => {
    connection.prepare(sql, (error, prepared) => {
      if (error?.errno === ER_UNSUPPORTED_PS) reject(new Error(hint));
      else if (error) reject(explainError(error, sql));
      else if (!prepared.columns.length) reject(new Error(hint));
      else resolve();
    });
  });
}

/** It prepares also ANALYZE TABLE and others with columns, so `onlyQuery` would let them run. */
const NO_MARIADB = "This is a MariaDB server. Only MySQL works here, because MariaDB does not refuse all commands that change something";

const ER_UNSUPPORTED_PS = 1295;
const ER_PARSE_ERROR = 1064;

/** Runs a text of the user. `onRow` returns false when it has enough, and then the connection has to end. */
function run(connection, sql, onRow) {
  return new Promise((resolve, reject) => {
    let columns;
    let changed = null;
    let size = 0;
    const { stream } = connection;
    const count = (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) fail(new Error(TOO_BIG));
    };
    const done = () => {
      stream.off("data", count);
      resolve({ columns: (columns ?? []).map((column) => column.name), changed });
    };
    const fail = (error) => {
      stream.off("data", count);
      reject(explainError(error, sql));
    };
    stream.on("data", count);
    const query = connection.query({ sql, rowsAsArray: true, typeCast: false });
    query.on("fields", (fields) => (columns ??= fields));
    query.on("result", (row, index) => {
      if (!Array.isArray(row)) changed = row.affectedRows;
      else if (!index) {
        size = 0; // Rows that are thrown away may be as many as they like.
        if (onRow(row.map((value, column) => valueOf(value, columns[column]))) === false) done();
      }
    });
    query.on("error", fail);
    query.on("end", done);
  });
}

const BINARY = 63;
const BIT = 16;
/** VARCHAR, all kinds of BLOB, VAR_STRING, STRING, GEOMETRY and VECTOR. */
const BYTES = [15, 249, 250, 251, 252, 253, 254, 255, 242];

function valueOf(value, { columnType, characterSet }) {
  if (value === null) return null;
  if (columnType === BIT) return BigInt(`0x${value.toString("hex") || "0"}`);
  return characterSet === BINARY && BYTES.includes(columnType) ? value : value.toString("utf8");
}

const command = (connection, sql) =>
  new Promise((resolve, reject) => {
    connection.query(sql, (error, result) => (error ? reject(error) : resolve(result)));
  });

/** Runs a text of the plugin with values apart from it. */
const execute = (connection, sql, values, rowsAsArray = false) =>
  new Promise((resolve, reject) => {
    connection.execute({ sql, values, rowsAsArray }, (error, result) => (error ? reject(error) : resolve(result)));
  });

const rowsOf = (connection, sql, values = []) => execute(connection, sql, values);

/** A command of the user or of an agent has a connection of its own: nothing that it sets can stay for the next one. */
async function session(fields, signal, work) {
  signal.throwIfAborted();
  const connection = await connect(fields, signal);
  try {
    return await inSession(fields, signal, connection, work);
  } finally {
    cut(connection);
  }
}

/** For queries of the plugin, which only read: with a connection that is used again. */
const browse = (fields, signal, work) => reuse(server, fields, signal, (connection) => inSession(fields, signal, connection, work));

const inSession = (fields, signal, connection, work) =>
  stoppable(signal, { cancel: () => cancel(fields, connection.threadId), destroy: () => cut(connection) }, () => work(connection));

const server = {
  async connect(fields, signal) {
    const connection = await connect(fields, signal);
    await command(connection, `SET ${LIMIT_TIME}`).catch((error) => {
      cut(connection);
      throw error;
    });
    return connection;
  },
  close: cut,
  begin: (connection) => command(connection, "START TRANSACTION READ ONLY"),
  // It ends the transaction and undoes all settings, also the character set that the driver has asked for.
  async reset(connection) {
    await new Promise((resolve, reject) => connection.reset((error) => (error ? reject(error) : resolve())));
    await command(connection, `SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci, ${LIMIT_TIME}`);
  },
};

/** The driver alone only says goodbye, and goes on to receive all rows that are left. */
function cut(connection) {
  connection.destroy();
  connection.stream.destroy();
}

async function cancel(fields, id) {
  const connection = await connect(fields, AbortSignal.timeout(CONNECT_MS));
  try {
    await command(connection, `KILL QUERY ${Number(id)}`);
  } finally {
    cut(connection);
  }
}

function connect(fields, signal) {
  if (!fields.host || !fields.user) throw new Error("The connection needs a server and a user. Change it in Settings → Plugins.");
  const security = tls(fields);
  // The driver would compare the certificate with "localhost" and not with the address.
  if (security?.rejectUnauthorized && isIP(fields.host)) throw new Error("To verify the certificate, the connection needs the name of the server and not its IP address");
  return new Promise((resolve, reject) => {
    const connection = mysql.createConnection({
      host: fields.host,
      port: fields.port || 3306,
      database: fields.database || undefined,
      user: fields.user,
      password: fields.password ?? "",
      ssl: security ? { ...security, verifyIdentity: security.rejectUnauthorized } : undefined,
      connectTimeout: CONNECT_MS,
      // A server could ask for any file of this computer.
      flags: ["-LOCAL_FILES"],
      // Without TLS the password goes with a key that the server sends first. Somebody on the way could send another one.
      allowPublicKeyRetrieval: isThisComputer(fields.host),
      disableEval: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      jsonStrings: true,
    });
    const stop = () => {
      cut(connection);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop);
    // A lost connection also rejects the running query. Without a listener it would end the process.
    connection.on("error", () => {});
    connection.connect((error) => {
      signal.removeEventListener("abort", stop);
      const isMariaDB = /mariadb/i.test(connection._handshakePacket?.serverVersion);
      if (!error && !isMariaDB) return resolve(connection);
      cut(connection);
      if (isMariaDB) return reject(new Error(NO_MARIADB));
      reject(new Error(connectProblem(codeOf(error), PROBLEMS)));
    });
  });
}

/** The driver gives all problems with a certificate the same code. */
function codeOf({ code, message }) {
  if (code !== "HANDSHAKE_SSL_ERROR") return code;
  if (/expired/.test(message)) return "CERT_HAS_EXPIRED";
  if (/altnames|does not match/i.test(message)) return "ERR_TLS_CERT_ALTNAME_INVALID";
  return /certificate|issuer/.test(message) ? "SELF_SIGNED_CERT_IN_CHAIN" : code;
}

const PROBLEMS = {
  ER_ACCESS_DENIED_ERROR: WRONG_PASSWORD,
  ER_BAD_DB_ERROR: NO_DATABASE,
  ER_DBACCESS_DENIED_ERROR: "The user may not use this database",
  ER_CON_COUNT_ERROR: "The server has too many connections",
  ER_HOST_NOT_PRIVILEGED: "The server does not accept connections from this computer",
  ER_SECURE_TRANSPORT_REQUIRED: "The server refuses a connection without encryption",
  HANDSHAKE_NO_SSL_SUPPORT: NO_TLS,
  PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED: "The server takes the password only with encryption. Set TLS to Require or Verify",
  MYSQL_CLEAR_PASSWORD_NOT_ENABLED: "The server wants the password as plain text, which is not supported",
};

function explainError(error, sql) {
  const text = error.sqlMessage ?? error.message;
  // MySQL shows the text from the place of the mistake on.
  const place = error.errno === ER_PARSE_ERROR ? sql.lastIndexOf(/ near '([^]*)' at line \d+$/.exec(text)?.[1] || "\0") : -1;
  return new Error(place > 0 && sql.slice(0, place).trimEnd().endsWith(";") ? "Only one command can run at a time" : text);
}
