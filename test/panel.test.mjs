import assert from "node:assert/strict";
import { test } from "node:test";
import { stored } from "./host.mjs";
import "./sheet.mjs"; // Makes `@conduit/plugin` known.

const { together, toPage, widthOf } = await import("../panel/backend.ts");
const { confirmText } = await import("../panel/confirm.ts");
const { addRow, conflicts, count, EMPTY, keepMine, setDocument, setNewValue, setValue, takeTheirs, toChanges, toggleRemoved } = await import("../panel/draft.ts");
const { toCsv, toJson } = await import("../panel/export.ts");
const { gridOf } = await import("../panel/grid.ts");
const { keepTabs, loadQueries, withHistory, withSaved } = await import("../panel/saved.ts");
const { toTree, objectsOf } = await import("../panel/tree.ts");

const text = { type: "text", nullable: true };
const answer = {
  columns: ["id", "name", "made"],
  rows: [["1", "Ann", "2026"], ["2", null, "2026"], ["3", `${"x".repeat(300)}…`, "2026"], ["4", "", null]],
  keys: [["1"], ["2"], ["3"], null],
  cuts: { 2: [1] },
  locked: { 1: [0] },
  absent: { 3: [2] },
  more: false,
  next: 4,
  note: "",
  edit: { key: ["id"], fields: [{ name: "id", type: "int", editor: { type: "number" }, unset: null }, { name: "name", type: "text", editor: text, unset: "default" }, { name: "made", type: "int", why: "The database makes this value", unset: null }] },
};
const page = toPage(answer);
const [, name] = page.fields;
const grid = (draft, open = null) => gridOf(page, draft, { editable: true, sortable: true, open });

test("a draft forgets a change that was taken back", () => {
  let draft = setValue(EMPTY, page.rows[0], name, "Bob", "Ann");
  draft = setValue(draft, page.rows[0], name, null, "Ann");
  assert.deepEqual(toChanges(draft), [{ action: "update", key: { id: "1" }, set: { name: null }, old: { name: "Ann" }, types: { name: "text" } }]);
  assert.equal(count(setValue(draft, page.rows[0], name, "Ann", "Ann")).all, 0);
  // NULL and an empty text are not the same.
  assert.equal(count(setValue(EMPTY, page.rows[1], name, "", null)).all, 1);
  assert.equal(count(setValue(EMPTY, page.rows[1], name, null, null)).all, 0);
  assert.equal(setValue(EMPTY, page.rows[3], name, "x", ""), EMPTY, "a row without a key");
  const same = setDocument(EMPTY, page.rows[0], "{}", "{}");
  assert.equal(count(same).all, 0);
});

test("a deleted row is compared with what the user saw, but not where it was cut", () => {
  const draft = toggleRemoved(EMPTY, page.rows.slice(0, 3), [], page.fields);
  assert.deepEqual(toChanges(draft).map(({ action, old }) => [action, old]), [["delete", { name: "Ann" }], ["delete", { name: null }], ["delete", {}]]);
  assert.equal(count(toggleRemoved(draft, page.rows.slice(0, 3), [], page.fields)).all, 0);
  assert.equal(count(draft).text, "3 to delete");
});

test("after a refresh the user chooses between two changes of a cell", () => {
  const [one, two, three] = page.rows;
  let draft = setValue(EMPTY, one, name, "mine", "Ann");
  draft = toggleRemoved(draft, [two], [], page.fields);
  draft = setValue(draft, three, name, "short", `${"x".repeat(300)} and more`);
  assert.deepEqual(conflicts(draft, page.rows), []);
  const theirs = (row, value) => ({ ...row, values: { ...row.values, name: value } });
  const rows = [theirs(one, null), theirs(two, "back"), theirs(three, `${"y".repeat(300)}…`)];
  const list = conflicts(draft, rows);
  assert.deepEqual(list.map(({ row, now }) => [row.key.id, now]), [["1", null], ["2", "back"], ["3", undefined]]);
  const mine = keepMine(draft, list);
  assert.deepEqual([mine.rows[one.id].old.name, mine.rows[two.id].old.name, mine.rows[three.id].old.name], [null, "back", `${"x".repeat(300)} and more`]);
  assert.equal(count(mine).text, "2 changed, 1 to delete");
  assert.equal(count(takeTheirs(draft, list)).all, 0);
  // Both made the same change.
  assert.equal(count(keepMine(draft, conflicts(draft, [theirs(one, "mine")]))).text, "1 changed, 1 to delete");
});

test("the table shows NULL, cut and missing values, and never lets a cut one be edited", () => {
  const [one, two, three, four] = grid(EMPTY).rows;
  assert.deepEqual(one.cells, { 0: "1", 1: "Ann", 2: "2026" });
  assert.deepEqual([two.cells[1], two.values[1], two.locked], ["NULL", null, ["0"]]);
  assert.deepEqual([three.loading, three.values], [["1"], undefined]);
  assert.deepEqual([four.cells[1], four.cells[2], four.locked], ["", "", ["0", "1", "2"]]);
  const opened = grid(EMPTY, { row: page.rows[2].id, column: "1", value: "the whole value" }).rows[2];
  assert.deepEqual([opened.loading, opened.values], [undefined, { 1: "the whole value" }]);
  assert.equal(grid(EMPTY).columns[2].editor, undefined);
});

test("the table shows changes, new and deleted rows", () => {
  let draft = setValue(EMPTY, page.rows[0], name, "Bob", "Ann");
  draft = toggleRemoved(draft, [page.rows[1]], [], page.fields);
  draft = addRow(addRow(draft));
  draft = setNewValue(draft, "new 2", name, "");
  const [first, second, one, two] = grid(draft).rows;
  assert.deepEqual([first.tone, first.cells[0], first.cells[1], first.values[1]], ["added", "NULL", "default", ""]);
  assert.deepEqual([second.cells[1], second.cells[0], second.values[0]], ["", "NULL", null]);
  assert.deepEqual([one.tone, one.changed, one.cells[1]], ["changed", ["1"], "Bob"]);
  assert.deepEqual([two.tone, two.locked.length], ["removed", 3]);
  assert.equal(count(draft).text, "1 changed, 2 new, 1 to delete");
  assert.deepEqual(toChanges(draft).slice(2), [{ action: "insert", set: {}, types: {} }, { action: "insert", set: { name: "" }, types: { name: "text" } }]);
  assert.equal(gridOf(page, draft, { editable: false, sortable: true, open: null }).rows.length, 4);
});

test("pages of documents with other fields come together", () => {
  const next = toPage({
    ...answer,
    columns: ["id", "name", "extra"],
    rows: [["1", "again", "x"], ["9", "5", "y"]],
    keys: [["1"], ["9"]],
    cuts: {}, locked: {}, absent: {}, next: 6,
    edit: { key: ["id"], fields: [answer.edit.fields[0], { name: "name", type: "int", editor: text, unset: null }, { name: "extra", type: "text", editor: text, unset: null }] },
  });
  const both = together(page, next);
  assert.deepEqual(both.fields.map((field) => field.name), ["id", "name", "made", "extra"]);
  assert.deepEqual(both.rows.map((row) => row.key?.id), ["1", "2", "3", undefined, "9"]);
  assert.deepEqual([both.rows[0].absent, both.rows[4].absent, both.rows[4].locked], [["extra"], ["made"], ["name"]]);
});

test("a column is as wide as its values, within limits", () => {
  assert.deepEqual(grid(EMPTY).columns.map((column) => column.width), [80, 340, 80]);
  assert.equal(widthOf("created_at", ["2026-12-01 12:00:00+00", null]), 184);
});

test("copies as CSV and JSON without losing anything", () => {
  const rows = { columns: ["a", "a", 'say "x"'], rows: [["1,5", null, ""], ['"', "two\nlines", "12345678901234567890"]] };
  assert.equal(toCsv(rows), 'a,a,"say ""x"""\r\n"1,5",,""\r\n"""","two\nlines",12345678901234567890');
  assert.deepEqual(JSON.parse(toJson(rows)), [
    { a: "1,5", "a (2)": null, 'say "x"': "" },
    { a: '"', "a (2)": "two\nlines", 'say "x"': "12345678901234567890" },
  ]);
});

test("a question that is too long says so", () => {
  assert.deepEqual(confirmText(["a", "b"], "note"), { shown: "note\n\na;\n\nb", hidden: false });
  const long = confirmText(["x".repeat(5000)]);
  assert.deepEqual([long.hidden, long.shown.length < 4000], [true, true]);
});

test("keeps queries of the last connections, never texts with a password", async () => {
  const tabs = (value) => ({ tabs: [{ id: "1", name: "Query 1", text: value }], active: "1", history: [], saved: [] });
  await keepTabs("a", tabs("SELECT 1"));
  assert.equal((await loadQueries("a")).tabs[0].text, "SELECT 1");
  await keepTabs("a", tabs("ALTER USER x PASSWORD 'hidden-one'"));
  await keepTabs("b", tabs("я".repeat(100_000)));
  assert.equal((await loadQueries("b")).tabs[0].text, "");
  assert.equal([...stored.values()].join().includes("hidden-one"), false);
  for (let i = 0; i < 20; i++) await keepTabs(`c${i}`, tabs("SELECT 1"));
  assert.deepEqual([stored.has("tabs a"), stored.has("tabs c19"), stored.has("tabs c0")], [false, true, false]);
});

test("the history has the last 100 queries, each once", () => {
  let history = [];
  for (let i = 0; i < 150; i++) history = withHistory(history, [`SELECT ${i % 120}`], String(i));
  assert.deepEqual([history.length, history[0].text, new Set(history.map((entry) => entry.text)).size], [100, "SELECT 29", 100]);
  assert.equal(withHistory([], ["CREATE USER a IDENTIFIED BY 'x'"], "").length, 0);
  assert.ok(JSON.stringify(withHistory(history, ["x".repeat(59_000)], "")).length < 61_000);
  const saved = withSaved(withSaved([], "b", "1"), "a", "2");
  assert.deepEqual(withSaved(saved, "b", "3").map((query) => query.name + query.text), ["a2", "b3"]);
  assert.equal(withSaved(saved, "c", "x".repeat(70_000)), null);
});

test("the tree of keys has a folder for a part that several keys share", () => {
  const keys = ["user", "user:1", "user:1:name", "user:2", "one:key", ":", "a::b", "a::c"].map((key) => ({ schema: "db0", name: key, kind: "string" }));
  const show = (nodes) => nodes.map((node) => (node.children ? { [node.label]: show(node.children) } : node.label));
  const [{ children }] = toTree(keys, { separator: ":" });
  assert.deepEqual(show(children), ["user", { "user:": ["1", "1:name", "2"] }, "one:key", ":", { "a:": [{ ":": ["b", "c"] }] }]);
  const ids = JSON.stringify(children).match(/"id":"(?:[^"\\]|\\.)*"/g);
  assert.equal(new Set(ids).size, ids.length);
  const [main] = toTree([{ schema: "main", name: "t", kind: "table" }], { objects: {} });
  assert.deepEqual([objectsOf(main.children[1].id), main.children[1].hasChildren], ["main", true]);
  const [loaded] = toTree([{ schema: "main", name: "t", kind: "table" }], { objects: { main: { objects: [{ kind: "enum", name: "mood", values: ["good"] }], more: false } } });
  assert.deepEqual(show(loaded.children), ["t", { "Other objects": [{ Enums: [{ mood: ["good"] }] }] }]);
});
