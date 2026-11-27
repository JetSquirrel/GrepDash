import { expect, open, test, type StubRequest } from "nsh/test";

const DB = "http://localhost:4000";

const records = (columns: [string, string][], rows: unknown[][]) => ({
  output: [{ records: { schema: { column_schemas: columns.map(([name, data_type]) => ({ name, data_type })) }, rows, total_rows: rows.length } }],
  execution_time_ms: 3,
});

/** A GreptimeDB that answers the dashboard's SQL by what the statement starts with. */
function greptime(extra: Record<string, unknown> = {}) {
  const sqlOf = (r: StubRequest) => new URLSearchParams(r.body ?? "").get("sql") ?? "";
  return {
    [`GET ${DB}/health`]: { body: {} },
    [`POST ${DB}/v1/sql*`]: (r: StubRequest) => {
      const q = sqlOf(r);
      if (/^SELECT version\(\)/i.test(q)) return { body: records([["v", "String"]], [["1.3.1"]]) };
      if (/^SHOW DATABASES/i.test(q)) return { body: records([["Database", "String"]], [["public"], ["information_schema"]]) };
      if (/information_schema\.tables WHERE table_schema/i.test(q))
        return { body: records([["table_name", "String"], ["table_type", "String"], ["engine", "String"], ["table_rows", "Int64"]], [["app_logs", "BASE TABLE", "mito", 2], ["cpu", "BASE TABLE", "mito", 3]]) };
      if (/^DESC TABLE "app_logs"/i.test(q))
        return {
          body: records(
            [["Column", "String"], ["Type", "String"], ["Key", "String"], ["Null", "String"], ["Default", "String"], ["Semantic_type", "String"]],
            [
              ["ts", "TimestampMillisecond", "PRI", "NO", "", "TIMESTAMP"],
              ["level", "String", "", "YES", "", "FIELD"],
              ["message", "String", "", "YES", "", "FIELD"],
            ],
          ),
        };
      if (/^SELECT \* FROM "app_logs"/i.test(q))
        return { body: records([["ts", "TimestampMillisecond"], ["level", "String"], ["message", "String"]], [[Date.now() - 1000, "error", "payment gateway timeout"], [Date.now() - 2000, "info", "GET /api/cart 200"]]) };
      if (/FROM information_schema.columns c JOIN/i.test(q))
        return { body: records([["table_name", "String"], ["column_name", "String"], ["data_type", "String"]], [["cpu", "usage", "double"], ["cpu", "idle", "double"], ["app_logs", "message", "string"]]) };
      if (/^select ts, host, cpu/i.test(q))
        return { body: records([["ts", "TimestampMillisecond"], ["host", "String"], ["cpu", "Float64"]], [[1000, "a", 1], [2000, "a", 2]]) };
      if (/^select \* from nope/i.test(q)) return { status: 400, body: { code: 4001, error: "Table not found: greptime.public.nope" } };
      return { body: records([["a", "Int64"]], [[1]]) };
    },
    [`GET ${DB}/v1/prometheus/api/v1/label/__name__/values*`]: { body: { status: "success", data: ["host_stats", "http_requests_total"] } },
    [`GET ${DB}/v1/prometheus/api/v1/query_range*`]: (r: StubRequest) => {
      const p = new URL(r.url).searchParams;
      const start = Number(p.get("start"));
      return { body: { status: "success", data: { resultType: "matrix", result: [{ metric: { __name__: p.get("query")!, host: "web-1" }, values: [[start, "1"], [start + 12, "2"]] }] } } };
    },
    ...extra,
  };
}

const big = { width: 1280, height: 800 };

test("connects and shows the server version", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...big });
  await app.waitUntil(() => app.texts().some((t) => t.includes("1.3.1")));
  expect(app.texts().find((t) => t.includes("1.3.1"))).toBe("http://localhost:4000 · public · 1.3.1");
});

/** The code editor takes no typed text in tests: a test's SQL is the one the app kept from last time. */
const withSql = (sql: string) => ({ storage: { "grepdash.sql": sql } });

test("runs SQL and shows rows, then a chart", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...big, ...withSql("select ts, host, cpu from host_stats") });
  await app.waitFor("text:Run a query to see its results");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:results");
  expect(app.texts()).toContain("2 rows");
  await app.press("id:view-chart");
  await app.waitFor("id:query-chart");
});

test("shows a query's error", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...big, ...withSql("select * from nope") });
  await app.press("id:run");
  await app.waitFor("id:error");
  expect(app.texts()).toContain("Table not found: greptime.public.nope");
});

test("charts a PromQL query from the metric list", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...big });
  await app.press("id:tab-metrics");
  await app.press("label:host_stats");
  await app.waitFor("id:promql-chart");
  expect(app.value("id:promql")).toBe("host_stats");
  expect(app.texts()).toContain('cpu{__field__="usage"}');
  expect(app.texts()).toContain("Metrics (4)");
  expect(app.texts().some((t) => t.startsWith("1 series · step 12s"))).toBe(true);
});

test("reads a logs table", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...big });
  await app.press("id:tab-logs");
  await app.waitFor("id:log-mapping");
  expect(app.texts().find((t) => t.includes("lines · time"))).toBe("2 lines · time ts · message message · level level");
});

test("opens a table from the browser in the query page", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...big });
  await app.press("id:tab-tables");
  await app.press("label:app_logs");
  await app.waitFor("id:columns");
  await app.press("id:query-table");
  await app.waitFor("id:results");
  expect(app.texts()).toContain("2 rows");
});

test("saves the connection without the password unless asked", async () => {
  const app = await open("./App.tsx", { network: greptime(), ...big });
  await app.press("id:tab-settings");
  await app.clear("id:conn-db");
  await app.type("id:conn-db", "metrics");
  await app.type("id:conn-pass", "secret");
  await app.press("id:conn-save");
  await app.waitUntil(() => !!app.storage()["grepdash.connection"]);
  const saved = JSON.parse(app.storage()["grepdash.connection"]);
  expect(saved.database).toBe("metrics");
  expect(saved.password).toBe("");
});

test("sends basic auth when a user is set", async () => {
  let auth = "";
  const app = await open("./App.tsx", {
    ...big,
    storage: { "grepdash.connection": JSON.stringify({ url: DB, database: "public", username: "u", password: "p", remember: true, timezone: "+00:00" }) },
    network: greptime({
      [`GET ${DB}/health`]: (r: StubRequest) => {
        auth = r.headers.authorization ?? r.headers.Authorization ?? "";
        return { body: {} };
      },
    }),
  });
  await app.waitUntil(() => auth !== "");
  expect(auth).toBe(`Basic ${btoa("u:p")}`);
});

test("says when GreptimeDB is unreachable", async () => {
  const app = await open("./App.tsx", { ...big, network: greptime({ [`GET ${DB}/health`]: { error: "connection refused" } }) });
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("Not connected")));
});
