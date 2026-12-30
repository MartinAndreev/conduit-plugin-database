/**
 * Turns the changes that a person made in a table into statements.
 *
 * A change is one of
 *   { action: "update", key, set, old }   old: what the changed columns had
 *   { action: "delete", key, old }        old: what the person saw of the row
 *   { action: "insert", set }
 * where `key`, `set` and `old` are values by column, always as text, with null for NULL.
 *
 * A dialect says how its database writes things. `param(value)` puts a value in the statement and returns its place:
 *   quote(name), placeholder(number), literal(value)
 *   value(column, value, param)    a new value
 *   isKey(column, value, param)    finds the row, with an index
 *   isSame(column, value, param)   compares exactly, also NULL
 *   emptyRow                       the rest of INSERT for a row with only defaults
 */
export function statement(dialect, table, change) {
  const values = [];
  const text = write(dialect, table, change, (value) => dialect.placeholder(values.push(value)));
  // The same function writes both, so what the person agrees to is what runs.
  return { text, values, shown: write(dialect, table, change, (value) => (value === null ? "NULL" : dialect.literal(value))) };
}

function write(dialect, table, { action, key = {}, set = {}, old = {} }, param) {
  const { quote } = dialect;
  const list = (values, part, separator) =>
    Object.entries(values)
      .map(([column, value]) => part(column, value))
      .join(separator);
  const where = () =>
    [
      list(key, (column, value) => dialect.isKey(column, value, param), " AND "),
      list(old, (column, value) => dialect.isSame(column, value, param), " AND "),
    ]
      .filter(Boolean)
      .join(" AND ");
  if (action !== "insert" && !Object.keys(key).length) throw new Error("A row without a key cannot be changed");
  switch (action) {
    case "update":
      return `UPDATE ${table} SET ${list(set, (column, value) => `${quote(column)} = ${dialect.value(column, value, param)}`, ", ")} WHERE ${where()}`;
    case "delete":
      return `DELETE FROM ${table} WHERE ${where()}`;
    case "insert":
      if (!Object.keys(set).length) return `INSERT INTO ${table} ${dialect.emptyRow}`;
      return `INSERT INTO ${table} (${Object.keys(set).map(quote).join(", ")}) VALUES (${list(set, (column, value) => dialect.value(column, value, param), ", ")})`;
    default:
      throw new Error(`There is no change “${action}”`);
  }
}

/** Finds the row of a change again, to say what it has now. */
export function currentRow(dialect, table, columns, { key }) {
  const values = [];
  const param = (value) => dialect.placeholder(values.push(value));
  const where = Object.entries(key).map(([column, value]) => dialect.isKey(column, value, param));
  return { text: `SELECT ${columns.join(", ")} FROM ${table} WHERE ${where.join(" AND ")}`, values };
}

const ORDER = ["delete", "update", "insert"];

/** Deleted rows go first, so that a new row can take the place of an old one. */
export function inOrder(changes) {
  if (!Array.isArray(changes) || !changes.length) throw new Error("There are no changes to save");
  return changes.toSorted((a, b) => ORDER.indexOf(a.action) - ORDER.indexOf(b.action));
}

export const NOTHING_SAVED = "Nothing was saved.";

/** `now` are the values of the row at this moment by column, or null when it is gone. */
export function conflict({ key, old = {} }, now, ending = NOTHING_SAVED) {
  const changed = Object.entries(now ?? {}).filter(([column, value]) => column in old && value !== old[column]);
  const reason = now
    ? `was changed by somebody else${changed.length ? `: ${changed.map(([column, value]) => `${column} is now ${value === null ? "NULL" : `“${short(value)}”`}`).join(", ")}` : ""}`
    : "is not there any more";
  return new Error(`The row ${rowName(key)} ${reason}.\n${[ending, "Refresh the table and try again."].filter(Boolean).join(" ")}`);
}

/** A problem of the database with one of many changes. */
export function changeProblem(change, message, ending = NOTHING_SAVED) {
  const row = change.action === "insert" ? "a new row" : change.action === "delete" ? `deleting the row ${rowName(change.key)}` : `the row ${rowName(change.key)}`;
  return new Error(`Problem with ${row}: ${message}\n${ending}`);
}

const rowName = (key = {}) =>
  Object.entries(key)
    .map(([column, value]) => `${column} = ${short(value)}`)
    .join(", ");

const short = (value) => (value === null ? "NULL" : value.length > 60 ? `${value.slice(0, 60)}…` : value);

export const NO_KEY =
  "Rows cannot be edited here, because the table has no primary key and no other unique columns without NULL. Without one a row cannot be told from another.";
