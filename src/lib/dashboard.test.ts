import { expect, test } from "nsh/test";
import { ALL, BUILDER_TEMPLATE, dashboardToHcl, EXAMPLE_DASHBOARD, expandPromql, expandSql, legendName, PANEL_TEMPLATES, PANEL_TYPES, parseDashboard, variablesIn, variableSql } from "./dashboard";
import { builderSql, checkBuilder, type QueryBuilder } from "./builder";
import { grafanaRange, importGrafana } from "./grafana";
import { HclError, parseHcl, writeHcl } from "./hcl";

test("HCL: blocks, attributes, strings, heredocs, lists, objects, comments", () => {
  const body = parseHcl(`
# a comment
a = "x \\"q\\" \\n y"   // trailing
b = 1.5
c = [1, "two", true, null]
d = { k = "v", "x y": 2 }
/* block
   comment */
blk "l1" "l2" {
  sql = <<-SQL
    SELECT 1
      FROM t
  SQL
  inner {}
}
`);
  expect(body.attrs.a.value).toBe('x "q" \n y');
  expect(body.attrs.b.value).toBe(1.5);
  expect(body.attrs.c.value).toEqual([1, "two", true, null]);
  expect(body.attrs.d.value).toEqual({ k: "v", "x y": 2 });
  expect(body.blocks[0].labels).toEqual(["l1", "l2"]);
  expect(body.blocks[0].line).toBe(9);
  expect(body.blocks[0].body.attrs.sql.value).toBe("SELECT 1\n  FROM t");
  expect(body.blocks[0].body.blocks[0].type).toBe("inner");
});

test("HCL errors name the line", () => {
  const at = (src: string) => {
    try {
      parseHcl(src);
      return null;
    } catch (e) {
      return e instanceof HclError ? [e.line, e.message] : String(e);
    }
  };
  expect(at('a = "x\nb = 1')).toEqual([1, "line 1: unterminated string"]);
  expect(at("x {\n  a = 1\n")).toEqual([3, "line 3: a block is missing its closing }"]);
  expect(at("a = 1\na = 2")).toEqual([2, "line 2: a is set twice"]);
  expect(at('a = "${x}"')).toBe(null);
  expect(at("a = ${x}")).toEqual([1, "line 1: template interpolation ${…} is not supported in dashboards; write the value out"]);
});

test("HCL writes aligned, and reads back what it wrote", () => {
  const text = writeHcl([{ type: "panel", labels: ["p"], attrs: [["title", 'a "b"'], ["width", 12], ["sql", "SELECT 1\nFROM t"], ["tags", ["x", "y"]]] }]);
  expect(text).toBe('panel "p" {\n  title = "a \\"b\\""\n  width = 12\n  sql = <<-EOT\n    SELECT 1\n    FROM t\n    EOT\n  tags  = ["x", "y"]\n}');
  const back = parseHcl(text).blocks[0].body.attrs;
  expect(back.title.value).toBe('a "b"');
  expect(back.sql.value).toBe("SELECT 1\nFROM t");
});

test("the example dashboard parses with no errors and survives a round trip", () => {
  const r = parseDashboard(EXAMPLE_DASHBOARD);
  expect(r.errors).toEqual([]);
  expect(r.warnings).toEqual([]);
  const d = r.dashboard!;
  expect(d.title).toBe("Service overview");
  expect(d.rows.map((x) => x.title)).toEqual(["Golden signals", "Hosts", "Logs"]);
  expect(d.rows[0].panels.map((p) => p.type)).toEqual(["stat", "stat", "stat", "stat", "timeseries", "timeseries"]);
  expect(d.rows[0].panels[5].queries.map((q) => q.legend)).toEqual(["p50", "p99"]);
  expect(d.variables[0]).toEqual({ name: "host", label: undefined, values: undefined, query: "SELECT DISTINCT host FROM host_stats ORDER BY host", promql: undefined, all: true, multi: true, default: undefined });
  const again = parseDashboard(dashboardToHcl(d));
  expect(again.errors).toEqual([]);
  const strip = (x: typeof d) =>
    JSON.parse(JSON.stringify({ ...x, rows: x.rows.map((row) => ({ ...row, line: 0, endLine: 0, panels: row.panels.map((p) => ({ ...p, line: 0, endLine: 0 })) })) }));
  expect(strip(again.dashboard!)).toEqual(strip(d));
});

test("dashboard mistakes are reported on their lines", () => {
  const r = parseDashboard(`dashboard "d" {
  time_range = "2h"
  panel "a" {
    type = "pie"
    promql = "up"
  }
  panel "a" {
    sql = "SELECT 1"
    colour = "red"
  }
  panel "b" {}
}`);
  expect(r.errors).toEqual([
    { message: 'panel "a": type must be one of timeseries, stat, table, logs, bar, text', line: 4 },
    { message: 'two panels are named "a"', line: 7 },
    { message: 'panel "b": no query (promql = …, sql = …, query { … } or builder { … })', line: 11 },
    { message: "time_range must be one of 5m, 15m, 30m, 1h, 3h, 6h, 12h, 24h, 2d, 7d, 30d", line: 2 },
  ]);
  expect(r.warnings).toEqual([{ message: 'panel "a": unknown attribute colour', line: 9 }]);
});

test("every panel template is a valid panel", () => {
  for (const t of PANEL_TYPES) {
    const r = parseDashboard(`dashboard "d" {\n${PANEL_TEMPLATES[t]("p")}\n}`);
    expect(r.errors).toEqual([]);
    expect(r.dashboard!.rows[0].panels[0].type).toBe(t);
  }
});

test("macros and variables expand for PromQL and SQL", () => {
  const ctx = { from: 1_000_000, to: 1_000_000 + 3_600_000, step: 30, vars: { host: "web-1", route: ALL } };
  expect(expandPromql('rate(x{host="$host", route=~"$route"}[$__rate_interval]) / $__range', ctx)).toBe('rate(x{host="web-1", route=~".*"}[2m]) / 1h');
  expect(expandPromql("avg_over_time(x[$__interval])", ctx)).toBe("avg_over_time(x[30s])");
  expect(expandSql("SELECT * FROM t WHERE $__timeFilter(ts) AND host = '$host' AND route = '${route}'", ctx)).toBe(
    "SELECT * FROM t WHERE ts >= to_timestamp_millis(1000000) AND ts <= to_timestamp_millis(4600000) AND host = 'web-1' AND TRUE",
  );
  expect(expandSql("SELECT x FROM t WHERE a = '$route'\nGROUP BY 1", ctx)).toBe("SELECT x FROM t WHERE TRUE\nGROUP BY 1");
  expect(expandSql("SELECT x FROM t WHERE a IN ($route) AND b = 1", ctx)).toBe("SELECT x FROM t WHERE TRUE AND b = 1");
  expect(expandSql("SELECT $__timeGroup(ts, $__interval), count(*) FROM t", ctx)).toBe("SELECT date_bin('30 seconds'::INTERVAL, ts), count(*) FROM t");
  expect(expandSql("SELECT * FROM t WHERE name = '$host'", { ...ctx, vars: { host: "o'brien" } })).toBe("SELECT * FROM t WHERE name = 'o''brien'");
  expect(variablesIn("x{a=\"$a\", b=\"${b}\"} [[c]] $__interval")).toEqual(["a", "b", "c"]);
  expect(legendName("{{host}} / {{route}}", { host: "a", route: "/x" }, "f")).toBe("a / /x");
});

test("multi-value filters quote values and expand independent variables", () => {
  const ctx = { from: 0, to: 1000, step: 1, vars: { host: ["web.1", "o'brien"], env: "prod", empty: [] } };
  expect(expandPromql('up{host!="$host",env="[[env]]"}', ctx)).toBe('up{host!~"(web\\\\.1|o\'brien)",env="prod"}');
  expect(expandSql("host = '$host' AND env = '${env}'", ctx)).toBe("host IN ('web.1','o''brien') AND env = 'prod'");
  expect(expandSql("host NOT IN (${host:sqlstring})", ctx)).toBe("host NOT IN ('web.1','o''brien')");
  expect(expandSql("host IN ($empty)", ctx)).toBe("FALSE");
  expect(expandSql("'${host:csv}'", ctx)).toBe("'web.1,o''brien'");
  expect(variablesIn("${host:regex} [[env:raw]] $host")).toEqual(["host", "env"]);
});

test("Grafana multi-select defaults and formatted queries survive an HCL round trip", () => {
  const doc = { title: "Hosts", templating: { list: [
    { name: "host", type: "custom", query: "a,b,c", multi: true, current: { value: ["a", "b"] } },
  ] }, panels: [{ type: "timeseries", title: "Up", targets: [{ expr: 'up{host=~"${host:regex}"}' }] }] };
  const imported = importGrafana(JSON.stringify(doc)).dashboard;
  const read = parseDashboard(dashboardToHcl(imported));
  expect(read.errors).toEqual([]);
  expect(read.dashboard!.variables[0].multi).toBe(true);
  expect(read.dashboard!.variables[0].default).toEqual(["a", "b"]);
  expect(read.dashboard!.rows[0].panels[0].queries[0].promql).toBe(doc.panels[0].targets[0].expr);
});

const GRAFANA = JSON.stringify({
  dashboard: {
    uid: "node-overview",
    title: "Node overview",
    tags: ["infra"],
    time: { from: "now-6h", to: "now" },
    refresh: "30s",
    templating: {
      list: [
        { name: "datasource", type: "datasource", query: "prometheus" },
        { name: "instance", type: "query", query: { query: "label_values(up, instance)" }, includeAll: true, current: { value: "$__all" } },
        { name: "env", type: "custom", query: "prod,staging", current: { value: "prod" } },
      ],
    },
    panels: [
      {
        type: "stat",
        title: "Up",
        gridPos: { x: 0, y: 0, w: 6, h: 4 },
        fieldConfig: { defaults: { unit: "none", thresholds: { steps: [{ color: "green", value: null }, { color: "red", value: 1 }] } } },
        targets: [{ expr: 'sum(up{instance=~"$instance"})' }],
      },
      {
        type: "timeseries",
        title: "CPU",
        gridPos: { x: 6, y: 0, w: 18, h: 8 },
        fieldConfig: { defaults: { unit: "percent", max: 100 } },
        targets: [
          { expr: "rate(cpu[5m])", legendFormat: "{{instance}}" },
          { expr: "", hide: true },
        ],
      },
      { type: "row", title: "Details", collapsed: true, gridPos: { y: 8 }, panels: [{ type: "table", title: "Disks", gridPos: { x: 0, y: 9, w: 24, h: 6 }, targets: [{ rawSql: "SELECT * FROM disks WHERE $__timeFilter(ts)" }] }] },
      { type: "news", title: "News", gridPos: { x: 0, y: 20, w: 12, h: 4 } },
      { type: "logs", title: "Loki logs", gridPos: { x: 12, y: 20, w: 12, h: 4 }, datasource: { type: "loki" }, targets: [{ query: '{job="x"}' }] },
    ],
  },
});

test("a Grafana dashboard imports: panels, rows, grid, legends, units, thresholds, variables", () => {
  const r = importGrafana(GRAFANA);
  const d = r.dashboard;
  expect(d.id).toBe("node-overview");
  expect(d.timeRange).toBe("6h");
  expect(d.refresh).toBe("30s");
  expect(d.tags).toEqual(["infra"]);
  expect(r.panels).toEqual({ converted: 3, skipped: 2 });
  expect(d.rows.map((x) => [x.title, x.collapsed, x.panels.map((p) => p.id)])).toEqual([
    ["", false, ["up", "cpu"]],
    ["Details", true, ["disks"]],
  ]);
  const [up, cpu] = d.rows[0].panels;
  expect([up.type, up.width, up.height, up.unit]).toEqual(["stat", 6, 4, "none"]);
  expect(up.thresholds).toEqual([{ value: 1, color: "#e34948" }]);
  expect(cpu.queries).toEqual([{ promql: "rate(cpu[5m])", legend: "{{instance}}" }]);
  expect([cpu.width, cpu.unit, cpu.max]).toEqual([18, "percent", 100]);
  expect(d.rows[1].panels[0].queries).toEqual([{ sql: "SELECT * FROM disks WHERE $__timeFilter(ts)", legend: undefined }]);
  expect(d.variables).toEqual([
    { name: "instance", label: undefined, all: true, default: undefined, promql: "label_values(up, instance)" },
    { name: "env", label: undefined, all: false, default: "prod", values: ["prod", "staging"] },
  ]);
  expect(r.notes).toEqual([
    '"News": news panels are not supported and were left out',
    '"Loki logs": a loki query has no GreptimeDB equivalent here; rewrite it as SQL or PromQL',
    "variable $datasource (datasource) is not needed: GrepDash queries its own connection",
  ]);
  // What it made is a dashboard GrepDash reads back from HCL.
  expect(parseDashboard(dashboardToHcl(d)).errors).toEqual([]);
});

test("a Loki query is left out with a note, not read as PromQL", () => {
  const loki = { type: "loki", uid: "l" };
  const prometheus = { type: "prometheus", uid: "p" };
  const r = importGrafana(
    JSON.stringify({
      title: "Loki",
      panels: [
        { type: "logs", title: "Errors", datasource: loki, targets: [{ expr: '{job="api"} |= "error"', queryType: "range" }] },
        { type: "timeseries", title: "Error rate", datasource: loki, targets: [{ datasource: loki, expr: 'sum(rate({job="api"} |= "error" [5m]))' }] },
        // A mixed panel keeps its other queries.
        { type: "timeseries", title: "Mixed", datasource: { type: "datasource", uid: "-- Mixed --" }, targets: [{ datasource: loki, expr: 'rate({job="api"}[5m])' }, { datasource: prometheus, expr: "up" }] },
      ],
    }),
  );
  expect(r.panels).toEqual({ converted: 1, skipped: 2 });
  expect(r.dashboard.rows.flatMap((x) => x.panels.map((p) => [p.title, p.queries]))).toEqual([["Mixed", [{ promql: "up", legend: undefined }]]]);
  expect(r.notes).toEqual(["Errors", "Error rate", "Mixed"].map((t) => `"${t}": a loki query has no GreptimeDB equivalent here; rewrite it as SQL or PromQL`));
});

test("a Loki variable keeps the values it had, not its query, which only looks like PromQL's", () => {
  const loki = { type: "loki", uid: "l" };
  const r = importGrafana(
    JSON.stringify({
      title: "Loki variables",
      panels: [{ type: "stat", title: "Up", targets: [{ expr: 'up{app=~"$app"}' }] }],
      templating: {
        list: [
          { name: "app", type: "query", datasource: loki, query: "label_values(app)", current: { value: "api" } },
          { name: "pod", type: "query", datasource: loki, query: { label: "pod", stream: '{app="$app"}', type: 1 }, multi: true, current: { value: ["a", "b"] }, options: [{ value: "$__all" }, { value: "a" }, { value: "b" }, { value: "c" }] },
          { name: "level", type: "query", datasource: loki, query: 'label_values({app="x"}, level)', includeAll: true, current: { value: "$__all" } },
          { name: "instance", type: "query", datasource: { type: "prometheus" }, query: "label_values(up, instance)" },
        ],
      },
    }),
  );
  expect(r.dashboard.variables.map((v) => [v.name, v.promql, v.values])).toEqual([
    ["app", undefined, ["api"]],
    ["pod", undefined, ["a", "b", "c"]],
    ["level", undefined, []],
    ["instance", "label_values(up, instance)", undefined],
  ]);
  expect(r.notes).toEqual(["app", "pod", "level"].map((n) => `variable $${n}: a loki query has no GreptimeDB equivalent here; it keeps the values the dashboard was saved with. Rewrite it as SQL or label_values to list the current ones`));
  const read = parseDashboard(dashboardToHcl(r.dashboard));
  expect(read.errors).toEqual([]);
  expect(read.dashboard!.variables.map((v) => [v.name, v.all, v.values, v.promql])).toEqual(r.dashboard.variables.map((v) => [v.name, v.all, v.values, v.promql]));
});

test("Grafana's relative ranges map to the nearest offered", () => {
  expect(grafanaRange("now-1h")).toBe("1h");
  expect(grafanaRange("now-2h")).toBe("3h");
  expect(grafanaRange("now-1w")).toBe("7d");
  expect(grafanaRange("2024-01-01")).toBe("1h");
  expect(() => importGrafana("{")).toThrow(/^Not JSON/);
  expect(() => importGrafana('{"title": "x"}')).toThrow("No panels: this is not a Grafana dashboard's JSON");
});

// ---------------------------------------------------------------- the GreptimeDB Grafana datasource's dialect

const CTX = { from: Date.UTC(2026, 0, 1, 10), to: Date.UTC(2026, 0, 2, 10), step: 60, vars: { host: ["web-1", "o'b"] as string | string[], env: "prod", region: ALL } };
const FROM = `to_timestamp_millis(${Date.UTC(2026, 0, 1, 10)})`;
const TO = `to_timestamp_millis(${Date.UTC(2026, 0, 2, 10)})`;

test("the GreptimeDB Grafana datasource's macros expand", () => {
  expect(expandSql("SELECT $__timeInterval(ts) AS t, count(*) FROM x WHERE $__timeFilter_ms(ts) GROUP BY 1", CTX)).toBe(
    `SELECT date_bin('60 seconds'::INTERVAL, ts) AS t, count(*) FROM x WHERE ts >= ${FROM} AND ts <= ${TO} GROUP BY 1`,
  );
  expect(expandSql(`$__timeInterval_ms("ts")`, CTX)).toBe(`date_bin('60 seconds'::INTERVAL, "ts")`);
  expect(expandSql("ts BETWEEN $__fromTime AND $__toTime_ms", CTX)).toBe(`ts BETWEEN ${FROM} AND ${TO}`);
  expect(expandSql("$__dateFilter(d)", CTX)).toBe("d >= '2026-01-01' AND d <= '2026-01-02'");
  expect(expandSql("$__dt(d, ts)", CTX)).toBe(`(d >= '2026-01-01' AND d <= '2026-01-02') AND (ts >= ${FROM} AND ts <= ${TO})`);
  expect(expandSql("$__interval_s", CTX)).toBe("60");
});

test("$__conditionalAll keeps its condition, or drops it for All", () => {
  expect(expandSql("WHERE $__conditionalAll(host IN (${host:singlequote}), $host) AND $__conditionalAll(region = '$region', $region)", CTX)).toBe(
    "WHERE host IN ('web-1','o''b') AND 1=1",
  );
  expect(expandSql("WHERE $__conditionalAll(f(a, b) > 1, $env)", CTX)).toBe("WHERE f(a, b) > 1");
  expect(expandSql("WHERE $__conditionalAll(x = 1, $empty)", { ...CTX, vars: { empty: [] } })).toBe("WHERE 1=1");
  expect(expandSql("x IN (${host:doublequote})", CTX)).toBe(`x IN ("web-1","o'b")`);
});

test("guided variables: databases, tables, columns, column values", () => {
  const d = parseDashboard(`dashboard "v" {
  variable "db" { databases = true }
  variable "t" { tables = true }
  variable "c" { columns = "host_stats" }
  variable "host" {
    table = "metrics.host_stats"
    column = "host"
    multi = true
  }
  variable "bad" { table = "x" }
  variable "both" {
    values = ["a"]
    tables = true
  }
  panel "p" { promql = "up" }
}`);
  expect(d.errors.map((e) => e.message)).toEqual(['variable "bad": table and column go together (the column\'s distinct values)', 'variable "both": give only one source of choices']);
  const [db, t, c, host] = d.dashboard!.variables;
  expect(variableSql(db, "public")).toBe("SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('greptime_private', 'information_schema', 'pg_catalog') ORDER BY schema_name");
  expect(variableSql(t, "public")).toBe("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name");
  expect(variableSql(c, "public")).toBe("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'host_stats' ORDER BY ordinal_position");
  expect(variableSql(host, "public")).toBe(`SELECT DISTINCT "host" AS value FROM "metrics"."host_stats" WHERE "host" IS NOT NULL ORDER BY value LIMIT 1000`);
  // They survive a round trip.
  expect(parseDashboard(dashboardToHcl(d.dashboard!)).dashboard!.variables.slice(0, 4)).toEqual(d.dashboard!.variables.slice(0, 4));
});

const builder = (b: Partial<QueryBuilder>): QueryBuilder => ({ table: "host_stats", mode: "list", bucket: "auto", columns: [], aggregates: [], groupBy: [], filters: [], orderBy: [], limit: 0, ...b });

test("the builder writes trend, aggregate and list SQL that the macros expand", () => {
  const trend = builder({ mode: "trend", time: "ts", aggregates: [{ fn: "avg", column: "cpu" }, { fn: "p99", column: "latency" }], groupBy: ["host"], filters: [{ column: "host", op: "=", value: "$host" }] });
  expect(builderSql(trend)).toBe(
    `SELECT $__timeGroup("ts", $__interval) AS "time", "host", avg("cpu") AS "avg_cpu", approx_percentile_cont("latency", 0.99) AS "p99_latency"\nFROM "host_stats"\nWHERE $__timeFilter("ts")\n  AND "host" = '$host'\nGROUP BY 1, 2\nORDER BY "time"`,
  );
  expect(expandSql(builderSql(trend), CTX)).toContain(`SELECT date_bin('60 seconds'::INTERVAL, "ts") AS "time"`);
  expect(expandSql(builderSql(trend), CTX)).toContain(`"host" IN ('web-1','o''b')`);
  expect(builderSql({ ...trend, bucket: "week" })).toContain(`date_trunc('week', "ts") AS "time"`);
  expect(builderSql({ ...trend, bucket: "5m" })).toContain(`date_bin('5 minutes'::INTERVAL, "ts") AS "time"`);

  const agg = builder({ mode: "aggregate", aggregates: [{ fn: "count" }, { fn: "count_distinct", column: "user", alias: "users" }], groupBy: ["service"], orderBy: [{ column: "count", desc: true }], limit: 10 });
  expect(builderSql(agg)).toBe(`SELECT "service", count(*) AS "count", count(DISTINCT "user") AS "users"\nFROM "host_stats"\nGROUP BY 1\nORDER BY "count" DESC\nLIMIT 10`);

  const list = builder({
    table: "logs.app_logs",
    time: "ts",
    columns: ["level", "message"],
    filters: [
      { column: "level", op: "in", value: ["error", "warn"] },
      { column: "message", op: "contains", value: "50%_off" },
      { column: "message", op: "matches", value: "timeout" },
      { column: "latency", op: ">=", value: 250 },
      { column: "trace_id", op: "is not empty" },
    ],
    limit: 100,
  });
  expect(builderSql(list)).toBe(
    [
      `SELECT "ts", "level", "message"`,
      `FROM "logs"."app_logs"`,
      `WHERE $__timeFilter("ts")`,
      `  AND "level" IN ('error', 'warn')`,
      `  AND "message" LIKE '%50\\%\\_off%'`,
      `  AND matches_term("message", 'timeout')`,
      `  AND "latency" >= 250`,
      `  AND "trace_id" != ''`,
      `ORDER BY "ts" DESC`,
      `LIMIT 100`,
    ].join("\n"),
  );
});

test("the builder says what is missing", () => {
  expect(checkBuilder(builder({ table: "", mode: "trend", aggregates: [] }))).toEqual(["table is required", "trend mode needs time, the column to bucket", "trend mode needs at least one aggregate"]);
  expect(checkBuilder(builder({ aggregates: [{ fn: "avg" }] }))).toEqual(['aggregates need mode = "aggregate" or "trend"', "avg needs a column"]);
  expect(checkBuilder(builder({ filters: [{ column: "a", op: "in", value: "x" }, { column: "b", op: "=" }] }))).toEqual(["filter on a (in) takes a list, or a variable", "filter on b (=) needs a value"]);
  expect(checkBuilder(builder({ mode: "trend", time: "ts", aggregates: [{ fn: "count" }], bucket: "fortnight" }))[0]).toMatch(/^bucket must be auto/);
});

test("builder blocks parse, default their mode, report problems by line, and round-trip", () => {
  const src = `dashboard "b" {
  panel "cpu" {
    builder {
      table      = "host_stats"
      time       = "ts"
      aggregates = ["avg(cpu)", "count(*) as n", { fn = "p95", column = "latency" }]
      group_by   = ["host"]
      filters    = [{ column = "host", op = "in", value = ["a", "b"] }, { column = "dc", op = "is null" }]
      order_by   = ["n desc"]
      legend     = "{{host}}"
    }
  }
  panel "logs" {
    type      = "logs"
    histogram = true
    builder {
      table = "app_logs"
      time  = "ts"
      limit = 200
    }
  }
}`;
  const r = parseDashboard(src);
  expect(r.errors).toEqual([]);
  const [cpu, logs] = r.dashboard!.rows[0].panels;
  const b = cpu.queries[0].builder!;
  expect([b.mode, b.time, b.bucket]).toEqual(["trend", "ts", "auto"]);
  expect(b.aggregates).toEqual([{ fn: "avg", column: "cpu", alias: undefined }, { fn: "count", column: undefined, alias: "n" }, { fn: "p95", column: "latency", alias: undefined }]);
  expect(b.filters).toEqual([{ column: "host", op: "in", value: ["a", "b"] }, { column: "dc", op: "is null", value: undefined }]);
  expect(b.orderBy).toEqual([{ column: "n", desc: true }]);
  expect(cpu.queries[0].legend).toBe("{{host}}");
  expect([logs.histogram, logs.queries[0].builder!.mode, logs.queries[0].builder!.limit]).toEqual([true, "list", 200]);
  const again = parseDashboard(dashboardToHcl(r.dashboard!));
  expect(again.errors).toEqual([]);
  expect(again.dashboard!.rows[0].panels.map((p) => [p.queries, p.histogram])).toEqual(r.dashboard!.rows[0].panels.map((p) => [p.queries, p.histogram]));

  const bad = parseDashboard(`dashboard "b" {\n  panel "x" {\n    builder {\n      mode = "trend"\n      aggregates = ["avg(cpu)", "nonsense"]\n    }\n  }\n}`);
  expect(bad.errors.map((e) => [e.line, e.message])).toEqual([
    [5, 'panel "x" builder: an aggregate is "avg(cpu)", "count(*)" or { fn = "avg", column = "cpu" }'],
    [3, 'panel "x" builder: table is required'],
    [3, 'panel "x" builder: trend mode needs time, the column to bucket'],
  ]);
  expect(parseDashboard(`dashboard "t" {\n${BUILDER_TEMPLATE("b1")}\n}`).errors).toEqual([]);
});

test("a dashboard made with the GreptimeDB Grafana datasource imports its builder queries and guided variables", () => {
  const r = importGrafana(
    JSON.stringify({
      title: "Greptime",
      panels: [
        {
          type: "timeseries",
          title: "CPU",
          targets: [
            {
              editorType: "builder",
              rawSql: "SELECT …",
              builderOptions: {
                database: "public",
                table: "host_stats",
                queryType: "timeseries",
                mode: "trend",
                columns: [{ name: "greptime_timestamp", hint: "time" }],
                aggregates: [{ aggregateType: "avg", column: "cpu", alias: "cpu" }],
                groupBy: ["host"],
                filters: [
                  { key: "greptime_timestamp", operator: "WITH IN DASHBOARD TIME RANGE", condition: "AND" },
                  { key: "host", operator: "IN", value: ["web-1", "web-2"], condition: "AND" },
                ],
                orderBy: [],
              },
            },
          ],
        },
        { type: "table", title: "Raw", targets: [{ editorType: "sql", rawSql: "SELECT * FROM t WHERE $__timeFilter(ts) AND $__conditionalAll(host IN (${host:singlequote}), $host)" }] },
        { type: "table", title: "Or", targets: [{ editorType: "builder", rawSql: "SELECT 1", builderOptions: { table: "t", mode: "list", filters: [{ key: "a", operator: "=", value: "1", condition: "OR" }] } }] },
      ],
      templating: {
        list: [
          { name: "host", type: "query", multi: true, includeAll: true, query: { queryType: "columnValues", database: "public", table: "host_stats", column: "host" } },
          { name: "tbl", type: "query", query: { queryType: "tables" } },
          { name: "q", type: "query", query: { queryType: "sql", rawSql: "SELECT DISTINCT dc FROM host_stats" } },
        ],
      },
    }),
  );
  const [cpu, raw, or] = r.dashboard.rows[0].panels;
  expect(cpu.queries[0].builder).toEqual({
    table: "public.host_stats",
    mode: "trend",
    time: "greptime_timestamp",
    bucket: "auto",
    columns: [],
    aggregates: [{ fn: "avg", column: "cpu", alias: "cpu" }],
    groupBy: ["host"],
    filters: [{ column: "host", op: "in", value: ["web-1", "web-2"] }],
    orderBy: [],
    limit: 0,
  });
  expect(raw.queries[0].sql).toContain("$__conditionalAll");
  expect(or.queries).toEqual([{ sql: "SELECT 1", legend: undefined }]);
  expect(r.notes).toContain(`"Or": the builder ORs filters, which GrepDash's builder does not; its raw SQL was used`);
  expect(r.dashboard.variables.map((v) => [v.name, v.table, v.column, v.tables, v.query])).toEqual([
    ["host", "public.host_stats", "host", undefined, undefined],
    ["tbl", undefined, undefined, true, undefined],
    ["q", undefined, undefined, undefined, "SELECT DISTINCT dc FROM host_stats"],
  ]);
  expect(parseDashboard(dashboardToHcl(r.dashboard)).errors).toEqual([]);
});
