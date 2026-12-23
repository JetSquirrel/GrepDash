import { signal } from "nsh";
import { load, save } from "./store";

/** A Logs search kept by name: its table, search, WHERE and time range. */
export interface SavedSearch {
  id: string;
  name: string;
  table: string;
  search: string;
  where: string;
  range: string;
}

export const savedSearches = signal<SavedSearch[]>([]);

export async function loadSavedSearches() {
  savedSearches.set((await load<SavedSearch[]>("savedSearches")) ?? []);
}

const same = (a: Omit<SavedSearch, "id" | "name">, b: Omit<SavedSearch, "id" | "name">) => a.table === b.table && a.search.trim() === b.search.trim() && a.where.trim() === b.where.trim();

/** The saved search that is this table, search and WHERE, whatever its range. */
export const findSaved = (s: Omit<SavedSearch, "id" | "name">) => savedSearches().find((x) => same(x, s));

/** Keeps a search under a name made of what it looks for; saving the same one again updates its range. */
export function saveSearch(s: Omit<SavedSearch, "id" | "name">): SavedSearch {
  const old = findSaved(s);
  const what = [s.search.trim(), s.where.trim()].filter(Boolean).join(" · ") || "all lines";
  const next: SavedSearch = { ...s, id: old?.id ?? Math.random().toString(36).slice(2, 10), name: `${s.table}: ${what}` };
  savedSearches.set([next, ...savedSearches().filter((x) => x.id !== next.id)].slice(0, 50));
  save("savedSearches", savedSearches());
  return next;
}

export function removeSearch(id: string) {
  savedSearches.set(savedSearches().filter((x) => x.id !== id));
  save("savedSearches", savedSearches());
}
