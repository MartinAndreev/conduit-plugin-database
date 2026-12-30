import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import mysql from "../vendor/mysql2.cjs";
import { editingTests } from "./editing.mjs";
import { startPlugin, wait } from "./plugin.mjs";
import { openTable } from "./sheet.mjs";

const address = process.env.TEST_MYSQL;
const skip = address ? false : "Set TEST_MYSQL=mysql://root:password@localhost:3306 to run the MySQL tests";

describe("MySQL", { skip }, () => {
  const url = new URL(address ?? "mysql://localhost");
  const password = decodeURIComponent(url.password);
  const base = { kind: "mysql", host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username), password };
  const database = `plugin_test_${process.pid}`;
  const plugin = startPlugin();
  const sql = (method, connection, text, more) => plugin.call(method, { connection, sql: text, ...more });

  /** Runs commands past the plugin, all on one connection. */
  const admin = (...commands) => adminOf(database, commands);

  async function adminOf(name, commands) {
    const { host, port, user } = base;
    const connection = mysql.createConnection({ host, port, user, password, database: name, allowPublicKeyRetrieval: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true });
    const run = (text) => new Promise((resolve, reject) => connection.query(text, (error, rows) => (error ? reject(error) : resolve(rows))));
    try {
      let rows;
      for (const command of commands) rows = await run(command);
      return rows;
    } finally {
      connection.destroy();
    }
  }

  before(async () => {
    await adminOf(undefined, [`CREATE DATABASE ${database}`]);
    await admin(
      "SET SESSION cte_max_recursion_depth = 100000",
      "CREATE TABLE customers (id int AUTO_INCREMENT PRIMARY KEY, name varchar(50) NOT NULL DEFAULT 'x' UNIQUE, big decimal(40, 10), made datetime(6), ok boolean)",
      `INSERT INTO customers WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
       SELECT i, CONCAT('name ', i), 12345678901234567890.10, '2026-01-02 03:04:05.123456', TRUE FROM n`,
      "CREATE TABLE `a table` (customer int, `a b` int, INDEX odd_index (`a b`), CONSTRAINT buys FOREIGN KEY (customer) REFERENCES customers (id))",
      "INSERT INTO `a table` VALUES (1, 2), (2, 10), (3, 1)",
      "CREATE VIEW names AS SELECT name FROM customers",
      "CREATE TABLE old_engine (id int PRIMARY KEY, a int) ENGINE=MyISAM",
      "INSERT INTO old_engine VALUES (1, 1)",
      "CREATE TABLE numbers (i int)",
      "CREATE FUNCTION removes() RETURNS int DETERMINISTIC MODIFIES SQL DATA BEGIN DELETE FROM `a table`; RETURN 1; END",
      "CREATE FUNCTION counts() RETURNS int DETERMINISTIC READS SQL DATA RETURN (SELECT COUNT(*) FROM customers)",
      "CREATE PROCEDURE ends_transaction() BEGIN COMMIT; START TRANSACTION READ WRITE; DELETE FROM `a table`; COMMIT; SELECT 1; END",
      "CREATE PROCEDURE two_answers() BEGIN SELECT 1 AS a; SELECT 2 AS b; END",
    );
    await plugin.open("reader", "read", { ...base, database });
    await plugin.open("writer", "write", { ...base, database });
  });

  after(async () => {
    await plugin.stop();
    await admin(`DROP DATABASE ${database}`);
  });

  test("lists and describes tables", async () => {
    const { tables, current } = await plugin.call("tables.list", { connection: "reader" });
    assert.equal(current, database);
    assert.deepEqual(
      tables.filter(({ schema }) => schema === database).map(({ name, kind }) => `${name}: ${kind}`),
      ["a table: table", "customers: table", "names: view", "numbers: table", "old_engine: table"],
    );
    const customers = await plugin.call("tables.describe", { connection: "reader", schema: database, table: "customers" });
    assert.deepEqual(customers.columns[1], { name: "name", type: "varchar(50)", nullable: false, default: "x" });
    assert.deepEqual(
      customers.keys.map((key) => key.definition),
      ["PRIMARY KEY (id)", "UNIQUE (name)"],
    );
    assert.match(customers.create, /^CREATE TABLE `customers`/);
    const link = { name: "buys", from: { schema: database, table: "a table", columns: ["customer"] }, to: { schema: database, table: "customers", columns: ["id"] } };
    assert.deepEqual(customers.links, [link]);
    const odd = await plugin.call("tables.describe", { connection: "reader", table: "a table" });
    assert.deepEqual([odd.links, odd.keys.at(-1).definition], [[link], "FOREIGN KEY (customer) REFERENCES customers (id)"]);
    assert.ok(odd.indexes.some(({ name, definition }) => name === "odd_index" && definition === "BTREE (a b)"));
    await assert.rejects(plugin.call("tables.describe", { connection: "reader", table: "nope" }), /There is no table nope/);
  });

  test("shows a schema", async () => {
    const { objects } = await plugin.call("schemas.objects", { connection: "reader", schema: database });
    assert.deepEqual(
      objects.map(({ kind, name }) => `${kind} ${name}`),
      ["function counts", "function removes", "procedure ends_transaction", "procedure two_answers"],
    );
    const { tables, links } = await plugin.call("schemas.diagram", { connection: "reader", schema: database });
    assert.deepEqual(tables.find(({ name }) => name === "a table").columns, [{ name: "customer", type: "int", key: "foreign" }, { name: "a b", type: "int" }]);
    assert.equal(links.length, 1);
  });

  test("reads a table page by page", async () => {
    const page = (offset) => plugin.call("tables.rows", { connection: "reader", schema: database, table: "customers", offset });
    const first = await page();
    assert.deepEqual([first.rows.length, first.more], [100, true]);
    assert.deepEqual(first.rows[1], ["2", "name 2", "12345678901234567890.1000000000", "2026-01-02 03:04:05.123456", "1"]);
    const last = await page(200);
    assert.deepEqual([last.rows.length, last.more, last.rows[0][0]], [50, false, "201"]);
    const sorted = await plugin.call("tables.rows", { connection: "reader", schema: database, table: "a table", sort: { column: "a b", direction: "desc" } });
    assert.deepEqual(
      sorted.rows.map((row) => row[1]),
      ["10", "2", "1"],
    );
  });

  test("runs queries with a limit", async () => {
    const many = "SELECT a.id, b.id FROM customers a, customers b, customers c";
    const panel = await sql("sql.read", "reader", `${many}; -- many`);
    assert.deepEqual([panel.rows.length, panel.columns, panel.more], [500, ["id", "id"], true]);
    const agent = await sql("agent.read", "reader", many);
    assert.equal(agent.rows.length, 100);
    assert.match(agent.note, /Only the first 100/);
    assert.deepEqual((await sql("sql.read", "reader", "SELECT 1 AS a WHERE false")).columns, ["a"]);
    assert.deepEqual((await sql("sql.read", "reader", "SELECT 18446744073709551615, 0.10, NULL, '', x'00ff'")).rows[0], ["18446744073709551615", "0.10", null, "", "(2 bytes)"]);
    assert.ok((await sql("sql.read", "reader", "SHOW TABLES")).rows.length > 4);
    assert.match((await sql("agent.read", "reader", "SELECT * FROM customers", { explain: true })).rows[0][0], /Table scan/);
    assert.deepEqual((await sql("sql.read", "reader", "SELECT counts()")).rows, [["250"]]);
  });

  test("a full page ends the query in the database", { timeout: 20_000 }, async () => {
    await sql("sql.read", "reader", "SELECT a.id AS endless FROM customers a, customers b, customers c, customers d");
    await activeIs(0, "endless");
  });

  test("huge values neither fill the memory nor end the process", { timeout: 60_000 }, async () => {
    const wide = await sql("sql.read", "reader", "SELECT REPEAT('x', 1000000) FROM customers");
    assert.ok(wide.rows.every(([text]) => text.length === 301));
    assert.equal((await sql("sql.read", "reader", "SELECT 1")).rows.length, 1);
  });

  // Each of these has to fail for the read tool, also on a connection that allows writing and for root.
  const file = `/var/lib/mysql-files/${database}`;
  const writes = [
    "DELETE FROM `a table`",
    "INSERT INTO customers (name) VALUES ('new')",
    "REPLACE INTO customers (id, name) VALUES (1, 'new')",
    "UPDATE customers SET name = 'x' WHERE id = 1",
    "WITH gone AS (SELECT 1 AS id) DELETE FROM customers WHERE id IN (SELECT id FROM gone)",
    "CREATE TABLE copy AS SELECT 1",
    "CREATE TEMPORARY TABLE copy (a int)",
    "TRUNCATE `a table`",
    "DROP TABLE `a table`",
    "ALTER TABLE customers ADD COLUMN extra int",
    "RENAME TABLE customers TO other",
    "COMMIT",
    "COMMIT; DELETE FROM `a table`",
    "SELECT 1; COMMIT; DELETE FROM `a table`",
    "SELECT 1; DELETE FROM `a table`",
    "ROLLBACK",
    "BEGIN",
    "START TRANSACTION READ WRITE",
    "SET TRANSACTION READ WRITE",
    "SET SESSION TRANSACTION READ WRITE",
    "SET SESSION transaction_read_only = 0",
    "SET autocommit = 1",
    "SET GLOBAL max_connections = 77",
    "SET PERSIST max_connections = 77",
    "SELECT removes()",
    "SELECT * FROM customers WHERE id = removes()",
    "CALL ends_transaction()",
    "CALL two_answers()",
    "DO removes()",
    `SELECT 1 INTO OUTFILE '${file}'`,
    `SELECT 1 INTO DUMPFILE '${file}'`,
    `SELECT * FROM customers INTO OUTFILE '${file}'`,
    "SELECT 1 INTO @a",
    "LOAD DATA INFILE '/etc/passwd' INTO TABLE customers",
    "LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE customers",
    "/*!50000 DELETE FROM `a table` */",
    "/*!50000 COMMIT */",
    "SELECT * FROM customers FOR UPDATE",
    "LOCK TABLES customers WRITE",
    "FLUSH TABLES",
    "FLUSH TABLES WITH READ LOCK",
    "RESET BINARY LOGS AND GTIDS",
    "KILL 1",
    "SHUTDOWN",
    "PREPARE change_it FROM 'DELETE FROM `a table`'",
    "EXECUTE change_it",
    "HANDLER customers OPEN",
    "CREATE USER someone",
    "GRANT ALL ON *.* TO someone",
    "INSTALL COMPONENT 'file://component_validate_password'",
    "XA START 'a'",
    "ANALYZE TABLE customers",
    "OPTIMIZE TABLE customers",
    "REPAIR TABLE old_engine",
    "CHECK TABLE customers",
    "CACHE INDEX old_engine IN DEFAULT",
    "CREATE DATABASE made",
    "DROP FUNCTION removes",
    "EXPLAIN ANALYZE DELETE FROM `a table`",
    "EXPLAIN ANALYZE SELECT removes()",
    "ANALYZE DELETE FROM `a table`", // Dangerous only for a plan, where it makes EXPLAIN ANALYZE DELETE.
    "ANALYZE SELECT removes()",
    "ANALYZE FORMAT=TREE DELETE FROM `a table`",
  ];
  const state = () =>
    admin(
      `SELECT (SELECT COUNT(*) FROM customers) AS customers, (SELECT GROUP_CONCAT(name) FROM customers WHERE id < 5) AS names, (SELECT COUNT(*) FROM \`a table\`) AS odd,
         (SELECT GROUP_CONCAT(TABLE_NAME ORDER BY 1) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${database}') AS tables,
         (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '${database}') AS columns, (SELECT COUNT(*) FROM mysql.user) AS users,
         (SELECT COUNT(*) FROM mysql.component) AS components, @@GLOBAL.max_connections AS connections, LOAD_FILE('${file}') AS file`,
    );

  test("reading never changes anything", { timeout: 60_000 }, async () => {
    const before = await state();
    for (const connection of ["reader", "writer"]) {
      for (const text of writes) {
        await assert.rejects(sql("sql.read", connection, text), Error, text);
        // Making a plan does not run a command, so some of them may work.
        await sql("sql.read", connection, text, { explain: true }).catch(() => {});
      }
    }
    assert.deepEqual(await state(), before);
  });

  test("a read-only transaction alone would not stop these", async () => {
    await admin("CREATE TABLE victim (a int)", "START TRANSACTION READ ONLY", `SELECT 1 INTO OUTFILE '${file}_alone'`);
    assert.equal(String((await admin(`SELECT LOAD_FILE('${file}_alone') AS file`))[0].file), "1\n");
    await admin("START TRANSACTION READ ONLY", "COMMIT", "DROP TABLE victim");
    await admin("INSERT INTO numbers VALUES (1)", "START TRANSACTION READ ONLY", "CREATE PROCEDURE ends() BEGIN COMMIT; DELETE FROM numbers; END");
    await admin("START TRANSACTION READ ONLY", "CALL ends()");
    assert.deepEqual((await admin("SELECT COUNT(*) AS count FROM numbers")).map(({ count }) => Number(count)), [0]);
  });

  test("a server cannot ask for files of this computer", async () => {
    await assert.rejects(sql("sql.write", "writer", "LOAD DATA LOCAL INFILE '/etc/hosts' INTO TABLE customers"), /./);
    assert.deepEqual((await admin("SELECT COUNT(*) AS count FROM customers")).map(({ count }) => Number(count)), [250]);
  });

  test("writes only on a connection that allows it", async () => {
    await assert.rejects(sql("sql.write", "reader", "DELETE FROM `a table`"), /only for reading/);
    await sql("sql.write", "writer", "INSERT INTO numbers SELECT id FROM customers");
    const update = await sql("agent.write", "writer", "UPDATE numbers SET i = 0 WHERE i > 0");
    assert.equal(update.changed, 250);
    assert.deepEqual((await sql("sql.write", "writer", "CALL two_answers()")).rows[0], ["1"]);
    await assert.rejects(sql("sql.write", "writer", "DELETE FROM numbers; DELETE FROM customers"), /Only one command/);
    assert.equal((await sql("sql.read", "reader", "SELECT COUNT(*) FROM numbers")).rows[0][0], "250");
    await sql("sql.write", "writer", "TRUNCATE numbers");
  });

  async function activeIs(count, text) {
    const query = `SELECT ID FROM information_schema.PROCESSLIST WHERE INFO LIKE '%${text}%' AND ID <> CONNECTION_ID()`;
    let found;
    for (let i = 0; i < 40 && found !== count; i++) {
      await wait(50);
      found = (await admin(query)).length;
    }
    assert.equal(found, count);
  }

  test("stops a query in the database", { timeout: 20_000 }, async () => {
    const stop = new AbortController();
    const slow = "SELECT SUM(a.id * b.id * c.id) AS slow_one FROM customers a, customers b, customers c, customers d, customers e";
    const query = plugin.call("sql.read", { connection: "reader", sql: slow }, stop.signal);
    await activeIs(1, "slow_one");
    stop.abort();
    await assert.rejects(query, /^Error: Stopped$/);
    await activeIs(0, "slow_one");
  });

  test("a stopped change is undone", { timeout: 20_000 }, async () => {
    const stop = new AbortController();
    const text = "INSERT INTO numbers SELECT a.id FROM customers a, customers b, customers c, customers d";
    const change = plugin.call("sql.write", { connection: "writer", sql: text }, stop.signal);
    await activeIs(1, "INSERT INTO numbers");
    stop.abort();
    await assert.rejects(change, /^Error: Stopped$/);
    await activeIs(0, "INSERT INTO numbers");
    assert.equal((await sql("sql.read", "reader", "SELECT COUNT(*) FROM numbers")).rows[0][0], "0");
  });

  editingTests({
    plugin,
    schema: database,
    quote: (name) => `\`${name.replaceAll("`", "``")}\``,
    run: (...commands) => admin(...commands.map((text) => text.replaceAll("\\", "\\\\"))),
    rows: async (query) => (await sql("sql.read", "reader", query)).rows,
  });

  test("editing: values of all types come back as they were", async () => {
    await admin(
      `CREATE TABLE types (id bigint unsigned AUTO_INCREMENT PRIMARY KEY, big bigint unsigned, exact decimal(60, 30), real8 double, real4 float, made datetime(6), stamp timestamp(6) NULL,
         day date, at time(6), y year, ok boolean, bits bit(10), doc json, mood enum('good', 'it''s bad', 'a,b'), many set('a', 'b'), bytes varbinary(10), place point,
         latin varchar(10) CHARACTER SET latin1, twice int GENERATED ALWAYS AS (2) STORED, short varchar(3) NOT NULL DEFAULT 'a')`,
      `INSERT INTO types (big, exact, real8, real4, made, stamp, day, at, y, ok, bits, doc, mood, many, bytes, place, latin) VALUES (18446744073709551615,
         123456789012345678901234567890.123456789012345678901234567891, 0.1, 0.1, '2026-01-02 03:04:05.123456', '2026-01-02 03:04:05.654321', '1000-01-01', '-838:59:58.000001', 2026, 1, b'1010101010',
         '{"big": 12345678901234567890}', 'it''s bad', 'a,b', x'00ff', POINT(1, 2), 'é')`,
    );
    const before = await openTable(plugin, "writer", database, "types");
    const [row] = before.page.rows;
    const why = Object.fromEntries(before.page.fields.filter((field) => field.why).map((field) => [field.name, field.why]));
    assert.deepEqual(why, { bytes: "Binary values cannot be edited here", place: "Binary values cannot be edited here", twice: "The database makes this value" });
    assert.deepEqual(before.field("mood").editor.options.map(({ value }) => value), ["good", "it's bad", "a,b"]);
    assert.deepEqual(
      ["big", "exact", "real4", "made", "at", "bits", "doc", "latin"].map((name) => row.values[name]),
      ["18446744073709551615", "123456789012345678901234567890.123456789012345678901234567891", "0.1", "2026-01-02 03:04:05.123456", "-838:59:58.000001", "682", '{"big": 12345678901234567890}', "é"],
    );
    const edited = before.page.fields.filter((field) => field.editor && field.name !== "id").map((field) => field.name);
    for (const name of edited) await before.set(row, name, name === "short" ? "b" : null);
    await before.save();
    const empty = await openTable(plugin, "writer", database, "types");
    for (const name of edited) await empty.set(empty.page.rows[0], name, row.values[name]);
    await empty.save();
    const after = await openTable(plugin, "writer", database, "types");
    assert.deepEqual(after.page.rows[0].values, row.values);
    await after.set(after.page.rows[0], "short", "too long");
    await assert.rejects(after.save(), /Data too long.*\nNothing was saved/s);
  });

  test("editing: not where the engine has no transactions", async () => {
    assert.match((await openTable(plugin, "writer", database, "old_engine")).page.why, /engine MyISAM has no transactions/);
    const changes = [{ action: "delete", key: { id: "1" }, old: {} }];
    await assert.rejects(plugin.call("changes.save", { connection: "writer", schema: database, table: "old_engine", changes }), /no transactions/);
  });

  test("explains what is wrong", async () => {
    await assert.rejects(sql("sql.read", "reader", "SELECT nope FROM customers"), /Unknown column 'nope'/);
    await assert.rejects(sql("sql.read", "reader", "UPDATE customers SET id = 1"), /READ ONLY|Only one SELECT/);
    const wrong = {
      password: [{ password: "not-the-password" }, "The user or the password is wrong"],
      port: [{ port: 1 }, "The server does not accept connections at this address and port"],
      server: [{ host: "nowhere.invalid", tls: "disable" }, "There is no server with this name"],
      base: [{ database: "nowhere" }, "There is no such database on the server"],
    };
    for (const [name, [fields, message]] of Object.entries(wrong)) {
      await plugin.open(name, "read", { ...base, database, ...fields });
      await assert.rejects(sql("sql.read", name, "SELECT 1"), { message });
    }
  });

  test("never writes the password", () => {
    assert.ok(password, "TEST_MYSQL needs a password");
    assert.equal(plugin.output().includes(password), false);
    assert.equal(plugin.output().includes("not-the-password"), false);
  });

  const noTls = skip || (process.env.TEST_MYSQL_CA ? false : "Set TEST_MYSQL_CA to the CA certificate of a server with TLS for localhost");
  test("TLS: disable, require and verify", { skip: noTls }, async () => {
    const encrypted = async (fields) => {
      await plugin.open("tls", "read", { ...base, database, host: "localhost", ...fields });
      return (await sql("sql.read", "tls", "SHOW SESSION STATUS LIKE 'Ssl_cipher'")).rows[0][1] !== "";
    };
    const ca_file = process.env.TEST_MYSQL_CA;
    assert.equal(await encrypted({}), false);
    assert.equal(await encrypted({ tls: "disable" }), false);
    assert.equal(await encrypted({ tls: "require" }), true);
    assert.equal(await encrypted({ tls: "verify", ca_file }), true);
    await assert.rejects(encrypted({ tls: "verify" }), /not trusted/);
    await assert.rejects(encrypted({ tls: "verify", ca_file, host: "127.0.0.1" }), /needs the name of the server/);
  });
});
