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

/** A write can finish after the draft has been edited or reset. Only update the same draft. */
export function markDraftWritten(written: Draft) {
  const current = drafts()[written.task];
  if (current?.id === written.id && (current.lastWrittenRevision ?? 0) < written.revision) {
    putDraft({ ...current, lastWrittenRevision: written.revision });
  }
}

/** Back to the template's example. */
export function resetDraft(task: TaskId, connection: ConnectionRef): Draft {
  const fresh = newDraft(task, connection);
  putDraft(fresh);
  return fresh;
}
