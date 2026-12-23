// Data Tools tasks: a draft is an ordered list of steps, and each step is a module with settings.
// The module definitions here (defaults, the fields a step needs and provides, validation) are the one
// place that behavior lives: the task templates and the step editor both read them, and so can an MCP
// client, because a draft is plain JSON with an id and a revision.

import { escapeLiteral, quoteIdent } from "./greptime";
import { ExactInteger, parseImportJson, stringifyImportJson } from "./importJson";

export type TaskId = "import-logs" | "aggregate" | "browse" | "anomalies" | "search-logs" | "retention";
export type AnomalyMethod = "zscore" | "mad" | "iqr";

export type FieldType = "string" | "int64" | "float64" | "boolean" | "json";
export type TimeFormat = "rfc3339" | "epoch_s" | "epoch_ms" | "epoch_us" | "epoch_ns";
export type Role = "tag" | "field";
export type AggFn = "avg" | "min" | "max" | "sum" | "count";
export type FilterOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "contains" | "is null" | "is not null";

export interface MappedField {
  from: string;
  to: string;
  type: FieldType;
  role: Role;
  keep: boolean;
}

export interface Condition {
  id: string;
  column: string;
  op: FilterOp;
  value: string;
}

/** Each module's settings, by module kind. */
export interface Settings {
  // Import JSON logs
  source: { format: "ndjson" | "json"; text: string };
  mapping: { fields: MappedField[] };
  timestamp: { field: string; format: TimeFormat };
  target: { table: string; pipeline: string };
  // Aggregate over time
  source_table: { table: string };
  time_column: { column: string };
  window: { interval: string; lookback: string };
  /** `picked` once the user has chosen; until then the table's tags are used. */
  group_by: { columns: string[]; picked?: boolean };
  aggregate: { fn: AggFn; column: string };
  result_table: { table: string; flow: string };
  // Browse a table
  table: { table: string };
  columns: { columns: string[] };
  filter: { conditions: Condition[] };
  limit: { rows: number };
  // Find anomalies and Search logs
  range: { lookback: string };
  /** `rows`: earlier rows each score compares with; 0 means every earlier row in the range. */
  score: { column: string; method: AnomalyMethod; k: number; threshold: number; rows: number };
  search: { column: string; terms: string; match: "term" | "contains"; caseSensitive: boolean };
  // Set data retention
  retention_scope: { scope: "table" | "database"; table: string };
  /** A duration such as 30d, `forever`, or "" to unset (a table then follows its database). */
  ttl: { ttl: string };
}

export type ModuleKind = keyof Settings;

export type Step<K extends ModuleKind = ModuleKind> = { [P in K]: { id: string; module: P; settings: Settings[P] } }[K];

/** Where a draft runs: the connection profile (credentials stay with it) and the database. */
export interface ConnectionRef {
  profile: string;
  database: string;
  /** The server's address, in a draft an assistant made: it does not know GrepDash's profiles. */
  url?: string;
}

export interface Draft {
  id: string;
  /** Bumped on every change, so a stale copy can be detected before saving. */
  revision: number;
  /** Last successfully written revision of an import. */
  lastWrittenRevision?: number;
  task: TaskId;
  steps: Step[];
  connection: ConnectionRef;
}

/** A field as it flows between steps. */
export interface Field {
  name: string;
  /** A SQL data type for table columns; a FieldType or "time" for records. */
  type: string;
  semantic?: "TIMESTAMP" | "TAG" | "FIELD";
}

/** A problem with a draft. `record` is the 0-based index of a failing sample record. */
export interface Issue {
  step: string;
  message: string;
  field?: string;
  record?: number;
  value?: string;
}

export interface Context {
  /** A table's columns, or undefined while they are not known (nothing is reported missing then). */
  columns(table: string): Field[] | undefined;
  /** Tables in the database, or undefined while loading. */
  tables(): string[] | undefined;
}

export const EMPTY_CONTEXT: Context = { columns: () => undefined, tables: () => undefined };

export interface ModuleDef<K extends ModuleKind = ModuleKind> {
  kind: K;
  /** The tasks that use this module: a table or a time column means the same in each. */
  tasks: TaskId[];
  title: string;
  /** What the module does, for the step list and the insert menu. */
  description: string;
  icon: string;
  /** A step that must come first or last in its task. */
  position?: "first" | "last";
  /** A template's steps that cannot be removed. */
  required?: boolean;
  defaults(): Settings[K];
  summary(s: Settings[K]): string;
  /** Field names the step reads from earlier steps. */
  needs(s: Settings[K]): string[];
  /** The fields after this step, given those before it. */
  provides(s: Settings[K], upstream: Field[], ctx: Context): Field[];
  /** Problems with the settings themselves. */
  check(s: Settings[K], upstream: Field[], ctx: Context): Omit<Issue, "step">[];
  /** Settings fitted to new upstream fields: a column that no longer exists is replaced by a likely one. */
  adapt?(s: Settings[K], upstream: Field[], ctx: Context): Settings[K];
}

const NAME = /^[A-Za-z_][\w-]*$/;
const IDENT = /^[A-Za-z_][\w]*$/;
const NUMERIC_SQL = /^(u?int\d*|tinyint|smallint|bigint|int( unsigned)?|bigint unsigned|float\d*|double|decimal.*|real)/i;
export const isNumericSql = (t: string) => NUMERIC_SQL.test(t) || /^(U?Int(8|16|32|64)|Float(32|64)|Decimal.*)$/.test(t);

const has = (fs: Field[], name: string) => fs.some((f) => f.name === name);
const timeField = (fs: Field[]) => fs.find((f) => f.semantic === "TIMESTAMP");

// ---------------------------------------------------------------- records (Import JSON logs)

export interface ParsedRecords {
  records: Record<string, unknown>[];
  /** Records that are not JSON objects, by index. */
  errors: { record: number; message: string }[];
}

/** Records from NDJSON (one object per line) or a JSON array. A record is numbered from 0, blank lines skipped. */
export function parseRecords(text: string, format: "ndjson" | "json"): ParsedRecords {
  const records: Record<string, unknown>[] = [];
  const errors: ParsedRecords["errors"] = [];
  const t = text.trim();
  if (!t) return { records, errors };
  if (format === "json") {
    let v: unknown;
    try {
      v = parseImportJson(t);
    } catch (e) {
      return { records, errors: [{ record: 0, message: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` }] };
    }
    const list = Array.isArray(v) ? v : [v];
    list.forEach((r, i) => (isObject(r) ? records.push(r) : (records.push({}), errors.push({ record: i, message: "Not a JSON object" }))));
    return { records, errors };
  }
  const lines = t.split("\n").filter((l) => l.trim());
  lines.forEach((line, i) => {
    try {
      const v = parseImportJson(line);
      if (isObject(v)) records.push(v);
      else (records.push({}), errors.push({ record: i, message: "Not a JSON object" }));
    } catch {
      records.push({});
      errors.push({ record: i, message: "Not valid JSON" });
    }
  });
  return { records, errors };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof ExactInteger);

/** The source text with one record's field set to a new value: how a failing value is corrected in place. */
export function setRecordField(text: string, format: "ndjson" | "json", record: number, field: string, value: unknown): string {
  if (format === "json") {
    const v = parseImportJson(text.trim());
    const list = Array.isArray(v) ? v : [v];
    list[record] = { ...(list[record] as object), [field]: value };
    return Array.isArray(v) ? "[\n" + list.map((r) => "  " + stringifyImportJson(r)).join(",\n") + "\n]" : stringifyImportJson(list[0]);
  }
  let i = -1;
  return text
    .split("\n")
    .map((line) => {
      if (!line.trim()) return line;
      i++;
      if (i !== record) return line;
      return stringifyImportJson({ ...(parseImportJson(line) as object), [field]: value });
    })
    .join("\n");
}

export function inferType(v: unknown): FieldType {
  if (typeof v === "boolean") return "boolean";
  if (v instanceof ExactInteger) return "int64";
  if (typeof v === "number") return Number.isInteger(v) ? "int64" : "float64";
  if (v && typeof v === "object") return "json";
  return "string";
}

function recordFields(records: Record<string, unknown>[]): Field[] {
  const out = new Map<string, Field>();
  for (const r of records) for (const [k, v] of Object.entries(r)) if (!out.has(k) || (out.get(k)!.type === "string" && v == null)) out.set(k, { name: k, type: v == null ? "string" : inferType(v) });
  return [...out.values()];
}

/** A value cast to a field type, or an error message. Nulls stay null. */
export function castValue(v: unknown, type: FieldType | "time"): { value: unknown } | { error: string } {
  if (v == null) return { value: null };
  switch (type) {
    case "string":
      return { value: typeof v === "object" && !(v instanceof ExactInteger) ? stringifyImportJson(v) : String(v) };
    case "int64": {
      if (v instanceof ExactInteger) return { value: v };
      if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
        const digits = BigInt(v.trim()).toString();
        return { value: Number.isSafeInteger(Number(digits)) ? Number(digits) : new ExactInteger(digits) };
      }
      return typeof v === "number" && Number.isInteger(v) ? { value: v } : { error: `${show(v)} is not a whole number` };
    }
    case "float64": {
      const n = typeof v === "number" ? v : v instanceof ExactInteger || (typeof v === "string" && v.trim()) ? Number(v) : NaN;
      return Number.isFinite(n) ? { value: n } : { error: `${show(v)} is not a number` };
    }
    case "boolean":
      if (typeof v === "boolean") return { value: v };
      if (v === "true" || v === "false") return { value: v === "true" };
      return { error: `${show(v)} is not true or false` };
    case "json":
    case "time":
      return { value: v };
  }
}

const show = (v: unknown) => (typeof v === "string" ? `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"` : JSON.stringify(v));

const EPOCH_MS: Record<Exclude<TimeFormat, "rfc3339">, number> = { epoch_s: 1000, epoch_ms: 1, epoch_us: 1e-3, epoch_ns: 1e-6 };
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i;

/** A timestamp in ms, or an error message naming what was expected. */
export function parseTime(v: unknown, format: TimeFormat): { ms: number } | { error: string } {
  if (v == null || v === "") return { error: "is empty" };
  if (format === "rfc3339") {
    const m = typeof v === "string" ? RFC3339.exec(v.trim()) : null;
    if (m) {
      const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
      const day = new Date(Date.UTC(y, mo - 1, d));
      const real = day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d;
      const ms = Date.parse(m[0].replace(" ", "T"));
      if (real && h < 24 && mi < 60 && s < 60 && !Number.isNaN(ms)) return { ms };
    }
    return { error: `${show(v)} is not an RFC 3339 time, such as 2026-01-31T08:00:00Z` };
  }
  const integer = v instanceof ExactInteger ? v.digits : typeof v === "string" && /^-?\d+$/.test(v.trim()) ? v.trim() : undefined;
  const n = typeof v === "number" ? v : integer === undefined ? NaN : Number(integer);
  const ms = integer !== undefined && (format === "epoch_us" || format === "epoch_ns")
    ? Number(BigInt(integer) / (format === "epoch_us" ? 1000n : 1000000n))
    : n * EPOCH_MS[format];
  if (Number.isNaN(new Date(ms).getTime())) return { error: `${show(v)} is not a time in ${TIME_FORMATS.find((f) => f.value === format)!.label.toLowerCase()}` };
  return { ms };
}

export const TIME_FORMATS: { value: TimeFormat; label: string }[] = [
  { value: "rfc3339", label: "RFC 3339" },
  { value: "epoch_s", label: "Epoch seconds" },
  { value: "epoch_ms", label: "Epoch milliseconds" },
  { value: "epoch_us", label: "Epoch microseconds" },
  { value: "epoch_ns", label: "Epoch nanoseconds" },
];

/** The time format a sample value most likely has. */
export function guessTimeFormat(v: unknown): TimeFormat {
  const numeric = typeof v === "number" ? v : v instanceof ExactInteger || (typeof v === "string" && /^-?\d+$/.test(v)) ? Number(v) : NaN;
  const n = Math.abs(numeric);
  if (Number.isNaN(n)) return "rfc3339";
  if (n < 1e11) return "epoch_s";
  if (n < 1e14) return "epoch_ms";
  if (n < 1e17) return "epoch_us";
  return "epoch_ns";
}

export function sampleLogs(now = Date.now()): string {
  return [
    { timestamp: new Date(now - 2000).toISOString(), level: "info", service: "api", latency_ms: 12, message: "GET /api/users 200" },
    { timestamp: new Date(now - 1000).toISOString(), level: "error", service: "api", latency_ms: 830, message: "POST /api/orders 500: db timeout" },
    { timestamp: new Date(now).toISOString(), level: "warn", service: "worker", latency_ms: 95, message: "queue depth 1200 above threshold" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
}

const TAGGY = /^(service|host|hostname|level|severity|env|environment|region|app|namespace|pod)$/i;

/** A mapping row that keeps a field under its own name, typed by its sample values. */
export function defaultMapping(f: Field): MappedField {
  return { from: f.name, to: f.name, type: (f.type === "time" ? "string" : f.type) as FieldType, role: TAGGY.test(f.name) ? "tag" : "field", keep: true };
}

// ---------------------------------------------------------------- module definitions

const MODULES: { [K in ModuleKind]: ModuleDef<K> } = {
  source: {
    kind: "source",
    tasks: ["import-logs"],
    title: "File or pasted records",
    description: "NDJSON lines or a JSON array, pasted or opened from a file",
    icon: "file",
    position: "first",
    required: true,
    defaults: () => ({ format: "ndjson", text: sampleLogs() }),
    summary: (s) => {
      const n = parseRecords(s.text, s.format).records.length;
      return `${n} ${n === 1 ? "record" : "records"} · ${s.format === "ndjson" ? "NDJSON" : "JSON array"}`;
    },
    needs: () => [],
    provides: (s) => recordFields(parseRecords(s.text, s.format).records),
    check: (s) => {
      const p = parseRecords(s.text, s.format);
      const issues: Omit<Issue, "step">[] = p.errors.map((e) => ({ record: e.record, message: e.message }));
      if (!p.records.length) issues.push({ message: "Paste at least one record" });
      return issues;
    },
  },
  mapping: {
    kind: "mapping",
    tasks: ["import-logs"],
    title: "Map fields",
    description: "Choose the columns to keep, their names, types and which are tags",
    icon: "column",
    defaults: () => ({ fields: [] }),
    summary: (s) => {
      const kept = s.fields.filter((f) => f.keep);
      const renamed = kept.filter((f) => f.to !== f.from).length;
      return `${kept.length} ${kept.length === 1 ? "column" : "columns"}${renamed ? `, ${renamed} renamed` : ""}`;
    },
    needs: (s) => s.fields.filter((f) => f.keep).map((f) => f.from),
    provides: (s, up) =>
      s.fields
        .filter((f) => f.keep)
        .map((f) => {
          const u = up.find((x) => x.name === f.from);
          return u?.type === "time" ? { name: f.to, type: "time", semantic: "TIMESTAMP" as const } : { name: f.to, type: f.type, semantic: f.role === "tag" ? ("TAG" as const) : ("FIELD" as const) };
        }),
    check: (s) => {
      const issues: Omit<Issue, "step">[] = [];
      const seen = new Set<string>();
      for (const f of s.fields.filter((x) => x.keep)) {
        if (!f.to.trim()) issues.push({ field: f.from, message: `Name the column for ${f.from}` });
        else if (seen.has(f.to)) issues.push({ field: f.to, message: `Two fields map to the column ${f.to}` });
        seen.add(f.to);
      }
      if (!s.fields.some((f) => f.keep)) issues.push({ message: "Keep at least one field" });
      return issues;
    },
    // One row per incoming field: new fields are added, fields that no longer arrive are dropped.
    adapt: (s, up) => (up.length ? { fields: up.map((f) => s.fields.find((m) => m.from === f.name) ?? defaultMapping(f)) } : s),
  },
  timestamp: {
    kind: "timestamp",
    tasks: ["import-logs"],
    title: "Parse timestamp",
    description: "Read one field as the time index",
    icon: "clock",
    defaults: () => ({ field: "timestamp", format: "rfc3339" }),
    summary: (s) => `${s.field || "?"} · ${TIME_FORMATS.find((f) => f.value === s.format)?.label}`,
    needs: (s) => (s.field ? [s.field] : []),
    provides: (s, up) => up.map((f) => (f.name === s.field ? { name: f.name, type: "time", semantic: "TIMESTAMP" as const } : f)),
    check: (s, up) => {
      if (!s.field) return [{ message: "Choose the field that holds the time" }];
      if (up.some((f) => f.name !== s.field && f.semantic === "TIMESTAMP")) return [{ message: "An earlier step already sets the time index" }];
      return [];
    },
    adapt: (s, up) => {
      if (!up.length || has(up, s.field)) return s;
      const guess = up.find((f) => /^(timestamp|time|ts|@timestamp|date|datetime)$/i.test(f.name));
      return guess ? { ...s, field: guess.name } : s;
    },
  },
  target: {
    kind: "target",
    tasks: ["import-logs"],
    title: "Target table",
    description: "The table the records are written to, and the pipeline saved for them",
    icon: "table",
    position: "last",
    required: true,
    defaults: () => ({ table: "imported_logs", pipeline: "" }),
    summary: (s) => `${s.table || "?"} · pipeline ${importPipelineName(s)}`,
    needs: () => [],
    provides: (_s, up) => up,
    check: (s) => {
      const issues: Omit<Issue, "step">[] = [];
      if (!s.table.trim()) issues.push({ field: "table", message: "Name the target table" });
      if (!NAME.test(importPipelineName(s))) issues.push({ field: "pipeline", message: "A pipeline's name starts with a letter or _ and has letters, digits, _ and - only" });
      if (/^greptime_/.test(importPipelineName(s))) issues.push({ field: "pipeline", message: "Names starting greptime_ are reserved for built-in pipelines" });
      return issues;
    },
  },

  source_table: {
    kind: "source_table",
    tasks: ["aggregate", "anomalies"],
    title: "Source table",
    description: "The table to aggregate",
    icon: "table",
    position: "first",
    required: true,
    defaults: () => ({ table: "" }),
    summary: (s) => s.table || "Choose a table",
    needs: () => [],
    provides: (s, _up, ctx) => (s.table ? (ctx.columns(s.table) ?? []) : []),
    check: (s, _up, ctx) => tableIssues(s.table, ctx),
    adapt: (s, _up, ctx) => (s.table ? s : { table: pickTable(ctx, (cs) => !!timeField(cs) && cs.some((c) => c.semantic === "FIELD" && isNumericSql(c.type))) }),
  },
  time_column: {
    kind: "time_column",
    tasks: ["aggregate", "anomalies", "search-logs"],
    required: true,
    title: "Time column",
    description: "The column whose time places a row in a window",
    icon: "clock",
    defaults: () => ({ column: "" }),
    summary: (s) => s.column || "Choose a column",
    needs: (s) => (s.column ? [s.column] : []),
    provides: (_s, up) => up,
    check: (s) => (s.column ? [] : [{ field: "column", message: "Choose the time column" }]),
    adapt: (s, up) => (!up.length || has(up, s.column) ? s : { column: timeField(up)?.name ?? "" }),
  },
  window: {
    kind: "window",
    tasks: ["aggregate"],
    required: true,
    title: "Window",
    description: "The length of each time bucket",
    icon: "history",
    defaults: () => ({ interval: "5 minutes", lookback: "1 hour" }),
    summary: (s) => `${s.interval} buckets`,
    needs: () => [],
    provides: (_s, up) => up,
    check: (s) => [
      ...(INTERVAL.test(s.interval) ? [] : [{ field: "interval", message: `"${s.interval}" is not an interval such as 5 minutes` }]),
      ...(INTERVAL.test(s.lookback) ? [] : [{ field: "lookback", message: `"${s.lookback}" is not an interval such as 1 hour` }]),
    ],
  },
  group_by: {
    kind: "group_by",
    tasks: ["aggregate", "anomalies"],
    title: "Group by",
    description: "Columns that split the result into one series each",
    icon: "filter",
    defaults: () => ({ columns: [] }),
    summary: (s) => (s.columns.length ? s.columns.join(", ") : "No grouping"),
    needs: (s) => s.columns,
    provides: (_s, up) => up,
    check: () => [],
    adapt: (s, up) => {
      if (!up.length || (s.picked && s.columns.every((c) => has(up, c)))) return s;
      const tags = up.filter((f) => f.semantic === "TAG").map((f) => f.name);
      return !s.picked && JSON.stringify(tags) === JSON.stringify(s.columns) ? s : { columns: tags };
    },
  },
  aggregate: {
    kind: "aggregate",
    tasks: ["aggregate"],
    required: true,
    title: "Aggregate",
    description: "The function applied to a column in each window",
    icon: "chart",
    defaults: () => ({ fn: "avg", column: "" }),
    summary: (s) => (s.column ? `${s.fn}(${s.column})` : "Choose a column"),
    needs: (s) => (s.column ? [s.column] : []),
    provides: (_s, up) => up,
    check: (s, up) => {
      if (!s.column) return [{ field: "column", message: "Choose the column to aggregate" }];
      const c = up.find((f) => f.name === s.column);
      if (c && s.fn !== "count" && !isNumericSql(c.type)) return [{ field: "column", message: `${s.fn} needs a numeric column; ${s.column} is ${c.type}` }];
      return [];
    },
    adapt: (s, up) => (!up.length || has(up, s.column) ? s : { ...s, column: up.find((f) => f.semantic === "FIELD" && isNumericSql(f.type))?.name ?? "" }),
  },
  result_table: {
    kind: "result_table",
    tasks: ["aggregate"],
    title: "Result table",
    description: "Where a continuous aggregation writes, and the Flow's name",
    icon: "flow",
    position: "last",
    required: true,
    defaults: () => ({ table: "", flow: "" }),
    summary: (s) => (s.table ? `${s.table} · flow ${s.flow}` : "Name the result table"),
    needs: () => [],
    provides: (_s, up) => up,
    check: (s) => [
      ...(IDENT.test(s.table) ? [] : [{ field: "table", message: "Name the result table with letters, digits and _" }]),
      ...(IDENT.test(s.flow) ? [] : [{ field: "flow", message: "Name the Flow with letters, digits and _" }]),
    ],
  },

  table: {
    kind: "table",
    tasks: ["browse", "search-logs"],
    title: "Table",
    description: "The table to read",
    icon: "table",
    position: "first",
    required: true,
    defaults: () => ({ table: "" }),
    summary: (s) => s.table || "Choose a table",
    needs: () => [],
    provides: (s, _up, ctx) => (s.table ? (ctx.columns(s.table) ?? []) : []),
    check: (s, _up, ctx) => tableIssues(s.table, ctx),
    adapt: (s, _up, ctx) => (s.table ? s : { table: pickTable(ctx, () => true) }),
  },
  columns: {
    kind: "columns",
    tasks: ["browse"],
    title: "Columns",
    description: "The columns to show; none chosen shows all",
    icon: "column",
    defaults: () => ({ columns: [] }),
    summary: (s) => (s.columns.length ? s.columns.join(", ") : "All columns"),
    needs: (s) => s.columns,
    provides: (s, up) => (s.columns.length ? up.filter((f) => s.columns.includes(f.name)) : up),
    check: () => [],
    adapt: (s, up) => (!up.length || s.columns.every((c) => has(up, c)) ? s : { columns: s.columns.filter((c) => has(up, c)) }),
  },
  filter: {
    kind: "filter",
    tasks: ["browse", "search-logs"],
    title: "Filter",
    description: "Keep the rows that match every condition",
    icon: "filter",
    defaults: () => ({ conditions: [] }),
    summary: (s) => (s.conditions.length ? s.conditions.map((c) => `${c.column} ${c.op}${c.op.startsWith("is") ? "" : ` ${c.value}`}`).join(" and ") : "Every row"),
    needs: (s) => s.conditions.map((c) => c.column).filter(Boolean),
    provides: (_s, up) => up,
    check: (s) => s.conditions.flatMap((c, i) => (c.column ? [] : [{ field: `condition ${i + 1}`, message: `Choose a column for condition ${i + 1}` }])),
    adapt: (s, up) => (!up.length || s.conditions.every((c) => has(up, c.column)) ? s : { conditions: s.conditions.filter((c) => has(up, c.column)) }),
  },
  limit: {
    kind: "limit",
    tasks: ["browse", "anomalies", "search-logs"],
    title: "Row limit",
    description: "The most rows to show",
    icon: "logs",
    position: "last",
    required: true,
    defaults: () => ({ rows: 100 }),
    summary: (s) => `At most ${s.rows} rows`,
    needs: () => [],
    provides: (_s, up) => up,
    check: (s) => (Number.isInteger(s.rows) && s.rows > 0 && s.rows <= 100_000 ? [] : [{ field: "rows", message: "The limit is a whole number from 1 to 100000" }]),
  },

  range: {
    kind: "range",
    tasks: ["anomalies", "search-logs"],
    required: true,
    title: "Time range",
    description: "How far back to read, so the query stays bounded",
    icon: "clock",
    defaults: () => ({ lookback: "1 hour" }),
    summary: (s) => `The last ${s.lookback}`,
    needs: () => [],
    provides: (_s, up) => up,
    check: (s) => (INTERVAL.test(s.lookback) ? [] : [{ field: "lookback", message: `"${s.lookback}" is not an interval such as 1 hour` }]),
  },
  score: {
    kind: "score",
    tasks: ["anomalies"],
    required: true,
    title: "Anomaly score",
    description: "Score each value against the ones before it, and keep those past a threshold",
    icon: "alert",
    defaults: () => ({ column: "", method: "mad", k: 1.5, threshold: 3, rows: 0 }),
    summary: (s) => (s.column ? `${ANOMALY_METHODS[s.method].label} of ${s.column} > ${s.threshold}` : "Choose a column"),
    needs: (s) => (s.column ? [s.column] : []),
    provides: (_s, up) => up,
    check: (s, up) => {
      const issues: Omit<Issue, "step">[] = [];
      const c = up.find((f) => f.name === s.column);
      if (!s.column) issues.push({ field: "column", message: "Choose the column to score" });
      else if (c && !isNumericSql(c.type)) issues.push({ field: "column", message: `Scores need a numeric column; ${s.column} is ${c.type}` });
      if (!(Number.isFinite(s.threshold) && s.threshold >= 0)) issues.push({ field: "threshold", message: "The threshold is a number of 0 or more, such as 3" });
      if (s.method === "iqr" && !(Number.isFinite(s.k) && s.k >= 0)) issues.push({ field: "k", message: "k is a number of 0 or more: 1.5 for the usual fences, 3 for far-out values" });
      if (!(Number.isInteger(s.rows) && s.rows >= 0 && s.rows <= 100_000)) issues.push({ field: "rows", message: "The history is a whole number of rows, or 0 for all earlier rows" });
      return issues;
    },
    adapt: (s, up) => (!up.length || has(up, s.column) ? s : { ...s, column: up.find((f) => f.semantic === "FIELD" && isNumericSql(f.type))?.name ?? "" }),
  },
  search: {
    kind: "search",
    tasks: ["search-logs"],
    required: true,
    title: "Text search",
    description: "Words a log line must contain: whole terms (full-text) or any substring",
    icon: "search",
    defaults: () => ({ column: "", terms: "error", match: "term", caseSensitive: false }),
    summary: (s) => (!s.column ? "Choose a column" : searchTerms(s.terms).length ? `${s.column} ${s.match === "term" ? "has" : "contains"} ${searchTerms(s.terms).map((t) => JSON.stringify(t)).join(" and ")}` : `${s.column}: no words yet`),
    needs: (s) => (s.column ? [s.column] : []),
    provides: (_s, up) => up,
    check: (s, up) => {
      const c = up.find((f) => f.name === s.column);
      if (!s.column) return [{ field: "column", message: "Choose the column that holds the log text" }];
      if (c && !isStringSql(c.type)) return [{ field: "column", message: `Text search needs a string column; ${s.column} is ${c.type}` }];
      return [];
    },
    adapt: (s, up) => {
      if (!up.length || has(up, s.column)) return s;
      const text = up.filter((f) => f.semantic !== "TIMESTAMP" && isStringSql(f.type));
      return { ...s, column: (text.find((f) => LOG_TEXT.test(f.name)) ?? text.find((f) => f.semantic === "FIELD") ?? text[0])?.name ?? "" };
    },
  },
  retention_scope: {
    kind: "retention_scope",
    tasks: ["retention"],
    position: "first",
    required: true,
    title: "Table or database",
    description: "One table, or every table in the database that has no retention of its own",
    icon: "database",
    defaults: () => ({ scope: "table", table: "" }),
    summary: (s) => (s.scope === "database" ? "The whole database" : s.table || "Choose a table"),
    needs: () => [],
    provides: (s, _up, ctx) => (s.scope === "table" && s.table ? (ctx.columns(s.table) ?? []) : []),
    check: (s, _up, ctx) => (s.scope === "table" ? tableIssues(s.table, ctx) : []),
    adapt: (s, _up, ctx) => (s.scope === "database" || s.table ? s : { ...s, table: pickTable(ctx, () => true) }),
  },
  ttl: {
    kind: "ttl",
    tasks: ["retention"],
    position: "last",
    required: true,
    title: "Keep data for",
    description: "Rows older than this are deleted in the background",
    icon: "history",
    defaults: () => ({ ttl: "30d" }),
    summary: (s) => (s.ttl.trim() ? (s.ttl.trim().toLowerCase() === "forever" ? "Forever" : s.ttl.trim()) : "No retention of its own"),
    needs: () => [],
    provides: (_s, up) => up,
    check: (s) => {
      const t = s.ttl.trim().toLowerCase();
      if (t === "instant") return [{ field: "ttl", message: "instant drops every row as it arrives; GrepDash does not set it" }];
      return !t || t === "forever" || TTL.test(t) ? [] : [{ field: "ttl", message: `"${s.ttl}" is not a duration such as 7d, 12h or 1h 30m, or forever` }];
    },
  },
};

export const ANOMALY_METHODS: Record<AnomalyMethod, { label: string; note: string }> = {
  mad: { label: "MAD score", note: "Distance from the median in robust deviations; outliers barely move it. A good default." },
  zscore: { label: "Z-score", note: "Distance from the mean in standard deviations; one large outlier inflates both." },
  iqr: { label: "IQR fences", note: "How far past the quartile fences a value lies, in IQRs times k (1.5 is Tukey's usual, 3 far-out)." },
};

const LOG_TEXT = /^(message|msg|log|log_message|body|content|text|line)$/i;
const STRING_SQL = /^(string|text|varchar.*|char.*)$/i;
export const isStringSql = (t: string) => STRING_SQL.test(t.trim());
/** GreptimeDB durations as a retention takes them: 7d, 12h, 1h 30m, 90min. */
const TTL = /^(\d+\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)\s*)+$/;

/** The words of a search, each searched for on its own; "quoted phrases" stay together. */
export function searchTerms(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"|(\S+)/g)].map((m) => (m[1] ?? m[2]).trim()).filter(Boolean);
}

const INTERVAL = /^\d+\s*(second|minute|hour|day|week)s?$/i;

function tableIssues(table: string, ctx: Context): Omit<Issue, "step">[] {
  if (!table) return [{ field: "table", message: "Choose a table" }];
  const ts = ctx.tables();
  if (ts && !ts.includes(table)) return [{ field: "table", message: `There is no table ${table} in this database` }];
  return [];
}

function pickTable(ctx: Context, fits: (cs: Field[]) => boolean): string {
  const ts = ctx.tables() ?? [];
  return ts.find((t) => !t.startsWith("opentelemetry_") && fits(ctx.columns(t) ?? [])) ?? ts.find((t) => fits(ctx.columns(t) ?? [])) ?? "";
}

export function moduleDef<K extends ModuleKind>(kind: K): ModuleDef<K> {
  return MODULES[kind] as ModuleDef<K>;
}

/** Modules a task can use, in their usual order. */
export function modulesFor(task: TaskId): ModuleDef[] {
  return (Object.values(MODULES) as ModuleDef[]).filter((m) => m.tasks.includes(task));
}

export function importPipelineName(s: Settings["target"]): string {
  return s.pipeline.trim() || `import_${s.table.trim().replace(/[^\w-]/g, "_") || "logs"}`;
}

// ---------------------------------------------------------------- tasks

export interface TaskTemplate {
  id: TaskId;
  title: string;
  description: string;
  icon: string;
  modules: ModuleKind[];
  /** The GreptimeDB blog post the task follows. */
  reference?: { title: string; url: string };
}

export const TASKS: TaskTemplate[] = [
  { id: "import-logs", title: "Import JSON logs", description: "Map fields, parse the time, preview the rows, then write one batch", icon: "ingest", modules: ["source", "mapping", "timestamp", "target"] },
  { id: "aggregate", title: "Aggregate over time", description: "Bucket a metric by time window, preview it, optionally keep it up to date with a Flow", icon: "flow", modules: ["source_table", "time_column", "window", "group_by", "aggregate", "result_table"] },
  { id: "browse", title: "Browse a table", description: "Choose columns, filter rows and continue in SQL", icon: "table", modules: ["table", "columns", "filter", "limit"] },
  {
    id: "anomalies",
    title: "Find anomalies",
    description: "Score each value against its own series' history with SQL window functions, and list the outliers",
    icon: "alert",
    modules: ["source_table", "time_column", "group_by", "score", "range", "limit"],
    reference: { title: "Anomaly detection in SQL: GreptimeDB's three scoring functions", url: "https://greptime.com/blogs/2026-06-03-greptimedb-anomaly-detection-functions.html" },
  },
  {
    id: "search-logs",
    title: "Search logs",
    description: "Find log lines by words (full-text) and tags such as level, newest first, over a bounded time range",
    icon: "search",
    modules: ["table", "time_column", "search", "filter", "range", "limit"],
    reference: { title: "From Loki to GreptimeDB: a practical dual-write migration", url: "https://greptime.com/blogs/2026-07-23-from-loki-to-greptimedb-dual-write-migration.html" },
  },
  {
    id: "retention",
    title: "Set data retention",
    description: "See how long a table or database keeps data, and change it with a TTL",
    icon: "history",
    modules: ["retention_scope", "ttl"],
    reference: { title: "3+ billion rows per experiment: moving from InfluxDB to GreptimeDB", url: "https://greptime.com/blogs/2026-10-19-satellite-rd-influxdb-to-greptimedb.html" },
  },
];

let stepN = 0;
export const newStepId = (kind: ModuleKind) => `${kind}-${Date.now().toString(36)}${(++stepN).toString(36)}`;

export function newStep<K extends ModuleKind>(kind: K): Step<K> {
  return { id: newStepId(kind), module: kind, settings: moduleDef(kind).defaults() } as Step<K>;
}

export function newDraft(task: TaskId, connection: ConnectionRef, id = `draft-${Math.random().toString(36).slice(2, 10)}`): Draft {
  const t = TASKS.find((x) => x.id === task)!;
  const steps = t.modules.map((k) => newStep(k)) as Step[];
  // Map the sample's fields up front, so the example opens complete.
  const draft: Draft = { id, revision: 1, task, steps, connection };
  return adaptDraft(draft, EMPTY_CONTEXT);
}

/** The fields before each step and after the last: fields[i] is step i's input. */
export function fieldsThrough(draft: Draft, ctx: Context): Field[][] {
  const out: Field[][] = [];
  let up: Field[] = [];
  for (const s of draft.steps) {
    out.push(up);
    up = (moduleDef(s.module) as ModuleDef).provides(s.settings as never, up, ctx);
  }
  out.push(up);
  return out;
}

/** Each step's settings fitted to what reaches it, in order. Returns the same draft when nothing changes. */
export function adaptDraft(draft: Draft, ctx: Context): Draft {
  let changed = false;
  let up: Field[] = [];
  const steps = draft.steps.map((s) => {
    const def = moduleDef(s.module) as ModuleDef;
    const settings = def.adapt ? def.adapt(s.settings as never, up, ctx) : s.settings;
    if (JSON.stringify(settings) !== JSON.stringify(s.settings)) changed = true;
    up = def.provides(settings as never, up, ctx);
    return settings === s.settings ? s : ({ ...s, settings } as Step);
  });
  const next = changed ? { ...draft, steps } : draft;
  return draft.task === "aggregate" ? adaptAggregateNames(next) : next;
}

/** Structural and settings problems of a draft: steps out of place, needed fields missing, invalid settings. */
export function validateDraft(draft: Draft, ctx: Context): Issue[] {
  const through = fieldsThrough(draft, ctx);
  const checks = draft.steps.flatMap((s, i) => (moduleDef(s.module) as ModuleDef).check(s.settings as never, through[i], ctx).map((x) => ({ step: s.id, ...x })));
  return [...orderIssues(draft, ctx), ...checks];
}

function taskTable(draft: Draft): string | undefined {
  const scope = findStep(draft, "retention_scope")?.settings;
  return findStep(draft, "table")?.settings.table || findStep(draft, "source_table")?.settings.table || (scope?.scope === "table" ? scope.table : undefined);
}

/** Problems of the order alone: steps out of place, or before a field they need. What a move must not cause. */
export function orderIssues(draft: Draft, ctx: Context): Issue[] {
  const issues: Issue[] = [];
  const through = fieldsThrough(draft, ctx);
  const table = taskTable(draft);
  const sourceKnown = table ? ctx.columns(table) !== undefined : draft.task === "import-logs" && (through[1]?.length ?? 0) > 0;
  draft.steps.forEach((s, i) => {
    const def = moduleDef(s.module) as ModuleDef;
    if (!def.tasks.includes(draft.task)) issues.push({ step: s.id, message: `${def.title} does not belong in this task` });
    if (def.position === "first" && i !== 0) issues.push({ step: s.id, message: `${def.title} must be the first step` });
    if (def.position === "last" && i !== draft.steps.length - 1) issues.push({ step: s.id, message: `${def.title} must be the last step` });
    const up = through[i];
    if (sourceKnown || up.length) {
      for (const f of def.needs(s.settings as never)) {
        if (!has(up, f)) issues.push({ step: s.id, field: f, message: `${def.title} needs the field ${f}, which no earlier step provides` });
      }
    }
  });
  return issues;
}

// ---------------------------------------------------------------- editing the sequence

export type EditResult = { ok: true; draft: Draft } | { ok: false; message: string };

const issueKey = (i: Issue) => `${i.step}|${i.field ?? ""}|${i.message}`;

/** A new order is taken only when it causes no order problem the current one lacks; otherwise nothing changes. */
function reorder(draft: Draft, steps: Step[], ctx: Context, verb: string): EditResult {
  const table = taskTable(draft);
  if (table && ctx.columns(table) === undefined) {
    return { ok: false, message: "Wait until the table's columns are available. The steps are as they were." };
  }
  const before = new Set(orderIssues(draft, ctx).map(issueKey));
  const next = { ...draft, steps };
  const added = orderIssues(next, ctx).filter((i) => !before.has(issueKey(i)));
  if (added.length) {
    const i = added[0];
    const title = moduleDef(steps.find((s) => s.id === i.step)!.module).title;
    const why = i.field ? `${title} needs the field ${i.field}, which no step before it provides` : i.message;
    return { ok: false, message: `Can't ${verb}: ${why}. The steps are as they were.` };
  }
  return { ok: true, draft: { ...next, revision: draft.revision + 1 } };
}

/** Moves a step to index `to` of the sequence. */
export function moveStep(draft: Draft, stepId: string, to: number, ctx: Context = EMPTY_CONTEXT): EditResult {
  const from = draft.steps.findIndex((s) => s.id === stepId);
  if (from < 0) return { ok: false, message: "No such step" };
  const def = moduleDef(draft.steps[from].module);
  if (def.position) return { ok: false, message: `${def.title} stays ${def.position}.` };
  const lo = moduleDef(draft.steps[0].module).position === "first" ? 1 : 0;
  const hi = draft.steps.length - 1 - (moduleDef(draft.steps[draft.steps.length - 1].module).position === "last" ? 1 : 0);
  const target = Math.max(lo, Math.min(hi, to));
  if (target === from) return { ok: true, draft };
  const steps = [...draft.steps];
  const [s] = steps.splice(from, 1);
  steps.splice(target, 0, s);
  return reorder(draft, steps, ctx, `move ${def.title} there`);
}

/** Modules that can be inserted before step `index`: in the task, not fixed first or last, not already used. */
export function insertableModules(draft: Draft, index: number): ModuleDef[] {
  if (index <= 0 || index > draft.steps.length) return [];
  if (moduleDef(draft.steps[index - 1].module).position === "last") return [];
  return modulesFor(draft.task).filter((m) => !m.position && !draft.steps.some((s) => s.module === m.kind));
}

/** Inserts a new step before step `index`, its settings fitted to the fields that reach it. */
export function insertStep(draft: Draft, kind: ModuleKind, index: number, ctx: Context = EMPTY_CONTEXT): EditResult {
  if (!insertableModules(draft, index).some((m) => m.kind === kind)) return { ok: false, message: `${moduleDef(kind).title} can't go there.` };
  const step = newStep(kind);
  const def = moduleDef(kind);
  const settings = def.adapt?.(step.settings, fieldsThrough(draft, ctx)[index], ctx) ?? step.settings;
  const steps = [...draft.steps];
  steps.splice(index, 0, { ...step, settings } as Step);
  return reorder(draft, steps, ctx, `insert ${def.title} there`);
}

/** Removes an optional step, unless a later step needs a field only it provides. */
export function removeStep(draft: Draft, stepId: string, ctx: Context = EMPTY_CONTEXT): EditResult {
  const s = draft.steps.find((x) => x.id === stepId);
  if (!s) return { ok: false, message: "No such step" };
  const def = moduleDef(s.module);
  if (def.required) return { ok: false, message: `${def.title} is needed by this task.` };
  return reorder(draft, draft.steps.filter((x) => x.id !== stepId), ctx, `remove ${def.title}`);
}

/** A copy of the draft with one step's settings changed and the revision bumped. */
export function updateStep(draft: Draft, stepId: string, settings: Partial<Settings[ModuleKind]>, ctx: Context = EMPTY_CONTEXT): Draft {
  const steps = draft.steps.map((s) => (s.id === stepId ? ({ ...s, settings: { ...s.settings, ...settings } } as Step) : s));
  return { ...adaptDraft({ ...draft, steps }, ctx), revision: draft.revision + 1 };
}

export function findStep<K extends ModuleKind>(draft: Draft, kind: K): Step<K> | undefined {
  return draft.steps.find((s) => s.module === kind) as Step<K> | undefined;
}

// ---------------------------------------------------------------- running Import JSON logs

export interface ImportRun {
  /** Records after each step: stages[i] is step i's output. */
  stages: Record<string, unknown>[][];
  rows: Record<string, unknown>[];
  issues: Issue[];
}

/** Runs the import's steps over its sample locally, naming each failing record and field. Nothing is sent. */
export function runImport(draft: Draft): ImportRun {
  const stages: Record<string, unknown>[][] = [];
  const issues: Issue[] = [];
  let records: Record<string, unknown>[] = [];
  let types = new Map<string, FieldType | "time">();
  for (const step of draft.steps) {
    switch (step.module) {
      case "source": {
        records = parseRecords(step.settings.text, step.settings.format).records;
        types = new Map(recordFields(records).map((f) => [f.name, f.type as FieldType]));
        break;
      }
      case "mapping": {
        const kept = step.settings.fields.filter((f) => f.keep);
        records = records.map((r, i) => {
          const out: Record<string, unknown> = {};
          for (const f of kept) {
            const t = types.get(f.from) === "time" ? "time" : f.type;
            const c = castValue(r[f.from], t);
            if ("error" in c) {
              issues.push({ step: step.id, record: i, field: f.from, value: valueText(r[f.from]), message: `${f.from}: ${c.error}` });
              out[f.to] = null;
            } else out[f.to] = c.value;
          }
          return out;
        });
        types = new Map(kept.map((f) => [f.to, types.get(f.from) === "time" ? "time" : f.type]));
        break;
      }
      case "timestamp": {
        const { field, format } = step.settings;
        records = records.map((r, i) => {
          if (!(field in r)) {
            issues.push({ step: step.id, record: i, field, value: "", message: `${field}: is missing` });
            return r;
          }
          const t = parseTime(r[field], format);
          if ("error" in t) {
            issues.push({ step: step.id, record: i, field, value: valueText(r[field]), message: `${field}: ${t.error}` });
            return { ...r, [field]: null };
          }
          return { ...r, [field]: new Date(t.ms).toISOString() };
        });
        types.set(field, "time");
        break;
      }
    }
    stages.push(records);
  }
  return { stages, rows: records, issues };
}

const valueText = (v: unknown) => (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v));

/**
 * Where a field of the import's output came from in the incoming records, for an issue found after a
 * rename: correcting the value means editing the record's original field.
 */
export function sourceFieldOf(draft: Draft, stepId: string, field: string): string {
  let name = field;
  const at = draft.steps.findIndex((s) => s.id === stepId);
  for (let i = at - 1; i >= 0; i--) {
    const s = draft.steps[i];
    if (s.module === "mapping") name = s.settings.fields.find((f) => f.keep && f.to === name)?.from ?? name;
  }
  return name;
}

interface PlannedColumn {
  name: string;
  origin: string;
  type: FieldType | "time";
  role: Role | "timestamp";
  format?: TimeFormat;
}

function importColumns(draft: Draft): PlannedColumn[] {
  let cols: PlannedColumn[] = [];
  for (const step of draft.steps) {
    if (step.module === "source")
      cols = recordFields(parseRecords(step.settings.text, step.settings.format).records).map((f) => ({ name: f.name, origin: f.name, type: f.type as FieldType, role: "field" }));
    if (step.module === "mapping")
      cols = step.settings.fields
        .filter((f) => f.keep)
        .map((f) => {
          const u = cols.find((c) => c.name === f.from);
          return u?.type === "time" ? { ...u, name: f.to } : { name: f.to, origin: u?.origin ?? f.from, type: f.type, role: f.role };
        });
    if (step.module === "timestamp") {
      const { field, format } = step.settings;
      cols = cols.map((c) => (c.name === field ? { ...c, type: "time", role: "timestamp", format } : c));
    }
  }
  return cols;
}

const RFC3339_FORMATS = ["%Y-%m-%dT%H:%M:%S%.fZ", "%Y-%m-%dT%H:%M:%S%.f%:z", "%Y-%m-%d %H:%M:%S%.fZ", "%Y-%m-%d %H:%M:%S%.f%:z"];
const EPOCH_UNIT: Record<Exclude<TimeFormat, "rfc3339">, [string, string]> = {
  epoch_s: ["second", "s"],
  epoch_ms: ["millisecond", "ms"],
  epoch_us: ["microsecond", "us"],
  epoch_ns: ["nanosecond", "ns"],
};

const yamlString = (s: string) => JSON.stringify(s);

/** The GreptimeDB pipeline (YAML) the import's steps describe. Without a time step, GreptimeDB adds greptime_timestamp. */
export function importPipelineYaml(draft: Draft): string {
  const cols = importColumns(draft);
  // No revision in the text: an unchanged import reuses the pipeline version it saved before.
  const lines = [`# Generated by GrepDash from the Import JSON logs task (${draft.id}).`];
  const times = cols.filter((c) => c.role === "timestamp");
  if (times.length) {
    lines.push("processors:");
    for (const c of times) {
      if (c.format === "rfc3339") {
        lines.push("  - date:", "      fields:", `        - ${yamlString(c.origin)}`, "      formats:", ...RFC3339_FORMATS.map((f) => `        - ${yamlString(f)}`));
      } else {
        lines.push("  - epoch:", "      fields:", `        - ${yamlString(c.origin)}`, `      resolution: ${EPOCH_UNIT[c.format!][0]}`);
      }
      lines.push("      ignore_missing: true");
    }
  }
  lines.push("transform:");
  for (const c of cols) {
    const ref = c.origin === c.name ? c.origin : `${c.origin}, ${c.name}`;
    lines.push("  - fields:", `      - ${yamlString(ref)}`);
    if (c.role === "timestamp") lines.push(`    type: ${c.format === "rfc3339" ? "time" : `epoch, ${EPOCH_UNIT[c.format!][1]}`}`, "    index: timestamp");
    else {
      lines.push(`    type: ${c.type === "time" ? "string" : c.type}`);
      if (c.role === "tag") lines.push("    index: tag");
    }
  }
  return `${lines.join("\n")}\n`;
}

/** The sample as NDJSON, the body both the dry run and the write send. */
export function importBody(draft: Draft): string {
  const src = findStep(draft, "source");
  return src ? parseRecords(src.settings.text, src.settings.format).records.map(stringifyImportJson).join("\n") : "";
}

// ---------------------------------------------------------------- Aggregate over time

export interface AggregateParts {
  table: string;
  time: string;
  interval: string;
  lookback: string;
  groups: string[];
  fn: AggFn;
  column: string;
  alias: string;
  sink: string;
  flow: string;
}

export function aggregateParts(draft: Draft): AggregateParts {
  const g = <K extends ModuleKind>(k: K) => findStep(draft, k)?.settings as Settings[K] | undefined;
  const agg = g("aggregate") ?? MODULES.aggregate.defaults();
  return {
    table: g("source_table")?.table ?? "",
    time: g("time_column")?.column ?? "",
    interval: g("window")?.interval ?? "5 minutes",
    lookback: g("window")?.lookback ?? "1 hour",
    groups: g("group_by")?.columns ?? [],
    fn: agg.fn,
    column: agg.column,
    alias: `${agg.fn}_${agg.column}`.replace(/\W/g, "_"),
    sink: g("result_table")?.table ?? "",
    flow: g("result_table")?.flow ?? "",
  };
}

function aggregateSelect(p: AggregateParts): string {
  const groups = p.groups.map(quoteIdent);
  return [
    "SELECT",
    `  date_bin('${escapeLiteral(p.interval)}'::INTERVAL, ${quoteIdent(p.time)}) AS time_window,`,
    ...groups.map((g) => `  ${g},`),
    `  ${p.fn}(${quoteIdent(p.column)}) AS ${quoteIdent(p.alias)}`,
    `FROM ${quoteIdent(p.table)}`,
  ].join("\n");
}

/** A bounded preview: only the lookback period, at most `limit` rows. */
export function aggregatePreviewSql(draft: Draft, limit = 200): string {
  const p = aggregateParts(draft);
  const groups = ["time_window", ...p.groups.map(quoteIdent)].join(", ");
  return `${aggregateSelect(p)}\nWHERE ${quoteIdent(p.time)} >= now() - '${escapeLiteral(p.lookback)}'::INTERVAL\nGROUP BY ${groups}\nORDER BY time_window DESC\nLIMIT ${limit}`;
}

/** The continuous aggregation: a Flow that keeps the result table up to date. */
export function aggregateFlowSql(draft: Draft): string {
  const p = aggregateParts(draft);
  const groups = ["time_window", ...p.groups.map(quoteIdent)].join(", ");
  return `CREATE FLOW IF NOT EXISTS ${quoteIdent(p.flow)}\nSINK TO ${quoteIdent(p.sink)}\nCOMMENT '${escapeLiteral(`${p.fn} of ${p.column} per ${p.interval}, created by GrepDash`)}'\nAS\n${aggregateSelect(p)}\nGROUP BY ${groups}`;
}

/** Fills the result table and Flow names from the source once it is known. */
export function adaptAggregateNames(draft: Draft): Draft {
  const r = findStep(draft, "result_table");
  const p = aggregateParts(draft);
  if (!r || !p.table || !p.column || r.settings.table || r.settings.flow) return draft;
  const unit = p.interval.replace(/\s*(second|minute|hour|day|week)s?$/i, (_m, u: string) => u[0].toLowerCase()).replace(/\s+/g, "");
  const base = `${p.table}_${p.fn}_${unit}`.replace(/\W/g, "_");
  return { ...draft, steps: draft.steps.map((s) => (s.id === r.id ? { ...r, settings: { table: base, flow: `${base}_flow` } } : s)) };
}

// ---------------------------------------------------------------- Browse a table

function literal(c: Condition, cols: Field[]): string {
  const col = cols.find((f) => f.name === c.column);
  const numeric = col && isNumericSql(col.type) && c.value.trim() !== "" && Number.isFinite(Number(c.value));
  return numeric ? String(Number(c.value)) : `'${escapeLiteral(c.value)}'`;
}

export function conditionSql(c: Condition, cols: Field[]): string {
  const col = quoteIdent(c.column);
  if (c.op === "is null") return `${col} IS NULL`;
  if (c.op === "is not null") return `${col} IS NOT NULL`;
  if (c.op === "contains") return `${col} LIKE '%${escapeLiteral(c.value.replace(/[%_]/g, (m) => `\\${m}`))}%'`;
  return `${col} ${c.op} ${literal(c, cols)}`;
}

export function browseSql(draft: Draft, ctx: Context): string {
  const table = findStep(draft, "table")?.settings.table ?? "";
  const cols = ctx.columns(table) ?? [];
  const chosen = findStep(draft, "columns")?.settings.columns ?? [];
  const conds = findStep(draft, "filter")?.settings.conditions.filter((c) => c.column) ?? [];
  const rows = findStep(draft, "limit")?.settings.rows ?? 100;
  const ts = timeField(cols);
  return [
    `SELECT ${chosen.length ? chosen.map(quoteIdent).join(", ") : "*"} FROM ${quoteIdent(table)}`,
    conds.length ? `WHERE ${conds.map((c) => conditionSql(c, cols)).join(" AND ")}` : null,
    ts ? `ORDER BY ${quoteIdent(ts.name)} DESC` : null,
    `LIMIT ${rows}`,
  ]
    .filter(Boolean)
    .join("\n");
}

// ---------------------------------------------------------------- Find anomalies

/** The query that scores every value in the range and keeps those past the threshold, highest first. */
export function anomalySql(draft: Draft): string {
  const table = findStep(draft, "source_table")?.settings.table ?? "";
  const time = findStep(draft, "time_column")?.settings.column ?? "";
  const groups = findStep(draft, "group_by")?.settings.columns ?? [];
  const s = findStep(draft, "score")?.settings ?? MODULES.score.defaults();
  const lookback = findStep(draft, "range")?.settings.lookback ?? "1 hour";
  const rows = findStep(draft, "limit")?.settings.rows ?? 100;
  const fn = s.method === "iqr" ? `anomaly_score_iqr(${quoteIdent(s.column)}, ${s.k})` : `anomaly_score_${s.method}(${quoteIdent(s.column)})`;
  const window = [
    groups.length ? `PARTITION BY ${groups.map(quoteIdent).join(", ")} ` : "",
    `ORDER BY ${quoteIdent(time)} ROWS BETWEEN ${s.rows ? `${s.rows} PRECEDING` : "UNBOUNDED PRECEDING"} AND CURRENT ROW`,
  ].join("");
  return [
    "SELECT * FROM (",
    "  SELECT",
    `    ${[time, ...groups, s.column].map(quoteIdent).join(", ")},`,
    `    ROUND(${fn} OVER (${window}), 2) AS anomaly_score`,
    `  FROM ${quoteIdent(table)}`,
    `  WHERE ${quoteIdent(time)} >= now() - '${escapeLiteral(lookback)}'::INTERVAL`,
    ") AS scored",
    `WHERE anomaly_score > ${s.threshold}`,
    `ORDER BY anomaly_score DESC, ${quoteIdent(time)} DESC`,
    `LIMIT ${rows}`,
  ].join("\n");
}

// ---------------------------------------------------------------- Search logs

const likePattern = (s: string) => `'%${escapeLiteral(s.replace(/[%_]/g, (m) => `\\${m}`))}%'`;

/** One condition per search word: matches_term for whole terms (helped by a full-text index), LIKE for substrings. */
export function searchConditions(s: Settings["search"]): string[] {
  if (!s.column) return [];
  const col = s.caseSensitive ? quoteIdent(s.column) : `lower(${quoteIdent(s.column)})`;
  return searchTerms(s.terms).map((t) => {
    const term = s.caseSensitive ? t : t.toLowerCase();
    return s.match === "term" ? `matches_term(${col}, '${escapeLiteral(term)}')` : `${col} LIKE ${likePattern(term)}`;
  });
}

export function searchSql(draft: Draft, ctx: Context): string {
  const table = findStep(draft, "table")?.settings.table ?? "";
  const time = findStep(draft, "time_column")?.settings.column ?? "";
  const cols = ctx.columns(table) ?? [];
  const search = findStep(draft, "search")?.settings;
  const conds = findStep(draft, "filter")?.settings.conditions.filter((c) => c.column) ?? [];
  const lookback = findStep(draft, "range")?.settings.lookback;
  const rows = findStep(draft, "limit")?.settings.rows ?? 100;
  const where = [
    time && lookback ? `${quoteIdent(time)} >= now() - '${escapeLiteral(lookback)}'::INTERVAL` : null,
    ...(search ? searchConditions(search) : []),
    ...conds.map((c) => conditionSql(c, cols)),
  ].filter(Boolean);
  return [`SELECT * FROM ${quoteIdent(table)}`, where.length ? `WHERE ${where.join("\n  AND ")}` : null, time ? `ORDER BY ${quoteIdent(time)} DESC` : null, `LIMIT ${rows}`].filter(Boolean).join("\n");
}

/** The statement that gives the search column a full-text index, which speeds up matches_term. */
export function fulltextIndexSql(draft: Draft): string {
  const table = findStep(draft, "table")?.settings.table ?? "";
  const column = findStep(draft, "search")?.settings.column ?? "";
  return `ALTER TABLE ${quoteIdent(table)} MODIFY COLUMN ${quoteIdent(column)} SET FULLTEXT INDEX;`;
}

// ---------------------------------------------------------------- Set data retention

export interface RetentionPlan {
  scope: "table" | "database";
  /** The table, or the database, by name. */
  target: string;
  /** What SHOW CREATE returns the current settings in. */
  currentSql: string;
  /** The change: SET 'ttl' = ..., or UNSET 'ttl' when the duration is empty. */
  changeSql: string;
  ttl: string;
  /** Why the change may fail, when it may. */
  warning?: string;
}

/** A name GreptimeDB reads the same without quotes. */
const PLAIN_NAME = /^[a-z_][a-z0-9_]*$/;

export function retentionPlan(draft: Draft): RetentionPlan {
  const s = findStep(draft, "retention_scope")?.settings ?? MODULES.retention_scope.defaults();
  const ttl = (findStep(draft, "ttl")?.settings.ttl ?? "").trim();
  const database = s.scope === "database";
  const target = database ? draft.connection.database : s.table;
  // GreptimeDB 1.3 keeps the quotes of a quoted name in ALTER DATABASE and then finds no such
  // database (`Failed to find schema, schema info: "public"`); SHOW CREATE DATABASE takes either.
  const dbName = PLAIN_NAME.test(target) ? target : quoteIdent(target);
  const shown = `${database ? "DATABASE" : "TABLE"} ${quoteIdent(target)}`;
  const altered = database ? `DATABASE ${dbName}` : shown;
  return {
    scope: s.scope,
    target,
    currentSql: `SHOW CREATE ${shown}`,
    changeSql: ttl ? `ALTER ${altered} SET 'ttl' = '${escapeLiteral(ttl.toLowerCase() === "forever" ? "forever" : ttl)}'` : `ALTER ${altered} UNSET 'ttl'`,
    ttl,
    warning: database && dbName !== target ? `GreptimeDB 1.3 can't alter a database by a quoted name, and ${target} needs quotes, so this change may fail.` : undefined,
  };
}

/** The TTL in a SHOW CREATE TABLE or SHOW CREATE DATABASE statement (`ttl = '7days'`), or null when it sets none. */
export function ttlOf(createStatement: string): string | null {
  return /\bttl\s*=\s*'([^']*)'/i.exec(createStatement)?.[1] ?? null;
}
