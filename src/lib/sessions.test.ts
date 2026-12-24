import { expect, test } from "nsh/test";
import { parseDashboard } from "./dashboard";
import { PRESETS } from "./presets";
import { eventDetail, eventKind, foldRepeats, highlighted, holdsRecordings, playable, recordingSql, replayHtml, rrwebEvents, sessionEventsSql, sessionSource, sessionsSql } from "./sessions";

const col = (name: string, type = "String") => ({ name, type, key: "", nullable: "", default: "", semantic: "FIELD" });

test("a session is the spans that share a session id attribute", () => {
  expect(sessionSource([col("trace_id"), col("span_name")])).toBe(null);
  // A browser SDK's own session id comes before `session.id`, which a server also sets for its own sessions.
  expect(sessionSource([col("span_attributes.session.id"), col("resource_attributes.rum.sessionId")])!.session).toBe("resource_attributes.rum.sessionId");
  const src = sessionSource([col("span_attributes.session.id"), col("span_attributes.user.email")])!;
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
    const r = parseDashboard(p.hcl());
    expect([p.id, r.errors, r.warnings]).toEqual([p.id, [], []]);
    expect(r.dashboard!.rows.map((row) => row.panels.length)).toEqual([7, 1, 2, 2]);
  }
  // A table whose services follow both versions of the conventions, one that has no route, and one with no HTTP or database spans at all.
  const [services] = PRESETS;
  const both = services.hcl(["span_attributes.http.status_code", "span_attributes.http.response.status_code", "span_attributes.http.route", "span_attributes.db.system"]);
  expect(both).toContain(`COALESCE(CAST("span_attributes.http.response.status_code" AS STRING), CAST("span_attributes.http.status_code" AS STRING)) AS status`);
  expect(parseDashboard(both).errors).toEqual([]);
  const noRoute = parseDashboard(services.hcl(["span_attributes.http.response.status_code", "span_attributes.db.system.name"]));
  expect([noRoute.errors, noRoute.dashboard!.rows.slice(1).map((row) => row.panels.map((x) => x.id))]).toEqual([[], [["operations"], ["http_status"], ["db_calls", "db_slowest"]]]);
  const bare = parseDashboard(services.hcl(["service_name", "span_name"]));
  expect([bare.errors, bare.dashboard!.rows.map((row) => row.title)]).toEqual([[], ["Requests", "Operations"]]);
});

test("an event says what it was about, and the repeats of one press are one event", () => {
  const click = { attributes: { target_element: "BUTTON", target_xpath: "//html/body/div/main/div[2]/a/button", "location.href": "http://shop:8080/cart" } };
  expect(eventDetail(click, "click")).toBe("button a/button");
  expect(eventDetail({ attributes: { target_element: "INPUT", target_xpath: `//*[@id="city"]` } }, "click")).toBe("input #city");
  expect(eventDetail({ attributes: { "location.href": "http://shop:8080/#hot-products" } }, "navigation")).toBe("/#hot-products");
  expect(eventDetail({ attributes: { "http.url": "http://shop:8080/api/cart?x=1", "http.status_code": "500" } }, "error")).toBe("500 /api/cart?x=1");
  expect(eventDetail({ attributes: {} }, "other")).toBe("");
  const e = (name: string, start: number, detail = "button") => ({ span: { name, start }, kind: "click" as const, detail });
  expect(foldRepeats([e("click", 100), e("click", 101), e("click", 103), e("click", 900), e("change", 901), e("click", 902, "a")]).map((x) => [x.span.name, x.span.start, x.times])).toEqual([
    ["click", 100, 3],
    ["click", 900, 1],
    ["change", 901, 1],
    ["click", 902, 1],
  ]);
});
