import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { editingTests } from "./editing.mjs";
import { startPlugin, wait } from "./plugin.mjs";
import { openTable } from "./sheet.mjs";

const folder = mkdtempSync(join(tmpdir(), "database-plugin-"));
const file = join(folder, "shop.db");
const other = join(folder, "other.db");
const plugin = startPlugin();

const sql = (method, connection, text, more) => plugin.call(method, { connection, sql: text, ...more });

before(async () => {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'x', photo BLOB);
    CREATE TABLE orders (customer INTEGER REFERENCES customers (id), line INTEGER, PRIMARY KEY (customer, line)) WITHOUT ROWID;
    CREATE UNIQUE INDEX by_name ON customers (name);
    CREATE VIEW names AS SELECT name FROM customers;
    CREATE TABLE "odd ""name" ("a b" INTEGER);
    INSERT INTO "odd ""name" VALUES (2), (10), (1);
    WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
    INSERT INTO customers SELECT i, 'name ' || i, zeroblob(i) FROM n;
    CREATE TABLE long (text TEXT);
    INSERT INTO long VALUES (printf('%.*c', 5000000, 'x')), (NULL);
  `);
  db.close();
  new DatabaseSync(other).exec("CREATE TABLE secret (a); INSERT INTO secret VALUES (42)");
  await plugin.open("reader", "read", { kind: "sqlite", file });
  await plugin.open("writer", "write", { kind: "sqlite", file });
});

after(async () => {
  await plugin.stop();
  rmSync(folder, { recursive: true });
});

test("lists connections without their fields", async () => {
  assert.deepEqual(await plugin.call("databases.list"), [
    { id: "id-reader", name: "reader", kind: "sqlite", access: "read" },
    { id: "id-writer", name: "writer", kind: "sqlite", access: "write" },
  ]);
});

test("lists and describes tables", async () => {
  const { tables, more } = await plugin.call("tables.list", { connection: "reader" });
  assert.deepEqual(
    tables.map(({ name, kind }) => `${name}: ${kind}`),
    ["customers: table", "long: table", "names: view", 'odd "name: table', "orders: table"],
  );
  assert.equal(more, false);
  assert.equal((await plugin.call("tables.list", { connection: "reader", filter: "ORD" })).tables.length, 1);

  const customers = await plugin.call("tables.describe", { connection: "reader", table: "customers" });
  assert.deepEqual(customers.columns[1], { name: "name", type: "TEXT", nullable: false, default: "'x'" });
  assert.deepEqual(customers.indexes, [{ name: "by_name", definition: "CREATE UNIQUE INDEX by_name ON customers (name)" }]);
  const orders = await plugin.call("tables.describe", { connection: "reader", table: "orders" });
  assert.deepEqual(
    orders.keys.map((key) => key.definition),
    ["PRIMARY KEY (customer, line)", "FOREIGN KEY (customer) REFERENCES customers (id)"],
  );
  await assert.rejects(plugin.call("tables.describe", { connection: "reader", table: "none" }), /There is no table none/);
});

test("reads a table page by page and cuts long values", async () => {
  const page = (offset) => plugin.call("tables.rows", { connection: "reader", table: "customers", offset });
  const first = await page(0);
  assert.equal(first.rows.length, 100);
  assert.equal(first.more, true);
  assert.deepEqual(first.rows[1], ["2", "name 2", "(2 bytes)"]);
  const last = await page(200);
  assert.equal(last.rows.length, 50);
  assert.equal(last.more, false);

  const odd = await plugin.call("tables.rows", {
    connection: "reader",
    table: 'odd "name',
    sort: { column: "a b", direction: "desc" },
  });
  assert.deepEqual(odd.rows, [["10"], ["2"], ["1"]]);

  const long = await plugin.call("tables.rows", { connection: "reader", table: "long" });
  assert.equal(long.rows[0][0].length, 301);
  assert.equal(long.rows[1][0], null);
  assert.match(long.note, /are cut/);
});

test("runs queries with a limit", async () => {
  const query = "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i, i AS i FROM n; -- endless";
  const panel = await sql("sql.read", "reader", query);
  assert.deepEqual([panel.rows.length, panel.columns], [500, ["i", "i"]]);
  const agent = await sql("agent.read", "reader", query);
  assert.equal(agent.rows.length, 100);
  assert.match(agent.note, /Only the first 100/);
  assert.deepEqual((await sql("sql.read", "reader", "SELECT 9007199254740993, x'0102', NULL")).rows, [["9007199254740993", "(2 bytes)", null]]);
  assert.match((await sql("agent.read", "reader", "SELECT * FROM customers WHERE id = 1", { explain: true })).rows[0][0], /SEARCH customers/);
});

// Each of these has to fail for the read tool, also on a connection that allows writing.
const writes = [
  "DELETE FROM customers",
  "INSERT INTO customers (name) VALUES ('new') RETURNING id",
  "WITH a AS (SELECT 1) DELETE FROM customers",
  "SELECT 1; DELETE FROM customers",
  "SELECT 1); DELETE FROM customers; --",
  "DROP TABLE customers",
  "CREATE TABLE new (a)",
  "CREATE TEMP TABLE new (a)",
  "PRAGMA writable_schema = ON",
  "PRAGMA query_only = OFF",
  "PRAGMA user_version = 7",
  "PRAGMA journal_mode = WAL",
  "BEGIN IMMEDIATE",
  "VACUUM",
  `VACUUM INTO '${join(folder, "copy.db")}'`,
  `ATTACH '${other}' AS other`,
  `ATTACH 'file:${join(folder, "made.db")}?mode=rwc' AS made`,
  "SELECT load_extension('evil')",
  "REINDEX",
  "ANALYZE",
  "EXPLAIN DELETE FROM customers",
];

test("reading never changes anything", async () => {
  const before = { bytes: readFileSync(file), files: readdirSync(folder) };
  for (const connection of ["reader", "writer"]) {
    for (const text of writes) {
      for (const explain of [false, true]) {
        if (explain && text.includes("load_extension")) continue; // A plan does not call the function.
        await assert.rejects(sql("sql.read", connection, text, { explain }), Error, text);
      }
    }
  }
  assert.ok(before.bytes.equals(readFileSync(file)));
  assert.deepEqual(readdirSync(folder), before.files);
});

test("a read-only file alone would not stop VACUUM INTO and ATTACH", () => {
  const db = new DatabaseSync(file, { readOnly: true });
  assert.throws(() => db.exec("DELETE FROM customers"), /readonly/);
  db.exec(`VACUUM INTO '${join(folder, "copy.db")}'`);
  db.exec(`ATTACH '${other}' AS other`);
  assert.ok(readdirSync(folder).includes("copy.db"));
});

test("writes only on a connection that allows it", async () => {
  await assert.rejects(sql("sql.write", "reader", "DELETE FROM customers"), /only for reading/);
  await sql("sql.write", "writer", "CREATE TABLE numbers (i INTEGER)");
  const many = "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO numbers SELECT i FROM n RETURNING i";
  assert.equal((await sql("sql.write", "writer", many)).rows.length, 500);
  assert.equal((await sql("agent.write", "writer", "UPDATE numbers SET i = 0")).changed, 2000);
  await assert.rejects(sql("sql.write", "writer", "SELECT 1; DELETE FROM numbers"), /Only one command/);
  await assert.rejects(sql("sql.write", "writer", "-- nothing"), /no command/);
  assert.deepEqual((await sql("sql.read", "writer", "SELECT count(*) FROM numbers")).rows, [["2000"]]);
});

const endless = "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n";

test("stops a query and answers other calls meanwhile", { timeout: 20_000 }, async () => {
  const stop = new AbortController();
  const query = plugin.call("sql.read", { connection: "reader", sql: endless }, stop.signal);
  await wait(300);
  assert.equal((await sql("sql.read", "reader", "SELECT 1")).rows.length, 1);
  stop.abort();
  await assert.rejects(query, /^Error: Stopped$/);
});

test("a stopped change leaves the file as it was", { timeout: 20_000 }, async () => {
  const stop = new AbortController();
  const insert = "INSERT INTO numbers WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n";
  const change = plugin.call("sql.write", { connection: "writer", sql: insert }, stop.signal);
  await wait(2500);
  assert.ok(readdirSync(folder).includes("shop.db-journal"));
  stop.abort();
  await assert.rejects(change, /^Error: Stopped$/);
  assert.deepEqual((await sql("sql.read", "reader", "SELECT count(*) FROM numbers")).rows, [["2000"]]);
});

const run = (...commands) => {
  const db = new DatabaseSync(file);
  for (const command of commands) db.exec(command);
  db.close();
};

editingTests({
  plugin,
  schema: "main",
  quote: (name) => `"${name.replaceAll('"', '""')}"`,
  run: async (...commands) => run(...commands),
  rows: async (query) => (await sql("sql.read", "reader", query)).rows,
});

test("editing: values keep their kind, whatever the type of the column says", async () => {
  run(
    `CREATE TABLE kinds (id INTEGER PRIMARY KEY, number INTEGER, exact DECIMAL(10, 2), real REAL, day DATE, odd DATE, words TEXT, bytes BLOB, free, mixed TEXT, twice INT AS (number * 2))`,
    `INSERT INTO kinds VALUES (1, 9223372036854775807, 0.1, 1e300, '2026-01-02', 'soon', '5', x'00ff', 5, x'01'), (2, 1, 5, 1.0, NULL, 1767312000, NULL, NULL, 'x', 'text')`,
    `CREATE TABLE any_key (k PRIMARY KEY, v TEXT)`,
    `INSERT INTO any_key VALUES (5, 'number'), ('5', 'text'), (5.5, 'real'), (x'35', 'blob'), ('it''s', 'quote'), (NULL, 'nothing')`,
  );
  const kinds = await openTable(plugin, "writer", "main", "kinds");
  const [one, two] = kinds.page.rows;
  assert.deepEqual(
    kinds.page.fields.map((field) => field.editor?.type),
    ["number", "number", "number", "number", "date", "text", "multiline", undefined, undefined, "multiline", undefined],
  );
  assert.deepEqual([one.values.number, one.values.real, two.values.real], ["9223372036854775807", "1e+300", "1.0"]);
  assert.deepEqual(one.locked.includes("mixed"), true, "a cell with bytes");
  await kinds.set(one, "number", "-9223372036854775808");
  await kinds.set(one, "exact", "0.25");
  await kinds.set(one, "real", null);
  await kinds.set(one, "words", "7");
  await kinds.set(two, "words", "");
  await kinds.save();
  assert.deepEqual((await sql("sql.read", "reader", "SELECT number, exact, real, quote(words), typeof(number), typeof(exact) FROM kinds")).rows, [
    ["-9223372036854775808", "0.25", null, "'7'", "integer", "real"],
    ["1", "5", "1", "''", "integer", "integer"],
  ]);

  const keys = await openTable(plugin, "writer", "main", "any_key");
  assert.equal(keys.row("v", "nothing").key, null, "a row whose key is NULL");
  for (const name of ["number", "text", "real", "blob", "quote"]) await keys.set(keys.row("v", name), "v", `${name}!`);
  await keys.save();
  assert.deepEqual(
    (await sql("sql.read", "reader", "SELECT typeof(k), v FROM any_key ORDER BY rowid")).rows.map((row) => row.join(" ")),
    ["integer number!", "text text!", "real real!", "blob blob!", "text quote!", "null nothing"],
  );
});

test("shows the schema with keys in both directions", async () => {
  run("CREATE TRIGGER watch AFTER DELETE ON orders BEGIN SELECT 1; END");
  assert.deepEqual((await plugin.call("schemas.objects", { connection: "reader", schema: "main" })).objects, [{ kind: "trigger", name: "watch" }]);
  const { links, create } = await plugin.call("tables.describe", { connection: "reader", table: "customers" });
  const link = { name: "", from: { schema: "main", table: "orders", columns: ["customer"] }, to: { schema: "main", table: "customers", columns: ["id"] } };
  assert.deepEqual(links, [link]);
  assert.match(create, /^CREATE TABLE customers/);
  const map = await plugin.call("schemas.diagram", { connection: "reader", schema: "main" });
  assert.deepEqual(map.links, [link]);
  assert.deepEqual(map.tables.find(({ name }) => name === "orders").columns[0], { name: "customer", type: "INTEGER", key: "primary" });
});

test("explains what is wrong", async () => {
  await assert.rejects(sql("sql.read", "reader", "SELECT wrong"), /no such column: wrong/);
  await assert.rejects(sql("sql.read", "reader", "  "), /no SQL or command/);
  await assert.rejects(sql("sql.read", "none", "SELECT 1"), /no connection “none”/);
  await plugin.open("missing", "write", { kind: "sqlite", file: join(folder, "missing.db") });
  await assert.rejects(plugin.call("tables.list", { connection: "missing" }), /does not exist$/);
  writeFileSync(join(folder, "text.db"), "This is only text, long enough to be read as the header of a database file, or so it seems.");
  await plugin.open("text", "read", { kind: "sqlite", file: join(folder, "text.db") });
  await assert.rejects(plugin.call("tables.list", { connection: "text" }), /not a database/);
});

test("ends its queries when Conduit goes away", { timeout: 20_000 }, async () => {
  const second = startPlugin();
  await second.open("reader", "read", { kind: "sqlite", file });
  second.call("sql.read", { connection: "reader", sql: endless }).catch(() => {});
  await wait(300);
  await second.stop();
  assert.equal(second.child.exitCode, 0);
});
