# Database for Conduit

Look at PostgreSQL and SQLite databases next to the chat, run SQL, and let agents read them.

- **Panel**: tables and views, structure (columns, types, keys, indexes), rows page by page, an SQL editor with Run, Explain
  and Stop.
- **Tools for agents**: `list_connections`, `list_tables`, `describe_table`, `query` (only reads) and `change_data`, which
  always asks you first and shows the exact SQL.

## What you need

- Node.js **22.16 or newer** as `node` in the `PATH`. SQLite is part of it, nothing else has to be installed.
- For PostgreSQL: a server, version 14 or newer.

## Install and try

It needs a Conduit newer than v0.8.1.

1. Conduit → Settings → Plugins → Install, with `https://github.com/MartinAndreev/conduit-plugin-database`. From a local copy:
   `conduit plugin dev <folder> --once`.
2. Review and allow it. It needs a process of its own to reach databases, so it runs with all your rights.
3. Open the plugin in the list and choose **Add connection**. SQLite needs the full path of the file. PostgreSQL needs a server
   and a user. The password goes to the keychain of the system.
4. Open a thread and choose **Database** at the top.

TLS for PostgreSQL:

| Setting | |
|---|---|
| Automatic (default) | off for a server on this computer, otherwise like *verify* |
| Disable | no encryption |
| Require | encrypted, but any certificate is good, so it does not prove which server answers |
| Verify | encrypted, and the certificate has to be valid for the name of the server. For a private CA give the file with its certificate |

## Reading and writing

A connection only reads until you turn writing on in Settings. Then the panel shows **Writing is on** and gets a second button,
**Run with changes…**, which shows the SQL and asks. **Run** and the `query` tool always read, also on such a connection.

The database refuses a change, the plugin does not guess from the text of the SQL:

- **PostgreSQL**: each query has a new connection and a read-only transaction that is never committed. The query runs as
  `DECLARE … CURSOR FOR <query>`, one command per call. PostgreSQL takes only a `SELECT` or `VALUES` there, so `COMMIT`, `SET`,
  `DO`, `CALL` and `COPY … TO PROGRAM` do not even start.
- **SQLite**: the file is opened only for reading, and the query has to be good for a view. SQLite takes only a `SELECT` or
  `VALUES` there, so `ATTACH`, `PRAGMA` and `VACUUM INTO` do not start. Extensions cannot be loaded.

### What this does not stop

A read-only transaction protects the data of that database. It does not stop a **function** that acts outside of the transaction:

- a superuser can write files on the server (`lo_export`), read them (`pg_read_file`), end other connections or reload the
  settings;
- `dblink` and similar extensions open a second connection, which can write, when the query knows a password or the server
  asks for none;
- your own functions in languages like `plpython3u` can do anything.

So use a user that can only read, above all when agents work with the connection:

```sql
CREATE ROLE conduit_reader LOGIN PASSWORD '…';
GRANT pg_read_all_data TO conduit_reader;
```

## Limits

- One command at a time. Every run has a new connection: temporary tables, `SET` and open transactions do not stay.
- The panel shows at most 500 rows of a query and 15000 cells at once, and agents get at most 100 rows. Values are cut to 300 and
  200 characters. A note says when something is missing.
- A query stops after 5 minutes, one of the `query` tool after 1 minute. Stop ends it in the database too.
- `SHOW` and `PRAGMA` do not run in Run. Use `current_setting('…')` and `pragma_table_info('…')`, or Run with changes.
- `COPY` from and to the client does not work.
- SQLite makes `-wal` and `-shm` files next to a database in WAL mode, also for reading.

## Tests

```sh
node --test
```

The tests for PostgreSQL need a server and a superuser. They make a database of their own and delete it:

```sh
TEST_POSTGRES=postgres://postgres:password@localhost:5432/postgres node --test
```

`TEST_POSTGRES_CA=<file>` adds the tests for TLS. The server then needs a certificate for `localhost`, signed by this CA.

## Files

| | |
|---|---|
| `plugin.json` | what the plugin may do, the connections, the tools |
| `server.mjs` | the process: requests of Conduit, limits, who may write |
| `postgres.mjs`, `sqlite.mjs`, `sqlite-query.mjs` | the two databases |
| `panel.tsx`, `panel/` | the panel |
| `vendor/` | the PostgreSQL driver `pg` as one file, with licenses |

## License

[FSL-1.1-MIT](LICENSE.md), like Conduit. Each version becomes MIT two years after its release. The PostgreSQL driver has its
own licenses, see `vendor/pg.LICENSES.txt`.
