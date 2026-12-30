// Turns the rows of a page and the changes of the user into the props of a table. Tests use it without the panel.
import { widthOf, type Page } from "./backend.ts";
import { type Draft, type Row, type Values } from "./draft.ts";

/** An opened cell whose value is too long to be always in the table. */
export interface OpenCell {
  row: string;
  column: string;
  value: string;
}

/** The process cuts at the same length. */
const MAX_CHARS = 300;
const isLong = (value: string | null) => value !== null && value.length > MAX_CHARS;
const short = (value: string) => (isLong(value) ? `${value.slice(0, MAX_CHARS)}…` : value);

interface Options {
  editable: boolean;
  sortable: boolean;
  open: OpenCell | null;
}

/** Columns have numbers as ids, because a name can be anything. */
export function gridOf(page: Page, draft: Draft, { editable, sortable, open }: Options) {
  const { fields } = page;
  const ids = fields.map((_, index) => String(index));
  const idsOf = (names: string[]) => ids.filter((_, index) => names.includes(fields[index].name));
  const old = fields.filter((field) => field.onlyNew).map((field) => field.name);

  /** `cutNames` are columns whose value here is only the beginning. */
  function cellsOf(id: string, valueOf: (index: number) => string | null | undefined, cutNames: string[]) {
    const cells: Record<string, string> = {};
    const values: Values = {};
    const loading: string[] = [];
    for (const [index, column] of ids.entries()) {
      const value = valueOf(index);
      // Undefined is a value that is not there at all, which is not NULL.
      cells[column] = value === undefined ? "" : value === null ? "NULL" : short(value);
      if (!editable || !fields[index].editor) continue;
      if (value === null) values[column] = null;
      else if (value !== undefined && (isLong(value) || cutNames.includes(fields[index].name))) {
        // The editor waits for the whole value, so a cut one can never be saved.
        if (open?.row === id && open.column === column) values[column] = open.value;
        else loading.push(column);
      }
    }
    return { id, cells, ...(Object.keys(values).length && { values }), ...(loading.length && { loading }) };
  }

  function oldRow(row: Row) {
    const change = draft.rows[row.id];
    const set = change?.set ?? {};
    const valueOf = (index: number) => {
      const { name } = fields[index];
      if (name in set) return set[name];
      return row.absent.includes(name) ? undefined : row.values[name];
    };
    const cells = cellsOf(row.id, valueOf, row.cut.filter((name) => !(name in set)));
    if (!editable) return cells;
    const isClosed = !row.key || change?.removed || change?.document !== undefined;
    const locked = isClosed ? ids : idsOf([...row.locked, ...old]);
    return {
      ...cells,
      ...(locked.length && { locked }),
      ...(change && { tone: change.removed ? ("removed" as const) : ("changed" as const), changed: idsOf(Object.keys(set)) }),
    };
  }

  function newRow({ id, set, document }: Draft["added"][number]) {
    if (document !== undefined) return { id, cells: { [ids[0] ?? "0"]: short(document) }, locked: ids, tone: "added" as const };
    const row = cellsOf(id, (index) => (fields[index].name in set ? set[fields[index].name] : (fields[index].unset ?? null)), []);
    // The word for an unset value is only shown. The editor starts empty.
    const unset = ids.filter((_, index) => !(fields[index].name in set) && fields[index].unset !== null);
    return { ...row, values: { ...row.values, ...Object.fromEntries(unset.map((column) => [column, ""])) }, tone: "added" as const };
  }

  return {
    // A collection without documents has no fields yet.
    columns: (ids.length ? fields : [{ name: "document", editor: undefined }]).map(({ name, editor }, index) => ({
      id: String(index),
      header: name,
      mono: true,
      width: widthOf(name, page.rows.map((row) => row.values[name])),
      sortable,
      ...(editable && editor && { editor }),
    })),
    rows: [...(editable ? draft.added.map(newRow) : []), ...page.rows.map(oldRow)],
  };
}
