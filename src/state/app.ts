import { setColorScheme, signal } from "nsh";
import { load, save } from "./store";

export type Page = "dashboards" | "metrics" | "logs" | "traces" | "sessions" | "alerts" | "tasks" | "data" | "settings";

export const page = signal<Page>("dashboards");
/** The tab of the Data page: browse tables, SQL, write data, pipelines or flows. */
export type DataView = "browse" | "sql" | "write" | "pipelines" | "flows";
export const dataView = signal<DataView>("browse");

export type Theme = "system" | "light" | "dark";

export interface Prefs {
  theme: Theme;
  sidebarCollapsed: boolean;
  /** Rows the explorers' generated queries ask for. */
  previewLimit: number;
}

export const prefs = signal<Prefs>({ theme: "system", sidebarCollapsed: false, previewLimit: 100 });

export async function loadPrefs() {
  const saved = await load<Partial<Prefs>>("prefs");
  if (saved) prefs.set({ ...prefs(), ...saved });
  setColorScheme(prefs().theme);
}

export function setPrefs(p: Partial<Prefs>) {
  prefs.set({ ...prefs(), ...p });
  if (p.theme) setColorScheme(p.theme);
  save("prefs", prefs());
}

// ---------------------------------------------------------------- toasts

export type ToastKind = "info" | "success" | "error";
export interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  detail?: string;
}

export const toasts = signal<ToastItem[]>([]);
let toastId = 0;

export function toast(title: string, kind: ToastKind = "info", detail?: string) {
  const id = ++toastId;
  toasts.update((ts) => [...ts.slice(-3), { id, kind, title, detail }]);
  setTimeout(() => dismissToast(id), kind === "error" ? 8000 : 3500);
}

export function dismissToast(id: number) {
  toasts.update((ts) => ts.filter((t) => t.id !== id));
}

// ---------------------------------------------------------------- cross-page links

/** A request from another page to open something: the receiving page takes it once. */
export interface Intent {
  n: number;
  query?: { sql: string; run: boolean };
  trace?: string;
  logs?: { table: string; where: string };
  table?: string;
  pipeline?: string;
  flow?: string;
  /** A new alert to start with: its name and query. */
  alert?: { name: string; query: string };
}

export const intent = signal<Intent>({ n: 0 });

let intentN = 0;
export function openInQuery(sql: string, run = true) {
  intent.set({ n: ++intentN, query: { sql, run } });
  dataView.set("sql");
  page.set("data");
}
export function openTrace(traceId: string) {
  intent.set({ n: ++intentN, trace: traceId });
  page.set("traces");
}
export function openLogs(table: string, where: string) {
  intent.set({ n: ++intentN, logs: { table, where } });
  page.set("logs");
}
/** Opens a table in the table browser of the current connection and database. */
export function openTable(table: string) {
  intent.set({ n: ++intentN, table });
  dataView.set("browse");
  page.set("data");
}
/** Opens the Data page's Write tab with a pipeline already chosen. */
export function ingestWithPipeline(pipeline: string) {
  intent.set({ n: ++intentN, pipeline });
  dataView.set("write");
  page.set("data");
}
export function openFlow(flow: string) {
  intent.set({ n: ++intentN, flow });
  dataView.set("flows");
  page.set("data");
}

/** Opens the Alerts page on a new alert with this query. */
export function openNewAlert(name: string, query: string) {
  intent.set({ n: ++intentN, alert: { name, query } });
  page.set("alerts");
}

const taken = new Set<number>();
/** The intent for a page, once: a page calls it as it opens. */
export function takeIntent<K extends keyof Intent>(key: K): Intent[K] | undefined {
  const i = intent();
  if (!i.n || taken.has(i.n) || i[key] === undefined) return undefined;
  taken.add(i.n);
  return i[key];
}
