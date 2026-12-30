// Finds the statements in a text, so that one of many can run. Nothing here imports the panel, so tests can use it.

export interface Piece {
  /** Places in the text, without the spaces around the statement and without its semicolon. */
  from: number;
  to: number;
  text: string;
}

/** What has to stay together: texts in quotes, comments, names. The first pattern that fits at a place wins. */
const QUOTED: Record<string, RegExp> = {
  postgresql: /[eE]'(?:[^'\\]|\\[^]|'')*'?|'(?:[^']|'')*'?|"(?:[^"]|"")*"?|\$([\p{L}_][\p{L}\p{N}_]*)?\$|--[^\n]*|\/\*/uy,
  mysql: /'(?:[^'\\]|\\[^]|'')*'?|"(?:[^"\\]|\\[^]|"")*"?|`(?:[^`]|``)*`?|--(?=\s|$)[^\n]*|#[^\n]*|\/\*[^]*?(?:\*\/|$)/y,
  sqlite: /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]]*\]?|--[^\n]*|\/\*[^]*?(?:\*\/|$)/y,
  javascript: /"(?:[^"\\\n]|\\[^])*"?|'(?:[^'\\\n]|\\[^])*'?|`(?:[^`\\]|\\[^])*`?|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)/y,
};
const REGEX = /\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const WORD = /[\p{L}_][\p{L}\p{N}_$]*/uy;

export function split(text: string, language: string): Piece[] {
  if (language === "text") return lines(text);
  const quoted = QUOTED[language] ?? QUOTED.postgresql;
  const isScript = language === "javascript";
  const pieces: Piece[] = [];
  /** Where the statement starts, or -1 while there are only spaces and comments. */
  let start = -1;
  let brackets = 0;
  let body = new Body();

  const cut = (end: number) => {
    if (start >= 0) pieces.push(trimmed(text, start, end));
    start = -1;
    brackets = 0;
    body = new Body();
  };
  for (let at = 0; at < text.length; ) {
    const char = text[at];
    const found = match(quoted, text, at);
    if (found) {
      if (start < 0 && !/^(--|#|\/)/.test(found[0])) start = at;
      at = endOf(text, at, found, language);
      continue;
    }
    // In the shell of MongoDB people leave the semicolon out.
    const isNext = isScript && char === "\n" && brackets <= 0 && /^\s*(db\b|\{)/.test(text.slice(at, at + 200));
    if (isNext || (char === ";" && !body.isOpen())) {
      cut(at++);
      continue;
    }
    if (start < 0 && !/\s/.test(char)) start = at;
    if ("([{".includes(char)) brackets++;
    if (")]}".includes(char)) brackets--;
    const word = match(WORD, text, at)?.[0];
    if (word && !isScript) body.add(word.toUpperCase());
    const isRegex = isScript && char === "/" && /[(,:[{]\s*$/.test(text.slice(Math.max(0, at - 50), at));
    at += (word ?? (isRegex ? match(REGEX, text, at)?.[0] : undefined) ?? char).length;
  }
  cut(text.length);
  return pieces;
}

function match(pattern: RegExp, text: string, at: number) {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/** PostgreSQL has two kinds of quotes that a pattern cannot end: $tag$ … $tag$, and comments inside of comments. */
function endOf(text: string, at: number, found: RegExpExecArray, language: string) {
  const end = at + found[0].length;
  if (language !== "postgresql") return end;
  if (found[0].startsWith("$")) {
    // In a$b$ the dollar belongs to the name.
    if (/[\p{L}\p{N}_$]/u.test(text[at - 1] ?? "")) return end;
    const close = text.indexOf(found[0], end);
    return close < 0 ? text.length : close + found[0].length;
  }
  if (found[0] !== "/*") return end;
  let depth = 1;
  let place = end;
  while (depth && place < text.length) {
    if (text.startsWith("/*", place)) depth++;
    else if (text.startsWith("*/", place)) depth--;
    else {
      place++;
      continue;
    }
    place += 2;
  }
  return place;
}

/** The body of a trigger, a procedure or a function has semicolons of its own, between BEGIN and END. */
class Body {
  #count = 0;
  #isCreate = false;
  #hasBody = false;
  #depth = 0;
  /** After END the next word says what it closes: END IF and END LOOP close something that is not counted. */
  #afterEnd = false;

  add(word: string) {
    if (this.#count++ === 0) this.#isCreate = word === "CREATE";
    if (!this.#isCreate) return;
    if (["TRIGGER", "PROCEDURE", "FUNCTION", "EVENT"].includes(word)) this.#hasBody = true;
    if (!this.#hasBody) return;
    if (this.#afterEnd) {
      this.#afterEnd = false;
      if (!["IF", "LOOP", "WHILE", "REPEAT"].includes(word)) this.#depth--;
      if (word === "CASE") return;
    }
    if (word === "BEGIN" || word === "CASE") this.#depth++;
    if (word === "END") this.#afterEnd = true;
  }

  /** Asked at a semicolon. */
  isOpen() {
    if (this.#afterEnd) this.#depth--;
    this.#afterEnd = false;
    return this.#depth > 0;
  }
}

function trimmed(text: string, from: number, to: number): Piece {
  while (from < to && /\s/.test(text[from])) from++;
  while (to > from && /\s/.test(text[to - 1])) to--;
  return { from, to, text: text.slice(from, to) };
}

/** Redis: one command on a line. */
function lines(text: string): Piece[] {
  let at = 0;
  return text
    .split("\n")
    .map((line) => {
      const piece = trimmed(text, at, at + line.length);
      at += line.length + 1;
      return piece;
    })
    .filter((piece) => piece.text && !piece.text.startsWith("#"));
}

/** The selected statements, or the one where the cursor is. After a semicolon it is still the one before. */
export function chosen(text: string, language: string, from: number, to: number): Piece[] {
  if (from !== to) return split(text.slice(from, to), language).map((piece) => ({ from: piece.from + from, to: piece.to + from, text: piece.text }));
  const pieces = split(text, language);
  const inside = pieces.find((piece) => from >= piece.from && from <= piece.to);
  const before = pieces.filter((piece) => piece.to < from).at(-1);
  const after = pieces.find((piece) => piece.from > from);
  const sameLine = (piece?: Piece) => piece && !text.slice(Math.min(piece.to, from), Math.max(piece.from, from)).includes("\n");
  const found = inside ?? (sameLine(before) ? before : undefined) ?? (sameLine(after) ? after : undefined) ?? before ?? after;
  return found ? [found] : [];
}

/** Such a text is not kept anywhere, because it can have a password in it. */
export const mayHoldSecret = (text: string) =>
  /passw|identified\s+(by|with|as)|\bpwd\b|secret|(^|\n)\s*auth\s|requirepass|masterauth|\bhello\s+\d|setuser|:\/\/[^\s/]*:[^\s/]*@|dblink|credential|(api_?key|token)["']?\s*[:=]/i.test(text);
