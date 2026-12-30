import {
  Button,
  Callout,
  CodeEditor,
  Input,
  Row,
  Select,
  Spinner,
  Stack,
  Table,
  Tabs,
  Text,
  host,
  useEffect,
  useRef,
  useState,
  type CodeSelection,
} from "@conduit/plugin";
import { call, problemText, toTable, type Connection, type Kind, type SchemaMap, type TableList } from "./backend.ts";
import { confirmText } from "./confirm.ts";
import { toCsv, toJson } from "./export.ts";
import { Problem } from "./problem.tsx";
import type { useQueries } from "./queries.ts";
import { MAX_AT_ONCE, type Run, type useRuns } from "./runs.ts";
import type { Queries } from "./saved.ts";
import { chosen, mayHoldSecret } from "./statements.ts";

/** Conduit takes up to this many suggestions. */
const MAX_NAMES = 5000;

interface Props {
  connection: Connection;
  kind: Kind;
  own: ReturnType<typeof useQueries>;
  runs: ReturnType<typeof useRuns>;
}

export function Query({ connection, kind, own, runs }: Props) {
  const { queries } = own;
  if (!queries) return <Spinner label="Loading" />;
  return <Editor connection={connection} kind={kind} own={own} runs={runs} queries={queries} />;
}

function Editor({ connection, kind, own, runs, queries }: Props & { queries: Queries }) {
  const names = useNames(connection, kind);
  const [view, setView] = useState("result");
  const place = useRef<CodeSelection>({ from: 0, to: 0 });
  const tab = queries.tabs.find(({ id }) => id === queries.active)!;
  const { text } = tab;
  const secret = mayHoldSecret(text);

  function select(id: string) {
    place.current = { from: 0, to: 0 };
    own.select(id);
  }

  async function run(more: { explain?: boolean } = {}, { from, to }: CodeSelection = place.current) {
    const texts = chosen(text, kind.language, from, to).map((piece) => piece.text);
    if (!texts.length || runs.running) return;
    if (texts.length > MAX_AT_ONCE) return host.toast({ text: `Select at most ${MAX_AT_ONCE} commands`, tone: "warning" });
    setView("result");
    if (!more.explain) own.add(texts);
    await runs.run("sql.read", texts, more);
  }

  async function change() {
    const texts = chosen(text, kind.language, place.current.from, place.current.to).map((piece) => piece.text);
    if (!texts.length) return;
    if (texts.length > MAX_AT_ONCE) return host.toast({ text: `Select at most ${MAX_AT_ONCE} commands`, tone: "warning" });
    const note = texts.length > 1 ? `${texts.length} commands. Each one is saved on its own, and an error stops the ones after it.` : "";
    const { shown, hidden } = confirmText(texts, note);
    const agreed = await host.confirm({
      title: `Change data in “${connection.name}”?`,
      text: hidden ? `${shown}\n… and more, which has no place here. Read it in the editor first.` : shown,
      confirmLabel: "Run and change",
      danger: true,
    });
    if (!agreed) return;
    setView("result");
    own.add(texts);
    await runs.run("sql.write", texts);
  }

  async function close() {
    const isSaved = queries.saved.some((query) => query.text === text) || queries.history.some((entry) => entry.text === text.trim());
    if (text.trim() && !isSaved && !(await host.confirm({ title: `Close “${tab.name}”?`, text: "Its text will be gone.", confirmLabel: "Close" }))) return;
    own.close(tab.id);
  }

  function open(next: string, name?: string) {
    place.current = { from: 0, to: 0 };
    own.open(next, name);
  }

  const disabled = !!runs.running || !text.trim();
  return (
    <Stack gap="sm">
      {own.problem && <Problem text={own.problem} />}
      <Tabs items={queries.tabs.map(({ id, name }) => ({ id, label: name }))} value={tab.id} onChange={select}>
        <CodeEditor
          key={tab.id}
          language={kind.language}
          height={200}
          value={text}
          onChange={own.write}
          onSelection={(next) => {
            place.current = next;
          }}
          onRun={(at) => run({}, at)}
          {...names}
        />
      </Tabs>
      <Row gap="sm" wrap>
        {runs.running ? (
          <Button size="sm" icon="square" onClick={runs.stop}>
            Stop
          </Button>
        ) : (
          <Button size="sm" tone="primary" icon="play" disabled={disabled} onClick={() => run()}>
            Run
          </Button>
        )}
        {kind.can.includes("explain") && (
          <Button size="sm" disabled={disabled} onClick={() => run({ explain: true })}>
            Explain
          </Button>
        )}
        {connection.access === "write" && (
          <Button size="sm" tone="danger" icon="pencil" disabled={disabled} onClick={change}>
            Run with changes…
          </Button>
        )}
        <Button size="sm" tone="ghost" icon="plus" onClick={() => open("")}>
          New query
        </Button>
        <Button size="sm" tone="ghost" icon="x" onClick={close}>
          Close
        </Button>
        {runs.running && <Spinner label={runs.running} />}
      </Row>
      <Text tone="muted" size="sm">
        {secret
          ? "This text may hold a password, so it is not kept when Conduit closes, and not in the history."
          : `Runs the selection, or the ${kind.language === "text" ? "line" : "command"} where the cursor is.${kind.example ? ` Example: ${kind.example}` : ""}`}
      </Text>
      <Tabs
        items={[
          { id: "result", label: "Result" },
          { id: "history", label: "History", badge: String(queries.history.length) },
          { id: "saved", label: "Saved", badge: String(queries.saved.length) },
        ]}
        value={view}
        onChange={setView}
      >
        {view === "result" && <Results runs={runs.runs} />}
        {view === "history" && <History history={queries.history} onOpen={open} onClear={own.clearHistory} />}
        {view === "saved" && <Saved saved={queries.saved} text={text} secret={secret} onOpen={open} onSave={own.save} onForget={own.forget} />}
      </Tabs>
    </Stack>
  );
}

/** What the editor suggests: tables with their columns, or only names when the database has no columns. */
function useNames(connection: Connection, kind: Kind) {
  const [names, setNames] = useState<{ schema?: Record<string, string[]>; completions?: { label: string; kind: "table" }[] }>({});

  useEffect(() => {
    const request = new AbortController();
    // Without the names the editor works too, and the tree of tables shows the same problem.
    loadNames(connection, kind, request.signal).then(setNames, () => {});
    return () => request.abort();
  }, []);

  return names;
}

async function loadNames(connection: Connection, kind: Kind, signal: AbortSignal) {
  if (!kind.can.includes("diagram")) {
    const { tables } = await call<TableList>("tables.list", { connection: connection.id }, signal);
    return { completions: tables.map(({ name }) => ({ label: name, kind: "table" as const })) };
  }
  const { tables } = await call<SchemaMap>("schemas.names", { connection: connection.id }, signal);
  const schema: Record<string, string[]> = {};
  for (const table of tables.slice(0, MAX_NAMES / 2)) {
    const columns = table.columns.map((column) => column.name);
    schema[`${table.schema}.${table.name}`] = columns;
    schema[table.name] ??= columns;
  }
  return { schema };
}

function Results({ runs }: { runs: Run[] }) {
  const [chosenRun, setChosenRun] = useState<string | null>(null);
  useEffect(() => setChosenRun(null), [runs]);
  if (!runs.length) return <Text tone="muted">Nothing has run yet</Text>;
  const index = Number(chosenRun ?? runs.length - 1);
  const run = runs[index] ?? runs[runs.length - 1];
  return (
    <Stack gap="sm">
      {runs.length > 1 && (
        <Select
          value={String(index)}
          onChange={setChosenRun}
          options={runs.map(({ text }, place) => ({ value: String(place), label: `${place + 1}. ${oneLine(text, 80)}` }))}
        />
      )}
      {"stopped" in run && (
        <Callout tone={run.method === "sql.write" ? "warning" : undefined}>
          {run.method === "sql.write" ? "Stopped. If the change had already started, it may have been saved: check." : "Stopped"}
        </Callout>
      )}
      {"problem" in run && <Problem text={run.problem} />}
      {"answer" in run && <Result key={index} {...run} />}
    </Stack>
  );
}

function Result({ answer, seconds }: Extract<Run, { answer: unknown }>) {
  const { columns, rows, changed, note } = answer;
  const done = changed === null || changed === undefined ? "Done" : `Done. Changed: ${changed}`;
  const summary = columns.length ? `Rows: ${rows.length}` : done;

  async function copy(text: string) {
    try {
      await host.clipboard.write(text);
      await host.toast({ text: note ? `Copied what is shown. ${note}` : `Copied rows: ${rows.length}`, tone: note ? "warning" : "success" });
    } catch (error) {
      await host.toast({ text: problemText(error), tone: "danger" });
    }
  }

  return (
    <Stack gap="sm">
      <Row gap="sm" wrap>
        <Text tone="muted" size="sm">
          {`${summary}. Time: ${seconds.toFixed(2)} s. ${note}`}
        </Text>
        {rows.length > 0 && (
          <Button size="sm" tone="ghost" icon="copy" onClick={() => copy(toCsv(answer))}>
            Copy as CSV
          </Button>
        )}
        {rows.length > 0 && (
          <Button size="sm" tone="ghost" icon="copy" onClick={() => copy(toJson(answer))}>
            Copy as JSON
          </Button>
        )}
      </Row>
      {columns.length > 0 && <Table {...toTable(answer)} empty="No rows" />}
    </Stack>
  );
}

const oneLine = (text: string, length: number) => {
  const line = text.replace(/\s+/g, " ");
  return line.length > length ? `${line.slice(0, length)}…` : line;
};

type Open = (text: string, name?: string) => void;

function History({ history, onOpen, onClear }: { history: Queries["history"]; onOpen: Open; onClear: () => void }) {
  if (!history.length) return <Text tone="muted">Nothing has run yet</Text>;
  return (
    <Stack gap="sm">
      <Row>
        <Button size="sm" tone="ghost" icon="trash" onClick={onClear}>
          Clear
        </Button>
      </Row>
      <Table
        columns={[
          { id: "text", header: "Command", mono: true },
          { id: "at", header: "Last run", width: 170 },
        ]}
        rows={history.map(({ text, at }, index) => ({ id: String(index), cells: { text: oneLine(text, 300), at: new Date(at).toLocaleString() } }))}
        onOpen={(id) => onOpen(history[Number(id)].text)}
      />
    </Stack>
  );
}

interface SavedProps {
  saved: Queries["saved"];
  text: string;
  secret: boolean;
  onOpen: Open;
  onSave: (name: string) => void;
  onForget: (name: string) => void;
}

function Saved({ saved, text, secret, onOpen, onSave, onForget }: SavedProps) {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const target = name.trim();
  const query = saved.find((candidate) => candidate.name === selected[0]);

  async function save() {
    if (!target || secret || !text.trim()) return;
    const isThere = saved.some((candidate) => candidate.name === target);
    if (isThere && !(await host.confirm({ title: `Replace the saved query “${target}”?`, confirmLabel: "Replace" }))) return;
    onSave(target);
    setName("");
  }

  async function forget() {
    if (query && (await host.confirm({ title: `Delete the saved query “${query.name}”?`, confirmLabel: "Delete", danger: true }))) onForget(query.name);
  }

  return (
    <Stack gap="sm">
      <Row gap="sm">
        <Input value={name} onChange={setName} onSubmit={save} placeholder="Name for the query above" />
        <Button size="sm" icon="save" disabled={!target || secret || !text.trim()} onClick={save}>
          Save
        </Button>
        <Button size="sm" disabled={!query} onClick={() => onOpen(query!.text, query!.name)}>
          Open
        </Button>
        <Button size="sm" tone="ghost" icon="trash" disabled={!query} onClick={forget}>
          Delete
        </Button>
      </Row>
      {saved.length > 0 && (
        <Table
          columns={[
            { id: "name", header: "Name" },
            { id: "text", header: "Command", mono: true },
          ]}
          rows={saved.map((entry) => ({ id: entry.name, cells: { name: entry.name, text: oneLine(entry.text, 300) } }))}
          selection="single"
          selected={query ? [query.name] : []}
          onSelect={setSelected}
          onOpen={(id) => {
            const entry = saved.find((candidate) => candidate.name === id)!;
            onOpen(entry.text, entry.name);
          }}
        />
      )}
    </Stack>
  );
}
