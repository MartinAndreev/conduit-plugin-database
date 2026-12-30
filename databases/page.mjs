/** Collects the rows of an answer until a limit is reached: `rows`, `cells` (rows × columns), `bytes`, `chars` of a value. */
export class Page {
  rows = [];
  more = false;
  /** For each row the values that were behind the shown ones. They are never cut. */
  keys = [];
  /** The numbers of the columns whose value is cut, by the number of the row. */
  cuts = {};
  #bytes = 0;

  /** `shown` is the number of values in a row for the page. The rest goes to `keys`. */
  constructor(limits, shown = Infinity) {
    this.limits = limits;
    this.shown = shown;
  }

  /** Returns false when there is no place for the row. */
  add(all) {
    const values = all.length > this.shown ? all.slice(0, this.shown) : all;
    const { rows, cells, bytes } = this.limits;
    const count = this.rows.length;
    if (count >= rows || (count + 1) * values.length > cells || this.#bytes >= bytes) {
      this.more = true;
      return false;
    }
    const row = values.map((value, column) => this.#text(value, count, column));
    this.#bytes += Buffer.byteLength(JSON.stringify(row));
    this.rows.push(row);
    this.keys.push(all.slice(this.shown));
    return true;
  }

  #text(value, row, column) {
    if (value === null || value === undefined) return null;
    if (value instanceof Uint8Array) return bytesText(value.length);
    const text = String(value);
    if (text.length <= this.limits.chars) return text;
    (this.cuts[row] ??= []).push(column);
    return `${wholeCharacters(text.slice(0, this.limits.chars))}…`;
  }

  answer(columns, extra) {
    const notes = [];
    // The pages of a table have keys, and the next one is a click away.
    if (this.more && !extra?.keys) notes.push(`There are more rows. Only the first ${this.rows.length} are here.`);
    if (Object.keys(this.cuts).length) notes.push(`Values longer than ${this.limits.chars} characters are cut and end with “…”.`);
    return { columns: columns.map((name) => name.slice(0, 200)), rows: this.rows, more: this.more, note: notes.join(" "), ...extra };
  }
}

/** Half of a character outside of the basic plane is not a text any more. */
const wholeCharacters = (text) => (/[\uD800-\uDBFF]$/.test(text) ? text.slice(0, -1) : text);

export const bytesText = (count) => `(${count} bytes)`;

export const quote = (name) => `"${name.replaceAll('"', '""')}"`;

/** What a table shows in a new row where the database puts a value itself. The others show null, or "" when nothing is there. */
export const DEFAULT = "default";

/** The place of the next page, as it comes back from the panel. */
export const placeOf = (offset) => Math.max(0, Math.trunc(Number(offset)) || 0);

/** A value that is longer than this does not fit in the editor of the panel. */
const MAX_VALUE_CHARS = 500_000;

export function wholeValue(text) {
  if (text !== null && text.length > MAX_VALUE_CHARS) throw new Error("The value is too long to edit it here");
  return { value: text };
}
