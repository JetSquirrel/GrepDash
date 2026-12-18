import { Clipboard, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { DataTable, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { ServiceMap, TraceModel, TraceWaterfall, type Span } from "nsh-o11y";
import { errorMessage, tables } from "../lib/greptime";
import { latest } from "../lib/latest";
import { formatAgo, formatDateTime, formatDuration } from "../lib/results";
import { getTrace, recentSpans, searchTraces, traceOperations, traceSearchSql, traceServices, TRACES_TABLE, type TraceSummary } from "../lib/traces";
import { openInQuery, openLogs, takeIntent, toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, Dropdown, EmptyState, ErrorBox, KeyValue, Loading, SectionTitle, Segmented, TextField } from "../ui/kit";
import { rangeSeconds, TimeRangePicker } from "../ui/TimeRange";
import { compactWorkspace, WorkspaceSplit } from "../ui/layout";

// Kept across page changes.
const service = signal<string | null>(null);
const operation = signal<string | null>(null);
const minMs = signal("");
const status = signal<"all" | "error">("all");
const range = signal("1h");
const where = signal("");

export function TracesPage() {
  const available = signal<boolean | null>(null);
  const services = signal<string[]>([]);
  const operations = signal<string[]>([]);
  const results = signal<TraceSummary[]>([]);
  const searching = signal(false);
  const error = signal<string | null>(null);
  const traceIdInput = signal("");
  const openId = signal<string | null>(null);
  const spans = signal<Span[]>([]);
  const traceLoading = signal(false);
  const span = signal<Span | null>(null);
  const mode = signal<"waterfall" | "map">("waterfall");
  const mapTraces = signal<Span[][]>([]);
  const searched = signal(false);
  const showDetail = signal(false);
  const showFilters = signal(false);

  const beginSearch = latest();
  const beginOpen = latest();
  const beginMap = latest();
  const beginDatabase = latest();
  const beginOperations = latest();

  const search = async () => {
    const current = beginSearch();
    searching.set(true);
    error.set(null);
    try {
      const found = await searchTraces(connection(), {
        service: service(),
        operation: operation(),
        minDurationMs: minMs() ? Number(minMs()) : null,
        errorsOnly: status() === "error",
        where: where(),
        sinceSeconds: rangeSeconds(range()),
        limit: 100,
      });
      if (!current()) return;
      results.set(found);
      searched.set(true);
      if (!openId() && results()[0]) void open(results().find((r) => r.errors) ?.traceId ?? results()[0].traceId);
    } catch (e) {
      if (current()) error.set(errorMessage(e));
    } finally {
      if (current()) searching.set(false);
    }
  };

  const open = async (id: string) => {
    const current = beginOpen();
    openId.set(id);
    traceLoading.set(true);
    span.set(null);
    try {
      const s = await getTrace(connection(), id);
      if (!current()) return;
      spans.set(s);
      if (!s.length) toast("No spans for this trace id", "info", id);
      // Select the deepest failed span, as a trace view jumps to the failure.
      const m = new TraceModel(s);
      let worst: Span | null = null;
      for (const x of s) if (x.status === "error" && (!worst || m.depth(x) > m.depth(worst))) worst = x;
      span.set(worst);
      mode.set("waterfall");
    } catch (e) {
      if (current()) error.set(errorMessage(e));
    } finally {
      if (current()) traceLoading.set(false);
    }
  };

  const showMap = async () => {
    const current = beginMap();
    showDetail.set(true);
    mode.set("map");
    try {
      const found = await recentSpans(connection(), rangeSeconds(range()), 20_000);
      if (current()) mapTraces.set(found);
    } catch (e) {
      if (current()) error.set(errorMessage(e));
    }
  };

  effect(() => {
    dbVersion();
    const c = connection();
    untracked(() => {
      const current = beginDatabase();
      tables(c, c.database)
        .then(async (ts) => {
          if (!current()) return;
          const ok = ts.some((t) => t.name === TRACES_TABLE);
          available.set(ok);
          if (!ok) return;
          const names = await traceServices(c).catch(() => []);
          if (!current()) return;
          services.set(names);
          const id = takeIntent("trace");
          if (id) {
            traceIdInput.set(id);
            showDetail.set(true);
            void open(id);
          }
          void search();
        })
        .catch((e) => current() && error.set(errorMessage(e)));
    });
  });
  effect(() => {
    const s = service();
    untracked(() => {
      const current = beginOperations();
      operation.set(null);
      if (!s) return operations.set([]);
      traceOperations(connection(), s)
        .then((o) => current() && operations.set(o))
        .catch(() => current() && operations.set([]));
    });
  });

  const model = computed(() => (spans().length ? new TraceModel(spans()) : null));
  const summary = computed(() => {
    const s = spans();
    if (!s.length) return null;
    const start = Math.min(...s.map((x) => x.start));
    const end = Math.max(...s.map((x) => x.start + x.duration));
    const root = s.find((x) => !x.parentId || !s.some((p) => p.spanId === x.parentId)) ?? s[0];
    return { start, duration: end - start, root, services: [...new Set(s.map((x) => x.service))], errors: s.filter((x) => x.status === "error").length };
  });
  const rows = computed(() =>
    results().map((r) => ({
      start: formatAgo(r.start),
      root: `${r.rootService} · ${r.rootName}`,
      services: r.services.join(", "),
      spans: String(r.spans),
      errors: r.errors ? String(r.errors) : "",
      duration: formatDuration(r.duration),
      id: r.traceId.slice(0, 16),
    })),
  );

  const emptyView = () => (
      <EmptyState
        icon="traces"
        title="No traces in this database"
        hint={`Send OpenTelemetry traces to ${connection().url}/v1/otlp/v1/traces (protobuf, header x-greptime-pipeline-name: greptime_trace_v1). They land in the ${TRACES_TABLE} table.`}
        testID="traces-empty"
      />
  );

  const spanDetails = () => {
    const s = span();
    if (!s) return <EmptyState icon="info" title="Select a span" hint="Its attributes and events show here." />;
    return (
      <View style={{ flex: 1, padding: 12, gap: 8 }} testID="span-details">
        <View class="flex-row items-center" style={{ gap: 8 }}>
          <Badge label={s.status === "error" ? "ERROR" : s.status === "ok" ? "OK" : "UNSET"} tone={s.status === "error" ? "danger" : s.status === "ok" ? "success" : "neutral"} />
          <Text class="text-sm font-medium text-foreground" style={{ flex: 1, numberOfLines: 1 }}>
            {s.name}
          </Text>
          <Text class="text-xs text-muted-foreground">{formatDuration(s.duration)}</Text>
        </View>
        <KeyValue label="service" value={s.service} mono />
        <KeyValue label="kind" value={s.kind ?? "internal"} mono />
        <KeyValue label="span id" value={s.spanId} mono />
        {s.parentId ? <KeyValue label="parent" value={s.parentId} mono /> : null}
        <KeyValue label="start" value={formatDateTime(s.start)} mono />
        {Object.keys(s.attributes ?? {}).length ? <SectionTitle title="Attributes" /> : null}
        <Each of={Object.entries(s.attributes ?? {})}>{(kv) => <KeyValue label={kv()[0]} value={String(kv()[1])} mono labelWidth={170} />}</Each>
        {(s.events ?? []).length ? <SectionTitle title="Events" /> : null}
        <Each of={s.events ?? []}>
          {(ev) => (
            <View class="rounded-md border border-border px-2 py-1.5" style={{ gap: 2 }}>
              <Text class={`font-mono text-xs ${/exception|error|fail/i.test(ev().name) ? "text-destructive" : "text-foreground"}`}>{`◆ ${ev().name}  +${formatDuration(ev().time - s.start)}`}</Text>
              <Each of={Object.entries(ev().attributes ?? {})}>{(kv) => <KeyValue label={kv()[0]} value={String(kv()[1])} mono labelWidth={150} />}</Each>
            </View>
          )}
        </Each>
      </View>
    );
  };

  const content = () => (
    <View style={{ flex: 1, padding: compactWorkspace() ? 10 : 16, gap: 8 }}>
      {compactWorkspace() && showDetail() ? (
        <View style={{ alignSelf: "flex-start" }}><Button label="Trace results" icon="chevronLeft" variant="ghost" onPress={() => showDetail.set(false)} testID="trace-back" /></View>
      ) : (
      <View style={{ gap: 8 }}>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        <Dropdown value={service()} items={services().map((s) => ({ value: s, title: s }))} onChange={(v) => service.set(v)} placeholder="All services" width={compactWorkspace() ? 146 : 180} cleanable testID="trace-service" />
        {!compactWorkspace() || showFilters() ? <Dropdown value={operation()} items={operations().map((s) => ({ value: s, title: s }))} onChange={(v) => operation.set(v)} placeholder={service() ? "All operations" : "Pick a service"} width={compactWorkspace() ? 168 : 210} cleanable testID="trace-operation" /> : null}
        {!compactWorkspace() || showFilters() ? <TextField value={minMs()} onChange={(v) => minMs.set(v)} placeholder="min ms" width={90} numeric testID="trace-min" onSubmit={() => void search()} /> : null}
        <Segmented value={status()} options={[{ value: "all", label: "All" }, { value: "error", label: "Errors" }]} onChange={(v) => status.set(v)} testID="trace-status" />
        <View style={{ flex: 1 }} />
        <TimeRangePicker value={range()} onChange={(id) => range.set(id)} />
        <Button label="Search" icon="search" variant="primary" busy={searching()} onPress={() => void search()} testID="trace-search" />
        {compactWorkspace() ? <Button icon="filter" variant="outline" active={showFilters()} hint="Trace filters" onPress={() => showFilters.update((open) => !open)} testID="trace-filters" /> : null}
      </View>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        {!compactWorkspace() || showFilters() ? <>
        <View class="flex-row items-center rounded-md border border-input bg-background" style={{ flex: 1, height: 32, paddingLeft: 10, gap: 8 }}>
          <Text class="font-mono text-xs font-semibold text-primary">WHERE</Text>
          <TextField value={where()} onChange={(v) => where.set(v)} placeholder={`"span_attributes.http.route" = '/api/cart'`} mono bare testID="trace-where" onSubmit={() => void search()} />
        </View>
        <TextField value={traceIdInput()} onChange={(v) => traceIdInput.set(v)} onSubmit={() => { if (traceIdInput().trim()) { showDetail.set(true); void open(traceIdInput().trim()); } }} placeholder="Go to trace ID…" icon="link" mono width={compactWorkspace() ? 160 : 260} testID="trace-id" />
        </> : null}
        <Button label="Service map" icon="map" variant={mode() === "map" ? "secondary" : "ghost"} active={mode() === "map"} onPress={() => void showMap()} testID="trace-map" />
        <Button
          icon="query"
          variant="ghost"
          hint="Open search in Tables SQL"
          testID="traces-open-query"
          onPress={() => openInQuery(traceSearchSql({ service: service(), operation: operation(), minDurationMs: minMs() ? Number(minMs()) : null, errorsOnly: status() === "error", where: where(), sinceSeconds: rangeSeconds(range()), limit: 100 }))}
        />
      </View>
      </View>)}
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      <WorkspaceSplit size={410} minSide={300} minMain={390} compactSide={!showDetail()} compactMain={showDetail()} side={
          <Card style={{ flex: 1 }} padded={false}>
            <View class="flex-row items-center border-b border-border" style={{ height: 38, paddingHorizontal: 12, gap: 8 }}>
              <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }} testID="trace-count">
                {searched() ? `${results().length} traces` : "Traces"}
              </Text>
              {results().some((r) => r.errors) ? <Badge label={`${results().filter((r) => r.errors).length} with errors`} tone="danger" /> : null}
            </View>
            {searching() && !results().length ? (
              <Loading label="Searching…" />
            ) : !results().length ? (
              <EmptyState icon="search" title={searched() ? "No traces match" : "Search traces"} hint="Widen the time range or loosen the filters." />
            ) : (
              <DataTable
                testID="trace-list"
                accessibilityLabel="Traces"
                columns={[
                  { key: "root", title: "Root span", width: 230, grow: 1 },
                  { key: "duration", title: "Duration", width: 84, align: "end" },
                  { key: "spans", title: "Spans", width: 58, align: "end" },
                  { key: "errors", title: "Errors", width: 58, align: "end" },
                  { key: "start", title: "Started", width: 80 },
                ]}
                data={rows()}
                rowClasses={results().map((r) => (r.errors ? "text-destructive" : ""))}
                selection={openId() && results().some((r) => r.traceId === openId()) ? { row: results().findIndex((r) => r.traceId === openId()) } : null}
                rowHeight={30}
                fontSize={12}
                onRowPress={(e) => {
                  const r = results()[e.row];
                  if (r) { showDetail.set(true); void open(r.traceId); }
                }}
                classes={{ header: "bg-muted" }}
                style={{ flex: 1 }}
              />
            )}
          </Card>
        } main={
          <Card style={{ flex: 1 }} padded={false}>
            {mode() === "map" ? (
              <View style={{ flex: 1, padding: 12, gap: 8 }}>
                <View class="flex-row items-center" style={{ gap: 8 }}>
                  <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }}>
                    {`Service map · ${mapTraces().length} traces`}
                  </Text>
                  <Button label="Back to trace" size="sm" variant="ghost" onPress={() => mode.set("waterfall")} />
                </View>
                {mapTraces().length ? (
                  <ServiceMap testID="service-map" traces={mapTraces()} selected={service()} onSelectedChange={(c) => service.set(c.selected)} style={{ flex: 1 }} />
                ) : (
                  <Loading label="Building the map…" />
                )}
              </View>
            ) : traceLoading() ? (
              <Loading label="Loading trace…" />
            ) : !summary() ? (
              <EmptyState icon="traces" title="No trace open" hint="Pick a trace on the left, or paste a trace ID." />
            ) : (
              <ResizablePanelGroup axis="vertical" style={{ flex: 1 }} handleClass="bg-border h-px hover:bg-primary">
                <ResizablePanel minSize={200}>
                  <View style={{ flex: 1, padding: 12, gap: 8 }}>
                    <View class="flex-row items-center" style={{ gap: 8 }}>
                      <Icon name="traces" size={16} color="primary" />
                      <Text class="text-sm font-semibold text-foreground" style={{ numberOfLines: 1, flex: 1 }} testID="trace-title">
                        {`${summary()!.root.service} · ${summary()!.root.name}`}
                      </Text>
                      <Button icon="copy" size="sm" variant="ghost" hint="Copy trace ID" onPress={() => void Clipboard.writeText(openId() ?? "").then(() => toast("Copied trace ID", "success"))} />
                      <Button icon="logs" size="sm" variant="ghost" hint="Logs of this trace" onPress={() => openLogs("app_logs", `"trace_id" = '${openId()}'`)} testID="trace-logs" />
                    </View>
                    <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
                      <Badge label={formatDuration(summary()!.duration)} tone="primary" />
                      <Badge label={`${spans().length} spans`} />
                      <Badge label={`${summary()!.services.length} services`} />
                      {summary()!.errors ? <Badge label={`${summary()!.errors} errors`} tone="danger" /> : null}
                      <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 1, flexShrink: 1 }}>{`${openId()} · ${formatDateTime(summary()!.start)}`}</Text>
                    </View>
                    <TraceWaterfall testID="waterfall" spans={model()!} selected={span()?.spanId ?? null} onSelect={(s) => span.set(s)} criticalPath style={{ flex: 1 }} />
                  </View>
                </ResizablePanel>
                <ResizablePanel size={220} minSize={120}>
                  <Scroll style={{ flex: 1 }}>{spanDetails()}</Scroll>
                </ResizablePanel>
              </ResizablePanelGroup>
            )}
          </Card>
      } />
    </View>
  );

  return <View style={{ flex: 1 }}>{available() === false ? emptyView() : content()}</View>;
}
