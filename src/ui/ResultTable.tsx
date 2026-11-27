import { Clipboard, computed, signal, Text, View } from "nsh";
import { PopMenu } from "./PopMenu";
import { DataTable } from "nsh/base";
import { isNumericType, timestampScale, toMillis, type ColumnSchema } from "../lib/greptime";
import { columnWidth, exportRows, formatCell, type ExportFormat } from "../lib/results";
import { toast } from "../state/app";
import { Icon } from "./icons";

/** Rows of a result set: sized columns, numbers to the right, NULL muted, sortable, a double press copies a cell. */
export function ResultTable(props: { columns: ColumnSchema[]; rows: unknown[][]; testID?: string; compact?: boolean }) {
  const sort = signal<{ key: string; direction: "ascending" | "descending" } | null>(null);

  const order = computed(() => {
    const s = sort();
    const idx = props.rows.map((_, i) => i);
    if (!s) return idx;
    const c = Number(s.key);
    const col = props.columns[c];
    const scale = col ? timestampScale(col.data_type) : undefined;
    const num = col && (isNumericType(col.data_type) || scale !== undefined);
    const key = (v: unknown) => (v == null ? null : num ? (scale !== undefined ? toMillis(v, scale) : Number(v)) : String(v));
    const dir = s.direction === "ascending" ? 1 : -1;
    return idx.sort((a, b) => {
      const x = key(props.rows[a][c]);
      const y = key(props.rows[b][c]);
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return (x < y ? -1 : 1) * dir;
    });
  });

  const cells = computed(() => order().map((i) => props.columns.map((c, j) => formatCell(props.rows[i][j], c))));
  const nulls = computed(() => {
    const out: { row: number; column: number; class: string }[] = [];
    const o = order();
    for (let r = 0; r < Math.min(o.length, 3000); r++) {
      const row = props.rows[o[r]];
      for (let c = 0; c < props.columns.length; c++) if (row[c] == null) out.push({ row: r, column: c, class: "text-muted-foreground italic" });
    }
    return out;
  });
  const columns = computed(() => {
    const cs = cells();
    return props.columns.map((c, i) => ({
      key: String(i),
      title: c.name,
      width: columnWidth(c, cs, i),
      align: isNumericType(c.data_type) ? ("end" as const) : ("start" as const),
      sortable: true,
      minWidth: 60,
    }));
  });

  return (
    <DataTable
      testID={props.testID ?? "results"}
      accessibilityLabel="Results"
      columns={columns()}
      data={cells()}
      cellClasses={nulls()}
      headerHeight={props.compact ? 30 : 42}
      rowHeight={props.compact ? 26 : 28}
      fontSize={12.5}
      fontFamily="monospace"
      stripe
      cellSelectable
      rowHeader
      sort={sort()}
      onSortChange={(e) => sort.set(e.sort ? { key: e.sort.key, direction: e.sort.direction === "descending" ? "descending" : "ascending" } : null)}
      onDoublePress={(e) => {
        const t = e.target as { kind?: string; row?: number; column?: number };
        if (t.row == null || t.column == null) return;
        const text = cells()[t.row]?.[t.column];
        if (text == null) return;
        void Clipboard.writeText(text).then(() => toast("Copied cell", "success", text.length > 80 ? `${text.slice(0, 80)}…` : text));
      }}
      renderHeaderCell={(h) => {
        const col = props.columns[Number(h.key)];
        return (
          <View style={{ flex: 1, justifyContent: "center", paddingHorizontal: 2, minWidth: 0 }}>
            <Text class="font-mono text-xs font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {col?.name ?? h.title}
            </Text>
            {!props.compact && col ? (
              <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, fontSize: 10 }}>
                {col.data_type}
              </Text>
            ) : null}
          </View>
        );
      }}
      classes={{ header: "bg-muted", headerCell: "border-r border-border", cell: "border-r border-border/60 text-foreground", rowHeader: "text-muted-foreground" }}
      style={{ flex: 1 }}
      empty={
        <View style={{ padding: 16, alignItems: "center" }}>
          <Text class="text-sm text-muted-foreground">No rows</Text>
        </View>
      }
    />
  );
}

/** Copy a result set to the clipboard as CSV, TSV, JSON or a Markdown table. */
export function ExportMenu(props: { columns: ColumnSchema[]; rows: unknown[][]; testID?: string }) {
  return (
    <PopMenu
      testID={props.testID ?? "export"}
      accessibilityLabel="Copy results"
      items={[
        { id: "csv", label: "Copy as CSV" },
        { id: "tsv", label: "Copy as TSV (for spreadsheets)" },
        { id: "json", label: "Copy as JSON" },
        { id: "markdown", label: "Copy as Markdown table" },
      ]}
      onSelect={(e) => {
        const text = exportRows(props.columns, props.rows, e.id as ExportFormat);
        void Clipboard.writeText(text).then((r) =>
          r === "failed" ? toast("Could not copy to the clipboard", "error") : toast(`Copied ${props.rows.length.toLocaleString()} rows as ${e.id.toUpperCase()}`, "success"),
        );
      }}
    >
      <View class="flex-row items-center rounded-md border border-border bg-background px-2 hover:bg-accent" style={{ gap: 5, height: 26 }}>
        <Icon name="copy" size={14} />
        <Text class="text-xs text-foreground">Copy</Text>
        <Icon name="chevronDown" size={12} />
      </View>
    </PopMenu>
  );
}
