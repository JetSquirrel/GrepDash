import { expect, test } from "nsh/test";
import { completeSql, sqlName, type SqlSchema } from "./sqlComplete";

const col = (name: string, type = "string") => ({ name, type });
const SCHEMA: SqlSchema = {
  database: "public",
  tables: ["app_logs", "cpu", "Orders"],
  columns: new Map([
    ["app_logs", [col("ts", "timestamp(3)"), col("level"), col("message")]],
    ["cpu", [col("ts", "timestamp(3)"), col("host"), col("host_id"), col("usage", "double")]],
    ["Orders", [col("Total", "double"), col("interval")]],
  ]),
};
/** The suggestions at the `|` of `sql`. */
const at = (sql: string) => completeSql(sql.replace("|", ""), sql.indexOf("|"), SCHEMA);
const labels = (sql: string) => at(sql).map((s) => s.label);
/** `sql` once its first suggestion, or the one named, is accepted. */
const accept = (sql: string, label?: string) => {
  const s = at(sql).find((x) => !label || x.label === label)!;
  const text = sql.replace("|", "");
  return text.slice(0, s.start) + s.insertText + text.slice(s.end);
};

test("tables where a table is named, and nothing else", () => {
  for (const sql of ["SELECT * FROM |", "SELECT * FROM cpu JOIN |", "SELECT * FROM cpu c, |", "INSERT INTO |", "SELECT * FROM public.|"]) expect(labels(sql)).toEqual(["app_logs", "cpu", "Orders"]);
  expect(labels("SELECT * FROM lo|")).toEqual(["app_logs"]);
  expect(labels("WITH busy AS (SELECT * FROM cpu) SELECT * FROM b|")).toEqual(["busy"]);
});

test("the columns of the tables the statement reads, wherever its FROM is", () => {
  expect(labels("SELECT | FROM cpu")).toEqual(["host", "host_id", "ts", "usage"]);
  expect(labels("SELECT * FROM app_logs WHERE me|")).toEqual(["message", "median"]);
  expect(labels("SELECT * FROM cpu; SELECT | FROM app_logs; SELECT 1")).toEqual(["level", "message", "ts"]);
  expect(labels("SELECT c.| FROM cpu AS c JOIN app_logs l ON true")).toEqual(["host", "host_id", "ts", "usage"]);
  expect(labels("SELECT * FROM cpu c JOIN app_logs l ON l.|")).toEqual(["level", "message", "ts"]);
  expect(labels("SELECT nobody.| FROM cpu")).toEqual([]);
  // A comma in SELECT or ORDER BY is not one of FROM's.
  expect(labels("SELECT * FROM cpu ORDER BY ts, us|")).toContain("usage");
  // Without FROM yet, any table's, saying whose.
  expect(at("SELECT usa|").map((s) => s.detail)).toEqual(["double · cpu"]);
});

test("a name that needs quotes gets them, once", () => {
  expect(["host", "Total", "interval", "a.b", 'x"y', "1a"].map(sqlName)).toEqual(["host", '"Total"', '"interval"', '"a.b"', '"x""y"', '"1a"']);
  expect(accept("SELECT * FROM ord|")).toBe('SELECT * FROM "Orders"');
  expect(accept('SELECT "To|" FROM "Orders"')).toBe('SELECT "Total" FROM "Orders"');
  expect(accept('SELECT "ho| FROM cpu')).not.toContain('""');
});

test("functions open their parenthesis, keywords follow the case typed", () => {
  expect(accept("SELECT date_b| FROM cpu")).toBe("SELECT date_bin( FROM cpu");
  expect(accept("SELECT date_b|(ts) FROM cpu")).toBe("SELECT date_bin(ts) FROM cpu");
  expect(accept("SELECT no|", "now")).toBe("SELECT now()");
  expect(accept("SELECT * FROM cpu WH|")).toBe("SELECT * FROM cpu WHERE");
  expect(accept("select * from cpu wh|")).toBe("select * from cpu where");
});

test("stays out of the way: strings, comments, numbers, new names, and a word already complete", () => {
  for (const sql of ["SELECT * FROM cpu WHERE host = 'ho|", "SELECT 1 -- ho|", "SELECT /* ho| */ 1", "SELECT 10|", "SELECT usage AS ho| FROM cpu", "SELECT host| FROM cpu", "SELECT * FROM cpu|", "SELECT|", "SELECT * FROM cpu h|"]) {
    if (sql.endsWith("cpu h|")) expect(at(sql).some((s) => s.kind === "keyword")).toBe(false);
    else expect(labels(sql)).toEqual([]);
  }
  expect(labels("SELECT 'it''s' , us| FROM cpu")).toContain("usage");
});
