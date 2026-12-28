/** Collects the rows of an answer until a limit is reached: `rows`, `cells` (rows × columns), `bytes`, `chars` of a value. */
export class Page {
  rows = [];
  more = false;
  #cut = false;
  #bytes = 0;

  constructor(limits) {
    this.limits = limits;
  }

  /** Returns false when there is no place for the row. */
  add(values) {
    const { rows, cells, bytes } = this.limits;
    const count = this.rows.length;
    if (count >= rows || (count + 1) * values.length > cells || this.#bytes >= bytes) {
      this.more = true;
      return false;
    }
    const row = values.map((value) => this.#text(value));
    this.#bytes += Buffer.byteLength(JSON.stringify(row));
    this.rows.push(row);
    return true;
  }

  #text(value) {
    if (value === null) return null;
    if (value instanceof Uint8Array) return `(${value.length} bytes)`;
    const text = String(value);
    if (text.length <= this.limits.chars) return text;
    this.#cut = true;
    return `${text.slice(0, this.limits.chars)}…`;
  }

  answer(columns, extra) {
    const notes = [];
    if (this.more) notes.push(`There are more rows. Only the first ${this.rows.length} are here.`);
    if (this.#cut) notes.push(`Values longer than ${this.limits.chars} characters are cut and end with “…”.`);
    return { columns: columns.map((name) => name.slice(0, 200)), rows: this.rows, more: this.more, note: notes.join(" "), ...extra };
  }
}

export const quote = (name) => `"${name.replaceAll('"', '""')}"`;
