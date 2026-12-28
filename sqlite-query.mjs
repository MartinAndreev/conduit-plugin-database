// Started by sqlite.mjs. Runs one request and ends.
import { DatabaseSync } from "node:sqlite";
import { Page, quote } from "./page.mjs";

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
    return { tables: found.slice(0, limits.tables), more: found.length > limits.tables };
  },

  describe(file, { table }, limits) {
    const db = open(file, true);
    const all = (sql, ...params) => db.prepare(sql).all(...params);
    const cut = (text) => text?.slice(0, limits.chars) ?? null;
    const list = (columns) => columns.map((column) => column ?? "(expression)").join(", ");

    const columns = columnsOf(db, table);
    const primary = columns.filter((column) => column.pk).sort((a, b) => a.pk - b.pk);
    const foreign = Object.values(Object.groupBy(all("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq", table), (key) => key.id));
    return {
      columns: columns.map(({ name, type, notnull, dflt_value }) => ({
        name,
        type,
        nullable: !notnull,
        default: cut(dflt_value),
      })),
      keys: [
        ...(primary.length ? [{ name: "", definition: `PRIMARY KEY (${list(primary.map((column) => column.name))})` }] : []),
        ...foreign.map((parts) => {
          const target = parts[0].to === null ? "" : ` (${list(parts.map((part) => part.to))})`;
          return { name: "", definition: `FOREIGN KEY (${list(parts.map((part) => part.from))}) REFERENCES ${parts[0].table}${target}` };
        }),
      ],
      indexes: all(
        `SELECT l.name, l."unique", s.sql FROM pragma_index_list(?) l
         LEFT JOIN sqlite_schema s ON s.type = 'index' AND s.name = l.name ORDER BY l.name`,
        table,
      ).map((index) => {
        const parts = all("SELECT name FROM pragma_index_info(?) ORDER BY seqno", index.name).map((part) => part.name);
        return { name: index.name, definition: cut(index.sql) ?? `${index.unique ? "UNIQUE " : ""}(${list(parts)})` };
      }),
    };
  },

  rows(file, { table, offset = 0, sort }, limits) {
    const db = open(file, true);
    const cut = columnsOf(db, table).map(({ name }) => {
      const value = `t.${quote(name)}`;
      return `CASE typeof(${value}) WHEN 'blob' THEN '(' || length(${value}) || ' bytes)'
        ELSE substr(${value}, 1, ${limits.chars + 1}) END AS ${quote(name)}`;
    });
    const order = sort ? `ORDER BY t.${quote(sort.column)} ${sort.direction === "desc" ? "DESC" : "ASC"}` : "";
    const statement = db.prepare(`SELECT ${cut.join(", ")} FROM main.${quote(table)} AS t ${order} LIMIT ? OFFSET ?`);
    return firstRows(statement, limits, [limits.rows + 1, offset]);
  },
};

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
