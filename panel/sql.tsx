import { Button, Callout, CodeEditor, Row, Spinner, Stack, Table, Text, host, useEffect, useRef, useState } from "@conduit/plugin";
import { call, problemText, toTable, type Answer, type Connection } from "./backend.ts";
import { Problem } from "./problem.tsx";

const MAX_CONFIRM_CHARS = 1500;

type Outcome = { answer: Answer; seconds: number } | { problem: string } | { stopped: "sql.read" | "sql.write" };

/** Lives outside `Sql`, so that a query goes on while the user looks at another tab. */
export function useQuery(connection: Connection) {
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function run(method: "sql.read" | "sql.write", sql: string, more = {}) {
    if (request.current) return;
    const current = new AbortController();
    request.current = current;
    const start = Date.now();
    setRunning(true);
    setOutcome(null);
    try {
      const answer = await call<Answer>(method, { connection: connection.id, sql, ...more }, current.signal);
      setOutcome({ answer, seconds: (Date.now() - start) / 1000 });
    } catch (error) {
      setOutcome(current.signal.aborted ? { stopped: method } : { problem: problemText(error) });
    }
    request.current = null;
    setRunning(false);
  }

  return { running, outcome, run, stop: () => request.current?.abort() };
}

interface Props {
  connection: Connection;
  query: ReturnType<typeof useQuery>;
  text: string;
  onText: (text: string) => void;
}

export function Sql({ connection, query, text, onText }: Props) {
  const { running, outcome, run, stop } = query;

  async function change() {
    const hidden = text.length - MAX_CONFIRM_CHARS;
    const agreed = await host.confirm({
      title: `Change data in “${connection.name}”?`,
      text: hidden > 0 ? `${text.slice(0, MAX_CONFIRM_CHARS)}\n… and ${hidden} more characters` : text,
      confirmLabel: "Run and change",
      danger: true,
    });
    if (agreed) await run("sql.write", text);
  }

  const disabled = running || !text.trim();
  return (
    <Stack gap="sm">
      <CodeEditor language="sql" height={160} value={text} onChange={onText} onSubmit={(sql) => run("sql.read", sql)} />
      <Row gap="sm" wrap>
        {running ? (
          <Button icon="square" onClick={stop}>
            Stop
          </Button>
        ) : (
          <Button tone="primary" icon="play" disabled={disabled} onClick={() => run("sql.read", text)}>
            Run
          </Button>
        )}
        <Button disabled={disabled} onClick={() => run("sql.read", text, { explain: true })}>
          Explain
        </Button>
        {connection.access === "write" && (
          <Button tone="danger" icon="pencil" disabled={disabled} onClick={change}>
            Run with changes…
          </Button>
        )}
        {running && <Spinner label="Running" />}
      </Row>
      {outcome && "stopped" in outcome && (
        <Callout tone={outcome.stopped === "sql.write" ? "warning" : undefined}>
          {outcome.stopped === "sql.write" ? "Stopped. If the change had already started, it may have been saved: check." : "Stopped"}
        </Callout>
      )}
      {outcome && "problem" in outcome && <Problem text={outcome.problem} />}
      {outcome && "answer" in outcome && <Result {...outcome} />}
    </Stack>
  );
}

function Result({ answer, seconds }: { answer: Answer; seconds: number }) {
  const summary = answer.columns.length ? `Rows: ${answer.rows.length}` : `Done. Changed rows: ${answer.changed ?? 0}`;
  return (
    <Stack gap="sm">
      <Text tone="muted" size="sm">
        {`${summary}. Time: ${seconds.toFixed(1)} s. ${answer.note}`}
      </Text>
      {answer.columns.length > 0 && <Table {...toTable(answer)} empty="No rows" />}
    </Stack>
  );
}
