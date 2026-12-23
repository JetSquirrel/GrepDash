import { exists, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "fs/promises";
import { signal } from "nsh";
import { errorMessage } from "../lib/greptime";
import { join } from "../lib/localdb";
import { DRAFT_ID, draftText, readDraft, sameServer, sameWork } from "../lib/sharedDraft";
import type { Draft } from "../lib/workflow";
import { toast } from "./app";
import { activeId, activeProfile, connection, profiles, setDatabase, useProfile } from "./connection";
import { canManage, currentSys } from "./localdb";

/** The folder of drafts, one `<id>.json` each. */
export interface DraftFiles {
  /** The drafts there are; `stamp` changes with the file. */
  list(): Promise<{ id: string; stamp: string; modified: number }[]>;
  read(id: string): Promise<string | null>;
  write(id: string, text: string): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Where assistants set up from GrepDash keep their drafts; "" where the app keeps no files. */
export const draftsDir = () => (canManage() ? join(currentSys().platform, currentSys().dataDir!, "drafts") : "");

function realFiles(dir: string): DraftFiles {
  const { platform } = currentSys();
  const path = (id: string) => join(platform, dir, `${id}.json`);
  return {
    async list() {
      if (!(await exists(dir))) return [];
      const ids = (await readdir(dir)).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter((id) => DRAFT_ID.test(id));
      // One that goes away meanwhile is not listed.
      const found = await Promise.all(ids.map((id) => stat(path(id)).then((s) => ({ id, stamp: `${s.mtimeMs}:${s.size}`, modified: s.mtimeMs }), () => null)));
      return found.filter((x) => x !== null);
    },
    read: async (id) => ((await exists(path(id))) ? await readFile(path(id), "utf8") : null),
    async write(id, text) {
      await mkdir(dir, { recursive: true });
      // Whole or not at all, for a server that reads it meanwhile.
      await writeFile(`${path(id)}.app.tmp`, text);
      await rename(`${path(id)}.app.tmp`, path(id));
    },
    remove: (id) => unlink(path(id)),
  };
}

let files: DraftFiles | null = null;
/** Tests replace the folder with a fake. */
export function useDraftFiles(f: DraftFiles) {
  files = f;
}
const folder = () => files ?? (draftsDir() ? (files = realFiles(draftsDir())) : null);

export interface SharedDraft {
  /** As shown and edited here. */
  draft: Draft;
  modified: number;
  /** The file's text as last read or written: another text there is someone else's change. */
  synced: string;
  stamp: string;
  /** Edited here, and not in the file yet. */
  dirty: boolean;
  /** The file's draft when it changed while edits here were not saved: one of the two must be chosen. */
  theirs: { draft: Draft; text: string } | null;
}

export const sharedDrafts = signal<SharedDraft[]>([]);
export const sharedDraft = (id: string) => sharedDrafts().find((s) => s.draft.id === id);

const patch = (id: string, change: Partial<SharedDraft>) => sharedDrafts.update((all) => all.map((s) => (s.draft.id === id ? { ...s, ...change } : s)));

// Reads and saves take turns, so neither sees the other half done.
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(f: () => Promise<T>): Promise<T> {
  const next = turn.then(f);
  turn = next.catch(() => {});
  return next;
}

/** A draft at a new revision. One already written stays so: its records are the same. */
const renumber = (d: Draft, revision: number): Draft => ({ ...d, revision, ...(d.lastWrittenRevision === d.revision ? { lastWrittenRevision: revision } : {}) });

/** Another program's version, numbered so that a preview of what was shown before it is out of date. */
function adopt(shown: Draft, theirs: Draft): Draft {
  return theirs.revision > shown.revision || sameWork(shown, theirs) ? theirs : renumber(theirs, shown.revision + 1);
}

/** Looks at the folder once: new, changed and deleted drafts show. */
export function lookAtDrafts(): Promise<void> {
  return inTurn(async () => {
    const f = folder();
    if (!f) return;
    const found = await f.list();
    const read = new Map<string, string>();
    for (const { id, stamp } of found) {
      if (sharedDraft(id)?.stamp === stamp) continue;
      const text = await f.read(id).catch(() => null);
      if (text !== null) read.set(id, text);
    }
    // Edits made here during the reads are in `all`: nothing below waits.
    sharedDrafts.update((all) => {
      const next: SharedDraft[] = [];
      for (const { id, stamp, modified } of found) {
        const old = all.find((s) => s.draft.id === id);
        const text = read.get(id);
        if (text === undefined || text === old?.synced) {
          if (old) next.push(text === undefined ? old : { ...old, stamp, modified });
          continue;
        }
        const draft = readDraft(id, text);
        if (!draft) {
          if (old) next.push(old);
        } else if (old?.dirty) next.push({ ...old, theirs: { draft, text } });
        else next.push({ draft: old ? adopt(old.draft, draft) : draft, modified, synced: text, stamp, dirty: false, theirs: null });
      }
      // A deleted file's unsaved edits stay, and are saved.
      for (const s of all) if (s.dirty && !found.some((x) => x.id === s.draft.id)) next.push(s);
      return next.sort((a, b) => b.modified - a.modified);
    });
  });
}

/** Looks every second until stopped. */
export function watchDrafts(): () => void {
  if (!folder()) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const look = async () => {
    await lookAtDrafts().catch(() => {}); // Not readable now: the next look takes it.
    if (!stopped) timer = setTimeout(() => void look(), 1000);
  };
  void look();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Changes a shared draft here; its file follows shortly. It keeps naming the server it was made for. */
export function putShared(d: Draft) {
  const s = sharedDraft(d.id);
  if (!s) return;
  const { url, database } = s.draft.connection;
  const here = url === undefined || sameServer(url, connection().url);
  patch(d.id, { draft: { ...d, connection: { ...s.draft.connection, database: here ? d.connection.database : database } }, dirty: true });
  clearTimeout(timers.get(d.id));
  timers.set(d.id, setTimeout(() => void saveShared(d.id), 300));
}

/** Saves a draft's edits now, unless its file holds a change not seen here: that one is kept to choose from. */
export function saveShared(id: string): Promise<void> {
  clearTimeout(timers.get(id));
  timers.delete(id);
  return inTurn(async () => {
    const f = folder();
    const before = sharedDraft(id);
    if (!f || !before?.dirty || before.theirs) return;
    try {
      const there = await f.read(id);
      if (there !== null && there !== before.synced) {
        const draft = readDraft(id, there);
        if (draft) return patch(id, { theirs: { draft, text: there } });
      }
      const { draft } = sharedDraft(id)!;
      const text = draftText(draft);
      await f.write(id, text);
      // Edited again meanwhile: that edit has its own save coming.
      patch(id, { synced: text, stamp: "", modified: Date.now(), dirty: sharedDraft(id)?.draft !== draft });
    } catch (e) {
      toast("Could not save the draft", "error", errorMessage(e));
    }
  });
}

/** Settles a change made on both sides. Either way the revision is new to both, so the other side reads it again. */
export function settle(id: string, keep: "mine" | "theirs"): Promise<void> {
  const s = sharedDraft(id);
  if (!s?.theirs) return Promise.resolve();
  const revision = Math.max(s.draft.revision, s.theirs.draft.revision) + 1;
  patch(id, { draft: renumber(keep === "mine" ? s.draft : s.theirs.draft, revision), synced: s.theirs.text, theirs: null, dirty: true });
  return saveShared(id);
}

/** An import finished: this revision is not written again, here or by the assistant. */
export function markSharedWritten(written: Draft) {
  const s = sharedDraft(written.id);
  if (s && (s.draft.lastWrittenRevision ?? 0) < written.revision) putShared({ ...s.draft, lastWrittenRevision: written.revision });
}

export async function deleteShared(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  await inTurn(async () => {
    await folder()?.remove(id);
    sharedDrafts.update((all) => all.filter((s) => s.draft.id !== id));
  });
}

/** Whether a draft was prepared for the server and database in use. */
export function preparedForThis(d: Draft): boolean {
  const { url, database } = d.connection;
  return (url === undefined || sameServer(url, connection().url)) && database === connection().database;
}

/** Switches to the connection and database a draft was prepared for, when GrepDash has that connection. */
export function useConnectionOf(d: Draft) {
  const { url, database } = d.connection;
  if (url !== undefined && !sameServer(url, connection().url)) {
    const p = profiles().find((x) => sameServer(url, x.conn.url));
    if (!p) return;
    if (p.id !== activeId()) {
      useProfile(p.id);
      toast(`Switched to ${activeProfile().name}`, "info", "The draft was prepared for it");
    }
  }
  if (connection().database !== database) setDatabase(database);
}
