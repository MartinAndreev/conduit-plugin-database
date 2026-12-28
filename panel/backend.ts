import { host } from "@conduit/plugin";

export interface Connection {
  id: string;
  name: string;
  kind: "postgres" | "sqlite";
  access: "read" | "write";
}

export interface TableName {
  schema: string;
  name: string;
  kind: "table" | "view";
}

export interface Part {
  name: string;
  definition: string;
}

export interface Description {
  columns: { name: string; type: string; nullable: boolean; default: string | null }[];
  keys: Part[];
  indexes: Part[];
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

export const call = <T>(method: string, params: object, signal?: AbortSignal) => host.backend.call<T>(method, params, { signal });

export const problemText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Cells of `Table` for rows of a database. Columns are numbered, because two of them can have the same name. */
export const toTable = ({ columns, rows }: Pick<Answer, "columns" | "rows">) => ({
  columns: columns.map((header, index) => ({ id: String(index), header, mono: true })),
  rows: rows.map((row, index) => ({
    id: String(index),
    cells: Object.fromEntries(row.map((value, column) => [column, value ?? "NULL"])),
  })),
});
