import { Clipboard, computed, effect, List, signal, Text, untracked, View } from "nsh";
import { DataTable, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { describe, errorMessage, quoteIdent, showCreate, sql, tables, type ColumnInfo, type Records, type TableInfo } from "../lib/greptime";
import { formatNumber } from "../lib/results";
import { openInQuery, openLogs, prefs, toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, EmptyState, ErrorBox, Loading, TabBar, TextField } from "../ui/kit";
import { ExportMenu, ResultTable } from "../ui/ResultTable";

type Tab = "columns" | "data" | "ddl";

const selected = signal<string | null>(null);

export function TablesPage() {
  const list = signal<TableInfo[]>([]);
  const loading = signal(true);
  const filter = signal("");
  const columns = signal<ColumnInfo[]>([]);
  const ddl = signal("");
  const data = signal<Records | null>(null);
  const tab = signal<Tab>("columns");
  const error = signal<string | null>(null);
  const detailLoading = signal(false);

  const loadTables = async () => {
    loading.set(true);
    error.set(null);
    try {
      list.set(await tables(connection(), connection().database));
      if (selected() && !list().some((t) => t.name === selected())) selected.set(null);
      if (selected()) void open(selected()!);
    } catch (e) {
      error.set(errorMessage(e));
      list.set([]);
    } finally {
      loading.set(false);
    }
  };
  const open = async (name: string) => {
    selected.set(name);
    detailLoading.set(true);
    data.set(null);
    ddl.set("");
    try {
      const c = connection();
      columns.set(await describe(c, c.database, name));
      if (tab() !== "columns") await loadTab(tab());
    } catch (e) {
      error.set(errorMessage(e));
      columns.set([]);
    } finally {
      detailLoading.set(false);
    }
  };
  const timeColumn = () => columns().find((c) => c.semantic.toUpperCase() === "TIMESTAMP")?.name;
  const previewSql = () => {
    const ts = timeColumn();
    return `SELECT * FROM ${quoteIdent(selected()!)}${ts ? ` ORDER BY ${quoteIdent(ts)} DESC` : ""} LIMIT ${prefs().previewLimit}`;
  };
  const loadTab = async (t: Tab) => {
    const c = connection();
    const name = selected();
    if (!name) return;
    try {
      if (t === "ddl" && !ddl()) ddl.set(await showCreate(c, c.database, name));
      if (t === "data" && !data()) {
        const r = await sql(c, previewSql());
        data.set((r.outputs.find((o) => o.kind === "records") as Records) ?? null);
      }
    } catch (e) {
      error.set(errorMessage(e));
    }
  };

  effect(() => {
    dbVersion();
    connection();
    untracked(() => void loadTables());
  });

  const shown = computed(() => {
    const f = filter().toLowerCase();
    return f ? list().filter((t) => t.name.toLowerCase().includes(f)) : list();
  });
  const info = computed(() => list().find((t) => t.name === selected()));
  const looksLikeLogs = () => columns().some((c) => /^string$/i.test(c.type) && /message|msg|body|log/i.test(c.name));

  return (
    <ResizablePanelGroup axis="horizontal" style={{ flex: 1 }} handleClass="bg-border w-px hover:bg-primary">
      <ResizablePanel size={300} minSize={220} maxSize={520} fixed>
        <View class="bg-background" style={{ flex: 1, padding: 10, gap: 8 }}>
          <View class="flex-row items-center" style={{ gap: 6 }}>
            <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }}>
              {`Tables in ${connection().database}`}
            </Text>
            <Badge label={String(list().length)} />
            <Button icon="refresh" size="sm" variant="ghost" hint="Reload" onPress={() => void loadTables()} testID="tables-reload" />
          </View>
          <TextField value={filter()} onChange={(v) => filter.set(v)} placeholder="Filter tables" icon="search" testID="table-filter" block />
          {loading() && !list().length ? (
            <Loading />
          ) : !shown().length ? (
            <EmptyState icon="table" title={filter() ? "No matches" : "No tables"} />
          ) : (
            <List each={shown()} keyExtractor={(t) => t.name} style={{ flex: 1 }} testID="table-list">
              {(t) => (
                <View
                  role="button"
                  accessibilityLabel={t().name}
                  accessibilityState={{ selected: selected() === t().name }}
                  onPress={() => void open(t().name)}
                  class={`flex-row items-center rounded-md px-2 ${selected() === t().name ? "bg-accent" : "hover:bg-accent"}`}
                  style={{ gap: 8, paddingVertical: 6 }}
                >
                  <Icon name={t().type === "VIEW" ? "plan" : "table"} size={15} color={selected() === t().name ? "primary" : "muted-foreground"} />
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text class="font-mono text-xs text-foreground" style={{ numberOfLines: 1 }}>
                      {t().name}
                    </Text>
                    <Text class="text-xs text-muted-foreground" style={{ fontSize: 10 }}>
                      {`${t().engine || t().type.toLowerCase()}${t().rows != null ? ` · ~${formatNumber(t().rows!)} rows` : ""}`}
                    </Text>
                  </View>
                </View>
              )}
            </List>
          )}
        </View>
      </ResizablePanel>
      <ResizablePanel minSize={480}>
        <View style={{ flex: 1, padding: 16, gap: 12 }}>
          {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
          {!selected() ? (
            <EmptyState icon="database" title="Select a table" hint="Its columns, a preview of its data and its CREATE statement show here." testID="tables-empty" />
          ) : (
            <Card style={{ flex: 1 }} padded={false}>
              <View class="flex-row items-center" style={{ padding: 14, paddingBottom: 6, gap: 10 }}>
                <View class="rounded-md bg-accent" style={{ width: 34, height: 34, alignItems: "center", justifyContent: "center" }}>
                  <Icon name="table" size={18} color="primary" />
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text class="font-mono text-base font-semibold text-foreground" style={{ numberOfLines: 1 }} testID="table-name">
                    {`${connection().database}.${selected()}`}
                  </Text>
                  <View class="flex-row items-center" style={{ gap: 6 }}>
                    {info()?.engine ? <Badge label={info()!.engine} tone="primary" /> : null}
                    <Badge label={`${columns().length} columns`} />
                    {info()?.rows != null ? <Badge label={`~${formatNumber(info()!.rows!)} rows`} /> : null}
                    {timeColumn() ? <Badge label={`time index: ${timeColumn()}`} mono /> : null}
                  </View>
                </View>
                <Button icon="copy" variant="ghost" hint="Copy name" onPress={() => void Clipboard.writeText(selected()!).then(() => toast("Copied table name", "success"))} />
                {looksLikeLogs() ? <Button label="Logs" icon="logs" variant="outline" onPress={() => openLogs(selected()!, "")} testID="table-logs" /> : null}
                <Button label="Query" icon="query" variant="primary" onPress={() => openInQuery(previewSql())} testID="query-table" />
              </View>
              <View style={{ paddingHorizontal: 14 }}>
                <TabBar
                  value={tab()}
                  tabs={[
                    { value: "columns", label: "Columns", icon: "column" },
                    { value: "data", label: "Data", icon: "table" },
                    { value: "ddl", label: "DDL", icon: "code" },
                  ]}
                  onChange={(t) => {
                    tab.set(t);
                    void loadTab(t);
                  }}
                  testID="table-tab"
                  right={tab() === "data" && data() ? <ExportMenu columns={data()!.columns} rows={data()!.rows} /> : undefined}
                />
              </View>
              <View style={{ flex: 1, minHeight: 0 }}>
                {detailLoading() ? (
                  <Loading />
                ) : tab() === "columns" ? (
                  <DataTable
                    testID="columns"
                    accessibilityLabel="Columns"
                    columns={[
                      { key: "name", title: "Column", width: 240 },
                      { key: "type", title: "Type", width: 210 },
                      { key: "semantic", title: "Semantic type", width: 120 },
                      { key: "key", title: "Key", width: 60 },
                      { key: "nullable", title: "Nullable", width: 80 },
                      { key: "default", title: "Default", width: 160, grow: 1 },
                    ]}
                    data={columns()}
                    rowClasses={columns().map((c) => (c.semantic === "TIMESTAMP" ? "text-chart-5" : c.semantic === "TAG" ? "text-warning" : ""))}
                    rowHeight={30}
                    fontSize={12.5}
                    fontFamily="monospace"
                    classes={{ header: "bg-muted" }}
                    style={{ flex: 1 }}
                  />
                ) : tab() === "data" ? (
                  data() ? <ResultTable columns={data()!.columns} rows={data()!.rows} testID="table-data" /> : <Loading />
                ) : ddl() ? (
                  <View class="bg-muted/40" style={{ flex: 1, padding: 14 }}>
                    <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }} testID="ddl">
                      {ddl()}
                    </Text>
                  </View>
                ) : (
                  <Loading />
                )}
              </View>
            </Card>
          )}
        </View>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
