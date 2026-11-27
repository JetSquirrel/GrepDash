import { expect, test } from "nsh/test";
import { guessMapping, logsSql, toEntries, toLevel } from "../pages/LogsPage";
import { parseSelector, stepFor, withMatcher } from "../pages/MetricsPage";
import { parseJsonKeepingBigInts, pipelineVersion, toMillis } from "./greptime";
import { chartFromMatrix, chartFromRecords, exportRows, formatCell, formatDateTime, formatDuration, seriesLabel, seriesStats } from "./results";
import { spansFromRecords, traceSearchSql } from "./traces";

test("big integers outside strings stay exact", () => {
  const v = parseJsonKeepingBigInts('{"a":1795756577933911900,"b":"x 12345678901234567890","c":0.12345678901234567891,"d":[-9007199254740993]}');
  expect(v.a).toBe("1795756577933911900");
  expect(v.b).toBe("x 12345678901234567890");
  expect(typeof v.c).toBe("number");
  expect(v.d[0]).toBe("-9007199254740993");
});

test("timestamps convert to ms at each precision", () => {
  expect(toMillis(1700000000, 1000)).toBe(1700000000000);
  expect(toMillis(1700000000123, 1)).toBe(1700000000123);
  expect(Math.abs(toMillis("1700000000123456", 1e-3) - 1700000000123.456)).toBeLessThan(0.01);
  expect(Math.abs(toMillis("1700000000123456789", 1e-6) - 1700000000123.4568)).toBeLessThan(0.01);
  expect(toMillis("2026-11-27 06:53:33.535664527+0000", 1e-6)).toBe(Date.UTC(2026, 10, 27, 6, 53, 33, 535));
  expect(Number.isNaN(toMillis(null, 1))).toBe(true);
});

test("cells format floats without binary noise", () => {
  expect(formatCell(18.458333333333332, { name: "x", data_type: "Float64" })).toBe("18.4583333333");
  expect(formatCell(null, { name: "x", data_type: "Float64" })).toBe("NULL");
  expect(formatCell({ a: 1 }, { name: "x", data_type: "Json" })).toBe('{"a":1}');
  expect(formatDuration(0.5)).toBe("500µs");
  expect(formatDuration(1640)).toBe("1.64s");
});

test("a GROUP BY result becomes one series per tag", () => {
  const columns = [
    { name: "ts", data_type: "TimestampMillisecond" },
    { name: "host", data_type: "String" },
    { name: "cpu", data_type: "Float64" },
  ];
  const c = chartFromRecords(columns, [
    [1000, "a", 1],
    [1000, "b", 2],
    [2000, "a", 3],
  ])!;
  expect(c.series.map((s) => s.label)).toEqual(["host=a", "host=b"]);
  expect(Array.from(c.data.x)).toEqual([1000, 2000]);
  expect(Array.from(c.data.ys[0])).toEqual([1, 3]);
  expect(Number.isNaN(c.data.ys[1][1])).toBe(true);
  expect(chartFromRecords([{ name: "a", data_type: "String" }], [["x"]])).toBe(null);
});

test("results export as CSV, TSV, JSON and Markdown", () => {
  const cols = [
    { name: "name", data_type: "String" },
    { name: "n", data_type: "Int64" },
  ];
  const rows = [
    ["a,b", 1],
    ['say "hi"', null],
  ];
  expect(exportRows(cols, rows, "csv")).toBe('name,n\n"a,b",1\n"say ""hi""",');
  expect(exportRows(cols, rows, "tsv")).toBe('name\tn\na,b\t1\nsay "hi"\t');
  expect(exportRows(cols, rows, "markdown")).toBe('| name | n |\n| --- | --- |\n| a,b | 1 |\n| say "hi" |  |');
  expect(JSON.parse(exportRows(cols, rows, "json"))).toEqual([
    { name: "a,b", n: 1 },
    { name: 'say "hi"', n: null },
  ]);
});

test("a PromQL matrix lands on the step grid", () => {
  const c = chartFromMatrix([{ metric: { __name__: "up", job: "db" }, values: [[100, "1"], [120, "0"]] }], 100, 120, 10);
  expect(Array.from(c.data.x)).toEqual([100_000, 110_000, 120_000]);
  expect(c.data.ys[0][0]).toBe(1);
  expect(Number.isNaN(c.data.ys[0][1])).toBe(true);
  expect(c.series[0].label).toBe('up{job="db"}');
  expect(seriesLabel({})).toBe("value");
  expect(seriesStats([[1, "2"], [2, "4"], [3, "NaN"]])).toEqual({ last: 4, min: 2, max: 4, mean: 3 });
  expect(stepFor(3600)).toBe(12);
});

test("label matchers are added to a selector", () => {
  expect(parseSelector('cpu{host="a", __field__="x"}')).toEqual({ metric: "cpu", matchers: ['host="a"', '__field__="x"'] });
  expect(withMatcher("cpu", "host", "a")).toBe('cpu{host="a"}');
  expect(withMatcher('cpu{host="a", dc="x"}', "host", "b")).toBe('cpu{dc="x", host="b"}');
  expect(withMatcher("rate(cpu[1m])", "host", "a")).toBe(null);
});

test("log columns are found by name and type", () => {
  const m = guessMapping([
    { name: "ts", type: "TimestampMillisecond", key: "PRI", nullable: "NO", default: "", semantic: "TIMESTAMP" },
    { name: "service", type: "String", key: "PRI", nullable: "YES", default: "", semantic: "TAG" },
    { name: "level", type: "String", key: "", nullable: "YES", default: "", semantic: "FIELD" },
    { name: "message", type: "String", key: "", nullable: "YES", default: "", semantic: "FIELD" },
    { name: "trace_id", type: "String", key: "", nullable: "YES", default: "", semantic: "FIELD" },
  ])!;
  expect(m).toEqual({ time: "ts", message: "message", level: "level", service: "service", traceId: "trace_id", spanId: undefined });
  const entries = toEntries(
    [
      { name: "ts", data_type: "TimestampMillisecond" },
      { name: "level", data_type: "String" },
      { name: "message", data_type: "String" },
      { name: "pod", data_type: "String" },
    ],
    [[5, "WARNING", "disk", "p-1"]],
    { time: "ts", level: "level", message: "message" },
  );
  expect(entries).toEqual([{ time: 5, level: "warn", message: "disk", service: undefined, traceId: undefined, spanId: undefined, attributes: { pod: "p-1" } }]);
  expect(toLevel(17)).toBe("error");
  expect(toLevel("bogus")).toBe("info");
  expect(logsSql({ table: "t", m, seconds: 60, search: "50%", where: "", limit: 10 })).toBe(
    `SELECT * FROM "t" WHERE "ts" >= now() - INTERVAL '60 seconds' AND "message" ILIKE '%50\\%%' ORDER BY "ts" DESC LIMIT 10`,
  );
});

test("trace rows become spans with attributes and events", () => {
  const spans = spansFromRecords({
    kind: "records",
    total: 2,
    columns: [
      { name: "timestamp", data_type: "TimestampNanosecond" },
      { name: "duration_nano", data_type: "Int64" },
      { name: "trace_id", data_type: "String" },
      { name: "span_id", data_type: "String" },
      { name: "parent_span_id", data_type: "String" },
      { name: "span_name", data_type: "String" },
      { name: "service_name", data_type: "String" },
      { name: "span_kind", data_type: "String" },
      { name: "span_status_code", data_type: "String" },
      { name: "span_attributes.http.route", data_type: "String" },
      { name: "span_events", data_type: "Json" },
    ],
    rows: [
      ["1700000000000000000", 5_000_000, "t", "a", null, "GET /", "web", "SPAN_KIND_SERVER", "STATUS_CODE_OK", "/", null],
      ["1700000000001000000", 2_000_000, "t", "b", "a", "db", "web", "SPAN_KIND_CLIENT", "STATUS_CODE_ERROR", null, [{ name: "exception", time: "2023-11-14 22:13:20.002+0000", attributes: { "exception.type": "Timeout" } }]],
    ],
  });
  expect(spans[0]).toEqual({ spanId: "a", parentId: undefined, name: "GET /", service: "web", start: 1700000000000, duration: 5, status: "ok", kind: "server", attributes: { "http.route": "/" }, events: undefined });
  expect(spans[1].status).toBe("error");
  expect(spans[1].kind).toBe("client");
  expect(spans[1].events).toEqual([{ time: 1700000000002, name: "exception", attributes: { "exception.type": "Timeout" } }]);
  expect(traceSearchSql({ service: "web", errorsOnly: true, sinceSeconds: 60, limit: 5 })).toBe(
    `SELECT trace_id, max("timestamp") AS last_seen FROM "opentelemetry_traces" WHERE "timestamp" >= now() - INTERVAL '60 seconds' AND service_name = 'web' AND span_status_code = 'STATUS_CODE_ERROR' GROUP BY trace_id ORDER BY last_seen DESC LIMIT 5`,
  );
});

test("pipeline versions are named as the server names them", () => {
  expect(pipelineVersion("1795762634322593400")).toBe("2026-11-27 06:57:14.322593400");
});

test("dates format as local date-times", () => {
  const ms = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
  expect(formatDateTime(ms)).toBe("2026-01-02 03:04:05.006");
  expect(formatDateTime(ms, true)).toBe("2026-01-02");
});
