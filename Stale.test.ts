import { expect, open, test, type StubRequest } from "nsh/test";

// A slow answer that comes after a newer request must not show in its place: the pages' loaders, against a
// GreptimeDB that takes its time over chosen statements.

const DB = "http://localhost:4000";
const S = "String";
type Column = [name: string, type: string];
const records = (columns: Column[], rows: unknown[][]) => ({
  output: [{ records: { schema: { column_schemas: columns.map(([name, data_type]) => ({ name, data_type })) }, rows, total_rows: rows.length } }],
  execution_time_ms: 3,
});
const now = Math.floor(Date.now() / 1000) * 1000;
const TABLES = ["app_logs", "audit_logs", "opentelemetry_traces"];

/** What the database `db` answers: rows and columns that name the table they came from. */
function answer(q: string, db: string): unknown {
  const one = (re: RegExp) => re.exec(q)?.[1];
  if (/^SELECT version/.test(q)) return records([["v", S]], [["1.3.1"]]);
  if (/^SHOW DATABASES/.test(q)) return records([["Database", S]], [["public"], ["staging"]]);
  if (/FROM information_schema\.columns WHERE/.test(q)) return records([["table_name", S], ["column_name", S], ["data_type", S], ["semantic_type", S]], [[`in_${db}`, "ts", "timestamp(3)", "TIMESTAMP"]]);
  if (/FROM information_schema\.tables WHERE table_schema/.test(q)) return records([["table_name", S], ["table_type", S], ["engine", S], ["table_rows", "Int64"]], [...TABLES, `in_${db}`].map((t) => [t, "BASE TABLE", "mito", 2]));
  if (/table_name = 'pipelines'/.test(q)) return records([["table_name", S]], [["pipelines"]]);
  if (/FROM information_schema\.flows/.test(q)) return records([["flow_name", S], ["flow_definition", S], ["sink_table_name", S]], [[`flow_in_${db}`, "SELECT 1", "sink"]]);
  if (/pipelines GROUP BY name/.test(q)) return records([["name", S], ["created_at", "TimestampNanosecond"]], [["nginx", "1795762634322593400"], ["apache", "1795762634322593400"]]);
  const pipeline = one(/pipelines WHERE name = '(\w+)'/);
  if (pipeline) return records([["name", S], ["created_at", "TimestampNanosecond"], ["pipeline", S]], [[pipeline, "1795762634322593400", `# ${pipeline}\nversion: 2\n`]]);
  const described = one(/^DESC TABLE "(\w+)"/);
  if (described)
    return records(
      [["Column", S], ["Type", S], ["Key", S], ["Null", S], ["Default", S], ["Semantic Type", S]],
      [["ts", "TimestampMillisecond", "PRI", "NO", "", "TIMESTAMP"], ["message", S, "", "YES", "", "FIELD"], [`${described}_id`, "Int64", "", "YES", "", "FIELD"]],
    );
  if (/^SELECT trace_id, service_name/.test(q))
    return records(
      [["trace_id", S], ["service_name", S], ["span_name", S], ["parent_span_id", S], ["timestamp", "TimestampNanosecond"], ["duration_nano", "Int64"], ["span_status_code", S]],
      ["t1", "t2"].map((id) => [id, "web", `GET /${id}`, null, `${now}000000`, 50_000_000, "STATUS_CODE_OK"]),
    );
  if (/^SELECT trace_id, max/.test(q)) return records([["trace_id", S], ["last_seen", "TimestampNanosecond"]], [["t1", `${now}000000`], ["t2", `${now}000000`]]);
  const trace = one(/WHERE trace_id = '(\w+)'/);
  if (trace)
    return records(
      [["timestamp", "TimestampNanosecond"], ["duration_nano", "Int64"], ["trace_id", S], ["span_id", S], ["parent_span_id", S], ["span_name", S], ["service_name", S], ["span_kind", S], ["span_status_code", S]],
      [[`${now}000000`, 50_000_000, trace, "s1", null, `span of ${trace}`, "web", "SPAN_KIND_SERVER", "STATUS_CODE_OK"]],
    );
  const read = one(/^SELECT \* FROM "(\w+_logs)"/);
  if (read) {
    // The two seconds of lines after the newest one a live tail knows, else the first three.
    const after = one(/to_timestamp_millis\((\d+)\)/);
    const from = after ? Number(after) : now - 60_000;
    const lines = Array.from({ length: after ? 2 : q.includes("just one") ? 1 : 3 }, (_, i) => [from + (i + 1) * 1000, `${read} ${(from - now) / 1000 + 61 + i}`]);
    return records([["ts", "TimestampMillisecond"], ["message", S]], lines.reverse());
  }
  return records([["a", "Int64"]], [[1]]);
}

/** `delay` says how many milliseconds a statement takes. */
function greptime(delay: (q: string, db: string) => number) {
  return {
    [`GET ${DB}/health`]: { body: {} },
    [`GET ${DB}/v1/prometheus/*`]: { body: { status: "success", data: [] } },
    [`POST ${DB}/v1/sql*`]: (r: StubRequest) => {
      const q = new URLSearchParams(r.body ?? "").get("sql") ?? "";
      const db = new URL(r.url).searchParams.get("db") ?? "public";
      return { body: answer(q, db), delay: delay(q, db) || 5 };
    },
  };
}

type App = Awaited<ReturnType<typeof open>>;
const start = (delay: (q: string, db: string) => number, extra: Record<string, unknown> = {}) =>
  open("./App.tsx", { width: 1400, height: 900, clock: {}, network: { ...greptime(delay), ...extra } } as Parameters<typeof open>[1]);
const SLOW = 3000;
const slow = (re: RegExp) => (q: string) => (re.test(q) ? SLOW : 0);
/** Long enough for every slow answer to have come. */
const settle = (app: App) => app.clock!.runFor(SLOW * 2);
const logLines = (app: App) => app.texts().filter((t) => /^\w+_logs \d+$/.test(t));

test("logs: a slow table's lines do not replace those of the table picked after it", async () => {
  const app = await start(slow(/FROM "app_logs"/));
  await app.press("id:nav-logs");
  await app.wait(500);
  await app.press("id:log-table");
  await app.wait(300);
  await app.press("text:audit_logs");
  await settle(app);
  expect(logLines(app)).toEqual(["audit_logs 3", "audit_logs 2", "audit_logs 1"]);
});

test("logs: a live tail slower than its interval shows each line once", async () => {
  const app = await start((q) => (/to_timestamp_millis/.test(q) ? 4000 : 0));
  await app.press("id:nav-logs");
  await app.wait(500);
  await app.press("id:live");
  await app.clock!.runFor(15_000);
  const lines = logLines(app);
  expect(lines.length).toBeGreaterThan(5);
  expect(lines).toEqual([...new Set(lines)]);
});

test("logs: a live tail's answer for the table before is dropped", async () => {
  const app = await start((q) => (/FROM "app_logs".*to_timestamp_millis/.test(q) ? SLOW : 0));
  await app.press("id:nav-logs");
  await app.wait(500);
  await app.press("id:live");
  await app.clock!.runFor(3100); // the first tail is out
  await app.press("id:log-table");
  await app.wait(300);
  await app.press("text:audit_logs");
  await app.press("id:live");
  await settle(app);
  expect(logLines(app).filter((l) => l.startsWith("app_logs"))).toEqual([]);
});

test("tables: slow columns do not replace those of the table opened after it", async () => {
  const app = await start(slow(/DESC TABLE "app_logs"/));
  await app.press("id:nav-data");
  await app.wait(500);
  await app.press("text:app_logs");
  await app.press("text:audit_logs");
  await settle(app);
  expect(app.texts()).toContain("audit_logs_id");
  expect(app.texts()).not.toContain("app_logs_id");
});

test("traces: a slow trace does not replace the one opened after it", async () => {
  const app = await start(slow(/trace_id = 't1'/));
  await app.press("id:nav-traces");
  await app.wait(500); // opens t1, the first result
  await app.type("id:trace-id", "t2");
  await app.submit("id:trace-id");
  await settle(app);
  expect(app.texts().some((t) => t.includes("span of t2"))).toBe(true);
  expect(app.texts().some((t) => t.includes("span of t1"))).toBe(false);
});

test("pipelines: slow YAML does not replace the pipeline opened after it, nor a new one", async () => {
  const app = await start(slow(/name = 'nginx'/));
  await app.press("id:nav-data");
  await app.press("id:data-view-pipelines");
  await app.wait(500);
  await app.press("text:nginx");
  await app.press("text:apache");
  await settle(app);
  expect(app.value("id:pipeline-yaml")).toContain("# apache");
  await app.press("text:nginx");
  await app.press("id:pipeline-new");
  await settle(app);
  expect(app.value("id:pipeline-yaml")).not.toContain("# nginx");
});

test("the schema tree keeps the database picked last", async () => {
  const app = await start((q, db) => (db === "public" && /information_schema\.(tables|columns) WHERE table_schema/.test(q) ? SLOW : 0));
  await app.press("id:nav-data");
  await app.press("id:data-view-sql");
  await app.wait(300);
  await app.press("id:db-switcher");
  await app.wait(300);
  await app.press("id:menu-db:staging");
  await settle(app);
  expect(app.texts()).toContain("in_staging");
  expect(app.texts()).not.toContain("in_public");
});

test("flows: the list is of the database picked last", async () => {
  const app = await start((q, db) => (db === "public" && /information_schema\.flows/.test(q) ? SLOW : 0));
  await app.press("id:nav-data");
  await app.press("id:data-view-flows");
  await app.wait(300);
  await app.press("id:db-switcher");
  await app.wait(300);
  await app.press("id:menu-db:staging");
  await settle(app);
  expect(app.texts()).toContain("flow_in_staging");
  expect(app.texts()).not.toContain("flow_in_public");
});

test("the status is the connection picked last, not a slow check of the one before", async () => {
  const connections = {
    profiles: [["a", "Slow", "http://slow.test:4000"], ["b", "Local", DB]].map(([id, name, url]) => ({ id, name, conn: { url, database: "public", username: "", password: "", timezone: "+00:00" }, remember: false })),
    active: "a",
  };
  const app = await open("./App.tsx", {
    width: 1400, height: 900, clock: {},
    storage: { "grepdash.connections": JSON.stringify(connections) },
    network: { ...greptime(() => 0), "GET http://slow.test:4000/health": { status: 503, delay: SLOW } },
  } as Parameters<typeof open>[1]);
  await app.wait(300);
  await app.press("id:conn-switcher");
  await app.wait(300);
  await app.press("id:menu-p:b");
  await settle(app);
  expect(app.accessibility("id:status")?.label ?? "").toContain("GreptimeDB 1.3.1");
});

test("logs: a search that finds fewer lines than are shown lists them", async () => {
  const app = await start(() => 0);
  await app.press("id:nav-logs");
  await app.waitFor("text:app_logs 3");
  await app.type("id:log-search-text", '"just one"');
  await app.submit("id:log-search-text");
  await app.waitUntil(() => logLines(app).length === 1);
  expect(logLines(app)).toEqual(["app_logs 1"]);
});
