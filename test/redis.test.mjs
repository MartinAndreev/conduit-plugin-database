import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { parseCommand } from "../databases/redis.mjs";
import { RedisClient } from "../databases/redis-client.mjs";
import { startPlugin, wait } from "./plugin.mjs";
import { openTable } from "./sheet.mjs";

test("Redis: splits a command like redis-cli", () => {
  const words = (text) => parseCommand(text).map(String);
  assert.deepEqual(words(`SET "a b" 'it\\'s' "\\x41\\n\\"" plain'quote`), ["SET", "a b", "it's", 'A\n"', "plain'quote"]);
  assert.deepEqual(words('  GET   "" '), ["GET", ""]);
  assert.deepEqual(parseCommand('SET a "\\xff\\x00"')[2], Buffer.from([255, 0]));
  assert.throws(() => parseCommand("GET a\nDEL a"), /one line/);
  assert.throws(() => parseCommand('GET "a'), /not closed/);
  assert.throws(() => parseCommand('GET "a"b'), /space/);
  assert.throws(() => parseCommand("  "), /no command/);
});

const address = process.env.TEST_REDIS;
const skip = address ? false : "Set TEST_REDIS=redis://:password@localhost:6379 to run the Redis tests. They empty the databases 14 and 15";

describe("Redis", { skip }, () => {
  const url = new URL(address ?? "redis://localhost");
  const password = decodeURIComponent(url.password);
  const base = { kind: "redis", host: url.hostname, port: Number(url.port || 6379), password, database: 15 };
  const plugin = startPlugin();
  const command = (method, connection, text, more) => plugin.call(method, { connection, sql: text, ...more });
  const open = (key, more) => openTable(plugin, "writer", "db15", key, more);
  let client;
  /** Runs a command past the plugin. */
  const admin = async (...words) => plain(await client.call(...words));
  const plain = (value) => (Array.isArray(value) ? value.map(plain) : value instanceof Uint8Array ? value.toString() : typeof value === "bigint" ? Number(value) : value);

  /** For what an old server does not know. */
  const optional = (...words) => admin(...words).catch(() => null);

  before(async () => {
    client = await RedisClient.connect(base, false, new AbortController().signal);
    await admin("AUTH", password);
    for (const database of [14, 15]) {
      await admin("SELECT", database);
      await admin("FLUSHDB");
    }
    for (let i = 0; i < 250; i++) await admin("SET", `many:${i}`, i);
    await admin("HSET", "user:1", "name", "Ann", "age", "9007199254740993");
    await admin("SET", "user:1:session", "token", "EX", 1000);
    await admin("SET", "it's a \"key\" здравей", "odd");
    await admin("RPUSH", "queue", "a", "b", "b", "c");
    await admin("SADD", "tags", "x", "y");
    await admin("ZADD", "scores", "1.5", "one", "2", "two");
    await admin("XADD", "events", "1-1", "kind", "start");
    await admin("SET", "bytes", Buffer.from([255, 0, 1]));
    await admin("SET", "empty", "");
    await plugin.open("reader", "read", base);
    await plugin.open("writer", "write", base);
  });

  after(async () => {
    await plugin.stop();
    await admin("FLUSHDB");
    client?.destroy();
  });

  test("lists keys with their type", async () => {
    const { tables, current } = await plugin.call("tables.list", { connection: "reader", filter: "user" });
    assert.equal(current, "db15");
    assert.deepEqual(tables, [
      { schema: "db15", name: "user:1", kind: "hash" },
      { schema: "db15", name: "user:1:session", kind: "string" },
    ]);
    assert.equal((await plugin.call("tables.list", { connection: "reader", filter: "any:2?" })).tables.length, 0, "a pattern is for the whole name");
    assert.equal((await plugin.call("tables.list", { connection: "reader", filter: "many:2?" })).tables.length, 10);
    const agent = await plugin.call("agent.tables", { connection: "reader" });
    assert.deepEqual([agent.tables.length, agent.more], [200, true]);
    const { facts } = await plugin.call("tables.describe", { connection: "reader", table: "queue" });
    assert.deepEqual(
      facts.slice(0, 2).map(({ value }) => value),
      ["list", "4"],
    );
    await assert.rejects(plugin.call("tables.rows", { connection: "reader", table: "nothing" }), /There is no key nothing/);
  });

  test("shows values of every type", async () => {
    const rows = async (table) => (await plugin.call("tables.rows", { connection: "reader", table })).rows;
    assert.deepEqual((await rows("user:1")).toSorted(), [
      ["age", "9007199254740993"],
      ["name", "Ann"],
    ]);
    assert.deepEqual(await rows("queue"), [["0", "a"], ["1", "b"], ["2", "b"], ["3", "c"]]);
    assert.deepEqual((await rows("tags")).toSorted(), [["x"], ["y"]]);
    assert.deepEqual(await rows("scores"), [["one", "1.5"], ["two", "2"]]);
    assert.deepEqual(await rows("events"), [["1-1", '[["kind","start"]]']]);
    assert.deepEqual(await rows("bytes"), [["(3 bytes)"]]);
    assert.deepEqual(await rows("empty"), [[""]]);
  });

  test("a list and a hash page by page", async () => {
    for (let i = 0; i < 25; i++) await admin("RPUSH", "long", ...Array.from({ length: 100 }, (_, index) => i * 100 + index));
    await admin("HSET", "wide", ...Array.from({ length: 5000 }, (_, index) => `f${index}`));
    for (const [table, count] of [["long", 2500], ["wide", 2500]]) {
      const seen = new Set();
      let offset;
      do {
        const answer = await plugin.call("tables.rows", { connection: "reader", table, offset });
        for (const row of answer.rows) seen.add(row[0]);
        offset = answer.more ? answer.next : null;
      } while (offset !== null);
      assert.equal(seen.size, count, table);
    }
  });

  test("runs commands that read", async () => {
    assert.deepEqual((await command("sql.read", "reader", "HGET user:1 age")).rows, [["9007199254740993"]]);
    assert.deepEqual((await command("sql.read", "reader", "hgetall user:1")).columns, ["field", "value"]);
    assert.deepEqual((await command("sql.read", "reader", "LRANGE queue 0 1")).rows, [["1", "a"], ["2", "b"]]);
    assert.deepEqual((await command("sql.read", "reader", "GET nothing")).rows, [[null]]);
    assert.ok((await command("sql.read", "reader", "INFO server")).rows.length > 5);
    assert.equal((await command("agent.read", "reader", "LRANGE long 0 -1")).rows.length, 100);
    assert.deepEqual((await command("sql.read", "reader", "OBJECT ENCODING empty")).rows.length, 1);
    await command("sql.read", "reader", "XINFO STREAM events");
    await command("sql.read", "reader", "SCAN 0 COUNT 10");
  });

  // Each of these has to fail for the read tool, also on a connection that allows writing and for the main user.
  const writes = [
    "SET user:1:session x", "SETEX a 10 x", "SETNX a x", "MSET a 1 b 2", "APPEND empty x", "INCR many:1", "INCRBYFLOAT many:1 0.5", "DECR many:1", "SETRANGE empty 0 x",
    "SETBIT empty 1 1", "BITFIELD empty SET u8 0 1", "BITOP NOT a many:1", "GETSET empty x", "GETDEL empty", "GETEX user:1:session PERSIST", "DEL queue", "UNLINK queue", "RENAME queue other",
    "RENAMENX queue other", "COPY queue other", "MOVE queue 14", "EXPIRE queue 10", "PEXPIREAT queue 1", "PERSIST user:1:session", "HSET user:1 name x", "HDEL user:1 name", "HINCRBY user:1 age 1",
    "HGETDEL user:1 FIELDS 1 name", "HGETEX user:1 EX 10 FIELDS 1 name", "LPUSH queue x", "RPOP queue", "LSET queue 0 x", "LREM queue 0 a", "LTRIM queue 1 2", "LMOVE queue other LEFT RIGHT", "BLPOP queue 1", "BLMPOP 1 1 queue LEFT",
    "SADD tags z", "SREM tags x", "SPOP tags", "SMOVE tags other x", "SINTERSTORE other tags", "ZADD scores 1 x", "ZREM scores one", "ZPOPMIN scores", "BZPOPMIN scores 1", "ZRANGESTORE other scores 0 -1",
    "SORT queue ALPHA STORE other", "SORT queue ALPHA", "GEOADD places 1 1 a", "GEORADIUS places 1 1 1 km STORE other", "PFADD visits a", "PFMERGE other visits", "PFCOUNT visits", "PFDEBUG GETREG visits",
    "XADD events * a b", "XDEL events 1-1", "XTRIM events MAXLEN 0", "XGROUP CREATE events readers 0", "XREADGROUP GROUP readers me STREAMS events >", "XACK events readers 1-1", "XREAD BLOCK 0 STREAMS events $",
    "FLUSHDB", "FLUSHALL", "SWAPDB 14 15", "RESTORE other 0 x", "MIGRATE localhost 1 queue 0 10", "SELECT 14",
    "EVAL \"return redis.call('DEL', 'queue')\" 0", "EVAL_RO \"return 1\" 0", "EVALSHA abc 0", "FCALL f 0", "FCALL_RO f 0", "SCRIPT FLUSH", "SCRIPT LOAD \"return 1\"", "FUNCTION FLUSH", "FUNCTION LOAD x",
    "CONFIG SET maxmemory 1", "CONFIG GET requirepass", "CONFIG RESETSTAT", "CONFIG REWRITE", "ACL SETUSER someone on", "ACL WHOAMI", "ACL LOG RESET", "SAVE", "BGSAVE", "BGREWRITEAOF", "SHUTDOWN NOSAVE", "REPLICAOF localhost 1", "SLAVEOF NO ONE",
    "FAILOVER", "CLUSTER RESET", "DEBUG SLEEP 0", "MODULE LOAD /x.so", "CLIENT KILL TYPE normal", "CLIENT PAUSE 1", "CLIENT NO-EVICT on", "LATENCY RESET", "SLOWLOG RESET", "MEMORY PURGE", "MONITOR", "SYNC", "PSYNC ? -1",
    "PUBLISH channel x", "SPUBLISH channel x", "SUBSCRIBE channel", "MULTI", "EXEC", "WATCH queue", "WAIT 0 0", "HELLO 3", "RESET", "AUTH x", "QUIT", "KEYS *", "NOSUCH a",
    "timeseries.CLUSTERSET a", "timeseries.REFRESHCLUSTER", "search.CLUSTERREFRESH", "JSON.DEBUG MEMORY a", "BF.DEBUG a", "JSON.SET a $ 1", "FT.CREATE i SCHEMA a TEXT", "TS.ADD a * 1", "BF.ADD a 1",
    '"DEL" queue', '"D\\x45L" queue', "del queue", "GET empty\nDEL queue", "GET empty\r\nDEL queue", "OBJECT", "OBJECT NOSUCH a", "MEMORY",
  ];
  const state = async () => {
    const all = {};
    for (const database of [14, 15]) {
      await admin("SELECT", database);
      for (const key of (await admin("KEYS", "*")).sort()) all[`${database} ${key}`] = [(await client.call("DUMP", key)).toString("hex"), await optional("PEXPIRETIME", key)];
    }
    const settings = await admin("CONFIG", "GET", "maxmemory");
    return { all, settings, users: await admin("ACL", "LIST"), functions: await optional("FUNCTION", "LIST"), role: (await admin("ROLE"))[0], channels: await admin("XINFO", "GROUPS", "events") };
  };

  test("reading never changes anything", { timeout: 60_000 }, async () => {
    const before = await state();
    for (const connection of ["reader", "writer"]) {
      for (const text of writes) await assert.rejects(command("sql.read", connection, text), Error, text);
    }
    assert.deepEqual(await state(), before);
  });

  test("the server marks all commands that change something", async () => {
    // Every command that the server knows, without arguments. What gets past the check does no harm like this.
    const known = (await admin("COMMAND")).map(([name]) => name);
    assert.ok(known.length > 200);
    const passed = [];
    for (const name of known) {
      await command("sql.read", "reader", name).then(
        () => passed.push(name),
        ({ message }) => /cannot run here/.test(message) || passed.push(name),
      );
    }
    const infos = await admin("COMMAND", "INFO", ...passed);
    for (const [index, info] of infos.entries()) {
      assert.ok(!info[2].includes("write"), passed[index]);
      assert.ok(info[2].includes("readonly") || ["ping", "info", "time"].includes(passed[index]), passed[index]);
    }
    assert.ok(passed.includes("get") && !passed.includes("set"));
    assert.deepEqual(passed.filter((name) => /debug|cluster/i.test(name)), []);
  });

  test("writes only on a connection that allows it", async () => {
    await assert.rejects(command("sql.write", "reader", "DEL queue"), /only for reading/);
    assert.deepEqual((await command("sql.write", "writer", 'SET written "a b" EX 100')).rows, [["OK"]]);
    assert.equal(await admin("GET", "written"), "a b");
    await assert.rejects(command("sql.write", "writer", "SET a 1\nSET b 2"), /one line/);
    await assert.rejects(command("sql.write", "writer", "SET a"), /wrong number of arguments/);
  });

  test("editing: a text keeps its time to expire", async () => {
    const session = await open("user:1:session");
    assert.equal(session.page.fixed, true);
    await session.set(session.page.rows[0], "value", 'two\nlines "здравей"');
    assert.match((await session.preview()).statements[0], /^SET user:1:session "two\\nlines \\"здравей\\"" KEEPTTL$/);
    await session.save();
    assert.equal(await admin("GET", "user:1:session"), 'two\nlines "здравей"');
    assert.ok((await admin("TTL", "user:1:session")) > 900);
    const odd = await open("it's a \"key\" здравей");
    await odd.set(odd.page.rows[0], "value", "");
    await odd.save();
    assert.equal(await admin("GET", "it's a \"key\" здравей"), "");
    const bytes = await open("bytes");
    assert.deepEqual(bytes.page.rows[0].locked, ["value"]);
  });

  test("editing: a hash", async () => {
    const user = await open("user:1");
    await user.set(user.row("field", "age"), "value", "9007199254740995");
    user.remove(user.row("field", "name")).add({ field: "new field", value: "x" });
    assert.deepEqual(await user.save(), { saved: 3 });
    assert.deepEqual(await admin("HGETALL", "user:1"), ["age", "9007199254740995", "new field", "x"]);
    const again = await open("user:1");
    again.add({ field: "age", value: "1" });
    await assert.rejects(again.save(), /There is already a field “age”/);
    const without = await open("user:1");
    without.add({ value: "1" });
    await assert.rejects(without.save(), /needs a field/);
  });

  test("editing: a list, also when elements before others go", async () => {
    const queue = await open("queue");
    await queue.set(queue.row("index", "3"), "value", "last");
    queue.remove(queue.row("index", "0"), queue.row("index", "2")).add({ value: "added" });
    await queue.save();
    assert.deepEqual(await admin("LRANGE", "queue", 0, -1), ["b", "last", "added"]);
  });

  test("editing: sets, and a key that would be empty for a moment keeps its time", async () => {
    const tags = await open("tags");
    await tags.set(tags.row("member", "x"), "member", "z");
    tags.remove(tags.row("member", "y"));
    await tags.save();
    assert.deepEqual(await admin("SMEMBERS", "tags"), ["z"]);
    await admin("EXPIRE", "tags", 500);
    const one = await open("tags");
    one.remove(one.row("member", "z")).add({ member: "only" });
    await one.save();
    assert.deepEqual([await admin("SMEMBERS", "tags"), (await admin("TTL", "tags")) > 400], [["only"], true]);

    const scores = await open("scores");
    await scores.set(scores.row("member", "one"), "score", "0.5");
    await scores.set(scores.row("member", "two"), "member", "zwei");
    await scores.save();
    assert.deepEqual(await admin("ZRANGE", "scores", 0, -1, "WITHSCORES"), ["one", "0.5", "zwei", "2"]);
    const bad = await open("scores");
    await bad.set(bad.row("member", "one"), "score", "much");
    await assert.rejects(bad.save(), /“much” is not a number/);
  });

  test("editing: when a key expires", async () => {
    let session = await open("user:1:session");
    session.expire("5000");
    await session.save();
    assert.ok((await admin("TTL", "user:1:session")) > 4000);
    session = await open("user:1:session");
    session.expire(null);
    await admin("EXPIRE", "user:1:session", 100);
    // Redis before version 7 does not tell the exact time, so nothing can be compared.
    if (session.page.expiry.at) await assert.rejects(session.save(), /time of the key was changed by somebody else/);
    session = await open("user:1:session");
    session.expire(null);
    await session.save();
    assert.equal(await admin("TTL", "user:1:session"), -1);
  });

  test("editing: a conflict saves nothing", async () => {
    const user = await open("user:1");
    await user.set(user.row("field", "age"), "value", "1");
    user.add({ field: "other", value: "x" });
    await admin("HSET", "user:1", "age", "2");
    await assert.rejects(user.save(), /The row field = age was changed by somebody else: value is now “2”\.\nNothing was saved/);
    assert.equal(await admin("HGET", "user:1", "other"), null);
    await admin("DEL", "user:1");
    await assert.rejects(user.save(), /There is no key user:1/);

    const queue = await open("queue");
    queue.remove(queue.row("index", "0"));
    await admin("LPUSH", "queue", "before");
    await assert.rejects(queue.save(), /index = 0 was changed by somebody else: value is now “before”/);
    await assert.rejects(plugin.call("changes.save", { connection: "reader", table: "queue", changes: [] }), /only for reading/);
  });

  test("stops while the server does not answer", { timeout: 20_000 }, async () => {
    const stop = new AbortController();
    const change = plugin.call("sql.write", { connection: "writer", sql: "BLPOP nothing 0" }, stop.signal);
    const blocked = async () => (await admin("INFO", "clients")).match(/blocked_clients:(\d+)/)[1];
    for (let i = 0; i < 40 && (await blocked()) !== "1"; i++) await wait(50);
    assert.equal(await blocked(), "1");
    stop.abort();
    await assert.rejects(change, /^Error: Stopped$/);
    for (let i = 0; i < 40 && (await blocked()) !== "0"; i++) await wait(50);
    assert.equal(await blocked(), "0");
  });

  test("explains what is wrong", async () => {
    const wrong = {
      password: [{ password: "not-the-password" }, "The user or the password is wrong"],
      none: [{ password: "" }, "The server wants a password"],
      port: [{ port: 1 }, "The server does not accept connections at this address and port"],
      server: [{ host: "nowhere.invalid", tls: "disable" }, "There is no server with this name"],
      base: [{ database: 9999 }, "There is no such database on the server"],
    };
    for (const [name, [fields, message]] of Object.entries(wrong)) {
      await plugin.open(name, "read", { ...base, ...fields });
      await assert.rejects(command("sql.read", name, "PING"), { message });
    }
  });

  test("never writes the password", () => {
    assert.ok(password, "TEST_REDIS needs a password");
    assert.equal(plugin.output().includes(password), false);
    assert.equal(plugin.output().includes("not-the-password"), false);
  });

  const { TEST_REDIS_TLS, TEST_REDIS_CA: ca_file } = process.env;
  const noTls = skip || (TEST_REDIS_TLS && ca_file ? false : "Set TEST_REDIS_TLS and TEST_REDIS_CA for a port with TLS for localhost");
  test("TLS: disable, require and verify", { skip: noTls }, async () => {
    const ping = async (fields) => {
      await plugin.open("tls", "read", { ...base, port: Number(new URL(TEST_REDIS_TLS).port), host: "localhost", ...fields });
      return (await command("sql.read", "tls", "PING")).rows[0][0];
    };
    await assert.rejects(ping({ tls: "disable" }));
    assert.equal(await ping({ tls: "require" }), "PONG");
    assert.equal(await ping({ tls: "verify", ca_file }), "PONG");
    await assert.rejects(ping({ tls: "verify" }), /not trusted/);
    await assert.rejects(ping({ tls: "verify", ca_file, host: "127.0.0.1" }), /another name/);
    await assert.rejects(ping({ tls: "require", port: base.port }), /no encryption/);
  });
});
