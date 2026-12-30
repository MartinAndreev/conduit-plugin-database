import assert from "node:assert/strict";
import { test } from "node:test";
import { chosen, mayHoldSecret, split } from "../panel/statements.ts";

const texts = (text, language) => split(text, language).map((piece) => piece.text);

test("splits PostgreSQL", () => {
  assert.deepEqual(texts("SELECT 1; SELECT ';' ;\n\n-- a; b\nSELECT 3", "postgresql"), ["SELECT 1", "SELECT ';'", "SELECT 3"]);
  assert.deepEqual(texts(`SELECT 'it''s;', ";""x", E'a\\';b'; SELECT 2`, "postgresql"), [`SELECT 'it''s;', ";""x", E'a\\';b'`, "SELECT 2"]);
  assert.deepEqual(texts("DO $$ BEGIN a; END $$; DO $x$ $$;$$ ; $x$; SELECT a$b$;", "postgresql"), ["DO $$ BEGIN a; END $$", "DO $x$ $$;$$ ; $x$", "SELECT a$b$"]);
  assert.deepEqual(texts("SELECT /* ; /* ; */ ; */ 1; SELECT $1; SELECT 'a\\'; SELECT 2", "postgresql"), ["SELECT /* ; /* ; */ ; */ 1", "SELECT $1", "SELECT 'a\\'", "SELECT 2"]);
  assert.deepEqual(texts("CREATE FUNCTION f() RETURNS int BEGIN ATOMIC SELECT 1; SELECT CASE WHEN true THEN 1 END; END; SELECT 2", "postgresql"), [
    "CREATE FUNCTION f() RETURNS int BEGIN ATOMIC SELECT 1; SELECT CASE WHEN true THEN 1 END; END",
    "SELECT 2",
  ]);
  assert.deepEqual(texts("BEGIN; SELECT 1; END; ;; -- nothing", "postgresql"), ["BEGIN", "SELECT 1", "END"]);
  assert.deepEqual(texts("SELECT 'not closed; SELECT 2", "postgresql"), ["SELECT 'not closed; SELECT 2"]);
});

test("splits MySQL", () => {
  assert.deepEqual(texts("SELECT 'a\\';', `x;``y`, \"b;\" # c; d\n; SELECT 1--1; SELECT 2 -- a;b", "mysql"), [
    "SELECT 'a\\';', `x;``y`, \"b;\" # c; d",
    "SELECT 1--1",
    "SELECT 2 -- a;b",
  ]);
  const procedure = `CREATE PROCEDURE p() BEGIN
    IF a THEN SELECT 1; ELSE SELECT 2; END IF;
    CASE x WHEN 1 THEN SELECT 1; END CASE;
    WHILE i < 3 DO BEGIN SELECT 3; END; END WHILE;
  END`;
  assert.deepEqual(texts(`${procedure}; SELECT 1`, "mysql"), [procedure, "SELECT 1"]);
});

test("splits SQLite", () => {
  const trigger = "CREATE TEMP TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO b VALUES (CASE WHEN 1 THEN 2 END); DELETE FROM c; END";
  assert.deepEqual(texts(`${trigger}; SELECT [a;b], 'x\\'; SELECT 2`, "sqlite"), [trigger, "SELECT [a;b], 'x\\'", "SELECT 2"]);
});

test("splits MongoDB and Redis", () => {
  assert.deepEqual(texts(`db.a.find({ x: "}\\";" })\n  .limit(1)\ndb.b.find({ y: /[;/]/ });\n// c;\n{ "find": "a" }`, "javascript"), [
    `db.a.find({ x: "}\\";" })\n  .limit(1)`,
    "db.b.find({ y: /[;/]/ })",
    '{ "find": "a" }',
  ]);
  assert.deepEqual(texts("GET a;b\n\n# note\n SET x 'y'\r\n", "text"), ["GET a;b", "SET x 'y'"]);
});

test("the places fit the text", () => {
  const text = "  SELECT 1 ;\n -- x\n SELECT 'é;' ;";
  for (const piece of split(text, "postgresql")) assert.equal(text.slice(piece.from, piece.to), piece.text);
});

test("chooses the statement under the cursor, or the selected ones", () => {
  const text = "SELECT 1; SELECT 2;\n\nSELECT 3";
  const at = (from, to = from) => chosen(text, "postgresql", from, to).map((piece) => piece.text);
  assert.deepEqual(at(0), ["SELECT 1"]);
  assert.deepEqual(at(8), ["SELECT 1"]);
  assert.deepEqual(at(12), ["SELECT 2"]);
  assert.deepEqual(at(19), ["SELECT 2"]);
  assert.deepEqual(at(20), ["SELECT 2"]);
  assert.deepEqual(at(text.length), ["SELECT 3"]);
  assert.deepEqual(at(0, text.length), ["SELECT 1", "SELECT 2", "SELECT 3"]);
  assert.deepEqual(at(3, 6), ["ECT"]);
  assert.deepEqual(chosen(" -- x", "postgresql", 0, 0), []);
});

test("knows texts that can have a password in them", () => {
  for (const text of ["CREATE ROLE a PASSWORD 'x'", "ALTER USER a IDENTIFIED BY 'x'", "AUTH x", "CONFIG SET requirepass x", "HELLO 3 AUTH a b", "SELECT dblink('host=x')", "db.createUser({user:'a', pwd:'b'})", "ATTACH 'postgres://a:b@c/d'"]) {
    assert.ok(mayHoldSecret(text), text);
  }
  for (const text of ["SELECT * FROM users", "HGETALL user:1", "SELECT 'http://example.com/a:b'"]) assert.equal(mayHoldSecret(text), false, text);
});
