import { expect, open, test, type StubRequest } from "nsh/test";
import { draftText } from "./src/lib/sharedDraft";
import { findStep, newDraft, updateStep } from "./src/lib/workflow";

const DB = "http://localhost:4000";
const size = { width: 1400, height: 900 };

function server(seen: StubRequest[]) {
  const log = (body: unknown) => (r: StubRequest) => (seen.push(r), { body });
  return {
    [`GET ${DB}/health`]: { body: {} },
    [`POST ${DB}/v1/sql*`]: { body: { output: [{ records: { schema: { column_schemas: [] }, rows: [], total_rows: 0 } }] } },
    [`POST ${DB}/v1/events/pipelines/dryrun*`]: log([{ schema: [{ name: "message", data_type: "STRING", column_type: "FIELD" }], rows: [[{ value: "hi", key: "message" }]] }]),
    [`POST ${DB}/v1/events/pipelines/import_app_logs*`]: log({ pipelines: [{ name: "import_app_logs" }] }),
    [`POST ${DB}/v1/events/logs*`]: log({ output: [{ affectedrows: 3 }] }),
  };
}

function prepared(url = DB, database = "ops") {
  let d = newDraft("import-logs", { profile: "mcp", database, url }, "draft-ai");
  d = updateStep(d, findStep(d, "target")!.id, { table: "app_logs" });
  return { "test.drafts": JSON.stringify({ "draft-ai": draftText(d) }) };
}

test("a draft an assistant prepared: open, preview, then write it by hand, once", async () => {
  const seen: StubRequest[] = [];
  const app = await open("./DraftsFixture.tsx", { network: server(seen), storage: prepared(), ...size });
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.waitFor("id:shared-open-draft-ai");
  await app.press("id:shared-open-draft-ai");
  await app.waitFor("id:shared-badge");
  expect(app.shows("id:shared-elsewhere")).toBe(false);
  expect(app.enabled("id:import-write")).toBe(false);
  await app.press("id:task-preview");
  await app.waitFor("id:import-preview");
  expect(seen.filter((r) => r.url.includes("/v1/events/logs")).length).toBe(0);

  await app.press("id:import-write");
  await app.waitFor("id:import-done");
  const write = new URL(seen.find((r) => r.url.includes("/v1/events/logs"))!.url).searchParams;
  // The database the draft names, not the one that was in use.
  expect([write.get("db"), write.get("table")]).toEqual(["ops", "app_logs"]);
  expect(app.enabled("id:import-write")).toBe(false);
  const file = () => JSON.parse(JSON.parse(app.storage()["test.drafts"])["draft-ai"]);
  await app.waitUntil(() => file().lastWrittenRevision === file().revision);

  // An edit reaches the file, for the assistant to read. Your own draft of the task is another one.
  await app.press("id:step-target");
  await app.clear("id:target-table");
  await app.type("id:target-table", "app_logs_2");
  await app.waitUntil(() => file().steps.some((s: any) => s.settings.table === "app_logs_2"));
  expect(app.storage()["grepdash.drafts"]).toBe(undefined);
});

test("a draft for a server GrepDash does not know says so", async () => {
  const app = await open("./DraftsFixture.tsx", { network: server([]), storage: prepared("http://prod.test:4000"), ...size });
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.waitFor("id:shared-open-draft-ai");
  await app.press("id:shared-open-draft-ai");
  await app.waitFor("id:shared-elsewhere");
  expect(app.texts()).toContain("Prepared for database ops at http://prod.test:4000. It runs on the connection in use: public at http://localhost:4000.");
});
