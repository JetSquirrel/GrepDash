// Alerts are GreptimeDB triggers: a query the database runs at an interval, whose rows are alerts that go
// PENDING → FIRING → INACTIVE and are sent to webhooks (Prometheus Alertmanager's payload).
//   CREATE TRIGGER … ON (query) EVERY … FOR … KEEP FIRING FOR … LABELS (…) ANNOTATIONS (…) NOTIFY (WEBHOOK …)
//   information_schema.triggers, information_schema.alerts, DROP TRIGGER
// Docs: https://docs.greptime.com/enterprise/trigger/

import { escapeLiteral, GreptimeError, quoteIdent, sql, timestampScale, toMillis, type Connection, type Records } from "./greptime";

export const TRIGGER_DOCS = "https://docs.greptime.com/enterprise/trigger/";

export interface TriggerChannel {
  name: string;
  /** Webhook, … */
  type: string;
  url?: string;
}

export interface TriggerInfo {
  name: string;
  id: string;
  query: string;
  /** Seconds between two runs of the query. */
  interval?: number;
  /** Seconds the query must keep returning a row before its alert fires. */
  for?: number;
  /** Seconds an alert stays firing after its row is gone. */
  keepFiringFor?: number;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  channels: TriggerChannel[];
}

export type AlertStatus = "FIRING" | "PENDING" | "INACTIVE";

export interface AlertInfo {
  trigger: string;
  triggerId: string;
  status: AlertStatus;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  activeAt?: number;
  firedAt?: number;
  resolvedAt?: number;
  lastSentAt?: number;
}

const json = (v: unknown): any => {
  if (v == null || v === "") return null;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
};

const strings = (v: unknown): Record<string, string> => {
  const o = json(v);
  if (!o || typeof o !== "object" || Array.isArray(o)) return {};
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, typeof x === "string" ? x : JSON.stringify(x)]));
};

/** The channels column: [{"name":"am","channel_type":{"Webhook":{"opts":{…},"url":"…"}}}], read leniently. */
export function parseChannels(v: unknown): TriggerChannel[] {
  const list = json(v);
  if (!Array.isArray(list)) return [];
  return list.map((c): TriggerChannel => {
    const kind = c?.channel_type;
    const type = typeof kind === "string" ? kind : kind && typeof kind === "object" ? (Object.keys(kind)[0] ?? "") : "";
    const body = kind && typeof kind === "object" ? kind[type] : null;
    return { name: String(c?.name ?? ""), type, url: typeof body?.url === "string" ? body.url : undefined };
  });
}

const seconds = (v: unknown) => (v == null || v === "" || Number.isNaN(Number(v)) ? undefined : Number(v));

async function rows(c: Connection, statement: string): Promise<{ row: Record<string, unknown>; time: (column: string) => number | undefined }[]> {
  const r = await sql(c, statement);
  const out = r.outputs.find((o): o is Records => o.kind === "records");
  if (!out) return [];
  return out.rows.map((cells) => {
    const row = Object.fromEntries(out.columns.map((col, i) => [col.name, cells[i]]));
    const time = (column: string) => {
      const i = out.columns.findIndex((col) => col.name === column);
      if (i < 0 || cells[i] == null) return undefined;
      const ms = toMillis(cells[i], timestampScale(out.columns[i].data_type) ?? 1);
      return Number.isNaN(ms) ? undefined : ms;
    };
    return { row, time };
  });
}

/** Whether an error says the database has no triggers at all (they are not in every edition). */
export const noTriggers = (e: unknown) => e instanceof GreptimeError && /table not found|not supported|unsupported/i.test(e.message);

export async function listTriggers(c: Connection): Promise<TriggerInfo[]> {
  const found = await rows(c, "SELECT * FROM information_schema.triggers ORDER BY trigger_name");
  return found.map(({ row: r }) => ({
    name: String(r.trigger_name ?? ""),
    id: String(r.trigger_id ?? ""),
    query: String(r.raw_sql ?? "").replace(/^\(([\s\S]*)\)$/, "$1"),
    interval: seconds(r.interval),
    for: seconds(r.for),
    keepFiringFor: seconds(r.keep_firing_for),
    labels: strings(r.labels),
    annotations: strings(r.annotations),
    channels: parseChannels(r.channels),
  }));
}

const STATUS_ORDER: Record<string, number> = { FIRING: 0, PENDING: 1, INACTIVE: 2 };

/** Every alert the triggers hold, the firing ones first, then the newest. */
export async function listAlerts(c: Connection): Promise<AlertInfo[]> {
  const found = await rows(c, "SELECT * FROM information_schema.alerts");
  return found
    .map(({ row: r, time }): AlertInfo => {
      const status = String(r.status ?? "").toUpperCase();
      return {
        trigger: String(r.trigger_name ?? ""),
        triggerId: String(r.trigger_id ?? ""),
        status: status === "FIRING" || status === "PENDING" ? status : "INACTIVE",
        labels: strings(r.labels),
        annotations: strings(r.annotations),
        activeAt: time("active_at"),
        firedAt: time("fired_at"),
        resolvedAt: time("resolved_at"),
        lastSentAt: time("last_sent_at"),
      };
    })
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (b.activeAt ?? 0) - (a.activeAt ?? 0));
}

export const dropTriggerSql = (name: string) => `DROP TRIGGER IF EXISTS ${quoteIdent(name)}`;

// ---------------------------------------------------------------- a new trigger

export interface TriggerDraft {
  name: string;
  /** A SELECT whose every row is an alert. Columns named label_<x> become the label <x>; the others, annotations. */
  query: string;
  everySeconds: number;
  /** 0: an alert fires the first time its row is there. */
  forSeconds: number;
  keepFiringSeconds: number;
  severity: string;
  summary: string;
  webhookName: string;
  webhookUrl: string;
}

export const TRIGGER_QUERY = `SELECT
  host        AS label_host,
  avg(load1)  AS avg_load1,
  max(ts)     AS ts
FROM load1
WHERE ts >= NOW() - '1 minutes'::INTERVAL
GROUP BY host
HAVING avg(load1) > 10`;

export const emptyTrigger = (): TriggerDraft => ({ name: "", query: TRIGGER_QUERY, everySeconds: 60, forSeconds: 180, keepFiringSeconds: 0, severity: "warning", summary: "", webhookName: "alertmanager", webhookUrl: "" });

const interval = (s: number) => `'${Math.round(s)} seconds'::INTERVAL`;
const NAME = /^[A-Za-z_][\w-]*$/;

/** What keeps a draft from being a trigger, in the order of the form. */
export function triggerProblems(d: TriggerDraft): string[] {
  const out: string[] = [];
  if (!d.name.trim()) out.push("Give the alert a name");
  else if (!NAME.test(d.name.trim())) out.push("The name is letters, digits, _ and -, and starts with a letter");
  if (!d.query.trim()) out.push("Write the query whose rows are the alerts");
  else if (!/^\s*(select|with)\b/i.test(d.query)) out.push("The query must be a SELECT");
  if (!(d.everySeconds >= 1)) out.push("Choose how often the query runs");
  if (d.webhookUrl.trim() && !/^https?:\/\/\S+$/i.test(d.webhookUrl.trim())) out.push("The webhook URL starts with http:// or https://");
  if (d.webhookUrl.trim() && !NAME.test(d.webhookName.trim())) out.push("Name the webhook with letters, digits, _ and -");
  return out;
}

/** The CREATE TRIGGER statement of a draft. */
export function createTriggerSql(d: TriggerDraft): string {
  const query = d.query.trim().replace(/;+\s*$/, "");
  const lines = [`CREATE TRIGGER ${quoteIdent(d.name.trim())}`, `  ON (`, ...query.split("\n").map((l) => `    ${l}`), `  ) EVERY ${interval(d.everySeconds)}`];
  if (d.forSeconds > 0) lines.push(`  FOR ${interval(d.forSeconds)}`);
  if (d.keepFiringSeconds > 0) lines.push(`  KEEP FIRING FOR ${interval(d.keepFiringSeconds)}`);
  if (d.severity.trim()) lines.push(`  LABELS (severity = '${escapeLiteral(d.severity.trim())}')`);
  if (d.summary.trim()) lines.push(`  ANNOTATIONS (summary = '${escapeLiteral(d.summary.trim())}')`);
  if (d.webhookUrl.trim()) lines.push(`  NOTIFY (`, `    WEBHOOK ${quoteIdent(d.webhookName.trim())} URL '${escapeLiteral(d.webhookUrl.trim())}' WITH (timeout = '1m')`, `  )`);
  return `${lines.join("\n")};`;
}

/** Seconds as the largest unit that divides them: 180 → "3m". */
export function shortDuration(s: number | undefined): string {
  if (s == null) return "–";
  if (s === 0) return "0s";
  if (s % 86_400 === 0) return `${s / 86_400}d`;
  if (s % 3600 === 0) return `${s / 3600}h`;
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}
