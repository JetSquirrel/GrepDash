import { expect, open, test, type StubRequest } from "nsh/test";

const DB = "http://localhost:4000";
const now = Date.now();

const records = (columns: [string, string][], rows: unknown[][]) => ({
  output: [{ records: { schema: { column_schemas: columns.map(([name, data_type]) => ({ name, data_type })) }, rows, total_rows: rows.length } }],
  execution_time_ms: 3,
});
const S = "String";

/** What the fake answers SQL with: the first pattern that matches the statement. */
const SQL_ROUTES: [RegExp, (q: string) => unknown][] = [
  [/^SELECT version\(\)/i, () => records([["v", S]], [["1.3.1"]])],
  [/^SELECT DISTINCT host FROM host_stats/i, () => records([["host", S]], [["web-1"], ["web-2"]])],
  [/^SHOW DATABASES/i, () => records([["Database", S]], [["public"], ["information_schema"]])],
  [/table_schema = 'greptime_private' AND table_name = 'pipelines'/i, () => records([["table_name", S]], [["pipelines"]])],
  [/^EXPLAIN ANALYZE/i, () => records([["stage", "UInt32"], ["node", "UInt32"], ["plan", S]], [[0, 0, "CooperativeExec metrics=[output_rows: 1]"]])],
  [/^EXPLAIN /i, () => records([["plan_type", S], ["plan", S]], [["logical_plan", "TableScan: cpu"], ["physical_plan", "MergeScanExec"]])],
  [
    /FROM information_schema\.columns c JOIN/i,
    () => records([["table_name", S], ["column_name", S], ["data_type", S]], [["cpu", "usage", "double"], ["cpu", "idle", "double"], ["app_logs", "message", "string"]]),
  ],
  [
    /FROM information_schema\.columns WHERE table_schema/i,
    () =>
      records(
        [["table_name", S], ["column_name", S], ["data_type", S], ["semantic_type", S]],
        [
          ["app_logs", "ts", "timestamp(3)", "TIMESTAMP"],
          ["app_logs", "level", "string", "FIELD"],
          ["app_logs", "message", "string", "FIELD"],
          ["cpu", "ts", "timestamp(3)", "TIMESTAMP"],
          ["cpu", "host", "string", "TAG"],
          ["cpu", "usage", "double", "FIELD"],
        ],
      ),
  ],
  [
    /FROM information_schema\.tables WHERE table_schema/i,
    () =>
      records(
        [["table_name", S], ["table_type", S], ["engine", S], ["table_rows", "Int64"]],
        [
          ["app_logs", "BASE TABLE", "mito", 2],
          ["cpu", "BASE TABLE", "mito", 3],
          ["opentelemetry_traces", "BASE TABLE", "mito", 3],
        ],
      ),
  ],
  [
    /^DESC TABLE "app_logs"/i,
    () =>
      records(
        [["Column", S], ["Type", S], ["Key", S], ["Null", S], ["Default", S], ["Semantic Type", S]],
        [
          ["ts", "TimestampMillisecond", "PRI", "NO", "", "TIMESTAMP"],
          ["level", "String", "", "YES", "", "FIELD"],
          ["message", "String", "", "YES", "", "FIELD"],
          ["trace_id", "String", "", "YES", "", "FIELD"],
        ],
      ),
  ],
  [
    /^DESC TABLE "cpu"/i,
    () =>
      records(
        [["Column", S], ["Type", S], ["Key", S], ["Null", S], ["Default", S], ["Semantic Type", S]],
        [
          ["ts", "TimestampMillisecond", "PRI", "NO", "", "TIMESTAMP"],
          ["host", "String", "PRI", "YES", "", "TAG"],
          ["usage", "Float64", "", "YES", "", "FIELD"],
        ],
      ),
  ],
  [/^SHOW CREATE TABLE "cpu"/i, () => records([["Table", S], ["Create Table", S]], [["cpu", 'CREATE TABLE IF NOT EXISTS "cpu" (\n  "ts" TIMESTAMP(3) NOT NULL\n)']])],
  [
    /^SELECT \* FROM "app_logs"/i,
    () =>
      records(
        [["ts", "TimestampMillisecond"], ["level", S], ["message", S], ["trace_id", S]],
        [
          [now - 1000, "error", "payment gateway timeout", "t1"],
          [now - 2000, "info", "GET /api/cart 200", null],
        ],
      ),
  ],
  [/^SELECT \* FROM "cpu"/i, () => records([["ts", "TimestampMillisecond"], ["host", S], ["usage", "Float64"]], [[now, "a", 1.5], [now - 1000, "b", 2.5], [now - 2000, "a", 3]])],
  [/^select ts, host, usage/i, () => records([["ts", "TimestampMillisecond"], ["host", S], ["usage", "Float64"]], [[1000, "a", 1], [2000, "a", 2]])],
  [/^select \* from nope/i, () => ({ __status: 400, code: 4001, error: "Table not found: greptime.public.nope" })],
  [/opentelemetry_traces_services/i, () => records([["service_name", S]], [["checkout"], ["frontend"]])],
  [/^SELECT trace_id, max\("timestamp"\)/i, () => records([["trace_id", S], ["last_seen", "TimestampNanosecond"]], [["t1", `${now}000000`]])],
  [
    /^SELECT trace_id, service_name, span_name, parent_span_id/i,
    () =>
      records(
        [["trace_id", S], ["service_name", S], ["span_name", S], ["parent_span_id", S], ["timestamp", "TimestampNanosecond"], ["duration_nano", "Int64"], ["span_status_code", S]],
        [
          ["t1", "frontend", "GET /checkout", null, `${now}000000`, 50_000_000, "STATUS_CODE_ERROR"],
          ["t1", "checkout", "PlaceOrder", "s1", `${now + 2}000000`, 40_000_000, "STATUS_CODE_ERROR"],
        ],
      ),
  ],
  [
    /^SELECT \* FROM "opentelemetry_traces" WHERE trace_id = 't1'/i,
    () =>
      records(
        [["timestamp", "TimestampNanosecond"], ["duration_nano", "Int64"], ["trace_id", S], ["span_id", S], ["parent_span_id", S], ["span_name", S], ["service_name", S], ["span_kind", S], ["span_status_code", S], ["span_attributes.http.route", S]],
        [
          [`${now}000000`, 50_000_000, "t1", "s1", null, "GET /checkout", "frontend", "SPAN_KIND_SERVER", "STATUS_CODE_ERROR", "/checkout"],
          [`${now + 2}000000`, 40_000_000, "t1", "s2", "s1", "PlaceOrder", "checkout", "SPAN_KIND_SERVER", "STATUS_CODE_ERROR", null],
        ],
      ),
  ],
  [/FROM greptime_private\.pipelines GROUP BY name/i, () => records([["name", S], ["created_at", "TimestampNanosecond"]], [["nginx", "1795762634322593400"]])],
  [/FROM greptime_private\.pipelines WHERE name = 'nginx'/i, () => records([["name", S], ["created_at", "TimestampNanosecond"], ["pipeline", S]], [["nginx", "1795762634322593400", "version: 2\nprocessors: []\n"]])],
  [
    /FROM information_schema\.flows/i,
    () =>
      records(
        [["flow_name", S], ["flow_definition", S], ["sink_table_name", S], ["source_table_names", S], ["comment", S], ["expire_after", "Int64"], ["created_time", "TimestampMillisecond"], ["last_execution_time", "TimestampMillisecond"]],
        [["cpu_5m", "SELECT avg(usage) FROM cpu", "greptime.public.cpu_5m_sink", "greptime.public.cpu", "5 minute averages", 86400, now - 60_000, now - 5000]],
      ),
  ],
];

interface Seen {
  sql: string[];
  requests: StubRequest[];
}

/** A GreptimeDB on localhost:4000 that answers what the dashboard asks. */
function greptime(seen: Seen = { sql: [], requests: [] }, extra: Record<string, unknown> = {}, hasPipelines = true) {
  const sqlOf = (r: StubRequest) => new URLSearchParams(r.body ?? "").get("sql") ?? "";
  const log = (r: StubRequest) => {
    seen.requests.push(r);
    return r;
  };
  return {
    [`GET ${DB}/health`]: (r: StubRequest) => (log(r), { body: {} }),
    [`POST ${DB}/v1/sql*`]: (r: StubRequest) => {
      log(r);
      const q = sqlOf(r);
      seen.sql.push(q);
      const route = SQL_ROUTES.find(([re]) => re.test(q));
      const body: any = !hasPipelines && q.includes("table_name = 'pipelines'") ? records([["table_name", S]], []) : route ? route[1](q) : records([["a", "Int64"]], [[1]]);
      return { status: body.__status ?? 200, body };
    },
    [`GET ${DB}/v1/prometheus/api/v1/label/__name__/values*`]: { body: { status: "success", data: ["up"] } },
    [`GET ${DB}/v1/prometheus/api/v1/labels*`]: { body: { status: "success", data: ["__name__", "host"] } },
    [`GET ${DB}/v1/prometheus/api/v1/label/host/values*`]: { body: { status: "success", data: ["web-1", "web-2"] } },
    [`GET ${DB}/v1/prometheus/api/v1/query_range*`]: (r: StubRequest) => {
      log(r);
      const p = new URL(r.url).searchParams;
      const start = Number(p.get("start"));
      return { body: { status: "success", data: { resultType: "matrix", result: [{ metric: { __name__: "up", host: "web-1" }, values: [[start, "1"], [start + 12, "2"]] }] } } };
    },
    [`POST ${DB}/v1/influxdb/write*`]: (r: StubRequest) => (log(r), { status: 204 }),
    [`POST ${DB}/v1/events/pipelines/dryrun*`]: (r: StubRequest) => (
      log(r),
      { body: [{ schema: [{ name: "method", data_type: "STRING", column_type: "TAG" }], rows: [[{ value: "GET", key: "method" }]] }] }
    ),
    ...extra,
  };
}

const size = { width: 1400, height: 900 };
/** The connection status once connected: a dot whose label names the server. */
const CONNECTED = "label:GreptimeDB 1.3.1: GreptimeDB 1.3.1 at http://localhost:4000";
const tabs = (sql: string) => ({ "grepdash.tabs": JSON.stringify({ tabs: [{ id: "a", title: "q", sql }], active: "a" }) });

async function goToSql(app: Awaited<ReturnType<typeof open>>) {
  await app.press("id:nav-tables");
  await app.press("id:tables-view-sql");
  await app.waitFor("id:sql-editor");
}

test("connects and shows the server version", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.waitFor(CONNECTED);
  await app.waitFor("id:page-dashboards");
  expect(app.shows("id:nav-query")).toBe(false);
});

test("runs SQL from the shortcut, shows rows, then a chart", async () => {
  const app = await open("./App.tsx", { network: greptime(), storage: tabs("select ts, host, usage from cpu"), ...size });
  await app.waitFor(CONNECTED);
  await goToSql(app);
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:results");
  expect(app.texts()).toContain("2 rows");
  await app.press("id:view-chart");
  await app.waitFor("id:query-chart");
});

test("shows a query's error and keeps it in history", async () => {
  const app = await open("./App.tsx", { network: greptime(), storage: tabs("select * from nope"), ...size });
  await goToSql(app);
  await app.press("id:run");
  await app.waitFor("id:error");
  expect(app.texts()).toContain("Table not found: greptime.public.nope");
  await app.press("id:side-history");
  await app.waitFor("label:select * from nope");
});

test("explains a query", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), storage: tabs("select * from cpu;"), ...size });
  await goToSql(app);
  await app.press("id:explain");
  await app.waitFor("id:plan");
  expect(seen.sql).toContain("EXPLAIN select * from cpu");
});

test("the schema explorer lists the tables", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await goToSql(app);
  await app.waitFor("id:schema-tree");
  expect(app.texts()).toContain("app_logs");
});

test("charts a metric and lists its series", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-metrics");
  await app.waitFor('label:cpu{__field__="usage"}');
  expect(app.texts()).toContain("up");
  await app.press("label:up");
  await app.waitFor("id:promql-chart");
  expect(app.value("id:promql")).toBe("up");
  await app.waitFor("id:series-table");
  await app.waitFor("id:label-chip-host");
});

test("reads a logs table and opens a line", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-logs");
  await app.waitFor("id:log-mapping");
  expect(app.texts()).toContain("2 lines");
});

test("finds traces and opens the slowest failure", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-traces");
  await app.waitFor("id:waterfall");
  expect(app.texts()).toContain("frontend · GET /checkout");
  expect(app.texts()).toContain("2 errors");
  await app.waitFor("id:span-details");
});

test("browses a table's columns and DDL, then queries it", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-tables");
  await app.press("label:cpu");
  await app.waitFor("id:columns");
  expect(app.texts()).toContain("public.cpu");
  await app.press("id:table-tab-ddl");
  await app.waitFor("id:ddl");
  await app.press("id:query-table");
  await app.waitFor("id:page-tables");
  await app.waitFor("id:results");
  expect(app.texts()).toContain("3 rows");
  await app.press("id:tables-view-browse");
  await app.press("id:tables-view-sql");
  await app.waitFor("id:results");
});

test("writes line protocol", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-ingest");
  await app.press("id:influx-sample");
  await app.press("id:influx-write");
  await app.waitFor("id:ingest-done");
  const write = seen.requests.find((r) => r.url.includes("/v1/influxdb/write"))!;
  expect(write.url).toContain("precision=ms");
  expect(write.body!.split("\n").length).toBe(4);
});

test("opens a pipeline and dry-runs it", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-pipelines");
  await app.press("label:nginx");
  await app.waitFor("id:pipeline-yaml");
  await app.press("id:pipeline-dryrun");
  await app.waitFor("id:dryrun-result");
  const dry = seen.requests.find((r) => r.url.includes("/dryrun"))!;
  expect(JSON.parse(dry.body!).pipeline).toBe("version: 2\nprocessors: []\n");
});

test("opens pipelines before the first custom pipeline exists", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen, {}, false), ...size });
  await app.press("id:nav-pipelines");
  await app.waitFor("text:No pipelines yet");
  expect(seen.sql.some((q) => q.includes("table_name = 'pipelines'"))).toBe(true);
  expect(seen.sql.some((q) => q.includes("FROM greptime_private.pipelines"))).toBe(false);
});

test("lists flows", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-flows");
  await app.waitFor("id:flow-detail");
  expect(app.texts()).toContain("5 minute averages");
});

test("saves a connection without its password unless asked", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-settings");
  await app.clear("id:conn-db");
  await app.type("id:conn-db", "metrics");
  await app.type("id:conn-pass", "secret");
  await app.press("id:conn-save");
  await app.waitUntil(() => (app.storage()["grepdash.connections"] ?? "").includes("metrics"));
  const saved = JSON.parse(app.storage()["grepdash.connections"]);
  expect(saved.profiles[0].conn.database).toBe("metrics");
  expect(saved.profiles[0].conn.password).toBe("");
});

test("sends basic auth when a user is set", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", {
    ...size,
    storage: { "grepdash.connections": JSON.stringify({ active: "x", profiles: [{ id: "x", name: "prod", remember: true, conn: { url: DB, database: "public", username: "u", password: "p", timezone: "+00:00" } }] }) },
    network: greptime(seen),
  });
  await app.waitFor(CONNECTED);
  const h = seen.requests[0].headers;
  expect(h.authorization ?? h.Authorization).toBe(`Basic ${btoa("u:p")}`);
  expect(h["x-greptime-timezone"]).toBe("+00:00");
});

test("says when GreptimeDB is unreachable", async () => {
  const app = await open("./App.tsx", { ...size, network: greptime(undefined, { [`GET ${DB}/health`]: { error: "connection refused" } }) });
  await app.waitFor("text:Disconnected");
});

const GRAFANA = JSON.stringify({
  title: "From Grafana",
  time: { from: "now-3h" },
  panels: [
    { type: "stat", title: "Up", gridPos: { x: 0, y: 0, w: 6, h: 4 }, targets: [{ expr: "up" }] },
    { type: "news", title: "News", gridPos: { x: 6, y: 0, w: 6, h: 4 } },
  ],
});

test("shows the example dashboard's panels with data", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-example");
  await app.waitFor("id:dashboard-title");
  expect(app.texts()).toContain("Service overview");
  expect(app.texts()).toContain("Golden signals");
  await app.waitFor("id:stat-rps");
  await app.waitFor("id:chart-traffic");
  await app.press("id:row-Hosts");
  await app.waitUntil(() => !app.shows("id:panel-cpu"));
});

test("selects two hosts and refreshes dashboard SQL and PromQL filters", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-example");
  await app.waitFor("id:chart-traffic");
  await app.press("id:var-host");
  await app.press("id:menu-web-1");
  await app.press("id:var-host");
  await app.press("id:menu-web-2");
  await app.waitUntil(() => seen.sql.some((q) => q.includes("host IN ('web-1','web-2')")));
  await app.waitUntil(() => seen.requests.some((r) => new URL(r.url).searchParams.get("query")?.includes('host=~"(web-1|web-2)"') === true));
});

test("moves a legacy dashboard into a nested folder", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-dashboards");
  for (const folder of ["Ops", "Hosts"]) {
    await app.press("id:folder-new");
    await app.type("id:folder-name", folder);
    await app.press("id:folder-create");
  }
  await app.press("id:folder-up");
  await app.press("id:folder-up");
  await app.press("id:move-example");
  await app.press("id:menu-/Ops/Hosts");
  await app.waitUntil(() => !app.shows("id:dash-example"));
  await app.press("id:folder-Ops");
  await app.press("id:folder-Ops/Hosts");
  await app.press("id:dash-example");
  await app.waitFor("id:dashboard-title");
  expect(JSON.parse(app.storage()["grepdash.dashboards"])[0].folder).toBe("Ops/Hosts");
  expect(JSON.parse(app.storage()["grepdash.dashboard-folders"])).toEqual(["Ops", "Ops/Hosts"]);
});

test("adds a panel in the HCL editor and saves the dashboard", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-new");
  await app.waitFor("id:dash-hcl");
  await app.waitFor("text:No problems");
  await app.press("id:add-panel");
  await app.press("id:menu-stat");
  await app.waitFor("id:panel-stat_1");
  await app.press("id:dash-save");
  await app.waitFor("id:dashboard-title");
  const saved = JSON.parse(app.storage()["grepdash.dashboards"]);
  expect(saved.length).toBe(2);
  expect(saved[1].hcl).toContain('panel "stat_1" {');
});

test("imports a Grafana dashboard and says what it left out", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-import");
  await app.paste("id:grafana-json", { text: GRAFANA });
  await app.press("id:grafana-import");
  await app.waitFor("id:import-notes");
  expect(app.texts()).toContain('· "News": news panels are not supported and were left out');
  await app.waitFor("id:panel-up");
  const saved = JSON.parse(app.storage()["grepdash.dashboards"]);
  expect(saved[1].hcl).toContain('time_range = "3h"');
});

test("menus open and choose: the time range", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-metrics");
  await app.press("label:up");
  await app.waitFor("id:promql-chart");
  await app.press("id:time-range");
  await app.press("id:menu-6h");
  await app.waitFor("label:Time range: Last 6 hours");
  await app.waitUntil(() => {
    const q = seen.requests.filter((r) => r.url.includes("query_range")).pop();
    const p = q ? new URL(q.url).searchParams : null;
    return !!p && Number(p.get("end")) - Number(p.get("start")) === 21_600;
  });
});
