import { Badge, Button, EmptyState, Row, Select, Spinner, Split, Stack, Tabs, definePanel, host, useEffect, useState } from "@conduit/plugin";
import { call, problemText, type Connection, type TableName } from "./panel/backend.ts";
import { Data } from "./panel/data.tsx";
import { Problem } from "./panel/problem.tsx";
import { Sql, useQuery } from "./panel/sql.tsx";
import { Structure } from "./panel/structure.tsx";
import { Tables, tableId } from "./panel/tables.tsx";

const LAST_CONNECTION = "connection";
/** The user can add a connection or turn writing on in Settings at any time, and nothing tells the panel. */
const REFRESH_MS = 5000;

function Panel() {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  /** Goes up with every click on Refresh, and loads the tables and the open table again. */
  const [version, setVersion] = useState(0);
  const [sql, setSql] = useState<Record<string, string>>({});
  const [showTables, setShowTables] = useState(true);
  const [problem, setProblem] = useState("");

  async function refresh() {
    try {
      setConnections(await call<Connection[]>("databases.list", {}));
      setProblem("");
    } catch (error) {
      setProblem(problemText(error));
    }
  }

  useEffect(() => {
    host.storage.get<string>(LAST_CONNECTION).then(setChosen).then(refresh);
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  function choose(id: string) {
    setChosen(id);
    host.storage.set(LAST_CONNECTION, id);
  }

  // One failed refresh must not close what the user looks at.
  if (problem && !connections) return <Problem text={problem} />;
  if (!connections) return <Spinner label="Loading" />;
  const connection = connections.find(({ id }) => id === chosen) ?? connections[0];
  if (!connection) {
    return <EmptyState icon="database" title="No connections yet" description="Add one in Settings → Plugins → Database." />;
  }
  return (
    <Stack gap="sm">
      {problem && <Problem text={problem} />}
      <Row gap="sm" wrap>
        <Select
          value={connection.id}
          onChange={choose}
          options={connections.map(({ id, name, kind }) => ({ value: id, label: name, description: kind === "sqlite" ? "SQLite" : "PostgreSQL" }))}
        />
        {connection.access === "write" ? <Badge tone="warning">Writing is on</Badge> : <Badge tone="muted">Read only</Badge>}
        <Button size="sm" tone="ghost" icon="refresh" onClick={() => setVersion(version + 1)}>
          Refresh
        </Button>
        <Button size="sm" tone="ghost" icon="columns" onClick={() => setShowTables(!showTables)}>
          {showTables ? "Hide tables" : "Show tables"}
        </Button>
      </Row>
      <Database
        key={connection.id}
        connection={connection}
        version={version}
        showTables={showTables}
        sql={sql[connection.id] ?? ""}
        onSql={(text) => setSql((before) => ({ ...before, [connection.id]: text }))}
      />
    </Stack>
  );
}

interface DatabaseProps {
  connection: Connection;
  version: number;
  showTables: boolean;
  sql: string;
  onSql: (sql: string) => void;
}

function Database({ connection, version, showTables, sql, onSql }: DatabaseProps) {
  const [table, setTable] = useState<TableName | null>(null);
  const [tab, setTab] = useState("sql");
  const query = useQuery(connection);

  function select(next: TableName) {
    setTable(next);
    if (tab === "sql") setTab("data");
  }

  const tabs = [
    ...(table
      ? [
          { id: "data", label: table.name },
          { id: "structure", label: "Structure" },
        ]
      : []),
    { id: "sql", label: "SQL" },
  ];
  const open = table ? `${tableId(table)} ${version}` : undefined;
  const content = (
    <Tabs items={tabs} value={tab} onChange={setTab}>
      {tab === "data" && table && <Data key={open} connection={connection} table={table} />}
      {tab === "structure" && table && <Structure key={open} connection={connection} table={table} />}
      {tab === "sql" && <Sql connection={connection} query={query} text={sql} onText={onSql} />}
    </Tabs>
  );
  if (!showTables) return content;
  return (
    <Split initialRatio={0.3} minRatio={0.15}>
      <Tables key={version} connection={connection} selected={table} onSelect={select} />
      {content}
    </Split>
  );
}

export default definePanel(Panel);
