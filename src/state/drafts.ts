import { signal } from "nsh";
import { newDraft, type ConnectionRef, type Draft, type TaskId } from "../lib/workflow";
import { load, save } from "./store";

/** The open draft of each task, kept on the device between visits. */
export const drafts = signal<Partial<Record<TaskId, Draft>>>({});

export async function loadDrafts() {
  const saved = await load<Partial<Record<TaskId, Draft>>>("drafts");
  if (saved && typeof saved === "object") drafts.set(saved);
}

/** The task's draft, made from its template the first time. */
export function draftFor(task: TaskId, connection: ConnectionRef): Draft {
  const d = drafts()[task];
  if (d) return d;
  const fresh = newDraft(task, connection);
  putDraft(fresh);
  return fresh;
}

export function putDraft(d: Draft) {
  drafts.update((all) => ({ ...all, [d.task]: d }));
  save("drafts", drafts());
}

/** Back to the template's example. */
export function resetDraft(task: TaskId, connection: ConnectionRef): Draft {
  const fresh = newDraft(task, connection);
  putDraft(fresh);
  return fresh;
}
