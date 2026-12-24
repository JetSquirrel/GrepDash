import { expect, test } from "nsh/test";
import { facetColumns, facetSql, logsSql, logsWhere } from "../pages/LogsPage";
import type { ColumnInfo } from "./greptime";
import { logPatterns, mainLevel, patternSearch, templateOf } from "./logPatterns";
import { compileSearch, filterState, filterWord, toggleFilter } from "./logQuery";

const col = (name: string, type: string, semantic = "FIELD"): ColumnInfo => ({ name, type, key: "", nullable: "YES", default: "", semantic });
const columns = [
  col("ts", "TimestampMillisecond", "TIMESTAMP"),
  col("level", "String"),
  col("service", "String", "TAG"),
  col("host", "String", "TAG"),
  col("message", "String"),
  col("trace_id", "String"),
  col("latency_ms", "Float64"),
  col("ok", "Boolean"),
  col("log_attributes", "Json"),
  col("span_attributes.http.route", "String"),
];
const cx = { columns, message: "message" };
const c = (q: string) => compileSearch(q, cx);

test("words and phrases are looked for in the message", () => {
  expect(c("")).toBe("");
  expect(c("timeout")).toBe(`"message" ILIKE '%timeout%'`);
  expect(c(`gateway "timed out"`)).toBe(`"message" ILIKE '%gateway%' AND "message" ILIKE '%timed out%'`);
  expect(c("pay*ment")).toBe(`"message" ILIKE '%pay%ment%'`);
  expect(c(`"50%_*" it's`)).toBe(`"message" ILIKE '%50\\%\\_*%' AND "message" ILIKE '%it''s%'`);
});

test("a colon names a column, unless the left side is not one", () => {
  expect(c("level:error")).toBe(`"level" = 'error'`);
  expect(c(`service:"check out"`)).toBe(`"service" = 'check out'`);
  expect(c("host:web-*")).toBe(`"host" LIKE 'web-%'`);
  expect(c("trace_id:*")).toBe(`"trace_id" IS NOT NULL`);
  expect(c("-trace_id:*")).toBe(`"trace_id" IS NULL`);
  expect(c("span_attributes.http.route:/cart")).toBe(`"span_attributes.http.route" = '/cart'`);
  expect(c("10:30:01 http://x")).toBe(`"message" ILIKE '%10:30:01%' AND "message" ILIKE '%http://x%'`);
});

test("numbers, booleans and JSON paths compare as what they are", () => {
  expect(c("latency_ms:>500")).toBe(`"latency_ms" > 500`);
  expect(c("latency_ms:<=1.5 latency_ms:12")).toBe(`"latency_ms" <= 1.5 AND "latency_ms" = 12`);
  expect(c("latency_ms:12*")).toBe(`CAST("latency_ms" AS STRING) LIKE '12%'`);
  expect(c("ok:TRUE")).toBe(`"ok" = true`);
  expect(c("log_attributes.http.method:GET")).toBe(`coalesce(json_get_string("log_attributes", '["http.method"]'), json_get_string("log_attributes", 'http.method')) = 'GET'`);
  expect(c("log_attributes.level:warn")).toBe(`json_get_string("log_attributes", '["level"]') = 'warn'`);
  expect(c("log_attributes.http.status:>=500")).toBe(`coalesce(json_get_float("log_attributes", '["http.status"]'), json_get_float("log_attributes", 'http.status')) >= 500`);
  expect(() => c("latency_ms:slow")).toThrow(`latency_ms is a number, and "slow" is not`);
});

test("not, or and grouping", () => {
  expect(c("-level:debug")).toBe(`("level" <> 'debug' OR "level" IS NULL)`);
  expect(c("NOT cache -retry")).toBe(`NOT ("message" ILIKE '%cache%') AND NOT ("message" ILIKE '%retry%')`);
  expect(c("level:error OR level:warn")).toBe(`("level" = 'error' OR "level" = 'warn')`);
  expect(c("timeout AND (service:cart OR service:payments) -host:db-1")).toBe(
    `"message" ILIKE '%timeout%' AND ("service" = 'cart' OR "service" = 'payments') AND ("host" <> 'db-1' OR "host" IS NULL)`,
  );
  expect(c("and or not")).toBe(`"message" ILIKE '%and%' AND "message" ILIKE '%or%' AND "message" ILIKE '%not%'`);
  expect(() => c("(a")).toThrow("A ( is never closed");
  expect(() => c("a)")).toThrow("A ) has no ( before it");
  expect(() => c("a OR")).toThrow("The search ends where a word should follow");
  expect(() => c("AND a")).toThrow("AND needs a word on both sides");
});

test("filters are words of the search, added and taken out", () => {
  expect(filterWord("service", "cart", false)).toBe(`service:"cart"`);
  expect(filterWord("service", null, false)).toBe("-service:*");
  let q = toggleFilter("timeout", "level", "error", false);
  expect(q).toBe(`timeout level:"error"`);
  expect(filterState(q, "level", "error")).toBe("in");
  expect(filterState("level:error", "level", "error")).toBe("in");
  expect(filterState(q, "level", "warn")).toBe(null);
  q = toggleFilter(q, "level", "error", true);
  expect(q).toBe(`timeout -level:"error"`);
  expect(filterState(q, "level", "error")).toBe("out");
  expect(toggleFilter(q, "level", "error", true)).toBe("timeout");
  expect(toggleFilter("a OR b", "level", "error", false)).toBe(`(a OR b) level:"error"`);
  expect(toggleFilter("", "host", null, true)).toBe("host:*");
  expect(c(toggleFilter("", "service", `say "hi"`, false))).toBe(`"service" = 'say "hi"'`);
});

test("the page's SQL: the range, the search, the filter; a line's surroundings; a column's values", () => {
  const m = { time: "ts", message: "message", level: "level", service: "service", traceId: "trace_id" };
  expect(logsSql({ table: "app_logs", m, seconds: 60, search: "timeout level:error", where: "latency_ms > 5", columns, limit: 10 })).toBe(
    `SELECT * FROM "app_logs" WHERE "ts" >= now() - INTERVAL '60 seconds' AND "message" ILIKE '%timeout%' AND "level" = 'error' AND (latency_ms > 5) ORDER BY "ts" DESC LIMIT 10`,
  );
  // A session recording's lines are left out of a table that can hold them, until they are asked for.
  const otel = [...columns, { ...columns[0], name: "scope_name" }];
  expect(logsWhere({ m, seconds: 60, search: "", where: "", columns: otel })).toBe(`"ts" >= now() - INTERVAL '60 seconds' AND ("scope_name" IS NULL OR "scope_name" <> 'rum.rr-web')`);
  expect(logsWhere({ m, seconds: 60, search: "scope_name:rum.rr-web", where: "", columns: otel })).toBe(`"ts" >= now() - INTERVAL '60 seconds' AND "scope_name" = 'rum.rr-web'`);
  expect(logsWhere({ m, seconds: 0, search: "", where: "", between: [1000, 61000] })).toBe(`"ts" >= to_timestamp_millis(1000) AND "ts" <= to_timestamp_millis(61000)`);
  expect(facetColumns(columns, m)).toEqual(["level", "service", "host", "span_attributes.http.route"]);
  expect(facetSql("app_logs", "level", `"ts" > 1`)).toBe(`SELECT "level" AS v, count(*) AS n FROM "app_logs" WHERE "ts" > 1 GROUP BY v ORDER BY n DESC LIMIT 8`);
});

test("lines with the same shape are one pattern", () => {
  expect(templateOf("GET /api/cart 200 in 45ms")).toBe("GET /api/cart <*> in <*>ms");
  expect(templateOf("order=3fa9c1d2 from 10.0.0.12:8080 at 2026-12-24T10:00:00.123Z")).toBe("order=<*> from <*> at <*>");
  expect(templateOf("user 7c9e6679-7425-40de-944b-e07fc1f90ae7 is deadbeef")).toBe("user <*> is deadbeef");
  const ps = logPatterns([
    { message: "payment gateway timeout after 900ms", level: "error", time: 3 },
    { message: "GET /api/cart 200 in 45ms", level: "info", time: 2 },
    { message: "payment gateway timeout after 1200ms", level: "error", time: 1 },
  ]);
  expect(ps.map((p) => [p.template, p.count, mainLevel(p), p.first, p.last])).toEqual([
    ["payment gateway timeout after <*>ms", 2, "error", 1, 3],
    ["GET /api/cart <*> in <*>ms", 1, "info", 2, 2],
  ]);
  expect(patternSearch(ps[1].template)).toBe(`"GET /api/cart"`);
  expect(patternSearch("failed to reserve stock for sku-<*>: conflict")).toBe(`"failed to reserve stock for sku-" ": conflict"`);
});
