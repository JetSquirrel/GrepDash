import type { ServiceEdge, ServiceGraph, ServiceNode } from "nsh-o11y";
import { describe, quoteIdent, sql, toMillis, type Connection, type Records } from "./greptime";
import { TRACES_TABLE } from "./traces";

/** The most spans one map reads: joining spans to their parents costs memory in the database. */
export const MAP_SPANS = 2_000_000;

/**
 * How far before the range a parent may start, so that a call at its edge still finds its caller: an hour, but no
 * longer than the range itself, so that the parents read stay near the spans counted against MAP_SPANS.
 */
export const parentLookback = (sinceSeconds: number) => Math.min(3600, sinceSeconds);

/** What names the other end of a call that has no span of its own (a database, a cache, another company's API), best first. */
const TARGET_COLUMNS = ["peer.service", "db.namespace", "db.name", "server.address", "net.peer.name", "db.system.name", "db.system"].map((a) => `span_attributes.${a}`);

/**
 * The name of what a client span called, as SQL, from the attributes the table has a column for; null with none.
 * A value of only digits, dots and colons is passed over: Redis's database number, or an address of one of many pods.
 */
export function targetSql(columns: string[]): string | null {
  const names = TARGET_COLUMNS.filter((c) => columns.includes(c)).map((c) => {
    const v = `CAST(${quoteIdent(c)} AS STRING)`;
    return `CASE WHEN ${v} ~ '[^0-9.:]' THEN ${v} END`;
  });
  return names.length ? `COALESCE(${names.join(", ")})` : null;
}

/**
 * Two queries over the same calls, one row per node and one per edge. A call is a span whose parent is in another
 * service, or is not there (`src` is null: the call came from outside), and, as `inferred`, a client span that no
 * other service's span continues and whose attributes name what it called. A client span around another client span
 * is not counted: the inner one is the call. Nor is one answered by a server span, even of its own service: that
 * span is the call.
 */
export function serviceMapSql(columns: string[], sinceSeconds: number, table = TRACES_TABLE): { nodes: string; edges: string } {
  const t = quoteIdent(table);
  const since = Math.max(1, Math.round(sinceSeconds));
  const target = targetSql(columns);
  const spans = (seconds: number, more = "") =>
    `SELECT trace_id, span_id, parent_span_id, service_name, span_kind, duration_nano / 1e6 AS ms, ` +
    `CASE WHEN span_status_code = 'STATUS_CODE_ERROR' THEN 1 ELSE 0 END AS failed${more} FROM ${t} WHERE "timestamp" >= now() - INTERVAL '${seconds} seconds'`;
  const calls =
    `SELECT p.service_name AS src, c.service_name AS dst, c.ms, c.failed, 0 AS inferred FROM spans c ` +
    `LEFT JOIN parents p ON p.trace_id = c.trace_id AND p.span_id = c.parent_span_id ` +
    `WHERE p.span_id IS NULL OR p.service_name <> c.service_name` +
    (target
      ? ` UNION ALL SELECT c.service_name AS src, c.target AS dst, c.ms, c.failed, 1 AS inferred FROM spans c ` +
        `WHERE c.span_kind = 'SPAN_KIND_CLIENT' AND c.target IS NOT NULL AND c.target <> c.service_name AND NOT EXISTS (` +
        `SELECT 1 FROM spans k WHERE k.trace_id = c.trace_id AND k.parent_span_id = c.span_id AND (k.service_name <> c.service_name OR k.span_kind IN ('SPAN_KIND_CLIENT', 'SPAN_KIND_SERVER')))`
      : "");
  const from = `WITH spans AS (${spans(since, target ? `, ${target} AS target` : "")}), parents AS (${spans(since + parentLookback(since))}), calls AS (${calls}) `;
  const stats = `count(*) AS calls, sum(failed) AS errors, approx_percentile_cont(ms, 0.5) AS p50, approx_percentile_cont(ms, 0.95) AS p95, sum(inferred) AS inferred`;
  return {
    nodes: `${from}SELECT dst, ${stats}, sum(CASE WHEN src IS NULL THEN 1 ELSE 0 END) AS entries FROM calls GROUP BY dst ORDER BY calls DESC, dst`,
    edges: `${from}SELECT src, dst, ${stats} FROM calls WHERE src IS NOT NULL GROUP BY src, dst ORDER BY calls DESC, src, dst`,
  };
}

export interface ServiceMapData {
  graph: ServiceGraph;
  /** Nodes known only from the calls to them: no span has their name as its service. */
  inferred: string[];
  /** The seconds read, when the range had more than MAP_SPANS spans; else null. */
  shortenedTo: number | null;
}

type Row = Record<string, unknown>;
const num = (v: unknown) => (v == null ? NaN : Number(v));

export function graphFromRows(nodes: Row[], edges: Row[], traces: number, seconds: number): Omit<ServiceMapData, "shortenedTo"> {
  const stats = (r: Row) => ({ errors: Number(r.errors ?? 0), p50: num(r.p50), p95: num(r.p95), rate: seconds >= 1 ? Number(r.calls) / seconds : NaN });
  const placed = new Map<string, ServiceNode>();
  const inferred: string[] = [];
  for (const r of nodes) {
    const service = String(r.dst);
    placed.set(service, { service, requests: Number(r.calls), entry: Number(r.entries ?? 0) > 0, ...stats(r) });
    if (Number(r.inferred ?? 0) === Number(r.calls)) inferred.push(service);
  }
  const out: ServiceEdge[] = edges.map((r) => ({ from: String(r.src), to: String(r.dst), calls: Number(r.calls), ...stats(r) }));
  // A caller whose own request began before the range has calls but no request in it.
  for (const e of out) {
    if (!placed.has(e.from)) placed.set(e.from, { service: e.from, requests: 0, errors: 0, p50: NaN, p95: NaN, rate: NaN, entry: false });
    // It has spans, so it is not inferred, even if every call to it went unanswered.
    const i = inferred.indexOf(e.from);
    if (i >= 0) inferred.splice(i, 1);
  }
  return { graph: { nodes: [...placed.values()], edges: out, traces, seconds }, inferred };
}

/**
 * The calls between services over the whole range, counted by the database. `signal` stops the queries of a map
 * that is no longer wanted.
 */
export async function serviceMap(c: Connection, sinceSeconds: number, table = TRACES_TABLE, maxSpans = MAP_SPANS, signal?: AbortSignal): Promise<ServiceMapData> {
  const rows = async (statement: string): Promise<Row[]> => {
    const out = (await sql(c, statement, { signal })).outputs.find((o): o is Records => o.kind === "records");
    return out ? out.rows.map((row) => Object.fromEntries(out.columns.map((col, i) => [col.name, row[i]]))) : [];
  };
  const count = (what: string, seconds: number) =>
    rows(`SELECT ${what} FROM ${quoteIdent(table)} WHERE "timestamp" >= now() - INTERVAL '${seconds} seconds'`).then((r) => r[0] ?? {});
  let since = Math.max(1, Math.round(sinceSeconds));
  let shortenedTo: number | null = null;
  // Spans may come faster now than earlier in the range, so the range is counted again after every cut. Each cut
  // is shorter than the last, and at least a tenth shorter, so this ends.
  for (;;) {
    const n = Number((await count("count(*) AS spans", since)).spans ?? 0);
    if (n <= maxSpans || since <= 1) break;
    since = shortenedTo = Math.max(1, Math.min(Math.floor((since * maxSpans) / n), Math.floor(since * 0.9)));
  }
  const columns = (await describe(c, c.database, table)).map((x) => x.name);
  const q = serviceMapSql(columns, since, table);
  // One after the other: each joins the spans to their parents, and two such joins at once cost twice the memory.
  const nodes = await rows(q.nodes);
  const edges = await rows(q.edges);
  const seen = await count(`count(DISTINCT trace_id) AS traces, min("timestamp") AS first_span, max("timestamp") AS last_span`, since);
  const seconds = (toMillis(seen.last_span, 1e-6) - toMillis(seen.first_span, 1e-6)) / 1000;
  return { ...graphFromRows(nodes, edges, Number(seen.traces ?? 0), Number.isFinite(seconds) ? seconds : 0), shortenedTo };
}
