import { computed, signal, Storage } from "nsh";
import { load, save } from "./store";

/** One editor tab of the query page. */
export interface QueryTab {
  id: string;
  title: string;
  sql: string;
}

export interface HistoryEntry {
  sql: string;
  at: number;
  ms?: number;
  ok: boolean;
  database: string;
}

export const DEFAULT_SQL = `-- Ctrl+Enter runs the statement under the caret's script; Shift+Ctrl+Enter explains it.
SELECT table_name, table_type, engine, table_rows
FROM information_schema.tables
WHERE table_schema = 'public'
ORDER BY table_name;`;

const newId = () => Math.random().toString(36).slice(2, 10);

export const tabs = signal<QueryTab[]>([{ id: "t1", title: "Query 1", sql: DEFAULT_SQL }]);
export const activeTabId = signal("t1");
export const activeTab = computed(() => tabs().find((t) => t.id === activeTabId()) ?? tabs()[0]);
export const history = signal<HistoryEntry[]>([]);

const HISTORY_MAX = 100;
let persistTimer: number | undefined;

function persistTabs() {
  // Typing changes the SQL at every key: write once it rests.
  if (persistTimer !== undefined) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => save("tabs", { tabs: tabs(), active: activeTabId() }), 400);
}

export async function loadQueries() {
  const saved = await load<{ tabs: QueryTab[]; active: string }>("tabs");
  if (saved?.tabs?.length) {
    tabs.set(saved.tabs);
    activeTabId.set(saved.tabs.some((t) => t.id === saved.active) ? saved.active : saved.tabs[0].id);
  } else {
    // GrepDash 0.1 kept one query, as plain text.
    const sql = await Storage.getItem("grepdash.sql").catch(() => null);
    if (sql) tabs.set([{ id: "t1", title: "Query 1", sql }]);
  }
  history.set((await load<HistoryEntry[]>("history")) ?? []);
}

export function setTabSql(id: string, sql: string) {
  tabs.update((ts) => ts.map((t) => (t.id === id ? { ...t, sql } : t)));
  persistTabs();
}

export function newTab(sql = "", title?: string): QueryTab {
  const n = tabs().length + 1;
  const t = { id: newId(), title: title ?? `Query ${n}`, sql };
  tabs.update((ts) => [...ts, t]);
  activeTabId.set(t.id);
  persistTabs();
  return t;
}

export function closeTab(id: string) {
  const ts = tabs();
  if (ts.length <= 1) {
    tabs.set([{ ...ts[0], sql: "" }]);
  } else {
    const i = ts.findIndex((t) => t.id === id);
    const next = ts.filter((t) => t.id !== id);
    tabs.set(next);
    if (activeTabId() === id) activeTabId.set(next[Math.max(0, i - 1)].id);
  }
  persistTabs();
}

export function selectTab(id: string) {
  activeTabId.set(id);
  persistTabs();
}

export function addHistory(e: HistoryEntry) {
  const h = history().filter((x) => x.sql !== e.sql);
  history.set([e, ...h].slice(0, HISTORY_MAX));
  save("history", history());
}

export function clearHistory() {
  history.set([]);
  save("history", []);
}
