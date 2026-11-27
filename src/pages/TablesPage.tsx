import { List, signal, Text, View } from "nsh";
import { DataTable, Input } from "nsh/base";
import { connection, saveConnection, rememberPassword } from "../config";
import { databases, describe, quoteIdent, tables, type ColumnInfo, type TableInfo } from "../greptime";
import { openInQuery } from "../nav";
import { Btn, ErrorBox, Panel, Segment } from "../ui";

export function TablesPage() {
  const dbs = signal<string[]>([]);
  const list = signal<TableInfo[]>([]);
  const filter = signal("");
  const selected = signal<string | null>(null);
  const columns = signal<ColumnInfo[]>([]);
  const error = signal<string | null>(null);

  const loadTables = async () => {
    error.set(null);
    try {
      list.set(await tables(connection(), connection().database));
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
      list.set([]);
    }
  };
  const open = async (name: string) => {
    selected.set(name);
    try {
      columns.set(await describe(connection(), connection().database, name));
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
      columns.set([]);
    }
  };
  const useDb = async (db: string) => {
    await saveConnection({ ...connection(), database: db }, rememberPassword());
    selected.set(null);
    columns.set([]);
    void loadTables();
  };

  databases(connection())
    .then((d) => dbs.set(d))
    .catch(() => dbs.set([]));
  void loadTables();

  const shown = () => {
    const f = filter().toLowerCase();
    return f ? list().filter((t) => t.name.toLowerCase().includes(f)) : list();
  };
  const timeColumn = () => columns().find((c) => c.semantic.toUpperCase() === "TIMESTAMP")?.name;
  const preview = () => {
    const t = selected()!;
    const ts = timeColumn();
    return `SELECT * FROM ${quoteIdent(t)}${ts ? ` ORDER BY ${quoteIdent(ts)} DESC` : ""} LIMIT 100;`;
  };

  return (
    <View style={{ flex: 1, gap: 12 }}>
      <View class="flex-row flex-wrap items-center" style={{ gap: 4 }}>
        <Text class="text-xs text-muted-foreground" style={{ marginRight: 4 }}>
          Database
        </Text>
        <Each of={dbs()}>
          {(db) => <Segment label={db()} active={connection().database === db()} onPress={() => void useDb(db())} testID={`db-${db()}`} />}
        </Each>
      </View>
      {error() ? <ErrorBox message={error()!} /> : null}
      <View style={{ flex: 1, flexDirection: "row", gap: 12 }}>
        <View class="rounded-xl border border-border bg-card py-2" style={{ width: 280, gap: 6 }}>
          <Text class="px-3 text-sm font-medium text-foreground">{`Tables (${list().length})`}</Text>
          <View style={{ paddingHorizontal: 8 }}>
            <Input
              testID="table-filter"
              accessibilityLabel="Filter tables"
              placeholder="Filter…"
              value={filter()}
              onChange={(e) => filter.set(e.value)}
              autoCapitalize="none"
              autoCorrect={false}
              class="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
            />
          </View>
          <List each={shown()} keyExtractor={(t) => t.name} style={{ flex: 1 }} testID="table-list">
            {(t) => (
              <View
                role="button"
                accessibilityLabel={t().name}
                accessibilityState={{ selected: selected() === t().name }}
                onPress={() => void open(t().name)}
                class={`px-3 py-1.5 ${selected() === t().name ? "bg-accent" : "hover:bg-accent"}`}
              >
                <Text class="font-mono text-xs text-foreground" style={{ numberOfLines: 1 }}>
                  {t().name}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {`${t().type.replace("BASE TABLE", "table").toLowerCase()} · ${t().engine}${t().rows != null ? ` · ~${t().rows!.toLocaleString()} rows` : ""}`}
                </Text>
              </View>
            )}
          </List>
        </View>
        <Panel>
          {selected() ? (
            <View style={{ flex: 1, gap: 8 }}>
              <View class="flex-row items-center" style={{ gap: 8 }}>
                <Text class="font-mono text-sm font-medium text-foreground" style={{ flex: 1 }} testID="table-name">
                  {`${connection().database}.${selected()}`}
                </Text>
                <Btn label="Show create" onPress={() => openInQuery(`SHOW CREATE TABLE ${quoteIdent(selected()!)};`)} testID="show-create" />
                <Btn label="Query" primary onPress={() => openInQuery(preview())} testID="query-table" />
              </View>
              <DataTable
                testID="columns"
                accessibilityLabel="Columns"
                columns={[
                  { key: "name", title: "Column", width: 200, autoFit: true },
                  { key: "type", title: "Type", width: 180, autoFit: true },
                  { key: "semantic", title: "Semantic", width: 100 },
                  { key: "key", title: "Key", width: 60 },
                  { key: "nullable", title: "Null", width: 60 },
                  { key: "default", title: "Default", width: 140, grow: 1 },
                ]}
                data={columns()}
                stripe
                fontSize={13}
                style={{ flex: 1 }}
              />
            </View>
          ) : (
            <Text class="text-sm text-muted-foreground">Select a table to see its columns</Text>
          )}
        </Panel>
      </View>
    </View>
  );
}
