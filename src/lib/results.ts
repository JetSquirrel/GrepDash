import type { ArrayData, SeriesOptions } from "nsh-o11y";
import { isNumericType, timestampScale, toMillis, type ColumnSchema, type PromSeries } from "./greptime";

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function formatDateTime(ms: number, dateOnly = false): string {
  const d = new Date(ms);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  if (dateOnly) return date;
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** A short "3m ago" for recent times, the date-time past a day. */
export function formatAgo(ms: number, now = Date.now()): string {
  const s = Math.round((now - ms) / 1000);
  if (s < 0) return formatDateTime(ms);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return formatDateTime(ms).slice(0, 16);
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "–";
  if (ms < 1) return `${Math.round(ms * 1000)}µs`;
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Number.isInteger(n)) return n.toLocaleString("en-US");
  const a = Math.abs(n);
  return a >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : a >= 1 ? String(Math.round(n * 1e4) / 1e4) : String(Number(n.toPrecision(6)));
}

/** How a cell shows in a table: timestamps as local date-times, JSON compact, the rest as text. */
export function formatCell(v: unknown, col: ColumnSchema): string {
  if (v == null) return "NULL";
  const scale = timestampScale(col.data_type);
  if (scale !== undefined) {
    const ms = toMillis(v, scale);
    if (!Number.isNaN(ms)) return formatDateTime(ms, col.data_type === "Date");
  }
  if (typeof v === "object") return JSON.stringify(v);
  // 18.458333333333332 → 18.4583333333: twelve significant digits drop the binary rounding noise.
  if (typeof v === "number" && !Number.isInteger(v)) return String(Number(v.toPrecision(12)));
  return String(v);
}

/** A starting width for a column, from its title and the widest of its first rows. */
export function columnWidth(col: ColumnSchema, cells: string[][], i: number): number {
  let w = Math.max(col.name.length, col.data_type.length * 0.8);
  for (let r = 0; r < Math.min(cells.length, 200); r++) w = Math.max(w, Math.min(cells[r][i]?.length ?? 0, 80));
  return Math.round(Math.min(Math.max(w * 7.4 + 28, 72), 520));
}

// ---------------------------------------------------------------- export

export type ExportFormat = "csv" | "tsv" | "json" | "markdown";

const csvCell = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function exportRows(columns: ColumnSchema[], rows: unknown[][], format: ExportFormat): string {
  const cells = rows.map((r) => columns.map((c, i) => (r[i] == null ? "" : formatCell(r[i], c))));
  switch (format) {
    case "csv":
      return [columns.map((c) => csvCell(c.name)).join(","), ...cells.map((r) => r.map(csvCell).join(","))].join("\n");
    case "tsv":
      return [columns.map((c) => c.name).join("\t"), ...cells.map((r) => r.map((s) => s.replace(/[\t\n]/g, " ")).join("\t"))].join("\n");
    case "markdown": {
      const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
      return [
        `| ${columns.map((c) => esc(c.name)).join(" | ")} |`,
        `| ${columns.map(() => "---").join(" | ")} |`,
        ...cells.map((r) => `| ${r.map(esc).join(" | ")} |`),
      ].join("\n");
    }
    case "json":
      return JSON.stringify(rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.name, r[i] ?? null]))), null, 2);
  }
}

// ---------------------------------------------------------------- charts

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

export interface SeriesStats {
  last: number;
  min: number;
  max: number;
  mean: number;
}

export function seriesStats(values: [number, string][]): SeriesStats {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let n = 0;
  let last = NaN;
  for (const [, s] of values) {
    const v = Number(s);
    if (!Number.isFinite(v)) continue;
    min = Math.min(min, v);
    max = Math.max(max, v);
    sum += v;
    n++;
    last = v;
  }
  return n ? { last, min, max, mean: sum / n } : { last: NaN, min: NaN, max: NaN, mean: NaN };
}
