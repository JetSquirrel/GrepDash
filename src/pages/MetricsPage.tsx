import { cleanup, computed, effect, keymap, List, signal, Text, untracked, View } from "nsh";
import { DataTable, MenuButton, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { TimeSeriesChart, createChartSync } from "nsh-o11y";
import { errorMessage, metricNames, promLabels, promLabelValues, promRange, type PromSeries } from "../lib/greptime";
import { chartFromMatrix, formatNumber, seriesLabel, seriesStats } from "../lib/results";
import { toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, EmptyState, ErrorBox, Loading, Spinner, TextField } from "../ui/kit";
import { RefreshPicker, REFRESH, rangeSeconds, TimeRangePicker } from "../ui/TimeRange";

/** The step that gives about `points` samples over the range, rounded to whole seconds. */
export function stepFor(seconds: number, points = 300) {
  return Math.max(1, Math.round(seconds / points));
}

/** The metric a selector names, and its matchers: `cpu{host="a"}` → ["cpu", 'host="a"']. */
export function parseSelector(q: string): { metric: string; matchers: string[] } | null {
  const m = q.trim().match(/^([a-zA-Z_:][\w:]*)?\s*(?:\{(.*)\})?$/s);
  if (!m || (!m[1] && m[2] == null)) return null;
  const matchers = (m[2] ?? "").match(/[a-zA-Z_]\w*\s*(=~|!~|!=|=)\s*"(?:\\.|[^"\\])*"/g) ?? [];
  return { metric: m[1] ?? "", matchers: matchers.map((s) => s.trim()) };
}

/** The selector with `label="value"`, replacing a matcher of the same label. */
export function withMatcher(q: string, label: string, value: string): string | null {
  const s = parseSelector(q);
  if (!s) return null;
  const rest = s.matchers.filter((m) => !new RegExp(`^${label}\\s*(=~|!~|!=|=)`).test(m));
  return `${s.metric}{${[...rest, `${label}="${value.replace(/["\\]/g, "\\$&")}"`].join(", ")}}`;
}

// Kept across page changes.
const query = signal("");
const range = signal("1h");
const refresh = signal("off");
const customStep = signal("");

export function MetricsPage() {
  const result = signal<{ series: PromSeries[]; start: number; end: number; step: number; query: string } | null>(null);
  const error = signal<string | null>(null);
  const running = signal(false);
  const names = signal<string[]>([]);
  const namesLoading = signal(true);
  const filter = signal("");
  const labels = signal<string[]>([]);
  const sync = createChartSync();
  let controller: AbortController | undefined;

  effect(() => {
    dbVersion();
    const c = connection();
    untracked(() => {
      namesLoading.set(true);
      metricNames(c)
        .then((n) => names.set(n))
        .catch(() => names.set([]))
        .finally(() => namesLoading.set(false));
    });
  });

  const selector = computed(() => parseSelector(query()));
  // The label names of the metric in the query, for the label browser.
  effect(() => {
    const s = selector();
    const metric = s?.metric ?? "";
    untracked(() => {
      if (!metric) return labels.set([]);
      const end = Math.floor(Date.now() / 1000);
      const field = query().match(/__field__\s*=\s*"([^"]+)"/)?.[1];
      promLabels(connection(), field ? `${metric}{__field__="${field}"}` : metric, end - rangeSeconds(range()), end)
        .then((l) => labels.set(l))
        .catch(() => labels.set([]));
    });
  });

  const run = async () => {
    const q = query().trim();
    if (!q) return;
    controller?.abort();
    controller = new AbortController();
    const seconds = rangeSeconds(range());
    const end = Math.floor(Date.now() / 1000);
    const start = end - seconds;
    const step = Math.max(1, parseInt(customStep(), 10) || stepFor(seconds));
    running.set(true);
    error.set(null);
    try {
      const series = await promRange(connection(), q, start, end, step, controller.signal);
      result.set({ series, start, end, step, query: q });
    } catch (e) {
      const m = errorMessage(e);
      if (m !== "Cancelled") error.set(m);
    } finally {
      running.set(false);
    }
  };

  keymap.bind("mod+enter", () => void run(), { when: "always" });
  let timer: number | undefined;
  effect(() => {
    const ms = REFRESH.find((r) => r.id === refresh())?.ms ?? 0;
    if (timer !== undefined) clearInterval(timer);
    timer = ms ? setInterval(() => !running() && void run(), ms) : undefined;
  });
  cleanup(() => {
    if (timer !== undefined) clearInterval(timer);
    controller?.abort();
  });
  if (query()) void run();

  const pick = (name: string) => {
    query.set(name);
    void run();
  };
  const addMatcher = (label: string, value: string) => {
    const q = withMatcher(query(), label, value);
    if (!q) return toast("Matchers can be added to a plain selector only", "info", "Edit the query by hand for expressions.");
    query.set(q);
    void run();
  };

  const chart = computed(() => {
    const r = result();
    return r ? chartFromMatrix(r.series, r.start, r.end, r.step) : null;
  });
  const statsRows = computed(() =>
    (result()?.series ?? []).slice(0, 50).map((s) => {
      const st = seriesStats(s.values);
      return { series: seriesLabel(s.metric), last: formatNumber(st.last), min: formatNumber(st.min), max: formatNumber(st.max), mean: formatNumber(st.mean) };
    }),
  );
  const shownNames = computed(() => {
    const f = filter().toLowerCase();
    return f ? names().filter((n) => n.toLowerCase().includes(f)) : names();
  });

  const explorer = () => (
    <View class="bg-background" style={{ flex: 1, padding: 10, gap: 8 }}>
      <View class="flex-row items-center" style={{ gap: 6 }}>
        <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }}>
          Metrics
        </Text>
        <Badge label={String(names().length)} />
      </View>
      <TextField value={filter()} onChange={(v) => filter.set(v)} placeholder="Search metrics" icon="search" testID="metric-filter" block />
      {namesLoading() && !names().length ? (
        <Loading />
      ) : !shownNames().length ? (
        <EmptyState icon="metrics" title={filter() ? "No matches" : "No metrics"} hint={filter() ? undefined : "Tables with numeric fields, and Prometheus remote-write metrics, show here."} />
      ) : (
        <List each={shownNames()} keyExtractor={(n) => n} style={{ flex: 1 }} testID="metric-list">
          {(name) => (
            <View
              role="button"
              accessibilityLabel={name()}
              accessibilityState={{ selected: query() === name() }}
              onPress={() => pick(name())}
              class={`flex-row items-center rounded-md px-2 ${query() === name() ? "bg-accent" : "hover:bg-accent"}`}
              style={{ gap: 7, height: 28 }}
            >
              <Icon name="metrics" size={13} color={query() === name() ? "primary" : "muted-foreground"} />
              <Text class="font-mono text-xs text-foreground" style={{ flex: 1, numberOfLines: 1 }}>
                {name()}
              </Text>
            </View>
          )}
        </List>
      )}
    </View>
  );

  return (
    <ResizablePanelGroup axis="horizontal" style={{ flex: 1 }} handleClass="bg-border w-px hover:bg-primary">
      <ResizablePanel size={280} minSize={200} maxSize={520} fixed>
        {explorer()}
      </ResizablePanel>
      <ResizablePanel minSize={480}>
        <View style={{ flex: 1, padding: 16, gap: 12 }}>
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <View class="flex-row items-center rounded-md border border-input bg-background" style={{ flex: 1, height: 36, paddingLeft: 10, gap: 8 }}>
              <Text class="font-mono text-xs font-semibold text-primary">PromQL</Text>
              <TextField
                value={query()}
                onChange={(v) => query.set(v)}
                onSubmit={() => void run()}
                placeholder='rate(http_requests_total[1m])   or   host_stats{__field__="cpu", host="web-1"}'
                mono
                bare
                testID="promql"
              />
            </View>
            <Button label="Run" icon="play" variant="primary" onPress={() => void run()} busy={running()} testID="run-promql" hint="Run (Ctrl+Enter)" />
          </View>
          <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
            <TimeRangePicker
              value={range()}
              onChange={(id) => {
                range.set(id);
                void run();
              }}
            />
            <RefreshPicker value={refresh()} onChange={(id) => refresh.set(id)} />
            <Text class="text-xs text-muted-foreground" style={{ marginLeft: 6 }}>Step</Text>
            <TextField value={customStep()} onChange={(v) => customStep.set(v)} placeholder={`auto (${stepFor(rangeSeconds(range()))}s)`} width={110} numeric testID="step" onSubmit={() => void run()} />
            {labels().length ? <View class="bg-border" style={{ width: 1, height: 20, marginHorizontal: 4 }} /> : null}
            {labels().length ? <Text class="text-xs text-muted-foreground">Filter by label</Text> : null}
            <Each of={labels()}>
              {(label) => (
                <LabelChip label={label()} metric={selector()?.metric ?? ""} range={range()} onPick={(v) => addMatcher(label(), v)} />
              )}
            </Each>
          </View>
          {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
          <Card style={{ flex: 1 }} padded={false}>
            {chart() && chart()!.series.length ? (
              <View style={{ flex: 1, padding: 14, gap: 6 }}>
                <View class="flex-row items-center" style={{ gap: 8 }}>
                  <Text class="font-mono text-xs text-foreground" style={{ flex: 1, numberOfLines: 1 }}>
                    {result()!.query}
                  </Text>
                  {running() ? <Spinner size={12} /> : null}
                  <Text class="text-xs text-muted-foreground" testID="series-count">
                    {`${result()!.series.length} series · step ${result()!.step}s${result()!.series.length > chart()!.series.length ? ` · first ${chart()!.series.length} drawn` : ""}`}
                  </Text>
                  <Button icon="refresh" variant="ghost" size="sm" hint="Reset zoom" onPress={() => sync.reset()} />
                </View>
                <TimeSeriesChart testID="promql-chart" data={chart()!.data} series={chart()!.series} sync={sync} style={{ flex: 1 }} />
              </View>
            ) : running() ? (
              <Loading label="Querying…" />
            ) : result() ? (
              <EmptyState icon="metrics" title="No data in this range" hint="Try a longer time range, or check the metric's labels." />
            ) : (
              <EmptyState icon="metrics" title="Pick a metric or write PromQL" hint="GreptimeDB runs PromQL over any table: one with several fields takes {__field__=&quot;name&quot;}." testID="metrics-empty" />
            )}
          </Card>
          {statsRows().length ? (
            <Card style={{ height: Math.min(48 + statsRows().length * 28, 220) }} padded={false}>
              <DataTable
                testID="series-table"
                accessibilityLabel="Series"
                columns={[
                  { key: "series", title: "Series", width: 240, grow: 1 },
                  { key: "last", title: "Last", width: 96, align: "end" },
                  { key: "min", title: "Min", width: 96, align: "end" },
                  { key: "max", title: "Max", width: 96, align: "end" },
                  { key: "mean", title: "Mean", width: 96, align: "end" },
                ]}
                data={statsRows()}
                rowHeight={28}
                fontSize={12}
                fontFamily="monospace"
                classes={{ header: "bg-muted" }}
                style={{ flex: 1 }}
              />
            </Card>
          ) : null}
        </View>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

/** A label of the metric: pressing it lists its values; picking one adds `label="value"` to the query. */
function LabelChip(props: { label: string; metric: string; range: string; onPick: (v: string) => void }) {
  const values = signal<string[] | null>(null);
  {
    const end = Math.floor(Date.now() / 1000);
    promLabelValues(connection(), props.label, props.metric, end - rangeSeconds(props.range), end)
      .then((v) => values.set(v.slice(0, 200)))
      .catch(() => values.set([]));
  }
  return (
    <MenuButton
      accessibilityLabel={`Values of ${props.label}`}
      items={(values() ?? []).map((v) => ({ id: v, label: v }))}
      onSelect={(e) => props.onPick(e.id)}
    >
      <View
        class="flex-row items-center rounded-full border border-border bg-background px-2.5 hover:bg-accent"
        style={{ gap: 4, height: 24 }}
        testID={`label-chip-${props.label}`}
      >
        <Icon name="key" size={12} color="warning" />
        <Text class="font-mono text-xs text-foreground">{props.label}</Text>
        <Icon name="chevronDown" size={11} />
      </View>
    </MenuButton>
  );
}
