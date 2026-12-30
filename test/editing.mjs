import assert from "node:assert/strict";
import { test } from "node:test";
import { openTable } from "./sheet.mjs";

export const ODD_TABLE = "it's a \"tablé\" `of` select ; --";
export const ODD_COLUMN = "from \"здравей\" `it's` ?$1 :a";

/**
 * What editing has to do in every SQL database. `run` runs commands past the plugin, `rows` gives all rows of a query as
 * texts, `schema` is where the tables are and `quote` writes a name.
 */
export function editingTests({ plugin, run, rows, schema, quote }) {
  const open = (table, more) => openTable(plugin, "writer", schema, table, more);

  test("editing: makes the tables", async () => {
    await run(
      `CREATE TABLE notes (id bigint PRIMARY KEY, title varchar(40), body text, amount decimal(30, 10), made date, count int NOT NULL DEFAULT 7)`,
      `INSERT INTO notes VALUES (1, 'one', NULL, 1.5, '2026-01-02', 1), (2, '', 'text', NULL, NULL, 2), (3, 'three', 'x', 3, NULL, 3), (9007199254740993, 'big', '', 0, NULL, 4)`,
      `CREATE TABLE pairs (a int NOT NULL, b varchar(20) NOT NULL, note varchar(20), PRIMARY KEY (a, b))`,
      `INSERT INTO pairs VALUES (1, 'x', 'first'), (1, 'y', 'second'), (2, 'x', 'third')`,
      `CREATE TABLE loose (a int, b int)`,
      `INSERT INTO loose VALUES (1, 1), (1, 1)`,
      `CREATE TABLE codes (code varchar(20) NOT NULL UNIQUE, maybe int UNIQUE, note varchar(20))`,
      `INSERT INTO codes VALUES ('a', NULL, 'n')`,
      `CREATE TABLE ${quote(ODD_TABLE)} (${quote("order")} int PRIMARY KEY, ${quote(ODD_COLUMN)} varchar(100))`,
      `INSERT INTO ${quote(ODD_TABLE)} VALUES (1, 'old')`,
      `CREATE VIEW note_titles AS SELECT id, title FROM notes`,
    );
  });

  test("editing: changes, adds and deletes rows together", async () => {
    const notes = await open("notes");
    await notes.set(notes.row("id", "1"), "title", "it's \\ new — здравей 🎉");
    await notes.set(notes.row("id", "1"), "body", "two\nlines");
    notes.remove(notes.row("id", "3")).add({ id: "3", title: "again" });
    const { statements } = await notes.preview();
    assert.deepEqual(
      statements.map((text) => text.split(" ")[0]),
      ["DELETE", "UPDATE", "INSERT"],
    );
    assert.match(statements[1], /здравей 🎉/);
    assert.deepEqual(await rows("SELECT count(*) FROM notes WHERE title = 'one'"), [["1"]], "the preview changes nothing");
    assert.deepEqual(await notes.save(), { saved: 3 });
    assert.deepEqual(await rows("SELECT title, body FROM notes WHERE id = 1"), [["it's \\ new — здравей 🎉", "two\nlines"]]);
    assert.deepEqual(await rows("SELECT title, body, count FROM notes WHERE id = 3"), [["again", null, "7"]]);
  });

  test("editing: NULL is not an empty text", async () => {
    let notes = await open("notes");
    const two = notes.row("id", "2");
    assert.deepEqual([two.values.title, two.values.amount], ["", null]);
    await notes.set(two, "title", null);
    await notes.save();
    assert.deepEqual(await rows("SELECT id FROM notes WHERE id = 2 AND title IS NULL"), [["2"]]);
    // An old NULL is compared too, and an empty text is another value.
    notes = await open("notes");
    await notes.set(notes.row("id", "2"), "title", "");
    await run("UPDATE notes SET title = '' WHERE id = 2");
    await notes.set(notes.row("id", "2"), "title", "mine");
    await assert.rejects(notes.save(), /id = 2 was changed by somebody else: title is now “”/);
    notes = await open("notes");
    assert.equal(notes.row("id", "2").values.title, "");
  });

  test("editing: big whole numbers and decimals keep all digits", async () => {
    let notes = await open("notes");
    const big = notes.row("id", "9007199254740993");
    await notes.set(big, "title", "exact");
    await notes.save();
    assert.deepEqual(await rows("SELECT title FROM notes WHERE id = 9007199254740993"), [["exact"]]);
    notes = await open("notes");
    await notes.set(notes.row("title", "exact"), "id", "9223372036854775807");
    await notes.save();
    assert.deepEqual(await rows("SELECT title FROM notes WHERE id = 9223372036854775807"), [["exact"]]);
  });

  test("editing: dates", async () => {
    const notes = await open("notes");
    assert.equal(notes.row("id", "1").values.made, "2026-01-02");
    await notes.set(notes.row("id", "1"), "made", "1900-02-28");
    await notes.save();
    assert.equal((await open("notes")).row("id", "1").values.made, "1900-02-28");
  });

  test("editing: a conflict saves nothing and says which row it is", async () => {
    const notes = await open("notes");
    await notes.set(notes.row("id", "2"), "body", "mine");
    await notes.set(notes.row("id", "3"), "title", "mine");
    notes.add({ id: "100" });
    await run("UPDATE notes SET title = 'theirs' WHERE id = 3");
    await assert.rejects(notes.save(), /The row id = 3 was changed by somebody else: title is now “theirs”\.\nNothing was saved/);
    assert.deepEqual(await rows("SELECT body FROM notes WHERE id = 2"), [["text"]]);
    assert.deepEqual(await rows("SELECT count(*) FROM notes WHERE id = 100"), [["0"]]);

    const gone = await open("notes");
    await gone.set(gone.row("id", "3"), "title", "mine");
    await run("DELETE FROM notes WHERE id = 3");
    await assert.rejects(gone.save(), /id = 3 is not there any more/);

    // A column that was not changed may have a new value.
    const other = await open("notes");
    await other.set(other.row("id", "2"), "body", "mine");
    await run("UPDATE notes SET count = 50 WHERE id = 2");
    await other.save();
    assert.deepEqual(await rows("SELECT body, count FROM notes WHERE id = 2"), [["mine", "50"]]);

    // Letters that only look the same are a conflict too.
    const letters = await open("notes");
    await letters.set(letters.row("id", "2"), "body", "again");
    await run("UPDATE notes SET body = 'MINE' WHERE id = 2");
    await assert.rejects(letters.save(), /body is now “MINE”/);
    const deleted = await open("notes");
    deleted.remove(deleted.row("id", "2"));
    await run("UPDATE notes SET body = 'mine' WHERE id = 2");
    await assert.rejects(deleted.save(), /body is now “mine”/);
  });

  test("editing: one bad row takes all changes back", async () => {
    const notes = await open("notes");
    await notes.set(notes.row("id", "1"), "title", "not saved");
    notes.add({ id: "2" });
    await assert.rejects(notes.save(), /Problem with a new row: .+\nNothing was saved/s);
    assert.deepEqual(await rows("SELECT count(*) FROM notes WHERE title = 'not saved'"), [["0"]]);
  });

  test("editing: a key of several columns", async () => {
    const pairs = await open("pairs");
    assert.deepEqual(pairs.answer.edit.key, ["a", "b"]);
    await pairs.set(pairs.row("note", "second"), "note", "changed");
    pairs.remove(pairs.row("note", "third"));
    await pairs.save();
    assert.deepEqual(await rows("SELECT a, b, note FROM pairs ORDER BY a, b"), [
      ["1", "x", "first"],
      ["1", "y", "changed"],
    ]);
  });

  test("editing: only rows with a key", async () => {
    const loose = await open("loose");
    assert.match(loose.page.why, /no primary key/);
    assert.equal(loose.page.rows[0].key, null);
    const forged = { connection: "writer", schema, table: "loose", changes: [{ action: "delete", key: {}, old: {} }] };
    await assert.rejects(plugin.call("changes.save", forged), /no primary key|without a key/);
    assert.deepEqual(await rows("SELECT count(*) FROM loose"), [["2"]]);
    assert.match((await open("note_titles")).page.why, /A view cannot be edited/);
    // The key that can be NULL does not count.
    const codes = await open("codes");
    assert.deepEqual(codes.answer.edit.key, ["code"]);
    await codes.set(codes.row("code", "a"), "code", "b");
    await codes.save();
    assert.deepEqual(await rows("SELECT code, note FROM codes"), [["b", "n"]]);
  });

  test("editing: names that need quotes", async () => {
    const odd = await open(ODD_TABLE, { sort: { column: ODD_COLUMN, direction: "desc" } });
    await odd.set(odd.row("order", "1"), ODD_COLUMN, "new ' \" ` ? $1");
    odd.add({ order: "2", [ODD_COLUMN]: "second" });
    await odd.save();
    assert.deepEqual(await rows(`SELECT ${quote(ODD_COLUMN)} FROM ${quote(ODD_TABLE)} ORDER BY 1`), [["new ' \" ` ? $1"], ["second"]]);
    const { columns } = await plugin.call("tables.describe", { connection: "reader", schema, table: ODD_TABLE });
    assert.deepEqual(
      columns.map((column) => column.name),
      ["order", ODD_COLUMN],
    );
  });

  test("editing: a long value is loaded whole before it is changed", async () => {
    const long = `${"й".repeat(5000)}end`;
    await run(`UPDATE notes SET body = '${long}' WHERE id = 1`);
    const notes = await open("notes");
    const one = notes.row("id", "1");
    assert.deepEqual([one.cut, one.values.body.length], [["body"], 301]);
    await notes.set(one, "body", `${long}!`);
    await notes.save();
    assert.deepEqual(await rows(`SELECT count(*) FROM notes WHERE id = 1 AND body = '${long}!'`), [["1"]]);
  });

  test("editing: not on a connection for reading", async () => {
    const changes = [{ action: "delete", key: { id: "1" }, old: {} }];
    await assert.rejects(plugin.call("changes.save", { connection: "reader", schema, table: "notes", changes }), /only for reading/);
    assert.deepEqual(await rows("SELECT count(*) FROM notes WHERE id = 1"), [["1"]]);
  });
}
