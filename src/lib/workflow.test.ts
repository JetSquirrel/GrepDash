import { expect, test } from "nsh/test";
import {
  adaptDraft,
  aggregateFlowSql,
  aggregatePreviewSql,
  anomalySql,
  browseSql,
  fulltextIndexSql,
  retentionPlan,
  searchSql,
  searchTerms,
  ttlOf,
  EMPTY_CONTEXT,
  findStep,
  importBody,
  importPipelineYaml,
  insertableModules,
  insertStep,
  moveStep,
  removeStep,
  newDraft,
  parseRecords,
  parseTime,
  runImport,
  setRecordField,
  sourceFieldOf,
  updateStep,
  validateDraft,
  type Context,
  type Draft,
  type Field,
} from "./workflow";

const REF = { profile: "local", database: "public" };
const LOGS = [
  '{"ts": "2026-11-27T08:00:00Z", "level": "info", "service": "api", "latency": 12}',
  '{"ts": "2026-13-45T08:00:01Z", "level": "error", "service": "api", "latency": 830}',
].join("\n");

const CPU: Field[] = [
  { name: "ts", type: "timestamp(3)", semantic: "TIMESTAMP" },
  { name: "host", type: "string", semantic: "TAG" },
  { name: "usage", type: "double", semantic: "FIELD" },
];
const ctx: Context = {
  tables: () => ["app_logs", "cpu"],
  columns: (t) => (t === "cpu" ? CPU : t === "app_logs" ? [{ name: "ts", type: "timestamp(3)", semantic: "TIMESTAMP" }, { name: "message", type: "string", semantic: "FIELD" }] : undefined),
};

function importDraft(text = LOGS): Draft {
  const d = newDraft("import-logs", REF, "draft-test");
  const src = findStep(d, "source")!;
  const withText = updateStep(d, src.id, { text });
  return updateStep(withText, findStep(withText, "timestamp")!.id, { field: "ts" });
}

test("records parse from NDJSON and JSON arrays, numbering the bad ones", () => {
  expect(parseRecords('{"a":1}\n\nnope\n[1]', "ndjson").errors).toEqual([
    { record: 1, message: "Not valid JSON" },
    { record: 2, message: "Not a JSON object" },
  ]);
  expect(parseRecords('[{"a":1},{"a":2}]', "json").records.length).toBe(2);
  expect(parseRecords("", "ndjson")).toEqual({ records: [], errors: [] });
});

test("times parse by format and name what they expected", () => {
  expect(parseTime("2026-11-27T08:00:00.250Z", "rfc3339")).toEqual({ ms: Date.UTC(2026, 10, 27, 8, 0, 0, 250) });
  expect(parseTime("2026-11-27 08:00:00+08:00", "rfc3339")).toEqual({ ms: Date.UTC(2026, 10, 27, 0) });
  expect("error" in parseTime("2026-02-30T00:00:00Z", "rfc3339")).toBe(true);
  expect(parseTime(1764230400, "epoch_s")).toEqual({ ms: 1764230400000 });
  expect(parseTime("1764230400123", "epoch_ms")).toEqual({ ms: 1764230400123 });
  expect(parseTime("soon", "epoch_ms")).toEqual({ error: '"soon" is not a time in epoch milliseconds' });
});

test("the import template opens mapped, and a malformed timestamp names its record and field", () => {
  const d = importDraft();
  const mapping = findStep(d, "mapping")!.settings.fields;
  expect(mapping.map((f) => [f.from, f.type, f.role])).toEqual([
    ["ts", "string", "field"],
    ["level", "string", "tag"],
    ["service", "string", "tag"],
    ["latency", "int64", "field"],
  ]);
  expect(validateDraft(d, ctx)).toEqual([]);
  const run = runImport(d);
  expect(run.issues.length).toBe(1);
  expect(run.issues[0].record).toBe(1);
  expect(run.issues[0].field).toBe("ts");
  expect(run.issues[0].value).toBe("2026-13-45T08:00:01Z");
  expect(run.rows[0].ts).toBe("2026-11-27T08:00:00.000Z");
});

test("a value is corrected in place in the source records", () => {
  const d = importDraft();
  const src = findStep(d, "source")!;
  const fixed = setRecordField(src.settings.text, "ndjson", 1, "ts", "2026-11-27T08:00:01Z");
  expect(fixed.split("\n")[0]).toBe(LOGS.split("\n")[0]);
  expect(JSON.parse(fixed.split("\n")[1]).ts).toBe("2026-11-27T08:00:01Z");
  expect(runImport(updateStep(d, src.id, { text: fixed })).issues).toEqual([]);
  const arr = setRecordField('[{"a":1},{"a":2}]', "json", 1, "a", 3);
  expect(JSON.parse(arr)).toEqual([{ a: 1 }, { a: 3 }]);
});


test("nanosecond timestamps and nested integers stay exact in the import body and after edits", () => {
  const line = '{"ts":1795776000123456789,"details":{"id":-9223372036854775808},"marker":"\\u0000integer:1795776000123456789","message":"before"}';
  for (const format of ["ndjson", "json"] as const) {
    const text = format === "json" ? "[" + line + "]" : line;
    let draft = importDraft(line);
    const src = findStep(draft, "source")!;
    const ts = findStep(draft, "timestamp")!;
    draft = updateStep(draft, src.id, { format, text });
    draft = updateStep(draft, ts.id, { field: "ts", format: "epoch_ns" });
    expect(runImport(draft).issues).toEqual([]);
    expect(importBody(draft)).toBe(line);

    const edited = setRecordField(text, format, 0, "message", "after");
    expect(importBody(updateStep(draft, src.id, { text: edited }))).toBe(line.replace('"before"', '"after"'));
  }
  expect(parseRecords('{"ts":01795776000123456789}', "ndjson").errors.length).toBe(1);
});

test("a renamed field's issue points back to the record's own field", () => {
  let d = importDraft();
  const m = findStep(d, "mapping")!;
  d = updateStep(d, m.id, { fields: m.settings.fields.map((f) => (f.from === "ts" ? { ...f, to: "time" } : f)) });
  d = updateStep(d, findStep(d, "timestamp")!.id, { field: "time" });
  const issue = runImport(d).issues[0];
  expect(issue.field).toBe("time");
  expect(sourceFieldOf(d, issue.step, "time")).toBe("ts");
});

test("a step moved before the field it needs says which field is missing", () => {
  let d = importDraft();
  const m = findStep(d, "mapping")!;
  d = updateStep(d, m.id, { fields: m.settings.fields.map((f) => (f.from === "ts" ? { ...f, to: "time" } : f)) });
  d = updateStep(d, findStep(d, "timestamp")!.id, { field: "time" });
  const [src, map, time, target] = d.steps;
  const moved = { ...d, steps: [src, time, map, target] };
  const issues = validateDraft(moved, ctx);
  expect(issues.some((i) => i.step === time.id && i.field === "time" && i.message === "Parse timestamp needs the field time, which no earlier step provides")).toBe(true);
  expect(validateDraft({ ...d, steps: [map, src, time, target] }, ctx).some((i) => i.message === "File or pasted records must be the first step")).toBe(true);
});

test("the generated pipeline renames, types, tags and parses the time index", () => {
  let d = importDraft();
  const m = findStep(d, "mapping")!;
  d = updateStep(d, m.id, { fields: m.settings.fields.map((f) => (f.from === "ts" ? { ...f, to: "time" } : f.from === "latency" ? { ...f, keep: false } : f)) });
  d = updateStep(d, findStep(d, "timestamp")!.id, { field: "time", format: "epoch_ms" });
  const yaml = importPipelineYaml(d);
  expect(yaml).toContain('  - epoch:\n      fields:\n        - "ts"\n      resolution: millisecond');
  expect(yaml).toContain('  - fields:\n      - "ts, time"\n    type: epoch, ms\n    index: timestamp');
  expect(yaml).toContain('  - fields:\n      - "service"\n    type: string\n    index: tag');
  expect(yaml.includes("latency")).toBe(false);
  expect(yaml.includes(`revision`)).toBe(false);
  expect(importBody(d).split("\n").length).toBe(2);
});

test("aggregate defaults come from the tables, preview is bounded, the Flow has no limit", () => {
  const d = adaptDraft(newDraft("aggregate", REF), ctx);
  expect(validateDraft(d, ctx)).toEqual([]);
  expect(findStep(d, "source_table")!.settings.table).toBe("cpu");
  expect(findStep(d, "group_by")!.settings.columns).toEqual(["host"]);
  expect(findStep(d, "result_table")!.settings).toEqual({ table: "cpu_avg_5m", flow: "cpu_avg_5m_flow" });
  const preview = aggregatePreviewSql(d);
  expect(preview).toContain(`date_bin('5 minutes'::INTERVAL, "ts") AS time_window`);
  expect(preview).toContain(`WHERE "ts" >= now() - '1 hour'::INTERVAL`);
  expect(preview).toContain("LIMIT 200");
  const flow = aggregateFlowSql(d);
  expect(flow.startsWith('CREATE FLOW IF NOT EXISTS "cpu_avg_5m_flow"\nSINK TO "cpu_avg_5m"')).toBe(true);
  expect(flow.includes("LIMIT")).toBe(false);
  expect(flow).toContain('GROUP BY time_window, "host"');
});

test("grouping chosen by the user stays chosen, even when empty", () => {
  const d = adaptDraft(newDraft("aggregate", REF), ctx);
  const g = findStep(d, "group_by")!;
  const none = updateStep(d, g.id, { columns: [], picked: true }, ctx);
  expect(findStep(none, "group_by")!.settings.columns).toEqual([]);
  expect(validateDraft(updateStep(d, findStep(d, "aggregate")!.id, { column: "host" }, ctx), ctx)[0].message).toBe("avg needs a numeric column; host is string");
});

test("browse reads the chosen columns with filters, newest first", () => {
  let d = adaptDraft(newDraft("browse", REF), ctx);
  expect(findStep(d, "table")!.settings.table).toBe("app_logs");
  expect(browseSql(d, ctx)).toBe('SELECT * FROM "app_logs"\nORDER BY "ts" DESC\nLIMIT 100');
  d = updateStep(d, findStep(d, "table")!.id, { table: "cpu" }, ctx);
  d = updateStep(d, findStep(d, "columns")!.id, { columns: ["host", "usage"] }, ctx);
  d = updateStep(d, findStep(d, "filter")!.id, {
    conditions: [
      { id: "a", column: "usage", op: ">", value: "50" },
      { id: "b", column: "host", op: "contains", value: "web_1'" },
    ],
  }, ctx);
  expect(browseSql(d, ctx)).toBe(`SELECT "host", "usage" FROM "cpu"\nWHERE "usage" > 50 AND "host" LIKE '%web\\_1''%'\nORDER BY "ts" DESC\nLIMIT 100`);
  expect(validateDraft(updateStep(d, findStep(d, "filter")!.id, { conditions: [{ id: "c", column: "gone", op: "=", value: "" }] }), ctx).some((i) => i.field === "gone")).toBe(true);
});

test("every change bumps the revision", () => {
  const d = importDraft();
  expect(updateStep(d, d.steps[3].id, { table: "x" }).revision).toBe(d.revision + 1);
});

test("moves keep fixed steps in place and refuse to put a step before a field it needs", () => {
  let d = importDraft();
  const ts = findStep(d, "timestamp")!;
  const up = moveStep(d, ts.id, 1);
  expect(up.ok && up.draft.steps.map((s) => s.module)).toEqual(["source", "timestamp", "mapping", "target"]);
  expect(up.ok && up.draft.revision).toBe(d.revision + 1);
  expect(moveStep(d, ts.id, 0).ok && (moveStep(d, ts.id, 0) as { draft: Draft }).draft.steps[0].module).toBe("source");
  expect(moveStep(d, d.steps[0].id, 2)).toEqual({ ok: false, message: "File or pasted records stays first." });

  const m = findStep(d, "mapping")!;
  d = updateStep(d, m.id, { fields: m.settings.fields.map((f) => (f.from === "ts" ? { ...f, to: "time" } : f)) });
  expect(findStep(d, "timestamp")!.settings.field).toBe("time");
  const refused = moveStep(d, ts.id, 1);
  expect(refused).toEqual({ ok: false, message: "Can't move Parse timestamp there: Parse timestamp needs the field time, which no step before it provides. The steps are as they were." });
});

test("compatible modules insert between steps, fitted to the fields that reach them", () => {
  let d = importDraft();
  const removed = removeStep(d, findStep(d, "timestamp")!.id);
  expect(removed.ok).toBe(true);
  d = (removed as { draft: Draft }).draft;
  expect(insertableModules(d, 0)).toEqual([]);
  expect(insertableModules(d, 2).map((m) => m.kind)).toEqual(["timestamp"]);
  expect(insertableModules(d, 3)).toEqual([]);
  const ins = insertStep(d, "timestamp", 2);
  expect(ins.ok).toBe(true);
  const after = (ins as { draft: Draft }).draft;
  expect(after.steps.map((s) => s.module)).toEqual(["source", "mapping", "timestamp", "target"]);
  expect(findStep(after, "timestamp")!.settings.field).toBe("ts");
  expect(removeStep(after, findStep(after, "target")!.id)).toEqual({ ok: false, message: "Target table is needed by this task." });
});

test("removing a step a later one depends on is refused", () => {
  let d = importDraft();
  const m = findStep(d, "mapping")!;
  d = updateStep(d, m.id, { fields: m.settings.fields.map((f) => (f.from === "ts" ? { ...f, to: "time" } : f)) });
  const r = removeStep(d, m.id);
  expect(r.ok).toBe(false);
  expect((r as { message: string }).message.startsWith("Can't remove Map fields: Parse timestamp needs the field time")).toBe(true);
});

test("reordering waits for the table schema and preserves the filter and revision", () => {
  const initial = adaptDraft(newDraft("browse", REF), ctx);
  let draft = updateStep(initial, findStep(initial, "table")!.id, { table: "cpu" }, ctx);
  const filter = findStep(draft, "filter")!;
  const columns = findStep(draft, "columns")!;
  const first = moveStep(draft, filter.id, 1, ctx);
  if (!first.ok) throw new Error(first.message);
  draft = updateStep(first.draft, columns.id, { columns: ["usage"] }, ctx);
  const conditions = [{ id: "host-filter", column: "host", op: "=" as const, value: "api" }];
  draft = updateStep(draft, filter.id, { conditions }, ctx);

  const loading = moveStep(draft, columns.id, 1, EMPTY_CONTEXT);
  expect(loading).toEqual({ ok: false, message: "Wait until the table's columns are available. The steps are as they were." });
  const loaded = moveStep(draft, columns.id, 1, ctx);
  expect(loaded.ok).toBe(false);
  if (loaded.ok) throw new Error("Expected the move to be rejected");
  expect(loaded.message).toContain("Filter needs the field host");
  expect(findStep(draft, "filter")?.settings.conditions).toEqual(conditions);
  expect(browseSql(adaptDraft(draft, ctx), ctx)).toContain('WHERE "host" = \'api\'');
});

// ---------------------------------------------------------------- templates from the GreptimeDB blog

test("anomalies score each series over a bounded range and keep those past the threshold", () => {
  let d = adaptDraft(newDraft("anomalies", REF), ctx);
  expect(validateDraft(d, ctx)).toEqual([]);
  expect(anomalySql(d)).toBe(
    [
      "SELECT * FROM (",
      "  SELECT",
      '    "ts", "host", "usage",',
      '    ROUND(anomaly_score_mad("usage") OVER (PARTITION BY "host" ORDER BY "ts" ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW), 2) AS anomaly_score',
      '  FROM "cpu"',
      `  WHERE "ts" >= now() - '1 hour'::INTERVAL`,
      ") AS scored",
      "WHERE anomaly_score > 3",
      'ORDER BY anomaly_score DESC, "ts" DESC',
      "LIMIT 100",
    ].join("\n"),
  );
  d = updateStep(d, findStep(d, "score")!.id, { method: "iqr", k: 3, rows: 30, threshold: 2 }, ctx);
  expect(anomalySql(d)).toContain(`anomaly_score_iqr("usage", 3) OVER (PARTITION BY "host" ORDER BY "ts" ROWS BETWEEN 30 PRECEDING AND CURRENT ROW)`);
  expect(anomalySql(d)).toContain("WHERE anomaly_score > 2");

  // Without grouping, the whole table is one series.
  const removed = removeStep(d, findStep(d, "group_by")!.id, ctx);
  if (!removed.ok) throw new Error(removed.message);
  expect(anomalySql(removed.draft)).toContain(`OVER (ORDER BY "ts" ROWS`);

  const text = updateStep(d, findStep(d, "score")!.id, { column: "host", threshold: -1 }, ctx);
  expect(validateDraft(text, ctx).map((i) => i.message)).toEqual(["Scores need a numeric column; host is string", "The threshold is a number of 0 or more, such as 3"]);
});

test("log search finds whole terms in the log text, or substrings, with tag filters", () => {
  let d = adaptDraft(newDraft("search-logs", REF), ctx);
  expect(validateDraft(d, ctx)).toEqual([]);
  expect(searchSql(d, ctx)).toBe(['SELECT * FROM "app_logs"', `WHERE "ts" >= now() - '1 hour'::INTERVAL`, `  AND matches_term(lower("message"), 'error')`, 'ORDER BY "ts" DESC', "LIMIT 100"].join("\n"));
  expect(fulltextIndexSql(d)).toBe('ALTER TABLE "app_logs" MODIFY COLUMN "message" SET FULLTEXT INDEX;');

  d = updateStep(d, findStep(d, "search")!.id, { terms: `Timeout "db pool" 50%_off it's`, match: "contains", caseSensitive: true }, ctx);
  const q = searchSql(d, ctx);
  expect(q).toContain(`AND "message" LIKE '%Timeout%'`);
  expect(q).toContain(`AND "message" LIKE '%db pool%'`);
  expect(q).toContain(`AND "message" LIKE '%50\\%\\_off%'`);
  expect(q).toContain(`AND "message" LIKE '%it''s%'`);
  expect(searchTerms('timeout "connection reset"  x')).toEqual(["timeout", "connection reset", "x"]);

  const onCpu = updateStep(d, findStep(d, "table")!.id, { table: "cpu" }, ctx);
  const s = findStep(onCpu, "search")!;
  expect(validateDraft(updateStep(onCpu, s.id, { column: "usage" }, ctx), ctx).some((i) => i.message === "Text search needs a string column; usage is double")).toBe(true);
});

test("retention reads the current TTL, sets or unsets it on a table or the database, and refuses instant", () => {
  let d = adaptDraft(newDraft("retention", REF), ctx);
  expect(validateDraft(d, ctx)).toEqual([]);
  expect(retentionPlan(d)).toEqual({ scope: "table", target: "app_logs", currentSql: 'SHOW CREATE TABLE "app_logs"', changeSql: `ALTER TABLE "app_logs" SET 'ttl' = '30d'`, ttl: "30d" });
  const ttl = findStep(d, "ttl")!.id;
  expect(retentionPlan(updateStep(d, ttl, { ttl: "" }, ctx)).changeSql).toBe(`ALTER TABLE "app_logs" UNSET 'ttl'`);
  expect(retentionPlan(updateStep(d, ttl, { ttl: "Forever" }, ctx)).changeSql).toBe(`ALTER TABLE "app_logs" SET 'ttl' = 'forever'`);
  d = updateStep(d, findStep(d, "retention_scope")!.id, { scope: "database" }, ctx);
  d = updateStep(d, ttl, { ttl: "1h 30m" }, ctx);
  // GreptimeDB 1.3 finds no database by a quoted name in ALTER DATABASE, so a plain name goes bare.
  expect(retentionPlan(d).changeSql).toBe(`ALTER DATABASE public SET 'ttl' = '1h 30m'`);
  expect(retentionPlan(d).warning).toBe(undefined);
  const odd = retentionPlan({ ...d, connection: { ...d.connection, database: "Prod-Metrics" } });
  expect(odd.changeSql).toBe(`ALTER DATABASE "Prod-Metrics" SET 'ttl' = '1h 30m'`);
  expect(odd.currentSql).toBe('SHOW CREATE DATABASE "Prod-Metrics"');
  expect(odd.warning).toBe("GreptimeDB 1.3 can't alter a database by a quoted name, and Prod-Metrics needs quotes, so this change may fail.");
  expect(retentionPlan(d).currentSql).toBe('SHOW CREATE DATABASE "public"');
  expect(validateDraft(d, ctx)).toEqual([]);

  const issues = (v: string) => validateDraft(updateStep(d, ttl, { ttl: v }, ctx), ctx).map((i) => i.message);
  expect(issues("instant")).toEqual(["instant drops every row as it arrives; GrepDash does not set it"]);
  expect(issues("soon")).toEqual([`"soon" is not a duration such as 7d, 12h or 1h 30m, or forever`]);
  expect(issues("2w")).toEqual([]);

  expect(ttlOf("CREATE TABLE \"app_logs\" (\n  ...\n)\nENGINE=mito\nWITH(\n  ttl = '7days'\n)")).toBe("7days");
  expect(ttlOf("CREATE DATABASE public")).toBe(null);
});
