import { HclError, parseHcl, writeHcl, type HclBlock, type HclBody, type HclValue, type WriteBlock } from "./hcl";

/**
 * Dashboards as HCL:
 *
 *   dashboard "service" {
 *     title      = "Service overview"
 *     time_range = "1h"
 *     refresh    = "30s"
 *
 *     variable "host" {
 *       multi = true
 *       query = "SELECT DISTINCT host FROM host_stats ORDER BY host"
 *       all   = true
 *     }
 *
 *     row "Traffic" {
 *       panel "rps" {
 *         type   = "timeseries"
 *         width  = 12          # of 24 columns
 *         height = 8           # rows of 30 points
 *         unit   = "reqps"
 *         query {
 *           promql = "sum by (host) (rate(http_requests_total{host=~\"$host\"}[$__rate_interval]))"
 *           legend = "{{host}}"
 *         }
 *       }
 *     }
 *   }
 *
 * Panels outside a row go in an untitled row at the top. A panel's single query can be written as its own
 * `promql = …` or `sql = …` attribute.
 */

export type PanelType = "timeseries" | "stat" | "table" | "logs" | "text" | "bar";
export const PANEL_TYPES: PanelType[] = ["timeseries", "stat", "table", "logs", "bar", "text"];

export interface PanelQuery {
  promql?: string;
  sql?: string;
  /** Series names: `{{label}}` takes a label's (or a column's) value. */
  legend?: string;
}

export interface Threshold {
  value: number;
  color: string;
}

export interface Panel {
  id: string;
  title: string;
  type: PanelType;
  /** Of 24 columns. */
  width: number;
  /** In rows of 30 points. */
  height: number;
  description?: string;
  unit?: string;
  decimals?: number;
  min?: number;
  max?: number;
  stacked?: boolean;
  thresholds: Threshold[];
  queries: PanelQuery[];
  /** Text panels: their text. */
  content?: string;
  line: number;
}

export interface Row {
  title: string;
  collapsed: boolean;
  panels: Panel[];
}

export interface Variable {
  name: string;
  label?: string;
  /** Fixed choices. */
  values?: string[];
  /** SQL whose first column gives the choices. */
  query?: string;
  /** label_values(metric, label) as PromQL dashboards write it. */
  promql?: string;
  /** An "All" choice: `$name` reads `.*` (regex) for PromQL and stays out of SQL. */
  all: boolean;
  multi?: boolean;
  default?: string | string[];
}

export interface Dashboard {
  id: string;
  title: string;
  description?: string;
  timeRange: string;
  refresh: string;
  tags: string[];
  variables: Variable[];
  rows: Row[];
}

export interface ParseResult {
  dashboard: Dashboard | null;
  errors: { message: string; line: number }[];
  warnings: { message: string; line: number }[];
}

const RANGE_IDS = new Set(["5m", "15m", "30m", "1h", "3h", "6h", "12h", "24h", "2d", "7d", "30d"]);
const REFRESH_IDS = new Set(["off", "5s", "10s", "30s", "1m"]);

class Reader {
  errors: { message: string; line: number }[] = [];
  warnings: { message: string; line: number }[] = [];
  constructor(
    private body: HclBody,
    private where: string,
    private known: string[],
  ) {
    for (const [k, a] of Object.entries(body.attrs)) if (!known.includes(k)) this.warnings.push({ message: `${where}: unknown attribute ${k}`, line: a.line });
  }
  private get(k: string) {
    return this.body.attrs[k];
  }
  str(k: string, def?: string): string | undefined {
    const a = this.get(k);
    if (!a) return def;
    if (typeof a.value === "string") return a.value;
    if (typeof a.value === "number") return String(a.value);
    this.errors.push({ message: `${this.where}: ${k} must be a string`, line: a.line });
    return def;
  }
  num(k: string, def?: number, min = -Infinity, max = Infinity): number | undefined {
    const a = this.get(k);
    if (!a) return def;
    if (typeof a.value !== "number" || a.value < min || a.value > max) {
      this.errors.push({ message: `${this.where}: ${k} must be a number${Number.isFinite(min) ? ` from ${min} to ${max}` : ""}`, line: a.line });
      return def;
    }
    return a.value;
  }
  bool(k: string, def = false): boolean {
    const a = this.get(k);
    if (!a) return def;
    if (typeof a.value !== "boolean") {
      this.errors.push({ message: `${this.where}: ${k} must be true or false`, line: a.line });
      return def;
    }
    return a.value;
  }
  list(k: string): HclValue[] | undefined {
    const a = this.get(k);
    if (!a) return undefined;
    if (!Array.isArray(a.value)) {
      this.errors.push({ message: `${this.where}: ${k} must be a list`, line: a.line });
      return undefined;
    }
    return a.value;
  }
  line(k: string) {
    return this.get(k)?.line ?? 0;
  }
}

function readPanel(b: HclBlock, all: ParseResult): Panel {
  const id = b.labels[0] ?? `panel_${b.line}`;
  const r = new Reader(b.body, `panel "${id}"`, ["title", "type", "width", "height", "description", "unit", "decimals", "min", "max", "stacked", "thresholds", "promql", "sql", "legend", "content"]);
  const type = (r.str("type", "timeseries") ?? "timeseries") as PanelType;
  if (!PANEL_TYPES.includes(type)) r.errors.push({ message: `panel "${id}": type must be one of ${PANEL_TYPES.join(", ")}`, line: r.line("type") });
  const queries: PanelQuery[] = [];
  const promql = r.str("promql");
  const sql = r.str("sql");
  if (promql !== undefined) queries.push({ promql, legend: r.str("legend") });
  if (sql !== undefined) queries.push({ sql, legend: r.str("legend") });
  for (const q of b.body.blocks) {
    if (q.type !== "query") {
      r.warnings.push({ message: `panel "${id}": unknown block ${q.type}`, line: q.line });
      continue;
    }
    const qr = new Reader(q.body, `panel "${id}" query`, ["promql", "sql", "legend"]);
    const qp = qr.str("promql");
    const qs = qr.str("sql");
    if ((qp === undefined) === (qs === undefined)) qr.errors.push({ message: `panel "${id}": a query has either promql or sql`, line: q.line });
    queries.push({ promql: qp, sql: qs, legend: qr.str("legend") });
    all.errors.push(...qr.errors);
    all.warnings.push(...qr.warnings);
  }
  if (type !== "text" && !queries.length) r.errors.push({ message: `panel "${id}": no query (promql = …, sql = …, or query { … })`, line: b.line });
  const thresholds: Threshold[] = [];
  for (const t of r.list("thresholds") ?? []) {
    if (t && typeof t === "object" && !Array.isArray(t) && typeof t.value === "number") thresholds.push({ value: t.value, color: typeof t.color === "string" ? t.color : "#e34948" });
    else r.errors.push({ message: `panel "${id}": a threshold is { value = 90, color = "#e34948" }`, line: r.line("thresholds") });
  }
  all.errors.push(...r.errors);
  all.warnings.push(...r.warnings);
  return {
    id,
    title: r.str("title", id.replace(/[_-]/g, " ")) ?? id,
    type,
    width: Math.round(r.num("width", type === "stat" ? 6 : 12, 1, 24) ?? 12),
    height: Math.round(r.num("height", type === "stat" ? 4 : 8, 2, 40) ?? 8),
    description: r.str("description"),
    unit: r.str("unit"),
    decimals: r.num("decimals", undefined, 0, 10),
    min: r.num("min"),
    max: r.num("max"),
    stacked: r.bool("stacked"),
    thresholds,
    queries,
    content: r.str("content"),
    line: b.line,
  };
}

export function parseDashboard(src: string): ParseResult {
  const out: ParseResult = { dashboard: null, errors: [], warnings: [] };
  let body: HclBody;
  try {
    body = parseHcl(src);
  } catch (e) {
    if (e instanceof HclError) out.errors.push({ message: e.message.replace(/^line \d+: /, ""), line: e.line });
    else out.errors.push({ message: String(e), line: 0 });
    return out;
  }
  const blocks = body.blocks.filter((b) => b.type === "dashboard");
  if (blocks.length !== 1) {
    out.errors.push({ message: blocks.length ? "one dashboard block per dashboard" : 'no dashboard "name" { … } block', line: blocks[1]?.line ?? 1 });
    return out;
  }
  const d = blocks[0];
  const r = new Reader(d.body, "dashboard", ["title", "description", "time_range", "refresh", "tags"]);
  const timeRange = r.str("time_range", "1h")!;
  if (!RANGE_IDS.has(timeRange)) r.errors.push({ message: `time_range must be one of ${[...RANGE_IDS].join(", ")}`, line: r.line("time_range") });
  const refresh = r.str("refresh", "off")!;
  if (!REFRESH_IDS.has(refresh)) r.errors.push({ message: `refresh must be one of ${[...REFRESH_IDS].join(", ")}`, line: r.line("refresh") });
  const variables: Variable[] = [];
  const rows: Row[] = [];
  const loose: Panel[] = [];
  const ids = new Set<string>();
  const addPanel = (p: Panel, into: Panel[]) => {
    if (ids.has(p.id)) out.errors.push({ message: `two panels are named "${p.id}"`, line: p.line });
    ids.add(p.id);
    into.push(p);
  };
  for (const b of d.body.blocks) {
    if (b.type === "panel") addPanel(readPanel(b, out), loose);
    else if (b.type === "row") {
      const rr = new Reader(b.body, `row "${b.labels[0] ?? ""}"`, ["collapsed"]);
      const row: Row = { title: b.labels[0] ?? "", collapsed: rr.bool("collapsed"), panels: [] };
      for (const pb of b.body.blocks) {
        if (pb.type === "panel") addPanel(readPanel(pb, out), row.panels);
        else rr.warnings.push({ message: `row "${row.title}": unknown block ${pb.type}`, line: pb.line });
      }
      out.errors.push(...rr.errors);
      out.warnings.push(...rr.warnings);
      rows.push(row);
    } else if (b.type === "variable") {
      const name = b.labels[0];
      const vr = new Reader(b.body, `variable "${name}"`, ["label", "values", "query", "promql", "all", "multi", "default"]);
      if (!name || !/^\w+$/.test(name)) vr.errors.push({ message: "a variable is named with letters, digits and _", line: b.line });
      const values = vr.list("values")?.map(String);
      const query = vr.str("query");
      const promql = vr.str("promql");
      if (!values && !query && !promql) vr.errors.push({ message: `variable "${name}": give values, query (SQL) or promql (label_values(metric, label))`, line: b.line });
      const multi = vr.bool("multi");
      const initial = multi && Array.isArray(b.body.attrs.default?.value) ? vr.list("default")?.map(String) : vr.str("default");
      variables.push({ name: name ?? "", label: vr.str("label"), values, query, promql, all: vr.bool("all"), ...(multi ? { multi } : {}), default: initial });
      out.errors.push(...vr.errors);
      out.warnings.push(...vr.warnings);
    } else out.warnings.push({ message: `dashboard: unknown block ${b.type}`, line: b.line });
  }
  out.errors.push(...r.errors);
  out.warnings.push(...r.warnings);
  if (loose.length) rows.unshift({ title: "", collapsed: false, panels: loose });
  out.dashboard = {
    id: d.labels[0] ?? "dashboard",
    title: r.str("title", d.labels[0] ?? "Dashboard")!,
    description: r.str("description"),
    timeRange: RANGE_IDS.has(timeRange) ? timeRange : "1h",
    refresh: REFRESH_IDS.has(refresh) ? refresh : "off",
    tags: (r.list("tags") ?? []).map(String),
    variables,
    rows,
  };
  return out;
}

// ---------------------------------------------------------------- writing

function panelBlock(p: Panel): WriteBlock {
  const single = p.queries.length === 1 && !p.queries[0].legend;
  return {
    type: "panel",
    labels: [p.id],
    attrs: [
      ["title", p.title],
      ["type", p.type],
      ["width", p.width],
      ["height", p.height],
      ["description", p.description],
      ["unit", p.unit],
      ["decimals", p.decimals],
      ["min", p.min],
      ["max", p.max],
      ["stacked", p.stacked || undefined],
      ["thresholds", p.thresholds.length ? p.thresholds.map((t) => ({ value: t.value, color: t.color })) : undefined],
      ["content", p.content],
      ...((single ? [p.queries[0].promql !== undefined ? ["promql", p.queries[0].promql] : ["sql", p.queries[0].sql]] : []) as [string, HclValue][]),
    ],
    blocks: single
      ? []
      : p.queries.map((q) => ({
          type: "query",
          attrs: [q.promql !== undefined ? ["promql", q.promql] : ["sql", q.sql], ["legend", q.legend]] as [string, HclValue | undefined][],
        })),
  };
}

export function dashboardToHcl(d: Dashboard): string {
  const blocks: WriteBlock[] = [
    ...d.variables.map((v) => ({
      type: "variable",
      labels: [v.name],
      attrs: [
        ["label", v.label],
        ["values", v.values],
        ["query", v.query],
        ["promql", v.promql],
        ["all", v.all || undefined],
        ["multi", v.multi || undefined],
        ["default", v.default],
      ] as [string, HclValue | undefined][],
    })),
    ...d.rows.flatMap((r) =>
      r.title ? [{ type: "row", labels: [r.title], attrs: [["collapsed", r.collapsed || undefined]] as [string, HclValue | undefined][], blocks: r.panels.map(panelBlock) }] : r.panels.map(panelBlock),
    ),
  ];
  return `${writeHcl([
    {
      type: "dashboard",
      labels: [d.id],
      attrs: [
        ["title", d.title],
        ["description", d.description],
        ["tags", d.tags.length ? d.tags : undefined],
        ["time_range", d.timeRange],
        ["refresh", d.refresh === "off" ? undefined : d.refresh],
      ],
      blocks,
    },
  ])}\n`;
}

// ---------------------------------------------------------------- macros and variables

export interface QueryContext {
  /** Unix ms. */
  from: number;
  to: number;
  /** The step, seconds. */
  step: number;
  /** Variable values; ALL for an "All" choice. */
  vars: Record<string, string | string[]>;
}

export const ALL = "$__all";

const promDuration = (s: number) => (s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${Math.max(1, Math.round(s))}s`);

/** `$var`, `${var}` and `[[var]]`, as Grafana writes them. */
const variableToken = /\$\{\w+(?::\w+)?\}|\[\[\w+(?::\w+)?\]\]|\$\w+/g;

function reference(token: string) {
  const [name, format] = token.replace(/^\$\{|\}$|^\[\[|\]\]$|^\$/g, "").split(":");
  return { name, format };
}

const sqlLiteral = (s: string) => "'" + s.replace(/'/g, "''") + "'";
const promString = (s: string) => JSON.stringify(s).slice(1, -1);
const regexLiteral = (s: string) => s.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");

function formatValues(list: string[], format: string) {
  switch (format) {
    case "regex": return list.length ? "(" + list.map(regexLiteral).join("|") + ")" : "a^";
    case "pipe": return list.join("|");
    case "sqlstring": return list.length ? list.map(sqlLiteral).join(",") : "NULL";
    case "json": return JSON.stringify(list);
    case "text": return list.join(" + ");
    default: return list.join(",");
  }
}

/** PromQL with Grafana's macros ($__interval, $__rate_interval, $__range) and variables in it. An "All" reads `.*`. */
export function expandPromql(q: string, ctx: QueryContext): string {
  const range = Math.max(1, Math.round((ctx.to - ctx.from) / 1000));
  const out = q
    .replace(/\$__rate_interval/g, promDuration(Math.max(4 * ctx.step, 60)))
    .replace(/\$__interval_ms/g, String(ctx.step * 1000))
    .replace(/\$__interval/g, promDuration(ctx.step))
    .replace(/\$__range_s/g, String(range))
    .replace(/\$__range/g, promDuration(range));
  const matcher = new RegExp('(!=|=~|!~|=)(\\s*)"(' + variableToken.source + ')"|(' + variableToken.source + ')', "g");
  return out.replace(matcher, (original, op, space, matched, bare) => {
    const { name, format } = reference(matched ?? bare);
    if (!Object.hasOwn(ctx.vars, name) || name.startsWith("__")) return original;
    const value = ctx.vars[name];
    const regex = value === ALL || format === "regex" || format === "pipe" || (!format && Array.isArray(value));
    const rendered = value === ALL ? ".*" : format || Array.isArray(value)
      ? formatValues(Array.isArray(value) ? value : [value], format ?? "regex")
      : value;
    if (!op) return promString(rendered);
    const operator = regex && op === "=" ? "=~" : regex && op === "!=" ? "!~" : op;
    return operator + space + '"' + promString(rendered) + '"';
  });
}

/**
 * SQL with Grafana's macros in GreptimeDB's dialect: $__timeFilter(col), $__timeFrom(), $__timeTo(),
 * $__timeGroup(col, interval) and $__interval; variables quoted as literals, an "All" as no filter
 * (a `col = $var` comparison with All becomes TRUE).
 */
export function expandSql(q: string, ctx: QueryContext): string {
  const from = `to_timestamp_millis(${Math.floor(ctx.from)})`;
  const to = `to_timestamp_millis(${Math.ceil(ctx.to)})`;
  const out = q
    .replace(/\$__timeFilter\(\s*([^)]+?)\s*\)/g, (_m, col) => `${col} >= ${from} AND ${col} <= ${to}`)
    .replace(/\$__timeFrom\(\)/g, from)
    .replace(/\$__timeTo\(\)/g, to)
    .replace(/\$__timeGroup(?:Alias)?\(\s*([^,)]+?)\s*,\s*'?\$?(__interval|[\w\s]+?)'?\s*\)/g, (_m, col, iv) => `date_bin('${iv === "__interval" ? `${ctx.step} seconds` : iv}'::INTERVAL, ${col})`)
    .replace(/\$__interval_ms/g, String(ctx.step * 1000))
    .replace(/\$__interval/g, `${ctx.step} seconds`)
    .replace(/\$__unixEpochFrom\(\)/g, String(Math.floor(ctx.from / 1000)))
    .replace(/\$__unixEpochTo\(\)/g, String(Math.ceil(ctx.to / 1000)));
  const token = variableToken.source;
  const argument = "(?:'(?:" + token + ")'|" + token + ")";
  const predicate = '([\\w."]+)\\s*(?:(<>|!=|=)\\s*(' + argument + ')|\\b(NOT\\s+IN|IN)\\s*\\(\\s*(' + argument + ')\\s*\\))';
  return out.replace(new RegExp(predicate + "|(" + token + ")", "gi"), (original, column, equality, rhs, membership, member, bare) => {
    const arg = rhs ?? member ?? bare;
    const { name, format } = reference(arg.replace(/^'|'$/g, ""));
    if (!Object.hasOwn(ctx.vars, name) || name.startsWith("__")) return original;
    const value = ctx.vars[name];
    if (value === ALL) return column ? "TRUE" : "";
    if (column && (Array.isArray(value) || format === "sqlstring") && (!format || format === "sqlstring")) {
      const operator = equality === "!=" || equality === "<>" ? "NOT IN" : membership ?? "IN";
      if (Array.isArray(value) && !value.length) return /^NOT/i.test(operator) ? "TRUE" : "FALSE";
      return column + " " + operator + " (" + formatValues(Array.isArray(value) ? value : [value], "sqlstring") + ")";
    }
    const rendered = format || Array.isArray(value)
      ? formatValues(Array.isArray(value) ? value : [value], format ?? "sqlstring")
      : value;
    const replacement = format === "sqlstring" || (!format && Array.isArray(value)) ? rendered : rendered.replace(/'/g, "''");
    return original.replace(variableToken, () => replacement);
  });
}

/** The variables a query names, so a panel waits for them. */
export function variablesIn(q: string): string[] {
  const names = new Set<string>();
  for (const m of q.matchAll(variableToken)) {
    const { name: n } = reference(m[0]);
    if (!n.startsWith("__")) names.add(n);
  }
  return [...names];
}

/** A series name from its legend template: `{{host}}` takes the label's value. */
export function legendName(template: string | undefined, labels: Record<string, string>, fallback: string): string {
  if (!template) return fallback;
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k) => labels[k] ?? "");
}

// ---------------------------------------------------------------- templates

export const PANEL_TEMPLATES: Record<PanelType, (id: string) => string> = {
  timeseries: (id) => `panel "${id}" {
  title  = "Requests per second"
  type   = "timeseries"
  width  = 12
  height = 8
  unit   = "reqps"
  query {
    promql = "sum by (host) (rate(http_requests_total[$__rate_interval]))"
    legend = "{{host}}"
  }
}`,
  stat: (id) => `panel "${id}" {
  title  = "Errors (range)"
  type   = "stat"
  width  = 6
  height = 4
  thresholds = [{ value = 1, color = "#e34948" }]
  sql    = "SELECT count(*) FROM app_logs WHERE \\"level\\" = 'error' AND $__timeFilter(ts)"
}`,
  table: (id) => `panel "${id}" {
  title  = "Slowest requests"
  type   = "table"
  width  = 12
  height = 8
  sql    = <<-SQL
    SELECT ts, service, message, latency_ms
    FROM app_logs
    WHERE $__timeFilter(ts)
    ORDER BY latency_ms DESC
    LIMIT 50
  SQL
}`,
  logs: (id) => `panel "${id}" {
  title  = "Errors"
  type   = "logs"
  width  = 24
  height = 10
  sql    = "SELECT * FROM app_logs WHERE \\"level\\" = 'error' AND $__timeFilter(ts) ORDER BY ts DESC LIMIT 500"
}`,
  bar: (id) => `panel "${id}" {
  title  = "Lines per service"
  type   = "bar"
  width  = 12
  height = 8
  sql    = "SELECT service, count(*) AS lines FROM app_logs WHERE $__timeFilter(ts) GROUP BY service ORDER BY lines DESC"
}`,
  text: (id) => `panel "${id}" {
  title   = "Notes"
  type    = "text"
  width   = 12
  height  = 4
  content = "Runbook: check the payments gateway first."
}`,
};

export const EXAMPLE_DASHBOARD = `# A dashboard is HCL: rows of panels, each with PromQL or SQL.
# Panel widths are of 24 columns; heights are rows of 30 points.
# Macros: $__timeFilter(col), $__interval, $__rate_interval, $__range; variables: $name.
dashboard "service-overview" {
  title      = "Service overview"
  time_range = "1h"
  refresh    = "30s"

  variable "host" {
    multi = true
    query = "SELECT DISTINCT host FROM host_stats ORDER BY host"
    all   = true
  }

  row "Golden signals" {
    panel "rps" {
      title  = "Requests / s"
      type   = "stat"
      width  = 6
      height = 4
      unit   = "reqps"
      promql = "sum(rate(http_requests_total{status=\\"200\\"}[$__rate_interval]))"
    }

    panel "error_rate" {
      title      = "Error rate"
      type       = "stat"
      width      = 6
      height     = 4
      unit       = "percent"
      decimals   = 2
      thresholds = [{ value = 1, color = "#e08a1e" }, { value = 5, color = "#e34948" }]
      promql     = "100 * sum(rate(http_requests_total{status=\\"500\\"}[$__rate_interval])) / sum(rate(http_requests_total[$__rate_interval]))"
    }

    panel "p99" {
      title      = "p99 latency"
      type       = "stat"
      width      = 6
      height     = 4
      unit       = "ms"
      thresholds = [{ value = 250, color = "#e34948" }]
      promql     = "max(http_latency_ms{__field__=\\"p99\\"})"
    }

    panel "errors" {
      title  = "Error lines"
      type   = "stat"
      width  = 6
      height = 4
      thresholds = [{ value = 1, color = "#e34948" }]
      sql    = "SELECT count(*) FROM app_logs WHERE \\"level\\" = 'error' AND $__timeFilter(ts)"
    }

    panel "traffic" {
      title  = "Requests / s by route"
      type   = "timeseries"
      width  = 12
      height = 8
      unit   = "reqps"
      query {
        promql = "sum by (route) (rate(http_requests_total{host=~\\"$host\\"}[$__rate_interval]))"
        legend = "{{route}}"
      }
    }

    panel "latency" {
      title  = "Latency"
      type   = "timeseries"
      width  = 12
      height = 8
      unit   = "ms"
      thresholds = [{ value = 250, color = "#e34948" }]
      query {
        promql = "avg(http_latency_ms{__field__=\\"p50\\", host=~\\"$host\\"})"
        legend = "p50"
      }
      query {
        promql = "avg(http_latency_ms{__field__=\\"p99\\", host=~\\"$host\\"})"
        legend = "p99"
      }
    }
  }

  row "Hosts" {
    panel "cpu" {
      title  = "CPU by host"
      type   = "timeseries"
      width  = 12
      height = 8
      unit   = "percent"
      min    = 0
      max    = 100
      sql    = <<-SQL
        SELECT date_bin('$__interval'::INTERVAL, greptime_timestamp) AS t, host, avg(cpu) AS cpu
        FROM host_stats
        WHERE $__timeFilter(greptime_timestamp) AND host = '$host'
        GROUP BY 1, 2
        ORDER BY 1
      SQL
    }

    panel "lines_by_service" {
      title  = "Log lines by service"
      type   = "bar"
      width  = 12
      height = 8
      sql    = "SELECT service, count(*) AS lines FROM app_logs WHERE $__timeFilter(ts) GROUP BY service ORDER BY lines DESC"
    }
  }

  row "Logs" {
    panel "recent_errors" {
      title  = "Recent errors"
      type   = "logs"
      width  = 24
      height = 9
      sql    = "SELECT * FROM app_logs WHERE \\"level\\" IN ('error', 'warn') AND $__timeFilter(ts) ORDER BY ts DESC LIMIT 300"
    }
  }
}
`;
