# Work on the plugin

There is no build step and there are no packages. `AGENTS.md` has the rules for changes, also for people.

## Files

| | |
|---|---|
| `plugin.json` | what the plugin may do, the connections, the tools |
| `server.mjs` | the process: requests of Conduit, limits, who may write |
| `databases/kinds.mjs` | the databases, what each can do, and the functions that every driver has |
| `databases/` | the drivers, and what they share: `page.mjs` (limits), `changes.mjs` (edits), `network.mjs` (TLS), `pool.mjs` (connections) |
| `panel.tsx`, `panel/` | the panel |
| `test/` | the tests, `databases.sh` starts the servers for them |
| `vendor/` | the drivers of PostgreSQL, MySQL and MongoDB, each as one file, with licenses |

## Tests

```sh
node --test
```

This needs Node.js 22.18 or newer, because some tests import TypeScript. For 22.16 add
`NODE_OPTIONS=--experimental-strip-types`. Without addresses only the tests for SQLite and for parts of the panel run.

The others need servers. This starts them in Docker, reachable only from this computer, and removes them again:

```sh
sh test/databases.sh start > /tmp/databases.env
set -a; . /tmp/databases.env; set +a
node --test
sh test/databases.sh stop
```

For servers of your own set `TEST_POSTGRES`, `TEST_MYSQL`, `TEST_MONGODB`, `TEST_MONGODB_REPLICA`, `TEST_REDIS` or
`TEST_REDIS_TLS` to an address like `postgres://user:password@localhost:5432/postgres`. The user needs all rights. The tests
make databases of their own and delete them, but in Redis they also change what is there, so never use a server that matters.
`TEST_…_CA=<file>` adds the tests for TLS. The server then needs a certificate for `localhost`, signed by this CA.
