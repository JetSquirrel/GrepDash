// GreptimeDB's HTTP API, as the official dashboard uses it:
//   POST /v1/sql?db=…                                   sql=<statements> (form)
//   GET  /v1/prometheus/api/v1/{query_range,labels,label/<n>/values,series}
//   POST /v1/influxdb/write?db=…&precision=…            line protocol
//   POST /v1/events/logs?db&table&pipeline_name         logs through a pipeline
//   POST /v1/events/pipelines/<name>?db                 create a pipeline (YAML body)
//   DELETE /v1/events/pipelines/<name>?db&version
//   POST /v1/events/pipelines/dryrun?db                 try a pipeline on sample data
//   GET  /health
// Auth is optional HTTP Basic; every request carries x-greptime-timezone.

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

export interface Records {
  kind: "records";
  columns: ColumnSchema[];
  rows: unknown[][];
  total: number;
}
export type SqlOutput = Records | { kind: "affected"; affected: number };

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

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Int64 values past 2^53 (ids, nanosecond timestamps) lose digits in JSON.parse, so long integers outside
 * strings are quoted first, as the official dashboard does with json-bigint's storeAsString.
 */
export function parseJsonKeepingBigInts(text: string): any {
  return JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|(?<![\w.+-])(-?\d{16,})(?![\d.eE])/g, (_m, s, n) => s ?? `"${n}"`));
}

const base = (c: Connection) => c.url.trim().replace(/\/+$/, "");

function headers(c: Connection, extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { "x-greptime-timezone": c.timezone, ...extra };
  if (c.username || c.password) h.Authorization = `Basic ${btoa(`${c.username}:${c.password}`)}`;
  return h;
}

async function request(c: Connection, path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${base(c)}${path}`, { ...init, signal, headers: headers(c, (init.headers as Record<string, string>) ?? {}) });
  } catch (e) {
    if (signal?.aborted) throw new GreptimeError("Cancelled");
    throw new GreptimeError(`Cannot reach ${base(c)}: ${errorMessage(e)}`);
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
  if (body && typeof body === "object" && !Array.isArray(body)) {
    if (typeof body.code === "number" && body.code !== 0) throw new GreptimeError(body.error ?? `Error ${body.code}`, body.code, res.status);
    if (body.status === "error") throw new GreptimeError(body.error ?? "Query error", undefined, res.status);
    if (!res.ok && typeof body.error === "string") throw new GreptimeError(body.error, undefined, res.status);
  }
  if (!res.ok) throw new GreptimeError(typeof body === "string" && body ? body : `HTTP ${res.status}`, undefined, res.status);
  return body;
}

const enc = encodeURIComponent;
export const escapeLiteral = (s: string) => s.replace(/'/g, "''");
export const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

// ---------------------------------------------------------------- SQL

export async function sql(c: Connection, statements: string, opts: { db?: string; signal?: AbortSignal } = {}): Promise<SqlResult> {
  const body = await request(
    c,
    `/v1/sql?db=${enc(opts.db ?? c.database)}`,
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ sql: statements }).toString() },
    opts.signal,
  );
  const outputs: SqlOutput[] = (body?.output ?? []).map((o: any): SqlOutput => {
    if (o.records) {
      return { kind: "records", columns: o.records.schema?.column_schemas ?? [], rows: o.records.rows ?? [], total: o.records.total_rows ?? o.records.rows?.length ?? 0 };
    }
    return { kind: "affected", affected: o.affectedrows ?? 0 };
  });
  return { outputs, executionMs: body?.execution_time_ms ?? 0 };
}

/** The rows of the first result set, as objects keyed by column name. */
export async function sqlRows(c: Connection, statement: string, db?: string): Promise<Record<string, unknown>[]> {
  const r = await sql(c, statement, { db });
  const out = r.outputs.find((o): o is Records => o.kind === "records");
  if (!out) return [];
  return out.rows.map((row) => Object.fromEntries(out.columns.map((col, i) => [col.name, row[i]])));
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
  return rows.map((r) => ({ name: String(r.table_name), type: String(r.table_type ?? ""), engine: String(r.engine ?? ""), rows: r.table_rows == null ? undefined : Number(r.table_rows) }));
}

export interface ColumnInfo {
  name: string;
  type: string;
  key: string;
  nullable: string;
  default: string;
  /** TIMESTAMP, TAG or FIELD. */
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
    semantic: String(r["Semantic Type"] ?? r.Semantic_type ?? ""),
  }));
}

/** Every column of every table of a database, for the schema explorer: one query, not one per table. */
export async function allColumns(c: Connection, db: string): Promise<Map<string, { name: string; type: string; semantic: string }[]>> {
  const rows = await sqlRows(
    c,
    `SELECT table_name, column_name, data_type, semantic_type FROM information_schema.columns WHERE table_schema = '${escapeLiteral(db)}' ORDER BY table_name, ordinal_position`,
    db,
  );
  const out = new Map<string, { name: string; type: string; semantic: string }[]>();
  for (const r of rows) {
    const t = String(r.table_name);
    if (!out.has(t)) out.set(t, []);
    out.get(t)!.push({ name: String(r.column_name), type: String(r.data_type), semantic: String(r.semantic_type ?? "") });
  }
  return out;
}

export async function showCreate(c: Connection, db: string, table: string): Promise<string> {
  const rows = await sqlRows(c, `SHOW CREATE TABLE ${quoteIdent(table)}`, db);
  const r = rows[0] ?? {};
  return String(r["Create Table"] ?? Object.values(r)[1] ?? "");
}

// ---------------------------------------------------------------- PromQL

export async function promRange(c: Connection, query: string, start: number, end: number, step: number, signal?: AbortSignal): Promise<PromSeries[]> {
  const p = new URLSearchParams({ query, start: String(start), end: String(end), step: `${step}s`, db: c.database });
  const body = await request(c, `/v1/prometheus/api/v1/query_range?${p}`, {}, signal);
  return body?.data?.result ?? [];
}

export async function promLabels(c: Connection, match: string, start: number, end: number): Promise<string[]> {
  const p = new URLSearchParams({ db: c.database, start: String(start), end: String(end) });
  p.append("match[]", match);
  const body = await request(c, `/v1/prometheus/api/v1/labels?${p}`);
  return (body?.data ?? []).filter((l: string) => l !== "__name__" && l !== "__field__");
}

export async function promLabelValues(c: Connection, label: string, match: string, start: number, end: number): Promise<string[]> {
  const p = new URLSearchParams({ db: c.database, start: String(start), end: String(end) });
  p.append("match[]", match);
  const body = await request(c, `/v1/prometheus/api/v1/label/${enc(label)}/values?${p}`);
  return body?.data ?? [];
}

const NUMERIC_COLUMN = /^(u?int\d*|tinyint|smallint|bigint|int( unsigned)?|bigint unsigned|float\d*|double|decimal.*)/i;

/**
 * What PromQL can select in the database. Prometheus' `__name__` values cover the metric engine's tables
 * only, but PromQL reads any table with a time index and a numeric field: a table of one field by its
 * name, one of several (InfluxDB line protocol makes those) by `table{__field__="f"}` per field.
 */
export async function metricNames(c: Connection): Promise<string[]> {
  const names = new Set<string>();
  const [prom, cols] = await Promise.allSettled([
    request(c, `/v1/prometheus/api/v1/label/__name__/values?db=${enc(c.database)}`),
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
      if (t.startsWith("opentelemetry_traces")) continue;
      fields.set(t, [...(fields.get(t) ?? []), String(r.column_name)]);
    }
    for (const [t, fs] of fields) {
      if (fs.length === 1) names.add(t);
      else for (const f of fs) names.add(`${t}{__field__="${f}"}`);
    }
  }
  if (prom.status === "rejected" && cols.status === "rejected") throw prom.reason;
  return [...names].sort();
}

// ---------------------------------------------------------------- ingest

export type Precision = "ns" | "us" | "ms" | "s";

export async function influxWrite(c: Connection, lines: string, precision: Precision): Promise<void> {
  await request(c, `/v1/influxdb/write?db=${enc(c.database)}&precision=${precision}`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: lines });
}

export async function ingestLogs(c: Connection, table: string, pipeline: string, body: string, contentType: string): Promise<number> {
  const r = await request(
    c,
    `/v1/events/logs?db=${enc(c.database)}&table=${enc(table)}&pipeline_name=${enc(pipeline)}`,
    { method: "POST", headers: { "Content-Type": contentType }, body },
  );
  return Number(r?.output?.[0]?.affectedrows ?? 0);
}

// ---------------------------------------------------------------- pipelines

export interface Pipeline {
  name: string;
  /** The version string the server takes back when deleting (its creation time). */
  version: string;
  createdMs: number;
  content?: string;
}

/** The built-in pipelines every GreptimeDB has. */
export const BUILTIN_PIPELINES = ["greptime_identity", "greptime_trace_v1"];

/** The version format the pipelines API names a version by: UTC, nanoseconds. */
export function pipelineVersion(createdAt: unknown): string {
  const s = String(createdAt);
  const ns = /^\d+$/.test(s) ? BigInt(s) : BigInt(Date.parse(s)) * 1_000_000n;
  const ms = Number(ns / 1_000_000n);
  const d = new Date(ms).toISOString().replace("T", " ").slice(0, 19);
  return `${d}.${String(ns % 1_000_000_000n).padStart(9, "0")}`;
}

export async function listPipelines(c: Connection): Promise<Pipeline[]> {
  // GreptimeDB creates the metadata table when the first custom pipeline is saved.
  const metadata = await sqlRows(c, `SELECT table_name FROM information_schema.tables WHERE table_schema = 'greptime_private' AND table_name = 'pipelines'`);
  if (!metadata.length) return [];
  const rows = await sqlRows(c, `SELECT name, max(created_at) AS created_at FROM greptime_private.pipelines GROUP BY name ORDER BY created_at DESC`);
  return rows.map((r) => ({ name: String(r.name), version: pipelineVersion(r.created_at), createdMs: toMillis(r.created_at, 1e-6) }));
}

export async function getPipeline(c: Connection, name: string): Promise<Pipeline> {
  const rows = await sqlRows(
    c,
    `SELECT name, created_at, pipeline FROM greptime_private.pipelines WHERE name = '${escapeLiteral(name)}' ORDER BY created_at DESC LIMIT 1`,
  );
  const r = rows[0];
  if (!r) throw new GreptimeError(`No pipeline ${name}`);
  return { name: String(r.name), version: pipelineVersion(r.created_at), createdMs: toMillis(r.created_at, 1e-6), content: String(r.pipeline ?? "") };
}

export async function savePipeline(c: Connection, name: string, yaml: string): Promise<void> {
  await request(c, `/v1/events/pipelines/${enc(name)}?db=${enc(c.database)}`, { method: "POST", headers: { "Content-Type": "application/x-yaml" }, body: yaml });
}

export async function deletePipeline(c: Connection, name: string, version: string): Promise<void> {
  await request(c, `/v1/events/pipelines/${enc(name)}?db=${enc(c.database)}&version=${enc(version)}`, { method: "DELETE" });
}

export interface DryRunColumn {
  name: string;
  data_type: string;
  column_type: string;
}
export interface DryRunResult {
  schema: DryRunColumn[];
  rows: unknown[][];
}

/** Runs a pipeline's YAML over sample data (JSON or NDJSON text) without writing anything. */
export async function dryRunPipeline(c: Connection, yaml: string, data: string, dataType = "application/json"): Promise<DryRunResult> {
  const r = await request(c, `/v1/events/pipelines/dryrun?db=${enc(c.database)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pipeline: yaml, data, data_type: dataType }),
  });
  const first = Array.isArray(r) ? r[0] : r;
  return {
    schema: first?.schema ?? [],
    rows: (first?.rows ?? []).map((row: { value: unknown }[]) => row.map((cell) => cell?.value ?? null)),
  };
}

// ---------------------------------------------------------------- flows

export interface FlowInfo {
  name: string;
  definition: string;
  sink: string;
  sources: string;
  comment: string;
  expireAfter?: number;
  created?: number;
  lastRun?: number;
}

export async function listFlows(c: Connection): Promise<FlowInfo[]> {
  const rows = await sqlRows(
    c,
    `SELECT flow_name, flow_definition, sink_table_name, source_table_names, comment, expire_after, created_time, last_execution_time FROM information_schema.flows WHERE table_catalog = 'greptime' ORDER BY flow_name`,
  );
  return rows.map((r) => ({
    name: String(r.flow_name),
    definition: String(r.flow_definition ?? ""),
    sink: String(r.sink_table_name ?? ""),
    sources: String(r.source_table_names ?? ""),
    comment: String(r.comment ?? ""),
    expireAfter: r.expire_after == null ? undefined : Number(r.expire_after),
    created: r.created_time == null ? undefined : toMillis(r.created_time, 1),
    lastRun: r.last_execution_time == null ? undefined : toMillis(r.last_execution_time, 1),
  }));
}

// ---------------------------------------------------------------- types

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
  const t = Date.parse(s.replace(" ", "T").replace(/\+0000$/, "Z"));
  return Number.isNaN(t) ? NaN : t;
}
