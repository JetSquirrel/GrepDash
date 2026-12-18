import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Tree } from "nsh/base";
import { allColumns, errorMessage, tables, type TableInfo } from "../../lib/greptime";
import { latest } from "../../lib/latest";
import { connection, dbVersion } from "../../state/connection";
import { Icon } from "../../ui/icons";
import { Button, EmptyState, Loading, TextField } from "../../ui/kit";

interface Col {
  name: string;
  type: string;
  semantic: string;
}

/** The database's tables and their columns: pressing a table previews it, a column inserts its name. */
export function SchemaExplorer(props: { onPreview: (table: string, timeColumn?: string) => void; onInsert: (text: string) => void }) {
  const list = signal<TableInfo[]>([]);
  const cols = signal<Map<string, Col[]>>(new Map());
  const loading = signal(true);
  const error = signal<string | null>(null);
  const filter = signal("");
  const expanded = signal<string[]>([]);

  const begin = latest();
  const load = async () => {
    const current = begin();
    loading.set(true);
    error.set(null);
    try {
      const c = connection();
      const [ts, cs] = await Promise.all([tables(c, c.database), allColumns(c, c.database)]);
      if (!current()) return;
      list.set(ts);
      cols.set(cs);
    } catch (e) {
      if (current()) error.set(errorMessage(e));
    } finally {
      if (current()) loading.set(false);
    }
  };
  effect(() => {
    dbVersion();
    connection();
    untracked(() => void load());
  });

  const items = computed(() => {
    const f = filter().trim().toLowerCase();
    return list()
      .filter((t) => !f || t.name.toLowerCase().includes(f) || (cols().get(t.name) ?? []).some((c) => c.name.toLowerCase().includes(f)))
      .map((t) => ({
        id: `t:${t.name}`,
        label: t.name,
        children: (cols().get(t.name) ?? []).map((c) => ({ id: `c:${t.name}:${c.name}`, label: c.name })),
      }));
  });
  const colOf = (id: string) => {
    const [, table, ...rest] = id.split(":");
    return (cols().get(table) ?? []).find((c) => c.name === rest.join(":"));
  };
  const timeColumn = (table: string) => (cols().get(table) ?? []).find((c) => c.semantic === "TIMESTAMP")?.name;

  return (
    <View style={{ flex: 1, gap: 8, minHeight: 0 }}>
      <View class="flex-row items-center" style={{ gap: 6 }}>
        <TextField value={filter()} onChange={(v) => filter.set(v)} placeholder={list().length ? `Search ${list().length} tables` : "Search tables"} icon="search" testID="schema-filter" />
        <Button icon="refresh" variant="ghost" size="sm" hint="Reload schema" onPress={() => void load()} testID="schema-reload" />
      </View>
      {loading() && !list().length ? (
        <Loading label="Loading schema…" />
      ) : error() ? (
        <EmptyState icon="alert" title="Could not load the schema" hint={error()!} />
      ) : !items().length ? (
        <EmptyState icon="table" title={filter() ? "No matches" : "No tables yet"} hint={filter() ? undefined : "Write data through Ingest, or CREATE TABLE in the editor."} />
      ) : (
        <Tree
          testID="schema-tree"
          accessibilityLabel="Tables"
          items={items()}
          expanded={expanded()}
          onExpandedChange={(e) => expanded.set(e.expanded)}
          onAction={(e) => {
            if (e.id.startsWith("t:")) props.onPreview(e.id.slice(2), timeColumn(e.id.slice(2)));
            else props.onInsert(`"${colOf(e.id)?.name ?? ""}"`);
          }}
          renderItem={(it) => {
            const col = it.folder ? undefined : colOf(it.id);
            const table = it.folder ? list().find((t) => t.name === it.label) : undefined;
            return (
              <View
                class="flex-row items-center rounded hover:bg-accent"
                style={{ gap: 6, height: 26, paddingLeft: 4 + it.depth * 14, paddingRight: 6 }}
                tooltip={undefined}
              >
                {it.folder ? <Icon name={expanded().includes(it.id) ? "chevronDown" : "chevronRight"} size={12} /> : <View style={{ width: 12 }} />}
                <Icon
                  name={it.folder ? "table" : col?.semantic === "TIMESTAMP" ? "clock" : col?.semantic === "TAG" ? "key" : "column"}
                  size={14}
                  color={it.folder ? "primary" : col?.semantic === "TAG" ? "warning" : col?.semantic === "TIMESTAMP" ? "chart-5" : "muted-foreground"}
                />
                <Text class={`text-xs ${it.folder ? "font-medium text-foreground" : "font-mono text-foreground"}`} style={{ flex: 1, numberOfLines: 1 }}>
                  {it.label}
                </Text>
                {col ? (
                  <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 1, fontSize: 10 }}>
                    {col.type}
                  </Text>
                ) : table?.engine === "metric" ? (
                  <Text class="text-xs text-muted-foreground" style={{ fontSize: 10 }}>
                    metric
                  </Text>
                ) : null}
              </View>
            );
          }}
          style={{ flex: 1 }}
        />
      )}
    </View>
  );
}
