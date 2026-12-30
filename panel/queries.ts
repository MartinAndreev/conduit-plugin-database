import { useEffect, useRef, useState } from "@conduit/plugin";
import { problemText, type Connection } from "./backend.ts";
import { keepHistory, keepSaved, keepTabs, loadQueries, MAX_TABS, NO_QUERIES, remember, withHistory, withSaved, type Queries } from "./saved.ts";

const KEEP_MS = 1000;

/** The query tabs, the history and the saved queries of a connection. */
export function useQueries(connection: Connection) {
  const [queries, setQueries] = useState<Queries | null>(null);
  const [problem, setProblem] = useState("");
  const latest = useRef(NO_QUERIES);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const report = (error: unknown) => setProblem(`Your queries could not be kept: ${problemText(error)}`);

  useEffect(() => {
    loadQueries(connection.id)
      .then((loaded) => {
        latest.current = loaded;
        setQueries(loaded);
      })
      .catch((error) => {
        report(error);
        setQueries(NO_QUERIES);
      });
    return () => {
      if (!timer.current) return;
      clearTimeout(timer.current);
      keepTabs(connection.id, latest.current).catch(() => {});
    };
  }, []);

  function change(next: Partial<Queries>) {
    latest.current = { ...latest.current, ...next };
    remember(connection.id, latest.current);
    setQueries(latest.current);
  }

  /** Typing changes the tabs all the time, so they are written once it is quiet. */
  function changeTabs(next: Partial<Queries>) {
    change(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      keepTabs(connection.id, latest.current).then(() => setProblem(""), report);
    }, KEEP_MS);
  }

  const active = () => latest.current.tabs.find((tab) => tab.id === latest.current.active)!;
  const changeActive = (next: { text?: string; name?: string }) =>
    changeTabs({ tabs: latest.current.tabs.map((tab) => (tab.id === latest.current.active ? { ...tab, ...next } : tab)) });

  return {
    queries,
    problem,
    write: (text: string) => changeActive({ text }),
    select: (id: string) => changeTabs({ active: id }),

    /** An empty tab is used again. */
    open(text = "", name?: string) {
      const { tabs } = latest.current;
      if (text && !active().text.trim()) return changeActive({ text, ...(name && { name }) });
      if (tabs.length >= MAX_TABS) return setProblem(`There can be ${MAX_TABS} queries open. Close one first.`);
      const id = String(Math.max(0, ...tabs.map((tab) => Number(tab.id))) + 1);
      changeTabs({ tabs: [...tabs, { id, name: name ?? `Query ${id}`, text }], active: id });
    },

    close(id: string) {
      const { tabs } = latest.current;
      const place = tabs.findIndex((tab) => tab.id === id);
      const left = tabs.filter((tab) => tab.id !== id);
      if (!left.length) return changeTabs({ tabs: NO_QUERIES.tabs, active: NO_QUERIES.active });
      changeTabs({ tabs: left, active: left[Math.min(place, left.length - 1)].id });
    },

    add(texts: string[]) {
      const history = withHistory(latest.current.history, texts, new Date().toISOString());
      change({ history });
      keepHistory(connection.id, history).catch(report);
    },

    clearHistory() {
      change({ history: [] });
      keepHistory(connection.id, []).catch(report);
    },

    save(name: string) {
      const saved = withSaved(latest.current.saved, name, active().text);
      if (!saved) return setProblem("There is no place for another saved query. Delete one first.");
      change({ saved });
      changeActive({ name });
      keepSaved(connection.id, saved).then(() => setProblem(""), report);
    },

    forget(name: string) {
      const saved = latest.current.saved.filter((query) => query.name !== name);
      change({ saved });
      keepSaved(connection.id, saved).catch(report);
    },
  };
}
