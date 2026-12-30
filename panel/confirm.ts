/** Conduit cuts a longer text in a question without a word. */
const MAX_CHARS = 3800;

/** What the user has to read before a change. `hidden` says that not all of it has a place. */
export function confirmText(statements: string[], note = "") {
  const all = [...(note ? [note, ""] : []), statements.join(";\n\n")].join("\n");
  return { shown: all.slice(0, MAX_CHARS), hidden: all.length > MAX_CHARS };
}
