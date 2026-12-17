import { Clipboard, cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { compactWorkspace, WorkspaceSplit } from "../ui/layout";
import { LogStore, LogView, type LogEntry, type LogLevel } from "nsh-o11y";
import { describe, errorMessage, escapeLiteral, quoteIdent, sql, tables, timestampScale, toMillis, type ColumnInfo, type ColumnSchema } from "../lib/greptime";
import { latest } from "../lib/latest";
import { formatDateTime } from "../lib/results";
import { TRACES_TABLE } from "../lib/traces";
import { openInQuery, openTrace, takeIntent, toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, Dropdown, EmptyState, ErrorBox, KeyValue, SectionTitle, Spinner, TextField, WithHint } from "../ui/kit";
import { rangeSeconds, TimeRangePicker } from "../ui/TimeRange";

const LEVEL_COLUMNS = ["level", "severity", "severity_text", "log_level", "loglevel", "lvl"];
const MESSAGE_COLUMNS = ["message", "msg", "body", "log", "line", "content", "text"];
const SERVICE_COLUMNS = ["service", "service_name", "app", "application", "source"];
const TRACE_COLUMNS = ["trace_id", "traceid", "trace"];
const SPAN_COLUMNS = ["span_id", "spanid"];

const find = (cols: ColumnInfo[], names: string[]) => names.map((n) => cols.find((c) => c.name.toLowerCase() === n)).find(Boolean);

export interface LogMapping {
  time: string;
  level?: string;
  message: string;
  service?: string;
  traceId?: string;
  spanId?: string;
}

/** Which columns of a table hold a log's time, level, message and links, by their names and types. */
export function guessMapping(cols: ColumnInfo[]): LogMapping | null {
  const time = cols.find((c) => c.semantic.toUpperCase() === "TIMESTAMP") ?? cols.find((c) => /^Timestamp/i.test(c.type));
  const strings = cols.filter((c) => /^string$/i.test(c.type));
  const message = find(cols, MESSAGE_COLUMNS) ?? strings.find((c) => c.semantic.toUpperCase() !== "TAG") ?? strings[0];
  if (!time || !message) return null;
  return {
    time: time.name,
    message: message.name,
    level: find(cols, LEVEL_COLUMNS)?.name,
    service: find(cols, SERVICE_COLUMNS)?.name,
    traceId: find(cols, TRACE_COLUMNS)?.name,
    spanId: find(cols, SPAN_COLUMNS)?.name,
  };
}

const LEVELS: Record<string, LogLevel> = {
  trace: "trace",
  debug: "debug",
  dbug: "debug",
  info: "info",
  information: "info",
  informational: "info",
  notice: "info",
  warn: "warn",
  warning: "warn",
  error: "error",
  err: "error",
  eror: "error",
  fatal: "fatal",
  critical: "fatal",
  crit: "fatal",
  alert: "fatal",
  emerg: "fatal",
  panic: "fatal",
};

export function toLevel(v: unknown): LogLevel {
  if (typeof v === "number") {
    // OpenTelemetry severity numbers: 1-4 trace, 5-8 debug, 9-12 info, 13-16 warn, 17-20 error, 21-24 fatal.
    return v >= 21 ? "fatal" : v >= 17 ? "error" : v >= 13 ? "warn" : v >= 9 ? "info" : v >= 5 ? "debug" : "trace";
  }
  return LEVELS[String(v ?? "").toLowerCase()] ?? "info";
}

export function toEntries(columns: ColumnSchema[], rows: unknown[][], m: LogMapping): LogEntry[] {
  const idx = (name?: string) => (name ? columns.findIndex((c) => c.name === name) : -1);
  const ti = idx(m.time);
  const scale = timestampScale(columns[ti]?.data_type ?? "") ?? 1;
  const li = idx(m.level);
  const mi = idx(m.message);
  const si = idx(m.service);
  const tri = idx(m.traceId);
  const spi = idx(m.spanId);
  const used = new Set([ti, li, mi, si, tri, spi]);
  const out: LogEntry[] = [];
  for (const row of rows) {
    const time = toMillis(row[ti], scale);
    if (Number.isNaN(time)) continue;
    const attributes: Record<string, string | number | boolean> = {};
    columns.forEach((c, i) => {
      const v = row[i];
      if (used.has(i) || v == null) return;
      attributes[c.name] = typeof v === "number" || typeof v === "boolean" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
    });
    out.push({
      time,
      level: li >= 0 ? toLevel(row[li]) : "info",
      message: String(row[mi] ?? ""),
      service: si >= 0 && row[si] != null ? String(row[si]) : undefined,
      traceId: tri >= 0 && row[tri] ? String(row[tri]) : undefined,
      spanId: spi >= 0 && row[spi] ? String(row[spi]) : undefined,
      attributes,
    });
  }
  return out;
}

/** The SELECT the page runs: the table's lines in the range, newest first, matching the search and filter. */
export function logsSql(o: { table: string; m: LogMapping; seconds: number; search: string; where: string; limit: number; after?: number }) {
  const cond = [`${quoteIdent(o.m.time)} >= now() - INTERVAL '${Math.round(o.seconds)} seconds'`];
  if (o.after != null) cond.push(`${quoteIdent(o.m.time)} > to_timestamp_millis(${Math.floor(o.after)})`);
  if (o.search.trim()) cond.push(`${quoteIdent(o.m.message)} ILIKE '%${escapeLiteral(o.search.trim()).replace(/[%_]/g, "\\$&")}%'`);
  if (o.where.trim()) cond.push(`(${o.where.trim()})`);
  return `SELECT * FROM ${quoteIdent(o.table)} WHERE ${cond.join(" AND ")} ORDER BY ${quoteIdent(o.m.time)} DESC LIMIT ${o.limit}`;
}

// Kept across page changes.
const table = signal<string | null>(null);
const range = signal("1h");
const search = signal("");
const where = signal("");
const limit = signal("2000");

export function LogsPage() {
  const tableNames = signal<string[]>([]);
  const hasTraces = signal(false);
  const store = new LogStore({ maxEntries: 100_000 });
  const count = signal(0);
  const mapping = signal<LogMapping | null>(null);
  const error = signal<string | null>(null);
  const loading = signal(false);
  const live = signal(false);
  const selected = signal<LogEntry | null>(null);
  const lastSql = signal("");
  let newest = 0;
  let liveTimer: number | undefined;
  const begin = latest();
  const beginTables = latest();
  /** Whether the lines shown are still those of the last load. */
  let shown = begin();
  /** The load whose tail is out: one at a time, so two do not add the same lines. */
  let tailing: typeof shown | null = null;

  const load = async () => {
    const t = table();
    if (!t) return;
    const c = connection();
    const current = (shown = begin());
    loading.set(true);
    error.set(null);
    try {
      const m = guessMapping(await describe(c, c.database, t));
      if (!current()) return;
      mapping.set(m);
      if (!m) throw new Error(`${t} has no timestamp and text columns to read as logs`);
      const q = logsSql({ table: t, m, seconds: rangeSeconds(range()), search: search(), where: where(), limit: Math.min(Math.max(parseInt(limit(), 10) || 2000, 1), 100_000) });
      lastSql.set(q);
      const r = await sql(c, q);
      if (!current()) return;
      const out = r.outputs[0];
      const entries = out && out.kind === "records" ? toEntries(out.columns, out.rows, m) : [];
      store.setEntries(entries.slice().reverse());
      newest = entries.length ? entries[0].time : Date.now() - rangeSeconds(range()) * 1000;
      count.set(entries.length);
    } catch (e) {
      if (!current()) return;
      error.set(errorMessage(e));
      store.clear();
      count.set(0);
    } finally {
      if (current()) loading.set(false);
    }
  };

  /** Live tail: the lines newer than the newest shown, every 3 seconds, or once the last answer is in when that is later. */
  const tail = async () => {
    const t = table();
    const m = mapping();
    if (!t || !m || loading() || tailing === shown) return;
    const current = (tailing = shown);
    try {
      const q = logsSql({ table: t, m, seconds: rangeSeconds(range()), search: search(), where: where(), limit: 5000, after: newest });
      const r = await sql(connection(), q);
      if (!current()) return;
      const out = r.outputs[0];
      const entries = out && out.kind === "records" ? toEntries(out.columns, out.rows, m) : [];
      if (entries.length) {
        newest = entries[0].time;
        store.append(entries.slice().reverse());
        count.update((n) => n + entries.length);
      }
    } catch (e) {
      if (!current()) return;
      live.set(false);
      toast("Live tail stopped", "error", errorMessage(e));
    } finally {
      if (tailing === current) tailing = null;
    }
  };
  effect(() => {
    const on = live();
    if (liveTimer !== undefined) clearInterval(liveTimer);
    liveTimer = on ? setInterval(() => void tail(), 3000) : undefined;
  });
  cleanup(() => liveTimer !== undefined && clearInterval(liveTimer));

  effect(() => {
    dbVersion();
    const c = connection();
    untracked(() => {
      const fromIntent = takeIntent("logs");
      if (fromIntent) {
        table.set(fromIntent.table);
        where.set(fromIntent.where);
      }
      const current = beginTables();
      tables(c, c.database)
        .then((ts) => {
          if (!current()) return;
          hasTraces.set(ts.some((t) => t.name === TRACES_TABLE));
          const names = ts.filter((t) => t.engine !== "metric" && t.type === "BASE TABLE" && !t.name.startsWith("opentelemetry_traces")).map((t) => t.name);
          tableNames.set(names);
          if (!table() || !names.includes(table()!)) table.set(names.find((n) => /log/i.test(n)) ?? names[0] ?? null);
          void load();
        })
        .catch((e) => current() && error.set(errorMessage(e)));
    });
  });

  const details = () => {
    const e = selected()!;
    return (
      <View class="bg-background" style={{ flex: 1, padding: 14, gap: 10 }} testID="log-details">
        <View class="flex-row items-center" style={{ gap: 8 }}>
          <Badge label={e.level.toUpperCase()} tone={e.level === "error" || e.level === "fatal" ? "danger" : e.level === "warn" ? "warning" : "neutral"} />
          <Text class="text-xs text-muted-foreground" style={{ flex: 1 }}>
            {formatDateTime(e.time)}
          </Text>
          <Button icon="copy" size="sm" variant="ghost" hint="Copy as JSON" onPress={() => void Clipboard.writeText(JSON.stringify(e, null, 2)).then(() => toast("Copied line as JSON", "success"))} />
          <Button icon="x" size="sm" variant="ghost" hint="Close" onPress={() => selected.set(null)} testID="log-details-close" />
        </View>
        <Card padded={false} class="bg-muted/50">
          <Text class="font-mono text-xs text-foreground" style={{ padding: 10, userSelect: "text" }}>
            {e.message}
          </Text>
        </Card>
        {e.traceId && hasTraces() ? <Button label="View trace" icon="traces" variant="outline" onPress={() => openTrace(e.traceId!)} testID="view-trace" /> : null}
        <SectionTitle title="Fields" />
        <View style={{ gap: 0 }}>
          {e.service ? <KeyValue label={mapping()?.service ?? "service"} value={e.service} mono /> : null}
          {e.traceId ? <KeyValue label={mapping()?.traceId ?? "trace_id"} value={e.traceId} mono /> : null}
          <Each of={Object.entries(e.attributes ?? {})}>{(kv) => <KeyValue label={kv()[0]} value={String(kv()[1])} mono />}</Each>
        </View>
      </View>
    );
  };

  return (
    <View style={{ flex: 1, padding: compactWorkspace() ? 10 : 16, gap: 8 }}>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        <View class="flex-row items-center" style={{ flex: 1, minWidth: compactWorkspace() ? "100%" : 340, gap: 8 }}>
        <Dropdown
          value={table()}
          items={tableNames().map((n) => ({ value: n, title: n }))}
          onChange={(v) => {
            table.set(v);
            void load();
          }}
          placeholder="Log table"
          width={compactWorkspace() ? 130 : 220}
          searchable
          testID="log-table"
        />
        <TextField value={search()} onChange={(v) => search.set(v)} onSubmit={() => void load()} placeholder="Search messages…" icon="search" testID="log-search-text" />
        </View>
        <TimeRangePicker
          value={range()}
          onChange={(id) => {
            range.set(id);
            void load();
          }}
        />
        <Button label={live() ? "Live" : "Live tail"} icon={live() ? "pause" : "live"} variant={live() ? "primary" : "outline"} onPress={() => live.update((v) => !v)} testID="live" hint="Stream new lines every 3 seconds" />
        <Button label="Search" icon="search" variant="primary" onPress={() => void load()} busy={loading()} testID="log-search" />
      </View>
      <View class="flex-row items-center" style={{ gap: 6 }}>
        <View class="flex-row items-center rounded-md border border-input bg-background" style={{ flex: 1, height: 32, paddingLeft: 10, gap: 8 }}>
          <Text class="font-mono text-xs font-semibold text-primary">WHERE</Text>
          <TextField value={where()} onChange={(v) => where.set(v)} onSubmit={() => void load()} placeholder={`"level" = 'error' AND "service" = 'payments'`} mono bare testID="log-where" />
        </View>
        <Text class="text-xs text-muted-foreground">Limit</Text>
        <TextField value={limit()} onChange={(v) => limit.set(v)} onSubmit={() => void load()} width={compactWorkspace() ? 54 : 80} numeric testID="log-limit" />
        <Button icon="query" variant="ghost" hint="Open in Tables SQL" onPress={() => lastSql() && openInQuery(lastSql(), true)} testID="logs-open-query" />
      </View>
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {mapping() ? (
        <View class="flex-row flex-wrap items-center" style={{ gap: 6 }} testID="log-mapping">
          {loading() ? <Spinner size={12} /> : <Icon name="logs" size={13} />}
          <Text class="text-xs text-muted-foreground">{`${count().toLocaleString()} ${count() === 1 ? "line" : "lines"}`}</Text>
          <WithHint
            hint={[`time: ${mapping()!.time}`, `message: ${mapping()!.message}`, mapping()!.level && `level: ${mapping()!.level}`, mapping()!.service && `service: ${mapping()!.service}`, mapping()!.traceId && `trace: ${mapping()!.traceId}`]
              .filter(Boolean)
              .join("  ·  ")}
          >
            <Icon name="info" size={12} />
          </WithHint>
          {live() ? <Badge label="live" tone="success" /> : null}
        </View>
      ) : null}
      <Card style={{ flex: 1 }} padded={false}>
        {!tableNames().length && !loading() ? (
          <EmptyState icon="logs" title="No log tables" hint="Any table with a timestamp and a text column reads as logs." testID="logs-empty" />
        ) : (
          <WorkspaceSplit size={340} minSide={250} minMain={360} compactSide={!!selected()} compactMain={!selected()}
            side={selected() ? <Scroll style={{ flex: 1 }}>{details()}</Scroll> : null}
            main={<View style={{ flex: 1, padding: compactWorkspace() ? 6 : 12 }}><LogView testID="logs" data={store} onSelect={(e) => selected.set(e)} onTraceClick={(id) => hasTraces() && openTrace(id)} style={{ flex: 1 }} /></View>}
            sideVisible={!!selected()} sideAfter />
        )}
      </Card>
    </View>
  );
}
