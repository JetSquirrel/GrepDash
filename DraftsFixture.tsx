/** The app with a drafts folder kept in memory, for `Drafts.test.tsx`: headless apps have no data folder. */
import { Storage } from "nsh";
import { useDraftFiles } from "./src/state/sharedDrafts";
import "./App";

const files = new Map<string, string>();
const seeded = Storage.getItem("test.drafts").then((s) => {
  for (const [id, text] of Object.entries(JSON.parse(s ?? "{}") as Record<string, string>)) files.set(id, text);
});
const keep = () => Storage.setItem("test.drafts", JSON.stringify(Object.fromEntries(files)));

useDraftFiles({
  list: async () => (await seeded, [...files].map(([id, text]) => ({ id, stamp: text, modified: Date.now() }))),
  read: async (id) => files.get(id) ?? null,
  write: async (id, text) => {
    files.set(id, text);
    await keep();
  },
  remove: async (id) => {
    files.delete(id);
    await keep();
  },
});
