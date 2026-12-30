import { Parser, toJson } from "./mongodb-values.mjs";

/**
 * Reads a command: `db.orders.find({ paid: true }).limit(5)`, or a command of the server as JSON, like { find: "orders" }.
 * The result is a document for the server. The text itself never runs.
 */
export function parseCommand(text) {
  const parser = new Parser(text);
  if (parser.take(/db\b/y) === null) {
    const command = parser.value();
    parser.end();
    if (!isObject(command) || !Object.keys(command).length) throw new Error('A command is db.<collection>.find({…}) or a document like { "find": "orders" }');
    return { command };
  }
  let database;
  const path = [];
  for (;;) {
    parser.need(/\./y, "“.”");
    const name = parser.need(/[\p{L}_$][\p{L}\p{N}_$-]*/uy, "A name");
    if (parser.take(/(?=\()/y) === null) {
      path.push(name);
      continue;
    }
    const args = parser.args();
    if (!path.length && name === "getSiblingDB") database = oneText(args, name);
    else if (!path.length && name === "getCollection") path.push(oneText(args, name));
    else {
      const command = path.length ? collectionCommand(path.join("."), name, args) : databaseCommand(name, args);
      const { explain } = modifiers(parser, command);
      parser.end();
      return { database, command, explain };
    }
  }
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value) && !value._bsontype && !(value instanceof Date);

function oneText([value], name) {
  if (typeof value !== "string") throw new Error(`${name} needs a name in quotes`);
  return value;
}

/** Without the fields that were not given. */
const filled = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

const DATABASE = {
  runCommand: ([command]) => (typeof command === "string" ? { [command]: 1 } : command),
  getCollectionNames: () => ({ listCollections: 1, nameOnly: true }),
  createCollection: ([name, options]) => ({ create: name, ...options }),
  dropDatabase: () => ({ dropDatabase: 1 }),
  stats: () => ({ dbStats: 1 }),
};

const COLLECTION = {
  find: (name, [filter, projection]) => ({ find: name, filter, projection }),
  findOne: (name, [filter, projection]) => ({ find: name, filter, projection, limit: 1 }),
  /** The stages are a list with options after it, or one by one. */
  aggregate: (name, args) => (Array.isArray(args[0]) ? { aggregate: name, pipeline: args[0], ...args[1], cursor: {} } : { aggregate: name, pipeline: args, cursor: {} }),
  countDocuments: (name, [filter]) => ({ aggregate: name, pipeline: [{ $match: filter ?? {} }, { $count: "count" }], cursor: {} }),
  estimatedDocumentCount: (name) => ({ count: name }),
  distinct: (name, [key, query]) => ({ distinct: name, key, query }),
  getIndexes: (name) => ({ listIndexes: name }),
  stats: (name) => ({ collStats: name }),

  insertOne: (name, [document]) => ({ insert: name, documents: [document] }),
  insertMany: (name, [documents, { ordered } = {}]) => ({ insert: name, documents, ordered }),
  updateOne: (name, args) => update(name, args, false),
  updateMany: (name, args) => update(name, args, true),
  replaceOne: (name, args) => update(name, args, false),
  deleteOne: (name, [q, options]) => ({ delete: name, deletes: [{ q, limit: 1, ...options }] }),
  deleteMany: (name, [q, options]) => ({ delete: name, deletes: [{ q, limit: 0, ...options }] }),
  createIndex: (name, [key, options]) => ({ createIndexes: name, indexes: [{ key, name: indexName(key), ...options }] }),
  dropIndex: (name, [index]) => ({ dropIndexes: name, index }),
  drop: (name) => ({ drop: name }),
};

const update = (name, [q, u, options], multi) => ({ update: name, updates: [{ q, u, multi, ...options }] });
const indexName = (key) => Object.entries(key ?? {}).map(([field, order]) => `${field}_${order}`).join("_");

function databaseCommand(name, args) {
  if (!Object.hasOwn(DATABASE, name)) throw new Error(`db.${name}() is not known here. Known are: ${Object.keys(DATABASE).join(", ")}`);
  const command = DATABASE[name](args);
  if (!isObject(command)) throw new Error("runCommand needs a document");
  return command;
}

function collectionCommand(collection, name, args) {
  if (!Object.hasOwn(COLLECTION, name)) throw new Error(`${name}() is not known here. Known are: ${Object.keys(COLLECTION).join(", ")}`);
  return filled(COLLECTION[name](collection, args));
}

/** What can follow a find or an aggregate, by the field of the command that it sets. */
const MODIFIERS = { sort: "sort", limit: "limit", skip: "skip", project: "projection", projection: "projection", hint: "hint", collation: "collation", min: "min", max: "max", let: "let", allowDiskUse: "allowDiskUse", batchSize: null, toArray: null, pretty: null };

function modifiers(parser, command) {
  let explain = false;
  while (parser.take(/\./y) !== null) {
    const name = parser.need(/\w+/y, "A name");
    const [value = true] = parser.args();
    if (name === "explain") explain = true;
    else if (!Object.hasOwn(MODIFIERS, name)) parser.fail(`${name}() is not known here, before this place`);
    else if (MODIFIERS[name]) {
      if (!command.find && name !== "allowDiskUse" && name !== "hint" && name !== "collation") throw new Error(`${name}() can only follow find()`);
      command[MODIFIERS[name]] = value;
    }
  }
  return { explain };
}

/** The commands that only read, with the fields that they may have. */
const READS = {
  find: ["filter", "projection", "sort", "limit", "skip", "hint", "collation", "min", "max", "let", "returnKey", "showRecordId", "allowDiskUse", "batchSize", "singleBatch"],
  aggregate: ["pipeline", "cursor", "hint", "collation", "let", "allowDiskUse"],
  count: ["query", "limit", "skip", "hint", "collation"],
  distinct: ["key", "query", "hint", "collation"],
  listCollections: ["filter", "nameOnly", "authorizedCollections"],
  listIndexes: [],
  collStats: ["scale"],
  dbStats: ["scale"],
};

const STAGES = new Set([
  "$addFields", "$bucket", "$bucketAuto", "$collStats", "$count", "$densify", "$documents", "$facet", "$fill", "$geoNear", "$graphLookup", "$group",
  "$indexStats", "$limit", "$lookup", "$match", "$project", "$redact", "$replaceRoot", "$replaceWith", "$sample", "$search", "$searchMeta", "$set",
  "$setWindowFields", "$skip", "$sort", "$sortByCount", "$unionWith", "$unset", "$unwind", "$vectorSearch",
]);

/** They write, or run JavaScript on the server. */
const REFUSED = ["$out", "$merge", "$where", "$function", "$accumulator"];

/** Throws when the command is not one that is known to only read. */
export function checkRead(command) {
  const [name, ...fields] = Object.keys(command);
  if (!Object.hasOwn(READS, name)) throw new Error(`${name} cannot run here. Only these can: ${Object.keys(READS).join(", ")}`);
  for (const field of fields) if (!READS[name].includes(field)) throw new Error(`The field ${field} of ${name} cannot be used here`);
  checkNames(command);
  if (name === "aggregate") checkPipeline(command.pipeline);
}

function checkNames(value) {
  if (Array.isArray(value)) return value.forEach(checkNames);
  if (!isObject(value)) return;
  for (const [key, part] of Object.entries(value)) {
    if (REFUSED.includes(key)) throw new Error(`${key} cannot be used here, because it can do more than read`);
    checkNames(part);
  }
}

function checkPipeline(pipeline) {
  if (!Array.isArray(pipeline)) throw new Error("A pipeline is a list of stages");
  for (const stage of pipeline) {
    const names = isObject(stage) ? Object.keys(stage) : [];
    if (names.length !== 1) throw new Error("Each stage of a pipeline is a document with one field");
    const [name] = names;
    if (!STAGES.has(name)) throw new Error(`The stage ${name} cannot be used here`);
    const inside = stage[name];
    if (["$lookup", "$unionWith"].includes(name) && inside?.pipeline !== undefined) checkPipeline(inside.pipeline);
    if (name === "$facet") for (const part of Object.values(inside ?? {})) checkPipeline(part);
  }
}

/**
 * The command with a limit for the answer. In a pipeline the limit is also a second lock: MongoDB takes $out and $merge
 * only as the last stage, and after this neither can be the last.
 */
export function withLimit(command, count) {
  if (command.find) {
    const asked = Number(command.limit ?? 0);
    return { ...command, limit: asked ? Math.min(Math.abs(asked), count) : count };
  }
  if (command.aggregate) return { ...command, pipeline: [...command.pipeline, { $limit: count }], cursor: {} };
  return command;
}

/** A command as people write it, for the question before a change. */
export const shellText = (collection, method, ...args) =>
  `db.${/^[A-Za-z_][\w]*$/.test(collection) ? collection : `getCollection(${JSON.stringify(collection)})`}.${method}(${args.map((arg) => toJson(arg)).join(", ")})`;
