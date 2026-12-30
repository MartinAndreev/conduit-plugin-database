// Edits a table like the panel: the same code turns pages into rows and collects the changes.
import { registerHooks } from "node:module";

registerHooks({
  resolve: (name, context, next) => (name === "@conduit/plugin" ? { url: new URL("host.mjs", import.meta.url).href, shortCircuit: true } : next(name, context)),
});
const { toPage } = await import("../panel/backend.ts");
const drafts = await import("../panel/draft.ts");

/** Opens a table of a connection. `row("id", "5")` gives the row where the column has this value. */
export async function openTable(plugin, connection, schema, table, more = {}) {
  const target = { connection, schema, table };
  const answer = await plugin.call("tables.rows", { ...target, ...more });
  const page = toPage(answer);
  let draft = drafts.EMPTY;
  const field = (name) => {
    const found = page.fields.find((one) => one.name === name);
    if (!found) throw new Error(`no column ${name}`);
    return found;
  };
  const sheet = {
    answer,
    page,
    field,
    row(name, value) {
      const found = page.rows.find((row) => row.values[name] === value);
      if (!found) throw new Error(`no row where ${name} is ${value}`);
      return found;
    },
    async set(row, name, value) {
      const { editor, why } = field(name);
      if (!editor || row.locked.includes(name) || !row.key) throw new Error(`locked: ${why}`);
      const old = row.cut.includes(name) ? (await plugin.call("tables.cell", { ...target, key: row.key, column: name })).value : row.values[name];
      draft = drafts.setValue(draft, row, field(name), value, old);
      return sheet;
    },
    add(values, document) {
      draft = drafts.addRow(draft, document);
      const { id } = draft.added.at(-1);
      for (const [name, value] of Object.entries(values)) draft = drafts.setNewValue(draft, id, field(name), value);
      return sheet;
    },
    remove(...rows) {
      draft = drafts.toggleRemoved(draft, rows, [], page.fields);
      return sheet;
    },
    async document(row, change) {
      const { value } = await plugin.call("tables.cell", { ...target, key: row.key });
      draft = drafts.setDocument(draft, row, change(value), value);
      return sheet;
    },
    expire(seconds) {
      draft = { ...draft, expiry: { seconds, at: page.expiry.at } };
      return sheet;
    },
    preview: () => plugin.call("changes.preview", { ...target, changes: drafts.toChanges(draft) }),
    save: () => plugin.call("changes.save", { ...target, changes: drafts.toChanges(draft) }),
  };
  return sheet;
}
