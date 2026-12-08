import { Canvas, cleanup, computed, effect, signal, Text, token, untracked, View } from "nsh";
import { LogView, TimeSeriesChart, formatValue, type ArrayData, type ChartSync, type LogEntry, type SeriesOptions, type Unit } from "nsh-o11y";
import { builderSql } from "../../lib/builder";
import { expandPromql, expandSql, legendName, type Panel, type PanelQuery, type QueryContext } from "../../lib/dashboard";
import { errorMessage, isNumericType, promRange, sql, timestampScale, type Connection, type Records } from "../../lib/greptime";
import { chartFromRecords, formatNumber, seriesLabel } from "../../lib/results";
import { Icon } from "../../ui/icons";
import { Spinner, WithHint } from "../../ui/kit";
import { ResultTable } from "../../ui/ResultTable";
import { guessMapping, toEntries } from "../LogsPage";

/** One line of a chart: its name and its samples (ms, value). */
export interface Series {
  label: string;
  labels: Record<string, string>;
  x: number[];
  y: number[];
}

export interface PanelData {
  series: Series[];
  /** The result set, for tables, bars and logs from SQL. */
  records: Records | null;
}

const MAX_SERIES = 30;

/** Runs one query of a panel over the dashboard's range. */
export async function runPanelQuery(c: Connection, q: PanelQuery, ctx: QueryContext): Promise<PanelData> {
  if (q.promql !== undefined) {
    const result = await promRange(c, expandPromql(q.promql, ctx), Math.floor(ctx.from / 1000), Math.ceil(ctx.to / 1000), ctx.step);
    return {
      records: null,
      series: result.map((s) => ({
        label: legendName(q.legend, s.metric, seriesLabel(s.metric)),
        labels: s.metric,
        x: s.values.map(([t]) => t * 1000),
        y: s.values.map(([, v]) => Number(v)),
      })),
    };
  }
  const r = await sql(c, expandSql(q.builder ? builderSql(q.builder) : (q.sql ?? ""), ctx));
  const records = (r.outputs.find((o) => o.kind === "records") as Records | undefined) ?? null;
  if (!records) return { records: null, series: [] };
  const chart = chartFromRecords(records.columns, records.rows, MAX_SERIES);
  const series: Series[] = chart
    ? chart.series.map((s, i) => {
        // chartFromRecords names a series "host=a, dc=x" (or "col {host=a}"): the labels a legend template reads.
        const labels = Object.fromEntries([...s.label.matchAll(/([\w.]+)=([^,}]*)/g)].map((m) => [m[1], m[2].trim()]));
        const x: number[] = [];
        const y: number[] = [];
        const ys = chart.data.ys[i];
        for (let j = 0; j < chart.data.x.length; j++)
          if (ys[j] === ys[j]) {
            x.push(chart.data.x[j]);
            y.push(ys[j]);
          }
        return { label: legendName(q.legend, labels, s.label), labels, x, y };
      })
    : [];
  return { records, series };
}

export async function loadPanel(c: Connection, p: Panel, ctx: QueryContext): Promise<PanelData> {
  const parts = await Promise.all(p.queries.map((q) => runPanelQuery(c, q, ctx)));
  return { series: parts.flatMap((x) => x.series).slice(0, MAX_SERIES), records: parts.find((x) => x.records)?.records ?? null };
}

/** All series on one time axis: the union of their times, NaN where a series has no sample. */
export function mergeSeries(series: Series[]): ArrayData {
  const times = [...new Set(series.flatMap((s) => s.x))].sort((a, b) => a - b);
  const at = new Map(times.map((t, i) => [t, i]));
  return {
    x: Float64Array.from(times),
    ys: series.map((s) => {
      const y = new Float64Array(times.length).fill(NaN);
      s.x.forEach((t, i) => (y[at.get(t)!] = s.y[i]));
      return y;
    }),
  };
}

const lastFinite = (ys: number[]) => {
  for (let i = ys.length - 1; i >= 0; i--) if (Number.isFinite(ys[i])) return ys[i];
  return NaN;
};

/** The one number a stat shows: the newest value of the first series, else the first number in the rows. */
export function statValue(d: PanelData): number {
  if (d.series.length) return lastFinite(d.series[0].y);
  const r = d.records;
  if (!r || !r.rows.length) return NaN;
  const col = r.columns.findIndex((c) => isNumericType(c.data_type));
  return col < 0 ? Number(r.rows[0][0]) : Number(r.rows[0][col]);
}

/** Bars: the newest value of each series, else category / value pairs from the rows. */
export function barValues(d: PanelData): { label: string; value: number }[] {
  if (d.series.length) return d.series.map((s) => ({ label: s.label, value: lastFinite(s.y) }));
  const r = d.records;
  if (!r) return [];
  const label = r.columns.findIndex((c) => c.data_type === "String");
  const value = r.columns.findIndex((c) => isNumericType(c.data_type));
  if (value < 0) return [];
  return r.rows.slice(0, 50).map((row) => ({ label: label >= 0 ? String(row[label]) : "", value: Number(row[value]) }));
}

export const unitOf = (u?: string): Unit => (u ?? "short") as Unit;

export function formatStat(v: number, p: Panel): string {
  if (!Number.isFinite(v)) return "–";
  if (p.decimals !== undefined && (!p.unit || p.unit === "short" || p.unit === "none")) return v.toFixed(p.decimals);
  if (p.decimals !== undefined && p.unit === "percent") return `${v.toFixed(p.decimals)}%`;
  return p.unit ? formatValue(v, unitOf(p.unit)) : formatNumber(Math.round(v * 100) / 100);
}

/** The color of the highest threshold the value reached. */
export function thresholdColor(v: number, p: Panel): string | null {
  let c: string | null = null;
  for (const t of [...p.thresholds].sort((a, b) => a.value - b.value)) if (v >= t.value) c = t.color;
  return c;
}

function Sparkline(props: { series: Series; color: string }) {
  return (
    <Canvas
      accessible={false}
      style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: "45%", opacity: 0.5 }}
      draw={(cx, s) => {
        const { x, y } = props.series;
        const pts = y.map((v, i) => [x[i], v]).filter(([, v]) => Number.isFinite(v));
        if (pts.length < 2) return;
        const x0 = pts[0][0];
        const x1 = pts[pts.length - 1][0];
        let lo = Infinity;
        let hi = -Infinity;
        for (const [, v] of pts) {
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
        const sx = (t: number) => ((t - x0) / (x1 - x0 || 1)) * s.width;
        const sy = (v: number) => s.height - 2 - ((v - lo) / (hi - lo || 1)) * (s.height - 4);
        cx.beginPath();
        pts.forEach(([t, v], i) => (i ? cx.lineTo(sx(t), sy(v)) : cx.moveTo(sx(t), sy(v))));
        cx.strokeStyle = props.color;
        cx.lineWidth = 1.5;
        cx.stroke();
        cx.lineTo(s.width, s.height);
        cx.lineTo(0, s.height);
        cx.closePath();
        cx.globalAlpha = 0.15;
        cx.fillStyle = props.color;
        cx.fill();
      }}
    />
  );
}

function Bars(props: { values: { label: string; value: number }[]; panel: Panel }) {
  const max = () => Math.max(...props.values.map((v) => v.value).filter(Number.isFinite), 0) || 1;
  return (
    <View style={{ flex: 1, gap: 5, justifyContent: "center" }}>
      <Each of={props.values}>
        {(v) => (
          <View class="flex-row items-center" style={{ gap: 8, height: 18 }}>
            <Text class="text-xs text-muted-foreground" style={{ width: "28%", numberOfLines: 1, textAlign: "right" }}>
              {v().label || "–"}
            </Text>
            <View style={{ flex: 1, height: 12 }}>
              <View class="rounded-sm" style={{ width: `${Math.max(0.5, (Math.max(v().value, 0) / max()) * 100)}%`, height: 12, backgroundColor: thresholdColor(v().value, props.panel) ?? token("chart-1") }} />
            </View>
            <Text class="font-mono text-xs text-foreground" style={{ width: 64, textAlign: "right", numberOfLines: 1 }}>
              {formatStat(v().value, props.panel)}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

/** Rows of a SQL result as log lines, their columns found by name as the Logs page finds them. */
function logEntries(r: Records): LogEntry[] {
  const m = guessMapping(
    r.columns.map((c) => ({ name: c.name, type: c.data_type, key: "", nullable: "", default: "", semantic: timestampScale(c.data_type) !== undefined ? "TIMESTAMP" : "FIELD" })),
  );
  return m ? toEntries(r.columns, r.rows, m).reverse() : [];
}

/** A panel: its title bar, and its data drawn as its type says; it loads again when the context changes. */
export function PanelView(props: { panel: Panel; ctx: () => QueryContext | null; conn: () => Connection; tick: () => number; sync: ChartSync; onEdit?: () => void }) {
  const data = signal<PanelData | null>(null);
  const error = signal<string | null>(null);
  const loading = signal(false);
  let run = 0;
  // What the last load asked for: a panel moved or resized in the layout editor asks for the same again.
  let asked: { ctx: QueryContext; conn: Connection; tick: number; query: string } | null = null;

  effect(() => {
    const ctx = props.ctx();
    const c = props.conn();
    const tick = props.tick();
    const p = props.panel;
    if (!ctx || p.type === "text") return;
    const query = JSON.stringify([p.type, p.queries]);
    if (asked && asked.ctx === ctx && asked.conn === c && asked.tick === tick && asked.query === query) return;
    asked = { ctx, conn: c, tick, query };
    untracked(async () => {
      const id = ++run;
      loading.set(true);
      try {
        const d = await loadPanel(c, p, ctx);
        if (id === run) {
          data.set(d);
          error.set(null);
        }
      } catch (e) {
        if (id === run) error.set(errorMessage(e));
      } finally {
        if (id === run) loading.set(false);
      }
    });
  });
  cleanup(() => (run = -1));

  const p = () => props.panel;
  const stat = computed(() => (data() ? statValue(data()!) : NaN));
  const series = computed<SeriesOptions[]>(() => (data()?.series ?? []).map((s) => ({ label: s.label, width: 1.25, fill: p().stacked ? 0.35 : 0.04 })));

  const body = () => {
    const t = p().type;
    if (t === "text")
      return (
        <Text class="text-sm text-foreground" style={{ userSelect: "text" }}>
          {p().content ?? ""}
        </Text>
      );
    if (error())
      return (
        <View class="flex-row" style={{ gap: 6, alignItems: "flex-start" }} testID={`panel-error-${p().id}`}>
          <Icon name="alert" size={14} color="destructive" />
          <Text class="font-mono text-xs text-destructive" style={{ flex: 1, userSelect: "text" }}>
            {error()!}
          </Text>
        </View>
      );
    if (!data())
      return (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Spinner size={16} />
        </View>
      );
    const d = data()!;
    if (t === "stat") {
      const color = thresholdColor(stat(), p());
      return (
        <View style={{ flex: 1 }}>
          {d.series[0] && d.series[0].y.length > 1 ? <Sparkline series={d.series[0]} color={color ?? token("chart-1")} /> : null}
          <Text class="font-semibold text-foreground" style={{ fontSize: 26, numberOfLines: 1, fontVariant: ["tabular-nums"], color: color ?? undefined }} testID={`stat-${p().id}`}>
            {formatStat(stat(), p())}
          </Text>
        </View>
      );
    }
    if (t === "timeseries") {
      if (!d.series.length) return <Empty />;
      return (
        <TimeSeriesChart
          testID={`chart-${p().id}`}
          data={mergeSeries(d.series)}
          series={series()}
          unit={unitOf(p().unit)}
          yMin={p().min ?? null}
          yMax={p().max ?? null}
          softMin={p().min === undefined ? 0 : undefined}
          thresholds={p().thresholds.map((th) => ({ value: th.value, color: th.color }))}
          legend={d.series.length > 1}
          sync={props.sync}
          style={{ flex: 1 }}
        />
      );
    }
    if (t === "bar") {
      const v = barValues(d);
      return v.length ? <Bars values={v} panel={p()} /> : <Empty />;
    }
    if (t === "logs") {
      const entries = d.records ? logEntries(d.records) : [];
      return entries.length ? <LogView data={entries} toolbar={false} histogram={!!p().histogram} histogramHeight={64} style={{ flex: 1 }} testID={`logs-${p().id}`} /> : <Empty />;
    }
    // table
    if (d.records) return <ResultTable columns={d.records.columns} rows={d.records.rows} compact testID={`table-${p().id}`} />;
    const rows = d.series.map((s) => [s.label, lastFinite(s.y)]);
    return <ResultTable columns={[{ name: "series", data_type: "String" }, { name: "value", data_type: "Float64" }]} rows={rows} compact testID={`table-${p().id}`} />;
  };

  return (
    <View class="rounded-lg border border-border bg-card" style={{ flex: 1, padding: p().type === "stat" ? 12 : 10, gap: 6, overflow: "hidden" }} testID={`panel-${p().id}`}>
      <View class="flex-row items-center" style={{ gap: 6, minHeight: 18 }}>
        <Text class="text-xs font-medium text-muted-foreground" style={{ flex: 1, numberOfLines: 1 }}>
          {p().title}
        </Text>
        {loading() && data() ? <Spinner size={11} /> : null}
        {p().description ? (
          <WithHint hint={p().description!}>
            <Icon name="info" size={12} />
          </WithHint>
        ) : null}
      </View>
      <View style={{ flex: 1, minHeight: 0 }}>{body()}</View>
    </View>
  );
}

function Empty() {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
      <Text class="text-xs text-muted-foreground">No data</Text>
    </View>
  );
}
