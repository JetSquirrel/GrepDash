import { AGGREGATE_FNS, BUILDER_MODES, checkBuilder, defaultMode, type BuilderFilter, type FilterOp, type QueryBuilder } from "./builder";
import type { Dashboard, Panel, PanelQuery, PanelType, Row, Threshold, Variable } from "./dashboard";

/** What an import made, and what it could not carry over. */
export interface GrafanaImport {
  dashboard: Dashboard;
  notes: string[];
  panels: { converted: number; skipped: number };
}

const TYPE: Record<string, PanelType> = {
  timeseries: "timeseries",
  graph: "timeseries",
  "grafana-piechart-panel": "bar",
  piechart: "bar",
  barchart: "bar",
  bargauge: "bar",
  stat: "stat",
  singlestat: "stat",
  gauge: "stat",
  table: "table",
  "table-old": "table",
  logs: "logs",
  text: "text",
};

/** Grafana units as nsh-o11y formats them. */
const UNITS: Record<string, string> = {
  percent: "percent",
  percentunit: "percentunit",
  ms: "ms",
  s: "s",
  ns: "ns",
  dtdurationms: "ms",
  dtdurations: "s",
  bytes: "bytes",
  decbytes: "decbytes",
  bits: "bits",
  bps: "bits",
  Bps: "decbytes",
  reqps: "reqps",
  rps: "reqps",
  ops: "ops",
  opm: "ops",
  short: "short",
  none: "none",
};

/** Grafana's named colors, as nsh-o11y draws them. */
const COLORS: Record<string, string> = {
  red: "#e34948",
  "dark-red": "#c4162a",
  orange: "#e08a1e",
  "dark-orange": "#c86a0a",
  yellow: "#e0b400",
  green: "#14a37f",
  "dark-green": "#0d7a5f",
  blue: "#2b8fd6",
  purple: "#8b5cf6",
  "semi-dark-red": "#e02f44",
  "semi-dark-orange": "#ff780a",
  "semi-dark-yellow": "#f2cc0c",
  "semi-dark-green": "#37872d",
};

const RANGES: [number, string][] = [
  [300, "5m"],
  [900, "15m"],
  [1800, "30m"],
  [3600, "1h"],
  [10_800, "3h"],
  [21_600, "6h"],
  [43_200, "12h"],
  [86_400, "24h"],
  [172_800, "2d"],
  [604_800, "7d"],
  [2_592_000, "30d"],
];

/** "now-6h" → "6h": the nearest range GrepDash offers. */
export function grafanaRange(from: unknown): string {
  const m = typeof from === "string" ? /^now-(\d+)([smhdwMy])$/.exec(from) : null;
  if (!m) return "1h";
  const unit: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800, M: 2_592_000, y: 31_536_000 };
  const secs = Number(m[1]) * unit[m[2]];
  return RANGES.reduce((best, r) => (Math.abs(Math.log(r[0] / secs)) < Math.abs(Math.log(best[0] / secs)) ? r : best))[1];
}

function grafanaRefresh(r: unknown): string {
  if (typeof r !== "string" || !r) return "off";
  const m = /^(\d+)([smh])$/.exec(r);
  if (!m) return "off";
  const s = Number(m[1]) * ({ s: 1, m: 60, h: 3600 } as Record<string, number>)[m[2]];
  return s <= 5 ? "5s" : s <= 10 ? "10s" : s <= 30 ? "30s" : "1m";
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "panel";

function datasourceType(ds: unknown): string {
  if (!ds) return "";
  if (typeof ds === "string") return ds.toLowerCase();
  if (typeof ds === "object") return String((ds as { type?: string; uid?: string }).type ?? (ds as { uid?: string }).uid ?? "").toLowerCase();
  return "";
}

function thresholdsOf(p: any): Threshold[] {
  const steps = p?.fieldConfig?.defaults?.thresholds?.steps;
  if (!Array.isArray(steps)) return [];
  return steps
    .filter((s: any) => typeof s?.value === "number")
    .map((s: any) => ({ value: s.value, color: COLORS[s.color] ?? (typeof s.color === "string" && s.color.startsWith("#") ? s.color : "#e34948") }));
}

/** The GreptimeDB Grafana datasource's builder operators, as the GrepDash builder names them. */
const BUILDER_OPS: Record<string, FilterOp> = {
  "=": "=",
  "!=": "!=",
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",
  LIKE: "like",
  "NOT LIKE": "not like",
  IN: "in",
  "NOT IN": "not in",
  "IS NULL": "is null",
  "IS NOT NULL": "is not null",
  "IS EMPTY": "is empty",
  "IS NOT EMPTY": "is not empty",
  "@@": "matches",
};
const TIME_RANGE_OP = /^WITH ?IN DASHBOARD TIME RANGE$/i;

/**
 * A query made in the GreptimeDB Grafana datasource's builder (`editorType: "builder"`) as a GrepDash
 * builder, or null when it cannot be carried over faithfully (the raw SQL is used then).
 */
function builderOf(o: any, type: PanelType, title: string, notes: string[]): QueryBuilder | null {
  if (!o || typeof o.table !== "string" || !o.table) return null;
  const columns: any[] = Array.isArray(o.columns) ? o.columns : [];
  const timeCol = columns.find((c) => /time/i.test(String(c?.hint ?? "")))?.name;
  const filters: BuilderFilter[] = [];
  let rangeCol: string | undefined;
  for (const f of Array.isArray(o.filters) ? o.filters : []) {
    const op = String(f?.operator ?? "").toUpperCase();
    if (TIME_RANGE_OP.test(op)) {
      rangeCol = f.key;
      continue;
    }
    const mapped = BUILDER_OPS[op];
    if (!mapped || typeof f?.key !== "string") {
      notes.push(`"${title}": a builder filter (${f?.key ?? "?"} ${f?.operator ?? "?"}) has no GrepDash equivalent; its raw SQL was used`);
      return null;
    }
    if (String(f.condition ?? "AND").toUpperCase() === "OR") {
      notes.push(`"${title}": the builder ORs filters, which GrepDash's builder does not; its raw SQL was used`);
      return null;
    }
    const raw = f.value;
    const value = Array.isArray(raw) ? raw.map((x: unknown) => (typeof x === "number" ? x : String(x))) : raw === undefined || raw === null || raw === "" ? undefined : typeof raw === "number" || typeof raw === "boolean" ? raw : String(raw);
    filters.push({ column: f.key, op: mapped, value });
  }
  const aggregates = (Array.isArray(o.aggregates) ? o.aggregates : []).map((a: any) => ({ fn: String(a?.aggregateType ?? "").toLowerCase(), column: a?.column && a.column !== "*" ? String(a.column) : undefined, alias: a?.alias || undefined }));
  if (aggregates.some((a: { fn: string }) => !(AGGREGATE_FNS as string[]).includes(a.fn))) return null;
  const time = timeCol ?? rangeCol;
  const mode = BUILDER_MODES.includes(o.mode) ? o.mode : defaultMode(aggregates.length > 0, type, !!time);
  const b: QueryBuilder = {
    table: typeof o.database === "string" && o.database ? `${o.database}.${o.table}` : o.table,
    mode,
    time,
    bucket: "auto",
    columns: mode === "list" ? columns.map((c) => c?.name).filter((n): n is string => typeof n === "string" && n !== time) : [],
    aggregates,
    groupBy: Array.isArray(o.groupBy) ? o.groupBy.map(String) : [],
    filters,
    orderBy: (Array.isArray(o.orderBy) ? o.orderBy : []).filter((x: any) => x?.name).map((x: any) => ({ column: String(x.name), desc: String(x.dir).toUpperCase() === "DESC" })),
    limit: Number(o.limit) > 0 ? Math.round(Number(o.limit)) : 0,
  };
  return checkBuilder(b).length ? null : b;
}

const noEquivalent = (title: string, ds: string) => `"${title}": a ${ds} query has no GreptimeDB equivalent here; rewrite it as SQL or PromQL`;

function queriesOf(p: any, title: string, notes: string[], type: PanelType = "timeseries"): PanelQuery[] {
  const out: PanelQuery[] = [];
  for (const t of Array.isArray(p.targets) ? p.targets : []) {
    if (t?.hide) continue;
    const ds = datasourceType(t.datasource ?? p.datasource);
    const legend = typeof t.legendFormat === "string" && t.legendFormat && t.legendFormat !== "__auto" ? t.legendFormat : undefined;
    // LogQL sits in `expr`, as PromQL does: only the datasource tells them apart.
    if (/loki/.test(ds)) {
      notes.push(noEquivalent(title, ds));
      continue;
    }
    const builder = t.editorType === "builder" ? builderOf(t.builderOptions, type, title, notes) : null;
    if (builder) out.push({ builder, legend });
    else if (typeof t.expr === "string" && t.expr.trim()) out.push({ promql: t.expr.trim(), legend });
    else if (typeof t.rawSql === "string" && t.rawSql.trim()) out.push({ sql: t.rawSql.trim(), legend });
    else if (typeof t.sql === "string" && t.sql.trim()) out.push({ sql: t.sql.trim(), legend });
    else if (typeof t.query === "string" && t.query.trim() && /select/i.test(t.query)) out.push({ sql: t.query.trim(), legend });
    else if (/elastic|influx|cloudwatch|tempo|jaeger/.test(ds)) notes.push(noEquivalent(title, ds));
    else if (t.expr !== undefined || t.rawSql !== undefined) notes.push(`"${title}": an empty query was left out`);
  }
  return out;
}

function variablesOf(list: any[], notes: string[]): Variable[] {
  const out: Variable[] = [];
  for (const v of list) {
    if (!v?.name) continue;
    const current = v.multi && Array.isArray(v.current?.value) ? v.current.value.map(String) as string[] : typeof v.current?.value === "string" && v.current.value !== "$__all" ? v.current.value : undefined;
    const base = { name: String(v.name), label: v.label || undefined, all: !!v.includeAll, ...(v.multi ? { multi: true } : {}), default: current };
    // Loki's label_values reads as PromQL's: only the datasource tells them apart.
    if (v.type === "query" && /loki/.test(datasourceType(v.datasource))) {
      const known: unknown[] = [...(Array.isArray(v.options) ? v.options.map((o: any) => o?.value) : []), ...(Array.isArray(current) ? current : [current])];
      out.push({ ...base, values: [...new Set(known.filter((x): x is string => typeof x === "string" && x !== "" && x !== "$__all"))] });
      notes.push(`variable $${v.name}: a loki query has no GreptimeDB equivalent here; it keeps the values the dashboard was saved with. Rewrite it as SQL or label_values to list the current ones`);
    } else if (v.type === "custom") {
      const values = String(v.query ?? "")
        .split(",")
        .map((s) => s.trim().replace(/^.* : /, ""))
        .filter(Boolean);
      out.push({ ...base, values });
    } else if (v.type === "interval") {
      notes.push(`variable $${v.name} (an interval) became $__interval; GrepDash picks the step from the time range`);
    } else if (v.type === "constant" || v.type === "textbox") {
      out.push({ ...base, values: [String(v.query ?? v.current?.value ?? "")] });
    } else if (v.type === "query" && v.query && typeof v.query === "object" && /^(databases|tables|columns|columnValues)$/.test(v.query.queryType ?? v.query.type ?? "")) {
      // The GreptimeDB Grafana datasource's guided variable queries.
      const q = v.query;
      const kind = q.queryType ?? q.type;
      const table = q.table ? (q.database ? `${q.database}.${q.table}` : String(q.table)) : "";
      if (kind === "databases") out.push({ ...base, databases: true });
      else if (kind === "tables") {
        if (q.database) notes.push(`variable ${v.name}: lists the dashboard's database's tables, not ${q.database}'s`);
        out.push({ ...base, tables: true });
      } else if (kind === "columns" && table) out.push({ ...base, columns: table });
      else if (kind === "columnValues" && table && q.column) out.push({ ...base, table, column: String(q.column) });
      else notes.push(`variable ${v.name}: its ${kind} query names no table`);
    } else if (v.type === "query") {
      const q = typeof v.query === "string" ? v.query : (v.query?.rawSql ?? v.query?.query ?? v.definition ?? "");
      if (/^\s*label_values\(/.test(q)) out.push({ ...base, promql: q.trim() });
      else if (/select/i.test(q)) out.push({ ...base, query: q.trim() });
      else {
        notes.push(`variable $${v.name}: its query (${String(q).slice(0, 60)}) was kept as a fixed value`);
        out.push({ ...base, values: Array.isArray(current) ? current : [current ?? ""] });
      }
    } else if (v.type === "datasource" || v.type === "adhoc") {
      notes.push(`variable $${v.name} (${v.type}) is not needed: GrepDash queries its own connection`);
    } else notes.push(`variable $${v.name} (${v.type}) is not supported`);
  }
  return out;
}

/** A Grafana dashboard (its JSON model, or an export with `dashboard` inside) as a GrepDash dashboard. */
export function importGrafana(json: string): GrafanaImport {
  let doc: any;
  try {
    doc = JSON.parse(json);
  } catch (e) {
    throw new Error(`Not JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (doc?.dashboard?.panels) doc = doc.dashboard;
  if (!doc || (!Array.isArray(doc.panels) && !Array.isArray(doc.rows))) throw new Error("No panels: this is not a Grafana dashboard's JSON");
  const notes: string[] = [];
  let converted = 0;
  let skipped = 0;
  const ids = new Set<string>();
  const uniqueId = (title: string) => {
    let id = slug(title);
    for (let n = 2; ids.has(id); n++) id = `${slug(title)}_${n}`;
    ids.add(id);
    return id;
  };

  const toPanel = (p: any): Panel | null => {
    const title = String(p.title || p.type || "panel");
    const type = TYPE[p.type];
    if (!type) {
      skipped++;
      notes.push(`"${title}": ${p.type} panels are not supported and were left out`);
      return null;
    }
    const before = notes.length;
    const queries = type === "text" ? [] : queriesOf(p, title, notes, type);
    if (type !== "text" && !queries.length) {
      skipped++;
      // A note about why (a Loki query, say) says more than this one.
      if (notes.length === before) notes.push(`"${title}": no PromQL or SQL query to carry over`);
      return null;
    }
    converted++;
    const unit = p.fieldConfig?.defaults?.unit ?? p.format ?? p.yaxes?.[0]?.format;
    if (unit && !UNITS[unit]) notes.push(`"${title}": unit ${unit} shows as a plain number`);
    const d = p.fieldConfig?.defaults ?? {};
    return {
      id: uniqueId(title),
      title,
      type,
      width: Math.min(24, Math.max(1, Number(p.gridPos?.w) || (type === "stat" ? 6 : 12))),
      height: Math.min(40, Math.max(2, Number(p.gridPos?.h) || (type === "stat" ? 4 : 8))),
      description: p.description || undefined,
      unit: unit ? UNITS[unit] : undefined,
      decimals: typeof d.decimals === "number" ? d.decimals : undefined,
      min: typeof d.min === "number" ? d.min : undefined,
      max: typeof d.max === "number" ? d.max : undefined,
      stacked: d.custom?.stacking?.mode === "normal" || p.stack === true || undefined,
      thresholds: type === "timeseries" || type === "stat" ? thresholdsOf(p) : [],
      queries,
      content: type === "text" ? String(p.options?.content ?? p.content ?? "") : undefined,
      line: 0,
      endLine: 0,
    };
  };

  const byPosition = (a: any, b: any) => (a.gridPos?.y ?? 0) - (b.gridPos?.y ?? 0) || (a.gridPos?.x ?? 0) - (b.gridPos?.x ?? 0);
  const rows: Row[] = [];
  let current: Row = { title: "", collapsed: false, panels: [] };
  rows.push(current);
  if (Array.isArray(doc.panels)) {
    for (const p of [...doc.panels].sort(byPosition)) {
      if (p.type === "row") {
        current = { title: String(p.title || "Row"), collapsed: !!p.collapsed, panels: [] };
        rows.push(current);
        // A collapsed row keeps its panels inside it.
        for (const inner of [...(p.panels ?? [])].sort(byPosition)) {
          const panel = toPanel(inner);
          if (panel) current.panels.push(panel);
        }
        continue;
      }
      const panel = toPanel(p);
      if (panel) current.panels.push(panel);
    }
  } else {
    // Dashboards from before Grafana 5 keep panels in rows.
    for (const r of doc.rows) {
      current = { title: String(r.title || ""), collapsed: !!r.collapse, panels: [] };
      rows.push(current);
      for (const p of r.panels ?? []) {
        const panel = toPanel({ ...p, gridPos: { w: Math.round(((p.span ?? 12) / 12) * 24), h: 8 } });
        if (panel) current.panels.push(panel);
      }
    }
  }

  const variables = variablesOf(doc.templating?.list ?? [], notes);
  if (doc.annotations?.list?.some((a: any) => !a.builtIn)) notes.push("annotations were left out");
  if (doc.links?.length) notes.push("dashboard links were left out");

  return {
    dashboard: {
      id: slug(String(doc.uid || doc.title || "imported")).replace(/_/g, "-"),
      title: String(doc.title || "Imported dashboard"),
      description: doc.description || undefined,
      timeRange: grafanaRange(doc.time?.from),
      refresh: grafanaRefresh(doc.refresh),
      tags: Array.isArray(doc.tags) ? doc.tags.map(String) : [],
      variables,
      rows: rows.filter((r) => r.panels.length || r.title),
    },
    notes,
    panels: { converted, skipped },
  };
}
