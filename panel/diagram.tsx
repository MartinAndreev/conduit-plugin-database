import { Callout, Diagram, Row, Select, Spinner, Stack, Text, useEffect, useState } from "@conduit/plugin";
import { call, problemText, tableId, type Connection, type SchemaMap, type TableList, type TableName } from "./backend.ts";
import { Problem } from "./problem.tsx";

interface Props {
  connection: Connection;
  /** The schema of the open table is shown first. */
  table: TableName | null;
  onOpen: (table: { schema: string; name: string }) => void;
}

export function Schema({ connection, table, onOpen }: Props) {
  const [schemas, setSchemas] = useState<string[]>([]);
  const [schema, setSchema] = useState<string | null>(table?.schema ?? null);
  const [map, setMap] = useState<SchemaMap | null>(null);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    call<TableList>("tables.list", { connection: connection.id })
      .then(({ tables, current }) => {
        const names = [...new Set(tables.map((found) => found.schema))];
        setSchemas(names);
        setSchema((before) => before ?? (current && names.includes(current) ? current : (names[0] ?? "")));
      })
      .catch((error) => setProblem(problemText(error)));
  }, []);

  useEffect(() => {
    if (schema === null) return;
    const request = new AbortController();
    setMap(null);
    setProblem("");
    call<SchemaMap>("schemas.diagram", { connection: connection.id, schema }, request.signal)
      .then(setMap)
      .catch((error) => {
        if (!request.signal.aborted) setProblem(problemText(error));
      });
    return () => request.abort();
  }, [schema]);

  const open = (id: string) => onOpen(map!.tables.find((found) => tableId(found) === id)!);
  return (
    <Stack gap="sm">
      <Row gap="sm" wrap>
        {schemas.length > 1 && <Select value={schema ?? ""} onChange={setSchema} searchable options={schemas.map((name) => ({ value: name, label: name }))} />}
        <Text tone="muted" size="sm">
          Click a table to open it.
        </Text>
      </Row>
      {problem && <Problem text={problem} />}
      {!map && !problem && <Spinner label="Loading" />}
      {map?.more && <Callout>{`Only the first ${map.tables.length} tables are here.`}</Callout>}
      {map && !map.tables.length && <Text tone="muted">There are no tables</Text>}
      {map && map.tables.length > 0 && (
        <Diagram {...toDiagram(map)} height={560} selected={table ? tableId(table) : undefined} onSelect={open} onOpen={open} />
      )}
    </Stack>
  );
}

const toDiagram = ({ tables, links }: SchemaMap) => ({
  tables: tables.map((found) => ({ id: tableId(found), title: found.name, fields: found.columns })),
  // A key of several columns is a line for each of them.
  links: links
    .flatMap(({ from, to }) =>
      from.columns.map((field, index) => ({
        from: { table: tableId({ schema: from.schema, name: from.table }), field },
        to: { table: tableId({ schema: to.schema, name: to.table }), field: to.columns[index] },
      })),
    )
    .slice(0, 5000),
});
