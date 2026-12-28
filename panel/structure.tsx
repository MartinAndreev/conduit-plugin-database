import { Heading, Spinner, Stack, Table, useEffect, useState } from "@conduit/plugin";
import { call, problemText, type Connection, type Description, type Part, type TableName } from "./backend.ts";
import { Problem } from "./problem.tsx";

export function Structure({ connection, table }: { connection: Connection; table: TableName }) {
  const [description, setDescription] = useState<Description | null>(null);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    call<Description>("tables.describe", { connection: connection.id, schema: table.schema, table: table.name })
      .then(setDescription)
      .catch((error) => setProblem(problemText(error)));
  }, []);

  if (problem) return <Problem text={problem} />;
  if (!description) return <Spinner label="Loading" />;
  return (
    <Stack gap="md">
      <Table
        columns={[
          { id: "name", header: "Column", mono: true },
          { id: "type", header: "Type", mono: true },
          { id: "nullable", header: "Can be NULL" },
          { id: "default", header: "Default", mono: true },
        ]}
        rows={description.columns.map((column) => ({
          id: column.name,
          cells: { name: column.name, type: column.type, nullable: column.nullable ? "yes" : "no", default: column.default ?? "" },
        }))}
      />
      <Parts title="Keys and rules" parts={description.keys} />
      <Parts title="Indexes" parts={description.indexes} />
    </Stack>
  );
}

function Parts({ title, parts }: { title: string; parts: Part[] }) {
  if (!parts.length) return null;
  return (
    <Stack gap="sm">
      <Heading level={4}>{title}</Heading>
      <Table
        columns={[
          { id: "definition", header: "Definition", mono: true },
          ...(parts.some((part) => part.name) ? [{ id: "name", header: "Name", mono: true }] : []),
        ]}
        rows={parts.map((part, index) => ({ id: String(index), cells: { name: part.name, definition: part.definition } }))}
      />
    </Stack>
  );
}
