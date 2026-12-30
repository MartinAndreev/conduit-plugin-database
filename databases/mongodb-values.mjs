import mongodb from "../vendor/mongodb.cjs";

const { Binary, BSONRegExp, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID } = mongodb.BSON;

/** The driver gives numbers in these classes and not as numbers of JavaScript, which would lose digits. */
export const EXACT = { promoteValues: false, promoteLongs: false, promoteBuffers: false, bsonRegExp: true };

/** The name of the type like MongoDB has it for `$type`, or "missing". */
export function typeOf(value) {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return "double";
  if (value instanceof Date) return "date";
  if (Array.isArray(value)) return "array";
  if (value._bsontype === "Binary") return "binData";
  return { Int32: "int", Long: "long", Double: "double", Decimal128: "decimal", ObjectId: "objectId", BSONRegExp: "regex", Timestamp: "timestamp", Code: "javascript", MinKey: "minKey", MaxKey: "maxKey", DBRef: "object", BSONSymbol: "symbol" }[value._bsontype] ?? "object";
}

export const EDITORS = { string: "multiline", int: "number", long: "number", double: "number", decimal: "number", bool: "boolean", date: "datetime", objectId: "text", object: "json", array: "json", null: "json" };

/** The text of a value in a cell. With the type it gives the same value again. */
export function textOf(value) {
  switch (typeOf(value)) {
    case "missing":
    case "null":
      return null;
    case "string":
      return value;
    case "bool":
    case "int":
    case "long":
    case "decimal":
    case "objectId":
      return value.toString();
    case "double":
      return String(Number(value));
    case "date":
      return Number.isNaN(value.getTime()) ? "(a date outside of the calendar)" : value.toISOString();
    case "binData":
      return value.sub_type === Binary.SUBTYPE_UUID ? `UUID("${value.toUUID()}")` : `(${value.length()} bytes)`;
    default:
      return toJson(value);
  }
}

export function fromText(type, text) {
  if (text === null) return null;
  const wrong = () => {
    throw new Error(`“${text.slice(0, 60)}” is not a value of the type ${type}`);
  };
  switch (type) {
    case "string":
      return text;
    case "bool":
      return text === "true" || (text === "false" ? false : wrong());
    case "int":
      return /^[+-]?\d+$/.test(text) && BigInt.asIntN(32, BigInt(text)) === BigInt(text) ? new Int32(Number(text)) : wrong();
    case "long":
      return /^[+-]?\d+$/.test(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text) ? Long.fromBigInt(BigInt(text)) : wrong();
    case "double":
      return text.trim() && (!Number.isNaN(Number(text)) || text === "NaN") ? new Double(Number(text)) : wrong();
    case "decimal":
      return Decimal128.fromString(text);
    case "date":
      return dateOf(text) ?? wrong();
    case "objectId":
      return /^[0-9a-f]{24}$/i.test(text) ? new ObjectId(text) : wrong();
    default:
      return parseValue(text);
  }
}

/** A date without a time zone is in UTC, as MongoDB shows it. */
function dateOf(text) {
  const parts = /^([+-]\d{6}|\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?\s?(Z|[+-]\d\d:?\d\d)?)?$/i.exec(text.trim());
  if (!parts) return null;
  const [, year, month, day, hour = "00", minute = "00", second = "00", part = "0", zone = "Z"] = parts;
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}.${part.padEnd(3, "0")}${zone.replace(/^([+-]\d\d)(\d\d)$/, "$1:$2")}`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** JSON where every value keeps its type: plain where that is clear, else as Extended JSON, like {"$oid": "…"}. */
export function toJson(value, space = "", indent = "") {
  const inner = indent + space;
  const list = (open, parts, close) => {
    if (!parts.length) return open + close;
    return space ? `${open}\n${inner}${parts.join(`,\n${inner}`)}\n${indent}${close}` : `${open}${parts.join(", ")}${close}`;
  };
  switch (typeOf(value)) {
    case "missing":
      return "null";
    case "null":
    case "string":
    case "bool":
      return JSON.stringify(value);
    case "int":
      return value.toString();
    case "long": {
      const whole = value.toBigInt();
      return BigInt.asIntN(32, whole) === whole ? `{"$numberLong": "${whole}"}` : String(whole);
    }
    case "double": {
      const number = Number(value);
      if (!Number.isFinite(number)) return `{"$numberDouble": "${number}"}`;
      const text = Object.is(number, -0) ? "-0" : String(number);
      return /[.e]/.test(text) ? text : `${text}.0`;
    }
    case "array":
      return list("[", value.map((part) => toJson(part, space, inner)), "]");
    case "object":
      if (!value._bsontype) return list("{", Object.entries(value).map(([key, part]) => `${JSON.stringify(key)}: ${toJson(part, space, inner)}`), "}");
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '{"$date": null}' : `{"$date": "${value.toISOString()}"}`;
  return mongodb.BSON.EJSON.stringify(value, { relaxed: false });
}

export const parseValue = (text) => {
  const parser = new Parser(text);
  const value = parser.value();
  parser.end();
  return value;
};

const exact = (name, make) => (value) => {
  try {
    return make(value);
  } catch {
    throw new Error(`The value in ${name} is wrong`);
  }
};

/** The wrappers of Extended JSON. */
const WRAPPERS = {
  $oid: (value) => new ObjectId(value),
  $numberInt: (value) => fromText("int", value),
  $numberLong: (value) => fromText("long", value),
  $numberDouble: (value) => new Double(Number(value)),
  $numberDecimal: (value) => Decimal128.fromString(value),
  $date(value) {
    if (typeof value === "string") return fromText("date", value);
    if (!["int", "long"].includes(typeOf(value))) throw new Error("not a date");
    return new Date(Number(value));
  },
  $uuid: (value) => new UUID(value),
  $binary: ({ base64, subType }) => Binary.createFromBase64(base64, parseInt(subType, 16)),
  $regularExpression: ({ pattern, options }) => new BSONRegExp(pattern, options),
  $timestamp: ({ t, i }) => new Timestamp({ t: Number(t), i: Number(i) }),
  $minKey: () => new MinKey(),
  $maxKey: () => new MaxKey(),
};

/** What can be called in a query, as in the shell of MongoDB. */
const CALLS = {
  ObjectId: (value) => new ObjectId(value),
  ISODate: (value) => (value === undefined ? new Date() : fromText("date", value)),
  Date: (value) => (value === undefined ? new Date() : WRAPPERS.$date(value)),
  NumberInt: (value) => fromText("int", String(value)),
  NumberLong: (value) => fromText("long", String(value)),
  NumberDecimal: (value) => Decimal128.fromString(String(value)),
  Int32: (value) => fromText("int", String(value)),
  Long: (value) => fromText("long", String(value)),
  Double: (value) => new Double(Number(value)),
  Decimal128: (value) => Decimal128.fromString(String(value)),
  UUID: (value) => new UUID(value),
  Timestamp: (t, i) => new Timestamp({ t: Number(t), i: Number(i) }),
  MinKey: () => new MinKey(),
  MaxKey: () => new MaxKey(),
};

const MAX_DEPTH = 100;

/** Reads JSON and the simple JavaScript that people write in queries. It only makes values and never runs anything. */
export class Parser {
  #at = 0;
  #depth = 0;

  constructor(text) {
    this.text = text;
  }

  fail(what) {
    const near = this.text.slice(this.#at, this.#at + 20).split("\n")[0];
    throw new Error(`${what} at character ${this.#at + 1}${near ? `, near “${near}”` : ", at the end"}`);
  }

  /** Takes the text of `pattern` at this place, after spaces and comments. */
  take(pattern) {
    this.#skip();
    return this.#match(pattern);
  }

  need(pattern, name) {
    return this.take(pattern) ?? this.fail(`${name} is missing`);
  }

  end() {
    this.take(/;/y);
    this.#skip();
    if (this.#at < this.text.length) this.fail("Only one value or command can be here, but there is more");
  }

  value() {
    if (++this.#depth > MAX_DEPTH) this.fail("The value is too deep");
    const value = this.#value();
    this.#depth--;
    return value;
  }

  /** The values between brackets of a call. */
  args() {
    this.need(/\(/y, "“(”");
    return this.#list(/\)/y, "“)”", () => this.value());
  }

  #value() {
    if (this.take(/\{/y)) return this.#object();
    if (this.take(/\[/y)) return this.#list(/\]/y, "“]”", () => this.value());
    const text = this.string();
    if (text !== null) return text;
    const number = this.take(/[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?(?![\w$])/iy);
    if (number !== null) return this.#number(number);
    if (this.text[this.#at] === "/") return this.#regex();
    const word = this.take(/-?[A-Za-z_$][\w$]*/y);
    if (word === null) this.fail("A value is missing");
    if (word === "new") return this.#call(this.need(/[A-Za-z_$][\w$]*/y, "A name"));
    const known = { true: true, false: false, null: null, Infinity: new Double(Infinity), "-Infinity": new Double(-Infinity), NaN: new Double(NaN) };
    if (Object.hasOwn(known, word)) return known[word];
    return this.#call(word);
  }

  /** A text in quotes, or null when there is none. */
  string() {
    const quoted = this.take(/"(?:[^"\\\n]|\\[^])*"|'(?:[^'\\\n]|\\[^])*'/y);
    if (quoted === null) return null;
    return quoted.slice(1, -1).replace(/\\(u[0-9a-f]{4}|x[0-9a-f]{2}|\r\n|[^])/gi, (_, code) => {
      if (/^[ux]./i.test(code) && code.length > 1) return String.fromCharCode(parseInt(code.slice(1), 16));
      if (/^\r?\n$/.test(code)) return "";
      return { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0" }[code] ?? code;
    });
  }

  #number(text) {
    if (/^[+-]?\d+$/.test(text) && text !== "-0") {
      const whole = BigInt(text);
      if (BigInt.asIntN(32, whole) === whole) return new Int32(Number(whole));
      if (BigInt.asIntN(64, whole) === whole) return Long.fromBigInt(whole);
      this.fail(`The number ${text} is too big. Write it as {"$numberDecimal": "${text}"}`);
    }
    const digits = text.replace(/e.*$/i, "").replace(/[^\d]/g, "").replace(/^0+/, "");
    if (digits.length > 17) this.fail(`The number ${text} would lose digits. Write it as {"$numberDecimal": "${text}"}`);
    return new Double(Number(text));
  }

  #object() {
    const entries = this.#list(/\}/y, "“}”", () => {
      const key = this.string() ?? this.take(/[\p{L}_$][\p{L}\p{N}_$]*|\d+/uy) ?? this.fail("The name of a field is missing");
      this.need(/:/y, "“:”");
      return [key, this.value()];
    });
    const object = {};
    for (const [key, value] of entries) {
      // Both would change what the driver makes of the object.
      if (key === "__proto__" || key === "_bsontype") this.fail(`A field cannot have the name ${key}`);
      if (Object.hasOwn(object, key)) this.fail(`The field ${key} is there twice`);
      object[key] = value;
    }
    const [first] = entries;
    return entries.length === 1 && Object.hasOwn(WRAPPERS, first[0]) ? exact(first[0], WRAPPERS[first[0]])(first[1]) : object;
  }

  #list(close, name, part) {
    const list = [];
    while (this.take(close) === null) {
      list.push(part());
      if (this.take(/,/y) === null) {
        this.need(close, name);
        break;
      }
    }
    return list;
  }

  #call(name) {
    if (!Object.hasOwn(CALLS, name)) this.fail(`“${name}” is not known here`);
    const make = CALLS[name];
    const args = this.args();
    return exact(name, () => make(...args))();
  }

  #regex() {
    const found = this.#match(/\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y) ?? this.fail("A value is missing");
    const end = found.lastIndexOf("/");
    return new BSONRegExp(found.slice(1, end), [...found.slice(end + 1)].sort().join(""));
  }

  #skip() {
    this.#match(/(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/)+/y);
  }

  #match(pattern) {
    pattern.lastIndex = this.#at;
    const found = pattern.exec(this.text);
    if (!found) return null;
    this.#at = pattern.lastIndex;
    return found[0];
  }
}
