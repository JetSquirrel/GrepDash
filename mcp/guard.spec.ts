// bun test mcp
import { describe, expect, test } from "bun:test";
import { parseConfig } from "./config";
import { renderTable } from "./format";
import { checkFragment, checkReadOnly, DEFAULT_SENSITIVE_PATTERNS, isSensitive, maskRows, parseTqlTime, quoteTable } from "./guard";

const ok = (q: string) => expect(checkReadOnly(q)).toEqual({ ok: true });
const blocked = (q: string, reason?: RegExp) => {
  const v = checkReadOnly(q);
  expect(v.ok).toBe(false);
  if (reason && !v.ok) expect(v.reason).toMatch(reason);
};

describe("read-only gate", () => {
  test("lets reads through", () => {
    ok("SELECT * FROM host_stats LIMIT 10");
    ok("select 1; select 2;");
    ok("WITH t AS (SELECT host FROM cpu) SELECT * FROM t");
    ok("SHOW TABLES");
    ok("SHOW CREATE TABLE host_stats");
    ok("DESC TABLE host_stats");
    ok("EXPLAIN ANALYZE VERBOSE SELECT count(*) FROM t");
    ok("TQL EVAL (0, 10, '5s') rate(http_requests_total[1m])");
    ok("(SELECT 1)");
    ok(`SELECT 'drop table x; insert into y' AS s, "update" FROM t -- delete everything`);
    ok("SELECT replace(message, 'a', 'b') FROM logs");
    ok("SELECT * FROM t WHERE msg LIKE '%\\_%'");
  });

  test("refuses writes and DDL", () => {
    blocked("DROP TABLE t", /DROP/);
    blocked("insert into t values (1)", /INSERT/);
    blocked("CREATE FLOW f SINK TO s AS SELECT 1", /CREATE/);
    blocked("COPY t TO '/tmp/x.parquet'", /COPY/);
    blocked("ADMIN flush_table('t')", /ADMIN/);
    blocked("SET time_zone = 'UTC'", /SET/);
    blocked("SELECT * INTO t2 FROM t", /INTO/);
    blocked("WITH x AS (SELECT 1) DELETE FROM t", /DELETE/);
    blocked("EXPLAIN ANALYZE INSERT INTO t SELECT * FROM u", /INSERT/);
    blocked("SELECT flush_table('t')", /flush_table/);
    blocked("TQL DROP x");
    blocked("", /Empty/);
    blocked(" ; ; ", /Empty/);
  });

  test("checks every statement", () => {
    blocked("SELECT 1; DROP TABLE t", /DROP/);
    blocked("SELECT 1;DELETE FROM t", /DELETE/);
  });

  test("a quote or comment read two ways cannot hide a statement", () => {
    // With backslash escapes the DROP is inside the string; without them it runs.
    blocked("SELECT 'a\\' ; DROP TABLE t; --'");
    // Without backslash escapes the DROP is commented out; with them it runs.
    blocked("SELECT 'a\\' -- '; DROP TABLE t");
    // Nested comments hide the DROP; flat ones end the comment early, or the other way round.
    blocked("SELECT 1 /* /* */ ; DROP TABLE t; /* */");
    blocked("SELECT 1 /* /* */ */ ; DROP TABLE t");
  });

  test("refuses text the lexer cannot settle", () => {
    blocked("SELECT 'unterminated", /Unterminated/);
    blocked("SELECT 1 /* open", /Unterminated/);
    blocked("SELECT /*! 1 */ 2", /executable/);
  });
});

describe("masking", () => {
  const p = DEFAULT_SENSITIVE_PATTERNS;
  test("matches sensitive names in any case or separator style", () => {
    for (const c of ["password", "user_password", "API_KEY", "x-api-key", "userApiKey", "access_token", "pin", "user_pin", "basicAuth", "auth_header", "ssn", "creditCardNumber"]) expect(isSensitive(c, p)).toBe(true);
  });
  test("short patterns need a whole word", () => {
    for (const c of ["shipping", "author", "spinner", "host", "message", "lesson"]) expect(isSensitive(c, p)).toBe(false);
  });
  test("masks values, keeps nulls", () => {
    expect(maskRows(["host", "token"], [["a", "t1"], ["b", null]], p)).toEqual([["a", "******"], ["b", null]]);
    expect(maskRows(["token"], [["t1"]], null)).toEqual([["t1"]]);
  });
});

describe("validators", () => {
  test("table names", () => {
    expect(quoteTable("public.host_stats")).toBe(`"public"."host_stats"`);
    expect(() => quoteTable(`t"; DROP TABLE x; --`)).toThrow();
  });
  test("fragments", () => {
    expect(() => checkFragment("where", "host = 'a'")).not.toThrow();
    expect(() => checkFragment("where", "1=1; DROP TABLE t")).toThrow(/;/);
    expect(() => checkFragment("where", "1=1 -- x")).toThrow();
    expect(() => checkFragment("by", "host)")).toThrow(/parentheses/);
  });
  test("TQL times", () => {
    const now = Date.UTC(2026, 0, 1);
    expect(parseTqlTime("now", now)).toBe(now / 1000);
    expect(parseTqlTime("now-1h", now)).toBe(now / 1000 - 3600);
    expect(parseTqlTime("2026-01-01T00:00:00Z")).toBe(now / 1000);
    expect(parseTqlTime("1700000000")).toBe(1700000000);
    expect(() => parseTqlTime("now(); DROP")).toThrow();
  });
});

describe("rendering", () => {
  const cols = [{ name: "a", data_type: "String" }, { name: "b", data_type: "Int64" }];
  test("CSV quotes what needs it", () => {
    expect(renderTable({ columns: cols, rows: [["x,y", 1], ['say "hi"', 2]] }, "csv", 10, 1e6)).toBe('a,b\n"x,y",1\n"say ""hi""",2');
  });
  test("says when rows were cut, by limit or by budget", () => {
    const rows = Array.from({ length: 50 }, (_, i) => [`row-${i}`, i]);
    expect(renderTable({ columns: cols, rows }, "csv", 10, 1e6)).toContain("showing 10 of 50 rows");
    const small = renderTable({ columns: cols, rows }, "json", 1000, 1500);
    expect(new TextEncoder().encode(small).length).toBeLessThanOrEqual(1500);
    const env = JSON.parse(small);
    expect(env.truncated).toBe(true);
    expect(env.row_count).toBeLessThan(50);
    expect(env.truncation_reason).toContain("result budget");
  });
});

describe("config", () => {
  test("flags win over environment, defaults are read-only and masked", () => {
    const c = parseConfig(["--database", "metrics", "--mask-patterns=email"], { GREPTIMEDB_HOST: "db", GREPTIMEDB_HTTP_PORT: "4100", GREPTIMEDB_DATABASE: "x" });
    expect(c.conn.url).toBe("http://db:4100");
    expect(c.conn.database).toBe("metrics");
    expect(c.allowWrite).toBe(false);
    expect(c.maskPatterns).toContain("email");
    expect(c.listenHost).toBe("127.0.0.1");
  });
  test("rejects bad values", () => {
    expect(() => parseConfig(["--allow-write", "maybe"], {})).toThrow(/true or false/);
    expect(() => parseConfig(["--bogus", "1"], {})).toThrow(/Unknown option/);
    expect(() => parseConfig(["--url", "localhost:4000"], {})).toThrow(/http/);
  });
});
