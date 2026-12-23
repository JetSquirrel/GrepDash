// bun test mcp — the MCP server end to end, against a stubbed GreptimeDB HTTP API.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { readDraft } from "../src/lib/sharedDraft";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "./config";
import { createServer } from "./server";

const dir = mkdtempSync(join(tmpdir(), "grepdash-mcp-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Call {
  method: string;
  path: string;
  sql?: string;
  body?: string;
  auth?: string | null;
}
let calls: Call[] = [];

const records = (columns: [string, string][], rows: unknown[][]) => ({
  output: [{ records: { schema: { column_schemas: columns.map(([name, data_type]) => ({ name, data_type })) }, rows, total_rows: rows.length } }],
  execution_time_ms: 3,
});

/** Answers like GreptimeDB for the statements the tools send. */
function greptime(sqlText: string): unknown {
  if (/information_schema\.tables/.test(sqlText) && /greptime_private/.test(sqlText)) return records([["table_name", "String"]], []);
  if (/information_schema\.tables/.test(sqlText)) return records([["table_name", "String"], ["table_type", "String"], ["engine", "String"], ["table_rows", "Int64"]], [["users", "BASE TABLE", "mito", 2]]);
  if (/information_schema\.columns/.test(sqlText))
    return records(
      [["table_name", "String"], ["column_name", "String"], ["data_type", "String"], ["semantic_type", "String"]],
      [
        ["users", "ts", "TimestampMillisecond", "TIMESTAMP"],
        ["users", "name", "String", "TAG"],
        ["users", "password", "String", "FIELD"],
      ],
    );
  if (/^DESC TABLE/.test(sqlText))
    return records(
      [["Column", "String"], ["Type", "String"], ["Key", "String"], ["Null", "String"], ["Default", "String"], ["Semantic Type", "String"]],
      [
        ["ts", "TimestampMillisecond", "PRI", "NO", "", "TIMESTAMP"],
        ["name", "String", "PRI", "YES", "", "TAG"],
        ["password", "String", "", "YES", "", "FIELD"],
      ],
    );
  if (/^SHOW CREATE TABLE/.test(sqlText)) return records([["Table", "String"], ["Create Table", "String"]], [["users", 'CREATE TABLE "users" (...)']]);
  if (/^SELECT version\(\)/.test(sqlText)) return records([["v", "String"]], [["0.17.0"]]);
  if (/^CREATE FLOW/.test(sqlText)) return { output: [{ affectedrows: 0 }], execution_time_ms: 1 };
  if (/^INSERT/.test(sqlText)) return { output: [{ affectedrows: 1 }], execution_time_ms: 1 };
  return records(
    [["ts", "TimestampMillisecond"], ["name", "String"], ["password", "String"]],
    [
      [1700000000000, "ada", "hunter2"],
      [1700000001000, "bob", null],
    ],
  );
}

beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const body = typeof init.body === "string" ? init.body : undefined;
    const call: Call = { method: init.method ?? "GET", path: url.pathname + url.search, body, auth: (init.headers as Record<string, string>)?.Authorization ?? null };
    if (url.pathname === "/v1/sql") call.sql = new URLSearchParams(body).get("sql") ?? "";
    calls.push(call);
    let out: unknown = {};
    if (call.sql != null) out = greptime(call.sql);
    else if (url.pathname === "/v1/events/pipelines/dryrun")
      out = [{ schema: [{ name: "msg", data_type: "STRING", column_type: "FIELD" }, { name: "greptime_timestamp", data_type: "TIMESTAMP_NANOSECOND", column_type: "TIMESTAMP" }], rows: [[{ value: "ok" }, { value: 1 }]] }];
    else if (url.pathname === "/v1/events/logs") out = { output: [{ affectedrows: 3 }] };
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

function server(flags: string[] = []) {
  const s = createServer(parseConfig(["--drafts-dir", dir, "--audit-enabled", "false", "--user", "u", "--password", "p", ...flags], {}));
  let id = 0;
  const rpc = async (method: string, params?: unknown) => (await s.handle({ jsonrpc: "2.0", id: ++id, method, params })) as any;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { text: r.result.content[0].text as string, isError: !!r.result.isError };
  };
  return { s, rpc, call };
}

describe("protocol", () => {
  test("initialize negotiates the protocol version", async () => {
    const { rpc } = server();
    expect((await rpc("initialize", { protocolVersion: "2025-06-18" })).result.protocolVersion).toBe("2025-06-18");
    expect((await rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-11-25");
  });
  test("notifications get no answer; unknown methods an error", async () => {
    const { s, rpc } = server();
    expect(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect((await rpc("nope")).error.code).toBe(-32601);
    expect(((await s.handle({ id: 1 })) as any).error.code).toBe(-32600);
  });
  test("tools list with schemas; read-only mode says which refuse", async () => {
    const { rpc } = server();
    const tools = (await rpc("tools/list")).result.tools;
    expect(tools.map((t: any) => t.name)).toContain("execute_sql");
    for (const t of tools) expect(t.inputSchema.type).toBe("object");
    expect(tools.find((t: any) => t.name === "create_pipeline").description).toContain("read-only");
    expect(tools.find((t: any) => t.name === "execute_sql").annotations.readOnlyHint).toBe(true);
  });
});

describe("GreptimeDB tools", () => {
  test("execute_sql masks sensitive columns and sends Basic auth", async () => {
    const { call } = server();
    const r = await call("execute_sql", { query: "SELECT * FROM users" });
    expect(r.isError).toBe(false);
    expect(r.text).toBe("ts,name,password\n1700000000000,ada,******\n1700000001000,bob,");
    expect(calls[0].auth).toBe(`Basic ${btoa("u:p")}`);
  });
  test("execute_sql refuses writes in read-only mode without calling the database", async () => {
    const { call } = server();
    const r = await call("execute_sql", { query: "SELECT 1; DROP TABLE users" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Dangerous operation blocked");
    expect(calls).toHaveLength(0);
  });
  test("execute_sql runs writes when allowed", async () => {
    const { call } = server(["--allow-write", "true"]);
    expect((await call("execute_sql", { query: "INSERT INTO users VALUES (1, 'x', 'y')" })).text).toContain("Rows affected: 1");
  });
  test("execute_sql honours limit and format", async () => {
    const { call } = server(["--mask-enabled", "false"]);
    const r = JSON.parse((await call("execute_sql", { query: "SELECT * FROM users", format: "json", limit: 1 })).text);
    expect(r.data).toEqual([{ ts: 1700000000000, name: "ada", password: "hunter2" }]);
    expect(r.truncated).toBe(true);
  });
  test("execute_tql builds TQL EVAL from validated times", async () => {
    const { call } = server();
    const r = await call("execute_tql", { query: "up", start: "1700000000", end: "1700000600", step: "1m" });
    expect(r.isError).toBe(false);
    expect(calls[0].sql).toBe("TQL EVAL (1700000000, 1700000600, '1m') up");
    expect((await call("execute_tql", { query: "up", start: "0", end: "1", step: "1m'); DROP TABLE t; --" })).isError).toBe(true);
    expect((await call("execute_tql", { query: "up; DROP TABLE t", start: "0", end: "1", step: "1m" })).isError).toBe(true);
  });
  test("query_range assembles ALIGN … BY … FILL and checks the pieces", async () => {
    const { call } = server();
    await call("query_range", { table: "host_stats", select: "ts, host, avg(cpu) RANGE '5m'", align: "1m", by: "host", fill: "PREV", where: "host = 'a'" });
    expect(calls[0].sql).toBe(`SELECT ts, host, avg(cpu) RANGE '5m' FROM "host_stats" WHERE host = 'a' ALIGN '1m' BY (host) FILL PREV LIMIT 1001`);
    expect((await call("query_range", { table: "t", select: "1", align: "1m", where: "1=1; DROP TABLE t" })).isError).toBe(true);
    expect((await call("query_range", { table: "t", select: "(SELECT 1) INTO x", align: "1m" })).isError).toBe(true);
  });
  test("describe_table reports semantics, DDL and masked samples", async () => {
    const { call } = server();
    const r = JSON.parse((await call("describe_table", { table: "users" })).text);
    expect(r.time_index).toBe("ts");
    expect(r.primary_keys).toEqual(["name"]);
    expect(r.create_table).toContain("CREATE TABLE");
    expect(r.samples.rows[0].password).toBe("******");
    expect(calls.at(-1)!.sql).toBe(`SELECT * FROM "users" ORDER BY "ts" DESC LIMIT 5`);
  });
  test("explain_query wraps SQL and rewrites TQL", async () => {
    const { call } = server();
    await call("explain_query", { query: "SELECT 1", analyze: true });
    expect(calls[0].sql).toBe("EXPLAIN ANALYZE SELECT 1");
    await call("explain_query", { query: "TQL EVAL (0, 10, '5s') up" });
    expect(calls[1].sql).toBe("TQL EXPLAIN (0, 10, '5s') up");
    expect((await call("explain_query", { query: "DELETE FROM t", analyze: true })).isError).toBe(true);
  });
  test("health_check", async () => {
    const { call } = server();
    const r = JSON.parse((await call("health_check")).text);
    expect(r).toMatchObject({ status: "healthy", version: "0.17.0", read_only: true });
  });
  test("pipeline writes are refused in read-only mode", async () => {
    const { call } = server();
    const r = await call("create_pipeline", { name: "p", pipeline: "transform: []" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("read-only");
    expect(calls).toHaveLength(0);
  });
});

describe("dashboards", () => {
  test("validate_dashboard lists problems by line", async () => {
    const { call } = server();
    const good = JSON.parse((await call("validate_dashboard", { hcl: 'dashboard "d" {\n  row "r" {\n    panel "p" {\n      promql = "up"\n    }\n  }\n}' })).text);
    expect(good.valid).toBe(true);
    expect(good.outline.rows[0].panels[0].id).toBe("p");
    const bad = JSON.parse((await call("validate_dashboard", { hcl: 'dashboard "d" {\n  row "r" {\n    panel "p" {\n      type = "pie"\n' })).text);
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);
  });
  test("import_grafana_dashboard converts to HCL", async () => {
    const { call } = server();
    const r = await call("import_grafana_dashboard", { json: JSON.stringify({ title: "G", panels: [{ type: "timeseries", title: "CPU", gridPos: { w: 12, h: 8 }, targets: [{ expr: "rate(cpu[5m])" }] }] }) });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("rate(cpu[5m])");
  });
});

describe("task drafts", () => {
  const sample = ['{"time":"2026-12-01T10:00:00Z","lvl":"info","msg":"ok"}', '{"time":"2026-12-01T10:00:01Z","lvl":"warn","msg":"slow"}'].join("\n");

  test("create, edit at a revision, preview, then apply only with writes allowed", async () => {
    const { call } = server();
    const created = JSON.parse((await call("create_draft", { task: "import-logs", sample })).text);
    expect(created.revision).toBe(1);
    expect(created.steps.map((s: any) => s.module)).toEqual(["source", "mapping", "timestamp", "target"]);
    expect(created.steps[1].settings.fields.map((f: any) => f.from)).toEqual(["time", "lvl", "msg"]);

    const edited = JSON.parse(
      (await call("update_draft", { id: created.id, revision: 1, edits: [{ op: "set", step: "timestamp", settings: { field: "time", format: "rfc3339" } }, { op: "set", step: "target", settings: { table: "app_logs" } }] })).text,
    );
    expect(edited.revision).toBe(2);
    expect(edited.issues).toEqual([]);

    const stale = await call("update_draft", { id: created.id, revision: 1, edits: [{ op: "set", step: "target", settings: { table: "x" } }] });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("revision 2");

    calls = [];
    const preview = JSON.parse((await call("preview_draft", { id: created.id })).text);
    expect(preview).toMatchObject({ draft_id: created.id, revision: 2, wrote: 0 });
    expect(preview.mapped.rows).toHaveLength(2);
    expect(preview.dry_run.columns.map((c: any) => c.name)).toEqual(["msg", "greptime_timestamp"]);
    expect(calls.some((c) => c.path.startsWith("/v1/events/logs") || c.path.startsWith("/v1/events/pipelines/import"))).toBe(false);

    expect((await call("apply_draft", { id: created.id, revision: 2 })).isError).toBe(true);
    const w = server(["--allow-write", "true"]);
    expect((await w.call("apply_draft", { id: created.id, revision: 1 })).text).toContain("revision 2");
    calls = [];
    const applied = await w.call("apply_draft", { id: created.id, revision: 2 });
    expect(applied.text).toContain("Wrote 3 rows to public.app_logs");
    expect(calls.map((c) => `${c.method} ${c.path.split("?")[0]}`)).toContain("POST /v1/events/pipelines/import_app_logs");
    expect(calls.at(-1)!.path).toContain("/v1/events/logs?db=public&table=app_logs&pipeline_name=import_app_logs");

    // The app reads the file, which now says the revision is written: neither side writes it again.
    const file = readDraft(created.id, await readFile(join(dir, `${created.id}.json`), "utf8"))!;
    expect(file).toMatchObject({ revision: 2, lastWrittenRevision: 2, connection: { database: "public", url: "http://localhost:4000" } });
    calls = [];
    expect((await w.call("apply_draft", { id: created.id, revision: 2 })).text).toContain("has already been written");
    expect(calls.some((c) => c.path.startsWith("/v1/events/logs"))).toBe(false);
  });

  test("a draft names its server without the user and password in its address", async () => {
    const { call } = server(["--url", "http://ops:secret@localhost:4000/"]);
    const d = JSON.parse((await call("create_draft", { task: "browse" })).text);
    const text = await readFile(join(dir, `${d.id}.json`), "utf8");
    expect(JSON.parse(text).connection.url).toBe("http://localhost:4000");
    expect(text).not.toContain("secret");
  });

  test("an edit that breaks the order is refused and nothing is saved", async () => {
    const { call } = server();
    const d = JSON.parse((await call("create_draft", { task: "import-logs", sample })).text);
    // Mapping renames time to ts and the time step reads ts, so the time step cannot move before the mapping.
    const fields = d.steps[1].settings.fields.map((f: any) => (f.from === "time" ? { ...f, to: "ts" } : f));
    const r = await call("update_draft", {
      id: d.id,
      revision: 1,
      edits: [
        { op: "set", step: "mapping", settings: { fields } },
        { op: "set", step: "timestamp", settings: { field: "ts" } },
        { op: "move", step: "timestamp", to: 1 },
      ],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("edit 3: Can't move");
    expect(r.text).toContain("needs the field ts");
    expect(r.text).toContain("Nothing was saved");
    expect(JSON.parse((await call("get_draft", { id: d.id })).text).revision).toBe(1);
  });

  test("settings are checked against the module", async () => {
    const { call } = server();
    const d = JSON.parse((await call("create_draft", { task: "browse" })).text);
    expect((await call("update_draft", { id: d.id, revision: 1, edits: [{ op: "set", step: "limit", settings: { rows: "lots" } }] })).text).toContain("must be number");
    expect((await call("update_draft", { id: d.id, revision: 1, edits: [{ op: "set", step: "limit", settings: { nope: 1 } }] })).text).toContain("no setting nope");
  });

  test("browse preview runs its query; drafts are listed and readable as resources", async () => {
    const { call, rpc } = server();
    const d = JSON.parse((await call("create_draft", { task: "browse" })).text);
    await call("update_draft", { id: d.id, revision: 1, edits: [{ op: "set", step: "table", settings: { table: "users" } }] });
    const p = JSON.parse((await call("preview_draft", { id: d.id })).text);
    expect(p.sql).toContain(`FROM "users"`);
    expect(p.result.rows[0].password).toBe("******");
    expect(JSON.parse((await call("list_drafts")).text).some((x: any) => x.id === d.id)).toBe(true);
    const uris = (await rpc("resources/list")).result.resources.map((r: any) => r.uri);
    expect(uris).toContain(`grepdash://drafts/${d.id}`);
    expect(uris).toContain("greptime://users/schema");
  });

  test("the new templates are listed; anomalies preview their scoring query", async () => {
    const { call } = server();
    const ids = JSON.parse((await call("list_task_templates")).text).map((t: any) => t.id);
    expect(ids).toEqual(["import-logs", "aggregate", "browse", "anomalies", "search-logs", "retention"]);
    const d = JSON.parse((await call("create_draft", { task: "anomalies" })).text);
    await call("update_draft", { id: d.id, revision: 1, edits: [{ op: "set", step: "source_table", settings: { table: "users" } }] });
    const p = JSON.parse((await call("preview_draft", { id: d.id })).text);
    expect(p.sql).toContain("anomaly_score_mad(");
    expect(p.sql).toContain(`FROM "users"`);
  });

  test("retention previews the current TTL and its statement, and is never applied over MCP", async () => {
    const w = server(["--allow-write", "true"]);
    const d = JSON.parse((await w.call("create_draft", { task: "retention" })).text);
    await w.call("update_draft", { id: d.id, revision: 1, edits: [{ op: "set", step: "retention_scope", settings: { table: "users" } }] });
    const p = JSON.parse((await w.call("preview_draft", { id: d.id })).text);
    expect(p.change_sql).toBe(`ALTER TABLE "users" SET 'ttl' = '30d'`);
    expect(p.current.ttl).toBe(null);
    calls.length = 0;
    const applied = await w.call("apply_draft", { id: d.id, revision: 2 });
    expect(applied.isError).toBe(true);
    expect(applied.text).toContain("applied in GrepDash");
    expect(calls.some((c) => /ALTER/i.test(c.sql ?? ""))).toBe(false);
  });
});

describe("resources and prompts", () => {
  test("table data reads as masked CSV, at most 100 rows", async () => {
    const { rpc } = server();
    const r = (await rpc("resources/read", { uri: "greptime://users/data" })).result.contents[0];
    expect(r.mimeType).toBe("text/csv");
    expect(r.text).toContain("ada,******");
    expect(calls[0].sql).toBe(`SELECT * FROM "users" LIMIT 100`);
    expect((await rpc("resources/read", { uri: `greptime://x";drop/data` })).error).toBeDefined();
  });
  test("prompts render with their arguments", async () => {
    const { rpc } = server();
    const names = (await rpc("prompts/list")).result.prompts.map((p: any) => p.name);
    expect(names).toContain("build_dashboard");
    const msg = (await rpc("prompts/get", { name: "investigate_logs", arguments: { table: "app_logs", symptom: "500s" } })).result.messages[0];
    expect(msg.content.text).toContain("app_logs");
    expect((await rpc("prompts/get", { name: "investigate_logs", arguments: {} })).error.code).toBe(-32602);
  });
});
