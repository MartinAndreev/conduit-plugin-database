import { Badge, Button, EmptyState, Row, Select, Spinner, Split, Stack, Tabs, definePanel, host, useEffect, useState } from "@conduit/plugin";
import { call, problemText, tableId, type Connection, type Kind, type TableName } from "./panel/backend.ts";
import { Data } from "./panel/data.tsx";
import { Schema } from "./panel/diagram.tsx";
import { count, EMPTY, type Draft } from "./panel/draft.ts";
import { Problem } from "./panel/problem.tsx";
import { useQueries } from "./panel/queries.ts";
import { Query } from "./panel/query.tsx";
import { useRuns } from "./panel/runs.ts";
import { Structure } from "./panel/structure.tsx";
import { Tables } from "./panel/tables.tsx";

const LAST_CONNECTION = "connection";
/** The user can add a connection or turn writing on in Settings at any time, and nothing tells the panel. */
const REFRESH_MS = 5000;

type Drafts = Record<string, Draft>;
type OnDraft = (id: string, change: (before: Draft) => Draft) => void;

function Panel() {
  const [kinds, setKinds] = useState<Record<string, Kind> | null>(null);
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  /** Goes up with every click on Refresh, and loads the tables and the open table again. */
  const [version, setVersion] = useState(0);
  /** Changes that are not saved, for every table of every connection. */
  const [drafts, setDrafts] = useState<Drafts>({});
  const [showTables, setShowTables] = useState(true);
  const [problem, setProblem] = useState("");

  async function refresh() {
    try {
      setKinds((await call<Record<string, Kind>>("databases.kinds", {})) ?? null);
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

  const changeDraft: OnDraft = (id, change) => setDrafts((before) => ({ ...before, [id]: change(before[id] ?? EMPTY) }));

  // One failed refresh must not close what the user looks at.
  if (problem && !connections) return <Problem text={problem} />;
  if (!connections || !kinds) return <Spinner label="Loading" />;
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
          options={connections.map(({ id, name, kind }) => ({ value: id, label: name, description: kinds[kind].label }))}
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
        kind={kinds[connection.kind]}
        version={version}
        showTables={showTables}
        drafts={drafts}
        onDraft={changeDraft}
      />
    </Stack>
  );
}

interface DatabaseProps {
  connection: Connection;
  kind: Kind;
  version: number;
  showTables: boolean;
  drafts: Drafts;
  onDraft: OnDraft;
}

function Database({ connection, kind, version, showTables, drafts, onDraft }: DatabaseProps) {
  const [table, setTable] = useState<TableName | null>(null);
  const [tab, setTab] = useState("query");
  const queries = useQueries(connection);
  const runs = useRuns(connection);

  function select(next: TableName) {
    setTable(next);
    if (!["data", "structure"].includes(tab)) setTab("data");
  }

  /** From a foreign key or the diagram, where only the name is known. */
  function open({ schema, name }: { schema: string; name: string }) {
    setTable({ schema, name, kind: "table" });
    setTab("data");
  }

  const id = table ? tableId(table) : "";
  const draftId = `${connection.id} ${id}`;
  const draft = drafts[draftId] ?? EMPTY;
  const changes = count(draft).all;
  const tabs = [
    ...(table
      ? [
          { id: "data", label: table.name, badge: changes ? String(changes) : undefined },
          { id: "structure", label: "Structure" },
        ]
      : []),
    { id: "query", label: "Query" },
    ...(kind.can.includes("diagram") ? [{ id: "diagram", label: "Diagram" }] : []),
  ];
  const key = `${id} ${version}`;
  const content = (
    <Tabs items={tabs} value={tab} onChange={setTab}>
      {tab === "data" && table && (
        <Data key={key} connection={connection} kind={kind} table={table} draft={draft} onDraft={(change) => onDraft(draftId, change)} />
      )}
      {tab === "structure" && table && <Structure key={key} connection={connection} table={table} onOpen={open} />}
      {tab === "query" && <Query key={version} connection={connection} kind={kind} own={queries} runs={runs} />}
      {tab === "diagram" && <Schema key={version} connection={connection} table={table} onOpen={open} />}
    </Tabs>
  );
  if (!showTables) return content;
  return (
    <Split initialRatio={0.3} minRatio={0.15}>
      <Tables key={version} connection={connection} kind={kind} selected={table} onSelect={select} />
      {content}
    </Split>
  );
}

export default definePanel(Panel);
