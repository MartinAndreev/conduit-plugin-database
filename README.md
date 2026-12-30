# Database for Conduit

Look at PostgreSQL, MySQL, SQLite, MongoDB and Redis next to the chat, edit rows in place, run queries, and let agents read.

- **Data**: tables, collections and keys in a tree, rows page by page. Double click a cell to edit it.
- **Structure**: columns, types, keys, indexes and foreign keys. For MongoDB the fields in a sample of documents.
- **Query**: tabs, Run, Explain and Stop, names of tables and columns while you type, history, saved queries, copy as CSV or
  JSON.
- **Diagram**: the tables of a schema with their foreign keys. A click opens the table.
- **Tools for agents**: `list_connections`, `list_tables`, `describe_table`, `query` (only reads) and `change_data`, which
  always asks you first and shows the exact text.

| | Data | Structure | Query | Explain | Diagram |
|---|---|---|---|---|---|
| PostgreSQL 14 or newer | ✓ | ✓ | SQL | ✓ | ✓ |
| MySQL 8.0 or newer, not MariaDB | ✓ | ✓ | SQL | ✓ | ✓ |
| SQLite | ✓ | ✓ | SQL | ✓ | ✓ |
| MongoDB 4.4 or newer | ✓ | ✓ | `db.orders.find({ … })` or a command as JSON | ✓ | |
| Redis 6.2 or newer | ✓ | ✓ | one command, like `HGETALL user:1` | | |

## Install and try

It needs Conduit **0.10.0** or newer, and Node.js **22.16 or newer** as `node` in the `PATH`. Nothing else has to be installed.

1. Conduit → Settings → Plugins → Install, with `https://github.com/MartinAndreev/conduit-plugin-database`. From a local copy:
   `conduit plugin dev <folder> --once`.
2. Review and allow it. It needs a process of its own to reach databases, so it runs with all your rights.
3. Open the plugin in the list and choose **Add connection**. SQLite needs the full path of the file, the others a server. The
   password goes to the keychain of the system.
4. Open a thread and choose **Database** at the top.

Encryption (TLS):

| Setting | |
|---|---|
| Automatic (default) | off for a server on this computer, otherwise like *verify* |
| Disable | no encryption. MySQL on another computer can then refuse the login, because the plugin does not send the password with a key that nobody has verified |
| Require | encrypted, but any certificate is good, so it does not prove which server answers |
| Verify | encrypted, and the certificate has to be valid for the name of the server. For a private CA give the file with its certificate. MySQL needs a name here, not an IP address |

## Editing

A connection only reads until you turn writing on in Settings. Then the panel shows **Writing is on**, and cells can be edited.

- The editor fits the type: numbers, yes or no, the values of an enum, dates, long text, JSON. NULL and an empty text are
  different things. A MongoDB document can also be edited as a whole, and a Redis key can get a time to expire.
- Changes are collected and marked. **Save** first shows what will run and asks. Everything is saved together or nothing is.
- Each change also compares the old values. When somebody else changed the row, nothing is saved. After a refresh you choose
  **Take their values** or **Keep my changes**.

Not editable: views, tables without a primary key or another unique key without NULL, MySQL tables whose engine has no
transactions (MyISAM), binary values, generated columns, and Redis streams and types of modules.

A MongoDB server that is not a replica set has no transactions. It saves one document after another, and the question says so.

## Reading and writing

**Run** and the `query` tool always read, also on a connection with writing on. **Run with changes…** shows the text and asks.

The plugin does not guess from the text of a query. What refuses a change depends on the database:

- **PostgreSQL**: a new connection and a read-only transaction that is never committed. The query runs as
  `DECLARE … CURSOR FOR <query>`, one command per call. PostgreSQL takes only a `SELECT` or `VALUES` there, so `COMMIT`, `SET`,
  `DO`, `CALL` and `COPY … TO PROGRAM` do not even start.
- **MySQL**: a new connection and `START TRANSACTION READ ONLY`. The server first only prepares the query and says how many
  columns it gives. What gives none does not run: `COMMIT`, `SET`, `CALL`, `FLUSH`, `SELECT … INTO OUTFILE`. The server cannot
  ask for files of this computer. MariaDB also prepares commands like `ANALYZE TABLE` with columns, so it is refused.
- **SQLite**: the file is opened only for reading, and the query has to be good for a view. SQLite takes only a `SELECT` or
  `VALUES` there, so `ATTACH`, `PRAGMA` and `VACUUM INTO` do not start. Extensions cannot be loaded.
- **MongoDB** has no read-only mode for a connection. So the plugin reads the text as data, never as JavaScript, and sends it
  only when the command, all its fields and all stages are in a list of those that read. `$out`, `$merge`, `$where`, `$function`
  and `$accumulator` are refused at any depth. Each pipeline also gets a last `$limit`: MongoDB takes `$out` and `$merge` only
  as the last stage, so it would refuse them itself.
- **Redis** has no read-only mode either. The plugin asks the server with `COMMAND INFO` what the command does, and sends it
  only when the server marks it as reading and not as administration, blocking or scripting. Unknown commands do not run. The
  text is sent as one command with its words apart, so it cannot hide a second one.

### What this does not stop

For MongoDB and Redis the rule is in the plugin and not in the server. For all of them it protects the data, and not
everything around it. **Use a user that can only read, above all when agents work with the connection.**

- **All**: a heavy query can slow the server down. Time limits end it, but not at once.
- **PostgreSQL**: a function can act outside of the transaction. A superuser can write files on the server (`lo_export`), read
  them (`pg_read_file`), end other connections or reload the settings. `dblink` opens a second connection, which can write,
  when the query knows a password or the server asks for none. Functions in languages like `plpython3u` can do anything.
- **MySQL**: `LOAD_FILE` reads files on the server when the user has the right `FILE`. `GET_LOCK` and `SLEEP` can make others
  wait. Loadable functions (UDF) can do anything.
- **MongoDB**: a mistake in the list of the plugin would be a hole, except for `$out` and `$merge`.
- **Redis**: the plugin believes what the server says about its commands, also for the known modules (search, JSON, time
  series, Bloom, vector sets). Reading still counts as use of a key (LRU, LFU) and removes keys that have expired.

```sql
-- PostgreSQL
CREATE ROLE conduit_reader LOGIN PASSWORD '…';
GRANT pg_read_all_data TO conduit_reader;
-- MySQL
CREATE USER conduit_reader@'%' IDENTIFIED BY '…';
GRANT SELECT, SHOW VIEW ON shop.* TO conduit_reader@'%';
```

```
db.getSiblingDB("admin").createUser({ user: "conduit_reader", pwd: "…", roles: ["readAnyDatabase"] })   MongoDB
ACL SETUSER conduit_reader on >… ~* +@read +@connection +info +command -@dangerous +info                Redis
```

## Limits

- Every run has a new connection: temporary tables, `SET`, `USE` and open transactions do not stay. With several commands
  selected, up to 50 run one after another. With changes, each is saved on its own.
- The panel shows at most 500 rows of a query and 15000 cells at once, agents get at most 100 rows. Values are cut to 300 and
  200 characters. A note says when something is missing. The editor of a cell gets the whole value.
- A query stops after 5 minutes, one of the `query` tool after 1 minute. Stop ends it in the database too.
- The tree shows up to 1000 tables or keys, a diagram up to 200 tables.
- The history, the tabs and the saved queries stay on this computer, results do not. A text that looks like it has a password
  is not kept. This is only a guess, so do not write passwords in queries.
- `SHOW` and `PRAGMA` do not always run in Run. Use `current_setting('…')` in PostgreSQL and `pragma_table_info('…')` in SQLite,
  or Run with changes. `COPY` from and to the client does not work.
- SQLite makes `-wal` and `-shm` files next to a database in WAL mode, also for reading. It has no exact decimal numbers: a
  `DECIMAL` column keeps them as `REAL`.
- MongoDB: only the commands and methods that the message names, no other JavaScript. The login methods Kerberos and AWS and the
  compression with zstd and snappy need packages that are not here.
- Redis: `KEYS`, `SORT`, `XREAD` and `PFCOUNT` do not run in Run, because they block or can write. Names of keys that are not text
  or are longer than 1000 bytes are not in the tree. In a cluster only the keys of the server you connect to can be read. Before
  Redis 7 the plugin does not notice when somebody else changed only the time to expire.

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

## Files

| | |
|---|---|
| `plugin.json` | what the plugin may do, the connections, the tools |
| `server.mjs` | the process: requests of Conduit, limits, who may write |
| `databases/kinds.mjs` | the databases, what each can do, and the functions that every driver has |
| `databases/` | the drivers, and what they share: `page.mjs` (limits), `changes.mjs` (edits), `network.mjs` (TLS) |
| `panel.tsx`, `panel/` | the panel |
| `test/` | the tests, `databases.sh` starts the servers for them |
| `vendor/` | the drivers of PostgreSQL, MySQL and MongoDB, each as one file, with licenses |

## License

[FSL-1.1-MIT](LICENSE.md), like Conduit. Each version becomes MIT two years after its release. The drivers in `vendor/` have
their own licenses, see `vendor/README.md`.
