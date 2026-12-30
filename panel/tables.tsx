import { Input, Spinner, Stack, Text, Tree, useEffect, useMemo, useState } from "@conduit/plugin";
import { call, problemText, tableId, type Connection, type Kind, type SchemaObjects, type TableList, type TableName } from "./backend.ts";
import { Problem } from "./problem.tsx";
import { objectsOf, schemaId, toTree } from "./tree.ts";

interface Props {
  connection: Connection;
  kind: Kind;
  selected: TableName | null;
  onSelect: (table: TableName) => void;
}

export function Tables({ connection, kind, selected, onSelect }: Props) {
  const [filter, setFilter] = useState("");
  const [found, setFound] = useState<TableList | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [objects, setObjects] = useState<Record<string, SchemaObjects>>({});
  const [loading, setLoading] = useState<string[]>([]);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    const request = new AbortController();
    const delay = setTimeout(async () => {
      try {
        const answer = await call<TableList>("tables.list", { connection: connection.id, filter }, request.signal);
        const schemas = [...new Set(answer.tables.map((table) => table.schema))];
        const open = schemas.filter((schema) => filter || schema === answer.current);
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

  const nodes = useMemo(
    () => toTree(found?.tables ?? [], { separator: kind.separator, objects: kind.can.includes("objects") ? objects : undefined }),
    [found, objects],
  );

  function select(id: string) {
    const table = found?.tables.find((candidate) => tableId(candidate) === id);
    if (table) onSelect(table);
    else expand(id, !expanded.includes(id));
  }

  function expand(id: string, open: boolean) {
    setExpanded((before) => (open ? [...before, id] : before.filter((other) => other !== id)));
    const schema = objectsOf(id);
    if (open && schema !== undefined && !objects[schema]) loadObjects(id, schema);
  }

  async function loadObjects(id: string, schema: string) {
    setLoading((before) => [...before, id]);
    try {
      const answer = await call<SchemaObjects>("schemas.objects", { connection: connection.id, schema });
      setObjects((before) => ({ ...before, [schema]: answer }));
    } catch (error) {
      setProblem(problemText(error));
      setExpanded((before) => before.filter((other) => other !== id));
    }
    setLoading((before) => before.filter((other) => other !== id));
  }

  return (
    <Stack gap="sm">
      <Input value={filter} onChange={setFilter} placeholder={kind.separator ? "Find a key, * is any text" : "Find a table"} />
      {problem && <Problem text={problem} />}
      {!found && !problem && <Spinner label="Loading" />}
      {found && !found.tables.length && <Text tone="muted">{filter ? "Nothing found" : "There is nothing here yet"}</Text>}
      {found && <Tree nodes={nodes} expanded={expanded} loadingIds={loading} selected={selected ? tableId(selected) : undefined} onExpand={expand} onSelect={select} />}
      {found?.more && <Text tone="muted">{`Only ${found.tables.length} are here. Write a part of the name above.`}</Text>}
    </Stack>
  );
}
