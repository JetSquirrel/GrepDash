import type { ArrayData, SeriesOptions } from "nsh-o11y";
import { isNumericType, timestampScale, toMillis, type ColumnSchema, type PromSeries } from "./greptime";

/** How a cell shows in a table: timestamps as local date-times, the rest as text. */
export function formatCell(v: unknown, col: ColumnSchema): string {
  if (v == null) return "NULL";
  const scale = timestampScale(col.data_type);
  if (scale !== undefined) {
    const ms = toMillis(v, scale);
    if (!Number.isNaN(ms)) return formatDateTime(ms, col.data_type === "Date");
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function formatDateTime(ms: number, dateOnly = false): string {
  const d = new Date(ms);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  if (dateOnly) return date;
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export interface ChartableResult {
  data: ArrayData;
  series: SeriesOptions[];
}

/**
 * A result set as a chart, when it has a timestamp column and at least one numeric column. Rows are
 * grouped into one series per numeric column and per combination of the string columns (the tags), the
 * way a `GROUP BY host` query reads.
 */
export function chartFromRecords(columns: ColumnSchema[], rows: unknown[][], maxSeries = 24): ChartableResult | null {
  const timeIdx = columns.findIndex((c) => timestampScale(c.data_type) !== undefined);
  if (timeIdx < 0) return null;
  const scale = timestampScale(columns[timeIdx].data_type)!;
  const valueIdx = columns.map((c, i) => (i !== timeIdx && isNumericType(c.data_type) ? i : -1)).filter((i) => i >= 0);
  if (!valueIdx.length) return null;
  const tagIdx = columns.map((c, i) => (i !== timeIdx && c.data_type === "String" ? i : -1)).filter((i) => i >= 0);

  // One sample per distinct time, in order; each series has a value or NaN at each.
  const times = new Map<number, number>();
  const points: { t: number; key: string; v: number }[] = [];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const t = toMillis(row[timeIdx], scale);
    if (Number.isNaN(t)) continue;
    times.set(t, 0);
    const tags = tagIdx.map((i) => `${columns[i].name}=${row[i]}`).join(", ");
    for (const vi of valueIdx) {
      const key = valueIdx.length > 1 || !tags ? (tags ? `${columns[vi].name} {${tags}}` : columns[vi].name) : tags;
      if (!seen.has(key)) {
        if (seen.size >= maxSeries) continue;
        seen.add(key);
        keys.push(key);
      }
      const raw = row[vi];
      points.push({ t, key, v: raw == null ? NaN : Number(raw) });
    }
  }
  if (!times.size || !keys.length) return null;
  const x = [...times.keys()].sort((a, b) => a - b);
  x.forEach((t, i) => times.set(t, i));
  const seriesIdx = new Map(keys.map((k, i) => [k, i]));
  const ys = keys.map(() => new Float64Array(x.length).fill(NaN));
  for (const p of points) {
    const s = seriesIdx.get(p.key);
    if (s !== undefined) ys[s][times.get(p.t)!] = p.v;
  }
  return { data: { x: Float64Array.from(x), ys }, series: keys.map((label) => ({ label, width: 1.25 })) };
}

/** A PromQL matrix as a chart: all series on the query's step grid, NaN where one has no sample. */
export function chartFromMatrix(result: PromSeries[], start: number, end: number, step: number, maxSeries = 50): ChartableResult {
  const n = Math.floor((end - start) / step) + 1;
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = (start + i * step) * 1000;
  const shown = result.slice(0, maxSeries);
  const ys = shown.map((s) => {
    const y = new Float64Array(n).fill(NaN);
    for (const [t, v] of s.values) {
      const i = Math.round((t - start) / step);
      if (i >= 0 && i < n) y[i] = Number(v);
    }
    return y;
  });
  return { data: { x, ys }, series: shown.map((s) => ({ label: seriesLabel(s.metric), width: 1.25 })) };
}

export function seriesLabel(metric: Record<string, string>): string {
  const { __name__, ...labels } = metric;
  const inner = Object.entries(labels)
    .map(([k, v]) => `${k}="${v}"`)
    .join(", ");
  return `${__name__ ?? ""}${inner ? `{${inner}}` : ""}` || "value";
}
