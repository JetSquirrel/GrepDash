import { cleanup, computed, keymap, List, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { TimeSeriesChart, createChartSync } from "nsh-o11y";
import { connection } from "../config";
import { metricNames, promRange, type PromSeries } from "../greptime";
import { chartFromMatrix } from "../results";
import { Btn, ErrorBox, Panel, RANGES, RangePicker } from "../ui";

/** The step that gives about `points` samples over the range, rounded to whole seconds. */
export function stepFor(seconds: number, points = 300) {
  return Math.max(1, Math.round(seconds / points));
}

// Kept across tab changes.
const query = signal("");
const range = signal("1h");
const auto = signal(false);

export function MetricsPage() {
  const result = signal<{ series: PromSeries[]; start: number; end: number; step: number } | null>(null);
  const error = signal<string | null>(null);
  const running = signal(false);
  const names = signal<string[]>([]);
  const filter = signal("");
  const sync = createChartSync();

  metricNames(connection())
    .then((n) => names.set(n.sort()))
    .catch(() => names.set([]));

  const run = async () => {
    const q = query().trim();
    if (!q) return;
    const seconds = RANGES.find((r) => r.id === range())!.seconds;
    const end = Math.floor(Date.now() / 1000);
    const start = end - seconds;
    const step = stepFor(seconds);
    running.set(true);
    error.set(null);
    try {
      result.set({ series: await promRange(connection(), q, start, end, step), start, end, step });
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      running.set(false);
    }
  };

  keymap.bind("mod+enter", () => void run(), { when: "always" });
  // Auto refresh every 10 s while on.
  const timer = setInterval(() => auto() && !running() && void run(), 10_000);
  // The page is a component; the interval goes when it does.
  cleanup(() => clearInterval(timer));

  const chart = computed(() => {
    const r = result();
    return r ? chartFromMatrix(r.series, r.start, r.end, r.step) : null;
  });
  const shownNames = computed(() => {
    const f = filter().toLowerCase();
    return (f ? names().filter((n) => n.toLowerCase().includes(f)) : names()).slice(0, 300);
  });

  return (
    <View style={{ flex: 1, flexDirection: "row", gap: 12 }}>
      <View class="rounded-xl border border-border bg-card py-2" style={{ width: 240, gap: 6 }}>
        <Text class="px-3 text-sm font-medium text-foreground">{`Metrics (${names().length})`}</Text>
        <View style={{ paddingHorizontal: 8 }}>
          <Input
            testID="metric-filter"
            accessibilityLabel="Filter metrics"
            placeholder="Filter…"
            value={filter()}
            onChange={(e) => filter.set(e.value)}
            autoCapitalize="none"
            autoCorrect={false}
            class="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
          />
        </View>
        <List each={shownNames()} keyExtractor={(n) => n} style={{ flex: 1 }} testID="metric-list">
          {(name) => (
            <View
              role="button"
              accessibilityLabel={name()}
              onPress={() => {
                query.set(name());
                void run();
              }}
              class={`px-3 py-1 ${query() === name() ? "bg-accent" : "hover:bg-accent"}`}
            >
              <Text class="font-mono text-xs text-foreground" style={{ numberOfLines: 1 }}>
                {name()}
              </Text>
            </View>
          )}
        </List>
      </View>
      <View style={{ flex: 1, gap: 12 }}>
        <View class="flex-row items-center" style={{ gap: 8 }}>
          <View style={{ flex: 1 }}>
            <Input
              testID="promql"
              accessibilityLabel="PromQL"
              placeholder='PromQL, e.g. rate(http_requests_total[1m]) or host_stats{__field__="cpu"}'
              value={query()}
              onChange={(e) => query.set(e.value)}
              onSubmit={() => void run()}
              autoCapitalize="none"
              autoCorrect={false}
              class="rounded-md border border-input bg-background px-2 py-1.5 font-mono text-sm text-foreground"
            />
          </View>
          <RangePicker
            value={range()}
            onChange={(id) => {
              range.set(id);
              void run();
            }}
          />
          <Btn label={auto() ? "Auto 10s ✓" : "Auto 10s"} active={auto()} onPress={() => auto.update((v) => !v)} testID="auto" />
          <Btn label={running() ? "Running…" : "Run"} primary onPress={() => void run()} disabled={running()} testID="run-promql" />
        </View>
        {error() ? <ErrorBox message={error()!} /> : null}
        <Panel>
          {chart() && chart()!.series.length ? (
            <View style={{ flex: 1, gap: 4 }}>
              <Text class="text-xs text-muted-foreground" testID="series-count">
                {`${result()!.series.length} series · step ${result()!.step}s${result()!.series.length > chart()!.series.length ? ` · first ${chart()!.series.length} shown` : ""}`}
              </Text>
              <TimeSeriesChart testID="promql-chart" data={chart()!.data} series={chart()!.series} sync={sync} style={{ flex: 1 }} />
            </View>
          ) : (
            <Text class="text-sm text-muted-foreground">
              {result() ? "No data in this range" : "Pick a metric or type a PromQL query, then Run"}
            </Text>
          )}
        </Panel>
      </View>
    </View>
  );
}
