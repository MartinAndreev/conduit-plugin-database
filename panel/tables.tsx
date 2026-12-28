import { Input, Spinner, Stack, Text, Tree, useEffect, useState, type TreeNode } from "@conduit/plugin";
import { call, problemText, type Connection, type TableName } from "./backend.ts";
import { Problem } from "./problem.tsx";

interface Props {
  connection: Connection;
  selected: TableName | null;
  onSelect: (table: TableName) => void;
}

const SCHEMAS_OPEN_AT_START = ["public", "main"];

export function Tables({ connection, selected, onSelect }: Props) {
  const [filter, setFilter] = useState("");
  const [found, setFound] = useState<{ tables: TableName[]; more: boolean } | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    const request = new AbortController();
    const delay = setTimeout(async () => {
      try {
        const answer = await call<{ tables: TableName[]; more: boolean }>("tables.list", { connection: connection.id, filter }, request.signal);
        const schemas = [...new Set(answer.tables.map((table) => table.schema))];
        const open = schemas.filter((schema) => filter || SCHEMAS_OPEN_AT_START.includes(schema));
        setExpanded((open.length ? open : schemas.slice(0, 1)).map(schemaId));
        setFound(answer);
        setProblem("");
      } catch (error) {
        if (!request.signal.aborted) setProblem(problemText(error));
      }
    }, 200);
    return () => {
      clearTimeout(delay);
      request.abort();
    };
  }, [filter]);

  function select(id: string) {
    const table = found?.tables.find((candidate) => tableId(candidate) === id);
    if (table) onSelect(table);
    else expand(id, !expanded.includes(id));
  }

  const expand = (id: string, open: boolean) => setExpanded((before) => (open ? [...before, id] : before.filter((other) => other !== id)));

  return (
    <Stack gap="sm">
      <Input value={filter} onChange={setFilter} placeholder="Find a table" />
      {problem && <Problem text={problem} />}
      {!found && !problem && <Spinner label="Loading" />}
      {found && !found.tables.length && <Text tone="muted">{filter ? "Nothing found" : "There are no tables"}</Text>}
      {found && (
        <Tree nodes={toTree(found.tables)} expanded={expanded} selected={selected ? tableId(selected) : undefined} onExpand={expand} onSelect={select} />
      )}
      {found?.more && <Text tone="muted">Only the first {found.tables.length} are here. Write a part of the name above.</Text>}
    </Stack>
  );
}

export const tableId = (table: TableName) => JSON.stringify([table.schema, table.name]);
const schemaId = (schema: string) => JSON.stringify([schema]);

function toTree(tables: TableName[]): TreeNode[] {
  const schemas = new Map<string, TreeNode[]>();
  for (const table of tables) {
    if (!schemas.has(table.schema)) schemas.set(table.schema, []);
    schemas.get(table.schema)!.push({ id: tableId(table), label: table.name, icon: table.kind === "view" ? "eye" : "table" });
  }
  return [...schemas].map(([schema, children]) => ({ id: schemaId(schema), label: schema, icon: "folder", children }));
}
