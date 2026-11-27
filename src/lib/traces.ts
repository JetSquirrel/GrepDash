import type { Span, SpanEvent } from "nsh-o11y";
import { escapeLiteral, quoteIdent, sql, sqlRows, toMillis, type Connection, type Records } from "./greptime";

/** The table GreptimeDB's OTLP endpoint writes spans to (pipeline greptime_trace_v1). */
export const TRACES_TABLE = "opentelemetry_traces";

export async function traceServices(c: Connection, table = TRACES_TABLE): Promise<string[]> {
  try {
    const rows = await sqlRows(c, `SELECT DISTINCT service_name FROM ${quoteIdent(`${table}_services`)} ORDER BY service_name`);
    return rows.map((r) => String(r.service_name));
  } catch {
    const rows = await sqlRows(c, `SELECT DISTINCT service_name FROM ${quoteIdent(table)} ORDER BY service_name`);
    return rows.map((r) => String(r.service_name));
  }
}

export async function traceOperations(c: Connection, service: string, table = TRACES_TABLE): Promise<string[]> {
  const where = `WHERE service_name = '${escapeLiteral(service)}'`;
  try {
    const rows = await sqlRows(c, `SELECT DISTINCT span_name FROM ${quoteIdent(`${table}_operations`)} ${where} ORDER BY span_name`);
    return rows.map((r) => String(r.span_name));
  } catch {
    const rows = await sqlRows(c, `SELECT DISTINCT span_name FROM ${quoteIdent(table)} ${where} ORDER BY span_name`);
    return rows.map((r) => String(r.span_name));
  }
}

export interface TraceQuery {
  service?: string | null;
  operation?: string | null;
  /** Spans at least this long, in ms. */
  minDurationMs?: number | null;
  maxDurationMs?: number | null;
  errorsOnly?: boolean;
  /** Attribute filter as SQL over the span columns, e.g. `"span_attributes.http.route" = '/api/cart'`. */
  where?: string;
  sinceSeconds: number;
  limit: number;
  table?: string;
}

export interface TraceSummary {
  traceId: string;
  start: number;
  /** ms */
  duration: number;
  rootService: string;
  rootName: string;
  spans: number;
  errors: number;
  services: string[];
}

const ERROR = "STATUS_CODE_ERROR";

/** The SQL that finds the traces with a span matching the query (exported for the "open in Query" link). */
export function traceSearchSql(q: TraceQuery): string {
  const t = quoteIdent(q.table ?? TRACES_TABLE);
  const cond = [`"timestamp" >= now() - INTERVAL '${Math.round(q.sinceSeconds)} seconds'`];
  if (q.service) cond.push(`service_name = '${escapeLiteral(q.service)}'`);
  if (q.operation) cond.push(`span_name = '${escapeLiteral(q.operation)}'`);
  if (q.minDurationMs != null) cond.push(`duration_nano >= ${Math.round(q.minDurationMs * 1e6)}`);
  if (q.maxDurationMs != null) cond.push(`duration_nano <= ${Math.round(q.maxDurationMs * 1e6)}`);
  if (q.errorsOnly) cond.push(`span_status_code = '${ERROR}'`);
  if (q.where?.trim()) cond.push(`(${q.where.trim()})`);
  return `SELECT trace_id, max("timestamp") AS last_seen FROM ${t} WHERE ${cond.join(" AND ")} GROUP BY trace_id ORDER BY last_seen DESC LIMIT ${Math.max(1, Math.min(q.limit, 1000))}`;
}

export async function searchTraces(c: Connection, q: TraceQuery): Promise<TraceSummary[]> {
  const t = quoteIdent(q.table ?? TRACES_TABLE);
  const ids = (await sqlRows(c, traceSearchSql(q))).map((r) => String(r.trace_id)).filter(Boolean);
  if (!ids.length) return [];
  const list = ids.map((id) => `'${escapeLiteral(id)}'`).join(",");
  const rows = await sqlRows(
    c,
    `SELECT trace_id, service_name, span_name, parent_span_id, "timestamp", duration_nano, span_status_code FROM ${t} ` +
      `WHERE trace_id IN (${list}) AND "timestamp" >= now() - INTERVAL '${Math.round(q.sinceSeconds + 3600)} seconds'`,
  );
  const byId = new Map<string, TraceSummary & { _end: number; _root: boolean }>();
  for (const r of rows) {
    const id = String(r.trace_id);
    const start = toMillis(r.timestamp, 1e-6);
    const dur = Number(r.duration_nano ?? 0) / 1e6;
    const isRoot = !r.parent_span_id;
    let s = byId.get(id);
    if (!s) {
      s = { traceId: id, start, duration: 0, rootService: String(r.service_name), rootName: String(r.span_name), spans: 0, errors: 0, services: [], _end: start + dur, _root: isRoot };
      byId.set(id, s);
    }
    s.spans++;
    if (r.span_status_code === ERROR) s.errors++;
    const svc = String(r.service_name);
    if (!s.services.includes(svc)) s.services.push(svc);
    if (start < s.start) s.start = start;
    if (start + dur > s._end) s._end = start + dur;
    if (isRoot && !s._root) {
      s._root = true;
      s.rootService = svc;
      s.rootName = String(r.span_name);
    }
  }
  const out = ids
    .map((id) => byId.get(id))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .map(({ _end, _root, ...s }) => ({ ...s, duration: _end - s.start }));
  return out.sort((a, b) => b.start - a.start);
}

const KIND: Record<string, Span["kind"]> = {
  SPAN_KIND_SERVER: "server",
  SPAN_KIND_CLIENT: "client",
  SPAN_KIND_INTERNAL: "internal",
  SPAN_KIND_PRODUCER: "producer",
  SPAN_KIND_CONSUMER: "consumer",
};

const scalar = (v: unknown): string | number | boolean => (typeof v === "number" || typeof v === "boolean" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));

/** One trace's spans, as nsh-o11y's waterfall takes them: span_attributes.* and resource_attributes.* columns become attributes. */
export function spansFromRecords(out: Records): Span[] {
  const idx = (n: string) => out.columns.findIndex((c) => c.name === n);
  const ts = idx("timestamp");
  const dur = idx("duration_nano");
  const sid = idx("span_id");
  const pid = idx("parent_span_id");
  const name = idx("span_name");
  const svc = idx("service_name");
  const status = idx("span_status_code");
  const kind = idx("span_kind");
  const events = idx("span_events");
  const msg = idx("span_status_message");
  const attrCols = out.columns
    .map((c, i) => ({ i, name: c.name }))
    .filter((c) => c.name.startsWith("span_attributes.") || c.name.startsWith("resource_attributes.") || c.name === "scope_name");
  return out.rows.map((row) => {
    const attributes: Record<string, string | number | boolean> = {};
    for (const a of attrCols) {
      const v = row[a.i];
      if (v == null || v === "") continue;
      attributes[a.name.replace(/^span_attributes\./, "").replace(/^resource_attributes\./, "resource.")] = scalar(v);
    }
    if (msg >= 0 && row[msg]) attributes["status.message"] = String(row[msg]);
    let evs: SpanEvent[] | undefined;
    const raw = events >= 0 ? row[events] : null;
    const list = typeof raw === "string" ? safeJson(raw) : raw;
    if (Array.isArray(list) && list.length) {
      evs = list.map((e: any) => ({
        time: toMillis(e.time, 1e-6),
        name: String(e.name ?? "event"),
        attributes: Object.fromEntries(Object.entries(e.attributes ?? {}).map(([k, v]) => [k, scalar(v)])),
      }));
    }
    const code = String(row[status] ?? "");
    return {
      spanId: String(row[sid]),
      parentId: row[pid] ? String(row[pid]) : undefined,
      name: String(row[name] ?? ""),
      service: String(row[svc] ?? ""),
      start: toMillis(row[ts], 1e-6),
      duration: Number(row[dur] ?? 0) / 1e6,
      status: code === ERROR ? "error" : code === "STATUS_CODE_OK" ? "ok" : "unset",
      kind: KIND[String(row[kind])] ?? "internal",
      attributes,
      events: evs,
    };
  });
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export async function getTrace(c: Connection, traceId: string, table = TRACES_TABLE): Promise<Span[]> {
  const r = await sql(c, `SELECT * FROM ${quoteIdent(table)} WHERE trace_id = '${escapeLiteral(traceId.trim())}' ORDER BY "timestamp"`);
  const out = r.outputs.find((o): o is Records => o.kind === "records");
  return out ? spansFromRecords(out) : [];
}

/** The newest traces' spans, for the service map. */
export async function recentSpans(c: Connection, sinceSeconds: number, limit = 20_000, table = TRACES_TABLE): Promise<Span[][]> {
  const r = await sql(
    c,
    `SELECT trace_id, span_id, parent_span_id, span_name, service_name, "timestamp", duration_nano, span_status_code, span_kind FROM ${quoteIdent(table)} ` +
      `WHERE "timestamp" >= now() - INTERVAL '${Math.round(sinceSeconds)} seconds' ORDER BY "timestamp" DESC LIMIT ${limit}`,
  );
  const out = r.outputs.find((o): o is Records => o.kind === "records");
  if (!out) return [];
  const tid = out.columns.findIndex((c) => c.name === "trace_id");
  const groups = new Map<string, unknown[][]>();
  for (const row of out.rows) {
    const id = String(row[tid]);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return [...groups.values()].map((rows) => spansFromRecords({ ...out, rows }));
}
