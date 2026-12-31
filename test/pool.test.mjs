import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { after, afterEach, describe, mock, test } from "node:test";
import { closeIdle, forget, forgetAll, reuse } from "../databases/pool.mjs";
import { startPlugin, wait } from "./plugin.mjs";

/** A server that only counts. `dead` connections never answer. */
function fakeServer(more) {
  const made = [];
  return {
    made,
    open: () => made.filter((one) => !one.closed).length,
    server: {
      async connect() {
        await wait(5);
        made.push({ number: made.length, resets: 0 });
        return made.at(-1);
      },
      close: (one) => (one.closed = true),
      begin: (one) => (one.dead ? new Promise(() => {}) : Promise.resolve(one.number)),
      reset: async (one) => void one.resets++,
      ...more,
    },
  };
}

const never = () => new AbortController().signal;
/** The connection comes back in the background. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("the pool", () => {
  afterEach(() => {
    mock.timers.reset();
    forgetAll();
  });

  test("uses a connection again after a reset", async () => {
    const { server, made } = fakeServer();
    const fields = {};
    for (let i = 0; i < 5; i++) assert.equal(await reuse(server, fields, never(), async (_, begun) => begun), 0);
    await settled();
    assert.deepEqual(made, [{ number: 0, resets: 5 }]);
  });

  test("opens at most three, and the others wait", async () => {
    const { server, made } = fakeServer();
    const fields = {};
    let now = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, ++now);
      await wait(5);
      now--;
    };
    await Promise.all(Array.from({ length: 20 }, () => reuse(server, fields, never(), work)));
    assert.equal(most, 3);
    assert.equal(made.length, 3);
  });

  test("who waits can stop", async () => {
    const { server } = fakeServer();
    const fields = {};
    const free = Promise.withResolvers();
    const busy = Array.from({ length: 3 }, () => reuse(server, fields, never(), () => free.promise));
    const stop = new AbortController();
    const waiting = reuse(server, fields, stop.signal, () => assert.fail("it ran"));
    setTimeout(() => stop.abort(new Error("enough")), 20);
    await assert.rejects(waiting, /enough/);
    free.resolve("done");
    assert.deepEqual(await Promise.all(busy), ["done", "done", "done"]);
  });

  test("never keeps a connection after a mistake, a stop or a failed reset", async () => {
    const { server, open } = fakeServer();
    const fields = {};
    await assert.rejects(reuse(server, fields, never(), async () => Promise.reject(new Error("no"))), /no/);
    assert.equal(open(), 0);
    server.reset = () => Promise.reject(new Error("the server has gone"));
    await reuse(server, fields, never(), async () => {});
    await settled();
    assert.equal(open(), 0);
  });

  test("a failed connect leaves its place to the next one", async () => {
    const { server } = fakeServer();
    const { connect } = server;
    server.connect = () => Promise.reject(new Error("wrong password"));
    const fields = {};
    const all = await Promise.allSettled(Array.from({ length: 10 }, () => reuse(server, fields, never(), async () => {})));
    assert.ok(all.every(({ reason }) => reason?.message === "wrong password"));
    server.connect = connect;
    assert.equal(await reuse(server, fields, never(), async () => "works"), "works");
  });

  test("replaces connections that do not answer, and asks only the first one", async () => {
    const { server, made, open } = fakeServer();
    const fields = {};
    await Promise.all([1, 2, 3].map(() => reuse(server, fields, never(), () => wait(5))));
    await settled();
    assert.equal(open(), 3);
    for (const one of made) one.dead = true;
    const start = Date.now();
    assert.equal(await reuse(server, fields, never(), async (_, begun) => begun), 3);
    assert.ok(Date.now() - start < 4500);
    assert.equal(open(), 1);
  });

  test("closes after a minute, also when the computer slept", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1 });
    const { server, made, open } = fakeServer({
      async connect() {
        made.push({ number: made.length, resets: 0 });
        return made.at(-1);
      },
    });
    const fields = {};
    const use = () => reuse(server, fields, never(), async (one) => one.number);
    assert.equal(await use(), 0);
    await settled();
    mock.timers.tick(59_000);
    assert.equal(await use(), 0);
    await settled();
    mock.timers.tick(59_000);
    assert.equal(made[0].closed, undefined);
    mock.timers.tick(1000);
    assert.equal(made[0].closed, true);
    assert.equal(await use(), 1);
    await settled();
    mock.timers.setTime(3_600_000);
    assert.equal(await use(), 2);
    assert.equal(made[1].closed, true);
    assert.equal(open(), 1);
  });

  test("a changed connection starts from the beginning", async () => {
    const { server, made } = fakeServer();
    const fields = {};
    const free = Promise.withResolvers();
    const busy = reuse(server, fields, never(), () => free.promise);
    await wait(10);
    forget(fields);
    assert.equal(made[0].closed, undefined, "somebody still uses it");
    free.resolve();
    await busy;
    assert.equal(made[0].closed, true);
    assert.equal(await reuse(server, fields, never(), async (one) => one.number), 1);
  });

  test("closeIdle leaves those in use", async () => {
    const { server, made } = fakeServer();
    const fields = {};
    const free = Promise.withResolvers();
    const busy = reuse(server, fields, never(), () => free.promise);
    await reuse(server, fields, never(), async () => {});
    closeIdle();
    assert.deepEqual(made.map((one) => Boolean(one.closed)), [false, true]);
    free.resolve();
    await busy;
  });

  test("a shared connection takes all, and a mistake of one does not cut the others", async () => {
    const { server, made } = fakeServer({ share: Infinity });
    const fields = {};
    const free = Promise.withResolvers();
    const others = Array.from({ length: 5 }, () => reuse(server, fields, never(), () => free.promise));
    await wait(10);
    await assert.rejects(reuse(server, fields, never(), async () => Promise.reject(new Error("no"))), /no/);
    assert.equal(made.length, 1);
    assert.equal(made[0].closed, undefined);
    free.resolve();
    await Promise.all(others);
    assert.equal(made[0].closed, true);
  });
});

/** Stands between the plugin and a server and counts connections. The first `silent` of them get nothing more, like in a network that has gone. */
async function proxyTo(port) {
  const sockets = new Set();
  const proxy = { count: 0, silent: 0, cut: () => sockets.forEach((socket) => socket.destroy()) };
  const listener = net.createServer((inside) => {
    proxy.count++;
    sockets.add(inside);
    const outside = net.connect(port, "127.0.0.1");
    const number = proxy.count;
    for (const [from, to] of [[inside, outside], [outside, inside]]) {
      from.on("data", (chunk) => number <= proxy.silent || to.write(chunk));
      from.on("error", () => {});
      from.on("close", () => (sockets.delete(inside), to.destroy()));
    }
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  return Object.assign(proxy, { port: listener.address().port, stop: () => (listener.close(), proxy.cut()) });
}

const servers = {
  postgres: { address: process.env.TEST_POSTGRES, port: 5432, id: "SELECT pg_backend_pid()" },
  mysql: { address: process.env.TEST_MYSQL, port: 3306, id: "SELECT CONNECTION_ID()" },
  redis: { address: process.env.TEST_REDIS, port: 6379, id: "DBSIZE" },
  mongodb: { address: process.env.TEST_MONGODB, port: 27017 },
};

for (const [kind, { address, port, id }] of Object.entries(servers)) {
  describe(`the pool with ${kind}`, { skip: address ? false : `Set TEST_${kind.toUpperCase()}` }, () => {
    const url = new URL(address ?? "x://localhost");
    const plugin = startPlugin();
    let proxy;
    const open = async () => {
      proxy ??= await proxyTo(Number(url.port || port));
      const fields = { kind, host: "127.0.0.1", port: proxy.port, password: decodeURIComponent(url.password) };
      if (url.username) fields.user = decodeURIComponent(url.username);
      if (kind === "postgres") fields.database = "postgres";
      await plugin.open("one", "write", fields);
    };
    const list = () => plugin.call("tables.list", { connection: "one" });
    after(async () => {
      await plugin.stop();
      proxy?.stop();
    });

    test("browsing connects once, and survives a cut and a silent network", async () => {
      await open();
      await list();
      const first = proxy.count;
      for (let i = 0; i < 5; i++) await list();
      assert.equal(proxy.count, first, "a new connection for the same work");

      proxy.cut();
      await wait(50);
      await list();
      const second = proxy.count;
      assert.ok(second > first);

      proxy.silent = second;
      const start = Date.now();
      await list();
      assert.ok(Date.now() - start < 8000, "it waited too long for a dead connection");
      proxy.silent = 0;
    });

    test("a changed connection does not use the old one", async () => {
      await list();
      const before = proxy.count;
      await open();
      await list();
      assert.ok(proxy.count > before);
    });

    if (!id) return;
    test("a query of the user has its own connection", async () => {
      await list();
      const before = proxy.count;
      const ids = [];
      for (let i = 0; i < 2; i++) ids.push((await plugin.call("sql.read", { connection: "one", sql: id })).rows[0][0]);
      assert.equal(proxy.count, before + 2);
      if (kind !== "redis") assert.notEqual(ids[0], ids[1]);
    });
  });
}

describe("what stays in a kept connection", () => {
  const { postgres, mysql } = servers;

  test("PostgreSQL: nothing that a function in a view has set", { skip: !postgres.address }, async () => {
    const pg = (await import("../vendor/pg.cjs")).default;
    const admin = new pg.Client({ connectionString: postgres.address });
    await admin.connect();
    const name = `plugin_pool_${process.pid}`;
    const url = new URL(postgres.address);
    const plugin = startPlugin();
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      const inside = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: name }).href });
      await inside.connect();
      await inside.query(`CREATE FUNCTION leaves() RETURNS text LANGUAGE plpgsql AS $$ BEGIN
          PERFORM pg_advisory_lock(4711); PERFORM set_config('datestyle', 'SQL, DMY', false); PERFORM set_config('my.mark', coalesce(current_setting('my.mark', true), '') || 'x', false);
          RETURN current_setting('my.mark') || ' ' || pg_backend_pid(); END $$;
        CREATE VIEW marks AS SELECT leaves() AS mark; CREATE TABLE days AS SELECT date '2026-02-01' AS day`);
      await inside.end();
      await plugin.open("one", "write", { kind: "postgres", host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database: name });
      const rows = async (table) => (await plugin.call("tables.rows", { connection: "one", schema: "public", table })).rows[0][0];
      const [first, second] = [await rows("marks"), await rows("marks")];
      assert.match(first, /^x \d+$/);
      assert.equal(second, first, "the same connection, without the old mark");
      assert.equal(await rows("days"), "2026-02-01");
      await wait(200);
      assert.deepEqual((await admin.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 4711")).rows, []);
      assert.deepEqual((await admin.query("SELECT state FROM pg_stat_activity WHERE datname = $1 AND state LIKE 'idle in%'", [name])).rows, []);

      // A kept connection must not stop the user from deleting the database.
      await plugin.open("server", "write", { kind: "postgres", host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database: "postgres" });
      await rows("days");
      await plugin.call("sql.write", { connection: "server", sql: `DROP DATABASE ${name}` });
    } finally {
      await plugin.stop();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.end();
    }
  });

  test("MySQL: no variables, no locks, and the characters are right", { skip: !mysql.address }, async () => {
    const my = (await import("../vendor/mysql2.cjs")).default;
    const admin = my.createConnection({ uri: mysql.address, multipleStatements: true });
    const ask = (sql) => new Promise((resolve, reject) => admin.query(sql, (error, rows) => (error ? reject(error) : resolve(rows))));
    const name = `plugin_pool_${process.pid}`;
    const url = new URL(mysql.address);
    const plugin = startPlugin();
    try {
      await ask(`CREATE DATABASE ${name}; USE ${name};
        CREATE FUNCTION make_mark() RETURNS varchar(100) NOT DETERMINISTIC NO SQL BEGIN SET @mark = CONCAT(COALESCE(@mark, ''), 'x'); DO GET_LOCK('plugin_pool', 0); RETURN CONCAT(@mark, ' ', CONNECTION_ID()); END;
        CREATE VIEW marks AS SELECT make_mark() AS mark; CREATE TABLE words (id int PRIMARY KEY, word varchar(20)) CHARACTER SET utf8mb4; INSERT INTO words VALUES (1, 'Здравей 🙂')`);
      await plugin.open("one", "read", { kind: "mysql", host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database: name });
      const rows = async (table) => (await plugin.call("tables.rows", { connection: "one", schema: name, table })).rows[0];
      const [first, second] = [await rows("marks"), await rows("marks")];
      assert.match(first[0], /^x \d+$/);
      assert.deepEqual(second, first, "the same connection, without the old mark");
      for (let i = 0; i < 3; i++) assert.equal((await rows("words"))[1], "Здравей 🙂");
      await wait(200);
      assert.equal((await ask("SELECT IS_USED_LOCK('plugin_pool') AS used"))[0].used, null);
    } finally {
      await plugin.stop();
      await ask(`DROP DATABASE IF EXISTS ${name}`);
      admin.destroy();
    }
  });
});
