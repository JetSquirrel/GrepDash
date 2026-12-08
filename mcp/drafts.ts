// Task drafts on disk, one JSON file per draft. A save names the revision it was made from, and is refused
// when the stored draft has moved on, so an assistant never overwrites edits it has not seen.

import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Draft } from "../src/lib/workflow";

const ID = /^[\w-]{1,64}$/;

export class StaleDraftError extends Error {
  constructor(readonly current: Draft) {
    super(`Draft ${current.id} is at revision ${current.revision}; read it again with get_draft and reapply your edits.`);
  }
}

export class DraftStore {
  constructor(readonly dir: string) {}

  private path(id: string): string {
    if (!ID.test(id)) throw new Error(`Invalid draft id ${JSON.stringify(id)}`);
    return join(this.dir, `${id}.json`);
  }

  async get(id: string): Promise<Draft> {
    let text: string;
    try {
      text = await readFile(this.path(id), "utf8");
    } catch {
      throw new Error(`No draft ${id}. list_drafts shows the drafts there are.`);
    }
    return JSON.parse(text) as Draft;
  }

  async list(): Promise<Draft[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: Draft[] = [];
    for (const n of names.filter((x) => x.endsWith(".json"))) {
      try {
        out.push(JSON.parse(await readFile(join(this.dir, n), "utf8")));
      } catch {
        // A file that is not a draft is not listed.
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Stores a new draft, or a change of one: `base` is the revision the change was made from. */
  async put(draft: Draft, base?: number): Promise<Draft> {
    const path = this.path(draft.id);
    if (base != null) {
      const current = await this.get(draft.id);
      if (current.revision !== base) throw new StaleDraftError(current);
    }
    await mkdir(this.dir, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(draft, null, 2)}\n`);
    await rename(tmp, path);
    return draft;
  }
}
