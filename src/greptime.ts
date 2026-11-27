// A small client for GreptimeDB's HTTP API (the same endpoints the official dashboard uses):
//   POST /v1/sql?db=…                          sql=<statements>, form-encoded
//   GET  /v1/prometheus/api/v1/query_range      PromQL range queries
//   GET  /v1/prometheus/api/v1/label/__name__/values
//   GET  /health
// Auth is optional HTTP Basic; every /v1 request carries x-greptime-timezone.

export interface Connection {
  url: string;
  database: string;
  username: string;
  password: string;
  timezone: string;
}

export interface ColumnSchema {
  name: string;
  data_type: string;
}

/** One statement's result: rows of a query, or the rows a write touched. */
export type SqlOutput =
  | { kind: "records"; columns: ColumnSchema[]; rows: unknown[][]; total: number }
  | { kind: "affected"; affected: number };

export interface SqlResult {
  outputs: SqlOutput[];
  executionMs: number;
}

export interface PromSeries {
  metric: Record<string, string>;
  /** [unix seconds, value as string] */
  values: [number, string][];
}

export class GreptimeError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * Int64 values past 2^53 (ids, nanosecond timestamps) lose digits in JSON.parse, so long integers outside
 * strings are quoted first, as the official dashboard does with json-bigint's storeAsString.
 */
export function parseJsonKeepingBigInts(text: string): any {
  return JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|(?<![\w.+-])(-?\d{16,})(?![\d.eE])/g, (m, s, n) => s ?? `"${n}"`));
}

function base(c: Connection) {
  return c.url.replace(/\/+$/, "");
}

function headers(c: Connection, extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { "x-greptime-timezone": c.timezone, ...extra };
  if (c.username || c.password) h.Authorization = `Basic ${btoa(`${c.username}:${c.password}`)}`;
  return h;
}

async function request(c: Connection, path: string, init: RequestInit = {}): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${base(c)}${path}`, { ...init, headers: headers(c, (init.headers as Record<string, string>) ?? {}) });
  } catch (e) {
    throw new GreptimeError(`Cannot reach ${base(c)}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const text = await res.text();
  let body: any = undefined;
  if (text) {
    try {
      body = parseJsonKeepingBigInts(text);
    } catch {
      body = text;
    }
  }
  if (res.status === 401) throw new GreptimeError("Unauthorized: check the username and password in Settings", undefined, 401);
  if (body && typeof body === "object") {
    if (typeof body.code === "number" && body.code !== 0) throw new GreptimeError(body.error ?? `Error ${body.code}`, body.code, res.status);
    if (body.status === "error") throw new GreptimeError(body.error ?? "PromQL error", undefined, res.status);
  }
  if (!res.ok) throw new GreptimeError(typeof body === "string" && body ? body : `HTTP ${res.status}`, undefined, res.status);
  return body;
}

const quoteDb = (c: Connection, db?: string) => encodeURIComponent(db ?? c.database);

export async function sql(c: Connection, statements: string, db?: string): Promise<SqlResult> {
  const body = await request(c, `/v1/sql?db=${quoteDb(c, db)}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ sql: statements }).toString(),
  });
  const outputs: SqlOutput[] = (body?.output ?? []).map((o: any): SqlOutput => {
    if (o.records) {
      return {
        kind: "records",
        columns: o.records.schema?.column_schemas ?? [],
        rows: o.records.rows ?? [],
        total: o.records.total_rows ?? o.records.rows?.length ?? 0,
      };
    }
    return { kind: "affected", affected: o.affectedrows ?? 0 };
  });
  return { outputs, executionMs: body?.execution_time_ms ?? 0 };
}

/** The rows of the first result set, as objects keyed by column name. */
export async function sqlRows(c: Connection, statement: string, db?: string): Promise<Record<string, unknown>[]> {
  const r = await sql(c, statement, db);
  const out = r.outputs.find((o) => o.kind === "records");
  if (!out || out.kind !== "records") return [];
  return out.rows.map((row) => Object.fromEntries(out.columns.map((col, i) => [col.name, row[i]])));
}

export async function promRange(c: Connection, query: string, start: number, end: number, step: number): Promise<PromSeries[]> {
  const p = new URLSearchParams({ query, start: String(start), end: String(end), step: `${step}s`, db: c.database });
  const body = await request(c, `/v1/prometheus/api/v1/query_range?${p}`);
  return body?.data?.result ?? [];
}

const NUMERIC_COLUMN = /^(u?int\d*|tiny|small|big|float\d*|double|decimal.*)/i;

/**
 * What PromQL can select in the database. Prometheus' `__name__` values cover the metric engine's tables
 * only, but PromQL reads any table with a time index and a numeric field: a table of one field by its
 * name, one of several (InfluxDB line protocol makes those) by `table{__field__="f"}` per field.
 */
export async function metricNames(c: Connection): Promise<string[]> {
  const names = new Set<string>();
  const [prom, cols] = await Promise.allSettled([
    request(c, `/v1/prometheus/api/v1/label/__name__/values?db=${quoteDb(c)}`),
    sqlRows(
      c,
      `SELECT c.table_name, c.column_name, c.data_type FROM information_schema.columns c JOIN information_schema.tables t ` +
        `ON c.table_schema = t.table_schema AND c.table_name = t.table_name ` +
        `WHERE c.table_schema = '${escapeLiteral(c.database)}' AND c.semantic_type = 'FIELD' AND t.table_type = 'BASE TABLE' ` +
        `AND c.table_name <> 'greptime_physical_table'`,
    ),
  ]);
  if (prom.status === "fulfilled") for (const n of prom.value?.data ?? []) names.add(String(n));
  if (cols.status === "fulfilled") {
    const fields = new Map<string, string[]>();
    for (const r of cols.value) {
      if (!NUMERIC_COLUMN.test(String(r.data_type))) continue;
      const t = String(r.table_name);
      fields.set(t, [...(fields.get(t) ?? []), String(r.column_name)]);
    }
    for (const [t, fs] of fields) {
      if (fs.length === 1) names.add(t);
      else for (const f of fs) names.add(`${t}{__field__="${f}"}`);
    }
  }
  if (prom.status === "rejected" && cols.status === "rejected") throw prom.reason;
  return [...names];
}

export async function health(c: Connection): Promise<string> {
  await request(c, "/health");
  const rows = await sqlRows(c, "SELECT version() AS v");
  return String(rows[0]?.v ?? "");
}

export async function databases(c: Connection): Promise<string[]> {
  const rows = await sqlRows(c, "SHOW DATABASES");
  return rows.map((r) => String(Object.values(r)[0]));
}

export interface TableInfo {
  name: string;
  type: string;
  engine: string;
  rows?: number;
}

export async function tables(c: Connection, db: string): Promise<TableInfo[]> {
  const rows = await sqlRows(
    c,
    `SELECT table_name, table_type, engine, table_rows FROM information_schema.tables WHERE table_schema = '${escapeLiteral(db)}' ORDER BY table_name`,
    db,
  );
  return rows.map((r) => ({
    name: String(r.table_name),
    type: String(r.table_type ?? ""),
    engine: String(r.engine ?? ""),
    rows: r.table_rows == null ? undefined : Number(r.table_rows),
  }));
}

export interface ColumnInfo {
  name: string;
  type: string;
  key: string;
  nullable: string;
  default: string;
  semantic: string;
}

export async function describe(c: Connection, db: string, table: string): Promise<ColumnInfo[]> {
  const rows = await sqlRows(c, `DESC TABLE ${quoteIdent(table)}`, db);
  return rows.map((r) => ({
    name: String(r.Column ?? ""),
    type: String(r.Type ?? ""),
    key: String(r.Key ?? ""),
    nullable: String(r.Null ?? ""),
    default: String(r.Default ?? ""),
    semantic: String(r.Semantic_type ?? ""),
  }));
}

export const escapeLiteral = (s: string) => s.replace(/'/g, "''");
export const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Milliseconds per unit of a GreptimeDB timestamp type, or undefined when it is not one. */
export function timestampScale(dataType: string): number | undefined {
  switch (dataType) {
    case "TimestampSecond":
      return 1000;
    case "TimestampMillisecond":
      return 1;
    case "TimestampMicrosecond":
      return 1e-3;
    case "TimestampNanosecond":
      return 1e-6;
    case "Date":
      return 86_400_000;
  }
  return undefined;
}

const NUMERIC = /^(U?Int(8|16|32|64)|Float(32|64)|Decimal.*)$/;
export const isNumericType = (t: string) => NUMERIC.test(t);

/** A timestamp value as ms. Values may come as numbers, quoted big integers or strings. */
export function toMillis(v: unknown, scale: number): number {
  if (v == null) return NaN;
  if (typeof v === "number") return v * scale;
  const s = String(v);
  if (/^-?\d+$/.test(s)) {
    // Keep the precision of nanosecond integers: split off the low digits before scaling.
    if (scale < 1 && s.length > 15) {
      const digits = Math.round(-Math.log10(scale));
      return Number(s.slice(0, s.length - digits)) + Number(`0.${s.slice(s.length - digits)}`);
    }
    return Number(s) * scale;
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? NaN : t;
}
