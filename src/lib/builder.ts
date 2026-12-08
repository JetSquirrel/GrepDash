// The query builder: a panel's query described by table, columns, aggregates, grouping and filters
// instead of SQL. Modelled on the GreptimeDB Grafana datasource's builder (list, aggregate and trend
// modes, its filter operators), with calendar buckets as the GreptimeDB Metabase driver groups time
// (date_trunc by minute … year). The SQL keeps the dashboard macros, so the time range, interval and
// variables expand as in hand-written SQL.

import { quoteIdent } from "./greptime";

/** list: rows as they are. aggregate: one row per group. trend: one row per group and time bucket. */
export type BuilderMode = "list" | "aggregate" | "trend";
export const BUILDER_MODES: BuilderMode[] = ["list", "aggregate", "trend"];

export type AggregateFn = "avg" | "min" | "max" | "sum" | "count" | "count_distinct" | "stddev" | "p50" | "p90" | "p95" | "p99";
export const AGGREGATE_FNS: AggregateFn[] = ["avg", "min", "max", "sum", "count", "count_distinct", "stddev", "p50", "p90", "p95", "p99"];

export type FilterOp =
  | "="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "in"
  | "not in"
  | "like"
  | "not like"
  | "contains"
  | "matches"
  | "is null"
  | "is not null"
  | "is empty"
  | "is not empty";
export const FILTER_OPS: FilterOp[] = ["=", "!=", "<", "<=", ">", ">=", "in", "not in", "like", "not like", "contains", "matches", "is null", "is not null", "is empty", "is not empty"];
const UNARY: FilterOp[] = ["is null", "is not null", "is empty", "is not empty"];

/** Calendar buckets truncate to the unit's start, as Metabase groups; weeks start on Monday. */
export const CALENDAR_BUCKETS = ["minute", "hour", "day", "week", "month", "quarter", "year"] as const;
const DURATION_BUCKET = /^(\d+)(s|m|h|d|w)$/;

export interface BuilderAggregate {
  fn: AggregateFn;
  /** Absent for count(*). */
  column?: string;
  alias?: string;
}

export interface BuilderFilter {
  column: string;
  op: FilterOp;
  /** A list for in / not in. `$var` references expand like any SQL variable. */
  value?: string | number | boolean | (string | number)[];
}

export interface BuilderOrder {
  column: string;
  desc: boolean;
}

export interface QueryBuilder {
  table: string;
  mode: BuilderMode;
  /** The time column: filtered to the dashboard's range, and bucketed in trend mode. */
  time?: string;
  /** "auto" (the dashboard's step), a duration such as 5m, or a calendar unit such as day. */
  bucket: string;
  /** list mode: the columns to show; all when empty. */
  columns: string[];
  aggregates: BuilderAggregate[];
  groupBy: string[];
  filters: BuilderFilter[];
  orderBy: BuilderOrder[];
  /** 0 for none. */
  limit: number;
}

/** A builder's problems, as messages; empty when it makes valid SQL. */
export function checkBuilder(b: QueryBuilder): string[] {
  const out: string[] = [];
  if (!b.table.trim()) out.push("table is required");
  if (b.mode === "trend" && !b.time) out.push("trend mode needs time, the column to bucket");
  if (b.mode !== "list" && !b.aggregates.length) out.push(`${b.mode} mode needs at least one aggregate`);
  if (b.mode === "list" && b.aggregates.length) out.push('aggregates need mode = "aggregate" or "trend"');
  if (b.mode === "list" && b.groupBy.length) out.push('group_by needs mode = "aggregate" or "trend"');
  if (b.bucket !== "auto" && !DURATION_BUCKET.test(b.bucket) && !(CALENDAR_BUCKETS as readonly string[]).includes(b.bucket))
    out.push(`bucket must be auto, a duration such as 5m, or one of ${CALENDAR_BUCKETS.join(", ")}`);
  for (const a of b.aggregates) {
    if (!AGGREGATE_FNS.includes(a.fn)) out.push(`aggregate fn must be one of ${AGGREGATE_FNS.join(", ")}`);
    else if (a.fn !== "count" && !a.column) out.push(`${a.fn} needs a column`);
  }
  for (const f of b.filters) {
    if (!f.column) out.push("a filter needs a column");
    if (!FILTER_OPS.includes(f.op)) out.push(`filter op must be one of ${FILTER_OPS.join(", ")}`);
    else if (!UNARY.includes(f.op) && f.value === undefined) out.push(`filter on ${f.column} (${f.op}) needs a value`);
    else if ((f.op === "in" || f.op === "not in") && f.value !== undefined && !Array.isArray(f.value) && !/^\$|\$\{|\[\[/.test(String(f.value)))
      out.push(`filter on ${f.column} (${f.op}) takes a list, or a variable`);
  }
  return out;
}

/** `db.table` quoted part by part. */
const table = (t: string) =>
  t
    .split(".")
    .map((p) => quoteIdent(p.trim()))
    .join(".");

const aggregateAlias = (a: BuilderAggregate) => a.alias ?? (a.column ? `${a.fn}_${a.column}`.replace(/\W+/g, "_") : a.fn);

function aggregateSql(a: BuilderAggregate): string {
  const col = a.column ? quoteIdent(a.column) : "*";
  const p = /^p(\d\d)$/.exec(a.fn);
  if (p) return `approx_percentile_cont(${col}, 0.${p[1]})`;
  if (a.fn === "count_distinct") return `count(DISTINCT ${col})`;
  return `${a.fn}(${col})`;
}

/** A value as SQL: numbers and booleans bare, text quoted (a `$var` inside stays for expansion). */
function literal(v: string | number | boolean): string {
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return `'${v.replace(/'/g, "''")}'`;
}

function filterSql(f: BuilderFilter): string {
  const col = quoteIdent(f.column);
  switch (f.op) {
    case "is null":
      return `${col} IS NULL`;
    case "is not null":
      return `${col} IS NOT NULL`;
    case "is empty":
      return `${col} = ''`;
    case "is not empty":
      return `${col} != ''`;
    case "in":
    case "not in": {
      const op = f.op.toUpperCase();
      // A multi-value variable expands to its quoted list.
      if (!Array.isArray(f.value)) return `${col} ${op} ('${String(f.value)}')`;
      if (!f.value.length) return f.op === "in" ? "FALSE" : "TRUE";
      return `${col} ${op} (${f.value.map(literal).join(", ")})`;
    }
    case "contains":
      return `${col} LIKE ${literal(`%${String(f.value).replace(/[%_]/g, (m) => `\\${m}`)}%`)}`;
    case "matches":
      return `matches_term(${col}, ${literal(String(f.value))})`;
    case "like":
    case "not like":
      return `${col} ${f.op.toUpperCase()} ${literal(String(f.value))}`;
    default:
      return `${col} ${f.op} ${literal(f.value as string | number | boolean)}`;
  }
}

const UNIT_WORDS: Record<string, string> = { s: "seconds", m: "minutes", h: "hours", d: "days", w: "weeks" };

function bucketSql(bucket: string, time: string): string {
  const col = quoteIdent(time);
  if (bucket === "auto") return `$__timeGroup(${col}, $__interval)`;
  const d = DURATION_BUCKET.exec(bucket);
  if (d) return `date_bin('${d[1]} ${UNIT_WORDS[d[2]]}'::INTERVAL, ${col})`;
  return `date_trunc('${bucket}', ${col})`;
}

/** The SQL a builder describes, with the dashboard macros left in for expansion. */
export function builderSql(b: QueryBuilder): string {
  const select: string[] = [];
  const groups: string[] = [];
  if (b.mode === "trend" && b.time) {
    select.push(`${bucketSql(b.bucket, b.time)} AS "time"`);
    groups.push("1");
  }
  if (b.mode === "list") {
    if (b.time && b.columns.length && !b.columns.includes(b.time)) select.push(quoteIdent(b.time));
    select.push(...(b.columns.length ? b.columns.map(quoteIdent) : ["*"]));
  } else {
    for (const g of b.groupBy) {
      select.push(quoteIdent(g));
      groups.push(String(select.length));
    }
    for (const a of b.aggregates) select.push(`${aggregateSql(a)} AS ${quoteIdent(aggregateAlias(a))}`);
  }
  const where = [...(b.time ? [`$__timeFilter(${quoteIdent(b.time)})`] : []), ...b.filters.map(filterSql)];
  const order = b.orderBy.length
    ? b.orderBy.map((o) => `${quoteIdent(o.column)}${o.desc ? " DESC" : ""}`)
    : b.mode === "trend"
      ? ['"time"']
      : b.mode === "list" && b.time
        ? [`${quoteIdent(b.time)} DESC`]
        : [];
  // A trend's LIMIT would cut across all series, so it has none unless asked (as the Grafana datasource does).
  return [
    `SELECT ${select.join(", ")}`,
    `FROM ${table(b.table)}`,
    where.length ? `WHERE ${where.join("\n  AND ")}` : null,
    groups.length ? `GROUP BY ${groups.join(", ")}` : null,
    order.length ? `ORDER BY ${order.join(", ")}` : null,
    b.limit > 0 ? `LIMIT ${b.limit}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

/** The default mode: rows as they are without aggregates; with them, buckets for a time chart. */
export function defaultMode(hasAggregates: boolean, panelType: string, hasTime: boolean): BuilderMode {
  if (!hasAggregates) return "list";
  return (panelType === "timeseries" || panelType === "stat") && hasTime ? "trend" : "aggregate";
}
