// What stays between sessions, for each connection. Results and passwords are never a part of it.
import { host } from "@conduit/plugin";
import { mayHoldSecret } from "./statements.ts";

export interface QueryTab {
  id: string;
  name: string;
  text: string;
}

export interface Queries {
  tabs: QueryTab[];
  active: string;
  history: { text: string; at: string }[];
  saved: { name: string; text: string }[];
}

const FIRST: QueryTab = { id: "1", name: "Query 1", text: "" };
export const NO_QUERIES: Queries = { tabs: [FIRST], active: "1", history: [], saved: [] };

export const MAX_TABS = 12;
const MAX_HISTORY = 100;
/** Conduit takes 256 KB a value and 5 MB in total, and a character can need 3 bytes. */
const MAX_CHARS = 60_000;
const MAX_CONNECTIONS = 9;

const RECENT = "recent";
const keysOf = (connection: string) => ({ tabs: `tabs ${connection}`, history: `history ${connection}`, saved: `saved ${connection}` });

/** What was open since the panel started, also the texts that are not kept. */
const opened = new Map<string, Queries>();
export const remember = (connection: string, queries: Queries) => opened.set(connection, queries);

export async function loadQueries(connection: string): Promise<Queries> {
  if (opened.has(connection)) return opened.get(connection)!;
  const keys = keysOf(connection);
  const [open, history, saved] = await Promise.all([
    host.storage.get<Pick<Queries, "tabs" | "active">>(keys.tabs),
    host.storage.get<Queries["history"]>(keys.history),
    host.storage.get<Queries["saved"]>(keys.saved),
  ]);
  const tabs = open?.tabs?.length ? open.tabs : [FIRST];
  return { tabs, active: tabs.some((tab) => tab.id === open?.active) ? open!.active : tabs[0].id, history: history ?? [], saved: saved ?? [] };
}

export async function keepTabs(connection: string, { tabs, active }: Queries) {
  const safe = tabs.map((tab) => (mayHoldSecret(tab.text) ? { ...tab, text: "" } : tab));
  await host.storage.set(keysOf(connection).tabs, { tabs: fitting(safe, (tab) => ({ ...tab, text: "" })), active });
  await forgetOld(connection);
}

export const keepHistory = (connection: string, history: Queries["history"]) => host.storage.set(keysOf(connection).history, history);
export const keepSaved = (connection: string, saved: Queries["saved"]) => host.storage.set(keysOf(connection).saved, saved);

/** The newest first, each text once. */
export function withHistory(history: Queries["history"], texts: string[], at: string): Queries["history"] {
  const added = texts.filter((text) => !mayHoldSecret(text)).map((text) => ({ text, at }));
  const all = [...added.reverse(), ...history.filter((entry) => !texts.includes(entry.text))];
  return fitting(all.slice(0, MAX_HISTORY));
}

/** Null when there is no place for another one. */
export function withSaved(saved: Queries["saved"], name: string, text: string): Queries["saved"] | null {
  const all = [...saved.filter((query) => query.name !== name), { name, text }].sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify(all).length <= MAX_CHARS ? all : null;
}

/** As many as fit, from the first on. The others go, or become what `shorter` makes of them. */
function fitting<T>(list: T[], shorter?: (item: T) => T): T[] {
  let left = MAX_CHARS;
  return list.flatMap((item) => {
    const size = JSON.stringify(item).length;
    if (size > left) return shorter ? [shorter(item)] : [];
    left -= size;
    return [item];
  });
}

/** Each connection can need 0.5 MB, so only the ones that were used last keep their queries. */
async function forgetOld(connection: string) {
  const before = (await host.storage.get<string[]>(RECENT)) ?? [];
  if (before[0] === connection) return;
  const recent = [connection, ...before.filter((id) => id !== connection)];
  for (const old of recent.slice(MAX_CONNECTIONS)) for (const key of Object.values(keysOf(old))) await host.storage.set(key, null);
  await host.storage.set(RECENT, recent.slice(0, MAX_CONNECTIONS));
}
