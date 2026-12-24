import { Clipboard, cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { compactWorkspace, WorkspaceSplit } from "../ui/layout";
import { LogStore, LogView, type LogEntry, type LogLevel } from "nsh-o11y";
import { describe, errorMessage, quoteIdent, sql, sqlRows, tables, timestampScale, toMillis, type ColumnInfo, type ColumnSchema } from "../lib/greptime";
import { latest } from "../lib/latest";
import { logPatterns, mainLevel, patternSearch, type LogPattern } from "../lib/logPatterns";
import { compileSearch, filterState, searchableField, toggleFilter } from "../lib/logQuery";
import { formatDateTime } from "../lib/results";
import { TRACES_TABLE } from "../lib/traces";
import { openInQuery, openNewAlert, openTrace, takeIntent, toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { findSaved, removeSearch, savedSearches, saveSearch } from "../state/savedSearches";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, Dropdown, EmptyState, ErrorBox, SectionTitle, Segmented, Spinner, TextField, WithHint, type Tone } from "../ui/kit";
import { PopMenu } from "../ui/PopMenu";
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

interface LogsQuery {
  m: LogMapping;
  seconds: number;
  /** The search box's text: see lib/logQuery. */
  search: string;
  where: string;
  /** The table's columns, so the search can name them. Without them every word is looked for in the message. */
  columns?: ColumnInfo[];
  after?: number;
  /** A fixed span of time, in ms, instead of the last `seconds`. */
  between?: [number, number];
}

/** The condition that picks the lines: the range, the search and the SQL filter. */
const RECORDING_SCOPE_COLUMN = "scope_name";
const RECORDING_SCOPE = "rum.rr-web";

export function logsWhere(o: LogsQuery): string {
  const time = quoteIdent(o.m.time);
  const cond = o.between
    ? [`${time} >= to_timestamp_millis(${Math.floor(o.between[0])})`, `${time} <= to_timestamp_millis(${Math.ceil(o.between[1])})`]
    : [`${time} >= now() - INTERVAL '${Math.round(o.seconds)} seconds'`];
  if (o.after != null) cond.push(`${time} > to_timestamp_millis(${Math.floor(o.after)})`);
  const found = compileSearch(o.search, { columns: o.columns ?? [], message: o.m.message });
  if (found) cond.push(found);
  if (o.where.trim()) cond.push(`(${o.where.trim()})`);
  // A browser SDK's session recording arrives as log lines, thousands of them, each a piece of rrweb JSON.
  // They are the Sessions page's to play: here they are left out unless the search or filter asks for them.
  if (o.columns?.some((c) => c.name === RECORDING_SCOPE_COLUMN) && !`${o.search} ${o.where}`.includes(RECORDING_SCOPE)) {
    cond.push(`(${quoteIdent(RECORDING_SCOPE_COLUMN)} IS NULL OR ${quoteIdent(RECORDING_SCOPE_COLUMN)} <> '${RECORDING_SCOPE}')`);
  }
  return cond.join(" AND ");
}

/** The SELECT the page runs: the table's lines in the range, newest first, matching the search and filter. */
export function logsSql(o: LogsQuery & { table: string; limit: number }) {
  return `SELECT * FROM ${quoteIdent(o.table)} WHERE ${logsWhere(o)} ORDER BY ${quoteIdent(o.m.time)} DESC LIMIT ${o.limit}`;
}

const FACET_VALUES = 8;
const FACET_COLUMNS = 8;

/** The columns worth listing values of: the level and service, then tags, then other text, never the message or ids. */
export function facetColumns(cols: ColumnInfo[], m: LogMapping): string[] {
  const skip = new Set([m.time, m.message, m.traceId, m.spanId]);
  const rank = (c: ColumnInfo) => (c.name === m.level ? 0 : c.name === m.service ? 1 : c.semantic.toUpperCase() === "TAG" ? 2 : 3);
  return cols
    .filter((c) => !skip.has(c.name) && /^string$/i.test(c.type) && searchableField(c.name))
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, FACET_COLUMNS)
    .map((c) => c.name);
}

/** A column's most frequent values among the lines a condition picks. */
export function facetSql(table: string, column: string, where: string) {
  return `SELECT ${quoteIdent(column)} AS v, count(*) AS n FROM ${quoteIdent(table)} WHERE ${where} GROUP BY v ORDER BY n DESC LIMIT ${FACET_VALUES}`;
}

interface Facet {
  column: string;
  values: { value: string | null; count: number }[];
}

/** The query of an alert on a search: a row, so an alert, whenever lines matched it in the last 5 minutes. */
export function searchAlertSql(table: string, o: LogsQuery) {
  return `SELECT count(*) AS lines\nFROM ${quoteIdent(table)}\nWHERE ${logsWhere({ ...o, seconds: 300, after: undefined, between: undefined })}\nHAVING count(*) > 0`;
}

/** How far each side of a line its surrounding lines reach. */
const AROUND_MS = 30_000;

const levelTone = (level: string): Tone => (level === "error" || level === "fatal" ? "danger" : level === "warn" ? "warning" : "neutral");

// Kept across page changes.
const table = signal<string | null>(null);
const range = signal("1h");
const search = signal("");
const where = signal("");
const limit = signal("2000");
const view = signal<"lines" | "patterns">("lines");

export function LogsPage() {
  const tableNames = signal<string[]>([]);
  const hasTraces = signal(false);
  const store = new LogStore({ maxEntries: 100_000 });
  const count = signal(0);
  /** The lines shown, newest first: what the patterns are made of. */
  const lines = signal<LogEntry[]>([]);
  const mapping = signal<LogMapping | null>(null);
  const columns = signal<ColumnInfo[]>([]);
  const facets = signal<Facet[]>([]);
  const showFacets = signal(!compactWorkspace());
  const error = signal<string | null>(null);
  const loading = signal(false);
  const live = signal(false);
  const selected = signal<LogEntry | null>(null);
  /** The time of the line whose surrounding lines are shown instead of the search's. */
  const around = signal<number | null>(null);
  const lastSql = signal("");
  let newest = 0;
  let liveTimer: number | undefined;
  const begin = latest();
  const beginTables = latest();
  /** Whether the lines shown are still those of the last load. */
  let shown = begin();
  /** The load whose tail is out: one at a time, so two do not add the same lines. */
  let tailing: typeof shown | null = null;

  /** What the search asks for now; a line's surroundings ignore the search and filter. */
  const query = (m: LogMapping, cols: ColumnInfo[]): LogsQuery => {
    const at = around();
    return at == null
      ? { m, seconds: rangeSeconds(range()), search: search(), where: where(), columns: cols }
      : { m, seconds: 0, search: "", where: "", columns: cols, between: [at - AROUND_MS, at + AROUND_MS] };
  };

  const loadFacets = async (t: string, m: LogMapping, cols: ColumnInfo[], cond: string, current: () => boolean) => {
    const names = facetColumns(cols, m);
    const c = connection();
    const answers = await Promise.allSettled(names.map((n) => sqlRows(c, facetSql(t, n, cond))));
    if (!current()) return;
    facets.set(
      names
        .map((column, i) => {
          const a = answers[i];
          const values = a.status === "fulfilled" ? a.value.filter((r) => "n" in r).map((r) => ({ value: r.v == null ? null : String(r.v), count: Number(r.n) || 0 })) : [];
          return { column, values };
        })
        .filter((f) => f.values.length),
    );
  };

  const load = async () => {
    const t = table();
    if (!t) return;
    const c = connection();
    const current = (shown = begin());
    loading.set(true);
    error.set(null);
    try {
      const cols = await describe(c, c.database, t);
      const m = guessMapping(cols);
      if (!current()) return;
      mapping.set(m);
      columns.set(cols);
      if (!m) throw new Error(`${t} has no timestamp and text columns to read as logs`);
      const o = query(m, cols);
      const q = logsSql({ ...o, table: t, limit: Math.min(Math.max(parseInt(limit(), 10) || 2000, 1), 100_000) });
      lastSql.set(q);
      const r = await sql(c, q);
      if (!current()) return;
      const out = r.outputs[0];
      const entries = out && out.kind === "records" ? toEntries(out.columns, out.rows, m) : [];
      store.setEntries(entries.slice().reverse());
      lines.set(entries);
      newest = entries.length ? entries[0].time : Date.now() - rangeSeconds(range()) * 1000;
      count.set(entries.length);
      if (showFacets()) void loadFacets(t, m, cols, logsWhere(o), current);
    } catch (e) {
      if (!current()) return;
      error.set(errorMessage(e));
      store.clear();
      lines.set([]);
      facets.set([]);
      count.set(0);
    } finally {
      if (current()) loading.set(false);
    }
  };

  /** Live tail: the lines newer than the newest shown, every 3 seconds, or once the last answer is in when that is later. */
  const tail = async () => {
    const t = table();
    const m = mapping();
    if (!t || !m || loading() || tailing === shown || around() != null) return;
    const current = (tailing = shown);
    try {
      const q = logsSql({ table: t, m, seconds: rangeSeconds(range()), search: search(), where: where(), columns: columns(), limit: 5000, after: newest });
      const r = await sql(connection(), q);
      if (!current()) return;
      const out = r.outputs[0];
      const entries = out && out.kind === "records" ? toEntries(out.columns, out.rows, m) : [];
      if (entries.length) {
        newest = entries[0].time;
        store.append(entries.slice().reverse());
        lines.update((old) => [...entries, ...old].slice(0, 100_000));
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
        search.set("");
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

  /** A new search, from the box or a filter: back from a line's surroundings to the lines that match. */
  const run = () => {
    around.set(null);
    void load();
  };
  const filter = (field: string, value: string | null, negate: boolean) => {
    search.set(toggleFilter(search(), field, value, negate));
    run();
  };
  /** Whether a field of a line is a column the search can filter on by its value. */
  const filterable = (name: string) => searchableField(name) && columns().some((c) => c.name === name && !/^json/i.test(c.type));

  const current = () => ({ table: table() ?? "", search: search(), where: where(), range: range() });
  const savedMenu = () => {
    const mine = table() ? findSaved(current()) : undefined;
    return [
      ...savedSearches().map((s) => ({ id: `open:${s.id}`, label: s.name, checked: s.id === mine?.id })),
      { id: "save", label: mine ? "Save again with this time range" : "Save this search", separated: savedSearches().length > 0, disabled: !table() },
      ...(mine ? [{ id: "remove", label: "Remove this saved search", destructive: true }] : []),
      { id: "alert", label: "Alert when lines match this search…", separated: true, disabled: !table() || !mapping() },
    ];
  };
  const onSaved = (id: string) => {
    if (id === "save") {
      toast("Search saved", "success", saveSearch(current()).name);
    } else if (id === "alert") {
      try {
        const t = table()!;
        openNewAlert(`${t.replace(/[^\w-]/g, "_")}_alert`, searchAlertSql(t, { m: mapping()!, seconds: 300, search: search(), where: where(), columns: columns() }));
      } catch (e) {
        error.set(errorMessage(e));
      }
    } else if (id === "remove") {
      const mine = findSaved(current());
      if (mine) removeSearch(mine.id);
    } else {
      const s = savedSearches().find((x) => `open:${x.id}` === id);
      if (!s) return;
      table.set(s.table);
      search.set(s.search);
      where.set(s.where);
      range.set(s.range);
      run();
    }
  };

  const field = (name: string, value: string) => (
    <View class="flex-row items-center" style={{ gap: 4, paddingVertical: 2 }}>
      <Text class="text-xs text-muted-foreground" style={{ width: 110, numberOfLines: 1 }}>
        {name}
      </Text>
      <Text class="font-mono text-xs text-foreground" style={{ flex: 1, userSelect: "text" }}>
        {value}
      </Text>
      {filterable(name) ? (
        <View class="flex-row">
          <Button icon="plus" size="sm" variant="ghost" hint={`Only lines with this ${name}`} onPress={() => filter(name, value, false)} testID={`field-in-${name}`} />
          <Button icon="minus" size="sm" variant="ghost" hint={`Leave out lines with this ${name}`} onPress={() => filter(name, value, true)} testID={`field-out-${name}`} />
        </View>
      ) : null}
    </View>
  );

  const details = () => {
    const e = selected()!;
    return (
      <View class="bg-background" style={{ flex: 1, padding: 14, gap: 10 }} testID="log-details">
        <View class="flex-row items-center" style={{ gap: 8 }}>
          <Badge label={e.level.toUpperCase()} tone={levelTone(e.level)} />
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
        <View class="flex-row flex-wrap" style={{ gap: 6 }}>
          <Button
            label="Surrounding lines"
            icon="clock"
            variant="outline"
            size="sm"
            hint="Every line of the table within 30 seconds of this one, whatever the search"
            onPress={() => {
              around.set(e.time);
              view.set("lines");
              void load();
            }}
            testID="log-around"
          />
          {e.traceId && hasTraces() ? <Button label="View trace" icon="traces" variant="outline" size="sm" onPress={() => openTrace(e.traceId!)} testID="view-trace" /> : null}
        </View>
        <SectionTitle title="Fields" />
        <View style={{ gap: 0 }}>
          {e.service ? field(mapping()?.service ?? "service", e.service) : null}
          {e.traceId ? field(mapping()?.traceId ?? "trace_id", e.traceId) : null}
          <Each of={Object.entries(e.attributes ?? {})}>{(kv) => field(kv()[0], String(kv()[1]))}</Each>
        </View>
      </View>
    );
  };

  const facetPanel = () => (
    <Scroll style={{ flex: 1 }} testID="log-facets">
      <View style={{ padding: 10, gap: 12 }}>
        {!facets().length ? (
          <Text class="text-xs text-muted-foreground">{loading() ? "Counting values…" : "No text columns to filter by."}</Text>
        ) : null}
        <Each of={facets()} key={(f) => f.column}>
          {(f) => (
            <View style={{ gap: 2 }}>
              <Text class="text-xs font-semibold text-foreground" style={{ numberOfLines: 1, paddingBottom: 2 }}>
                {f().column}
              </Text>
              <Each of={f().values} key={(v) => String(v.value)}>
                {(v) => {
                  const state = () => filterState(search(), f().column, v().value);
                  return (
                    <View class="flex-row items-center" style={{ gap: 2 }}>
                      <View
                        role="button"
                        testID={`facet-${f().column}-${v().value ?? "empty"}`}
                        accessibilityLabel={`${f().column} ${v().value ?? "empty"}: ${v().count} lines`}
                        accessibilityState={{ selected: state() === "in" }}
                        onPress={() => filter(f().column, v().value, false)}
                        class={`flex-row items-center rounded px-1.5 ${state() === "in" ? "bg-accent" : "hover:bg-accent"}`}
                        style={{ flex: 1, minWidth: 0, gap: 6, height: 24, pointerEvents: "box-only" }}
                      >
                        <Text class={`font-mono text-xs ${v().value == null ? "text-muted-foreground" : state() === "in" ? "font-medium text-accent-foreground" : "text-foreground"}`} style={{ flex: 1, numberOfLines: 1 }}>
                          {v().value || "(empty)"}
                        </Text>
                        <Text class="text-xs text-muted-foreground">{v().count.toLocaleString()}</Text>
                      </View>
                      <Button icon="minus" size="sm" variant="ghost" hint="Leave these lines out" onPress={() => filter(f().column, v().value, true)} testID={`facet-out-${f().column}-${v().value ?? "empty"}`} />
                    </View>
                  );
                }}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );

  const patterns = () => logPatterns(lines());
  const patternRow = (p: () => LogPattern) => {
    const find = () => patternSearch(p().template);
    return (
      <View
        role="button"
        testID="log-pattern"
        accessibilityLabel={`${p().count} lines: ${p().template}`}
        onPress={() => {
          if (!find()) return toast("Nothing in this pattern stays the same to search for", "info");
          search.set(find());
          view.set("lines");
          run();
        }}
        class="flex-row items-center border-b border-border px-3 hover:bg-accent"
        style={{ gap: 10, minHeight: 34, paddingVertical: 6, pointerEvents: "box-only" }}
      >
        <Text class="font-mono text-xs font-medium text-foreground" style={{ width: 56, textAlign: "right" }}>
          {p().count.toLocaleString()}
        </Text>
        <View style={{ width: 70, height: 6, borderRadius: 3 }} class="bg-muted">
          <View class="bg-primary" style={{ width: `${Math.max(3, Math.round((p().count / Math.max(1, patterns()[0]?.count ?? 1)) * 100))}%`, height: 6, borderRadius: 3 }} />
        </View>
        <View style={{ width: 62, alignItems: "flex-start" }}>
          <Badge label={mainLevel(p()).toUpperCase()} tone={levelTone(mainLevel(p()))} />
        </View>
        <Text class="font-mono text-xs text-foreground" style={{ flex: 1, numberOfLines: 2 }}>
          {p().template}
        </Text>
      </View>
    );
  };
  const patternList = () =>
    !patterns().length ? (
      <EmptyState icon="logs" title="No lines to find patterns in" hint="Patterns group the lines the search found by their shape." />
    ) : (
      <Scroll style={{ flex: 1 }} testID="log-patterns">
        <Each of={patterns()} key={(p) => p.template}>
          {patternRow}
        </Each>
      </Scroll>
    );

  return (
    <View style={{ flex: 1, padding: compactWorkspace() ? 10 : 16, gap: 8 }}>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        <View class="flex-row items-center" style={{ flex: 1, minWidth: compactWorkspace() ? "100%" : 340, gap: 8 }}>
        <Dropdown
          value={table()}
          items={tableNames().map((n) => ({ value: n, title: n }))}
          onChange={(v) => {
            table.set(v);
            run();
          }}
          placeholder="Log table"
          width={compactWorkspace() ? 130 : 220}
          searchable
          testID="log-table"
        />
        <TextField value={search()} onChange={(v) => search.set(v)} onSubmit={run} placeholder={`timeout level:error -service:cart latency_ms:>500`} icon="search" mono testID="log-search-text" />
        </View>
        <TimeRangePicker
          value={range()}
          onChange={(id) => {
            range.set(id);
            run();
          }}
        />
        <Button label={live() ? "Live" : "Live tail"} icon={live() ? "pause" : "live"} variant={live() ? "primary" : "outline"} onPress={() => live.update((v) => !v)} testID="live" hint="Stream new lines every 3 seconds" />
        <Button label="Search" icon="search" variant="primary" onPress={run} busy={loading()} testID="log-search" />
      </View>
      <View class="flex-row items-center" style={{ gap: 6 }}>
        <Button
          icon="filter"
          variant="ghost"
          active={showFacets()}
          hint="Filter by the values of the columns"
          onPress={() => {
            showFacets.update((v) => !v);
            if (showFacets() && !facets().length) void load();
          }}
          testID="log-facets-toggle"
        />
        <View class="flex-row items-center rounded-md border border-input bg-background" style={{ flex: 1, height: 32, paddingLeft: 10, gap: 8 }}>
          <Text class="font-mono text-xs font-semibold text-primary">WHERE</Text>
          <TextField value={where()} onChange={(v) => where.set(v)} onSubmit={run} placeholder={`"level" = 'error' AND "service" = 'payments'`} mono bare testID="log-where" />
        </View>
        <Text class="text-xs text-muted-foreground">Limit</Text>
        <TextField value={limit()} onChange={(v) => limit.set(v)} onSubmit={() => void load()} width={compactWorkspace() ? 54 : 80} numeric testID="log-limit" />
        <PopMenu items={savedMenu()} onSelect={(e) => onSaved(e.id)} align="end" testID="log-saved" accessibilityLabel="Saved searches">
          <View class="flex-row items-center justify-center rounded-md hover:bg-accent" style={{ width: 32, height: 32 }}>
            <Icon name="save" size={16} color={table() && findSaved(current()) ? "primary" : "muted-foreground"} />
          </View>
        </PopMenu>
        <Button icon="query" variant="ghost" hint="Open in Tables SQL" onPress={() => lastSql() && openInQuery(lastSql(), true)} testID="logs-open-query" />
      </View>
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {mapping() ? (
        <View class="flex-row flex-wrap items-center" style={{ gap: 6, minHeight: 26 }} testID="log-mapping">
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
          {around() != null ? (
            <View class="flex-row items-center" style={{ gap: 6 }} testID="log-around-note">
              <Badge label={`within 30s of ${formatDateTime(around()!)}`} tone="primary" />
              <Button label="Back to the search" size="sm" variant="outline" onPress={run} testID="log-around-back" />
            </View>
          ) : null}
          <View style={{ flex: 1 }} />
          <Segmented
            value={view()}
            options={[
              { value: "lines", label: "Lines" },
              { value: "patterns", label: "Patterns" },
            ]}
            onChange={(v) => view.set(v)}
            size="sm"
            testID="log-view"
          />
        </View>
      ) : null}
      <Card style={{ flex: 1 }} padded={false}>
        {!tableNames().length && !loading() ? (
          <EmptyState icon="logs" title="No log tables" hint="Any table with a timestamp and a text column reads as logs." testID="logs-empty" />
        ) : (
          <WorkspaceSplit
            size={230}
            minSide={170}
            maxSide={380}
            minMain={420}
            sideVisible={showFacets()}
            compactSide={showFacets() && !selected()}
            compactSideHeight={200}
            side={showFacets() ? facetPanel() : null}
            main={
              <WorkspaceSplit size={340} minSide={250} minMain={360} compactSide={!!selected()} compactMain={!selected()}
                side={selected() ? <Scroll style={{ flex: 1 }}>{details()}</Scroll> : null}
                main={
                  view() === "patterns" ? (
                    patternList()
                  ) : (
                    <View style={{ flex: 1, padding: compactWorkspace() ? 6 : 12 }}><LogView testID="logs" data={store} toolbar={false} onSelect={(e) => selected.set(e)} onTraceClick={(id) => hasTraces() && openTrace(id)} style={{ flex: 1 }} /></View>
                  )
                }
                sideVisible={!!selected()} sideAfter />
            }
          />
        )}
      </Card>
    </View>
  );
}
