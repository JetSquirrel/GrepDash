// Event deltas: what sets some spans (the slow ones, the failed ones) apart from the rest. For each attribute,
// how often each value occurs among the selected spans and among the others; the attributes whose values
// differ most between the two come first.

import { escapeLiteral, quoteIdent, type ColumnInfo } from "./greptime";
import { TRACES_TABLE, type TraceQuery } from "./traces";

export interface DeltaValue {
  /** null: the span has no value for the attribute. */
  value: string | null;
  /** The share of the selected spans with this value, 0 to 1. */
  selected: number;
  /** The share of the other spans with it. */
  background: number;
}

export interface DeltaAttribute {
  name: string;
  /** The largest difference of share among its values, 0 to 1. */
  score: number;
  values: DeltaValue[];
}

export interface Deltas {
  selected: number;
  background: number;
  attributes: DeltaAttribute[];
}

const VALUES_SHOWN = 5;
/** An attribute with more values than this is a measurement or an id (a response's length, a URL with its query): no value of it describes a group of spans. */
const MAX_VALUES = 50;

/**
 * Compares the rows `isSelected` picks with the others, over the columns named. An attribute that never
 * differs by a hundredth of the spans is left out, and so is one with more than fifty values.
 */
export function eventDeltas(columns: string[], rows: unknown[][], isSelected: (row: unknown[]) => boolean, attributes: string[]): Deltas {
  const picked = rows.map(isSelected);
  const selected = picked.filter(Boolean).length;
  const background = rows.length - selected;
  if (!selected || !background) return { selected, background, attributes: [] };
  const out: DeltaAttribute[] = [];
  for (const name of attributes) {
    const i = columns.indexOf(name);
    if (i < 0) continue;
    const counts = new Map<string | null, [number, number]>();
    rows.forEach((row, r) => {
      const v = row[i];
      const key = v == null || v === "" ? null : typeof v === "object" ? JSON.stringify(v) : String(v);
      let c = counts.get(key);
      if (!c) counts.set(key, (c = [0, 0]));
      c[picked[r] ? 0 : 1]++;
    });
    if (counts.size > MAX_VALUES) continue;
    const values = [...counts].map(([value, [s, b]]): DeltaValue => ({ value, selected: s / selected, background: b / background }));
    const diff = (v: DeltaValue) => Math.abs(v.selected - v.background);
    values.sort((a, b) => diff(b) - diff(a) || b.selected - a.selected);
    const score = values.length ? diff(values[0]) : 0;
    if (score >= 0.01) out.push({ name, score, values: values.slice(0, VALUES_SHOWN) });
  }
  out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return { selected, background, attributes: out };
}

/** The value below which a share `q` of the numbers lie (nearest rank). */
export function quantile(values: number[], q: number): number {
  if (!values.length) return NaN;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

const NOT_ATTRIBUTES = new Set(["timestamp", "timestamp_end", "duration_nano", "trace_id", "span_id", "parent_span_id", "trace_state", "span_events", "span_links", "span_status_message"]);

/** The span columns worth comparing: text, numbers and booleans, without ids, times and JSON. */
export function deltaColumns(cols: ColumnInfo[]): string[] {
  return cols.filter((c) => !NOT_ATTRIBUTES.has(c.name) && /^(string|u?int\d+|float\d+|boolean)$/i.test(c.type)).map((c) => c.name);
}

/** The newest spans the filters pick, with the columns to compare, their duration and status. */
export function deltaSampleSql(q: Pick<TraceQuery, "service" | "operation" | "where" | "sinceSeconds" | "limit" | "table">, attributes: string[]): string {
  const cond = [`"timestamp" >= now() - INTERVAL '${Math.round(q.sinceSeconds)} seconds'`];
  if (q.service) cond.push(`service_name = '${escapeLiteral(q.service)}'`);
  if (q.operation) cond.push(`span_name = '${escapeLiteral(q.operation)}'`);
  if (q.where?.trim()) cond.push(`(${q.where.trim()})`);
  const cols = [...new Set(["duration_nano", "span_status_code", ...attributes])].map(quoteIdent).join(", ");
  return `SELECT ${cols} FROM ${quoteIdent(q.table ?? TRACES_TABLE)} WHERE ${cond.join(" AND ")} ORDER BY "timestamp" DESC LIMIT ${q.limit}`;
}

/** The SQL condition that keeps (or leaves out) the spans with a value of an attribute. */
export function deltaCondition(name: string, value: string | null, exclude: boolean, numeric: boolean): string {
  const col = quoteIdent(name);
  if (value === null) return `${col} IS ${exclude ? "NOT " : ""}NULL`;
  const lit = numeric && Number.isFinite(Number(value)) ? String(Number(value)) : `'${escapeLiteral(value)}'`;
  return exclude ? `(${col} <> ${lit} OR ${col} IS NULL)` : `${col} = ${lit}`;
}
