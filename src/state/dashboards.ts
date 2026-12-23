import { signal } from "nsh";
import { EXAMPLE_DASHBOARD, parseDashboard } from "../lib/dashboard";
import { load, save } from "./store";

/** A saved dashboard: its HCL is the source of truth; the title and panel count are read from it. */
export interface SavedDashboard {
  key: string;
  hcl: string;
  updated: number;
  folder?: string;
}

export const dashboards = signal<SavedDashboard[]>([]);
/** What the Dashboards page shows: the list, a dashboard by key, its editor (null: a new one) or an import. */
export type DashboardMode = { kind: "list" } | { kind: "view"; key: string } | { kind: "edit"; key: string | null; notes?: string[] } | { kind: "import" };
export const dashboardMode = signal<DashboardMode>({ kind: "list" });

export const folders = signal<string[]>([]);
export const currentFolder = signal("");

export function createFolder(name: string): string | null {
  const part = name.trim();
  if (!part || /[\\/]/.test(part) || part === "." || part === "..") return null;
  const path = [currentFolder(), part].filter(Boolean).join("/");
  if (folders().includes(path)) return null;
  folders.update((paths) => [...paths, path].sort());
  save("dashboard-folders", folders());
  return path;
}

const newKey = () => Math.random().toString(36).slice(2, 10);

export async function loadDashboards() {
  const saved = await load<SavedDashboard[]>("dashboards");
  folders.set(await load<string[]>("dashboard-folders") ?? []);
  dashboards.set(saved ?? [{ key: "example", hcl: EXAMPLE_DASHBOARD, updated: Date.now() }]);
}

function persist() {
  save("dashboards", dashboards());
}

/** Saves a dashboard; without `folder`, one there already stays in its own and a new one goes to the folder open. */
export function saveDashboard(key: string | null, hcl: string, folder?: string): string {
  const k = key ?? newKey();
  const old = dashboards().find((d) => d.key === k);
  const entry = { key: k, hcl, folder: folder ?? (old ? (old.folder ?? "") : currentFolder()), updated: Date.now() };
  dashboards.update((ds) => (ds.some((d) => d.key === k) ? ds.map((d) => (d.key === k ? entry : d)) : [...ds, entry]));
  persist();
  return k;
}

export function deleteDashboard(key: string) {
  dashboards.update((ds) => ds.filter((d) => d.key !== key));
  persist();
}

export function summary(d: SavedDashboard) {
  const r = parseDashboard(d.hcl);
  const panels = r.dashboard?.rows.reduce((n, row) => n + row.panels.length, 0) ?? 0;
  return { title: r.dashboard?.title ?? "Untitled (has errors)", description: r.dashboard?.description, panels, tags: r.dashboard?.tags ?? [], ok: !r.errors.length };
}
