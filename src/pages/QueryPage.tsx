import { computed, effect, keymap, signal, Text, untracked, View } from "nsh";
import { DataTable, Editor } from "nsh/base";
import { TimeSeriesChart } from "nsh-o11y";
import { connection } from "../config";
import { sql, type SqlOutput, type SqlResult } from "../greptime";
import { querySql, runRequest, saveQuery } from "../nav";
import { chartFromRecords, formatCell } from "../results";
import { Btn, ErrorBox, Panel, Segment } from "../ui";

/** The last run another page asked for that has run: the page remounts as tabs change. */
let handledRuns = 0;

export function QueryPage() {
  const result = signal<SqlResult | null>(null);
  const error = signal<string | null>(null);
  const running = signal(false);
  const which = signal(0);
  const view = signal<"table" | "chart">("table");
  let runId = 0;

  const run = async () => {
    const text = querySql().trim();
    if (!text || running()) return;
    const id = ++runId;
    saveQuery(text);
    running.set(true);
    error.set(null);
    try {
      const r = await sql(connection(), text);
      if (id !== runId) return;
      result.set(r);
      // Show the last result set, the one a script of statements ends with.
      which.set(Math.max(0, r.outputs.length - 1));
    } catch (e) {
      if (id === runId) error.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (id === runId) running.set(false);
    }
  };

  keymap.bind("mod+enter", () => void run(), { when: "always" });
  // Another page (Tables) asked for its SQL to run here.
  effect(() => {
    const n = runRequest();
    if (n > handledRuns) {
      handledRuns = n;
      untracked(() => void run());
    }
  });

  const output = computed<SqlOutput | null>(() => result()?.outputs[which()] ?? null);
  const chart = computed(() => {
    const o = output();
    return o && o.kind === "records" ? chartFromRecords(o.columns, o.rows) : null;
  });
  const tableRows = computed(() => {
    const o = output();
    if (!o || o.kind !== "records") return [];
    return o.rows.map((row) => o.columns.map((c, i) => formatCell(row[i], c)));
  });

  return (
    <View style={{ flex: 1, gap: 12 }}>
      <Panel style={{ flex: 0, height: 200 }}>
        <Editor
          testID="sql-editor"
          accessibilityLabel="SQL"
          language="sql"
          value={querySql()}
          onChange={(e) => querySql.set(e.value)}
          placeholder="SELECT …"
          style={{ flex: 1 }}
        />
      </Panel>
      <View class="flex-row items-center" style={{ gap: 8 }}>
        <Btn label={running() ? "Running…" : "Run"} primary onPress={() => void run()} disabled={running()} testID="run" />
        <Text class="text-xs text-muted-foreground">{`${keymap.label("mod+enter")} to run`}</Text>
        <View style={{ flex: 1 }} />
        {result() ? (
          <Text class="text-xs text-muted-foreground" testID="exec-time">
            {`${result()!.outputs.length} result${result()!.outputs.length === 1 ? "" : "s"} · ${result()!.executionMs} ms`}
          </Text>
        ) : null}
      </View>
      {error() ? <ErrorBox message={error()!} /> : null}
      {result() && result()!.outputs.length > 1 ? (
        <View class="flex-row flex-wrap" style={{ gap: 4 }}>
          <Each of={result()!.outputs}>
            {(_o, i) => <Segment label={`Result ${i() + 1}`} active={which() === i()} onPress={() => which.set(i())} testID={`result-${i()}`} />}
          </Each>
        </View>
      ) : null}
      <Panel>
        {!output() ? (
          <Text class="text-sm text-muted-foreground">Run a query to see its results</Text>
        ) : output()!.kind === "affected" ? (
          <Text class="text-sm text-foreground" testID="affected">{`${(output() as { affected: number }).affected} rows affected`}</Text>
        ) : (
          <View style={{ flex: 1, gap: 6 }}>
            <View class="flex-row items-center" style={{ gap: 6 }}>
              <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }} testID="row-count">
                {`${tableRows().length.toLocaleString()} ${tableRows().length === 1 ? "row" : "rows"}`}
              </Text>
              <Segment label="Table" active={view() === "table" || !chart()} onPress={() => view.set("table")} testID="view-table" />
              {chart() ? <Segment label="Chart" active={view() === "chart"} onPress={() => view.set("chart")} testID="view-chart" /> : null}
            </View>
            {view() === "chart" && chart() ? (
              <TimeSeriesChart testID="query-chart" data={chart()!.data} series={chart()!.series} style={{ flex: 1 }} />
            ) : (
              <DataTable
                testID="results"
                accessibilityLabel="Results"
                columns={(output() as Extract<SqlOutput, { kind: "records" }>).columns.map((c, i) => ({
                  key: String(i),
                  title: `${c.name}\n${c.data_type}`,
                  width: 160,
                  autoFit: true,
                  maxWidth: 480,
                }))}
                headerHeight={44}
                data={tableRows()}
                stripe
                cellSelectable
                fontSize={13}
                style={{ flex: 1 }}
                empty={<Text class="p-3 text-sm text-muted-foreground">No rows</Text>}
              />
            )}
          </View>
        )}
      </Panel>
    </View>
  );
}
