// Started by sqlite.mjs. Runs one request and ends.
import { DatabaseSync } from "node:sqlite";
import { changeProblem, conflict, currentRow, inOrder, NO_KEY, NOTHING_SAVED, statement } from "./changes.mjs";
import { bytesText, DEFAULT, Page, placeOf, quote, wholeValue } from "./page.mjs";

const BUSY_MS = 5000;

const open = (file, readOnly) => new DatabaseSync(file, { readOnly, timeout: BUSY_MS });

const methods = {
  read(file, { sql, explain }, limits) {
    const db = open(file, true);
    onlyQuery(db, sql);
    if (!explain) return firstRows(one(db, sql), limits);
    const page = new Page(limits);
    for (const [, , , detail] of values(one(db, `EXPLAIN QUERY PLAN ${sql}`))) page.add([detail]);
    return page.answer(["plan"]);
  },

  write(file, { sql }, limits) {
    const db = open(file, false);
    const statement = one(db, sql);
    if (!statement.columns().length) return new Page(limits).answer([], { command: "", changed: Number(statement.run().changes) });
    // To the end, also when the page is full: SQLite keeps the changes of RETURNING only after the last row.
    const page = new Page(limits);
    for (const row of values(statement)) page.add(row);
    return page.answer(names(statement), { command: "", changed: null });
  },

  recover(file) {
    open(file, false).prepare("SELECT count(*) FROM sqlite_schema").get();
  },

  tables(file, { filter = "" }, limits) {
    const found = open(file, true)
      .prepare(
        `SELECT schema, name, CASE type WHEN 'view' THEN 'view' ELSE 'table' END AS kind FROM pragma_table_list
         WHERE schema = 'main' AND type <> 'shadow' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
           AND instr(lower(name), lower(?)) > 0
         ORDER BY name LIMIT ?`,
      )
      .all(filter, limits.tables + 1);
    return { tables: found.slice(0, limits.tables), more: found.length > limits.tables, current: "main" };
  },

  /** What the file has besides tables, by name only. */
  objects(file, params, limits) {
    const found = open(file, true)
      .prepare("SELECT type AS kind, name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name LIMIT ?")
      .all(limits.tables + 1);
    return { objects: found.slice(0, limits.tables), more: found.length > limits.tables };
  },

  /** Tables with their columns and the foreign keys between them. */
  schema(file, params, limits) {
    const db = open(file, true);
    const { tables, more } = methods.tables(file, {}, limits);
    const links = foreignKeys(db);
    const foreign = new Set(links.flatMap(({ from }) => from.columns.map((column) => JSON.stringify([from.table, column]))));
    return {
      tables: tables.map(({ schema, name }) => ({
        schema,
        name,
        columns: columnsOf(db, name)
          .slice(0, limits.columns)
          .map((column) => ({
            name: column.name,
            type: column.type,
            key: column.pk ? "primary" : foreign.has(JSON.stringify([name, column.name])) ? "foreign" : undefined,
          })),
      })),
      links,
      more,
    };
  },

  describe(file, { table }, limits) {
    const db = open(file, true);
    const all = (sql, ...params) => db.prepare(sql).all(...params);
    const cut = (text) => text?.slice(0, limits.chars) ?? null;
    const list = (columns) => columns.map((column) => column ?? "(expression)").join(", ");

    const columns = columnsOf(db, table);
    const primary = columns.filter((column) => column.pk).sort((a, b) => a.pk - b.pk);
    const links = foreignKeys(db).filter(({ from, to }) => from.table === table || to.table === table);
    return {
      columns: columns.map(({ name, type, notnull, dflt_value }) => ({
        name,
        type,
        nullable: !notnull,
        default: cut(dflt_value),
      })),
      keys: [
        ...(primary.length ? [{ name: "", definition: `PRIMARY KEY (${list(primary.map((column) => column.name))})` }] : []),
        ...links
          .filter(({ from }) => from.table === table)
          .map(({ from, to }) => ({ name: "", definition: `FOREIGN KEY (${list(from.columns)}) REFERENCES ${to.table} (${list(to.columns)})` })),
      ],
      indexes: all(
        `SELECT l.name, l."unique", s.sql FROM pragma_index_list(?) l
         LEFT JOIN sqlite_schema s ON s.type = 'index' AND s.name = l.name ORDER BY l.name`,
        table,
      ).map((index) => {
        const parts = all("SELECT name FROM pragma_index_info(?) ORDER BY seqno", index.name).map((part) => part.name);
        return { name: index.name, definition: cut(index.sql) ?? `${index.unique ? "UNIQUE " : ""}(${list(parts)})` };
      }),
      links,
      facts: [],
      create: db.prepare("SELECT substr(sql, 1, ?) AS sql FROM sqlite_schema WHERE name = ? AND type IN ('table', 'view')").get(limits.statement, table)?.sql ?? null,
    };
  },

  rows(file, { table, offset, sort }, limits) {
    const db = open(file, true);
    const columns = columnsOf(db, table);
    const { key, why } = keyOf(db, table);
    const shown = columns.map(({ name }) => {
      const value = `t.${quote(name)}`;
      return `CASE typeof(${value}) WHEN 'blob' THEN '(' || length(${value}) || ' bytes)'
        WHEN 'text' THEN substr(${value}, 1, ${limits.chars + 1}) ELSE ${value} END AS ${quote(name)}`;
    });
    const types = columns.map(({ name }) => `typeof(t.${quote(name)})`);
    const keys = (key ?? []).map((name) => `quote(t.${quote(name)})`);
    const order = (key ?? []).map((name) => `t.${quote(name)}`);
    if (sort) order.unshift(`t.${quote(sort.column)} ${sort.direction === "desc" ? "DESC" : "ASC"}`);
    const found = db.prepare(
      `SELECT ${[...shown, ...types, ...keys].join(", ")} FROM main.${quote(table)} AS t
       ${order.length ? `ORDER BY ${order.join(", ")}` : ""} LIMIT ? OFFSET ?`,
    );
    const page = new Page(limits, columns.length);
    for (const row of values(found, [limits.rows + 1, placeOf(offset)])) if (!page.add(row.map(asText))) break;

    const locked = {};
    for (const [index, more] of page.keys.entries()) {
      const blobs = columns.flatMap((_, column) => (more[column] === "blob" ? [column] : []));
      if (blobs.length) locked[index] = blobs;
    }
    return page.answer(
      columns.map((column) => column.name),
      {
        // SQLite allows NULL in most primary keys, and such a row cannot be found again.
        keys: page.keys.map((more) => more.slice(columns.length)).map((parts) => (parts.includes("NULL") ? null : parts)),
        cuts: page.cuts,
        locked,
        next: placeOf(offset) + page.rows.length,
        edit: { key, why, fields: columns.map((column, index) => field(column, page.rows.map((row) => row[index]), key?.length === 1)) },
      },
    );
  },

  /** The whole value of one cell. */
  cell(file, { table, key, column }) {
    const db = open(file, true);
    const now = currentValues(db, table, dialectOf(db, table), { key, old: { [column]: null } });
    if (!now) throw conflict({ key }, null, "");
    return wholeValue(now[column]);
  },

  preview(file, { table, changes }) {
    const dialect = dialectOf(open(file, true), table);
    return { statements: inOrder(changes).map((change) => statement(dialect, quote(table), change).shown), note: "" };
  },

  save(file, { table, changes }) {
    const db = open(file, false);
    const dialect = dialectOf(db, table);
    db.exec("BEGIN IMMEDIATE");
    // The process ends after an error, and SQLite then undoes what is not committed.
    for (const change of inOrder(changes)) {
      const { text, values } = statement(dialect, quote(table), change);
      let changed;
      try {
        changed = Number(db.prepare(text).run(...values).changes);
      } catch (error) {
        throw changeProblem(change, error.message);
      }
      if (changed !== 1) throw conflict(change, currentValues(db, table, dialect, change));
    }
    try {
      db.exec("COMMIT");
    } catch (error) {
      throw new Error(`${error.message}\n${NOTHING_SAVED}`);
    }
    return { saved: changes.length };
  },
};

function currentValues(db, table, dialect, change) {
  const columns = Object.keys(change.old ?? {});
  const { text, values: params } = currentRow(dialect, quote(table), ["1", ...columns.map((name) => `as_text(${quote(name)})`)], change);
  const [row] = values(db.prepare(text), params);
  return row ? Object.fromEntries(columns.map((name, index) => [name, row[index + 1]])) : null;
}

/** The text of a value as the panel shows it, with all digits of a number. SQLite itself gives only 15. */
function asText(value) {
  if (typeof value === "number") return Number.isInteger(value) && Math.abs(value) < 1e21 ? value.toFixed(1) : String(value);
  if (value instanceof Uint8Array) return bytesText(value.length);
  return value === null ? null : String(value);
}

function dialectOf(db, table) {
  const columns = new Map(columnsOf(db, table).map((column) => [column.name, column]));
  db.function("as_text", { deterministic: true, useBigIntArguments: true }, asText);
  return {
    quote,
    placeholder: () => "?",
    literal(value) {
      if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
      return typeof value === "string" ? `'${value.replaceAll("'", "''")}'` : asText(value);
    },
    emptyRow: "DEFAULT VALUES",
    value: (name, value, param) => param(value !== null && isNumber(columns.get(name)?.type ?? "") ? numberOf(value) : value),
    isKey: (name, value, param) => `${quote(name)} = ${param(fromQuoted(value))}`,
    isSame: (name, value, param) => (value === null ? `${quote(name)} IS NULL` : `as_text(${quote(name)}) = ${param(value)}`),
  };
}

/** A number for SQLite, or the text itself when it is not a number that fits. */
function numberOf(text) {
  if (/^[+-]?\d+$/.test(text)) {
    const whole = BigInt(text);
    return BigInt.asIntN(64, whole) === whole ? whole : text;
  }
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : text;
}

/** Reads what the function quote() of SQLite wrote. A key goes this way, because 5 and '5' are different keys. */
function fromQuoted(text) {
  if (text.startsWith("X'")) return Buffer.from(text.slice(2, -1), "hex");
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  return numberOf(text);
}

const isNumber = (type) => /int|real|floa|doub|dec|num|money/i.test(type) && !/char|clob|text/i.test(type);

/** The type is only a hint in SQLite, so `values` show if a column of dates really has dates in it. */
function field({ name, type, notnull, pk, hidden, dflt_value }, values, aloneInKey) {
  // SQLite numbers the rows itself here.
  const isRowId = pk > 0 && aloneInKey && /^integer$/i.test(type);
  const column = { name, type, unset: dflt_value !== null || isRowId ? DEFAULT : null };
  if (hidden) return { ...column, why: "The database makes this value" };
  if (!type || /^(blob|any)$/i.test(type)) return { ...column, why: type ? "Binary values cannot be edited here" : "The column has no type" };
  return { ...column, editor: { ...editorFor(type, values), nullable: !notnull && !pk } };
}

const DATES = [
  [/^date$/i, "date", /^\d{4}-\d\d-\d\d$/],
  [/^time$/i, "time", /^\d\d:\d\d(:\d\d(\.\d+)?)?$/],
  [/^(datetime|timestamp)/i, "datetime", /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/],
];

function editorFor(type, values) {
  if (isNumber(type)) return { type: "number" };
  if (/^bool/i.test(type)) return { type: "select", options: [{ value: "1", label: "1 (true)" }, { value: "0", label: "0 (false)" }] };
  if (/^json/i.test(type)) return { type: "json" };
  for (const [name, editor, format] of DATES) {
    if (name.test(type)) return { type: values.every((value) => value === null || format.test(value)) ? editor : "text" };
  }
  return { type: /text|clob/i.test(type) ? "multiline" : "text" };
}

/** Which columns tell the rows apart, or why the rows cannot be edited. */
function keyOf(db, table) {
  const { type } = db.prepare("SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(table);
  if (type === "view") return { why: "A view cannot be edited here. Edit its tables." };
  if (type !== "table") return { why: "The rows of a virtual table cannot be edited here." };
  const columns = columnsOf(db, table);
  const primary = columns.filter((column) => column.pk).sort((a, b) => a.pk - b.pk);
  if (primary.length) return { key: primary.map((column) => column.name) };
  const filled = new Set(columns.filter((column) => column.notnull).map((column) => column.name));
  const unique = db
    .prepare(`SELECT name FROM pragma_index_list(?) WHERE "unique" AND NOT partial ORDER BY name`)
    .all(table)
    .map((index) => db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(index.name).map((part) => part.name))
    .filter((names) => names.every((name) => filled.has(name)))
    .sort((a, b) => a.length - b.length);
  return unique.length ? { key: unique[0] } : { why: NO_KEY };
}

function foreignKeys(db) {
  const parts = db
    .prepare(
      `SELECT m.name AS tab, f.id, f."table" AS target, f."from" AS col, f."to" AS target_col
       FROM sqlite_schema m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table' ORDER BY m.name, f.id, f.seq`,
    )
    .all();
  const names = new Map(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => [name.toLowerCase(), name]));
  return Object.values(Object.groupBy(parts, (part) => JSON.stringify([part.tab, part.id]))).map((key) => {
    // The key can name a table that does not exist, or in other letters.
    const target = names.get(key[0].target.toLowerCase()) ?? key[0].target;
    // Without columns the key points to the primary key.
    const primary = () => db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk ORDER BY pk").all(target).map(({ name }) => name);
    const to = key[0].target_col === null ? primary() : key.map((part) => part.target_col);
    return { name: "", from: { schema: "main", table: key[0].tab, columns: key.map((part) => part.col) }, to: { schema: "main", table: target, columns: to } };
  });
}

/**
 * A file that is open for reading can still be copied to another place with VACUUM INTO, and ATTACH opens other files.
 * A view can only be made from a query, so SQLite refuses everything else here. The view itself is never made.
 */
function onlyQuery(db, sql) {
  try {
    one(db, `CREATE TEMP VIEW query AS ${sql}`);
  } catch (error) {
    throw new Error(`${error.message}\nOnly one SELECT, VALUES or WITH … SELECT can run here.`);
  }
}

/** SQLite prepares only the first command of a text and says nothing about the rest. */
function one(db, sql) {
  if (!hasCommand(db, sql)) throw new Error("There is no command to run");
  const statement = db.prepare(sql);
  if (hasCommand(db, sql.slice(statement.sourceSQL.length))) throw new Error("Only one command can run at a time");
  return statement;
}

function hasCommand(db, sql) {
  try {
    return db.prepare(sql).sourceSQL !== "";
  } catch (error) {
    // A text without a command, like a comment, gives a statement that is already finished.
    return error.code !== "ERR_INVALID_STATE";
  }
}

function columnsOf(db, table) {
  const HIDDEN = 1;
  const columns = db.prepare("SELECT * FROM pragma_table_xinfo(?)").all(table);
  if (!columns.length) throw new Error(`There is no table ${table}`);
  return columns.filter((column) => column.hidden !== HIDDEN);
}

const names = (statement) => statement.columns().map((column) => column.name);

function values(statement, params = []) {
  statement.setReturnArrays(true);
  statement.setReadBigInts(true);
  return statement.iterate(...params);
}

function firstRows(statement, limits, params) {
  const page = new Page(limits);
  for (const row of values(statement, params)) if (!page.add(row)) break;
  return page.answer(names(statement));
}

process.once("message", ({ method, file, params, limits }) => {
  let answer;
  try {
    answer = { result: methods[method](file, params, limits) };
  } catch (error) {
    answer = { error: error.message };
  }
  process.send(answer, () => process.exit());
});
