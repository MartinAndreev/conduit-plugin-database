// The tree of tables: schemas, the parts of the names of keys, and what a schema has besides tables.
import type { TreeNode } from "@conduit/plugin";
import { tableId, type SchemaObjects, type TableName } from "./backend.ts";

const ICONS: Record<string, TreeNode["icon"]> = {
  view: "eye",
  string: "file-text",
  hash: "braces",
  list: "list",
  set: "boxes",
  zset: "bar-chart",
  stream: "activity",
};

const NAMES: Record<string, { title: string; icon: TreeNode["icon"] }> = {
  enum: { title: "Enums", icon: "tag" },
  sequence: { title: "Sequences", icon: "hash" },
  function: { title: "Functions", icon: "code" },
  procedure: { title: "Procedures", icon: "code" },
  trigger: { title: "Triggers", icon: "zap" },
  event: { title: "Events", icon: "clock" },
};

const OBJECTS = "objects ";
export const schemaId = (schema: string) => `schema ${schema}`;
/** The schema whose objects a node has, or undefined for other nodes. */
export const objectsOf = (id: string) => (id.startsWith(OBJECTS) ? id.slice(OBJECTS.length) : undefined);

interface Options {
  separator?: string;
  /** Loaded objects by schema, or undefined when this kind of database has none. */
  objects?: Record<string, SchemaObjects>;
}

export function toTree(tables: TableName[], { separator, objects }: Options): TreeNode[] {
  const schemas = new Map<string, TableName[]>();
  for (const table of tables) schemas.set(table.schema, [...(schemas.get(table.schema) ?? []), table]);
  return [...schemas].map(([schema, inside]) => ({
    id: schemaId(schema),
    label: schema,
    icon: "folder",
    children: [...(separator ? byPrefix(inside, separator, 0) : inside.map((table) => leaf(table, table.name))), ...(objects ? [objectsNode(schema, objects[schema])] : [])],
  }));
}

const leaf = (table: TableName, label: string): TreeNode => ({ id: tableId(table), label, icon: ICONS[table.kind] ?? "table", badge: table.detail });

/** `user:1:name` is in `user`, in `1`. A part with one key only is not worth a click. */
function byPrefix(tables: TableName[], separator: string, start: number): TreeNode[] {
  const groups = new Map<string, TableName[]>();
  for (const table of tables) {
    const end = table.name.indexOf(separator, start);
    const prefix = end < 0 ? table.name : table.name.slice(0, end + separator.length);
    groups.set(prefix, [...(groups.get(prefix) ?? []), table]);
  }
  return [...groups].map(([prefix, inside]) => {
    if (inside.length === 1) return leaf(inside[0], inside[0].name.slice(start) || separator);
    return {
      id: `prefix ${JSON.stringify([inside[0].schema, prefix])}`,
      label: prefix.slice(start),
      icon: "folder" as const,
      badge: String(inside.length),
      children: byPrefix(inside, separator, prefix.length),
    };
  });
}

function objectsNode(schema: string, loaded?: SchemaObjects): TreeNode {
  const id = `${OBJECTS}${schema}`;
  const node = { id, label: "Other objects", icon: "layers" as const };
  if (!loaded) return { ...node, hasChildren: true };
  const kinds = [...new Set(loaded.objects.map((object) => object.kind))];
  const children: TreeNode[] = kinds.map((kind) => {
    const inside = loaded.objects.filter((object) => object.kind === kind);
    const { title, icon } = NAMES[kind] ?? { title: kind, icon: "box" };
    return {
      id: `${kind} ${schema}`,
      label: title,
      icon,
      badge: String(inside.length),
      children: inside.map(({ name, values }, index) => ({
        id: `${kind} ${schema} ${index}`,
        label: name,
        icon,
        children: values?.map((value, place) => ({ id: `${kind} ${schema} ${index} ${place}`, label: value })),
      })),
    };
  });
  if (!children.length) children.push({ id: `none ${schema}`, label: "Nothing" });
  if (loaded.more) children.push({ id: `more ${schema}`, label: "… and more" });
  return { ...node, children };
}
