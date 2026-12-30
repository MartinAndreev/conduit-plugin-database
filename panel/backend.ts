import { host, type TableProps } from "@conduit/plugin";
import type { Row, Values } from "./draft.ts";

export interface Connection {
  id: string;
  name: string;
  kind: string;
  access: "read" | "write";
}

/** What a kind of database is called and can do, see `databases/kinds.mjs`. */
export interface Kind {
  label: string;
  /** For the editor and for finding statements. `text` has one command on a line. */
  language: string;
  can: ("sort" | "explain" | "objects" | "diagram" | "documents" | "expiry")[];
  separator?: string;
  example?: string;
}

export interface TableName {
  schema: string;
  name: string;
  /** `table`, `view`, or the type of a key in Redis. */
  kind: string;
  detail?: string;
}

export interface TableList {
  tables: TableName[];
  more: boolean;
  current: string | null;
}

export interface Part {
  name: string;
  definition: string;
}

interface End {
  schema: string;
  table: string;
  columns: string[];
}

export interface ForeignKey {
  name: string;
  from: End;
  to: End;
}

export interface Description {
  columns: { name: string; type: string; nullable: boolean; default: string | null }[];
  keys: Part[];
  indexes: Part[];
  links: ForeignKey[];
  facts: { label: string; value: string }[];
  create: string | null;
}

export interface SchemaMap {
  tables: { schema: string; name: string; columns: { name: string; type: string; key?: "primary" | "foreign" }[] }[];
  links: ForeignKey[];
  more: boolean;
}

export interface SchemaObjects {
  objects: { kind: string; name: string; values?: string[] }[];
  more: boolean;
}

export interface Answer {
  columns: string[];
  rows: (string | null)[][];
  more: boolean;
  note: string;
  /** Only after a command that changes data. */
  command?: string;
  changed?: number | null;
}

type Editor = NonNullable<TableProps["columns"][number]["editor"]>;

export interface Field {
  name: string;
  type: string;
  editor?: Editor;
  /** Why it cannot be edited. */
  why?: string;
  /** What a new row has here when the user gives nothing: null for NULL, or a word for it. */
  unset: string | null;
  /** Can be written only in a new row. */
  onlyNew?: boolean;
}

/** Columns by number, for the rows where there are any. */
type Marks = Record<string, number[]>;

export interface RowsAnswer extends Answer {
  /** The place of the next page. Only the driver knows what it means. */
  next: string | number | null;
  /** The values of the key for each row, or null when the row has none. */
  keys: (string[] | null)[];
  cuts: Marks;
  locked?: Marks;
  absent?: Marks;
  expiry?: { seconds: string | null; at: string | null };
  edit: { key?: string[]; why?: string; fields: Field[]; fixed?: boolean };
}

/** Rows of a table with everything that the editor has to know. More pages can come behind them. */
export interface Page {
  fields: Field[];
  rows: Row[];
  more: boolean;
  next: string | number | null;
  note: string;
  why?: string;
  /** There is no place for another row. */
  fixed: boolean;
  expiry?: RowsAnswer["expiry"];
}

export function toPage({ columns, rows, keys, cuts, locked, absent, edit, more, next, note, expiry }: RowsAnswer): Page {
  const names = (marks: Marks | undefined, index: number) => (marks?.[index] ?? []).map((column) => columns[column]);
  return {
    fields: edit.fields,
    more,
    next,
    note,
    expiry,
    why: edit.why,
    fixed: edit.fixed ?? false,
    rows: rows.map((values, index) => {
      const parts = keys[index];
      const key = parts && edit.key ? Object.fromEntries(edit.key.map((name, part) => [name, parts[part]])) : null;
      return {
        id: key ? `key ${JSON.stringify(parts)}` : `row ${next}-${index}`,
        key,
        values: Object.fromEntries(values.map((value, column) => [columns[column], value])) as Values,
        cut: names(cuts, index),
        locked: names(locked, index),
        absent: names(absent, index),
      };
    }),
  };
}

/** Pages of documents can have different fields, and another type in the same one. */
export function together(first: Page, next: Page): Page {
  const known = new Map(first.fields.map((field) => [field.name, field]));
  const added = next.fields.filter((field) => !known.has(field.name));
  const other = next.fields.filter((field) => known.has(field.name) && known.get(field.name)!.type !== field.type).map((field) => field.name);
  const without = (page: Page) => (names: Field[]) => {
    const missing = names.filter((field) => !page.fields.some(({ name }) => name === field.name)).map((field) => field.name);
    return missing.length ? page.rows.map((row) => ({ ...row, absent: [...row.absent, ...missing], values: { ...Object.fromEntries(missing.map((name) => [name, null])), ...row.values } })) : page.rows;
  };
  const seen = new Set(first.rows.map((row) => row.id));
  return {
    ...next,
    fields: [...first.fields, ...added],
    rows: [
      ...without(first)(added),
      // Rows move between two pages when somebody adds or removes some, and Redis can send one twice.
      ...without(next)(first.fields)
        .filter((row) => !seen.has(row.id))
        .map((row) => (other.length ? { ...row, locked: [...row.locked, ...other] } : row)),
    ],
  };
}

export const call = <T>(method: string, params: object, signal?: AbortSignal) => host.backend.call<T>(method, params, { signal });

export const problemText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const tableId = ({ schema, name }: { schema: string; name: string }) => JSON.stringify([schema, name]);

/** The width of a column in pixels, from its name and its first values. Long texts are cut in the table. */
export function widthOf(name: string, values: (string | null | undefined)[]) {
  const longest = Math.max(name.length + 3, ...values.slice(0, 100).map((value) => value?.length ?? 4));
  return Math.min(340, Math.max(80, 30 + longest * 7));
}

/** Cells of `Table` for an answer. Columns are numbered, because two of them can have the same name. */
export const toTable = ({ columns, rows }: Pick<Answer, "columns" | "rows">) => ({
  columns: columns.map((header, index) => ({ id: String(index), header, mono: true, width: widthOf(header, rows.map((row) => row[index])) })),
  rows: rows.map((row, index) => ({
    id: String(index),
    cells: Object.fromEntries(row.map((value, column) => [column, value ?? "NULL"])),
  })),
});
