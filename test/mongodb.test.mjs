import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkRead, parseCommand, withLimit } from "../databases/mongodb-query.mjs";
import { parseValue, textOf, toJson, typeOf } from "../databases/mongodb-values.mjs";
import mongodb from "../vendor/mongodb.cjs";
import { startPlugin, wait } from "./plugin.mjs";
import { openTable } from "./sheet.mjs";

test("MongoDB: JSON keeps the type and all digits of a value", () => {
  const same = [
    "1", "-2147483648", "2147483648", "9007199254740993", '{"$numberLong": "1"}', "1.0", "0.1", "-0.0", "1e+300", '{"$numberDouble": "NaN"}', '{"$numberDecimal":"0.10"}',
    '{"$oid":"65f0c0c0c0c0c0c0c0c0c0c0"}', '{"$date": "2026-01-02T03:04:05.123Z"}', '{"$date": "-000044-03-15T00:00:00.000Z"}', '{"$binary":{"base64":"AP8=","subType":"00"}}',
    '{"a": [1, {"b": null}], "": "é\\n", "constructor": true}', '{"$regularExpression":{"pattern":"^a","options":"i"}}', '{"$timestamp":{"t":1,"i":2}}', '{"$minKey":1}',
  ];
  for (const text of same) assert.equal(toJson(parseValue(text)), text);
  assert.deepEqual(["1", "3000000000", "1.0", "'a'", "/a/i", "[ ]"].map((text) => typeOf(parseValue(text))), ["int", "long", "double", "string", "regex", "array"]);
  assert.equal(textOf(parseValue("ISODate('2026-01-02')")), "2026-01-02T00:00:00.000Z");
  const wrong = {
    "123456789012345678901234567890": /too big/, "0.12345678901234567890": /lose digits/, "{a: 1, a: 2}": /twice/, "{__proto__: {}}": /cannot have the name/, "{_bsontype: 'Long'}": /cannot have the name/,
    "[1": /is missing/, "ObjectId('x')": /is wrong/, "process.exit()": /“process” is not known/, "function () {}": /“function” is not known/, "1; 2": /there is more/,
  };
  for (const [text, message] of Object.entries(wrong)) assert.throws(() => parseValue(text), message, text);
  assert.throws(() => parseValue("[".repeat(5000)), /too deep/);
});

test("MongoDB: reads commands like the shell, without running them", () => {
  const command = (text) => toJson(parseCommand(text).command);
  const known = {
    "db.orders.find({ paid: true, 'a.b': { $gt: 5 } }, { _id: 0 }).sort({ at: -1 }).limit(5);":
      '{"find": "orders", "filter": {"paid": true, "a.b": {"$gt": 5}}, "projection": {"_id": 0}, "sort": {"at": -1}, "limit": 5}',
    "db.getCollection(\"it's odd\").findOne()": '{"find": "it\'s odd", "limit": 1.0}',
    "db.a.b.distinct('x', { y: /z/i })": '{"distinct": "a.b", "key": "x", "query": {"y": {"$regularExpression":{"pattern":"z","options":"i"}}}}',
    "db.a.updateMany({}, { $set: { a: 1 } }, { upsert: true })": '{"update": "a", "updates": [{"q": {}, "u": {"$set": {"a": 1}}, "multi": true, "upsert": true}]}',
    '{ "count": "a" }': '{"count": "a"}',
    "db.runCommand({ ping: 1 })": '{"ping": 1}',
    "// all\ndb.a.aggregate([{ $match: {} }], { allowDiskUse: true })": '{"aggregate": "a", "pipeline": [{"$match": {}}], "allowDiskUse": true, "cursor": {}}',
  };
  for (const [text, json] of Object.entries(known)) assert.equal(command(text), json);
  assert.deepEqual([parseCommand("db.getSiblingDB('x').a.find()").database, parseCommand("db.a.find().explain()").explain], ["x", true]);
  for (const text of ["db.a.find().forEach(print)", "db.a.mapReduce()", "db.eval('1')", "db.a.find(); db.a.drop()", "db.a.find", "db['a'].find()", "db.a.constructor()", "db.constructor()", "x = 1", "show dbs", "{}"]) {
    assert.throws(() => parseCommand(text), Error, text);
  }
  assert.deepEqual(withLimit({ find: "a", limit: -3 }, 500).limit, 3);
  assert.equal(withLimit({ aggregate: "a", pipeline: [] }, 5).pipeline.length, 1);
  assert.throws(() => checkRead(parseCommand("db.a.aggregate([{ $facet: { x: [{ $nope: 1 }] } }])").command), /\$nope cannot be used/);
});

for (const [name, variable] of [["MongoDB", "TEST_MONGODB"], ["MongoDB replica set", "TEST_MONGODB_REPLICA"]]) databaseTests(name, process.env[variable], variable);

function databaseTests(title, address, variable) {
  const skip = address ? false : `Set ${variable}=mongodb://user:password@localhost:27017 to run the tests for ${title}`;
  const isReplica = variable.endsWith("REPLICA");

  describe(title, { skip }, () => {
    const url = new URL(address ?? "mongodb://localhost");
    const password = decodeURIComponent(url.password);
    const database = `plugin_test_${process.pid}`;
    const base = { kind: "mongodb", host: url.hostname, port: Number(url.port || 27017), user: decodeURIComponent(url.username), password, database };
    const plugin = startPlugin();
    const command = (method, connection, text, more) => plugin.call(method, { connection, sql: text, ...more });
    const open = (table, more) => openTable(plugin, "writer", database, table, more);
    let client;
    let db;

    before(async () => {
      const { ObjectId, Long, Decimal128, UUID, Double } = mongodb.BSON;
      client = new mongodb.MongoClient(address, { directConnection: true });
      db = client.db(database);
      await db.collection("orders").insertMany(Array.from({ length: 250 }, (_, index) => ({ _id: index + 1, name: `name ${index + 1}` })));
      await db.collection("orders").createIndex({ name: 1 }, { unique: true });
      await db.collection("notes").insertMany([
        { _id: 1, title: "one", big: Long.fromString("9007199254740993"), exact: Decimal128.fromString("0.10"), at: new Date("2026-01-02T03:04:05.123Z"), ok: true, inside: { a: [1, 2] }, many: 1 },
        { _id: 2, title: "", big: Long.fromNumber(2), exact: null, many: 2 },
        { _id: new ObjectId("65f0c0c0c0c0c0c0c0c0c0c0"), title: null, many: "text" },
        { _id: "it's", title: "quote", real: new Double(1), id: new UUID("00112233-4455-6677-8899-aabbccddeeff") },
        { _id: { a: 1, b: "x" }, title: "composite" },
        { _id: Long.fromString("9007199254740995"), title: "big key", "a.b": 1 },
      ]);
      await db.createCollection("checked", { validator: { $jsonSchema: { required: ["name"] } } });
      await db.collection("checked").insertOne({ _id: 1, name: "a" });
      await db.createCollection("titles", { viewOn: "notes", pipeline: [{ $project: { title: 1 } }] });
      await db.collection('it\'s a "naïve" 名前').insertOne({ _id: 1, "from x": "old", "ключ": 1 });
      await plugin.open("reader", "read", base);
      await plugin.open("writer", "write", base);
    });

    after(async () => {
      await plugin.stop();
      await db.dropDatabase();
      await client.close();
    });

    test("lists and describes collections", async () => {
      const { tables, current } = await plugin.call("tables.list", { connection: "reader" });
      assert.equal(current, database);
      assert.deepEqual(
        tables.filter(({ schema }) => schema === database).map(({ name, kind }) => `${name}: ${kind}`),
        ["checked: table", 'it\'s a "naïve" 名前: table', "notes: table", "orders: table", "titles: view"],
      );
      const notes = await plugin.call("tables.describe", { connection: "reader", schema: database, table: "notes" });
      const type = Object.fromEntries(notes.columns.map((column) => [column.name, `${column.type}${column.nullable ? "?" : ""}`]));
      assert.deepEqual([type.big, type.exact, type["inside.a"], type.title], ["long?", "decimal?", "array?", "string?"]);
      const orders = await plugin.call("tables.describe", { connection: "reader", table: "orders" });
      assert.deepEqual(orders.indexes[1], { name: "name_1", definition: '{"name": 1} {"unique": true}' });
      const checked = await plugin.call("tables.describe", { connection: "reader", table: "checked" });
      assert.deepEqual(checked.keys, [{ name: "validator", definition: '{"$jsonSchema": {"required": ["name"]}}' }]);
      assert.match((await plugin.call("tables.describe", { connection: "reader", table: "titles" })).create, /^db.createView\("titles", "notes", \[/);
      await assert.rejects(plugin.call("tables.describe", { connection: "reader", table: "nope" }), /There is no collection/);
    });

    test("reads a collection page by page", async () => {
      const page = (more) => plugin.call("tables.rows", { connection: "reader", schema: database, table: "orders", ...more });
      const first = await page();
      assert.deepEqual([first.rows.length, first.more, first.rows[1]], [100, true, ["2", "name 2"]]);
      const last = await page({ offset: 200 });
      assert.deepEqual([last.rows.length, last.more, last.rows[0][0]], [50, false, "201"]);
      assert.equal((await page({ sort: { column: "_id", direction: "desc" } })).rows[0][0], "250");
    });

    test("runs queries", async () => {
      assert.deepEqual((await command("sql.read", "reader", "db.orders.find({ _id: { $gt: 248 } }).sort({ _id: -1 })")).rows, [["250", "name 250"], ["249", "name 249"]]);
      assert.deepEqual((await command("sql.read", "reader", "db.orders.countDocuments()")).rows, [["250"]]);
      assert.equal((await command("agent.read", "reader", "db.orders.find()")).rows.length, 100);
      assert.equal((await command("sql.read", "reader", "db.orders.aggregate([{ $group: { _id: null, sum: { $sum: '$_id' } } }])")).rows[0][1], "31375");
      assert.equal((await command("sql.read", "reader", "db.notes.distinct('title')")).rows.length, 6);
      assert.match(JSON.stringify((await command("sql.read", "reader", "db.orders.find({ name: 'name 1' })", { explain: true })).rows), /IXSCAN/);
      assert.equal((await command("sql.read", "reader", '{ "find": "orders", "limit": 2 }')).rows.length, 2);
    });

    // Each of these has to fail for the read tool, also on a connection that allows writing and for root.
    const writes = [
      "db.orders.insertOne({ a: 1 })", "db.orders.insertMany([{ a: 1 }])", "db.orders.updateOne({}, { $set: { a: 1 } })", "db.orders.updateMany({}, { $set: { a: 1 } })", "db.orders.replaceOne({}, { a: 1 })",
      "db.orders.deleteOne({})", "db.orders.deleteMany({})", "db.orders.drop()", "db.dropDatabase()", "db.createCollection('made')", "db.orders.createIndex({ a: 1 })", "db.orders.dropIndex('name_1')",
      "db.orders.aggregate([{ $out: 'made' }])", "db.orders.aggregate([{ $merge: { into: 'made' } }])", "db.orders.aggregate([{ $match: {} }, { $out: { db: 'made', coll: 'made' } }])",
      "db.orders.aggregate([{ $facet: { a: [{ $out: 'made' }] } }])", "db.orders.aggregate([{ $lookup: { from: 'orders', as: 'x', pipeline: [{ $merge: 'made' }] } }])", "db.orders.aggregate([{ $unionWith: { coll: 'orders', pipeline: [{ $out: 'made' }] } }])",
      "db.orders.aggregate([{ '\\u0024out': 'made' }])", "db.orders.aggregate([{ $match: {}, $out: 'made' }])", "db.orders.aggregate({ $out: 'made' })", '{ "aggregate": "orders", "pipeline": [{ "$out": "made" }], "cursor": {} }',
      '{ "aggregate": "orders", "pipeline": { "0": { "$out": "made" }, "length": 1 }, "cursor": {} }', "db.orders.aggregate([{ $changeStream: {} }])", "db.orders.aggregate([{ $currentOp: {} }])", "db.orders.aggregate([{ $listSessions: {} }])",
      "db.orders.find({ $where: 'sleep(1) || true' })", "db.orders.find({ $where: function () { return true } })", "db.orders.find({ $expr: { $function: { body: 'function () { return true }', args: [], lang: 'js' } } })",
      "db.orders.aggregate([{ $group: { _id: 1, a: { $accumulator: { init: 'function () {}', accumulate: 'function () {}', accumulateArgs: [], merge: 'function () {}', lang: 'js' } } } }])",
      '{ "insert": "orders", "documents": [{ "a": 1 }] }', '{ "update": "orders", "updates": [{ "q": {}, "u": { "$set": { "a": 1 } } }] }', '{ "delete": "orders", "deletes": [{ "q": {}, "limit": 0 }] }',
      '{ "findAndModify": "orders", "query": {}, "remove": true }', '{ "findandmodify": "orders", "remove": true }', '{ "drop": "orders" }', '{ "dropDatabase": 1 }', '{ "dropIndexes": "orders", "index": "*" }',
      '{ "create": "made" }', '{ "createIndexes": "orders", "indexes": [{ "key": { "a": 1 }, "name": "a" }] }', '{ "collMod": "orders", "validator": {} }', '{ "convertToCapped": "orders", "size": 100 }', '{ "compact": "orders" }', '{ "reIndex": "orders" }', '{ "validate": "orders" }',
      '{ "mapReduce": "orders", "map": "function () {}", "reduce": "function () {}", "out": "made" }', '{ "mapreduce": "orders", "map": "function () {}", "reduce": "function () {}", "out": { "inline": 1 } }',
      '{ "renameCollection": "a.b", "to": "a.c" }', '{ "createUser": "someone", "pwd": "x", "roles": [] }', '{ "dropAllUsersFromDatabase": 1 }', '{ "grantRolesToUser": "root", "roles": ["root"] }', '{ "createRole": "r", "privileges": [], "roles": [] }',
      '{ "setParameter": 1, "notablescan": true }', '{ "shutdown": 1 }', '{ "fsync": 1, "lock": true }', '{ "killOp": 1, "op": 1 }', '{ "killAllSessions": [] }', '{ "profile": 2 }', '{ "setFeatureCompatibilityVersion": "8.0", "confirm": true }',
      '{ "replSetStepDown": 1 }', '{ "logRotate": 1 }', '{ "eval": "1" }', '{ "$eval": "1" }', '{ "applyOps": [] }', '{ "explain": { "delete": "orders", "deletes": [{ "q": {}, "limit": 0 }] }, "verbosity": "executionStats" }',
      '{ "bulkWrite": 1, "ops": [{ "delete": 0, "filter": {}, "multi": true }], "nsInfo": [{ "ns": "a.orders" }] }', '{ "commitTransaction": 1 }', '{ "getMore": 1, "collection": "orders" }', '{ "ping": 1 }', '{ "getParameter": "*" }',
      '{ "find": "orders", "$db": "admin" }', '{ "find": "orders", "writeConcern": { "w": 1 } }', '{ "find": "orders", "tailable": true }', '{ "find": "orders", "txnNumber": 1, "autocommit": false }', '{ "listCollections": 1, "drop": "orders" }', '{ "find": "orders", "drop": "orders" }',
      "db.orders.find(); db.orders.drop()", "db.orders.find().remove()", "db.orders.mapReduce()", "db.adminCommand({ shutdown: 1 })", "db.runCommand({ drop: 'orders' })", "db.runCommand('dropDatabase')", "db.getSiblingDB('admin').runCommand({ createUser: 'a', pwd: 'b', roles: [] })",
    ];
    const state = async () => {
      const collections = (await db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name));
      const contents = [];
      for (const { name } of collections) if (!name.startsWith("system.")) contents.push(await db.collection(name).find().sort({ _id: 1 }).toArray(), name === "titles" ? [] : await db.collection(name).indexes());
      const { databases } = await db.admin().listDatabases();
      const { users } = await client.db("admin").command({ usersInfo: 1 });
      const { notablescan } = await client.db("admin").command({ getParameter: 1, notablescan: 1 });
      const { was } = await db.command({ profile: -1 });
      return JSON.stringify([collections, contents, databases.map((one) => one.name), users.map((user) => user.user), notablescan, was]);
    };

    test("reading never changes anything", { timeout: 60_000 }, async () => {
      const before = await state();
      for (const connection of ["reader", "writer"]) {
        for (const text of writes) for (const explain of [false, true]) await assert.rejects(command("sql.read", connection, text, { explain }), Error, text);
      }
      assert.equal(await state(), before);
    });

    test("the server itself refuses to write behind the limit that every pipeline gets", async () => {
      for (const stage of [{ $out: "made" }, { $merge: "made" }]) {
        const { cursor, ...query } = withLimit({ aggregate: "orders", pipeline: [stage] }, 5);
        await assert.rejects(db.command({ ...query, cursor }), /can only be the final stage|must be the last stage/);
      }
      assert.equal((await db.listCollections({ name: "made" }).toArray()).length, 0);
    });

    test("writes only on a connection that allows it", async () => {
      await assert.rejects(command("sql.write", "reader", "db.orders.drop()"), /only for reading/);
      assert.equal((await command("sql.write", "writer", "db.written.insertMany([{ _id: 1, n: NumberLong('9007199254740993') }, { _id: 2 }])")).changed, 2);
      assert.equal((await command("agent.write", "writer", "db.written.updateMany({}, { $set: { a: 1 } })")).changed, 2);
      assert.deepEqual((await command("sql.read", "reader", "db.written.find({ _id: 1 })")).rows, [["1", "9007199254740993", "1"]]);
      await assert.rejects(command("sql.write", "writer", "db.written.insertOne({ _id: 1 })"), /duplicate key/);
      await command("sql.write", "writer", "db.written.drop()");
    });

    test("editing: fields keep their type and all digits", async () => {
      const notes = await open("notes");
      const one = notes.row("_id", "1");
      assert.deepEqual(["big", "exact", "at", "inside"].map((name) => one.values[name]), ["9007199254740993", "0.10", "2026-01-02T03:04:05.123Z", '{"a": [1, 2]}']);
      await notes.set(one, "title", "здравей \"'$x");
      await notes.set(one, "big", "9007199254740995");
      await notes.set(one, "exact", "12345678901234567890.10");
      await notes.set(one, "at", "1969-12-31 23:59:59.999");
      await notes.set(one, "ok", "false");
      await notes.set(one, "inside", '{"a": [1, 2.0]}');
      await notes.save();
      const [saved] = (await command("sql.read", "reader", "db.notes.find({ _id: 1 })")).rows;
      assert.deepEqual(saved, ["1", "здравей \"'$x", "9007199254740995", "12345678901234567890.10", "1969-12-31T23:59:59.999Z", "false", '{"a": [1, 2.0]}', "1"]);
      assert.equal(await db.collection("notes").countDocuments({ _id: 1, big: { $type: "long" }, exact: { $type: "decimal" }, at: { $type: "date" }, many: { $type: "int" } }), 1);
      const wrong = await open("notes");
      await wrong.set(wrong.row("_id", "1"), "big", "1.5");
      await assert.rejects(wrong.preview(), /“1.5” is not a value of the type long/);
    });

    test("editing: every kind of _id, null, and what cannot be edited", async () => {
      const notes = await open("notes");
      for (const id of ["65f0c0c0c0c0c0c0c0c0c0c0", "it's", '{"a": 1, "b": "x"}', "9007199254740995"]) await notes.set(notes.row("_id", id), "title", `found ${id}`);
      await notes.save();
      assert.equal(await db.collection("notes").countDocuments({ title: /^found/ }), 4);
      assert.match(notes.field("_id").why, /cannot be changed/);
      assert.match(notes.field("a.b").why, /only with the whole document/);
      assert.match(notes.field("id").why, /only with the whole document/);
      assert.deepEqual(notes.row("_id", "65f0c0c0c0c0c0c0c0c0c0c0").locked, ["_id", "many"], "another type than the others");
      assert.ok(notes.row("_id", "it's").absent.includes("big"));

      const two = await open("notes");
      assert.equal(two.row("_id", "2").values.title, "");
      await two.set(two.row("_id", "2"), "title", null);
      await two.save();
      assert.equal(await db.collection("notes").countDocuments({ _id: 2, title: { $type: "null" } }), 1);
      assert.match((await open("titles")).page.why, /A view cannot be edited/);
    });

    test("editing: a whole document", async () => {
      const notes = await open("notes");
      await notes.document(notes.row("_id", "1"), (text) => text.replace('"many": 1', '"many": 1.0,\n  "added": {"$oid": "65f0c0c0c0c0c0c0c0c0c0c1"}'));
      notes.add({}, '{"_id": "added", "n": {"$numberLong": "5"}}');
      await notes.save();
      assert.equal(await db.collection("notes").countDocuments({ _id: 1, many: { $type: "double" }, added: { $type: "objectId" }, big: { $type: "long" } }), 1);
      assert.equal(await db.collection("notes").countDocuments({ _id: "added", n: { $type: "long" } }), 1);
      const other = await open("notes");
      await other.document(other.row("_id", "1"), (text) => text.replace('"_id": 1', '"_id": 9'));
      await assert.rejects(other.preview(), /_id of a document cannot be changed/);
      const old = await open("notes");
      await old.document(old.row("_id", "1"), (text) => text.replace("many", "few"));
      await db.collection("notes").updateOne({ _id: 1 }, { $set: { unseen: 1 } });
      await assert.rejects(old.save(), /The row _id = 1 was changed by somebody else/);
    });

    test("editing: a conflict, also when only the type is another one", async () => {
      await db.collection("counts").insertOne({ _id: 2, count: 2, title: null });
      const counts = await open("counts");
      await counts.set(counts.row("_id", "2"), "count", "3");
      await db.collection("counts").updateOne({ _id: 2 }, { $set: { count: new mongodb.BSON.Double(2) } });
      await assert.rejects(counts.save(), /The row _id = 2 was changed by somebody else/);
      const empty = await open("counts");
      await empty.set(empty.row("_id", "2"), "title", '"mine"');
      await db.collection("counts").updateOne({ _id: 2 }, { $set: { title: [null] } });
      await assert.rejects(empty.save(), /title is now “\[null\]”/);
      const gone = await open("notes");
      gone.remove(gone.row("_id", "added"));
      await db.collection("notes").deleteOne({ _id: "added" });
      await assert.rejects(gone.save(), /_id = "added" is not there any more/);
    });

    test("editing: many documents, all or as many as the message says", async () => {
      const orders = await open("orders");
      await orders.set(orders.row("_id", "1"), "name", "changed");
      await orders.set(orders.row("_id", "2"), "name", "name 3");
      await orders.set(orders.row("_id", "4"), "name", "later");
      const { note } = await orders.preview();
      if (isReplica) {
        assert.equal(note, "");
        await assert.rejects(orders.save(), /Problem with the row _id = 2: .*duplicate key.*\nNothing was saved/s);
      } else {
        assert.match(note, /has no transactions/);
        await assert.rejects(orders.save(), /Problem with the row _id = 2: .*duplicate key.*\nSaved were only the first 1 of 3 changes/s);
      }
      const names = (await db.collection("orders").find({ _id: { $in: [1, 2, 4] } }).sort({ _id: 1 }).toArray()).map((order) => order.name);
      assert.deepEqual(names, [isReplica ? "name 1" : "changed", "name 2", "name 4"]);
      const checked = await open("checked");
      await checked.document(checked.row("_id", "1"), () => '{"_id": 1}');
      await assert.rejects(checked.save(), /failed validation.*\nNothing was saved/s);
    });

    test("editing: names that need quotes", async () => {
      const odd = await open('it\'s a "naïve" 名前');
      await odd.set(odd.page.rows[0], "from x", "new");
      await odd.set(odd.page.rows[0], "ключ", "2");
      assert.match((await odd.preview()).statements[0], /^db\.getCollection\("it's a \\"naïve\\" 名前"\)\.updateOne\(/);
      await odd.save();
      assert.deepEqual((await open('it\'s a "naïve" 名前')).page.rows[0].values, { _id: "1", "from x": "new", ключ: "2" });
      await assert.rejects(plugin.call("changes.save", { connection: "reader", table: "notes", changes: [] }), /only for reading/);
    });

    test("stops a query in the database", { timeout: 20_000 }, async () => {
      const running = async () => (await client.db("admin").aggregate([{ $currentOp: {} }, { $match: { "command.aggregate": "orders" } }]).toArray()).length;
      const all = "{ $lookup: { from: 'orders', pipeline: [], as: 'x' } }, { $unwind: '$x' }, { $project: { _id: 1 } }";
      const stop = new AbortController();
      const query = command("sql.read", "reader", `db.orders.aggregate([${Array(4).fill(all).join(", ")}, { $group: { _id: null, n: { $sum: 1 } } }])`);
      query.catch(() => {});
      const second = plugin.call("sql.read", { connection: "reader", sql: `db.orders.aggregate([${Array(4).fill(all).join(", ")}, { $group: { _id: null, m: { $sum: 1 } } }])` }, stop.signal);
      for (let i = 0; i < 40 && (await running()) < 2; i++) await wait(50);
      assert.equal(await running(), 2);
      stop.abort();
      await assert.rejects(second, /^Error: Stopped$/);
      for (let i = 0; i < 40 && (await running()) > 1; i++) await wait(50);
      assert.equal(await running(), 1, "only the stopped one ended");
      plugin.cancelAll();
      await assert.rejects(query, /^Error: Stopped$/);
    });

    test("explains what is wrong", async () => {
      await assert.rejects(command("sql.read", "reader", "db.orders.find({ $nope: 1 })"), /unknown top level operator: \$nope/);
      await assert.rejects(command("sql.read", "reader", "db.orders.find({ a: })"), /A value is missing at character 21/);
      const wrong = {
        password: [{ password: "not-the-password" }, "The user or the password is wrong"],
        port: [{ port: 1 }, "The server does not accept connections at this address and port"],
        server: [{ host: "nowhere.invalid", tls: "disable" }, "There is no server with this name"],
        address: [{ host: "mongodb://root:not-the-password@localhost" }, "The server of the connection is only a name, without mongodb:// and without a password"],
      };
      for (const [name, [fields, message]] of Object.entries(wrong)) {
        await plugin.open(name, "read", { ...base, ...fields });
        await assert.rejects(command("sql.read", name, "db.orders.find()"), { message });
      }
    });

    test("never writes the password", () => {
      assert.ok(password, `${variable} needs a password`);
      assert.equal(plugin.output().includes(password), false);
      assert.equal(plugin.output().includes("not-the-password"), false);
    });

    const ca_file = process.env.TEST_MONGODB_CA;
    test("TLS: disable, require and verify", { skip: skip || (ca_file ? false : "Set TEST_MONGODB_CA to the CA certificate of a server with TLS for localhost") }, async () => {
      const count = async (fields) => {
        await plugin.open("tls", "read", { ...base, host: "localhost", ...fields });
        return (await command("sql.read", "tls", "db.orders.countDocuments()")).rows[0][0];
      };
      for (const fields of [{}, { tls: "disable" }, { tls: "require" }, { tls: "verify", ca_file }]) assert.equal(await count(fields), "250");
      await assert.rejects(count({ tls: "verify" }), /not trusted/);
      await assert.rejects(count({ tls: "verify", ca_file, host: "127.0.0.1" }), /another name/);
    });
  });
}
