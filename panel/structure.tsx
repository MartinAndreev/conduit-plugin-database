import { Code, Heading, KeyValue, Spinner, Stack, Table, useEffect, useState } from "@conduit/plugin";
import { call, problemText, type Connection, type Description, type ForeignKey, type Part, type TableName } from "./backend.ts";
import { Problem } from "./problem.tsx";

interface Props {
  connection: Connection;
  table: TableName;
  onOpen: (table: { schema: string; name: string }) => void;
}

export function Structure({ connection, table, onOpen }: Props) {
  const [description, setDescription] = useState<Description | null>(null);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    call<Description>("tables.describe", { connection: connection.id, schema: table.schema, table: table.name })
      .then(setDescription)
      .catch((error) => setProblem(problemText(error)));
  }, []);

  if (problem) return <Problem text={problem} />;
  if (!description) return <Spinner label="Loading" />;
  const { facts, columns, keys, indexes, links, create } = description;
  const isHere = (end: ForeignKey["from"]) => end.schema === table.schema && end.table === table.name;
  return (
    <Stack gap="md">
      {facts.length > 0 && <KeyValue items={facts} />}
      {columns.length > 0 && (
        <Table
          columns={[
            { id: "name", header: "Column", mono: true },
            { id: "type", header: "Type", mono: true },
            { id: "nullable", header: "Can be NULL", mono: true },
            { id: "default", header: "Default", mono: true },
          ]}
          rows={columns.map((column, index) => ({
            id: String(index),
            cells: { name: column.name, type: column.type, nullable: column.nullable ? "yes" : "no", default: column.default ?? "" },
          }))}
        />
      )}
      <Parts title="Keys and rules" parts={keys} />
      <Parts title="Indexes" parts={indexes} />
      <Links title="Points to" links={links.filter(({ from }) => isHere(from))} other="to" onOpen={onOpen} />
      <Links title="Pointed at by" links={links.filter(({ to }) => isHere(to))} other="from" onOpen={onOpen} />
      {create && (
        <Stack gap="sm">
          <Heading level={4}>Made with</Heading>
          <Code block language={create.trimStart().startsWith("{") ? "json" : "sql"}>
            {create}
          </Code>
        </Stack>
      )}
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

/** Foreign keys in one direction. A click on one opens the other table. */
function Links({ title, links, other, onOpen }: { title: string; links: ForeignKey[]; other: "from" | "to"; onOpen: Props["onOpen"] }) {
  if (!links.length) return null;
  const here = other === "to" ? "from" : "to";
  return (
    <Stack gap="sm">
      <Heading level={4}>{title}</Heading>
      <Table
        columns={[
          { id: "table", header: "Table", mono: true },
          { id: "there", header: "Its columns", mono: true },
          { id: "here", header: "Columns here", mono: true },
        ]}
        rows={links.map((link, index) => ({
          id: String(index),
          cells: { table: `${link[other].schema}.${link[other].table}`, there: link[other].columns.join(", "), here: link[here].columns.join(", ") },
        }))}
        onOpen={(id) => {
          const { schema, table } = links[Number(id)][other];
          onOpen({ schema, name: table });
        }}
      />
    </Stack>
  );
}
