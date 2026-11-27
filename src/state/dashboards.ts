import { signal } from "nsh";
import { EXAMPLE_DASHBOARD, parseDashboard } from "../lib/dashboard";
import { load, save } from "./store";

/** A saved dashboard: its HCL is the source of truth; the title and panel count are read from it. */
export interface SavedDashboard {
  key: string;
  hcl: string;
  updated: number;
}

export const dashboards = signal<SavedDashboard[]>([]);
/** The dashboard open on the page, by key; null for the list. */
export const openDashboard = signal<string | null>(null);

const newKey = () => Math.random().toString(36).slice(2, 10);

export async function loadDashboards() {
  const saved = await load<SavedDashboard[]>("dashboards");
  dashboards.set(saved ?? [{ key: "example", hcl: EXAMPLE_DASHBOARD, updated: Date.now() }]);
}

function persist() {
  save("dashboards", dashboards());
}

export function saveDashboard(key: string | null, hcl: string): string {
  const k = key ?? newKey();
  const entry = { key: k, hcl, updated: Date.now() };
  dashboards.update((ds) => (ds.some((d) => d.key === k) ? ds.map((d) => (d.key === k ? entry : d)) : [...ds, entry]));
  persist();
  return k;
}

export function deleteDashboard(key: string) {
  dashboards.update((ds) => ds.filter((d) => d.key !== key));
  if (openDashboard() === key) openDashboard.set(null);
  persist();
}

export function summary(d: SavedDashboard) {
  const r = parseDashboard(d.hcl);
  const panels = r.dashboard?.rows.reduce((n, row) => n + row.panels.length, 0) ?? 0;
  return { title: r.dashboard?.title ?? "Untitled (has errors)", description: r.dashboard?.description, panels, tags: r.dashboard?.tags ?? [], ok: !r.errors.length };
}
