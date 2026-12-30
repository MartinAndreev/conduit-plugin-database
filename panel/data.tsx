import {
  Button,
  Callout,
  Card,
  Code,
  CodeEditor,
  Collapsible,
  Input,
  Row as Line,
  Spinner,
  Stack,
  Table,
  Text,
  host,
  useEffect,
  useRef,
  useState,
  type TableCell,
  type TableEdit,
  type TableSort,
} from "@conduit/plugin";
import { call, problemText, toPage, together, type Connection, type Field, type Kind, type Page, type RowsAnswer, type TableName } from "./backend.ts";
import { confirmText } from "./confirm.ts";
import {
  addRow,
  conflicts,
  count,
  EMPTY,
  isNew,
  keepMine,
  setDocument,
  setNewDocument,
  setNewValue,
  setValue,
  takeTheirs,
  toChanges,
  toggleRemoved,
  type Conflict,
  type Draft,
  type Row,
} from "./draft.ts";
import { gridOf, type OpenCell } from "./grid.ts";
import { Problem } from "./problem.tsx";

/** A panel takes up to 2 MB. Every cell needs a little more than its text. */
const MAX_CELLS = 15_000;
const MAX_CHARS = 600_000;

interface Props {
  connection: Connection;
  kind: Kind;
  table: TableName;
  /** Lives outside, so that changes stay when the user looks at something else. */
  draft: Draft;
  onDraft: (change: (before: Draft) => Draft) => void;
}

export function Data({ connection, kind, table, draft, onDraft }: Props) {
  const [page, setPage] = useState<Page | null>(null);
  /** How many rows are before the first one that is shown. */
  const [before, setBefore] = useState(0);
  const [sort, setSort] = useState<TableSort | undefined>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [open, setOpen] = useState<OpenCell | null>(null);
  const [document, setOpenDocument] = useState<{ id: string | null; text: string; old: string } | null>(null);
  const request = useRef<AbortController | null>(null);

  const target = { connection: connection.id, schema: table.schema, table: table.name };

  async function load({ after, order = sort }: { after?: Page; order?: TableSort } = {}) {
    if (request.current) return;
    const current = new AbortController();
    request.current = current;
    setLoading(true);
    setProblem("");
    try {
      const column = order && page?.fields[Number(order.column)]?.name;
      const answer = await call<RowsAnswer>(
        "tables.rows",
        { ...target, offset: after?.next ?? undefined, sort: column === undefined ? undefined : { column, direction: order?.direction } },
        current.signal,
      );
      const next = toPage(answer);
      const both = after && together(after, next);
      if (both && fits(both)) {
        setPage(both);
      } else {
        setPage(next);
        setBefore(after ? before + after.rows.length : 0);
        setSelected([]);
      }
      setSort(order);
    } catch (error) {
      if (!current.signal.aborted) setProblem(problemText(error));
    }
    request.current = null;
    setLoading(false);
  }

  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, []);

  const editable = connection.access === "write" && !!page && !page.why;
  const byId = new Map(page?.rows.map((row) => [row.id, row]));

  /** A long value is loaded only when its cell is opened. Until then the table does not let the user edit it. */
  async function openCell({ row: id, column }: TableCell) {
    const field = page?.fields[Number(column)];
    if (!field) return;
    const row = byId.get(id);
    const changed = isNew(id) ? draft.added.find((added) => added.id === id)?.set[field.name] : draft.rows[id]?.set[field.name];
    if (changed) return setOpen({ row: id, column, value: changed });
    if (!row?.cut.includes(field.name)) return;
    try {
      const { value } = await call<{ value: string }>("tables.cell", { ...target, key: row.key, column: field.name });
      setOpen({ row: id, column, value });
    } catch (error) {
      setProblem(problemText(error));
    }
  }

  function edit({ row: id, column, value, old }: TableEdit) {
    const field = page?.fields[Number(column)];
    if (!field) return;
    if (isNew(id)) return onDraft((now) => setNewValue(now, id, field, value));
    const row = byId.get(id);
    if (!row) return;
    // What the user saw and not what the page has by now: a change by somebody else must show up as a conflict. A column
    // that the document does not have is shown as an empty text.
    const seen = row.absent.includes(field.name) ? (row.values[field.name] ?? null) : old;
    onDraft((now) => setValue(now, row, field, value, seen));
  }

  function remove() {
    const rows = selected.flatMap((id) => byId.get(id) ?? []);
    onDraft((now) => toggleRemoved(now, rows, selected.filter(isNew), page?.fields ?? []));
    setSelected([]);
  }

  async function openDocument(id: string) {
    const added = draft.added.find((row) => row.id === id);
    if (added) return setOpenDocument({ id, text: added.document ?? "{\n  \n}", old: "" });
    const changed = draft.rows[id];
    if (changed?.document !== undefined) return setOpenDocument({ id, text: changed.document, old: changed.oldDocument ?? "" });
    try {
      const { value } = await call<{ value: string }>("tables.cell", { ...target, key: byId.get(id)?.key });
      setOpenDocument({ id, text: value, old: value });
    } catch (error) {
      setProblem(problemText(error));
    }
  }

  function keepDocument(text: string) {
    const { id, old } = document!;
    const row = id === null ? undefined : byId.get(id);
    onDraft((now) => (row ? setDocument(now, row, text, old) : id ? setNewDocument(now, id, text) : addRow(now, text)));
    setOpenDocument(null);
  }

  const chosenRow = selected.length === 1 ? selected[0] : undefined;
  const last = before + (page?.rows.length ?? 0);
  const canAdd = editable && !page?.fixed;
  return (
    <Stack gap="sm">
      {problem && <Problem text={problem} />}
      {connection.access === "write" && page?.why && <Callout>{page.why}</Callout>}
      {page?.expiry && (
        <Expiry
          left={draft.expiry ? draft.expiry.seconds : page.expiry.seconds}
          editable={editable}
          onChange={(seconds) => onDraft((now) => ({ ...now, expiry: { seconds, at: page.expiry!.at } }))}
        />
      )}
      <Line gap="sm" wrap>
        {page && page.rows.length > 0 && (
          <Text tone="muted" size="sm">
            {`Rows ${before + 1} to ${last}${page.more ? "" : ", the end"}`}
          </Text>
        )}
        {before > 0 && (
          <Button size="sm" disabled={loading} onClick={() => load()}>
            Back to the first
          </Button>
        )}
        {canAdd && page.fields.some((field) => field.editor) && (
          <Button size="sm" icon="plus" onClick={() => onDraft((now) => addRow(now))}>
            Add row
          </Button>
        )}
        {canAdd && kind.can.includes("documents") && (
          <Button size="sm" icon="braces" onClick={() => setOpenDocument({ id: null, text: "{\n  \n}", old: "" })}>
            Add as JSON
          </Button>
        )}
        {editable && kind.can.includes("documents") && (
          <Button size="sm" icon="pencil" disabled={!chosenRow || draft.rows[chosenRow]?.removed} onClick={() => openDocument(chosenRow!)}>
            Edit as JSON
          </Button>
        )}
        {editable && (
          <Button size="sm" icon="trash" disabled={!selected.length} onClick={remove}>
            {selected.length && selected.every((id) => draft.rows[id]?.removed) ? "Keep selected" : "Delete selected"}
          </Button>
        )}
        {loading && <Spinner label="Loading" />}
        {loading && (
          <Button size="sm" icon="square" onClick={() => request.current?.abort()}>
            Stop
          </Button>
        )}
      </Line>
      {editable && page && <Conflicts list={conflicts(draft, page.rows)} onDraft={onDraft} />}
      {document && <Document key={document.id ?? "new"} text={document.text} onKeep={keepDocument} onCancel={() => setOpenDocument(null)} />}
      {connection.access === "write" && (
        <Changes
          draft={draft}
          name={table.name}
          target={target}
          onDiscard={() => onDraft(() => EMPTY)}
          onSaved={() => {
            onDraft(() => EMPTY);
            load();
          }}
        />
      )}
      {page && (
        <Table
          key={before}
          {...gridOf(page, draft, { editable, sortable: kind.can.includes("sort"), open })}
          sort={sort}
          onSort={(order) => load({ order })}
          selection={editable ? "multiple" : "none"}
          selected={selected}
          onSelect={setSelected}
          onEditStart={openCell}
          onEdit={edit}
          hasMore={page.more}
          loading={loading}
          onLoadMore={() => load({ after: page })}
          height={560}
          empty="There is nothing here"
        />
      )}
      {page?.note && (
        <Text tone="muted" size="sm">
          {page.note}
        </Text>
      )}
      {editable && <NotEditable fields={page.fields} />}
    </Stack>
  );
}

function fits({ rows }: Page) {
  let cells = 0;
  let chars = 0;
  for (const row of rows) {
    for (const value of Object.values(row.values)) {
      cells++;
      chars += value?.length ?? 4;
    }
  }
  return cells <= MAX_CELLS && chars <= MAX_CHARS;
}

/** After a refresh, when somebody else changed what the user changed too. */
function Conflicts({ list, onDraft }: { list: Conflict[]; onDraft: Props["onDraft"] }) {
  if (!list.length) return null;
  const known = list.filter(({ now }) => now !== undefined);
  const short = (value: string | null | undefined) => (value === null ? "NULL" : value === undefined ? "another long text" : `“${value.slice(0, 60)}”`);
  return (
    <Callout tone="warning" title="Somebody else changed the same cells">
      <Stack gap="sm">
        {list.slice(0, 5).map(({ row, column, now }) => (
          <Text key={`${row.id} ${column}`} size="sm">{`${Object.values(row.key ?? {}).join(", ")}: ${column} is now ${short(now)}`}</Text>
        ))}
        {list.length > 5 && <Text size="sm">{`… and ${list.length - 5} more`}</Text>}
        <Line gap="sm">
          <Button size="sm" onClick={() => onDraft((now) => takeTheirs(now, list))}>
            Take their values
          </Button>
          {known.length > 0 && (
            <Button size="sm" onClick={() => onDraft((now) => keepMine(now, known))}>
              Keep my changes
            </Button>
          )}
        </Line>
      </Stack>
    </Callout>
  );
}

function NotEditable({ fields }: { fields: Field[] }) {
  const reasons = new Map<string, string[]>();
  for (const { name, why } of fields) if (why) reasons.set(why, [...(reasons.get(why) ?? []), name]);
  if (!reasons.size) return null;
  return (
    <Text tone="muted" size="sm">
      {[...reasons].map(([why, names]) => `${names.slice(0, 10).join(", ")}: ${why}.`).join(" ")}
    </Text>
  );
}

interface ChangesProps {
  draft: Draft;
  name: string;
  target: object;
  onDiscard: () => void;
  onSaved: () => void;
}

/** Says how many changes there are, and saves them after the user has seen what will run. */
function Changes({ draft, name, target, onDiscard, onSaved }: ChangesProps) {
  const [statements, setStatements] = useState<string[]>([]);
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const { all, text } = count(draft);

  // What was shown before does not fit the changes any more.
  useEffect(() => {
    setStatements([]);
    setProblem("");
  }, [draft]);

  async function save() {
    const changes = toChanges(draft);
    setSaving(true);
    setProblem("");
    try {
      const preview = await call<{ statements: string[]; note: string }>("changes.preview", { ...target, changes });
      setStatements(preview.statements);
      const { shown, hidden } = confirmText(preview.statements, preview.note);
      const agreed = await host.confirm({
        title: `Save ${all} ${all === 1 ? "change" : "changes"} in “${name}”?`,
        text: hidden ? `${shown}\n… and more. Choose Cancel to read all of it under “What will run”.` : shown,
        confirmLabel: "Save",
        danger: true,
      });
      if (agreed) {
        const { saved } = await call<{ saved: number }>("changes.save", { ...target, changes });
        host.toast({ text: `Saved changes: ${saved}`, tone: "success" });
        onSaved();
      }
    } catch (error) {
      setProblem(problemText(error));
    }
    setSaving(false);
  }

  async function discard() {
    if (await host.confirm({ title: `Discard ${all} ${all === 1 ? "change" : "changes"}?`, confirmLabel: "Discard", danger: true })) onDiscard();
  }

  if (!all) return null;
  return (
    <Card tone="muted">
      <Stack gap="sm">
        <Line gap="sm" wrap>
          <Text weight="medium">{`Not saved: ${text}`}</Text>
          <Button size="sm" tone="primary" icon="save" loading={saving} disabled={saving} onClick={save}>
            Save…
          </Button>
          <Button size="sm" tone="ghost" icon="undo" disabled={saving} onClick={discard}>
            Discard
          </Button>
        </Line>
        {problem && <Problem text={problem} />}
        {statements.length > 0 && (
          <Collapsible title="What will run">
            <Code block language="sql">
              {statements.join(";\n").slice(0, 100_000)}
            </Code>
          </Collapsible>
        )}
      </Stack>
    </Card>
  );
}

function Document({ text: start, onKeep, onCancel }: { text: string; onKeep: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(start);
  const [problem, setProblem] = useState("");

  function keep() {
    try {
      JSON.parse(text);
    } catch (error) {
      return setProblem(problemText(error));
    }
    onKeep(text);
  }

  return (
    <Card title="Document as Extended JSON" description='Types stay: 5 is an int, 5.0 a double, and {"$oid": "…"} an id.'>
      <Stack gap="sm">
        <CodeEditor language="json" height={280} value={text} onChange={setText} />
        {problem && <Problem text={problem} />}
        <Line gap="sm">
          <Button size="sm" tone="primary" onClick={keep}>
            Keep the change
          </Button>
          <Button size="sm" tone="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </Line>
      </Stack>
    </Card>
  );
}

function Expiry({ left, editable, onChange }: { left: string | null; editable: boolean; onChange: (seconds: string | null) => void }) {
  const [seconds, setSeconds] = useState("");
  const isNumber = /^[1-9]\d*$/.test(seconds);
  return (
    <Line gap="sm">
      <Text size="sm">{left === null ? "Never expires" : `Expires in ${left} seconds`}</Text>
      {editable && <Input type="number" value={seconds} onChange={setSeconds} placeholder="Seconds" />}
      {editable && (
        <Button size="sm" disabled={!isNumber} onClick={() => onChange(seconds)}>
          Set the time
        </Button>
      )}
      {editable && left !== null && (
        <Button size="sm" onClick={() => onChange(null)}>
          Never expire
        </Button>
      )}
    </Line>
  );
}
