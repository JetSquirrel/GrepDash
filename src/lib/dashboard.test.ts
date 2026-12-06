import { expect, test } from "nsh/test";
import { ALL, dashboardToHcl, EXAMPLE_DASHBOARD, expandPromql, expandSql, legendName, PANEL_TEMPLATES, PANEL_TYPES, parseDashboard, variablesIn } from "./dashboard";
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
  const strip = (x: typeof d) => JSON.parse(JSON.stringify({ ...x, rows: x.rows.map((row) => ({ ...row, panels: row.panels.map((p) => ({ ...p, line: 0 })) })) }));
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
    { message: 'panel "b": no query (promql = …, sql = …, or query { … })', line: 11 },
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

test("Grafana's relative ranges map to the nearest offered", () => {
  expect(grafanaRange("now-1h")).toBe("1h");
  expect(grafanaRange("now-2h")).toBe("3h");
  expect(grafanaRange("now-1w")).toBe("7d");
  expect(grafanaRange("2024-01-01")).toBe("1h");
  expect(() => importGrafana("{")).toThrow(/^Not JSON/);
  expect(() => importGrafana('{"title": "x"}')).toThrow("No panels: this is not a Grafana dashboard's JSON");
});
