import { Storage, signal } from "nsh";

export type Page = "query" | "metrics" | "logs" | "tables" | "settings";

export const page = signal<Page>("query");

export const DEFAULT_SQL = "SELECT * FROM information_schema.tables\nWHERE table_schema = 'public'\nLIMIT 100;";

/** The SQL in the query editor: other pages set it to open a table there. Kept on the device as it runs. */
export const querySql = signal(DEFAULT_SQL);
/** Bumped when another page asks the query page to run its SQL. */
export const runRequest = signal(0);

const SQL_KEY = "grepdash.sql";

export async function loadQuery() {
  try {
    const saved = await Storage.getItem(SQL_KEY);
    if (saved) querySql.set(saved);
  } catch {
    // Keep the default.
  }
}

export function saveQuery(sql: string) {
  Storage.setItem(SQL_KEY, sql).catch(() => {});
}

export function openInQuery(sql: string, run = true) {
  querySql.set(sql);
  page.set("query");
  if (run) runRequest.update((n) => n + 1);
}
