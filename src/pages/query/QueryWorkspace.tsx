import { cleanup, computed, effect, host, keymap, List, Scroll, signal, Text, untracked, View } from "nsh";
import { Editor, ResizablePanel, ResizablePanelGroup, type EditorCompletionRequest, type EditorRef } from "nsh/base";
import { TimeSeriesChart } from "nsh-o11y";
import { errorMessage, quoteIdent, sql, type Records, type SqlOutput, type SqlResult } from "../../lib/greptime";
import { chartFromRecords, formatAgo, formatDuration } from "../../lib/results";
import { completeSql } from "../../lib/sqlComplete";
import { dataView, prefs, takeIntent } from "../../state/app";
import { connection } from "../../state/connection";
import { activeTab, activeTabId, addHistory, clearHistory, closeTab, history, newTab, selectTab, setTabSql, tabs } from "../../state/queries";
import { loadSchema, schemaColumns, schemaTables, useSchema } from "../../state/schema";
import { Icon } from "../../ui/icons";
import { Button, EmptyState, ErrorBox, Segmented, Spinner, TabBar } from "../../ui/kit";
import { ExportMenu, ResultTable } from "../../ui/ResultTable";
import { compactWorkspace, WorkspaceSplit } from "../../ui/layout";
import { SchemaExplorer } from "./SchemaExplorer";

type View_ = "table" | "chart" | "plan";

/** The text of the editor's selection, or "" when it is only a caret. */
function selectedText(text: string, sel: { anchor: { line: number; column: number }; head: { line: number; column: number } } | undefined): string {
  if (!sel) return "";
  const lines = text.split("\n");
  const off = (p: { line: number; column: number }) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.column;
  const a = off(sel.anchor);
  const b = off(sel.head);
  return a === b ? "" : text.slice(Math.min(a, b), Math.max(a, b));
}

const positionAt = (text: string, offset: number) => {
  const lines = text.slice(0, offset).split("\n");
  return { line: lines.length - 1, column: lines[lines.length - 1].length };
};

const isPlan = (o: SqlOutput | null) => o?.kind === "records" && o.columns.some((c) => c.name === "plan") && o.columns.length <= 3;

export function QueryWorkspace() {
  const result = signal<SqlResult | null>(null);
  const error = signal<string | null>(null);
  const running = signal(false);
  const which = signal(0);
  const view = signal<View_>("table");
  const side = signal<"schema" | "history">("schema");
  const showSide = signal(false);
  let editor: EditorRef | undefined;
  let controller: AbortController | undefined;
  useSchema();

  const suggest = (e: EditorCompletionRequest) => {
    const text = activeTab().sql;
    const items = completeSql(text, e.offset, { database: connection().database, tables: schemaTables().map((t) => t.name), columns: schemaColumns() });
    // Incomplete, so every key asks again: a word typed to its end closes the list.
    editor?.presentCompletions(
      e.id,
      items.map(({ start, end, ...item }) => ({ ...item, range: { start: positionAt(text, start), end: positionAt(text, end) } })),
      true,
    );
  };

  const run = async (mode: "run" | "explain" | "analyze" = "run", query?: string) => {
    const all = query ?? activeTab().sql;
    if (running() || !all.trim()) return;
    const c = connection();
    const request = new AbortController();
    controller = request;
    running.set(true);
    error.set(null);
    let text = all;
    const started = Date.now();
    try {
      if (query === undefined && editor) {
        const sels = await editor.selections().catch(() => []);
        text = selectedText(all, sels[0]) || all;
      }
      text = text.trim().replace(/;\s*$/, "");
      if (!text || request.signal.aborted) return;
      if (mode !== "run") text = `${mode === "analyze" ? "EXPLAIN ANALYZE" : "EXPLAIN"} ${text}`;
      const r = await sql(c, text, { signal: request.signal });
      result.set(r);
      which.set(Math.max(0, r.outputs.length - 1));
      const last = r.outputs[r.outputs.length - 1] ?? null;
      view.set(isPlan(last) ? "plan" : view() === "plan" ? "table" : view());
      addHistory({ sql: text, at: started, ms: r.executionMs, ok: true, database: c.database });
      if (/^\s*(create|drop|alter)\b/im.test(text)) void loadSchema();
    } catch (e) {
      const msg = errorMessage(e);
      error.set(msg);
      if (msg !== "Cancelled") addHistory({ sql: text, at: started, ok: false, database: c.database });
    } finally {
      running.set(false);
      controller = undefined;
    }
  };
  cleanup(() => controller?.abort());

  effect(() => {
    if (dataView() !== "sql") return;
    // The editor binds Mod+Enter to insert a line below the cursor.
    cleanup(keymap.bind({
      "mod+enter": () => void run(),
      "mod+shift+enter": () => void run("explain"),
      "mod+t": () => newTab(),
    }, { when: "always", overFocused: true }));
  });

  host.on("sql.shortcut", (mode) => {
    if (dataView() === "sql" && (mode === "run" || mode === "explain")) void run(mode);
  });

  // A table opened from elsewhere (Tables page): a new tab with its SQL.
  effect(() => {
    const q = takeIntent("query");
    if (!q) return;
    untracked(() => {
      newTab(q.sql, q.sql.match(/FROM\s+"?([\w.-]+)"?/i)?.[1] ?? undefined);
      if (q.run) void run("run", q.sql);
    });
  });

  const output = computed<SqlOutput | null>(() => result()?.outputs[which()] ?? null);
  const records = computed(() => (output()?.kind === "records" ? (output() as Records) : null));
  const chart = computed(() => {
    const o = records();
    return o && !isPlan(o) ? chartFromRecords(o.columns, o.rows) : null;
  });
  const planText = computed(() => {
    const o = records();
    if (!o || !isPlan(o)) return "";
    const p = o.columns.findIndex((c) => c.name === "plan");
    const label = o.columns.findIndex((c) => c.name === "plan_type" || c.name === "stage");
    return o.rows.map((r) => `${label >= 0 ? `── ${o.columns[label].name} ${r[label]} ──\n` : ""}${String(r[p] ?? "")}`).join("\n");
  });

  const preview = (table: string, ts?: string) => {
    const query = `SELECT *\nFROM ${quoteIdent(table)}${ts ? `\nORDER BY ${quoteIdent(ts)} DESC` : ""}\nLIMIT ${prefs().previewLimit};`;
    newTab(query, table);
    void run("run", query);
  };

  const editorPane = () => (
    <View style={{ flex: 1, minHeight: 0 }}>
      <View class="flex-row items-center border-b border-border bg-muted/40" style={{ height: 36, paddingHorizontal: 6, gap: 2 }}>
        <Scroll horizontal style={{ flex: 1, minWidth: 0, height: 36 }} contentStyle={{ flexDirection: "row", gap: 2 }} scrollbar={false}>
        <Each of={tabs()} key={(t) => t.id}>
          {(t) => (
            <View
              role="tab"
              testID={`qtab-${t().id}`}
              accessibilityLabel={t().title}
              accessibilityState={{ selected: activeTabId() === t().id }}
              onPress={() => selectTab(t().id)}
              class={`flex-row items-center rounded-t-md border-x border-t px-2.5 ${activeTabId() === t().id ? "border-border bg-background" : "border-transparent hover:bg-accent"}`}
              style={{ gap: 6, height: 30, marginTop: 6, maxWidth: 200 }}
            >
              <Text class={`text-xs ${activeTabId() === t().id ? "font-medium text-foreground" : "text-muted-foreground"}`} style={{ numberOfLines: 1, flexShrink: 1, pointerEvents: "none" }}>
                {t().title}
              </Text>
              <View role="button" accessibilityLabel={`Close ${t().title}`} onPress={() => closeTab(t().id)} class="rounded hover:bg-secondary" style={{ padding: 1 }}>
                <Icon name="x" size={12} />
              </View>
            </View>
          )}
        </Each>
        </Scroll>
        <Button icon="plus" variant="ghost" size="sm" hint="New tab (Ctrl+T)" onPress={() => newTab()} testID="new-tab" />
      </View>
      <View class="flex-row items-center border-b border-border" style={{ height: 44, paddingHorizontal: 10, gap: 6 }}>
        {running() ? (
          <Button label="Cancel" icon="stop" variant="danger" onPress={() => controller?.abort()} testID="cancel" />
        ) : (
          <Button label="Run" icon="play" variant="primary" onPress={() => void run()} testID="run" hint="Run (Ctrl+Enter) — runs the selection when there is one" />
        )}
        <Button label="Explain" icon="plan" variant="outline" onPress={() => void run("explain")} disabled={running()} testID="explain" hint="EXPLAIN (Ctrl+Shift+Enter)" />
        <Button icon="chart" variant="ghost" onPress={() => void run("analyze")} disabled={running()} testID="analyze" hint="EXPLAIN ANALYZE: run it and show where the time went" />
        {compactWorkspace() ? <Button icon="panel" variant="ghost" active={showSide()} hint="Schema and history" onPress={() => showSide.update((open) => !open)} testID="query-tools" /> : null}
      </View>
      <Editor
        testID="sql-editor"
        accessibilityLabel="SQL"
        ref={(r) => (editor = r)}
        language="sql"
        value={activeTab().sql}
        onChange={(e) => setTabSql(activeTabId(), e.value)}
        placeholder="SELECT …"
        completion
        completionTriggerCharacters={["."]}
        onCompletionRequest={suggest}
        softWrap={compactWorkspace()}
        fontSize={13}
        style={{ flex: 1 }}
      />
    </View>
  );

  const resultsPane = () => (
    <View style={{ flex: 1, minHeight: 0 }}>
      <TabBar
        value={String(which())}
        tabs={(result()?.outputs ?? []).map((o, i) => ({
          value: String(i),
          label: `Result ${i + 1}`,
          badge: o.kind === "records" ? o.rows.length.toLocaleString() : `${o.affected} affected`,
        }))}
        onChange={(v) => which.set(Number(v))}
        testID="result-tab"
        right={
          <View class="flex-row items-center" style={{ gap: 8, paddingRight: 10 }}>
            {records() && !isPlan(records()) ? (
              <Segmented
                value={view() === "chart" && chart() ? "chart" : "table"}
                options={[{ value: "table", label: "Table", icon: "table" }, ...(chart() ? [{ value: "chart" as const, label: "Chart", icon: "metrics" as const }] : [])]}
                onChange={(v) => view.set(v)}
                testID="view"
                size="sm"
              />
            ) : null}
            {records() && !isPlan(records()) ? <ExportMenu columns={records()!.columns} rows={records()!.rows} /> : null}
          </View>
        }
      />
      <View style={{ flex: 1, minHeight: 0 }}>
        {running() && !result() ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8 }}>
            <Spinner size={20} />
            <Text class="text-xs text-muted-foreground">Running…</Text>
          </View>
        ) : error() ? (
          <View style={{ padding: 12 }}>
            <ErrorBox message={error()!} onDismiss={() => error.set(null)} />
          </View>
        ) : !output() ? (
          <EmptyState icon="query" title="Run a query to see results" hint={`${keymap.label("mod+enter")} runs the editor, or its selection.`} testID="results-empty" />
        ) : output()!.kind === "affected" ? (
          <EmptyState icon="check" title={`${(output() as { affected: number }).affected.toLocaleString()} rows affected`} testID="affected" />
        ) : isPlan(records()) ? (
          <Scroll class="bg-muted/40" style={{ flex: 1 }} contentStyle={{ padding: 12 }}>
            <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }} testID="plan">
              {planText()}
            </Text>
          </Scroll>
        ) : view() === "chart" && chart() ? (
          <View style={{ flex: 1, padding: 12 }}>
            <TimeSeriesChart testID="query-chart" data={chart()!.data} series={chart()!.series} style={{ flex: 1 }} />
          </View>
        ) : (
          <ResultTable columns={records()!.columns} rows={records()!.rows} />
        )}
      </View>
      <View class="flex-row items-center border-t border-border bg-muted/40" style={{ height: 26, paddingHorizontal: 10, gap: 12 }} testID="status-bar">
        {running() ? <Spinner size={11} /> : <Icon name={error() ? "alert" : "check"} size={12} color={error() ? "destructive" : result() ? "success" : "muted-foreground"} />}
        <Text class="text-xs text-muted-foreground" testID="row-count">
          {running()
            ? "Running…"
            : error()
              ? "Failed"
              : records()
                ? `${records()!.rows.length.toLocaleString()} ${records()!.rows.length === 1 ? "row" : "rows"}`
                : result()
                  ? "Done"
                  : "Ready"}
        </Text>
        {result() && !running() ? (
          <Text class="text-xs text-muted-foreground" testID="exec-time">
            {formatDuration(result()!.executionMs)}
          </Text>
        ) : null}
      </View>
    </View>
  );

  const historyPane = () =>
    history().length ? (
      <View style={{ flex: 1, gap: 6, minHeight: 0 }}>
        <View class="flex-row items-center">
          <Text class="text-xs text-muted-foreground" style={{ flex: 1 }}>{`${history().length} recent queries`}</Text>
          <Button label="Clear" size="sm" variant="ghost" onPress={() => clearHistory()} testID="history-clear" />
        </View>
        <List each={history()} keyExtractor={(h) => `${h.at}`} style={{ flex: 1 }} testID="history">
          {(h) => (
            <View
              role="button"
              accessibilityLabel={h().sql}
              onPress={() => setTabSql(activeTabId(), h().sql)}
              class="rounded-md px-2 py-1.5 hover:bg-accent"
              style={{ gap: 3 }}
            >
              <Text class="font-mono text-xs text-foreground" style={{ numberOfLines: 2 }}>
                {h().sql.replace(/\s+/g, " ")}
              </Text>
              <View class="flex-row items-center" style={{ gap: 6 }}>
                <Icon name={h().ok ? "check" : "alert"} size={11} color={h().ok ? "success" : "destructive"} />
                <Text class="text-xs text-muted-foreground" style={{ fontSize: 10 }}>
                  {`${formatAgo(h().at)} · ${h().database}${h().ms != null ? ` · ${formatDuration(h().ms!)}` : ""}`}
                </Text>
              </View>
            </View>
          )}
        </List>
      </View>
    ) : (
      <EmptyState icon="history" title="No queries yet" hint="Queries you run show here." />
    );

  const sidePane = () => (
    <View class="bg-background" style={{ flex: 1, padding: 10, gap: 8 }}>
      <Segmented
        value={side()}
        options={[
          { value: "schema", label: "Schema", icon: "database" },
          { value: "history", label: "History", icon: "history" },
        ]}
        onChange={(v) => side.set(v)}
        testID="side"
      />
      {side() === "schema" ? (
        <SchemaExplorer onPreview={preview} onInsert={(t) => editor?.insert(t)} />
      ) : (
        historyPane()
      )}
    </View>
  );
  const mainPane = () => (
    <ResizablePanelGroup axis="vertical" style={{ flex: 1 }} handleClass="bg-border h-px hover:bg-primary">
      <ResizablePanel size={compactWorkspace() ? 210 : 300} minSize={120}>{editorPane()}</ResizablePanel>
      <ResizablePanel minSize={120}>{resultsPane()}</ResizablePanel>
    </ResizablePanelGroup>
  );

  return (
    <WorkspaceSplit size={250} minSide={200} maxSide={440} minMain={400} side={sidePane()} main={mainPane()} compactSide={showSide()} />
  );
}
