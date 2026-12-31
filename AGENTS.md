# Database

This folder is a plugin for Conduit. There is no build step and there are no packages.

- `conduit plugin docs` explains everything. Read the topic before you change that part: `manifest`, `panels`, `viewers`,
  `process`, `languages`, `publish`. `conduit plugin docs types` and `icons` list the names that exist.
- After every change run `conduit plugin check .`. It finds mistakes and does not run the plugin.
- `conduit plugin dev . --once` links the folder to the running Conduit and shows its state.
  `conduit plugin logs conduit.database` shows errors.
- Do not ask for more permissions or a higher `execution` level than the plugin needs.
- Only the user allows a plugin, in Settings → Plugins. Do not try to do it for them.
- Never write passwords or keys in the files, in logs or in `host.storage`.
- Run `node --test` after every change, with the databases in Docker as `CONTRIBUTING.md` says. Remove them at the end.

## How it is made

- `databases/kinds.mjs` says what each database can do and which functions every driver has. Read it first. A new database is
  a new driver, an entry there and an option in `plugin.json`. Neither `server.mjs` nor the panel ask which database it is:
  they use `can` and what a driver answers.
- A driver is loaded when it is first used. `read`, `write` and `save` open a connection of their own with `session` and close it,
  because nothing that a query sets may stay for the next one. Queries that the plugin writes itself use `browse`, which takes a
  connection from `databases/pool.mjs`. Never run a text of the user or of an agent there. Every trip to a far server counts, so
  ask for several things at once.
- `read` must never change data, and the database has to refuse it, not a guess from the text. A new way to write on a read-only
  connection belongs in the lists of commands in `test/`. What cannot be stopped belongs in `SAFETY.md`.
- Never use `eval`, `Function` or `vm`. A MongoDB command is parsed as data.
- `save` compares the old values and saves all changes or none. The SQL databases share `databases/changes.mjs` for this, and
  the tests in `test/editing.mjs`.
- Texts for the user are simple English and say what to do next.
- `vendor/` is made by a tool. Do not edit it, see `vendor/README.md`.
- In the panel, `draft.ts` keeps the changes that are not saved yet, `grid.ts` turns an answer into cells, `runs.ts` runs queries,
  and `saved.ts` is the only file that writes in `host.storage`. A panel can be 2 MB and an answer 4 MB: keep the limits in
  `server.mjs` below that.
