import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { changeProblem, conflict, inOrder, NOTHING_SAVED } from "./changes.mjs";
import { connectProblem, NO_DATABASE, NO_TLS, stoppable, tls, WRONG_PASSWORD } from "./network.mjs";
import { Page, placeOf, wholeValue } from "./page.mjs";
import { reuse } from "./pool.mjs";
import { RedisClient, RedisError } from "./redis-client.mjs";

/** How long to look for keys. A server can have millions of them. */
const SCAN_MS = 5000;
const SCAN_COUNT = 1000;
/** Redis can send more values than asked for, and what is left out of a page would never come. */
const SCAN_ROWS = 5000;

export async function read(fields, { sql, explain }, limits, signal) {
  if (explain) throw new Error("Redis has no plan for a command");
  return session(fields, signal, async (client) => {
    const words = parseCommand(sql);
    await onlyReads(client, words);
    return toAnswer(words, await client.call(...words), limits);
  });
}

export async function write(fields, { sql }, limits, signal) {
  return session(fields, signal, async (client) => {
    const words = parseCommand(sql);
    return { ...toAnswer(words, await client.call(...words), limits), command: words[0].toString().toUpperCase(), changed: null };
  });
}

export async function tables(fields, { filter = "" }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const names = new Set();
    const pattern = /[*?]/.test(filter) ? filter : `*${filter.replace(/[[\]\\^]/g, "\\$&")}*`;
    const end = Date.now() + SCAN_MS;
    let cursor = "0";
    do {
      const [next, found] = await client.call("SCAN", cursor, "MATCH", pattern, "COUNT", SCAN_COUNT);
      for (const name of found) if (isUtf8(name) && name.length <= 1000) names.add(name.toString());
      cursor = next.toString();
    } while (cursor !== "0" && names.size < limits.tables && Date.now() < end);
    const shown = [...names].slice(0, limits.tables).sort();
    const types = await Promise.all(shown.map((name) => client.call("TYPE", name)));
    const current = `db${databaseOf(fields)}`;
    return {
      tables: shown.map((name, index) => ({ schema: current, name, kind: types[index].toString() })).filter(({ kind }) => kind !== "none"),
      more: cursor !== "0" || names.size > shown.length,
      current,
    };
  });
}

export async function describe(fields, { table }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const type = await typeOf(client, table);
    const optional = async (...words) => client.call(...words).then((value) => value && String(value), () => null);
    const counts = { string: "STRLEN", hash: "HLEN", list: "LLEN", set: "SCARD", zset: "ZCARD", stream: "XLEN" };
    const memory = await optional("MEMORY", "USAGE", table);
    const { seconds } = await expiry(client, table);
    return {
      columns: (TYPES[type]?.fields ?? []).map(({ name, type }) => ({ name, type, nullable: false, default: null })),
      keys: [],
      indexes: [],
      links: [],
      facts: [
        { label: "Type", value: type },
        { label: type === "string" ? "Length in bytes" : "Elements", value: counts[type] ? await optional(counts[type], table) : null },
        { label: "Encoding", value: await optional("OBJECT", "ENCODING", table) },
        { label: "Memory in bytes", value: memory },
        { label: "Expires in seconds", value: seconds ?? "never" },
      ].filter((fact) => fact.value !== null),
      create: null,
    };
  });
}

export async function rows(fields, { table, offset }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const type = await typeOf(client, table);
    const shape = TYPES[type];
    if (!shape) throw new Error(`Values of the type ${type} cannot be shown here. Use a command.`);
    const { list, next } = await shape.page(client, table, offset, limits);
    const page = new Page({ ...limits, rows: SCAN_ROWS });
    const keys = [];
    const locked = {};
    for (const [index, values] of list.entries()) {
      const row = values.map(textOf);
      if (!page.add(row)) break;
      const key = shape.key.map((name) => row[shape.fields.findIndex((field) => field.name === name)]);
      keys.push(key.every((part) => typeof part === "string") ? key : null);
      const bytes = row.flatMap((value, column) => (typeof value === "string" ? [] : [column]));
      if (bytes.length) locked[index] = bytes;
    }
    const left = list.length - page.rows.length;
    return {
      ...page.answer(shape.fields.map((field) => field.name)),
      ...(left && { note: `${left} values of this page do not fit here. Use a command to see them.` }),
      more: next !== null,
      next,
      keys,
      cuts: page.cuts,
      locked,
      expiry: await expiry(client, table),
      edit: { key: shape.key, why: shape.why, fixed: type === "string", fields: shape.fields.map(field) },
    };
  });
}

const field = ({ editor, ...rest }) => ({ ...rest, unset: "", editor: editor && { type: editor, nullable: false } });

/** The whole value of one cell. */
export async function cell(fields, { table, key, column }, limits, signal) {
  return browse(fields, signal, async (client) => {
    const now = await TYPES[await typeOf(client, table)].now(client, table, key ?? {});
    if (!now) throw conflict({ key }, null, "");
    const value = textOf(now[column]);
    if (typeof value !== "string") throw new Error("Binary values cannot be edited here");
    return wholeValue(value);
  });
}

export async function preview(fields, { table, changes }, limits, signal) {
  return session(fields, signal, async (client) => ({
    statements: (await commandsFor(client, table, changes)).map(({ words }) => words.map(quoteWord).join(" ")),
    note: "Redis runs all of them together, and none when the key has changed (WATCH, MULTI, EXEC).",
  }));
}

export async function save(fields, { table, changes }, limits, signal) {
  return session(fields, signal, async (client) => {
    await client.call("WATCH", table);
    // Everything is compared after WATCH, so a change that comes later makes EXEC do nothing.
    const commands = await commandsFor(client, table, changes);
    const queued = [client.call("MULTI"), ...commands.map(({ words }) => client.call(...words))];
    const refused = (await Promise.allSettled(queued)).findIndex((answer) => answer.status === "rejected");
    if (refused > 0) {
      const problem = await queued[refused].catch((error) => error);
      throw changeProblem(commands[refused - 1].change, problem.message);
    }
    const answers = await client.call("EXEC");
    if (!answers) throw new Error(`The key ${table} was changed by somebody else just now.\n${NOTHING_SAVED} Refresh and try again.`);
    const failed = answers.findIndex((answer) => answer instanceof RedisError);
    if (failed >= 0) {
      const done = answers.filter((answer) => !(answer instanceof RedisError)).length;
      throw changeProblem(commands[failed].change, answers[failed].message, `Redis does not undo the others: ${done} of ${answers.length} commands were done.`);
    }
    return { saved: changes.length };
  });
}

/** Compares every change with what the key has now, and gives the commands with the change they are for. */
async function commandsFor(client, table, changes) {
  const type = await typeOf(client, table);
  const shape = TYPES[type];
  // A key without elements goes away together with its time to expire, so everything new comes before what is removed.
  const written = [];
  const removed = [];
  const expires = [];
  const mark = marker(table, changes);
  for (const change of inOrder(changes)) {
    const push = (to, commands) => to.push(...commands.map((words) => ({ words, change })));
    if (change.action === "expire") {
      push(expires, await expireCommands(client, table, change));
      continue;
    }
    if (!shape || shape.why) throw new Error(shape?.why ?? `Values of the type ${type} cannot be edited here`);
    const { key = {}, set = {}, old = {} } = change;
    if (change.action !== "insert") {
      const now = await shape.now(client, table, key);
      const texts = now && Object.fromEntries(Object.keys(old).map((name) => [name, String(textOf(now[name]))]));
      if (!now || Object.entries(old).some(([name, value]) => texts[name] !== value)) throw conflict(change, texts);
      if (change.action === "delete") push(removed, shape.remove(table, key, mark));
      else push(written, await shape.update(table, key, set, now, client));
    } else {
      if (!shape.insert) throw new Error("There can be only one value here");
      push(written, shape.insert(table, set));
    }
    const target = shape.key.length && type !== "list" && shape.key.find((name) => name in set);
    if (target && set[target] !== key[target] && (await shape.now(client, table, { [target]: set[target] }))) {
      throw new Error(`There is already a ${target} “${set[target]}”.\n${NOTHING_SAVED}`);
    }
  }
  const last = removed.length && shape.removeLast ? [{ words: shape.removeLast(table, removed.length, mark), change: removed.at(-1).change }] : [];
  return [...written, ...removed, ...last, ...expires];
}

const REMOVED = "conduit-removed-";
/** Elements of a list have only a place, which moves when one goes. So they are marked first and removed by the mark. */
const marker = (table, changes) => REMOVED + createHash("sha256").update(JSON.stringify([table, changes])).digest("hex").slice(0, 24);

async function expireCommands(client, table, { set, old }) {
  const { at } = await expiry(client, table);
  if (at !== null && old.at !== at) throw new Error(`The time of the key was changed by somebody else.\n${NOTHING_SAVED} Refresh and try again.`);
  if (set.seconds === null) return [["PERSIST", table]];
  if (!/^[1-9]\d{0,11}$/.test(set.seconds)) throw new Error("The time has to be a whole number of seconds");
  return [["EXPIRE", table, set.seconds]];
}

/** `at` is the exact time, to see if somebody changed it. Redis before version 7 does not tell it. */
async function expiry(client, table) {
  const left = Number(await client.call("PTTL", table));
  const at = await client.call("PEXPIRETIME", table).then(String, () => null);
  return { seconds: left < 0 ? null : String(Math.ceil(left / 1000)), at };
}

const FIXED_FIELD = "The name of a field cannot be changed. Add a new one and remove this one.";

/** By type: the columns (`onlyNew` ones can be written only in a new row), a page of rows, the values of one row now, and the commands for changes. */
const TYPES = {
  string: {
    fields: [{ name: "value", type: "string", editor: "multiline" }],
    key: [],
    async page(client, table, offset, limits) {
      // Up to 4 bytes make a character, so this is enough for a cut text.
      const bytes = (limits.chars + 1) * 4;
      const value = await client.call("GETRANGE", table, 0, bytes - 1);
      return { list: [[value.length === bytes ? wholeText(value) : value]], next: null };
    },
    now: async (client, table) => rowOf({ value: await client.call("GET", table) }),
    update: (table, key, set) => [["SET", table, set.value, "KEEPTTL"]],
    remove: (table) => [["DEL", table]],
  },

  hash: {
    fields: [
      { name: "field", type: "string", editor: "text", onlyNew: true },
      { name: "value", type: "string", editor: "multiline" },
    ],
    key: ["field"],
    page: (client, table, offset, limits) => scan(client, "HSCAN", table, offset, limits, 2),
    now: async (client, table, { field }) => {
      const value = await client.call("HGET", table, field);
      return value && { field, value };
    },
    async update(table, { field }, set, now, client) {
      if ("field" in set) throw new Error(FIXED_FIELD);
      // HSET would take the time of the field away. Redis before version 7.4 has no such times.
      const [at] = await client.call("HPEXPIRETIME", table, "FIELDS", 1, field).catch(() => [-1n]);
      return [["HSET", table, field, set.value], ...(at > 0n ? [["HPEXPIREAT", table, at, "FIELDS", 1, field]] : [])];
    },
    insert: (table, { field, value = "" }) => [["HSET", table, given(field, "field"), value ?? ""]],
    remove: (table, { field }) => [["HDEL", table, field]],
  },

  list: {
    fields: [
      { name: "index", type: "number", why: "The place in the list" },
      { name: "value", type: "string", editor: "multiline" },
    ],
    key: ["index"],
    async page(client, table, offset, limits) {
      const start = placeOf(offset);
      const values = await client.call("LRANGE", table, start, start + limits.rows);
      return {
        list: values.slice(0, limits.rows).map((value, index) => [String(start + index), value]),
        next: values.length > limits.rows ? start + limits.rows : null,
      };
    },
    now: async (client, table, { index }) => {
      if (!/^\d+$/.test(index)) return null;
      const value = await client.call("LINDEX", table, index);
      return value && { index, value };
    },
    update: (table, { index }, set) => [["LSET", table, index, set.value]],
    insert: (table, { value = "" }) => [["RPUSH", table, value ?? ""]],
    remove: (table, { index }, mark) => [["LSET", table, index, mark]],
    removeLast: (table, count, mark) => ["LREM", table, count, mark],
  },

  set: {
    fields: [{ name: "member", type: "string", editor: "multiline" }],
    key: ["member"],
    page: (client, table, offset, limits) => scan(client, "SSCAN", table, offset, limits, 1),
    now: async (client, table, { member }) => ((await client.call("SISMEMBER", table, member)) ? { member } : null),
    update: (table, { member }, set) => [["SADD", table, set.member], ["SREM", table, member]],
    insert: (table, { member }) => [["SADD", table, given(member, "member")]],
    remove: (table, { member }) => [["SREM", table, member]],
  },

  zset: {
    fields: [
      { name: "member", type: "string", editor: "multiline" },
      { name: "score", type: "number", editor: "number" },
    ],
    key: ["member"],
    async page(client, table, offset, limits) {
      const start = placeOf(offset);
      const values = await client.call("ZRANGE", table, start, start + limits.rows, "WITHSCORES");
      const list = inGroups(values, 2);
      return { list: list.slice(0, limits.rows), next: list.length > limits.rows ? start + limits.rows : null };
    },
    now: async (client, table, { member }) => {
      const score = await client.call("ZSCORE", table, member);
      return score && { member, score };
    },
    update: (table, { member }, set, now) => [
      ["ZADD", table, "score" in set ? score(set.score) : now.score, set.member ?? member],
      ...("member" in set ? [["ZREM", table, member]] : []),
    ],
    insert: (table, { member, score: added }) => [["ZADD", table, score(given(added, "score")), given(member, "member")]],
    remove: (table, { member }) => [["ZREM", table, member]],
  },

  stream: {
    fields: [
      { name: "id", type: "string", why: "The entries of a stream cannot be edited" },
      { name: "fields", type: "json", why: "The entries of a stream cannot be edited" },
    ],
    key: ["id"],
    why: "The entries of a stream cannot be edited.",
    async page(client, table, offset, limits) {
      const start = /^\(\d+-\d+$/.test(offset) ? offset : "-";
      const entries = await client.call("XRANGE", table, start, "+", "COUNT", limits.rows + 1);
      const list = entries.slice(0, limits.rows).map(([id, parts]) => [id, jsonText(inGroups(parts, 2))]);
      return { list, next: entries.length > limits.rows ? `(${entries[limits.rows - 1][0]}` : null };
    },
  },
};

const rowOf = (row) => (Object.values(row).includes(null) ? null : row);

function given(value, name) {
  if (value === undefined || value === null) throw new Error(`The new row needs a ${name}.\n${NOTHING_SAVED}`);
  return value;
}

/** Checked here, because Redis does it only while it saves, when it cannot take back the other changes any more. */
function score(text) {
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$|^[+-]?inf(inity)?$/i.test(text)) throw new Error(`The score “${text}” is not a number.\n${NOTHING_SAVED}`);
  return text;
}

/** A page of a hash or a set. Its place is the cursor of Redis. */
async function scan(client, command, table, offset, limits, width) {
  const list = [];
  let cursor = /^\d+$/.test(offset) ? String(offset) : "0";
  do {
    const [next, values] = await client.call(command, table, cursor, "COUNT", limits.rows);
    list.push(...inGroups(values, width));
    cursor = next.toString();
  } while (cursor !== "0" && list.length < limits.rows);
  return { list, next: cursor === "0" ? null : cursor };
}

const inGroups = (values, width) => Array.from({ length: values.length / width }, (_, index) => values.slice(index * width, (index + 1) * width));

async function typeOf(client, table) {
  const type = (await client.call("TYPE", table)).toString();
  if (type === "none") throw new Error(`There is no key ${table}`);
  return type;
}

/** Text when the bytes are text. Redis also keeps pictures and other data. */
const textOf = (value) => (value instanceof Uint8Array ? (isUtf8(value) ? value.toString() : value) : value === null ? null : String(value));

/** Without the last character when the cut goes through it. */
function wholeText(bytes) {
  for (let left = 0; left < 4; left++) {
    const part = bytes.subarray(0, bytes.length - left);
    if (isUtf8(part)) return part;
  }
  return bytes;
}

const jsonText = (value) =>
  JSON.stringify(value, (_, part) => {
    if (typeof part === "bigint") return Number.isSafeInteger(Number(part)) ? Number(part) : String(part);
    // JSON.stringify has already turned a Buffer into this.
    if (part?.type === "Buffer") {
      const text = textOf(Buffer.from(part.data));
      return typeof text === "string" ? text : `(${text.length} bytes)`;
    }
    return part instanceof RedisError ? part.message : part;
  });

function toAnswer(words, answer, limits) {
  const page = new Page(limits);
  const name = words[0].toString().toUpperCase();
  if (name === "INFO" && answer instanceof Uint8Array) {
    for (const line of answer.toString().split("\r\n")) if (line && !page.add([line])) break;
    return page.answer(["info"]);
  }
  if (!Array.isArray(answer)) {
    page.add([textOf(answer)]);
    return page.answer(["value"]);
  }
  if (name === "HGETALL") {
    for (const pair of inGroups(answer, 2)) if (!page.add(pair.map(textOf))) break;
    return page.answer(["field", "value"]);
  }
  for (const [index, value] of answer.entries()) {
    if (!page.add([String(index + 1), Array.isArray(value) ? jsonText(value) : textOf(value)])) break;
  }
  return page.answer(["#", "value"]);
}

const REFUSED_FLAGS = ["write", "admin", "blocking", "pubsub", "may_replicate"];
const REFUSED_GROUPS = ["@write", "@admin", "@dangerous", "@blocking", "@scripting", "@pubsub"];
/** They run code or change something, whatever an old server or a module says about them. */
const REFUSED = ["EVAL", "EVALSHA", "EVAL_RO", "EVALSHA_RO", "FCALL", "FCALL_RO", "SCRIPT", "FUNCTION", "DEBUG", "CONFIG", "PFCOUNT", "MULTI", "EXEC", "MEMORY PURGE", "MEMORY DOCTOR"];
/** A module says itself what its commands do, and some mark even their administration as reading. So only known ones run. */
const MODULES = /^(ft|json|ts|bf|cf|cms|topk|tdigest)\.(?!debug)|^v[a-z]+$/i;
/** Not marked as reading, because they do not read keys. */
const ALSO_READ = ["INFO", "PING", "TIME"];

/** Redis has no way to only read, so the server says what the command does. What it does not know does not run. */
async function onlyReads(client, words) {
  const name = words[0].toString();
  const both = words.slice(0, 2).join(" ").toUpperCase();
  const refuse = (why) => {
    throw new Error(`${name.toUpperCase()} cannot run here: ${why}. Only commands that read can.${name.toUpperCase() === "KEYS" ? " Use SCAN." : ""}`);
  };
  if (ALSO_READ.includes(name.toUpperCase())) return;
  if (REFUSED.includes(name.toUpperCase()) || REFUSED.includes(both)) refuse("it can do more than read");
  const [info] = await client.call("COMMAND", "INFO", name).catch(() => refuse("the server does not say what it does"));
  if (!info) refuse("the server does not know it");
  const parts = info[9] ?? [];
  const command = parts.length ? parts.find((part) => part[0].toString().toLowerCase() === `${name}|${words[1] ?? ""}`.toLowerCase()) : info;
  if (!command) refuse("the server does not know this part of it");
  const flags = command[2].map(String);
  const groups = (command[6] ?? []).map(String);
  if (flags.includes("module") && !MODULES.test(name)) refuse("it belongs to a module that is not known here");
  if (!flags.includes("readonly")) refuse("the server does not mark it as reading");
  const reason = [...flags.filter((flag) => REFUSED_FLAGS.includes(flag)), ...groups.filter((group) => REFUSED_GROUPS.includes(group))][0];
  if (reason) refuse(`the server marks it as ${reason.replace("@", "")}`);
}

/** Splits a command like redis-cli: words with spaces go in quotes, and "\x00" is a byte. */
export function parseCommand(text) {
  const words = [];
  const source = text.trim();
  let at = 0;
  while (at < source.length) {
    if (/[ \t]/.test(source[at])) {
      at++;
      continue;
    }
    if (/[\r\n]/.test(source[at])) throw new Error("Only one command can run at a time, on one line");
    const quoted = source[at] === '"' || source[at] === "'";
    const [found, word] = quoted ? QUOTED[source[at]](source.slice(at)) : /^[^\s]+/.exec(source.slice(at)).flatMap((part) => [part, Buffer.from(part)]);
    at += found.length;
    if (quoted && at < source.length && !/\s/.test(source[at])) throw new Error("After a closing quote there has to be a space");
    words.push(word);
  }
  if (!words.length) throw new Error("There is no command to run");
  return words;
}

const ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", a: "\x07" };

const QUOTED = {
  '"'(text) {
    const [found, inside] = /^"((?:[^"\\]|\\[^])*)"/.exec(text) ?? notClosed();
    const parts = inside.match(/\\x[0-9a-f]{2}|\\[^]|[^\\]+/gi) ?? [];
    const bytes = parts.map((part) => {
      if (/^\\x../i.test(part)) return Buffer.from(part.slice(2), "hex");
      return Buffer.from(part[0] === "\\" ? (ESCAPES[part[1]] ?? part.slice(1)) : part);
    });
    return [found, Buffer.concat(bytes)];
  },
  "'"(text) {
    const [found, inside] = /^'((?:[^'\\]|\\[^])*)'/.exec(text) ?? notClosed();
    return [found, Buffer.from(inside.replaceAll("\\'", "'"))];
  },
};

function notClosed() {
  throw new Error("A quote is not closed");
}

function quoteWord(word) {
  const text = String(textOf(word));
  if (/^[\p{L}\p{N}_:.+*@/-]+$/u.test(text)) return text;
  return `"${text.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t")}"`;
}

/** A command of the user or of an agent has a connection of its own, so nothing that it sets can stay for the next one. */
async function session(fields, signal, work) {
  signal.throwIfAborted();
  const client = await connect(fields, signal);
  try {
    return await inSession(signal, client, work);
  } finally {
    client.destroy();
  }
}

/** For commands of the plugin, which only read and set nothing: with a connection that is used again. */
const browse = (fields, signal, work) => reuse(server, fields, signal, (client) => inSession(signal, client, work));

const server = { connect, close: (client) => client.destroy(), check: (client) => client.call("PING") };

async function inSession(signal, client, work) {
  const destroy = () => client.destroy();
  try {
    return await stoppable(signal, { cancel: async () => destroy(), destroy }, () => work(client));
  } catch (error) {
    if (error.code === "MOVED" || error.code === "ASK") throw new Error("The server is a part of a Redis cluster, and the key is on another one. Connect to that one.");
    throw error;
  }
}

const databaseOf = ({ database }) => database || 0;

async function connect(fields, signal) {
  if (!fields.host) throw new Error("The connection needs a server. Change it in Settings → Plugins.");
  const security = tls(fields);
  let client;
  try {
    client = await RedisClient.connect({ host: fields.host, port: fields.port || 6379 }, security, signal);
    if (fields.password) await client.call("AUTH", ...(fields.user ? [fields.user] : []), fields.password);
    if (databaseOf(fields)) await client.call("SELECT", databaseOf(fields));
    else await client.call("PING");
    return client;
  } catch (error) {
    client?.destroy();
    signal.throwIfAborted();
    throw new Error(problem(error));
  }
}

function problem(error) {
  if (/^ERR (invalid DB|DB index)/i.test(error.message)) return NO_DATABASE;
  if (error.code === "ERR" && error.message.includes("AUTH")) return "The server has no password for this user. Remove it from the connection";
  return connectProblem(error.code, PROBLEMS);
}

const PROBLEMS = {
  WRONGPASS: WRONG_PASSWORD,
  NOAUTH: "The server wants a password",
  NOTLSANSWER: "The server does not answer. Maybe it has no encryption (TLS) at this port",
  EPROTO: NO_TLS,
  ERR_SSL_WRONG_VERSION_NUMBER: NO_TLS,
  ERR_SSL_PACKET_LENGTH_TOO_LONG: NO_TLS,
  NOPERM: "The user may not use this server",
  DENIED: "The server accepts only connections from its own computer (protected mode)",
};
