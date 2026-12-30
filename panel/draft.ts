// What the user changed in a table and did not save yet. Nothing here imports the panel, so tests can use it.

/** Values by column, always as text, with null for NULL. */
export type Values = Record<string, string | null>;

/** A row as the database has it. Without a key it cannot be found again, so it cannot be changed. */
export interface Row {
  id: string;
  key: Values | null;
  /** The shown values. A long one is cut. */
  values: Values;
  /** Columns whose shown value is cut. */
  cut: string[];
  locked: string[];
  /** Columns that this document does not have. */
  absent: string[];
}

/** The type of each column at the time of the change. In MongoDB it can be another one after the next load. */
type Types = Record<string, string>;

export interface Column {
  name: string;
  type: string;
  /** Why it cannot be edited. Such a column is not compared either. */
  why?: string;
}

interface Changed {
  key: Values;
  set: Values;
  old: Values;
  types: Types;
  /** A whole document as JSON instead of single values. */
  document?: string;
  oldDocument?: string;
  removed?: boolean;
}

interface Added {
  id: string;
  set: Values;
  types: Types;
  document?: string;
}

export interface Draft {
  rows: Record<string, Changed>;
  added: Added[];
  /** When the whole thing expires, in seconds, or null for never. `at` is what it was. */
  expiry?: { seconds: string | null; at: string | null };
}

/** The same as the process takes, see `databases/changes.mjs`. */
export interface Change {
  action: "update" | "delete" | "insert" | "expire";
  key?: Values;
  set?: Values;
  old?: Values;
  types?: Types;
  document?: string;
  oldDocument?: string;
}

export const EMPTY: Draft = { rows: {}, added: [] };

const NEW = "new ";
export const isNew = (id: string) => id.startsWith(NEW);

/** `old` is the whole value that the database had, also when the shown one is cut. */
export function setValue(draft: Draft, row: Row, { name, type }: Column, value: string | null, old: string | null): Draft {
  if (!row.key) return draft;
  const before = draft.rows[row.id] ?? { key: row.key, set: {}, old: {}, types: {} };
  const first = name in before.old ? before.old[name] : old;
  if (value === first) return withRow(draft, row.id, { ...before, set: without(before.set, name), old: without(before.old, name) });
  return withRow(draft, row.id, {
    ...before,
    set: { ...before.set, [name]: value },
    old: { ...before.old, [name]: first },
    types: { ...before.types, [name]: before.types[name] ?? type },
  });
}

/** Without one column. */
const without = (values: Values, column: string): Values => Object.fromEntries(Object.entries(values).filter(([name]) => name !== column));

function withRow(draft: Draft, id: string, next: Changed): Draft {
  const { [id]: _, ...others } = draft.rows;
  const isChanged = next.removed || next.document !== undefined || Object.keys(next.set).length > 0;
  return { ...draft, rows: isChanged ? { ...others, [id]: next } : others };
}

export function setDocument(draft: Draft, row: Row, document: string, oldDocument: string): Draft {
  if (!row.key) return draft;
  const before = draft.rows[row.id]?.oldDocument ?? oldDocument;
  const same = document === before;
  return withRow(draft, row.id, { key: row.key, set: {}, old: {}, types: {}, ...(same ? {} : { document, oldDocument: before }) });
}

/** Marks rows to be deleted, or takes the mark away when all of them have it. New rows just go. */
export function toggleRemoved(draft: Draft, rows: Row[], added: string[], columns: Column[]): Draft {
  const all = rows.length > 0 && rows.every((row) => draft.rows[row.id]?.removed);
  const next = rows.reduce((result, row) => {
    const { id, key } = row;
    if (!key) return result;
    // What was seen is compared when the row is deleted, so a change by somebody else is not lost with it.
    const seen = columns.filter(({ name, why }) => !why && !(name in key) && name in row.values && !row.cut.includes(name) && !row.locked.includes(name));
    return withRow(result, id, {
      key,
      set: {},
      old: Object.fromEntries(seen.map(({ name }) => [name, row.values[name]])),
      types: Object.fromEntries(seen.map(({ name, type }) => [name, type])),
      removed: !all,
    });
  }, draft);
  return { ...next, added: next.added.filter((row) => !added.includes(row.id)) };
}

/** A changed cell that the database has another value in now. `now` is undefined when only a cut value is known. */
export interface Conflict {
  row: Row;
  column: string;
  now: string | null | undefined;
}

export function conflicts(draft: Draft, rows: Row[]): Conflict[] {
  return rows.flatMap((row) =>
    Object.entries(draft.rows[row.id]?.old ?? {}).flatMap(([column, old]): Conflict[] => {
      const now = row.values[column] ?? null;
      if (!row.cut.includes(column)) return now === old ? [] : [{ row, column, now }];
      return now !== null && old?.startsWith(now.replace(/…$/, "")) ? [] : [{ row, column, now: undefined }];
    }),
  );
}

/** Keeps the change of the user over the new value, which the user has seen now. */
export const keepMine = (draft: Draft, list: Conflict[]): Draft =>
  list.reduce((result, { row, column, now }) => {
    const change = result.rows[row.id];
    if (now === undefined || !change) return result;
    const set = change.set[column] === now ? without(change.set, column) : change.set;
    return withRow(result, row.id, { ...change, set, old: { ...change.old, [column]: now } });
  }, draft);

/** Forgets what the user wanted to do with these cells. A row that was to be deleted stays. */
export const takeTheirs = (draft: Draft, list: Conflict[]): Draft =>
  list.reduce((result, { row, column }) => {
    const change = result.rows[row.id];
    if (!change) return result;
    const { removed, ...rest } = change;
    return withRow(result, row.id, removed ? { ...rest, set: {}, old: {} } : { ...rest, set: without(change.set, column), old: without(change.old, column) });
  }, draft);

export function addRow(draft: Draft, document?: string): Draft {
  const last = Math.max(0, ...draft.added.map((row) => Number(row.id.slice(NEW.length))));
  return { ...draft, added: [...draft.added, { id: `${NEW}${last + 1}`, set: {}, types: {}, document }] };
}

export const setNewValue = (draft: Draft, id: string, { name, type }: Column, value: string | null): Draft => ({
  ...draft,
  added: draft.added.map((row) => (row.id === id ? { ...row, set: { ...row.set, [name]: value }, types: { ...row.types, [name]: type } } : row)),
});

export const setNewDocument = (draft: Draft, id: string, document: string): Draft => ({
  ...draft,
  added: draft.added.map((row) => (row.id === id ? { ...row, document } : row)),
});

export function count(draft: Draft) {
  const rows = Object.values(draft.rows);
  const removed = rows.filter((row) => row.removed).length;
  const parts = [
    [rows.length - removed, "changed"],
    [draft.added.length, "new"],
    [removed, "to delete"],
  ] as const;
  const texts = parts.filter(([number]) => number).map(([number, name]) => `${number} ${name}`);
  if (draft.expiry) texts.push("the time to expire");
  return { all: rows.length + draft.added.length + (draft.expiry ? 1 : 0), text: texts.join(", ") };
}

export function toChanges(draft: Draft): Change[] {
  const changes: Change[] = Object.values(draft.rows).map(({ key, set, old, types, document, oldDocument, removed }) => {
    if (document !== undefined) return { action: "update", key, document, oldDocument };
    return removed ? { action: "delete", key, old, types } : { action: "update", key, set, old, types };
  });
  for (const { set, types, document } of draft.added) changes.push(document === undefined ? { action: "insert", set, types } : { action: "insert", document });
  if (draft.expiry) changes.push({ action: "expire", set: { seconds: draft.expiry.seconds }, old: { at: draft.expiry.at } });
  return changes;
}
