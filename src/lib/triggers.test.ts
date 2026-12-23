import { expect, test } from "nsh/test";
import { searchAlertSql } from "../pages/LogsPage";
import { createTriggerSql, emptyTrigger, parseChannels, shortDuration, triggerProblems } from "./triggers";

test("a draft becomes a CREATE TRIGGER statement", () => {
  const d = { ...emptyTrigger(), name: "load1_monitor", query: "SELECT host AS label_host, avg(load1) AS v\nFROM load1\nHAVING avg(load1) > 10;", keepFiringSeconds: 180, summary: "it's hot", webhookUrl: "http://localhost:9093" };
  expect(triggerProblems(d)).toEqual([]);
  expect(createTriggerSql(d)).toBe(`CREATE TRIGGER "load1_monitor"
  ON (
    SELECT host AS label_host, avg(load1) AS v
    FROM load1
    HAVING avg(load1) > 10
  ) EVERY '60 seconds'::INTERVAL
  FOR '180 seconds'::INTERVAL
  KEEP FIRING FOR '180 seconds'::INTERVAL
  LABELS (severity = 'warning')
  ANNOTATIONS (summary = 'it''s hot')
  NOTIFY (
    WEBHOOK "alertmanager" URL 'http://localhost:9093' WITH (timeout = '1m')
  );`);
  expect(createTriggerSql({ ...d, forSeconds: 0, keepFiringSeconds: 0, severity: "", summary: "", webhookUrl: "" })).toBe(
    `CREATE TRIGGER "load1_monitor"\n  ON (\n    SELECT host AS label_host, avg(load1) AS v\n    FROM load1\n    HAVING avg(load1) > 10\n  ) EVERY '60 seconds'::INTERVAL;`,
  );
});

test("a draft says what it lacks", () => {
  expect(triggerProblems({ ...emptyTrigger(), query: "DROP TABLE x", webhookUrl: "localhost", webhookName: "" })).toEqual([
    "Give the alert a name",
    "The query must be a SELECT",
    "The webhook URL starts with http:// or https://",
    "Name the webhook with letters, digits, _ and -",
  ]);
  expect(triggerProblems({ ...emptyTrigger(), name: "9 lives" })).toEqual(["The name is letters, digits, _ and -, and starts with a letter"]);
});

test("channels and durations read as the database gives them", () => {
  expect(parseChannels('[{"channel_type":{"Webhook":{"opts":{"timeout":"1m"},"url":"http://am:9093"}},"name":"alert_manager"}]')).toEqual([{ name: "alert_manager", type: "Webhook", url: "http://am:9093" }]);
  expect(parseChannels("not json")).toEqual([]);
  expect([180, 3600, 45, 0, undefined].map(shortDuration)).toEqual(["3m", "1h", "45s", "0s", "–"]);
});

test("an alert on a log search counts its lines of the last 5 minutes", () => {
  const m = { time: "ts", message: "message" };
  expect(searchAlertSql("app_logs", { m, seconds: 3600, search: "timeout level:error", where: "", columns: [{ name: "level", type: "String", key: "", nullable: "", default: "", semantic: "FIELD" }] })).toBe(
    `SELECT count(*) AS lines\nFROM "app_logs"\nWHERE "ts" >= now() - INTERVAL '300 seconds' AND "message" ILIKE '%timeout%' AND "level" = 'error'\nHAVING count(*) > 0`,
  );
});
