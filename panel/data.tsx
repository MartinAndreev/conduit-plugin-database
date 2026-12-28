import { Button, Row, Spinner, Stack, Table, Text, useEffect, useRef, useState, type TableSort } from "@conduit/plugin";
import { call, problemText, toTable, type Answer, type Connection, type TableName } from "./backend.ts";
import { Problem } from "./problem.tsx";

/** A panel shows up to 5000 components and 2 MB. Every cell counts as a component. */
const MAX_CELLS = 4000;
const MAX_CHARS = 600_000;

export function Data({ connection, table }: { connection: Connection; table: TableName }) {
  const [answer, setAnswer] = useState<Answer | null>(null);
  /** The place in the table of the first row that is shown. */
  const [start, setStart] = useState(0);
  const [sort, setSort] = useState<TableSort | undefined>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState("");
  const request = useRef<AbortController | null>(null);

  async function load(offset: number, order = sort) {
    if (request.current) return;
    const current = new AbortController();
    request.current = current;
    setLoading(true);
    setProblem("");
    try {
      const page = await call<Answer>(
        "tables.rows",
        {
          connection: connection.id,
          schema: table.schema,
          table: table.name,
          offset,
          sort: order && { column: answer?.columns[Number(order.column)], direction: order.direction },
        },
        current.signal,
      );
      const together = [...(answer?.rows ?? []), ...page.rows];
      if (offset > 0 && fits(together)) {
        setAnswer({ ...page, rows: together });
      } else {
        setAnswer(page);
        setStart(offset);
      }
      setSort(order);
    } catch (error) {
      if (!current.signal.aborted) setProblem(problemText(error));
    }
    request.current = null;
    setLoading(false);
  }

  useEffect(() => {
    load(0);
    return () => request.current?.abort();
  }, []);

  const next = start + (answer?.rows.length ?? 0);
  return (
    <Stack gap="sm">
      {problem && <Problem text={problem} />}
      <Row gap="sm">
        {answer && answer.rows.length > 0 && (
          <Text tone="muted" size="sm">
            {`Rows ${start + 1} to ${next}${answer.more ? "" : ", the end"}`}
          </Text>
        )}
        {start > 0 && (
          <Button size="sm" disabled={loading} onClick={() => load(0)}>
            Back to the first
          </Button>
        )}
        {loading && <Spinner label="Loading" />}
        {loading && (
          <Button size="sm" icon="square" onClick={() => request.current?.abort()}>
            Stop
          </Button>
        )}
      </Row>
      {answer && (
        <Table
          key={start}
          columns={toTable(answer).columns.map((column) => ({ ...column, sortable: true }))}
          rows={toTable(answer).rows}
          sort={sort}
          onSort={(order) => load(0, order)}
          hasMore={answer.more}
          loading={loading}
          onLoadMore={() => load(next)}
          empty="The table is empty"
        />
      )}
    </Stack>
  );
}

function fits(rows: Answer["rows"]) {
  const cells = rows.flat();
  return cells.length <= MAX_CELLS && cells.join("").length <= MAX_CHARS;
}
