/**
 * The databases that the plugin knows. The driver of one is loaded when the first connection of its kind is used.
 *
 * `can` says what the panel offers for a kind, so that neither the panel nor the server ask which database it is:
 *   sort        `rows` takes `sort`
 *   explain     `read` takes `explain`
 *   objects     `objects`: what a schema has besides tables
 *   diagram     `schema`: tables with columns and foreign keys
 *   documents   a row can be edited as one JSON document, `cell` without a column gives it
 *   expiry      `rows` says when the opened thing expires, and an `expire` change moves that
 *
 * Every driver has these functions, all with (fields of the connection, params, limits, signal):
 *   tables     { filter } → { tables: [{ schema, name, kind }], more, current }
 *   describe   { schema, table } → { columns, keys, indexes, links, facts, create }
 *   rows       { schema, table, offset, sort } → an answer with { next, edit, keys, cuts }
 *   cell       { schema, table, key, column } → { value }, the whole value of a cell
 *   preview    { schema, table, changes } → { statements, note }, what `save` would do
 *   save       { schema, table, changes } → { saved }, all changes or none
 *   read       { sql, explain } → an answer. The database itself has to refuse every change
 *   write      { sql } → an answer with { command, changed }
 * and `objects` and `schema` when it can.
 */
export const kinds = {
  postgres: {
    label: "PostgreSQL",
    language: "postgresql",
    can: ["sort", "explain", "objects", "diagram"],
    load: () => import("./postgres.mjs"),
  },
  mysql: {
    label: "MySQL",
    language: "mysql",
    can: ["sort", "explain", "objects", "diagram"],
    load: () => import("./mysql.mjs"),
  },
  sqlite: {
    label: "SQLite",
    language: "sqlite",
    can: ["sort", "explain", "objects", "diagram"],
    load: () => import("./sqlite.mjs"),
  },
  mongodb: {
    label: "MongoDB",
    language: "javascript",
    can: ["sort", "explain", "documents"],
    example: 'db.orders.find({ paid: true }).sort({ _id: -1 }).limit(20)',
    load: () => import("./mongodb.mjs"),
  },
  redis: {
    label: "Redis",
    language: "text",
    can: ["expiry"],
    /** The names of keys are a tree with this between the parts. */
    separator: ":",
    example: "HGETALL user:1",
    load: () => import("./redis.mjs"),
  },
};

export function driverOf(kind) {
  if (!Object.hasOwn(kinds, kind)) throw new Error("The connection has an unknown kind of database");
  return kinds[kind].load();
}

/** What the panel needs to know. */
export const describeKinds = () => Object.fromEntries(Object.entries(kinds).map(([kind, { load, ...rest }]) => [kind, rest]));
