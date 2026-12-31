import { changeProblem, conflict, inOrder, NO_KEY, NOTHING_SAVED } from "./changes.mjs";
import { CONNECT_MS, connectProblem, NO_TLS, SERVER_LIMIT_MS, stoppable, tls, WRONG_PASSWORD } from "./network.mjs";
import { reuse } from "./pool.mjs";
import { Page, placeOf, wholeValue } from "./page.mjs";
import { checkRead, parseCommand, shellText, withLimit } from "./mongodb-query.mjs";
import { EDITORS, EXACT, fromText, parseValue, textOf, toJson, typeOf } from "./mongodb-values.mjs";
import mongodb from "../vendor/mongodb.cjs";

const { MongoClient, MongoError, BSON } = mongodb;

/** A document can have 16 MB, so reading stops at this size, whatever the limit of rows is. */
const READ_BYTES = 16_000_000;
const SAMPLE = 100;
/** Documents can have any fields, and a table with thousands of columns helps nobody. */
const MAX_COLUMNS = 100;

export async function read(fields, { sql, explain }, limits, signal) {
  const query = parseCommand(sql);
  checkRead(query.command);
  return session(fields, signal, async (server) => {
    const db = server.client.db(query.database ?? databaseOf(fields));
    const command = { ...withLimit(query.command, limits.rows + 1), maxTimeMS: SERVER_LIMIT_MS };
    if (!explain && !query.explain) return answerOf(await run(server, db, command, limits.rows + 1), limits);
    const { maxTimeMS, ...plain } = command;
    const plan = await db.command({ explain: plain, verbosity: "queryPlanner", maxTimeMS }, server.options);
    const page = new Page({ ...limits, chars: 1000 });
    const { queryPlanner, stages } = plan;
    toJson(queryPlanner ?? stages ?? plan, "  ").split("\n").every((line) => page.add([line]));
    return page.answer(["plan"]);
  });
}

export async function write(fields, { sql }, limits, signal) {
  const query = parseCommand(sql);
  return session(fields, signal, async (server) => {
    const db = server.client.db(query.database ?? databaseOf(fields));
    const [name] = Object.keys(query.command);
    const result = await run(server, db, query.command, limits.rows + 1);
    if (result.documents) return answerOf(result, limits);
    const { writeErrors, writeConcernError, n, nModified } = result.reply;
    const problems = [...(writeErrors ?? []), writeConcernError].filter(Boolean).map((error) => error.errmsg);
    if (problems.length) throw new Error(`${problems.slice(0, 5).join("\n")}\nChanged documents: ${n ?? 0}`);
    return new Page(limits).answer([], { command: name, changed: Number(nModified ?? n ?? 0) });
  });
}

/** `documents` for a command that finds some, else the `reply` of the server. */
async function run(server, db, command, count) {
  if (!["find", "aggregate", "listCollections", "listIndexes"].some((name) => name in command)) {
    const reply = await db.command(command, server.options);
    if ("distinct" in command) return { documents: reply.values.slice(0, count).map((value) => ({ value })), more: reply.values.length > count };
    if ("count" in command) return { documents: [{ count: reply.n }], more: false };
    if ("collStats" in command || "dbStats" in command) return { documents: [reply], more: false };
    return { reply };
  }
  return firstOf(db.runCursorCommand(command, server.options), count);
}

async function firstOf(cursor, count) {
  const documents = [];
  let bytes = 0;
  try {
    for await (const document of cursor) {
      documents.push(document);
      bytes += BSON.calculateObjectSize(document);
      if (documents.length >= count || bytes > READ_BYTES) return { documents, more: bytes > READ_BYTES };
    }
    return { documents, more: false };
  } finally {
    await cursor.close().catch(() => {});
  }
}

function answerOf({ documents, more }, limits) {
  const { page, columns } = pageOf(documents, limits);
  page.more ||= more;
  return page.answer(columns);
}

/** Rows from documents. The columns are all fields that these documents have. */
function pageOf(documents, limits) {
  const names = new Set(documents.some((document) => "_id" in document) ? ["_id"] : []);
  for (const document of documents) for (const name of Object.keys(document)) if (names.size < MAX_COLUMNS) names.add(name);
  const columns = [...names];
  const page = new Page(limits);
  documents.every((document) => page.add(columns.map((name) => textOf(document[name]))));
  return { page, columns };
}

export async function tables(fields, { filter = "" }, limits, signal) {
  return browse(fields, signal, async (server) => {
    const current = databaseOf(fields);
    const names = await server.client
      .db("admin")
      .command({ listDatabases: 1, nameOnly: true, authorizedDatabases: true }, server.options)
      .then(({ databases }) => databases.map(({ name }) => name).filter((name) => name === current || !["admin", "config", "local"].includes(name)), () => []);
    const all = await Promise.all(
      [...new Set([...names, ...(fields.database ? [current] : [])])].sort().map(async (schema) => {
        const list = server.client.db(schema).listCollections({}, { nameOnly: true, authorizedCollections: true, ...server.options });
        return (await list.toArray()).map(({ name, type }) => ({ schema, name, kind: type === "view" ? "view" : "table" }));
      }),
    );
    const found = all
      .flat()
      .filter(({ name }) => !name.startsWith("system.") && name.toLowerCase().includes(filter.toLowerCase()))
      .sort((a, b) => a.schema.localeCompare(b.schema) || a.name.localeCompare(b.name));
    return { tables: found.slice(0, limits.tables), more: found.length > limits.tables, current };
  });
}

export async function describe(fields, { schema, table }, limits, signal) {
  return browse(fields, signal, async (server) => {
    const { collection, options, type } = await findCollection(server, schema ?? databaseOf(fields), table);
    const { documents } = await firstOf(collection.aggregate([{ $sample: { size: SAMPLE } }], server.options), SAMPLE);
    const indexes = type === "view" ? [] : await collection.listIndexes(server.options).toArray();
    const count = type === "view" ? null : await collection.estimatedDocumentCount(server.options).catch(() => null);
    const cut = (value) => toJson(value).slice(0, limits.chars * 4);
    return {
      columns: fieldsSeen(documents),
      keys: options.validator ? [{ name: "validator", definition: cut(options.validator) }] : [],
      indexes: indexes.map(({ v, name, key, ...rest }) => ({ name, definition: cut(key) + (Object.keys(rest).length ? ` ${cut(rest)}` : "") })),
      links: [],
      facts: [
        { label: "Documents, about", value: count === null ? null : String(count) },
        { label: "Fields and types come from a sample of", value: `${documents.length} documents` },
      ].filter((fact) => fact.value !== null),
      create: options.viewOn ? `db.createView(${JSON.stringify(table)}, ${JSON.stringify(options.viewOn)}, ${toJson(options.pipeline ?? [], "  ")})` : null,
    };
  });
}

const MAX_FIELDS = 300;

/** All fields with their types, also those inside of documents. */
function fieldsSeen(documents) {
  const seen = new Map();
  const visit = (value, path, depth) => {
    for (const [name, part] of Object.entries(value)) {
      const field = path + name;
      if (!seen.has(field) && seen.size >= MAX_FIELDS) return;
      const types = seen.get(field) ?? new Map();
      seen.set(field, types.set(typeOf(part), (types.get(typeOf(part)) ?? 0) + 1));
      if (typeOf(part) === "object" && depth < 3 && !part._bsontype) visit(part, `${field}.`, depth + 1);
    }
  };
  for (const document of documents) visit(document, "", 1);
  return [...seen].map(([name, types]) => {
    const count = [...types.values()].reduce((sum, one) => sum + one, 0);
    const names = [...types.keys()].filter((type) => type !== "null");
    return { name, type: names.sort((a, b) => types.get(b) - types.get(a)).join(" | ") || "null", nullable: count < documents.length || types.has("null"), default: null };
  });
}

export async function rows(fields, { schema, table, offset, sort }, limits, signal) {
  return browse(fields, signal, async (server) => {
    const { collection, type } = await findCollection(server, schema ?? databaseOf(fields), table);
    const start = placeOf(offset);
    const order = sort ? { [sort.column]: sort.direction === "desc" ? -1 : 1, ...(sort.column === "_id" ? {} : { _id: 1 }) } : { _id: 1 };
    const cursor = collection.find({}, { ...server.options, sort: order, skip: start, limit: limits.rows + 1, batchSize: 20, allowDiskUse: true, maxTimeMS: SERVER_LIMIT_MS });
    const { documents, more } = await firstOf(cursor, limits.rows + 1);
    const { page, columns } = pageOf(documents, limits);
    const shown = documents.slice(0, page.rows.length);
    const why = { view: "A view cannot be edited here.", timeseries: "A time series cannot be edited here." }[type];
    const edited = columns.map((name) => field(name, shown));
    const locked = {};
    const absent = {};
    for (const [index, document] of shown.entries()) {
      const place = (test) => columns.flatMap((name, column) => (test(typeOf(document[name]), edited[column]) ? [column] : []));
      const without = place((type) => type === "missing");
      const other = place((type, { type: usual }) => !["missing", "null", usual].includes(type));
      if (without.length) absent[index] = without;
      if (other.length) locked[index] = other;
    }
    return {
      ...page.answer(columns),
      more: page.more || more,
      next: start + page.rows.length,
      keys: shown.map((document) => ("_id" in document ? [toJson(document._id)] : null)),
      cuts: page.cuts,
      absent,
      locked,
      edit: { key: ["_id"], why: why ?? (shown.some((document) => !("_id" in document)) ? NO_KEY : undefined), fields: edited },
    };
  });
}

/** Documents can have different types in one field. The column has the most common one, and the others are locked. */
function field(name, documents) {
  const counts = new Map();
  for (const document of documents) {
    const type = typeOf(document[name]);
    if (type !== "missing" && type !== "null") counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  const type = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "null";
  const column = { name, type, unset: "" };
  if (name === "_id") return { ...column, why: "The _id of a document cannot be changed" };
  if (/^\$|\./.test(name)) return { ...column, why: "A field with a dot or a dollar in its name can be edited only with the whole document" };
  if (!EDITORS[type]) return { ...column, why: `Values of the type ${type} can be edited only with the whole document` };
  return { ...column, editor: { type: EDITORS[type], nullable: true } };
}

/** The whole value of one field, or without `column` the whole document as Extended JSON. */
export async function cell(fields, { schema, table, key, column }, limits, signal) {
  return browse(fields, signal, async (server) => {
    const { collection } = await findCollection(server, schema ?? databaseOf(fields), table);
    const document = await collection.findOne({ _id: parseValue(key._id) }, { ...server.options, collation: SIMPLE });
    if (!document) throw conflict({ key }, null, "");
    if (column) return wholeValue(textOf(document[column]));
    const text = toJson(document, "  ");
    // JavaScript puts fields with numbers as names first, for example. Then saving would change more than the user did.
    const [raw] = await collection.find({ _id: document._id }, { ...server.options, collation: SIMPLE, raw: true }).toArray();
    if (!Buffer.from(raw).equals(BSON.serialize(parseValue(text), { ignoreUndefined: false }))) {
      throw new Error("This document cannot be edited here, because it has something that JSON would change");
    }
    return wholeValue(text);
  });
}

/** Texts are the same only when every letter is, whatever the collection says. */
const SIMPLE = { locale: "simple" };

export async function preview(fields, { table, changes }, limits, signal) {
  return session(fields, signal, async (server) => ({
    statements: inOrder(changes).map((change) => {
      const { method, args } = operation(change);
      return shellText(table, method, ...args);
    }),
    note: (await hasTransactions(server))
      ? ""
      : "This server has no transactions, because it is not a replica set. The documents are saved one after another. If one fails, those before it stay saved.",
  }));
}

export async function save(fields, { schema, table, changes }, limits, signal) {
  return session(fields, signal, async (server) => {
    const { collection, type } = await findCollection(server, schema ?? databaseOf(fields), table);
    if (type !== "collection") throw new Error("Only a normal collection can be edited here");
    const together = await hasTransactions(server);
    if (together) server.options.session.startTransaction({ writeConcern: { w: "majority" } });
    const ordered = inOrder(changes);
    for (const [index, change] of ordered.entries()) {
      const ending = together
        ? NOTHING_SAVED
        : index
          ? `Saved were only the first ${index} of ${ordered.length} changes. This one and those after it were not.`
          : NOTHING_SAVED;
      const { method, args } = operation(change);
      const result = await collection[method](...args, { ...server.options, ...(method === "insertOne" ? {} : { collation: SIMPLE }) }).catch((error) => {
        signal.throwIfAborted();
        if (error.code === WRITE_CONFLICT) throw conflict(change, {}, ending);
        throw changeProblem(change, problemText(error), ending);
      });
      // Not === 1: these numbers come in the exact classes of the driver too.
      if (method === "insertOne" || Number(result.matchedCount ?? result.deletedCount) === 1) continue;
      const now = await collection.findOne({ _id: parseValue(change.key._id) }, { ...server.options, collation: SIMPLE });
      const names = Object.keys(change.old ?? {}).filter(() => typeof change.old === "object");
      throw conflict(change, now && Object.fromEntries(names.map((name) => [name, textOf(now[name])])), ending);
    }
    if (together) {
      await server.options.session.commitTransaction().catch((error) => {
        signal.throwIfAborted();
        if (error.hasErrorLabel?.("UnknownTransactionCommitResult")) throw new Error("The connection was lost while saving. Refresh the table and check if the changes are there.");
        throw new Error(`${problemText(error)}\n${NOTHING_SAVED}`);
      });
    }
    return { saved: changes.length };
  });
}

const WRITE_CONFLICT = 112;

/** Only a replica set and a cluster have them. */
async function hasTransactions({ client, options }) {
  const { setName, msg } = await client.db("admin").command({ hello: 1 }, options);
  return Boolean(setName) || msg === "isdbgrid";
}

/**
 * What a change does. Values come with the type of their column, as `types`, because 1 can be three kinds of number.
 * `document` and `oldDocument` are a whole document as Extended JSON.
 */
function operation({ action, key, set = {}, old = {}, types = {}, document, oldDocument }) {
  const values = (texts) => Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, fromText(types[name], text)]));
  if (action === "insert") return { method: "insertOne", args: [document ? wholeDocument(document) : values(set)] };
  const _id = parseValue(key._id);
  if (document) {
    const before = wholeDocument(oldDocument);
    const after = wholeDocument(document);
    if (toJson(after._id) !== toJson(_id)) throw new Error("The _id of a document cannot be changed");
    return { method: "replaceOne", args: [{ _id, $expr: { $eq: [{ $mergeObjects: ["$$ROOT"] }, { $literal: before }] } }, after] };
  }
  const same = Object.entries(values(old)).map(([name, value]) =>
    // Not $eq alone: it finds 1 also in a list, and takes 1 and 1.0 for the same.
    value === null ? { $expr: { $in: [{ $type: `$${name}` }, ["null", "missing"]] } } : { $expr: { $and: [{ $eq: [`$${name}`, { $literal: value }] }, { $eq: [{ $type: `$${name}` }, typeOf(value)] }] } },
  );
  const filter = same.length ? { _id, $and: same } : { _id };
  return action === "delete" ? { method: "deleteOne", args: [filter] } : { method: "updateOne", args: [filter, { $set: values(set) }] };
}

function wholeDocument(text) {
  const document = parseValue(text);
  if (typeOf(document) !== "object") throw new Error("A document has to be an object in { }");
  return document;
}

const databaseOf = ({ database }) => database || "test";

async function findCollection({ client, options }, schema, name) {
  const db = client.db(schema);
  const [found] = await db.listCollections({ name }, options).toArray();
  if (!found) throw new Error(`There is no collection ${schema}.${name}`);
  return { collection: db.collection(name), type: found.type ?? "collection", options: found.options ?? {} };
}

/** A command of the user or of an agent, and a change, has a connection of its own. */
async function session(fields, signal, work) {
  signal.throwIfAborted();
  const client = await connect(fields, signal);
  try {
    return await inSession(fields, signal, client, work);
  } finally {
    close(client);
  }
}

/** For queries of the plugin, which only read: with a client that is used again. It is a pool itself, so all calls share one. */
const browse = (fields, signal, work) => reuse(server, fields, signal, (client) => inSession(fields, signal, client, work));

const close = (client) => void client.close(true).catch(() => {});

const server = { share: Infinity, connect, close, check: (client) => client.db("admin").command({ ping: 1 }) };

/** Every call has a session of its own, which is what the server stops. */
async function inSession(fields, signal, client, work) {
  const one = client.startSession();
  const cancel = async () => {
    const other = await connect(fields, AbortSignal.timeout(CONNECT_MS));
    try {
      await other.db("admin").command({ killSessions: [one.id] });
    } finally {
      close(other);
    }
  };
  try {
    return await stoppable(signal, { cancel, destroy: () => close(client) }, () => work({ client, options: { session: one, ...EXACT } }));
  } catch (error) {
    throw error instanceof MongoError ? new Error(problemText(error)) : error;
  } finally {
    // Ends an open transaction too, without saving it.
    await one.endSession().catch(() => {});
  }
}

const problemText = (error) => error.errorResponse?.writeErrors?.[0]?.errmsg ?? error.message;

function uriOf({ host, port, srv }) {
  if (srv) return `mongodb+srv://${host}/`;
  // A replica set can have several addresses: a:27017,b:27017
  const hosts = host.split(",").map((one) => one.trim()).filter(Boolean);
  const address = (one) => (/^[^:]+:\d+$|\]:\d+$/.test(one) ? one : `${one.includes(":") && !one.startsWith("[") ? `[${one}]` : one}:${port || 27017}`);
  return `mongodb://${hosts.map(address).join(",")}/`;
}

async function connect(fields, signal) {
  if (!fields.host) throw new Error("The connection needs a server. Change it in Settings → Plugins.");
  if (/[/?@\s]/.test(fields.host.replaceAll(", ", ","))) throw new Error("The server of the connection is only a name, without mongodb:// and without a password");
  const security = tls(fields);
  const alone = !fields.srv && !fields.replica_set && !fields.host.includes(",");
  const client = new MongoClient(uriOf(fields), {
    auth: fields.user ? { username: fields.user, password: fields.password ?? "" } : undefined,
    authSource: fields.user ? fields.auth_database || "admin" : undefined,
    replicaSet: fields.replica_set || undefined,
    directConnection: alone || undefined,
    tls: Boolean(security),
    ...(security && { ca: security.ca, tlsAllowInvalidCertificates: !security.rejectUnauthorized }),
    readPreference: alone ? undefined : "primaryPreferred",
    serverSelectionTimeoutMS: CONNECT_MS,
    connectTimeoutMS: CONNECT_MS,
    maxPoolSize: 5,
    // The user decides again when something did not work.
    retryWrites: false,
    appName: "Conduit",
  });
  let giveUp;
  const failed = new Promise((_, reject) => {
    giveUp = () => reject(signal.reason);
    signal.addEventListener("abort", giveUp);
    // The driver would try again for 10 seconds.
    if (alone) client.on("serverHeartbeatFailed", ({ failure }) => reject(failure));
  });
  failed.catch(() => {});
  try {
    await Promise.race([client.connect(), failed]);
    return client;
  } catch (error) {
    client.close(true).catch(() => {});
    signal.throwIfAborted();
    throw new Error(connectProblem(codeOf(error), PROBLEMS));
  } finally {
    signal.removeEventListener("abort", giveUp);
  }
}

/** The driver puts the real problem inside of others. */
function codeOf(error) {
  for (let current = error; current; current = current.cause ?? [...(current.reason?.servers?.values() ?? [])].find((server) => server.error)?.error) {
    if (current.code !== undefined) return current.code;
    if (/closed/.test(current.message) && !current.cause) return "CLOSED";
  }
  return error.name === "MongoServerSelectionError" ? "ETIMEDOUT" : undefined;
}

const PROBLEMS = {
  18: WRONG_PASSWORD,
  8000: WRONG_PASSWORD,
  CLOSED: "The server closed the connection. It may need encryption (TLS)",
  EPROTO: NO_TLS,
  ERR_SSL_WRONG_VERSION_NUMBER: NO_TLS,
  ERR_SSL_PACKET_LENGTH_TOO_LONG: NO_TLS,
  ENOTFOUND: "There is no server with this name",
  ENODATA: "There is no server with this name. Turn off “Address from DNS” when it is a normal name",
};
