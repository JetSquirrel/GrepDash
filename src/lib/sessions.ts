// Client sessions (RUM): what one person did in the browser, from the spans their page sent.
//
// A session is the spans of opentelemetry_traces that share a session id attribute: OpenTelemetry's
// `session.id`, or the HyperDX browser SDK's `rum.sessionId`. Its events are those spans in order: page
// loads, clicks, requests and errors, each with its trace.
//
// A recording to replay is rrweb events, as the HyperDX browser SDK sends them as OTLP logs: a log per
// chunk, its body a piece of the event's JSON, its attributes `rr-web.event`, `rr-web.chunk` and
// `rr-web.total-chunks`, the session in the resource attribute `rum.sessionId`.

import type { Span } from "nsh-o11y";
import { escapeLiteral, quoteIdent, type ColumnInfo } from "./greptime";
import { jsonRead } from "./logQuery";
import { TRACES_TABLE } from "./traces";

// A browser SDK's own session id first: `session.id` is also what a server puts on its spans for its own
// sessions (the OpenTelemetry demo's load generator does), and those are not what a person did in a browser.
const SESSION_COLUMNS = ["resource_attributes.rum.sessionId", "span_attributes.rum.sessionId", "span_attributes.session.id", "resource_attributes.session.id", "span_attributes.session_id"];
const USER_COLUMNS = [
  "span_attributes.enduser.id",
  "span_attributes.user.id",
  "span_attributes.user.email",
  "span_attributes.userEmail",
  "span_attributes.userName",
  "resource_attributes.enduser.id",
  "resource_attributes.user.id",
  "resource_attributes.user.email",
];

export interface SessionSource {
  /** The column of the spans that holds the session's id. */
  session: string;
  /** The column that says who it was, when the spans have one. */
  user?: string;
}

/** Where the spans keep their session, or null when no span has one. */
export function sessionSource(cols: ColumnInfo[]): SessionSource | null {
  const has = (n: string) => cols.some((c) => c.name === n);
  const session = SESSION_COLUMNS.find(has);
  return session ? { session, user: USER_COLUMNS.find(has) } : null;
}

export interface SessionSummary {
  id: string;
  user?: string;
  start: number;
  end: number;
  events: number;
  errors: number;
  traces: number;
}

/** The sessions with a span in the range, the newest first; `search` is part of a session id or user. */
export function sessionsSql(src: SessionSource, o: { sinceSeconds: number; search?: string; errorsOnly?: boolean; limit: number }): string {
  const s = quoteIdent(src.session);
  const cond = [`${s} IS NOT NULL`, `"timestamp" >= now() - INTERVAL '${Math.round(o.sinceSeconds)} seconds'`];
  const like = o.search?.trim() ? `'%${escapeLiteral(o.search.trim()).replace(/[\\%_]/g, "\\$&")}%'` : "";
  if (like) cond.push(src.user ? `(${s} ILIKE ${like} OR ${quoteIdent(src.user)} ILIKE ${like})` : `${s} ILIKE ${like}`);
  const errors = `sum(CASE WHEN span_status_code = 'STATUS_CODE_ERROR' THEN 1 ELSE 0 END)`;
  return (
    `SELECT ${s} AS session, min("timestamp") AS started, max("timestamp") AS ended, count(*) AS events, ${errors} AS errors, count(DISTINCT trace_id) AS traces` +
    `${src.user ? `, max(${quoteIdent(src.user)}) AS session_user` : ""} FROM ${quoteIdent(TRACES_TABLE)} WHERE ${cond.join(" AND ")} GROUP BY 1` +
    `${o.errorsOnly ? ` HAVING ${errors} > 0` : ""} ORDER BY started DESC LIMIT ${o.limit}`
  );
}

/** One session's spans, in order. */
export function sessionEventsSql(src: SessionSource, id: string, limit = 5000): string {
  return `SELECT * FROM ${quoteIdent(TRACES_TABLE)} WHERE ${quoteIdent(src.session)} = '${escapeLiteral(id)}' ORDER BY "timestamp" LIMIT ${limit}`;
}

export type EventKind = "error" | "navigation" | "click" | "request" | "other";

/** What a span of a session was: an error, a page load, something the person did, a request, or the rest. */
export function eventKind(s: Pick<Span, "name" | "status" | "kind" | "attributes">): EventKind {
  if (s.status === "error") return "error";
  const name = s.name.toLowerCase();
  if (/documentload|routechange|navigation|pageview|page_view/.test(name)) return "navigation";
  if (/^(click|submit|dblclick|keydown|input|change|touch)/.test(name)) return "click";
  const a = s.attributes ?? {};
  if (s.kind === "client" || "http.method" in a || "http.request.method" in a || "http.url" in a || /^(http|fetch|xhr|get|post|put|delete|patch) /.test(name)) return "request";
  return "other";
}

const pathOf = (url: string) => {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)?$/i.exec(url);
  return m ? m[1] || "/" : url;
};

/** The end of an XPath, which names the element: `//*[@id="city"]` or `…/a/button`. */
const shortXpath = (x: string) => {
  const id = /@id=["']([^"']+)["']\]$/.exec(x);
  if (id) return `#${id[1]}`;
  return x.split("/").filter(Boolean).slice(-2).join("/");
};

/** What an event was about, beside its name: the element acted on, the page, the URL requested. */
export function eventDetail(s: Pick<Span, "attributes">, kind: EventKind): string {
  const a = (s.attributes ?? {}) as Record<string, unknown>;
  const str = (k: string) => (a[k] == null ? "" : String(a[k]));
  if (kind === "click") {
    const el = str("target_element").toLowerCase();
    const x = str("target_xpath");
    return [el, x ? shortXpath(x) : ""].filter(Boolean).join(" ") || pathOf(str("location.href"));
  }
  if (kind === "navigation") return pathOf(str("location.href") || str("url.full") || str("http.url"));
  if (kind === "request" || kind === "error") {
    const url = str("http.url") || str("url.full") || str("http.target") || str("url.path") || str("http.route");
    return [str("http.status_code") || str("http.response.status_code"), url ? pathOf(url) : ""].filter(Boolean).join(" ");
  }
  return "";
}

/**
 * Events with the repeats of one moment folded into the first: a browser SDK reports one click once for each
 * listener on the page, so a press shows as several spans of the same name, element and millisecond.
 */
export function foldRepeats<E extends { span: Pick<Span, "name" | "start">; kind: EventKind; detail: string }>(events: E[], withinMs = 50): (E & { times: number })[] {
  const out: (E & { times: number })[] = [];
  for (const e of events) {
    const last = out[out.length - 1];
    if (last && last.kind === e.kind && last.span.name === e.span.name && last.detail === e.detail && e.span.start - last.span.start <= withinMs) last.times++;
    else out.push({ ...e, times: 1 });
  }
  return out;
}

/** The events worth a glance: what the person did and what went wrong. */
export const highlighted = (k: EventKind) => k === "error" || k === "navigation" || k === "click";

// ---------------------------------------------------------------- recordings

export const RECORDING_TABLE = "opentelemetry_logs";

/** Whether a logs table can hold recordings: OTLP logs, with their attributes as JSON. */
export function holdsRecordings(cols: ColumnInfo[]): boolean {
  const json = (n: string) => cols.some((c) => c.name === n && /^json/i.test(c.type));
  return json("log_attributes") && json("resource_attributes") && cols.some((c) => c.name === "body");
}

const RR = (key: string) => jsonRead("json_get_string", "log_attributes", `rr-web.${key}`);

/** The chunks of a session's recording, in order. */
export function recordingSql(id: string, limit = 50_000): string {
  return (
    `SELECT "timestamp", body, ${RR("chunk")} AS chunk, ${RR("total-chunks")} AS chunks FROM ${quoteIdent(RECORDING_TABLE)} ` +
    `WHERE ${jsonRead("json_get_string", "resource_attributes", "rum.sessionId")} = '${escapeLiteral(id)}' AND ${RR("event")} IS NOT NULL ORDER BY "timestamp" LIMIT ${limit}`
  );
}

/**
 * The rrweb events of a recording's chunks. An event sent in several chunks is the pieces of its JSON, joined
 * in the order of `chunk`; pieces that do not make JSON together (one was lost) are left out and counted.
 */
export function rrwebEvents(rows: { body?: unknown; chunk?: unknown; chunks?: unknown }[]): { events: unknown[]; lost: number } {
  const events: unknown[] = [];
  let lost = 0;
  const add = (text: string) => {
    try {
      const e = JSON.parse(text);
      if (e && typeof e === "object" && typeof e.type === "number" && typeof e.timestamp === "number") events.push(e);
      else lost++;
    } catch {
      lost++;
    }
  };
  let parts: string[] = [];
  for (const r of rows) {
    const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    const total = Number(r.chunks ?? 1) || 1;
    if (total <= 1) {
      add(body);
      continue;
    }
    const n = Number(r.chunk ?? 1) || 1;
    if (n === 1) {
      if (parts.length) lost++;
      parts = [];
    }
    parts.push(body);
    if (n >= total) {
      add(parts.join(""));
      parts = [];
    }
  }
  if (parts.length) lost++;
  events.sort((a: any, b: any) => a.timestamp - b.timestamp);
  return { events, lost };
}

/** rrweb needs a full snapshot (type 2) to draw from and two events to play between. */
export const playable = (events: unknown[]) => events.length >= 2 && events.some((e: any) => e.type === 2);

export const RRWEB_PLAYER = "https://cdn.jsdelivr.net/npm/rrweb-player@1.0.0-alpha.4/dist";

/** A page that plays a recording with rrweb's player, loaded from jsDelivr. */
export function replayHtml(events: unknown[], dark: boolean): string {
  // In a script element, "</" would end it and "<!--" would start a comment.
  const data = JSON.stringify(events).replace(/</g, "\\u003c");
  const bg = dark ? "#14151a" : "#f5f6f9";
  return `<!doctype html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="${RRWEB_PLAYER}/style.css">
<style>html,body{margin:0;height:100%;background:${bg};overflow:hidden;font:13px system-ui,sans-serif;color:${dark ? "#c9ccd6" : "#444"}}#player{display:flex;justify-content:center}#note{padding:24px;text-align:center}</style>
</head><body><div id="player"></div><div id="note">Loading the player…</div>
<script src="${RRWEB_PLAYER}/index.js"></script>
<script>
(function () {
  var note = document.getElementById("note");
  try {
    if (typeof rrwebPlayer === "undefined") throw new Error("The player could not be loaded from cdn.jsdelivr.net");
    var events = ${data};
    new rrwebPlayer({ target: document.getElementById("player"), props: { events: events, width: Math.max(320, window.innerWidth - 16), height: Math.max(200, window.innerHeight - 96), autoPlay: false } });
    note.remove();
  } catch (e) {
    note.textContent = String(e && e.message || e);
  }
})();
</script></body></html>`;
}
