// Drafts shared with AI assistants: one JSON file each, written by GrepDash and by its MCP server.
// What another program wrote is checked here before the step editor shows it.

import { EMPTY_CONTEXT, moduleDef, modulesFor, runImport, TASKS, validateDraft, type ConnectionRef, type Draft, type Step } from "./workflow";

export const DRAFT_ID = /^[\w-]{1,64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const kindOf = (v: unknown) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

/** What the items of a list setting must have. */
const ITEMS: Record<string, (v: unknown) => boolean> = {
  columns: (v) => typeof v === "string",
  fields: (v) => isObject(v) && ["from", "to", "type", "role"].every((k) => typeof v[k] === "string") && typeof v.keep === "boolean",
  conditions: (v) => isObject(v) && ["id", "column", "op", "value"].every((k) => typeof v[k] === "string"),
};

/** A draft file's draft, or null when it is not one this GrepDash can show. */
export function readDraft(id: string, text: string): Draft | null {
  try {
    const d: unknown = JSON.parse(text);
    if (!isObject(d) || d.id !== id || !DRAFT_ID.test(id) || !Number.isSafeInteger(d.revision)) return null;
    const task = TASKS.find((t) => t.id === d.task);
    if (!task || !Array.isArray(d.steps) || !d.steps.length || !isObject(d.connection) || typeof d.connection.database !== "string") return null;
    const steps: Step[] = [];
    for (const s of d.steps) {
      if (!isObject(s) || typeof s.id !== "string" || !isObject(s.settings) || !modulesFor(task.id).some((m) => m.kind === s.module)) return null;
      const defaults = moduleDef(s.module as Step["module"]).defaults() as Record<string, unknown>;
      const settings: Record<string, unknown> = { ...defaults, ...s.settings };
      for (const [k, v] of Object.entries(defaults)) {
        if (kindOf(settings[k]) !== kindOf(v)) return null;
        if (Array.isArray(settings[k]) && ITEMS[k] && !(settings[k] as unknown[]).every(ITEMS[k])) return null;
      }
      steps.push({ id: s.id, module: s.module, settings } as Step);
    }
    if (new Set(steps.map((s) => s.id)).size !== steps.length) return null;
    const { profile, database, url } = d.connection;
    const connection: ConnectionRef = { profile: typeof profile === "string" ? profile : "", database: database as string, ...(typeof url === "string" ? { url } : {}) };
    const draft: Draft = { id, revision: d.revision as number, task: task.id, steps, connection };
    if (typeof d.lastWrittenRevision === "number") draft.lastWrittenRevision = d.lastWrittenRevision;
    // The editor runs these as it shows a draft: one they throw on can't be shown.
    validateDraft(draft, EMPTY_CONTEXT);
    if (draft.task === "import-logs") runImport(draft);
    return draft;
  } catch {
    return null;
  }
}

/** The same bytes as the MCP server writes. */
export const draftText = (d: Draft) => `${JSON.stringify(d, null, 2)}\n`;

/** Whether two drafts do the same: all but their revision and what was written. */
export const sameWork = (a: Draft, b: Draft) => JSON.stringify([a.task, a.steps, a.connection]) === JSON.stringify([b.task, b.steps, b.connection]);

/** Whether two addresses are one server. */
export function sameServer(a: string, b: string): boolean {
  const key = (s: string) => {
    try {
      const u = new URL(s.trim());
      const host = ["127.0.0.1", "[::1]"].includes(u.hostname) ? "localhost" : u.hostname.toLowerCase();
      return `${u.protocol}//${host}:${u.port || (u.protocol === "https:" ? "443" : "80")}${u.pathname.replace(/\/+$/, "")}`;
    } catch {
      return s.trim();
    }
  };
  return key(a) === key(b);
}
