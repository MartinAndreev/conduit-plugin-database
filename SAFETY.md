# What a query can and cannot do

**Run** in the panel and the `query` tool of agents always read, also on a connection with writing on. **Run with changes…**
and the `change_data` tool show the text and ask first.

Each of these runs has a connection of its own, which is closed at the end. So nothing that one leaves behind, like a setting, a
lock or an open transaction, can reach the next one. Only the queries that the plugin itself writes, for the tree, the structure
and the rows, use connections again. They only read, and the server resets the connection after each.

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

## What this does not stop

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

The README has the commands that make such a user.
