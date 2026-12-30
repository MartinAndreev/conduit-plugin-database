import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "../vendor/pg.cjs";
import { editingTests } from "./editing.mjs";
import { startPlugin, wait } from "./plugin.mjs";
import { openTable } from "./sheet.mjs";

const address = process.env.TEST_POSTGRES;
const skip = address ? false : "Set TEST_POSTGRES=postgres://superuser:password@localhost:5432/postgres to run the PostgreSQL tests";

describe("PostgreSQL", { skip }, () => {
  const url = new URL(address ?? "postgres://localhost");
  const password = decodeURIComponent(url.password);
  const base = {
    kind: "postgres",
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password,
  };
  const database = `plugin_test_${process.pid}`;
  /** On the computer of the server, which can be a container. */
  const target = `/tmp/${database}`;
  const plugin = startPlugin();
  const sql = (method, connection, text, more) => plugin.call(method, { connection, sql: text, ...more });

  /** Runs commands past the plugin, as the superuser. */
  async function admin(name, ...commands) {
    const client = new pg.Client({ ...base, database: name });
    await client.connect();
    try {
      let result;
      for (const command of commands) result = await client.query(command);
      return result.rows;
    } finally {
      await client.end();
    }
  }

  before(async () => {
    await admin(url.pathname.slice(1) || "postgres", `CREATE DATABASE ${database}`);
    await admin(
      database,
      `CREATE TABLE customers (id int PRIMARY KEY, name text NOT NULL DEFAULT 'x' UNIQUE, big numeric, made timestamptz, ok boolean);
       INSERT INTO customers SELECT i, 'name ' || i, 12345678901234567890.10, '2026-01-02 03:04:05.123456+00', true FROM generate_series(1, 250) i;
       CREATE SCHEMA "Odd ""schema";
       CREATE TABLE "Odd ""schema"."a table" (customer int REFERENCES customers, "a b" int);
       INSERT INTO "Odd ""schema"."a table" VALUES (1, 2), (2, 10), (3, 1);
       CREATE INDEX odd_index ON "Odd ""schema"."a table" (lower("a b"::text));
       CREATE VIEW names AS SELECT name FROM customers;
       CREATE SEQUENCE counter;
       CREATE TABLE long (text text);
       INSERT INTO long SELECT repeat('x', 1000000) FROM generate_series(1, 200);
       CREATE FUNCTION sneaky() RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS
         'BEGIN PERFORM set_config(''transaction_read_only'', ''off'', false); DELETE FROM customers; RETURN 1; END';
       CREATE FUNCTION removes() RETURNS SETOF customers LANGUAGE sql AS 'DELETE FROM customers RETURNING *';
       CREATE PROCEDURE ends_transaction() LANGUAGE plpgsql AS
         'BEGIN COMMIT; SET TRANSACTION READ WRITE; DELETE FROM customers; COMMIT; END';`,
    );
    await plugin.open("reader", "read", { ...base, database });
    await plugin.open("writer", "write", { ...base, database });
  });

  after(async () => {
    await plugin.stop();
    await admin(url.pathname.slice(1) || "postgres", `DROP DATABASE ${database} WITH (FORCE)`);
  });

  test("lists and describes tables", async () => {
    const { tables } = await plugin.call("tables.list", { connection: "reader" });
    assert.deepEqual(
      tables.map(({ schema, name, kind }) => `${schema}.${name}: ${kind}`),
      ['Odd "schema.a table: table', "public.customers: table", "public.long: table", "public.names: view"],
    );
    assert.equal((await plugin.call("tables.list", { connection: "reader", filter: "CUST" })).tables.length, 1);

    const customers = await plugin.call("tables.describe", { connection: "reader", table: "customers" });
    assert.deepEqual(customers.columns[1], { name: "name", type: "text", nullable: false, default: "'x'::text" });
    assert.deepEqual(
      customers.keys.map((key) => key.definition),
      ["PRIMARY KEY (id)", "UNIQUE (name)"],
    );
    const odd = await plugin.call("tables.describe", { connection: "reader", schema: 'Odd "schema', table: "a table" });
    assert.match(odd.keys[0].definition, /FOREIGN KEY \(customer\) REFERENCES customers\(id\)/);
    assert.match(odd.indexes[0].definition, /lower/);
    await assert.rejects(plugin.call("tables.describe", { connection: "reader", table: "a table" }), /There is no table a table/);
  });

  test("reads a table page by page and cuts long values", async () => {
    const page = (offset) => plugin.call("tables.rows", { connection: "reader", schema: "public", table: "customers", offset });
    const first = await page(0);
    assert.equal(first.rows.length, 100);
    assert.equal(first.more, true);
    assert.deepEqual(first.rows[1].slice(0, 3), ["2", "name 2", "12345678901234567890.10"]);
    assert.equal(first.rows[1][4], "true");
    const last = await page(200);
    assert.deepEqual([last.rows.length, last.more, last.rows[0][0]], [50, false, "201"]);

    const sorted = await plugin.call("tables.rows", {
      connection: "reader",
      schema: 'Odd "schema',
      table: "a table",
      sort: { column: "a b", direction: "desc" },
    });
    assert.deepEqual(
      sorted.rows.map((row) => row[1]),
      ["10", "2", "1"],
    );
    const long = await plugin.call("tables.rows", { connection: "reader", table: "long" });
    assert.equal(long.rows[0][0].length, 301);
  });

  test("runs queries with a limit", async () => {
    const panel = await sql("sql.read", "reader", "SELECT i, i AS i FROM generate_series(1, 100000000) i; -- many");
    assert.deepEqual([panel.rows.length, panel.columns, panel.more], [500, ["i", "i"], true]);
    const agent = await sql("agent.read", "reader", "SELECT i FROM generate_series(1, 1000) i");
    assert.equal(agent.rows.length, 100);
    assert.match(agent.note, /Only the first 100/);
    assert.deepEqual((await sql("sql.read", "reader", "SELECT 1 AS a WHERE false")).columns, ["a"]);
    assert.match((await sql("agent.read", "reader", "SELECT * FROM customers", { explain: true })).rows[0][0], /Seq Scan/);
  });

  test("huge values neither fill the memory nor end the process", { timeout: 60_000 }, async () => {
    const wide = await sql("sql.read", "reader", "SELECT text FROM long");
    assert.ok(wide.rows.length < 200 && wide.more);
    await assert.rejects(sql("sql.read", "reader", "SELECT repeat('x', 200000000)"), /too big/);
    assert.equal((await sql("sql.read", "reader", "SELECT 1")).rows.length, 1);
  });

  // Each of these has to fail for the read tool, also on a connection that allows writing and for a superuser.
  const writes = [
    "DELETE FROM customers",
    "INSERT INTO customers (id, name) VALUES (1000, 'new') RETURNING id",
    "WITH gone AS (DELETE FROM customers RETURNING id) SELECT * FROM gone",
    "SELECT * INTO copy FROM customers",
    "CREATE TABLE copy AS SELECT 1",
    "CREATE TEMP TABLE copy (a int)",
    "TRUNCATE customers CASCADE",
    "COMMIT",
    "COMMIT; DELETE FROM customers",
    "SELECT 1; COMMIT; DELETE FROM customers",
    "SELECT 1; DELETE FROM customers",
    "ROLLBACK",
    "END; BEGIN; DELETE FROM customers; COMMIT",
    "SET TRANSACTION READ WRITE",
    "SET transaction_read_only = off",
    "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
    "SELECT set_config('transaction_read_only', 'off', false)",
    "SELECT set_config('transaction_read_only', 'off', true), nextval('counter')",
    "SELECT removes()",
    "SELECT sneaky()",
    "SELECT nextval('counter')",
    "SELECT setval('counter', 100)",
    "SELECT query_to_xml('DELETE FROM customers RETURNING id', true, true, '')",
    `SELECT query_to_xml($$COPY (SELECT 1) TO '${target}'$$, true, true, '')`,
    "SELECT * FROM customers FOR UPDATE",
    "DO $$ BEGIN DELETE FROM customers; END $$",
    "DO $$ BEGIN COMMIT; SET TRANSACTION READ WRITE; DELETE FROM customers; COMMIT; END $$",
    `DO $$ BEGIN COPY (SELECT 1) TO '${target}'; END $$`,
    "CALL ends_transaction()",
    `COPY (SELECT 1) TO PROGRAM 'cat > ${target}'`,
    `COPY (SELECT 1) TO '${target}'`,
    "COPY customers FROM STDIN",
    "COPY customers TO STDOUT",
    "PREPARE change AS DELETE FROM customers",
    "EXECUTE change",
    "DECLARE other CURSOR WITH HOLD FOR SELECT 1",
    "FETCH ALL FROM answer",
    "ALTER SYSTEM SET work_mem = '5MB'",
    "VACUUM customers",
    "REINDEX TABLE customers",
    "LOCK TABLE customers",
    "NOTIFY channel",
    "RESET ROLE",
    "ANALYZE DELETE FROM customers", // Dangerous only for a plan, where it makes EXPLAIN ANALYZE DELETE.
    "ANALYZE CREATE TABLE copy AS SELECT 1",
    "ANALYZE SELECT sneaky()",
  ];
  /** Not refused before PostgreSQL 16, but undone, because nothing here is ever committed. */
  const undone = "SELECT lo_from_bytea(0, 'x')";
  const state = `SELECT (SELECT count(*) FROM customers) AS customers, (SELECT count(*) FROM pg_class) AS relations,
    (SELECT is_called FROM counter) AS counter, (SELECT count(*) FROM pg_largeobject_metadata) AS objects,
    (SELECT count(*) FROM pg_file_settings WHERE sourcefile LIKE '%auto.conf') AS settings`;

  const isThere = async (path) => (await admin(database, `SELECT (pg_stat_file('${path}', true)).size IS NOT NULL AS found`))[0].found;

  test("reading never changes anything", { timeout: 60_000 }, async () => {
    const before = await admin(database, state);
    for (const connection of ["reader", "writer"]) {
      for (const text of writes) {
        await assert.rejects(sql("sql.read", connection, text), Error, text);
        // Making a plan does not run a command, so some of them may work.
        await sql("sql.read", connection, text, { explain: true }).catch(() => {});
      }
      await sql("sql.read", connection, undone).catch(() => {});
    }
    assert.deepEqual(await admin(database, state), before);
    assert.equal(await isThere(target), false);
  });

  test("a read-only transaction alone would not stop a superuser from COPY TO PROGRAM", async () => {
    const program = `${target}_program`;
    const copy = `COPY (SELECT 1) TO PROGRAM 'cat > ${program}'`;
    await admin(database, "BEGIN TRANSACTION READ ONLY", copy, "ROLLBACK");
    assert.ok(await isThere(program));
    await admin(database, `COPY (SELECT 1) TO PROGRAM 'rm ${program}'`);
    await assert.rejects(admin(database, "BEGIN TRANSACTION READ ONLY", `DECLARE a CURSOR FOR ${copy}`), /syntax error/);
  });

  test("writes only on a connection that allows it", async () => {
    await assert.rejects(sql("sql.write", "reader", "DELETE FROM customers"), /only for reading/);
    await sql("sql.write", "writer", "CREATE TABLE numbers (i int)");
    const many = await sql("sql.write", "writer", "INSERT INTO numbers SELECT i FROM generate_series(1, 2000) i RETURNING i");
    assert.equal(many.rows.length, 500);
    assert.equal((await sql("sql.read", "writer", "SELECT count(*) FROM numbers")).rows[0][0], "2000");
    const update = await sql("agent.write", "writer", "UPDATE numbers SET i = 0");
    assert.deepEqual([update.command, update.changed], ["UPDATE", 2000]);
    await sql("sql.write", "writer", "DO $$ BEGIN DELETE FROM numbers; COMMIT; END $$");
    await sql("sql.write", "writer", "VACUUM numbers");
    assert.equal((await sql("sql.read", "writer", "SELECT count(*) FROM numbers")).rows[0][0], "0");
    await assert.rejects(sql("sql.write", "writer", "SELECT 1; DELETE FROM customers"), /Only one command/);
    await assert.rejects(sql("sql.write", "writer", "COPY numbers FROM STDIN"), /does not work here/);
    await sql("sql.write", "writer", "COPY customers TO STDOUT");
  });

  /** Waits a little, because the server marks a query as ended just after it answers. */
  async function activeIs(count, text) {
    const query = `SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%${text}%' AND pid <> pg_backend_pid()`;
    let found;
    for (let i = 0; i < 20 && found !== count; i++) {
      await wait(50);
      found = (await admin(database, query)).length;
    }
    assert.equal(found, count);
  }

  test("stops a query in the database", { timeout: 20_000 }, async () => {
    const stop = new AbortController();
    const query = plugin.call("sql.read", { connection: "reader", sql: "SELECT count(*) FROM generate_series(1, 100000000000)" }, stop.signal);
    await wait(1000);
    assert.equal((await sql("sql.read", "reader", "SELECT 1")).rows.length, 1);
    await activeIs(1, "FETCH");
    stop.abort();
    await assert.rejects(query, /^Error: Stopped$/);
    await activeIs(0, "FETCH");
  });

  test("a stopped change is undone", { timeout: 20_000 }, async () => {
    const stop = new AbortController();
    const change = plugin.call(
      "sql.write",
      { connection: "writer", sql: "INSERT INTO numbers SELECT i FROM generate_series(1, 100000000000) i" },
      stop.signal,
    );
    await wait(500);
    stop.abort();
    await assert.rejects(change, /^Error: Stopped$/);
    await activeIs(0, "INSERT INTO numbers");
    assert.equal((await sql("sql.read", "reader", "SELECT count(*) FROM numbers")).rows[0][0], "0");
  });

  test("explains what is wrong", async () => {
    await assert.rejects(sql("sql.read", "reader", "SELECT nope FROM customers"), /column "nope" does not exist \(character 8\)/);
    await assert.rejects(sql("sql.read", "reader", "SELECT 1 / 0"), /division by zero/);
    await assert.rejects(sql("sql.read", "reader", "UPDATE customers SET id = 1"), /Only one SELECT/);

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
    assert.ok(password, "TEST_POSTGRES needs a password");
    assert.equal(plugin.output().includes(password), false);
    assert.equal(plugin.output().includes("not-the-password"), false);
  });

  editingTests({
    plugin,
    schema: "public",
    quote: (name) => `"${name.replaceAll('"', '""')}"`,
    run: (...commands) => admin(database, ...commands),
    rows: async (query) => (await sql("sql.read", "reader", query)).rows,
  });

  test("editing: values of all types come back as they were", async () => {
    await admin(
      database,
      `CREATE TYPE mood AS ENUM ('good', 'it''s bad');
       CREATE TABLE types (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, big bigint, exact numeric, real8 float8, made timestamptz, plain timestamp, day date, at time,
         ok boolean, doc jsonb, raw json, tags text[], mood mood, uid uuid, bytes bytea, twice int GENERATED ALWAYS AS (2) STORED, span interval, short varchar(3) NOT NULL DEFAULT 'a');
       INSERT INTO types (big, exact, real8, made, plain, day, at, ok, doc, raw, tags, mood, uid, bytes, span) VALUES
         (9223372036854775807, 12345678901234567890.123456789012345678901234567890, 0.1, '2026-01-02 03:04:05.123456+02', '0044-03-15 01:02:03.000001 BC', '2026-02-03',
          '23:59:59.999999', true, '{"big": 12345678901234567890.10}', '{"b":1, "a":  1.0}', '{a,"b c",NULL}', 'good', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '\\x00ff', '1 year 2 days 03:04:05.000006')`,
    );
    const before = await openTable(plugin, "writer", "public", "types");
    const [row] = before.page.rows;
    const why = Object.fromEntries(before.page.fields.filter((field) => field.why).map((field) => [field.name, field.why]));
    assert.deepEqual(why, { id: "The database makes this value", twice: "The database makes this value", bytes: "Binary values cannot be edited here" });
    assert.deepEqual(before.field("mood").editor.options, [
      { value: "good", label: "good" },
      { value: "it's bad", label: "it's bad" },
    ]);
    const types = ["big", "exact", "made", "day", "at", "ok", "doc", "mood", "uid", "short"].map((name) => before.field(name).editor.type);
    assert.deepEqual(types, ["number", "number", "datetime", "date", "time", "boolean", "json", "select", "text", "text"]);
    assert.equal(row.values.exact, "12345678901234567890.123456789012345678901234567890");
    assert.match(row.values.made, /\.123456\+/);
    // Every old value has to be found again, exactly as it was shown.
    for (const { name, editor } of before.page.fields) if (editor) await before.set(row, name, name === "short" ? "b" : null);
    await before.save();
    // And the same texts give the same values.
    const empty = await openTable(plugin, "writer", "public", "types");
    for (const { name, editor } of empty.page.fields) if (editor) await empty.set(empty.page.rows[0], name, row.values[name]);
    await empty.save();
    const after = await openTable(plugin, "writer", "public", "types");
    assert.deepEqual(after.page.rows[0].values, row.values);
    await after.set(after.page.rows[0], "short", "too long");
    await assert.rejects(after.save(), /value too long.*\nNothing was saved/s);
  });

  test("shows schemas: objects, keys in both directions, a diagram", async () => {
    const { objects } = await plugin.call("schemas.objects", { connection: "reader", schema: "public" });
    assert.deepEqual(
      objects.find((object) => object.kind === "enum"),
      { kind: "enum", name: "mood", values: ["good", "it's bad"] },
    );
    assert.ok(objects.some(({ kind, name }) => kind === "sequence" && name === "counter"));
    assert.ok(objects.some(({ kind, name }) => kind === "procedure" && name === "ends_transaction()"));
    const customers = await plugin.call("tables.describe", { connection: "reader", schema: "public", table: "customers" });
    const link = { from: { schema: 'Odd "schema', table: "a table", columns: ["customer"] }, to: { schema: "public", table: "customers", columns: ["id"] } };
    assert.deepEqual(customers.links.map(({ from, to }) => ({ from, to })), [link]);
    const view = await plugin.call("tables.describe", { connection: "reader", schema: "public", table: "names" });
    assert.match(view.create, /^CREATE VIEW "public"."names" AS\n SELECT .*name/);
    const odd = await plugin.call("schemas.diagram", { connection: "reader", schema: 'Odd "schema' });
    assert.deepEqual(odd.tables, [{ schema: 'Odd "schema', name: "a table", columns: [{ name: "customer", type: "integer", key: "foreign" }, { name: "a b", type: "integer" }] }]);
    const all = await plugin.call("schemas.names", { connection: "reader" });
    assert.ok(all.tables.length > 5 && all.links.length === 1);
  });

  const noTls = skip || (process.env.TEST_POSTGRES_CA ? false : "Set TEST_POSTGRES_CA to the CA certificate of a server with TLS for localhost");
  test("TLS: disable, require and verify", { skip: noTls }, async () => {
    const encrypted = async (fields) => {
      await plugin.open("tls", "read", { ...base, database, host: "localhost", ...fields });
      return (await sql("sql.read", "tls", "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()")).rows[0][0];
    };
    const ca_file = process.env.TEST_POSTGRES_CA;
    assert.equal(await encrypted({}), "false");
    assert.equal(await encrypted({ tls: "disable" }), "false");
    assert.equal(await encrypted({ tls: "require" }), "true");
    assert.equal(await encrypted({ tls: "verify", ca_file }), "true");
    await assert.rejects(encrypted({ tls: "verify" }), /not trusted/);
    await assert.rejects(encrypted({ tls: "verify", ca_file, host: "127.0.0.1" }), /another name/);
  });
});
