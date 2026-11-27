import { expect, test } from "nsh/test";
import { parseJsonKeepingBigInts, toMillis } from "./greptime";
import { chartFromMatrix, chartFromRecords, formatDateTime, seriesLabel } from "./results";
import { guessMapping, toEntries, toLevel } from "./pages/LogsPage";
import { stepFor } from "./pages/MetricsPage";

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
  expect(Number.isNaN(toMillis(null, 1))).toBe(true);
});

test("a GROUP BY result becomes one series per tag", () => {
  const columns = [
    { name: "ts", data_type: "TimestampMillisecond" },
    { name: "host", data_type: "String" },
    { name: "cpu", data_type: "Float64" },
  ];
  const rows = [
    [1000, "a", 1],
    [1000, "b", 2],
    [2000, "a", 3],
  ];
  const c = chartFromRecords(columns, rows)!;
  expect(c.series.map((s) => s.label)).toEqual(["host=a", "host=b"]);
  expect(Array.from(c.data.x)).toEqual([1000, 2000]);
  expect(Array.from(c.data.ys[0])).toEqual([1, 3]);
  expect(Number.isNaN(c.data.ys[1][1])).toBe(true);
});

test("no chart without a timestamp or a number", () => {
  expect(chartFromRecords([{ name: "a", data_type: "String" }], [["x"]])).toBe(null);
  expect(chartFromRecords([{ name: "t", data_type: "TimestampSecond" }, { name: "a", data_type: "String" }], [[1, "x"]])).toBe(null);
});

test("a PromQL matrix lands on the step grid", () => {
  const c = chartFromMatrix([{ metric: { __name__: "up", job: "db" }, values: [[100, "1"], [120, "0"]] }], 100, 120, 10);
  expect(Array.from(c.data.x)).toEqual([100_000, 110_000, 120_000]);
  expect(c.data.ys[0][0]).toBe(1);
  expect(Number.isNaN(c.data.ys[0][1])).toBe(true);
  expect(c.data.ys[0][2]).toBe(0);
  expect(c.series[0].label).toBe('up{job="db"}');
  expect(seriesLabel({})).toBe("value");
  expect(stepFor(3600)).toBe(12);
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
});

test("dates format as local date-times", () => {
  const ms = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
  expect(formatDateTime(ms)).toBe("2026-01-02 03:04:05.006");
  expect(formatDateTime(ms, true)).toBe("2026-01-02");
});
