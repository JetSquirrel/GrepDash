// Result rendering for MCP tools: CSV, JSON or Markdown, cut to a row limit and a byte budget.

import type { ColumnSchema } from "../src/lib/greptime";

export type Format = "csv" | "json" | "markdown";
export const FORMATS: Format[] = ["csv", "json", "markdown"];

export interface Table {
  columns: ColumnSchema[];
  rows: unknown[][];
  /** Rows the query matched, when more than `rows`. */
  matched?: number;
  executionMs?: number;
}

const cell = (v: unknown): string => (v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

function csv(t: Table): string {
  const q = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [t.columns.map((c) => q(c.name)).join(","), ...t.rows.map((r) => r.map((v) => q(cell(v))).join(","))].join("\n");
}

function markdown(t: Table): string {
  const e = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  if (!t.columns.length) return "(no columns)";
  return [
    `| ${t.columns.map((c) => e(c.name)).join(" | ")} |`,
    `| ${t.columns.map(() => "---").join(" | ")} |`,
    ...t.rows.map((r) => `| ${r.map((v) => e(cell(v))).join(" | ")} |`),
  ].join("\n");
}

function json(t: Table, notes: string[]): string {
  const env: Record<string, unknown> = {
    columns: t.columns.map((c) => ({ name: c.name, type: c.data_type })),
    data: t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c.name, r[i] ?? null]))),
    row_count: t.rows.length,
    truncated: notes.length > 0,
  };
  if (t.executionMs != null) env.execution_time_ms = t.executionMs;
  if (notes.length) env.truncation_reason = notes.join(" ");
  return JSON.stringify(env, null, 2);
}

function render(t: Table, format: Format, notes: string[]): string {
  if (format === "json") return json(t, notes);
  const body = format === "csv" ? csv(t) : markdown(t);
  return notes.length ? `${body}\n\n${notes.map((n) => `[${n}]`).join("\n")}` : body;
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * A result as text. Keeps at most `limit` rows, then the longest prefix of them whose whole rendering
 * fits in `budget` bytes. What was dropped is said in the text, so a reader never mistakes a cut result
 * for a complete one.
 */
export function renderTable(t: Table, format: Format, limit: number, budget: number): string {
  const notes: string[] = [];
  const total = Math.max(t.matched ?? 0, t.rows.length);
  let rows = t.rows;
  if (total > limit) {
    rows = rows.slice(0, limit);
    notes.push(`truncated: showing ${limit} of ${total} rows; add a LIMIT or narrow the query`);
  }
  const at = (n: number, extra: string[]) => render({ ...t, rows: rows.slice(0, n) }, format, extra);
  let text = at(rows.length, notes);
  if (bytes(text) <= budget) return text;
  // The longest prefix that fits, its own note included.
  let lo = 0;
  let hi = rows.length;
  const note = (n: number) => [...notes, `truncated: kept ${n} of ${rows.length} rows to fit the ${budget}-byte result budget`];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(at(mid, note(mid))) <= budget) lo = mid;
    else hi = mid - 1;
  }
  text = at(lo, note(lo));
  return bytes(text) <= budget ? text : text.slice(0, budget);
}

/** A JSON value as tool output, cut to the budget with a note when it does not fit. */
export function renderJson(value: unknown, budget: number): string {
  const text = JSON.stringify(value, null, 2);
  if (bytes(text) <= budget) return text;
  return `${text.slice(0, Math.max(0, budget - 120))}\n…\n[truncated: the result exceeded the ${budget}-byte budget]`;
}
