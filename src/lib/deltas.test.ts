import { expect, test } from "nsh/test";
import { deltaColumns, deltaCondition, deltaSampleSql, eventDeltas, quantile } from "./deltas";

test("attributes are ranked by how much their values differ between the selected spans and the rest", () => {
  const columns = ["duration_nano", "route", "host", "id"];
  const rows: unknown[][] = [
    [900, "/checkout", "web-1", "a"],
    [800, "/checkout", "web-2", "b"],
    [10, "/cart", "web-1", "c"],
    [12, "/cart", "web-2", "d"],
    [11, "/checkout", "web-1", "e"],
    [9, null, "web-2", "f"],
  ];
  const d = eventDeltas(columns, rows, (r) => Number(r[0]) > 500, ["route", "host", "id", "missing"]);
  expect([d.selected, d.background]).toEqual([2, 4]);
  expect(d.attributes.map((a) => [a.name, a.score])).toEqual([
    ["route", 0.75],
    ["id", 0.5],
  ]);
  expect(d.attributes[0].values[0]).toEqual({ value: "/checkout", selected: 1, background: 0.25 });
  expect(d.attributes[0].values.map((v) => v.value)).toEqual(["/checkout", "/cart", null]);
  expect(eventDeltas(columns, rows, () => true, ["route"]).attributes).toEqual([]);
});

test("the sample's SQL, the columns compared, quantiles and filters", () => {
  expect(quantile([5, 1, 3, 2, 4], 0.95)).toBe(5);
  expect(quantile([5, 1, 3, 2, 4], 0.5)).toBe(3);
  const col = (name: string, type: string) => ({ name, type, key: "", nullable: "", default: "", semantic: "FIELD" });
  const cols = deltaColumns([col("timestamp", "TimestampNanosecond"), col("trace_id", "String"), col("service_name", "String"), col("span_attributes.http.status_code", "Int64"), col("span_events", "Json"), col("duration_nano", "UInt64")]);
  expect(cols).toEqual(["service_name", "span_attributes.http.status_code"]);
  expect(deltaSampleSql({ service: "cart", operation: null, where: "x = 1", sinceSeconds: 60, limit: 100 }, cols)).toBe(
    `SELECT "duration_nano", "span_status_code", "service_name", "span_attributes.http.status_code" FROM "opentelemetry_traces" WHERE "timestamp" >= now() - INTERVAL '60 seconds' AND service_name = 'cart' AND (x = 1) ORDER BY "timestamp" DESC LIMIT 100`,
  );
  expect(deltaCondition("span_attributes.http.route", "/a'b", false, false)).toBe(`"span_attributes.http.route" = '/a''b'`);
  expect(deltaCondition("code", "500", true, true)).toBe(`("code" <> 500 OR "code" IS NULL)`);
  expect(deltaCondition("code", null, false, true)).toBe(`"code" IS NULL`);
});

test("an attribute with a value of its own on most spans is a measurement, and is left out", () => {
  const rows = Array.from({ length: 200 }, (_x, i) => [i % 2 ? "a" : "b", i < 100 ? i * 7 : null, i < 20]);
  const d = eventDeltas(["kind", "content_length", "slow"], rows, (r) => r[2] === true, ["kind", "content_length"]);
  expect(d.attributes.map((a) => a.name)).toEqual([]);
  const split = eventDeltas(["kind", "content_length", "slow"], rows.map((r, i) => [i < 20 ? "a" : "b", r[1], r[2]]), (r) => r[2] === true, ["kind", "content_length"]);
  expect(split.attributes.map((a) => a.name)).toEqual(["kind"]);
});
