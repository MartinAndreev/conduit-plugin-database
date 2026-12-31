/**
 * Connections that the plugin keeps for its own queries: the tree, the structure, the rows of a table. They are closed
 * after a minute without work. A command of the user or of an agent never runs here, so nothing that it sets can stay for the next one.
 *
 * A driver tells how, as `server`:
 *   connect  (fields, signal) → a connection
 *   close    (connection)
 *   begin    optional, (connection) → runs before each use, and `work` gets what it returns
 *   check    optional, (connection) → runs before each use but the first, to see that the server still answers
 *   reset    optional, (connection) → undoes everything that a use has left
 *   share    how many can use one connection at the same time, 1 when it is not there
 */
const MAX = 3;
const IDLE_MS = 60_000;
/** A kept connection can be dead without a sign, for example after sleep or in another network. */
const ANSWER_MS = 3000;

const pools = new Map();

/** Runs `work` with a kept connection, or with a new one. It is kept again only when nothing went wrong. */
export async function reuse(server, fields, signal, work) {
  if (!pools.has(fields)) pools.set(fields, new Pool(server, fields));
  const pool = pools.get(fields);
  const { entry, begun } = await pool.ready(signal);
  let good = false;
  try {
    const result = await work(entry.connection, begun);
    good = true;
    return result;
  } finally {
    pool.giveBack(entry, good);
  }
}

/** Closes what is kept for a connection that was changed or removed. */
export function forget(fields) {
  pools.get(fields)?.end();
  pools.delete(fields);
}

export function forgetAll() {
  for (const fields of pools.keys()) forget(fields);
}

/** Closes what nobody uses now. A kept connection would stop somebody from deleting its database. */
export function closeIdle() {
  for (const pool of pools.values()) pool.closeIdle();
}

class Pool {
  #entries = new Set();
  #waiting = new Set();
  #ended = false;

  constructor(server, fields) {
    this.server = server;
    this.fields = fields;
    this.share = server.share ?? 1;
    this.max = this.share > 1 ? 1 : MAX;
  }

  /** A connection that answers. Nothing of `work` has run yet, so a dead one can be replaced without a risk. */
  async ready(signal) {
    for (;;) {
      const { entry, kept } = await this.#take(signal);
      try {
        const limit = kept ? AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MS)]) : signal;
        if (kept) await until(limit, this.server.check?.(entry.connection));
        return { entry, begun: await until(limit, this.server.begin?.(entry.connection)) };
      } catch (error) {
        this.giveBack(entry, false);
        signal.throwIfAborted();
        if (!kept) throw error;
        // The others wait since about the same time.
        this.closeIdle();
      }
    }
  }

  async #take(signal) {
    for (;;) {
      signal.throwIfAborted();
      for (const entry of this.#entries) {
        if (entry.state !== "ready" || entry.users >= this.share) continue;
        // The clock and not only the timer, because timers stand still while the computer sleeps.
        if (!entry.users && Date.now() - entry.since > IDLE_MS) this.#drop(entry);
        else {
          entry.users++;
          return { entry, kept: true };
        }
      }
      // One that comes back soon is faster than a new one, when nobody else waits for it.
      const coming = [...this.#entries].filter(({ state }) => state === "reset").length;
      if (this.#entries.size < this.max && coming <= this.#waiting.size) return { entry: await this.#connect(signal), kept: false };
      await this.#change(signal);
    }
  }

  async #connect(signal) {
    const entry = { state: "connect", users: 1, since: 0, connection: null };
    this.#entries.add(entry);
    try {
      entry.connection = await this.server.connect(this.fields, signal);
      entry.state = "ready";
      return entry;
    } catch (error) {
      this.#entries.delete(entry);
      throw error;
    } finally {
      this.#wake();
    }
  }

  giveBack(entry, good) {
    entry.users--;
    if (!good || this.#ended || !this.#entries.has(entry)) return this.#drop(entry);
    if (entry.users) return;
    entry.state = "reset";
    until(AbortSignal.timeout(ANSWER_MS), this.server.reset?.(entry.connection)).then(
      () => {
        if (!this.#entries.has(entry)) return;
        const since = Date.now();
        Object.assign(entry, { state: "ready", since });
        setTimeout(() => !entry.users && entry.since === since && this.#drop(entry), IDLE_MS).unref();
        this.#wake();
      },
      () => this.#drop(entry),
    );
  }

  /** Nobody gets this connection any more. It is closed after the last one who uses it. */
  #drop(entry) {
    this.#entries.delete(entry);
    if (!entry.users && entry.state !== "closed") {
      entry.state = "closed";
      this.server.close(entry.connection);
    }
    this.#wake();
  }

  closeIdle() {
    for (const entry of this.#entries) if (!entry.users) this.#drop(entry);
  }

  end() {
    this.#ended = true;
    this.closeIdle();
  }

  async #change(signal) {
    let wake;
    const changed = new Promise((resolve) => (wake = resolve));
    this.#waiting.add(wake);
    try {
      await until(signal, changed);
    } finally {
      this.#waiting.delete(wake);
    }
  }

  #wake() {
    const waiting = [...this.#waiting];
    this.#waiting.clear();
    for (const wake of waiting) wake();
  }
}

/** Waits for `work`, but not longer than `signal` allows. */
async function until(signal, work) {
  let stop;
  const stopped = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop);
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
