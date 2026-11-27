import { signal, Text, View } from "nsh";
import { Input, Select } from "nsh/base";
import { LogView, type LogEntry, type LogLevel } from "nsh-o11y";
import { connection } from "../config";
import { describe, quoteIdent, sql, tables, timestampScale, toMillis, type ColumnInfo, type ColumnSchema } from "../greptime";
import { Btn, ErrorBox, Panel, RANGES, RangePicker } from "../ui";

const LEVEL_COLUMNS = ["level", "severity", "severity_text", "log_level", "loglevel", "lvl"];
const MESSAGE_COLUMNS = ["message", "msg", "body", "log", "line", "content", "text"];
const SERVICE_COLUMNS = ["service", "service_name", "app", "application", "source", "host"];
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
  const time = cols.find((c) => c.semantic.toUpperCase() === "TIMESTAMP") ?? cols.find((c) => /^Timestamp/.test(c.type));
  const strings = cols.filter((c) => c.type === "String");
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
  info: "info",
  information: "info",
  notice: "info",
  warn: "warn",
  warning: "warn",
  error: "error",
  err: "error",
  fatal: "fatal",
  critical: "fatal",
  crit: "fatal",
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

// Kept across tab changes.
const table = signal<string | null>(null);
const range = signal("1h");
const where = signal("");
const limit = signal("1000");

export function LogsPage() {
  const tableNames = signal<string[]>([]);
  const entries = signal<LogEntry[]>([]);
  const mapping = signal<LogMapping | null>(null);
  const error = signal<string | null>(null);
  const loading = signal(false);
  const selected = signal<LogEntry | null>(null);

  const load = async () => {
    const t = table();
    if (!t) return;
    const c = connection();
    loading.set(true);
    error.set(null);
    try {
      const m = guessMapping(await describe(c, c.database, t));
      mapping.set(m);
      if (!m) throw new Error(`${t} has no timestamp and text columns to read as logs`);
      const seconds = RANGES.find((r) => r.id === range())!.seconds;
      const n = Math.min(Math.max(parseInt(limit(), 10) || 1000, 1), 100_000);
      const filter = where().trim();
      const q =
        `SELECT * FROM ${quoteIdent(t)} WHERE ${quoteIdent(m.time)} >= now() - INTERVAL '${seconds} seconds'` +
        `${filter ? ` AND (${filter})` : ""} ORDER BY ${quoteIdent(m.time)} DESC LIMIT ${n}`;
      const r = await sql(c, q);
      const out = r.outputs[0];
      entries.set(out && out.kind === "records" ? toEntries(out.columns, out.rows, m) : []);
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
      entries.set([]);
    } finally {
      loading.set(false);
    }
  };

  tables(connection(), connection().database)
    .then((ts) => {
      const names = ts.filter((t) => t.engine !== "metric" && t.type !== "VIEW").map((t) => t.name);
      tableNames.set(names);
      if (!table() || !names.includes(table()!)) table.set(names.find((n) => /log/i.test(n)) ?? names[0] ?? null);
      void load();
    })
    .catch((e) => error.set(e instanceof Error ? e.message : String(e)));

  return (
    <View style={{ flex: 1, gap: 12 }}>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        <View style={{ width: 220 }}>
          <Select
            testID="log-table"
            accessibilityLabel="Log table"
            placeholder="Table"
            searchable
            items={tableNames().map((n) => ({ value: n, title: n }))}
            value={table()}
            onChange={(e) => {
              table.set(e.value);
              void load();
            }}
          />
        </View>
        <View style={{ flex: 1, minWidth: 220 }}>
          <Input
            testID="log-where"
            accessibilityLabel="SQL filter"
            placeholder={`SQL filter, e.g. "level" = 'error' or matches_term("message", 'timeout')`}
            value={where()}
            onChange={(e) => where.set(e.value)}
            onSubmit={() => void load()}
            autoCapitalize="none"
            autoCorrect={false}
            class="rounded-md border border-input bg-background px-2 py-1.5 font-mono text-sm text-foreground"
          />
        </View>
        <View style={{ width: 80 }}>
          <Input
            testID="log-limit"
            accessibilityLabel="Limit"
            keyboardType="number-pad"
            value={limit()}
            onChange={(e) => limit.set(e.value.replace(/\D/g, ""))}
            onSubmit={() => void load()}
            class="rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
          />
        </View>
        <RangePicker
          value={range()}
          onChange={(id) => {
            range.set(id);
            void load();
          }}
        />
        <Btn label={loading() ? "Loading…" : "Search"} primary onPress={() => void load()} disabled={loading()} testID="log-search" />
      </View>
      {error() ? <ErrorBox message={error()!} /> : null}
      {mapping() ? (
        <Text class="text-xs text-muted-foreground" testID="log-mapping">
          {`${entries().length.toLocaleString()} ${entries().length === 1 ? "line" : "lines"} · time ${mapping()!.time} · message ${mapping()!.message}` +
            (mapping()!.level ? ` · level ${mapping()!.level}` : "") +
            (mapping()!.service ? ` · service ${mapping()!.service}` : "")}
        </Text>
      ) : null}
      <View style={{ flex: 1, flexDirection: "row", gap: 12 }}>
        <Panel>
          <LogView testID="logs" title={table() ?? "Logs"} data={entries()} onSelect={(e) => selected.set(e)} style={{ flex: 1 }} />
        </Panel>
        {selected() ? (
          <View class="rounded-xl border border-border bg-card px-4 py-3" style={{ width: 320, gap: 4 }} testID="log-details">
            <View class="flex-row items-center">
              <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }}>
                Line
              </Text>
              <Btn label="✕" onPress={() => selected.set(null)} testID="log-details-close" />
            </View>
            <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }}>
              {selected()!.message}
            </Text>
            <Each of={[
              ["time", new Date(selected()!.time).toISOString()],
              ["level", selected()!.level],
              ...(selected()!.service ? [["service", selected()!.service!]] : []),
              ...(selected()!.traceId ? [["trace_id", selected()!.traceId!]] : []),
              ...Object.entries(selected()!.attributes ?? {}).map(([k, v]) => [k, String(v)]),
            ]}>
              {(kv) => (
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <Text class="font-mono text-xs text-muted-foreground" style={{ width: 100, numberOfLines: 1 }}>
                    {kv()[0]}
                  </Text>
                  <Text class="font-mono text-xs text-foreground" style={{ flex: 1, userSelect: "text" }}>
                    {kv()[1]}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        ) : null}
      </View>
    </View>
  );
}
