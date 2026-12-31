# Database for Conduit

See and edit your data next to the chat, and let agents read it. For PostgreSQL, MySQL, SQLite, MongoDB and Redis.

![A table of orders. One comment is changed and marked, and a list with the values of a status is open](images/edit.webp)

- **Edit in place.** Double-click a cell. The editor fits the type, and you see every change before it is saved.
- **Run queries** with completion, Explain, history and saved queries.
- **Look at the structure**: columns, keys, indexes and a diagram of the tables.
- **Let agents read.** They can look at tables and run queries. A change always asks you first.
- **Only reading, until you decide.** A new connection cannot change anything until you turn writing on.

| | Data | Structure | Query | Explain | Diagram |
|---|---|---|---|---|---|
| PostgreSQL 14 or newer | ✓ | ✓ | SQL | ✓ | ✓ |
| MySQL 8.0 or newer, not MariaDB | ✓ | ✓ | SQL | ✓ | ✓ |
| SQLite | ✓ | ✓ | SQL | ✓ | ✓ |
| MongoDB 4.4 or newer | ✓ | ✓ | `db.orders.find({ … })` or a command as JSON | ✓ | |
| Redis 6.2 or newer | ✓ | ✓ | one command, like `HGETALL user:1` | | |

## Install

You need Conduit **0.10.0** or newer, and Node.js **22.16** or newer as `node` in the `PATH`.

1. In Conduit open **Settings → Plugins → Install** and paste `https://github.com/MartinAndreev/conduit-plugin-database`.
2. Review the plugin and allow it. It has a process of its own to reach databases, so it runs with all your rights.
3. Open it in the list and choose **Add connection**. SQLite needs the full path of the file, the others a server. The password
   goes to the keychain of the system.
4. Open a thread and choose **Database** at the top.

## Edit data

Turn writing on for the connection in Settings. The panel then shows **Writing is on**, and cells can be edited.

- The editor fits the type: numbers, yes or no, the values of an enum, dates, long text, JSON. NULL and an empty text are
  different things. A MongoDB document can also be edited as a whole, and a Redis key can get a time to expire.
- Changes are collected and marked. **Save** first shows what will run and asks. Everything is saved together or nothing is.
- Each change also compares the old values. When somebody else changed the row, nothing is saved. After a refresh you choose
  **Take their values** or **Keep my changes**.

<img src="images/save.webp" width="368" alt="The question before saving, with the UPDATE that will run">

Not editable: views, tables without a primary key or another unique key without NULL, MySQL tables whose engine has no
transactions (MyISAM), binary values, generated columns, and Redis streams and types of modules.

A MongoDB server that is not a replica set has no transactions. It saves one document after another, and the question says so.

## Run queries

![A query that joins two tables, with its result below](images/query.webp)

- **Run** only reads. It runs the selection, or the command where the cursor is.
- **Run with changes…** shows the text and asks. It is there only when writing is on.
- Copy a result as CSV or JSON, and keep queries that you need again.

## See how tables belong together

![A diagram with customers, orders, products and the lines of their foreign keys](images/diagram.webp)

A click opens the table. **Structure** has the details: types, keys, indexes and foreign keys. For MongoDB it shows the fields
in a sample of documents.

## Agents

| Tool | |
|---|---|
| `list_connections`, `list_tables`, `describe_table` | what there is |
| `query` | reads, up to 100 rows |
| `change_data` | asks you each time and shows the exact text. It needs a connection with writing on |

An agent never sees a password or a server, only the name and the kind of a connection and if it can write.

## Use a user that can only read

The plugin lets the database itself refuse changes where that is possible. MongoDB and Redis have no read-only mode, so there
the rule is in the plugin. A heavy query or a powerful function can still do harm everywhere, so give agents a user that can
only read. [SAFETY.md](SAFETY.md) says exactly what is stopped for each database, and what is not.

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

## Encryption (TLS)

| Setting | |
|---|---|
| Automatic (default) | off for a server on this computer, otherwise like *verify* |
| Disable | no encryption. MySQL on another computer can then refuse the login, because the plugin does not send the password with a key that nobody has verified |
| Require | encrypted, but any certificate is good, so it does not prove which server answers |
| Verify | encrypted, and the certificate has to be valid for the name of the server. For a private CA give the file with its certificate. MySQL needs a name here, not an IP address |

## Limits

- Every run has a new connection: temporary tables, `SET`, `USE` and open transactions do not stay. With several commands
  selected, up to 50 run one after another. With changes, each is saved on its own.
- For the tree, the structure and the rows the plugin keeps up to 3 connections open, and closes them after a minute without
  work. PostgreSQL does not delete a database that somebody is connected to. When another program has to do that, wait a minute
  or close Conduit. **Run with changes…** closes them itself.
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

## Work on the plugin

[CONTRIBUTING.md](CONTRIBUTING.md) has the files and the tests. To try a local copy: `conduit plugin dev <folder> --once`.

## License

[FSL-1.1-MIT](LICENSE.md), like Conduit. Each version becomes MIT two years after its release. The drivers in `vendor/` have
their own licenses, see `vendor/README.md`.
