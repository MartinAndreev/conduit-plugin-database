// Turns an answer into text for the clipboard.
import type { Answer } from "./backend.ts";

type Rows = Pick<Answer, "columns" | "rows">;

/** NULL is an empty place, and an empty text has quotes. */
export function toCsv({ columns, rows }: Rows) {
  const cell = (value: string | null) => (value === null ? "" : value === "" || /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
  return [columns, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}

/** All values stay texts, because a number of JSON would lose digits of a big one. */
export function toJson({ columns, rows }: Rows) {
  const seen = new Map<string, number>();
  const names = columns.map((name) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count > 1 ? `${name} (${count})` : name;
  });
  return JSON.stringify(
    rows.map((row) => Object.fromEntries(row.map((value, index) => [names[index], value]))),
    null,
    2,
  );
}
