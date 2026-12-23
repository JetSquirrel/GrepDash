import { expect, test } from "nsh/test";
import { activeId, connection, DEFAULT_CONNECTION, profiles } from "../state/connection";
import { deleteShared, lookAtDrafts, markSharedWritten, preparedForThis, putShared, saveShared, settle, sharedDraft, sharedDrafts, useConnectionOf, useDraftFiles } from "../state/sharedDrafts";
import { draftText, readDraft, sameServer } from "./sharedDraft";
import { findStep, newDraft, updateStep, type Draft } from "./workflow";

const make = (id: string, task: Draft["task"] = "browse"): Draft => newDraft(task, { profile: "mcp", database: "public", url: "http://localhost:4000" }, id);
/** The draft with its limit step changed, at the next revision. */
const limit = (d: Draft, rows: number) => updateStep(d, findStep(d, "limit")!.id, { rows });
const rows = (d: Draft | undefined) => d && findStep(d, "limit")!.settings.rows;

/** A folder kept in memory, whose stamps change with each write. */
function fakeFolder() {
  const f = new Map<string, { text: string; n: number }>();
  let n = 0;
  const writes: string[] = [];
  useDraftFiles({
    list: async () => [...f].map(([id, x]) => ({ id, stamp: String(x.n), modified: x.n })),
    read: async (id) => f.get(id)?.text ?? null,
    write: async (id, text) => void (writes.push(id), f.set(id, { text, n: ++n })),
    remove: async (id) => void f.delete(id),
  });
  sharedDrafts.set([]);
  return { writes, put: (d: Draft) => void f.set(d.id, { text: draftText(d), n: ++n }), raw: (id: string, text: string) => void f.set(id, { text, n: ++n }), get: (id: string) => JSON.parse(f.get(id)!.text) as Draft, drop: (id: string) => f.delete(id) };
}

test("a draft file reads back as it was, for every task", () => {
  for (const task of ["import-logs", "aggregate", "browse", "anomalies", "search-logs", "retention"] as const) {
    const d = make("d1", task);
    expect(readDraft("d1", draftText(d))).toEqual(d);
  }
});

test("files that are not drafts are refused", () => {
  const d = make("d1");
  const bad = (change: object) => readDraft("d1", JSON.stringify({ ...d, ...change }));
  expect(readDraft("d1", "{")).toBe(null);
  expect(readDraft("other", draftText(d))).toBe(null);
  expect(bad({ task: "nope" })).toBe(null);
  expect(bad({ steps: [] })).toBe(null);
  expect(bad({ revision: "1" })).toBe(null);
  expect(bad({ steps: [{ id: "a", module: "toString", settings: {} }] })).toBe(null);
  expect(bad({ steps: [{ id: "a", module: "filter", settings: { conditions: [null] } }] })).toBe(null);
  expect(bad({ steps: [{ id: "a", module: "limit", settings: { rows: "many" } }] })).toBe(null);
});

test("one server has several spellings", () => {
  expect(sameServer("http://127.0.0.1:4000/", "http://localhost:4000")).toBe(true);
  expect(sameServer("https://DB.example.com", "https://db.example.com:443/")).toBe(true);
  expect(sameServer("http://localhost:4000", "http://localhost:4001")).toBe(false);
});

test("the assistant's drafts and changes show, and edits here reach its file", async () => {
  const f = fakeFolder();
  const d = make("d1");
  f.put(d);
  f.raw("broken", "{");
  await lookAtDrafts();
  expect(sharedDrafts().map((s) => s.draft.id)).toEqual(["d1"]);

  f.put(limit(d, 7));
  await lookAtDrafts();
  expect([rows(sharedDraft("d1")!.draft), sharedDraft("d1")!.draft.revision]).toEqual([7, 2]);

  putShared(limit(sharedDraft("d1")!.draft, 9));
  await saveShared("d1");
  expect([rows(f.get("d1")), f.get("d1").revision, f.get("d1").connection]).toEqual([9, 3, d.connection]);
  // Its own save is not taken for a change of the assistant's.
  await lookAtDrafts();
  expect([sharedDraft("d1")!.dirty, sharedDraft("d1")!.theirs]).toEqual([false, null]);

  f.drop("d1");
  await lookAtDrafts();
  expect(sharedDrafts()).toEqual([]);
});

test("a change on both sides overwrites neither until one is chosen", async () => {
  for (const [keep, expected] of [["mine", 11], ["theirs", 22]] as const) {
    const f = fakeFolder();
    const d = make("d1");
    f.put(d);
    await lookAtDrafts();
    putShared(limit(d, 11));
    f.put(limit(d, 22));
    f.writes.length = 0;
    await saveShared("d1");
    expect([rows(sharedDraft("d1")!.draft), rows(sharedDraft("d1")!.theirs!.draft), f.writes]).toEqual([11, 22, []]);
    await settle("d1", keep);
    // A revision neither side has seen: a preview of either version is out of date.
    expect([rows(f.get("d1")), f.get("d1").revision, rows(sharedDraft("d1")!.draft), sharedDraft("d1")!.theirs]).toEqual([expected, 3, expected, null]);
  }
});

test("a file changed without a new revision still outdates a preview; a written mark does not", async () => {
  const f = fakeFolder();
  const d = make("d1", "import-logs");
  f.put(d);
  await lookAtDrafts();
  f.put({ ...d, lastWrittenRevision: 1 });
  await lookAtDrafts();
  expect([sharedDraft("d1")!.draft.revision, sharedDraft("d1")!.draft.lastWrittenRevision]).toEqual([1, 1]);
  f.put({ ...updateStep(d, findStep(d, "target")!.id, { table: "other" }), revision: 1 });
  await lookAtDrafts();
  expect(sharedDraft("d1")!.draft.revision).toBe(2);
});

test("a write here is recorded for the assistant, and a deleted draft's file goes", async () => {
  const f = fakeFolder();
  f.put(make("d1", "import-logs"));
  await lookAtDrafts();
  markSharedWritten(sharedDraft("d1")!.draft);
  await saveShared("d1");
  expect(f.get("d1").lastWrittenRevision).toBe(1);
  await deleteShared("d1");
  await lookAtDrafts();
  expect(sharedDrafts()).toEqual([]);
});

test("opening a draft switches to the connection it was prepared for, when there is one", () => {
  const at = (id: string, url: string) => ({ id, name: id, remember: false, conn: { ...DEFAULT_CONNECTION, url } });
  profiles.set([at("a", "http://a.test:4000"), at("b", "http://b.test:4000")]);
  activeId.set("a");
  const d = make("d1");
  const for_ = (url: string, database: string) => ({ ...d, connection: { profile: "mcp", url, database } });
  useConnectionOf(for_("http://b.test:4000/", "metrics"));
  expect([activeId(), connection().database, preparedForThis(for_("http://b.test:4000", "metrics"))]).toEqual(["b", "metrics", true]);
  // Unknown here: nothing switches, and the page says so.
  useConnectionOf(for_("http://c.test:4000", "logs"));
  expect([activeId(), connection().database, preparedForThis(for_("http://c.test:4000", "logs"))]).toEqual(["b", "metrics", false]);
});
