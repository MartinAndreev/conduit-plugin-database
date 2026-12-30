import { useEffect, useRef, useState } from "@conduit/plugin";
import { call, problemText, type Answer, type Connection } from "./backend.ts";

export type Method = "sql.read" | "sql.write";
export type Run = { text: string; method: Method } & ({ answer: Answer; seconds: number } | { problem: string } | { stopped: true });

/** Every answer stays in the memory of the panel until the next run. */
export const MAX_AT_ONCE = 50;

/** Lives outside the editor, so that a query goes on while the user looks at another tab. */
export function useRuns(connection: Connection) {
  const [running, setRunning] = useState("");
  const [runs, setRuns] = useState<Run[]>([]);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  /** One after another. The first one that fails is the last one that runs. */
  async function run(method: Method, texts: string[], more = {}) {
    if (request.current) return;
    const current = new AbortController();
    request.current = current;
    setRuns([]);
    for (const [index, text] of texts.entries()) {
      setRunning(texts.length > 1 ? `Running ${index + 1} of ${texts.length}` : "Running");
      const done = await one(method, text, more, current.signal);
      setRuns((before) => [...before, done]);
      if (!("answer" in done)) break;
    }
    request.current = null;
    setRunning("");
  }

  async function one(method: Method, text: string, more: object, signal: AbortSignal): Promise<Run> {
    const start = Date.now();
    try {
      const answer = await call<Answer>(method, { connection: connection.id, sql: text, ...more }, signal);
      return { text, method, answer, seconds: (Date.now() - start) / 1000 };
    } catch (error) {
      return signal.aborted ? { text, method, stopped: true } : { text, method, problem: problemText(error) };
    }
  }

  return { running, runs, run, stop: () => request.current?.abort() };
}
