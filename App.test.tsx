import { expect, open, test, type StubRequest } from "nsh/test";
import { EXAMPLE_DASHBOARD } from "./src/lib/dashboard";

const EXAMPLE_IDS = [...EXAMPLE_DASHBOARD.matchAll(/panel "([^"]+)"/g)].map((m) => m[1]);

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
  [/^SHOW CREATE TABLE "app_logs"/i, () => records([["Table", S], ["Create Table", S]], [["app_logs", `CREATE TABLE IF NOT EXISTS "app_logs" (\n  "ts" TIMESTAMP(3) NOT NULL\n)\nENGINE=mito\nWITH(\n  ttl = '7days'\n)`]])],
  [
    /^SELECT \* FROM \(\n  SELECT/i,
    () => records([["ts", "TimestampMillisecond"], ["host", S], ["usage", "Float64"], ["anomaly_score", "Float64"]], [[now - 1000, "a", 98.5, 12.4], [now - 5000, "b", 0.2, 3.6]]),
  ],
  [
    /FROM information_schema\.triggers/i,
    () =>
      records(
        [["trigger_name", S], ["trigger_id", "UInt32"], ["raw_sql", S], ["interval", "Int64"], ["labels", S], ["annotations", S], ["for", "Int64"], ["keep_firing_for", "Int64"], ["channels", S]],
        [["load1_monitor", 1024, "(SELECT host AS label_host, avg(load1) AS avg_load1 FROM public.load1 GROUP BY host HAVING avg(load1) > 10)", 60, '{"severity":"warning"}', '{"comment":"take a break"}', 180, 180, '[{"channel_type":{"Webhook":{"opts":{"timeout":"1m"},"url":"http://localhost:9093"}},"name":"alert_manager"}]']],
      ),
  ],
  [
    /FROM information_schema\.alerts/i,
    () =>
      records(
        [["trigger_id", "UInt32"], ["trigger_name", S], ["labels", S], ["annotations", S], ["status", S], ["active_at", "TimestampMicrosecond"], ["fired_at", "TimestampMicrosecond"], ["resolved_at", "TimestampMicrosecond"], ["last_sent_at", "TimestampMicrosecond"]],
        [
          [1024, "load1_monitor", '{"alert_name":"load1_monitor","host":"shanghai2","severity":"warning"}', '{"avg_load1":"12.1"}', "FIRING", `${now - 240_000}000`, `${now - 60_000}000`, null, `${now - 60_000}000`],
          [1024, "load1_monitor", '{"alert_name":"load1_monitor","host":"shanghai3","severity":"warning"}', '{"avg_load1":"11.5"}', "PENDING", `${now - 30_000}000`, null, null, null],
        ],
      ),
  ],
  [/^SELECT count\(\*\) AS spans FROM "opentelemetry_traces"/i, () => records([["spans", "Int64"]], [[172_141]])],
  [/^SELECT count\(DISTINCT trace_id\) AS traces/i, () => records([["traces", "Int64"], ["first_span", "TimestampNanosecond"], ["last_span", "TimestampNanosecond"]], [[28_045, `${now - 100_000}000000`, `${now}000000`]])],
  [
    /^WITH spans AS .* GROUP BY dst ORDER BY/i,
    () =>
      records(
        [["dst", S], ["calls", "Int64"], ["errors", "Int64"], ["p50", "Float64"], ["p95", "Float64"], ["inferred", "Int64"], ["entries", "Int64"]],
        [["frontend", 300, 10, 20, 80, 0, 300], ["checkout", 200, 10, 15, 60, 0, 0], ["valkey-cart", 100, 0, 0.2, 0.5, 100, 0]],
      ),
  ],
  [
    /^WITH spans AS .* GROUP BY src, dst ORDER BY/i,
    () =>
      records(
        [["src", S], ["dst", S], ["calls", "Int64"], ["errors", "Int64"], ["p50", "Float64"], ["p95", "Float64"], ["inferred", "Int64"]],
        [["frontend", "checkout", 200, 10, 15, 60, 0], ["checkout", "valkey-cart", 100, 0, 0.2, 0.5, 100]],
      ),
  ],
  [/^SELECT count\(\*\) AS lines\nFROM "app_logs"/i, () => records([["lines", "Int64"]], [[4]])],
  [
    /^DESC TABLE "opentelemetry_traces"/i,
    () =>
      records(
        [["Column", S], ["Type", S], ["Key", S], ["Null", S], ["Default", S], ["Semantic Type", S]],
        [
          ["timestamp", "TimestampNanosecond", "PRI", "NO", "", "TIMESTAMP"],
          ["duration_nano", "Int64", "", "YES", "", "FIELD"],
          ["trace_id", S, "", "YES", "", "FIELD"],
          ["span_status_code", S, "", "YES", "", "FIELD"],
          ["service_name", S, "PRI", "YES", "", "TAG"],
          ["span_attributes.http.status_code", "Int64", "", "YES", "", "FIELD"],
          ["span_attributes.session.id", S, "", "YES", "", "FIELD"],
          ["span_attributes.enduser.id", S, "", "YES", "", "FIELD"],
        ],
      ),
  ],
  [
    /^SELECT "duration_nano", "span_status_code", "service_name"/i,
    () =>
      records(
        [["duration_nano", "Int64"], ["span_status_code", S], ["service_name", S], ["span_attributes.http.status_code", "Int64"]],
        [...Array.from({ length: 18 }, (_, i) => [1_000_000 + i, "STATUS_CODE_OK", i % 2 ? "cart" : "frontend", 200]), [900_000_000, "STATUS_CODE_ERROR", "payments", 500], [950_000_000, "STATUS_CODE_ERROR", "payments", 500]],
      ),
  ],
  [
    /^SELECT "span_attributes\.session\.id" AS session/i,
    () =>
      records(
        [["session", S], ["started", "TimestampNanosecond"], ["ended", "TimestampNanosecond"], ["events", "Int64"], ["errors", "Int64"], ["traces", "Int64"], ["session_user", S]],
        [["s1", `${now - 120_000}000000`, `${now - 60_000}000000`, 3, 1, 2, "ada@example.com"]],
      ),
  ],
  [
    /WHERE "span_attributes\.session\.id" = 's1'/i,
    () =>
      records(
        [["timestamp", "TimestampNanosecond"], ["duration_nano", "Int64"], ["trace_id", S], ["span_id", S], ["parent_span_id", S], ["span_name", S], ["service_name", S], ["span_kind", S], ["span_status_code", S]],
        [
          [`${now - 120_000}000000`, 400_000_000, "t0", "e1", null, "documentLoad", "web", "SPAN_KIND_INTERNAL", "STATUS_CODE_OK"],
          [`${now - 90_000}000000`, 30_000_000, "t9", "e2", null, "HTTP GET /api/cart", "web", "SPAN_KIND_CLIENT", "STATUS_CODE_OK"],
          [`${now - 60_000}000000`, 50_000_000, "t1", "e3", null, "HTTP GET /checkout", "web", "SPAN_KIND_CLIENT", "STATUS_CODE_ERROR"],
        ],
      ),
  ],
  [/^SELECT "level" AS v, count\(\*\) AS n FROM "app_logs"/i, () => records([["v", S], ["n", "Int64"]], [["error", 1], ["info", 1]])],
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
function greptime(seen: Seen = { sql: [], requests: [] }, extra: Record<string, unknown> = {}, hasPipelines = true, noTriggers = false) {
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
      if (noTriggers && /information_schema\.(triggers|alerts)/.test(q)) return { status: 400, body: { code: 4001, error: "Failed to plan SQL: Table not found: greptime.information_schema.triggers" } };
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

/**
 * Presses `selector` once a closing menu's cover has gone. From NSH 0.9 a press through an interactive cover
 * fails (ERR_NSH_TEST_COVERED): a menu that just closed keeps its cover for its exit animation.
 */
async function pressUncovered(app: Awaited<ReturnType<typeof open>>, selector: string, timeout = 2000) {
  for (let waited = 0; ; waited += 50) {
    try {
      return await app.press(selector);
    } catch (e) {
      if ((e as { code?: string }).code !== "ERR_NSH_TEST_COVERED" || waited >= timeout) throw e;
      await app.wait(50);
    }
  }
}
/** The connection status once connected: a dot whose label names the server. */
const CONNECTED = "label:GreptimeDB 1.3.1: GreptimeDB 1.3.1 at http://localhost:4000";
const tabs = (sql: string) => ({ "grepdash.tabs": JSON.stringify({ tabs: [{ id: "a", title: "q", sql }], active: "a" }) });

async function goToSql(app: Awaited<ReturnType<typeof open>>) {
  await app.press("id:nav-data");
  await app.press("id:data-view-sql");
  await app.waitFor("id:sql-editor");
}

test("connects and shows the server version", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.waitFor(CONNECTED);
  await app.waitFor("id:page-dashboards");
  expect(app.shows("id:nav-query")).toBe(false);
});

test("the SQL editor suggests columns and tables as they are typed", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size, storage: tabs("") });
  await goToSql(app);
  await app.waitFor("id:schema-tree");
  await app.type("id:sql-editor", "");
  const keys = async (text: string) => {
    for (const k of text) {
      await app.keyboard.press(k === " " ? "space" : k === "\n" ? "enter" : k);
      await app.wait(20);
    }
  };
  // Enter takes the suggestion while a word is unfinished, and is a new line after a whole one.
  await keys("select us\n from cp\n\nwhere host\n");
  await app.press("id:run");
  await app.waitUntil(() => seen.sql.includes("select usage from cpu\nwhere host"));
  // The list and the suggestions share one reading of the schema.
  expect(seen.sql.filter((s) => /information_schema\.columns WHERE table_schema/.test(s)).length).toBe(1);
});

test("data tools are a task and one Data page with a tab each", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  for (const gone of ["tables", "ingest", "pipelines", "flows"]) expect(app.shows(`id:nav-${gone}`)).toBe(false);
  await app.press("id:nav-data");
  await app.waitFor("id:page-data");
  for (const tab of ["browse", "sql", "write", "pipelines", "flows"]) expect(app.shows(`id:data-view-${tab}`)).toBe(true);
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

test("filters logs by a column's value, groups them into patterns and saves the search", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-logs");
  await app.waitFor("id:facet-level-error");
  expect(app.texts()).toContain("level");
  await app.press("id:facet-level-error");
  await app.waitUntil(() => seen.sql.some((q) => q.includes(`AND "level" = 'error' ORDER BY "ts" DESC`)));
  expect(app.value("id:log-search-text")).toBe('level:"error"');
  await app.press("id:log-saved");
  await app.press("id:menu-save");
  await app.waitUntil(() => !!app.storage()["grepdash.savedSearches"]);
  expect(JSON.parse(app.storage()["grepdash.savedSearches"])[0]).toMatchObject({ name: 'app_logs: level:"error"', table: "app_logs", range: "1h" });
  await app.press("id:facet-out-level-error");
  await app.waitUntil(() => seen.sql.some((q) => q.includes(`AND ("level" <> 'error' OR "level" IS NULL) ORDER BY`)));
  await app.press("id:log-view-patterns");
  await app.waitFor("id:log-patterns");
  expect(app.texts()).toContain("GET /api/cart <*>");
  expect(app.texts()).toContain("payment gateway timeout");
  await app.press("label:1 lines: payment gateway timeout");
  await app.waitUntil(() => seen.sql.some((q) => q.includes(`"message" ILIKE '%payment gateway timeout%'`)));
  await app.type("id:log-search-text", "(oops");
  await app.press("id:log-search");
  await app.waitFor("id:error");
  expect(app.texts()).toContain("A ( is never closed");
});

test("compares the slowest spans with the rest and filters by what sets them apart", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-traces");
  await app.waitFor("id:trace-count");
  await app.press("id:trace-deltas");
  await app.waitFor("id:delta-attribute");
  expect(app.texts()).toContain("What sets the slowest 5% (900ms or longer) apart");
  expect(app.texts()).toContain("Selected · 2");
  expect(app.texts()).toContain("The rest · 18");
  expect(app.texts()).toContain("span_attributes.http.status_code");
  expect(app.texts()).toContain("differs by 100%");
  await app.press("id:delta-in-span_attributes.http.status_code-500");
  await app.waitUntil(() => seen.sql.some((q) => q.startsWith('SELECT "duration_nano"') && q.includes(`AND ("span_attributes.http.status_code" = 500) ORDER BY`)));
  expect(app.value("id:trace-where")).toBe(`"span_attributes.http.status_code" = 500`);
});

test("lists client sessions, shows what happened in one and opens an event's trace", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-sessions");
  await app.waitFor("id:session-detail");
  expect(app.texts()).toContain("1 session");
  expect(app.texts()).toContain("ada@example.com");
  await app.waitUntil(() => app.texts().includes("2 of 3 events"));
  expect(app.texts()).toContain("documentLoad");
  expect(app.texts()).not.toContain("HTTP GET /api/cart");
  await app.press("id:session-show-all");
  await app.waitUntil(() => app.texts().includes("3 of 3 events"));
  await app.press("id:session-tab-replay");
  await app.waitFor("id:session-no-replay");
  await app.press("id:session-tab-events");
  await app.press("label:error: HTTP GET /checkout");
  await app.waitFor("id:waterfall");
});

test("adds the Services dashboard from the presets", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:dash-preset");
  await app.press("id:menu-services");
  await app.waitUntil(() => seen.sql.some((q) => q.includes("approx_percentile_cont(duration_nano, 0.95)") && q.includes("service_name")));
  expect(app.texts()).toContain("Operations: the busiest first");
  expect(seen.sql.some((q) => q.includes("$"))).toBe(false);
});

test("lists alerts by state, and makes one from a log search", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-alerts");
  await app.waitFor("id:alert-detail");
  expect(app.texts()).toContain("1 firing  ·  1 pending  ·  1 alert rule");
  expect(app.texts()).toContain("host=shanghai2");
  expect(app.texts()).toContain("alert_manager → http://localhost:9093");
  expect(app.texts()).toContain("SELECT host AS label_host, avg(load1) AS avg_load1 FROM public.load1 GROUP BY host HAVING avg(load1) > 10");

  await app.press("id:nav-logs");
  await app.waitFor("id:log-mapping");
  await app.type("id:log-search-text", "timeout level:error");
  await app.press("id:log-saved");
  await app.press("id:menu-alert");
  await app.waitFor("id:alert-form");
  expect(app.value("id:alert-name")).toBe("app_logs_alert");
  await app.press("id:alert-try");
  await app.waitFor("id:alert-tried");
  expect(app.texts()).toContain("1 row now: it would be an alert.");
  await app.type("id:alert-webhook-url", "http://am:9093");
  await app.press("id:alert-create");
  await app.waitUntil(() => seen.sql.some((q) => q.startsWith('CREATE TRIGGER "app_logs_alert"')));
  const created = seen.sql.find((q) => q.startsWith("CREATE TRIGGER"))!;
  expect(created).toContain(`"message" ILIKE '%timeout%' AND "level" = 'error'`);
  expect(created).toContain(`WEBHOOK "alertmanager" URL 'http://am:9093'`);
  await app.waitFor("id:alert-detail");

  await app.press("id:alert-drop");
  await app.waitUntil(() => app.dialogs().length === 1);
});

test("says so when the database has no triggers", async () => {
  const app = await open("./App.tsx", { network: greptime({ sql: [], requests: [] }, {}, true, true), ...size });
  await app.press("id:nav-alerts");
  await app.waitFor("id:alerts-unsupported");
  expect(app.shows("id:alert-new")).toBe(false);
});

test("finds traces and opens the slowest failure", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-traces");
  await app.waitFor("id:waterfall");
  expect(app.texts()).toContain("frontend · GET /checkout");
  expect(app.texts()).toContain("2 errors");
  await app.waitFor("id:span-details");
});

test("maps every call of the time range, and says which nodes have no spans", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-traces");
  await app.waitFor("id:waterfall");
  await app.press("id:trace-map");
  await app.waitFor("id:service-map");
  expect(app.texts()).toContain("Service map · 28,045 traces");
  expect(app.texts()).toContain("No spans of their own, named from the calls to them: valkey-cart");
  expect(app.shows("id:map-shortened")).toBe(false);
  await app.waitFor("label:Service map: 3 services, 2 calls between them, from 28045 traces");
  // Another time range redraws the open map.
  await app.press("id:time-range");
  await app.wait(300);
  await app.press("text:Last 3 hours");
  await app.waitUntil(() => seen.sql.some((q) => q.startsWith("WITH spans AS") && q.includes("INTERVAL '10800 seconds'")));
});

test("browses a table's columns and DDL, then queries it", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-data");
  await app.press("label:cpu");
  await app.waitFor("id:columns");
  expect(app.texts()).toContain("public.cpu");
  await app.press("id:table-tab-ddl");
  await app.waitFor("id:ddl");
  await app.press("id:query-table");
  await app.waitFor("id:page-data");
  await app.waitFor("id:results");
  expect(app.texts()).toContain("3 rows");
  await app.press("id:data-view-browse");
  await app.press("id:data-view-sql");
  await app.waitFor("id:results");
});

test("writes line protocol", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-data");
  await app.press("id:data-view-write");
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
  await app.press("id:nav-data");
  await app.press("id:data-view-pipelines");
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
  await app.press("id:nav-data");
  await app.press("id:data-view-pipelines");
  await app.waitFor("text:No pipelines yet");
  expect(seen.sql.some((q) => q.includes("table_name = 'pipelines'"))).toBe(true);
  expect(seen.sql.some((q) => q.includes("FROM greptime_private.pipelines"))).toBe(false);
});

// ---------------------------------------------------------------- Data Tools tasks

const MALFORMED_LOGS = [
  '{"timestamp": "2026-11-27T08:00:00Z", "level": "info", "service": "api", "message": "ok"}',
  '{"timestamp": "2026-11-27 25:61", "level": "error", "service": "api", "message": "bad time"}',
  '{"timestamp": "2026-11-27T08:00:02Z", "level": "warn", "service": "worker", "message": "slow"}',
].join("\n");

/** Requests that would write records, save a pipeline or create a Flow. */
const writesOf = (seen: Seen) =>
  seen.requests.filter((r) => r.method === "POST" && (r.url.includes("/v1/events/logs") || /\/v1\/events\/pipelines\/(?!dryrun)/.test(r.url) || r.url.includes("/influxdb/write")));

const taskStubs = (seen: Seen) =>
  greptime(seen, {
    [`POST ${DB}/v1/events/pipelines/import_app_logs*`]: (r: StubRequest) => (seen.requests.push(r), { body: { pipelines: [{ name: "import_app_logs" }] } }),
    [`POST ${DB}/v1/events/logs*`]: (r: StubRequest) => (seen.requests.push(r), { body: { output: [{ affectedrows: 3 }] } }),
  });

test("imports JSON logs: corrects a timestamp in place, previews without writing, writes, opens the table", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: taskStubs(seen), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-import-logs");
  await app.waitFor("id:step-source");
  await app.clear("id:source-text");
  await app.paste("id:source-text", { text: MALFORMED_LOGS });
  await app.waitFor("id:issue-1-timestamp");
  expect(app.texts()).toContain('timestamp: "2026-11-27 25:61" is not an RFC 3339 time, such as 2026-01-31T08:00:00Z');

  await app.clear("id:fix-1-timestamp");
  await app.type("id:fix-1-timestamp", "2026-11-27T08:00:01Z");
  await app.press("id:fix-apply-1-timestamp");
  await app.waitUntil(() => !app.shows("id:record-issues"));

  await app.press("id:step-target");
  await app.clear("id:target-table");
  await app.type("id:target-table", "app_logs");
  await app.press("id:task-preview");
  await app.waitFor("id:import-preview");
  const dry = seen.requests.find((r) => r.url.includes("/dryrun"))!;
  const sent = JSON.parse(dry.body!);
  expect(sent.data_type).toBe("application/x-ndjson");
  expect(JSON.parse(sent.data.split("\n")[1]).timestamp).toBe("2026-11-27T08:00:01Z");
  expect(sent.pipeline).toContain("index: timestamp");
  expect(writesOf(seen).length).toBe(0);

  await app.press("id:import-write");
  await app.waitFor("id:import-done");
  const logs = seen.requests.find((r) => r.url.includes("/v1/events/logs"))!;
  const p = new URL(logs.url).searchParams;
  expect([p.get("db"), p.get("table"), p.get("pipeline_name")]).toEqual(["public", "app_logs", "import_app_logs"]);
  expect(logs.body!.split("\n").length).toBe(3);
  expect(seen.requests.some((r) => r.url.startsWith(`${DB}/v1/events/pipelines/import_app_logs`))).toBe(true);

  await app.press("id:open-target");
  await app.waitFor("id:table-name");
  expect(app.texts()).toContain("public.app_logs");
  expect(app.shows("id:columns")).toBe(true);
});


test("an import revision stays written after another preview or navigation, and an edit can be written", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: taskStubs(seen), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-import-logs");
  await app.press("id:step-target");
  await app.clear("id:target-table");
  await app.type("id:target-table", "app_logs");

  await app.press("id:task-preview");
  await app.waitFor("id:import-preview");
  await app.press("id:import-write");
  await app.waitFor("id:import-done");

  await app.press("id:task-preview");
  await app.waitUntil(() => seen.requests.filter((r) => r.url.includes("/dryrun")).length === 2 && app.enabled("id:task-preview"));
  expect(app.enabled("id:import-write")).toBe(false);
  expect(app.shows("id:import-done")).toBe(true);

  await app.press("id:tasks-back");
  await app.press("id:task-import-logs");
  await app.press("id:task-preview");
  await app.waitFor("id:import-preview");
  expect(app.enabled("id:import-write")).toBe(false);

  await app.press("id:step-target");
  await app.clear("id:target-table");
  await app.type("id:target-table", "app_logs_again");
  expect(app.enabled("id:import-write")).toBe(false);
  await app.press("id:task-preview");
  await app.waitFor("id:import-preview");
  await app.press("id:import-write");
  await app.waitFor("id:import-done");
  const writes = seen.requests.filter((r) => r.url.includes("/v1/events/logs"));
  expect(writes.map((r) => new URL(r.url).searchParams.get("table"))).toEqual(["app_logs", "app_logs_again"]);
});

test("opening an imported table uses the database where the batch was written", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const network = taskStubs(seen);
  const handleSql = network[`POST ${DB}/v1/sql*`];
  const app = await open("./App.tsx", {
    network: {
      ...network,
      ["POST " + DB + "/v1/sql*"]: (r: StubRequest) =>
        new URLSearchParams(r.body ?? "").get("sql") === "SHOW DATABASES"
          ? { body: records([["Database", S]], [["public"], ["other"]]) }
          : handleSql(r),
    },
    ...size,
  });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-import-logs");
  await app.press("id:step-target");
  await app.clear("id:target-table");
  await app.type("id:target-table", "app_logs");
  await app.press("id:task-preview");
  await app.waitFor("id:import-preview");
  await app.press("id:import-write");
  await app.waitFor("id:import-done");

  await app.press("id:db-switcher");
  await app.press("id:menu-db:other");
  await pressUncovered(app, "id:open-target");
  await app.waitFor("id:table-name");
  expect(app.texts()).toContain("public.app_logs");
});

test("aggregates over time: previews a bounded query, creates a Flow only when asked", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-aggregate");
  await app.waitUntil(() => app.texts().includes("avg(usage)"));
  await app.press("id:task-preview");
  await app.waitFor("id:aggregate-preview");
  const q = seen.sql.find((s) => s.includes("date_bin"))!;
  expect(q).toContain(`WHERE "ts" >= now() - '1 hour'::INTERVAL`);
  expect(q).toContain("LIMIT 200");
  expect(seen.sql.some((s) => /CREATE FLOW/i.test(s))).toBe(false);

  await app.press("id:aggregate-create-flow");
  await app.waitFor("id:aggregate-done");
  const create = seen.sql.find((s) => /CREATE FLOW/i.test(s))!;
  expect(create.startsWith('CREATE FLOW IF NOT EXISTS "cpu_avg_5m_flow"\nSINK TO "cpu_avg_5m"')).toBe(true);
  expect(create).toContain('GROUP BY time_window, "host"');
});

test("browses a table with a filter and continues in SQL", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-browse");
  await app.waitUntil(() => app.texts().includes('SELECT * FROM "app_logs"\nORDER BY "ts" DESC\nLIMIT 100'));
  await app.press("id:task-preview");
  await app.waitFor("id:browse-preview");
  expect(app.texts()).toContain("2 rows");
  await app.press("id:step-filter");
  await app.press("id:filter-add");
  await app.waitUntil(() => app.texts().some((t) => t.includes(`WHERE "level" = ''`)));
  await app.press("id:browse-sql");
  await app.waitFor("id:sql-editor");
  await app.waitUntil(() => seen.sql.some((s) => s.startsWith(`SELECT * FROM "app_logs"\nWHERE "level" = ''`)));
  expect(writesOf(seen).length).toBe(0);
});

test("the task chooser names the GreptimeDB blog post behind each new template, and the task links to it", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.waitFor("id:task-anomalies");
  expect(app.texts()).toContain("GreptimeDB blog: Anomaly detection in SQL: GreptimeDB's three scoring functions");
  expect(app.texts()).toContain("GreptimeDB blog: From Loki to GreptimeDB: a practical dual-write migration");
  await app.press("id:task-anomalies");
  await app.press("id:task-reference");
  expect(app.openedUrls()).toContain("https://greptime.com/blogs/2026-06-03-greptimedb-anomaly-detection-functions.html");
});

test("finds anomalies: scores each host's usage over the last hour and lists the outliers, writing nothing", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-anomalies");
  await app.waitUntil(() => app.texts().includes("MAD score of usage > 3"));
  await app.press("id:task-preview");
  await app.waitFor("id:anomaly-preview");
  expect(app.texts()).toContain("2 values scored above 3 in the last 1 hour");
  const q = seen.sql.find((s) => s.includes("anomaly_score_mad"))!;
  expect(q).toContain(`OVER (PARTITION BY "host" ORDER BY "ts" ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`);
  expect(q).toContain("WHERE anomaly_score > 3");

  await app.press("id:step-score");
  await app.press("text:IQR fences");
  await app.waitUntil(() => app.texts().some((t) => t.includes(`anomaly_score_iqr("usage", 1.5)`)));
  expect(writesOf(seen).length).toBe(0);
  expect(seen.sql.some((s) => /^(ALTER|CREATE|INSERT|DELETE)/i.test(s))).toBe(false);
});

test("searches logs by whole words, ignoring case, with a level filter", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-search-logs");
  await app.waitUntil(() => app.texts().some((t) => t.includes(`matches_term(lower("message"), 'error')`)));
  await app.press("id:step-search");
  await app.clear("id:search-terms");
  await app.type("id:search-terms", "Timeout");
  await app.press("id:step-filter");
  await app.press("id:filter-add");
  await app.press("id:task-preview");
  await app.waitFor("id:search-preview");
  const q = seen.sql.find((s) => s.includes("matches_term"))!;
  expect(q).toContain(`matches_term(lower("message"), 'timeout')`);
  expect(q).toContain(`AND "level" = ''`);
  expect(q).toContain(`WHERE "ts" >= now() - '1 hour'::INTERVAL`);
  expect(app.texts()).toContain("2 lines, newest first");
});

test("sets data retention: reads the current TTL, applies only after confirming, and says what changed", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-retention");
  await app.waitUntil(() => app.texts().includes("Table app_logs keeps data for 7days."));
  expect(app.texts()).toContain(`ALTER TABLE "app_logs" SET 'ttl' = '30d'`);

  // Cancelled: nothing is sent.
  app.onDialog(() => "Cancel");
  await app.press("id:retention-apply");
  await app.waitUntil(() => app.dialogs().length === 1);
  expect(app.dialogs()[0]).toMatchObject({ title: "Delete data older than 30d in app_logs?" });
  expect(seen.sql.some((s) => s.startsWith("ALTER"))).toBe(false);

  await app.press("id:step-ttl");
  await app.press("id:ttl-90d");
  app.onDialog(() => "Apply retention");
  await app.press("id:retention-apply");
  await app.waitFor("id:retention-done");
  expect(seen.sql).toContain(`ALTER TABLE "app_logs" SET 'ttl' = '90d'`);
  expect(app.texts()).toContain("Table app_logs now keeps data for 90d.");
});

test("a filter condition's value keeps every key typed", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-browse");
  await app.press("id:step-filter");
  await app.press("id:filter-add");
  const draft = JSON.parse(app.storage()["grepdash.drafts"]).browse;
  const id = draft.steps.find((s: { module: string }) => s.module === "filter").settings.conditions[0].id;
  await app.type(`id:filter-value-${id}`, "error");
  await app.waitUntil(() => app.texts().some((t) => t.includes(`WHERE "level" = 'error'`)));
});

const stepOrder = (app: Awaited<ReturnType<typeof open>>) => (JSON.parse(app.storage()["grepdash.drafts"] ?? "{}")["import-logs"]?.steps ?? []).map((s: { module: string }) => s.module).join(",");

test("edits the import's steps: removes and inserts timestamp parsing, drags and moves it, refuses a bad move, previews without writing", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.waitFor(CONNECTED);
  await app.press("id:nav-tasks");
  await app.press("id:task-import-logs");
  await app.waitFor("id:step-mapping");

  await app.press("id:step-timestamp");
  await app.press("id:remove-timestamp");
  await app.waitUntil(() => !app.shows("id:step-timestamp"));
  expect(stepOrder(app)).toBe("source,mapping,target");

  await app.press("id:insert-2");
  await app.press("id:menu-timestamp");
  await app.waitFor("id:step-timestamp");
  expect(stepOrder(app)).toBe("source,mapping,timestamp,target");
  expect(app.texts()).toContain("Parse timestamp");
  await app.waitFor("id:sample-out");

  await app.drag("id:drag-timestamp", { y: -100 });
  await app.waitUntil(() => stepOrder(app) === "source,timestamp,mapping,target");
  await app.press("id:move-down-timestamp");
  await app.waitUntil(() => stepOrder(app) === "source,mapping,timestamp,target");

  await app.press("id:step-mapping");
  await app.clear("id:map-to-timestamp");
  await app.type("id:map-to-timestamp", "time");
  await app.press("id:step-timestamp");
  await app.waitUntil(() => app.texts().includes("time · RFC 3339"));
  await app.press("id:move-up-timestamp");
  await app.waitFor("id:edit-error");
  expect(app.texts()).toContain("Can't move Parse timestamp there: Parse timestamp needs the field time, which no step before it provides. The steps are as they were.");
  expect(stepOrder(app)).toBe("source,mapping,timestamp,target");

  await app.press("id:task-preview");
  await app.waitFor("id:import-preview");
  const dry = JSON.parse(seen.requests.find((r) => r.url.includes("/dryrun"))!.body!);
  expect(dry.pipeline).toContain('"timestamp, time"');
  expect(writesOf(seen).length).toBe(0);
});

test("a pipeline's ingest shortcut carries the pipeline over", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-data");
  await app.press("id:data-view-pipelines");
  await app.press("label:nginx");
  await app.waitFor("id:pipeline-yaml");
  await app.press("id:pipeline-ingest");
  await app.waitFor("id:logs-body");
  await app.waitUntil(() => app.texts().includes("nginx"));
});

test("lists flows", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-data");
  await app.press("id:data-view-flows");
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

test("a GreptimeDB started later is found by itself, and the open dashboard loads", async () => {
  let up = false;
  const seen: Seen = { sql: [], requests: [] };
  const routes = greptime(seen);
  const network = Object.fromEntries(Object.entries(routes).map(([k, answer]) => [k, (r: StubRequest) => (!up ? { error: "connection refused" } : typeof answer === "function" ? (answer as (r: StubRequest) => object)(r) : answer)]));
  const app = await open("./App.tsx", { ...size, network });
  await app.waitFor("id:no-db-banner");
  await app.press("id:nav-dashboards");
  await app.press("id:dash-example");
  await app.waitFor("id:panel-error-rps");
  up = true;
  await app.waitFor("id:stat-rps", { timeout: 8000 });
  expect(app.shows("id:no-db-banner")).toBe(false);
  expect(app.shows("text:Disconnected")).toBe(false);
});

test("a refused password is not tried again", async () => {
  let asked = 0;
  const app = await open("./App.tsx", { ...size, network: greptime(undefined, { [`GET ${DB}/health`]: { body: {} }, [`POST ${DB}/v1/sql*`]: (r: StubRequest) => (new URLSearchParams(String(r.body)).get("sql")?.includes("version()") && asked++, { status: 401, body: "" }) }) });
  await app.waitFor("text:Disconnected");
  const once = asked;
  await app.wait(4000);
  expect(asked).toBe(once);
});

test("with nothing at localhost, points to setting up GreptimeDB; without processes, the ways to run it", async () => {
  // The headless host keeps no files and runs no programs, as the web build: the card lists the other ways.
  const app = await open("./App.tsx", { ...size, network: greptime(undefined, { [`GET ${DB}/health`]: { error: "connection refused" } }) });
  await app.waitFor("id:no-db-banner");
  expect(app.texts().some((t) => t.startsWith("Nothing answers at http://localhost:4000."))).toBe(true);
  await app.press("id:no-db-setup");
  await app.waitFor("id:local-card");
  await app.waitFor("id:local-manual");
  expect(app.shows("id:no-db-banner")).toBe(false);
  expect(app.texts()).toContain("This build of GrepDash can't install programs. Run GreptimeDB one of these ways, then connect to it above.");
  expect(app.texts().some((t) => t.startsWith("docker run -p 127.0.0.1:4000-4003:4000-4003"))).toBe(true);
});

test("Settings points AI assistants to the MCP server; without processes, to running it from source", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-settings");
  await app.waitFor("id:mcp-card");
  expect(app.texts()).toContain("AI ASSISTANTS (MCP)");
  expect(app.shows("id:mcp-from-source")).toBe(true);
  expect(app.shows("id:mcp-install")).toBe(false);
  await app.press("id:mcp-docs");
  expect(app.openedUrls()).toContain("https://github.com/JetSquirrel/GrepDash#mcp-server");
});

test("the setup banner can be dismissed, and stays away while connected", async () => {
  const app = await open("./App.tsx", { ...size, network: greptime(undefined, { [`GET ${DB}/health`]: { error: "connection refused" } }) });
  await app.waitFor("id:no-db-banner");
  await app.press("id:no-db-dismiss");
  await app.waitUntil(() => !app.shows("id:no-db-banner"));
  const ok = await open("./App.tsx", { network: greptime(), ...size });
  await ok.waitFor(CONNECTED);
  expect(ok.shows("id:no-db-banner")).toBe(false);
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
  await pressUncovered(app, "id:var-host");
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
  await pressUncovered(app, "id:folder-Ops");
  await app.press("id:folder-Ops/Hosts");
  await app.press("id:dash-example");
  await app.waitFor("id:dashboard-title");
  expect(JSON.parse(app.storage()["grepdash.dashboards"])[0].folder).toBe("Ops/Hosts");
  expect(JSON.parse(app.storage()["grepdash.dashboard-folders"])).toEqual(["Ops", "Ops/Hosts"]);
});

test("adds a panel in the dashboard editor and saves the dashboard", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-new");
  await app.waitFor("id:frame-requests");
  await app.waitFor("text:No problems");
  await app.press("id:add-panel");
  await app.press("id:menu-stat");
  await app.waitFor("id:panel-stat_1");
  await pressUncovered(app, "id:dash-save");
  await app.waitFor("id:dashboard-title");
  const saved = JSON.parse(app.storage()["grepdash.dashboards"]);
  expect(saved.length).toBe(2);
  expect(saved[1].hcl).toContain('panel "stat_1" {');
});

test("adds a builder panel, which queries without hand-written SQL", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-new");
  await app.waitFor("text:No problems");
  await app.press("id:add-panel");
  await app.press("id:menu-builder");
  await app.waitFor("id:panel-builder_1");
  await app.waitFor("text:No problems");
  await app.waitUntil(() => seen.sql.some((q) => q.startsWith(`SELECT date_bin(`) && q.includes(`avg("cpu") AS "avg_cpu"`) && q.includes(`FROM "host_stats"`)));
});

/** The panel ids of the dashboard being edited, by row, as its HCL says once saved. */
async function savedLayout(app: Awaited<ReturnType<typeof open>>) {
  await app.press("id:dash-save");
  await app.waitFor("id:dashboard-title");
  const hcl: string = JSON.parse(app.storage()["grepdash.dashboards"])[0].hcl;
  return { hcl, ids: [...hcl.matchAll(/panel "([^"]+)"/g)].map((m) => m[1]) };
}

async function editExample(app: Awaited<ReturnType<typeof open>>) {
  await app.press("id:nav-dashboards");
  await app.press("id:dash-example");
  await app.press("id:dash-edit");
  await app.waitFor("id:frame-rps");
}

test("the dashboard editor shows the dashboard or its code, not both", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await editExample(app);
  expect(app.shows("id:dash-hcl")).toBe(false);
  expect(app.shows("id:drag-rps")).toBe(true);
  await app.press("label:Code");
  await app.waitFor("id:dash-hcl");
  expect(app.shows("id:frame-rps")).toBe(false);
  await app.press("label:Graph");
  await app.waitFor("id:frame-rps");
});

test("dragging a panel moves its block in the HCL, keeping its data", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await editExample(app);
  await app.waitFor("id:stat-rps");
  const before = seen.requests.length;
  // From the first stat to the right of the third: rps goes after p99.
  await app.drag("id:drag-rps", { x: 900, y: 0 });
  await app.waitUntil(() => app.texts().includes("Moved Requests / s"));
  // The panels moved and resized keep their data: nothing loads again.
  await app.wait(300);
  expect(seen.requests.slice(before).map((r) => r.url).filter((u) => !u.includes("/health"))).toEqual([]);
  const { hcl, ids } = await savedLayout(app);
  expect(ids.indexOf("rps")).toBeGreaterThan(ids.indexOf("p99"));
  expect(ids.slice().sort()).toEqual([...EXAMPLE_IDS].sort());
  // The comments of the example are still there.
  expect(hcl).toContain("# A dashboard is HCL");
});

const readIds = (app: Awaited<ReturnType<typeof open>>) => [...(JSON.parse(app.storage()["grepdash.dashboards"])[0].hcl as string).matchAll(/panel "([^"]+)"/g)].map((m) => m[1]);

test("panels drag right on an open dashboard: the others make room, letting go saves, Undo brings it back", async () => {
  const seen: Seen = { sql: [], requests: [] };
  const app = await open("./App.tsx", { network: greptime(seen), ...size });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-example");
  await app.waitFor("id:stat-rps");
  expect(app.shows("id:remove-rps")).toBe(false);
  const queries = () => seen.requests.map((r) => r.url).filter((u) => !u.includes("/health")).length;
  // Until every panel has asked for its data.
  let before = -1;
  while (before !== queries()) {
    before = queries();
    await app.wait(200);
  }
  const error = app.layout("id:frame-error_rate")!;

  await app.dragAndHold("id:drag-rps", { x: 620, y: 0 });
  await app.waitFor("id:drop-place");
  // Error rate stands where Requests stood, before anything is saved.
  await app.waitUntil(() => app.layout("id:frame-error_rate")!.x < error.x - 100);
  await app.drop();
  await app.waitUntil(() => !app.shows("id:drop-place") && !!app.storage()["grepdash.dashboards"]);
  expect(readIds(app).indexOf("rps")).toBeGreaterThan(readIds(app).indexOf("error_rate"));
  await app.wait(400);
  expect(queries()).toBe(before);

  await app.press("id:dash-view-undo");
  await app.waitUntil(() => app.layout("id:frame-error_rate")!.x === error.x);
  expect(readIds(app)).toEqual([...EXAMPLE_IDS]);
  expect(app.shows("id:dash-view-undo")).toBe(false);
});

test("a panel held at the bottom edge scrolls the dashboard and lands in a row further down", async () => {
  const app = await open("./App.tsx", { network: greptime(), width: 1300, height: 560 });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-example");
  await app.waitFor("id:frame-rps");
  const last = EXAMPLE_IDS.at(-1)!;
  const y = app.layout(`id:frame-${last}`)!.y;
  const from = app.layout("id:drag-rps")!;
  await app.dragAndHold("id:drag-rps", { x: 0, y: 545 - from.y - from.height / 2 });
  await app.waitUntil(() => app.layout(`id:frame-${last}`)!.y < Math.min(y - 100, 520));
  await app.wait(1500);
  await app.drop();
  await app.waitFor("id:dash-view-undo");
  expect(readIds(app).indexOf("rps")).toBeGreaterThan(EXAMPLE_IDS.length - 3);
});

test("a panel dropped where it was stays, and each edge resizes one way", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-example");
  await app.waitFor("id:frame-rps");
  await app.drag("id:drag-rps", { x: 40, y: 10 });
  await app.wait(400);
  expect(app.shows("id:dash-view-undo")).toBe(false);

  const was = app.layout("id:frame-rps")!;
  await app.drag("id:resize-right-rps", { x: 100, y: 80 });
  await app.waitFor("id:dash-view-undo");
  const wide = app.layout("id:frame-rps")!;
  expect(wide.width > was.width && wide.height === was.height).toBe(true);
  await app.wait(300);
  await app.drag("id:resize-bottom-rps", { x: 100, y: 65 });
  await app.waitUntil(() => app.layout("id:frame-rps")!.height === was.height + 60);
  expect(app.layout("id:frame-rps")!.width).toBe(wide.width);
});

test("phones read dashboards without handles", async () => {
  const app = await open("./App.tsx", { network: greptime(), width: 390, height: 800 });
  await app.press("id:nav-dashboards");
  await app.press("id:dash-example");
  await app.waitFor("id:frame-rps");
  expect(app.shows("id:drag-rps")).toBe(false);
});

test("resizing, removing and undoing in the dashboard editor", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...size });
  await editExample(app);
  await app.drag("id:resize-rps", { x: 200, y: 90 });
  await app.waitUntil(() => app.texts().some((t) => /^Requests \/ s: \d+ of 24 columns wide, \d+ high$/.test(t)));
  await app.press("id:remove-error_rate");
  await app.waitUntil(() => !app.shows("id:frame-error_rate"));
  await app.press("id:dash-undo");
  await app.waitFor("id:frame-error_rate");
  const { hcl } = await savedLayout(app);
  const rps = /panel "rps" \{[^}]*\}/.exec(hcl)![0];
  expect(Number(/width\s*=\s*(\d+)/.exec(rps)![1])).toBeGreaterThan(6);
  expect(Number(/height\s*=\s*(\d+)/.exec(rps)![1])).toBeGreaterThan(4);
  expect(hcl).toContain('panel "error_rate" {');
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
