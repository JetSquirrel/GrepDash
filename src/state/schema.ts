import { effect, signal, untracked } from "nsh";
import { allColumns, errorMessage, tables, type TableInfo } from "../lib/greptime";
import { latest } from "../lib/latest";
import { connection, dbVersion } from "./connection";

export interface SchemaColumn {
  name: string;
  type: string;
  semantic: string;
}

/** The database's tables and columns, read once for the table list and the SQL editor's suggestions. */
export const schemaTables = signal<TableInfo[]>([]);
export const schemaColumns = signal<Map<string, SchemaColumn[]>>(new Map());
export const schemaLoading = signal(true);
export const schemaError = signal<string | null>(null);

const begin = latest();
let shown = "";

export async function loadSchema() {
  const current = begin();
  const c = connection();
  // Another server's or database's names must not be suggested while this one's are read, or when they can't be.
  const of = `${c.url}\n${c.username}\n${c.database}`;
  if (of !== shown) {
    schemaTables.set([]);
    schemaColumns.set(new Map());
    shown = of;
  }
  schemaLoading.set(true);
  schemaError.set(null);
  try {
    const [ts, cs] = await Promise.all([tables(c, c.database), allColumns(c, c.database)]);
    if (!current()) return;
    schemaTables.set(ts);
    schemaColumns.set(cs);
  } catch (e) {
    if (current()) schemaError.set(errorMessage(e));
  } finally {
    if (current()) schemaLoading.set(false);
  }
}

/** Keeps the schema the connection's while the calling component is shown. */
export function useSchema() {
  effect(() => {
    dbVersion();
    connection();
    untracked(() => void loadSchema());
  });
}
