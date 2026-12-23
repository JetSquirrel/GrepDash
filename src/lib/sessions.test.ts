import { expect, test } from "nsh/test";
import { parseDashboard } from "./dashboard";
import { PRESETS } from "./presets";
import { eventKind, highlighted, holdsRecordings, playable, recordingSql, replayHtml, rrwebEvents, sessionEventsSql, sessionSource, sessionsSql } from "./sessions";

const col = (name: string, type = "String") => ({ name, type, key: "", nullable: "", default: "", semantic: "FIELD" });

test("a session is the spans that share a session id attribute", () => {
  expect(sessionSource([col("trace_id"), col("span_name")])).toBe(null);
  const src = sessionSource([col("span_attributes.rum.sessionId"), col("span_attributes.session.id"), col("span_attributes.user.email")])!;
  expect(src).toEqual({ session: "span_attributes.session.id", user: "span_attributes.user.email" });
  expect(sessionsSql(src, { sinceSeconds: 60, search: "ada_", errorsOnly: true, limit: 10 })).toBe(
    `SELECT "span_attributes.session.id" AS session, min("timestamp") AS started, max("timestamp") AS ended, count(*) AS events, sum(CASE WHEN span_status_code = 'STATUS_CODE_ERROR' THEN 1 ELSE 0 END) AS errors, count(DISTINCT trace_id) AS traces, max("span_attributes.user.email") AS session_user ` +
      `FROM "opentelemetry_traces" WHERE "span_attributes.session.id" IS NOT NULL AND "timestamp" >= now() - INTERVAL '60 seconds' AND ("span_attributes.session.id" ILIKE '%ada\\_%' OR "span_attributes.user.email" ILIKE '%ada\\_%') ` +
      `GROUP BY 1 HAVING sum(CASE WHEN span_status_code = 'STATUS_CODE_ERROR' THEN 1 ELSE 0 END) > 0 ORDER BY started DESC LIMIT 10`,
  );
  expect(sessionEventsSql({ session: "span_attributes.session.id" }, "it's")).toBe(`SELECT * FROM "opentelemetry_traces" WHERE "span_attributes.session.id" = 'it''s' ORDER BY "timestamp" LIMIT 5000`);
});

test("spans are told apart as errors, page loads, actions and requests", () => {
  const kind = (name: string, o: object = {}) => eventKind({ name, status: "ok", kind: "internal", attributes: {}, ...o } as never);
  expect([kind("documentLoad"), kind("click Checkout"), kind("HTTP GET /x"), kind("x", { kind: "client" }), kind("render"), kind("click", { status: "error" })]).toEqual(["navigation", "click", "request", "request", "other", "error"]);
  expect(["error", "navigation", "click", "request", "other"].map((k) => highlighted(k as never))).toEqual([true, true, true, false, false]);
});

test("a recording's chunks are put back together into rrweb events", () => {
  const { events, lost } = rrwebEvents([
    { body: '{"type":3,"timestamp":30,"data":{}}', chunk: "1", chunks: "1" },
    { body: '{"type":2,"timest', chunk: "1", chunks: "2" },
    { body: 'amp":20,"data":{}}', chunk: "2", chunks: "2" },
    { body: '{"type":4,"timestamp":10,"data":{}}' },
    { body: '{"type":3,"times', chunk: "1", chunks: "2" },
    { body: "not json" },
  ]);
  expect(events.map((e: any) => [e.type, e.timestamp])).toEqual([[4, 10], [2, 20], [3, 30]]);
  expect(lost).toBe(2);
  expect([playable(events), playable(events.slice(0, 1)), playable([events[0], events[2]])]).toEqual([true, false, false]);
  const html = replayHtml([{ type: 2, timestamp: 1, data: { text: "</script><b>" } }], true);
  expect(html).toContain('"\\u003c/script>\\u003cb>"');
  expect(html.split("</script>").length).toBe(3);
  expect(recordingSql("s1", 10)).toBe(
    `SELECT "timestamp", body, json_get_string("log_attributes", '["rr-web.chunk"]') AS chunk, json_get_string("log_attributes", '["rr-web.total-chunks"]') AS chunks FROM "opentelemetry_logs" ` +
      `WHERE coalesce(json_get_string("resource_attributes", '["rum.sessionId"]'), json_get_string("resource_attributes", 'rum.sessionId')) = 's1' AND json_get_string("log_attributes", '["rr-web.event"]') IS NOT NULL ORDER BY "timestamp" LIMIT 10`,
  );
  expect(holdsRecordings([col("body"), col("log_attributes", "Json"), col("resource_attributes", "Json")])).toBe(true);
  expect(holdsRecordings([col("body"), col("log_attributes")])).toBe(false);
});

test("the presets are dashboards without problems", () => {
  for (const p of PRESETS) {
    const r = parseDashboard(p.hcl);
    expect([p.id, r.errors, r.warnings]).toEqual([p.id, [], []]);
    expect(r.dashboard!.rows.map((row) => row.panels.length)).toEqual([7, 1, 2, 2]);
  }
});
