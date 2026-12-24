import { AnimatedValue, Clipboard, cleanup, computed, effect, Picker, Scroll, signal, Text, untracked, View, type PanEvent, type ScrollRef, type ViewRef } from "nsh";
import process from "process";
import { PopMenu } from "../../ui/PopMenu";
import { Editor, type EditorRef } from "nsh/base";
import { createChartSync } from "nsh-o11y";
import { ALL, BUILDER_TEMPLATE, dashboardToHcl, PANEL_TEMPLATES, PANEL_TYPES, parseDashboard, variableSql, type Dashboard, type Panel, type PanelType, type QueryContext, type Row, type Variable } from "../../lib/dashboard";
import { draggedSize, dropAt, movedRows, movePanel, place, rectsOf, removePanel, resizedRows, resizePanel, stepDrop, type Drop, type Place, type Rect } from "../../lib/layoutEdit";
import { importGrafana } from "../../lib/grafana";
import { PRESETS } from "../../lib/presets";
import { describe, errorMessage, promLabelValues, sqlRows } from "../../lib/greptime";
import { formatAgo } from "../../lib/results";
import { toast } from "../../state/app";
import { connection, dbVersion } from "../../state/connection";
import { createFolder, currentFolder, dashboardMode as mode, folders, dashboards, deleteDashboard, saveDashboard, summary } from "../../state/dashboards";
import { confirmDanger } from "../../ui/confirm";
import { Icon } from "../../ui/icons";
import { Button, Dropdown, EmptyState, Segmented, TextArea, TextField } from "../../ui/kit";
import { REFRESH, rangeSeconds, RefreshPicker, TimeRangePicker } from "../../ui/TimeRange";
import { stepFor } from "../MetricsPage";
import { PanelView } from "./panels";
import { compactWorkspace, phoneLayout } from "../../ui/layout";

const NEW_DASHBOARD = `dashboard "new-dashboard" {
  title      = "New dashboard"
  time_range = "1h"

  panel "requests" {
    title  = "Requests / s"
    type   = "timeseries"
    width  = 24
    height = 8
    unit   = "reqps"
    promql = "sum(rate(http_requests_total[$__rate_interval]))"
  }
}
`;

/** "label_values(metric, label)" or "label_values(label)". */
function labelValuesArgs(q: string): { metric: string; label: string } | null {
  const m = /^\s*label_values\(\s*(?:([^,()]+(?:\{[^}]*\})?)\s*,\s*)?([\w]+)\s*\)\s*$/.exec(q);
  return m ? { metric: m[1]?.trim() || `{${m[2]}=~".+"}`, label: m[2] } : null;
}

async function variableChoices(v: Variable, from: number, to: number): Promise<string[]> {
  if (v.values) return v.values;
  const q = variableSql(v, connection().database);
  if (q) return (await sqlRows(connection(), q)).map((r) => String(Object.values(r)[0] ?? "")).filter(Boolean);
  const args = v.promql ? labelValuesArgs(v.promql) : null;
  if (args) return promLabelValues(connection(), args.label, args.metric, Math.floor(from / 1000), Math.ceil(to / 1000));
  return [];
}

function MultiVariable(props: { variable: Variable; choices: string[]; value: string | string[]; onChange: (v: string | string[]) => void }) {
  const selected = () => Array.isArray(props.value) ? props.value : [];
  const items = () => [
    ...(props.variable.all ? [{ id: ALL, label: "All", checked: props.value === ALL }] : []),
    ...props.choices.map((id) => ({ id, label: id, checked: selected().includes(id), disabled: selected().length === 1 && selected()[0] === id })),
  ];
  function toggle(id: string) {
    if (id === ALL) return props.onChange(ALL);
    props.onChange(selected().includes(id) ? selected().filter((s) => s !== id) : [...selected(), id]);
  }
  return <PopMenu items={items()} testID={`var-${props.variable.name}`} accessibilityLabel={props.variable.label ?? props.variable.name} onSelect={(e) => toggle(e.id)}>
    <View class="flex-row items-center rounded-md border border-input px-2" style={{ gap: 6, height: 32, maxWidth: 180 }}>
      <Text class="text-sm text-foreground" style={{ flexShrink: 1, numberOfLines: 1 }}>{props.value === ALL ? "All" : selected().join(", ") || "Select values"}</Text>
      <Icon name="chevronDown" size={12} />
    </View>
  </PopMenu>;
}

/** What a panel dragged, resized or removed on the drawn dashboard does; without `remove`, the dashboard is being read, and the handles show under the pointer. */
export interface LayoutEditing {
  move(id: string, to: Drop): void;
  resize(id: string, width: number, height: number): void;
  remove?(id: string): void;
}

/** By what a panel is held: its header moves it, an edge or the corner resizes it. */
type Hold = "move" | "right" | "bottom" | "corner";
const EDGES = [
  { hold: "right", cursor: "ew-resize", style: { top: 40, right: 0, bottom: 16, width: 8 } },
  { hold: "bottom", cursor: "ns-resize", style: { left: 12, right: 16, bottom: 0, height: 8 } },
] as const;
/** The panels that give way slide to their place, and the one let go of to its own. */
const GLIDE = { type: "easeOut", duration: 180 } as const;
const GLIDE_BACK = { duration: 180, easing: "easeOut" } as const;
/** The space under the last row. */
const BOTTOM = 16;
// A finger on a header scrolls the page; dragging panels while reading takes a pointer.
const POINTER = !["ios", "android"].includes(process.platform);

/** A view whose place on screen can be read (NSH's view ref). */
interface Measurable {
  measure(): Promise<{ bounds: { size: { width: number; height: number } }; pagePosition: { x: number; y: number } } | null>;
}

/**
 * A view's place on screen, or null when it can't be read within `ms`. On the macOS host a `measure()` can
 * stay pending for good (seen while a panel redraws during a drop); without the limit the drop never ends
 * and the panel stays lifted.
 */
const rectOf = async (v: Measurable | undefined, ms = 500): Promise<Rect | null> => {
  if (!v) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)));
  const m = await Promise.race([v.measure().catch(() => null), late]);
  clearTimeout(timer);
  return m ? { x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height } : null;
};

/** A panel's identity for the drawn list: a move or resize keeps the same panel (and its data), a query change makes a new one. */
const panelKey = (p: Panel) => `${p.id}:${JSON.stringify({ ...p, line: 0, endLine: 0, width: 0, height: 0 })}`;

/** A dashboard drawn: its variables and time controls, then its rows of panels; with `edit`, panels drag, resize and go. */
function DashboardView(props: { dashboard: Dashboard; actions?: () => unknown; compact?: boolean; edit?: LayoutEditing }) {
  const range = signal(props.dashboard.timeRange);
  const refresh = signal(props.dashboard.refresh);
  const tick = signal(0);
  const choices = signal<Record<string, string[]>>({});
  const values = signal<QueryContext["vars"]>({});
  let generation = 0;
  cleanup(() => { generation++; });
  const collapsed = signal<Record<string, boolean>>(Object.fromEntries(props.dashboard.rows.map((r) => [r.title, r.collapsed])));
  const sync = createChartSync();

  // The variables' choices, then each one's starting value: again when the variables change, not when
  // a panel moves in the layout editor.
  const variablesKey = computed(() => JSON.stringify(props.dashboard.variables));
  effect(() => {
    variablesKey();
    const d = untracked(() => props.dashboard);
    const request = ++generation;
    connection();
    dbVersion();
    untracked(async () => {
      const to = Date.now();
      const from = to - rangeSeconds(range()) * 1000;
      const c: Record<string, string[]> = {};
      const v: QueryContext["vars"] = {};
      for (const x of d.variables) {
        try {
          c[x.name] = await variableChoices(x, from, to);
        } catch (e) {
          c[x.name] = [];
          toast(`Variable $${x.name}`, "error", errorMessage(e));
        }
        if (request !== generation) return;
        c[x.name] = [...new Set(c[x.name])];
        const previous = values()[x.name] ?? x.default;
        const selected = (Array.isArray(previous) ? previous : [previous]).filter((s): s is string => s !== undefined && c[x.name].includes(s));
        if (x.all && (previous === ALL || Array.isArray(previous) && previous.includes(ALL))) v[x.name] = ALL;
        else if (selected.length) v[x.name] = x.multi ? selected : selected[0];
        else v[x.name] = x.all ? ALL : x.multi ? c[x.name].slice(0, 1) : c[x.name][0] ?? "";
      }
      if (request !== generation) return;
      // Unchanged values keep the query context, so the panels do not load again.
      if (JSON.stringify(c) !== JSON.stringify(choices())) choices.set(c);
      if (JSON.stringify(v) !== JSON.stringify(values())) values.set(v);
    });
  });

  let timer: number | undefined;
  effect(() => {
    const ms = REFRESH.find((r) => r.id === refresh())?.ms ?? 0;
    if (timer !== undefined) clearInterval(timer);
    timer = ms ? setInterval(() => tick.update((n) => n + 1), ms) : undefined;
  });
  cleanup(() => timer !== undefined && clearInterval(timer));

  const ctx = computed<QueryContext | null>(() => {
    tick();
    dbVersion();
    const vals = values();
    // The variables, not the whole dashboard: a layout edit keeps the context, and the panels' data.
    variablesKey();
    if (untracked(() => props.dashboard.variables).some((v) => !(v.name in vals))) return null;
    const seconds = rangeSeconds(range());
    const to = Date.now();
    return { from: to - seconds * 1000, to, step: stepFor(seconds, 240), vars: vals };
  });

  // Where the panels stand: `base` as the dashboard says, `placed` with the drag going on applied.
  const preview = signal<Row[] | null>(null);
  const spanOf = (p: Panel) => (phoneLayout() ? (p.type === "stat" ? 12 : 24) : p.width);
  const isCollapsed = (row: string) => !!collapsed()[row];
  const base = computed(() => place(props.dashboard.rows, isCollapsed, spanOf));
  const placed = computed(() => (preview() ? place(preview()!, isCollapsed, spanOf) : base()));
  const items = computed(() =>
    props.dashboard.rows.flatMap((row) => [
      ...(row.title ? [{ key: `row:${row.title}`, row, panel: null }] : []),
      ...(collapsed()[row.title] ? [] : row.panels.map((panel) => ({ key: panelKey(panel), row, panel }))),
    ]),
  );

  // A drag: the panel follows the pointer, and the others make room where it would land. Letting go writes that.
  let canvas: ViewRef | undefined;
  let scroller: ScrollRef | undefined;
  let scrolled = 0;
  const held = signal<{ id: string; hold: Hold } | null>(null);
  const moving = () => (held()?.hold === "move" ? held()!.id : null);
  const over = signal<string | null>(null);
  const dx = new AnimatedValue(0);
  const dy = new AnimatedValue(0);
  let drag: { ready: Promise<void>; change: Drop | { width: number; height: number } | null; carry: (x: number, y: number) => void } | null = null;

  const begin = (id: string, hold: Hold, origin: { x: number; y: number }) => {
    const from = base();
    const at = from.panels.get(id)!;
    const rows = props.dashboard.rows;
    const startScroll = scrolled;
    let area = null as Rect | null;
    let view = null as Rect | null;
    const show = (change: NonNullable<typeof drag>["change"], next: Row[] | null) => {
      if (JSON.stringify(change) === JSON.stringify(mine.change)) return;
      mine.change = change;
      canvas?.animateLayout(GLIDE);
      preview.set(next);
    };
    const mine: NonNullable<typeof drag> = {
      change: null,
      ready: Promise.all([rectOf(canvas), rectOf(scroller)]).then(([a, v]) => {
        area = a;
        view = v;
      }),
      /** The pointer is (x, y) from where it went down, on screen. */
      carry(x, y) {
        if (!area) return;
        const down = y + scrolled - startScroll;
        if (hold === "move") {
          const { panels, rows: headers } = rectsOf(from, area.width);
          const to = dropAt(panels, headers, id, origin.x - area.x + x, origin.y - area.y + down);
          show(to, to && movedRows(rows, id, to));
        } else {
          const size = draggedSize(at, area.width, hold === "bottom" ? 0 : x, hold === "right" ? 0 : down);
          show(size, resizedRows(rows, id, size));
        }
      },
    };
    drag = mine;
    held.set({ id, hold });
    void (async () => {
      await mine.ready;
      while (drag === mine) {
        const offset = scrolled - startScroll;
        const [x, y] = await Promise.all([dx.getValue(), dy.getValue()]);
        if (drag !== mine) return;
        mine.carry(x, y - offset);
        // Held near the top or the bottom, the dashboard scrolls that way.
        const pointer = origin.y + y - offset;
        const pull = !view ? 0 : pointer < view.y + 40 ? -14 : pointer > view.y + view.height - 40 ? 14 : 0;
        const end = view ? Math.max(0, placed().height + BOTTOM - view.height) : 0;
        const to = Math.max(0, Math.min(end, scrolled + pull));
        if (pull && to !== scrolled) scroller?.scrollTo({ y: to, animated: false });
        // The panel stays under the pointer as the dashboard scrolls below it.
        dy.setOffset(scrolled - startScroll);
        await new Promise((next) => setTimeout(next, 30));
      }
    })();
  };
  const letGo = async (id: string, hold: Hold, e: { cancelled: boolean; translation: { x: number; y: number } }) => {
    const mine = drag;
    if (!mine) return;
    await mine.ready;
    if (drag !== mine) return;
    if (!e.cancelled) mine.carry(e.translation.x, e.translation.y);
    drag = null;
    const change = e.cancelled ? null : mine.change;
    canvas?.animateLayout(GLIDE);
    if (change && "width" in change) props.edit?.resize(id, change.width, change.height);
    else if (change) props.edit?.move(id, change);
    preview.set(null);
    dy.flattenOffset();
    if (hold === "move") await Promise.all([dx.timing(0, GLIDE_BACK), dy.timing(0, GLIDE_BACK)]);
    if (drag) return;
    held.set(null);
    dx.set(0);
    dy.set(0);
  };
  cleanup(() => (drag = null));
  const step = (id: string, dir: -1 | 1) => {
    const to = stepDrop(props.dashboard, id, dir);
    if (to) props.edit?.move(id, to);
  };

  const box = (p: Place) => ({ left: `${(p.col / 24) * 100}%` as const, width: `${(p.span / 24) * 100}%` as const, top: p.y, height: p.height });

  const header = (row: () => Row) => (
    <View
      role="button"
      accessibilityLabel={`Row ${row().title}`}
      accessibilityState={{ expanded: !isCollapsed(row().title) }}
      onPress={() => collapsed.set({ ...collapsed(), [row().title]: !isCollapsed(row().title) })}
      class="flex-row items-center"
      style={{ position: "absolute", left: 0, right: 0, top: (placed().headers.get(row().title)?.y ?? 0) + 4, gap: 6, height: 30, paddingHorizontal: 5 }}
      testID={`row-${row().title}`}
    >
      <Icon name={isCollapsed(row().title) ? "chevronRight" : "chevronDown"} size={14} />
      <Text class="text-sm font-medium text-foreground">{row().title}</Text>
      {isCollapsed(row().title) ? <Text class="text-xs text-muted-foreground">{`${row().panels.length} panels`}</Text> : null}
    </View>
  );

  const frame = (p: () => Panel) => {
    const lifted = () => moving() === p().id;
    const sized = () => held()?.id === p().id && !lifted();
    // The lifted panel stays in its place and is carried from there. The last place stands in for one just gone.
    let last: Place = { row: "", col: 0, span: 24, y: 0, height: 0 };
    const at = computed(() => (last = (lifted() ? base() : placed()).panels.get(p().id) ?? last));
    const editing = () => !!props.edit?.remove;
    const shown = () => editing() || (over() === p().id && !held()) || held()?.id === p().id;
    const name = () => p().title || p().id;
    const grab = (hold: Hold) => ({
      pan: { x: dx, y: dy },
      onPanStart: (e: PanEvent) => begin(p().id, hold, e.origin),
      onPanEnd: (e: PanEvent) => void letGo(p().id, hold, e),
    });
    return (
      <View
        testID={`frame-${p().id}`}
        onMouseEnter={() => over.set(p().id)}
        onMouseLeave={() => over() === p().id && over.set(null)}
        style={{ position: "absolute", padding: 5, ...box(at()), ...(lifted() ? { transform: [{ translateX: dx }, { translateY: dy }], zIndex: 20, opacity: 0.85 } : {}) }}
      >
        <PanelView panel={p()} ctx={ctx} conn={connection} tick={tick} sync={sync} />
        {props.edit ? (
          <View
            testID={`drag-${p().id}`}
            role="button"
            accessibilityLabel={`Move ${name()}`}
            accessibilityHint="Drag to move; Alt+Left and Alt+Right move it one place"
            accessibilityActions={[{ name: "moveEarlier", label: "Move earlier" }, { name: "moveLater", label: "Move later" }]}
            onAccessibilityAction={(e) => step(p().id, e.actionName === "moveEarlier" ? -1 : 1)}
            onKeyDown={(e) => {
              if (!e.modifiers.alt) return;
              if (e.key === "ArrowLeft" || e.key === "ArrowUp") step(p().id, -1);
              if (e.key === "ArrowRight" || e.key === "ArrowDown") step(p().id, 1);
            }}
            {...grab("move")}
            class={`absolute flex-row items-center rounded-t-lg ${editing() ? (lifted() ? "bg-accent" : "hover:bg-accent/70") : ""}`}
            // While reading, the panel's description keeps its place at the right.
            style={{ top: 5, left: 5, right: !editing() && p().description ? 32 : 5, height: 30, paddingHorizontal: 6, gap: 4, justifyContent: "flex-end", cursor: lifted() ? "grabbing" : "grab" }}
          >
            {shown() ? <Icon name="grip" size={14} color="muted-foreground" /> : null}
            {editing() ? <Button icon="x" size="sm" variant="ghost" hint={`Remove ${name()}`} onPress={() => props.edit?.remove?.(p().id)} testID={`remove-${p().id}`} /> : null}
          </View>
        ) : null}
        {props.edit && !phoneLayout() ? (
          <Each of={EDGES}>{(edge) => <View testID={`resize-${edge().hold}-${p().id}`} {...grab(edge().hold)} style={{ position: "absolute", cursor: edge().cursor, ...edge().style }} />}</Each>
        ) : null}
        {props.edit && !phoneLayout() ? (
          <View testID={`resize-${p().id}`} accessibilityLabel={`Resize ${name()}`} {...grab("corner")} style={{ position: "absolute", right: 0, bottom: 0, width: 20, height: 20, cursor: "nwse-resize" }}>
            <View class={`absolute rounded-br-lg border-b-2 border-r-2 ${sized() ? "border-primary" : "border-muted-foreground/50"}`} style={{ right: 7, bottom: 7, width: 10, height: 10, opacity: shown() ? 1 : 0 }} />
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8, paddingHorizontal: 16, paddingVertical: 10 }}>
        {props.compact ? null : (
          <View style={{ flexShrink: 1, minWidth: 120, marginRight: 8 }}>
            <Text class="text-base font-semibold text-foreground" style={{ numberOfLines: 1 }} testID="dashboard-title">
              {props.dashboard.title}
            </Text>
          </View>
        )}
        <Each of={props.dashboard.variables}>
          {(v) => (
            <View class="flex-row items-center" style={{ gap: 6 }}>
              <Text class="font-mono text-xs text-muted-foreground">{v().label ?? `$${v().name}`}</Text>
              {v().multi ? <MultiVariable variable={v()} choices={choices()[v().name] ?? []} value={values()[v().name] ?? []}
                onChange={(selection) => values.set({ ...values(), [v().name]: selection })} /> : <Dropdown
                value={String(values()[v().name] ?? "")}
                items={[...(v().all ? [{ value: ALL, title: "All" }] : []), ...(choices()[v().name] ?? []).map((c) => ({ value: c, title: c }))]}
                onChange={(x) => x !== null && values.set({ ...values(), [v().name]: x })}
                width={150}
                testID={`var-${v().name}`}
              />}
            </View>
          )}
        </Each>
        <View style={{ flex: 1 }} />
        <TimeRangePicker value={range()} onChange={(id) => range.set(id)} testID="dash-range" />
        <RefreshPicker value={refresh()} onChange={(id) => refresh.set(id)} testID="dash-refresh" />
        <Button icon="refresh" variant="ghost" hint="Refresh now" onPress={() => tick.update((n) => n + 1)} testID="dash-reload" />
        {(props.actions?.() as never) ?? null}
      </View>
      <Scroll ref={(r) => (scroller = r)} onScroll={(e) => (scrolled = e.offset.y)} style={{ flex: 1 }} contentStyle={{ paddingHorizontal: 11, paddingBottom: BOTTOM }}>
        <View ref={(r) => (canvas = r)} style={{ height: placed().height }}>
          <Each of={items()} key={(i) => i.key}>
            {(item) => (untracked(() => !item().panel) ? header(() => item().row) : frame(() => item().panel!))}
          </Each>
          {moving() && placed().panels.has(moving()!) ? (
            <View testID="drop-place" style={{ position: "absolute", padding: 5, zIndex: 10, pointerEvents: "none", ...box(placed().panels.get(moving()!)!) }}>
              <View class="rounded-lg border-2 border-dashed border-primary bg-primary/10" style={{ flex: 1 }} />
            </View>
          ) : null}
        </View>
      </Scroll>
    </View>
  );
}

function ListView() {
  const adding = signal(false);
  const name = signal("");
  const add = () => {
    const path = createFolder(name());
    if (!path) return toast("Choose a unique folder name without slashes", "error");
    currentFolder.set(path);
    adding.set(false);
    name.set("");
  };
  const files = computed(() => dashboards().filter((d) => (d.folder ?? "") === currentFolder()).map((d) => ({ ...d, ...summary(d) })));
  const children = computed(() => folders().filter((path) => path.split("/").slice(0, -1).join("/") === currentFolder()));
  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        {currentFolder() ? <Button icon="chevronLeft" hint="Parent folder" onPress={() => currentFolder.set(currentFolder().split("/").slice(0, -1).join("/"))} testID="folder-up" /> : null}
        <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }}>{["Dashboards", currentFolder()].filter(Boolean).join(" / ")}</Text>
        <Button label="New folder" icon="folder" onPress={() => adding.set(!adding())} testID="folder-new" />
        <Button label="Import Grafana" icon="download" onPress={() => mode.set({ kind: "import" })} testID="dash-import" />
        <PopMenu testID="dash-preset" accessibilityLabel="Add a ready-made dashboard" align="end" items={PRESETS.map((p) => ({ id: p.id, label: p.label }))}
          onSelect={(e) => {
            const preset = PRESETS.find((p) => p.id === e.id);
            if (!preset) return;
            // The panels read the attribute columns this database's table has; when it cannot be read, the usual ones.
            void describe(connection(), connection().database, preset.table)
              .then((cols) => cols.map((c) => c.name), () => undefined)
              .then((columns) => mode.set({ kind: "view", key: saveDashboard(null, preset.hcl(columns?.length ? columns : undefined)) }));
          }}>
          <View class="flex-row items-center rounded-md bg-secondary px-3 hover:bg-accent" style={{ height: 32, gap: 6 }}>
            <Icon name="panel" size={16} color="secondary-foreground" />
            <Text class="text-sm text-secondary-foreground">Presets</Text>
          </View>
        </PopMenu>
        <Button label="New" icon="plus" variant="primary" onPress={() => mode.set({ kind: "edit", key: null })} testID="dash-new" />
      </View>
      {adding() ? <View class="flex-row items-center" style={{ gap: 8 }}>
        <TextField value={name()} onChange={(v) => name.set(v)} placeholder="Folder name" onSubmit={add} testID="folder-name" />
        <Button label="Create" onPress={add} testID="folder-create" />
      </View> : null}
      <Scroll style={{ flex: 1 }}>
        <Each of={children()} key={(path) => path}>{(path) =>
          <View role="button" accessibilityLabel={path()} testID={`folder-${path()}`} onPress={() => currentFolder.set(path())} class="flex-row items-center border-b border-border p-3 hover:bg-accent" style={{ gap: 10 }}>
            <Icon name="folder" color="primary" /><Text class="text-sm font-medium text-foreground">{path().split("/").pop()}</Text>
          </View>
        }</Each>
        <Each of={files()} key={(d) => d.key}>{(d) =>
          <View class="flex-row items-center border-b border-border" style={{ gap: 8 }}>
            <View role="button" accessibilityLabel={d().title} onPress={() => mode.set({ kind: "view", key: d().key })}
              class="flex-row items-center p-3 hover:bg-accent" style={{ flex: 1, gap: 10 }} testID={`dash-${d().key}`}>
              <Icon name="file" color={d().ok ? "primary" : "destructive"} />
              <View style={{ flex: 1, gap: 3 }}><Text class="text-sm font-medium text-foreground">{d().title}</Text>
                <Text class="text-xs text-muted-foreground">{[d().description, `${d().panels} panels`, ...d().tags].filter(Boolean).join(" · ")}</Text></View>
              <Text class="text-xs text-muted-foreground">{formatAgo(d().updated)}</Text>
            </View>
            <PopMenu testID={`move-${d().key}`} accessibilityLabel="Move dashboard" items={["", ...folders()].map((path) => ({ id: "/" + path, label: path || "Dashboards", disabled: currentFolder() === path }))}
              onSelect={(e) => saveDashboard(d().key, d().hcl, e.id.slice(1))}>
              <View class="rounded-md p-2 hover:bg-accent"><Icon name="folder" /></View>
            </PopMenu>
          </View>
        }</Each>
        {!files().length && !children().length ? <EmptyState icon="folder" title="Empty folder" hint="Create a dashboard or import Grafana JSON here." /> : null}
      </Scroll>
    </View>
  );
}

function EditView(props: { key_: string | null; notes?: string[] }) {
  const original = props.key_ ? (dashboards().find((d) => d.key === props.key_)?.hcl ?? NEW_DASHBOARD) : NEW_DASHBOARD;
  const text = signal(original);
  const parsed = signal(parseDashboard(original));
  let editor: EditorRef | undefined;
  let debounce: number | undefined;

  const onChange = (v: string) => {
    text.set(v);
    if (debounce !== undefined) clearTimeout(debounce);
    debounce = setTimeout(() => parsed.set(parseDashboard(v)), 600);
  };
  cleanup(() => debounce !== undefined && clearTimeout(debounce));

  const save = () => {
    const r = parseDashboard(text());
    parsed.set(r);
    if (r.errors.length) return toast("Fix the errors before saving", "error", `line ${r.errors[0].line}: ${r.errors[0].message}`);
    const key = saveDashboard(props.key_, text());
    toast("Dashboard saved", "success", r.dashboard!.title);
    mode.set({ kind: "view", key });
  };

  const addPanel = (t: PanelType | "builder") => {
    const all = text();
    const end = all.lastIndexOf("}");
    if (end < 0) return;
    const taken = new Set([...all.matchAll(/panel\s+"([^"]+)"/g)].map((m) => m[1]));
    let n = 1;
    while (taken.has(`${t}_${n}`)) n++;
    const block = (t === "builder" ? BUILDER_TEMPLATE : PANEL_TEMPLATES[t])(`${t}_${n}`)
      .split("\n")
      .map((l) => `  ${l}`)
      .join("\n");
    const next = `${all.slice(0, end).replace(/\s*$/, "")}\n\n${block}\n${all.slice(end)}`;
    text.set(next);
    parsed.set(parseDashboard(next));
    toast(`Added a ${t} panel`, "success", `${t}_${n}, at the end of the dashboard`);
  };

  const goto = (line: number) => {
    if (!editor || line < 1) return;
    editor.setSelections([{ anchor: { line: line - 1, column: 0 }, head: { line: line - 1, column: 0 } }]);
    editor.focus();
  };

  const problems = () => [...parsed().errors.map((e) => ({ ...e, kind: "error" as const })), ...parsed().warnings.map((w) => ({ ...w, kind: "warning" as const }))];

  // Graph: the dashboard drawn, its panels dragged, resized and removed. Code: its HCL. Each edit in the
  // graph is written into the HCL at once, as a text edit that keeps the rest of the file as it was.
  const view = signal<"graph" | "code">("graph");
  const history: string[] = [];
  const undoable = signal(0);
  const showView = (v: "graph" | "code") => {
    if (debounce !== undefined) clearTimeout(debounce);
    parsed.set(parseDashboard(text()));
    view.set(v);
  };
  const changeLayout = (next: string | null, done: string) => {
    if (next === null || next === text()) return;
    history.push(text());
    undoable.set(history.length);
    text.set(next);
    parsed.set(parseDashboard(next));
    toast(done, "success");
  };
  const undo = () => {
    const previous = history.pop();
    undoable.set(history.length);
    if (previous === undefined) return;
    text.set(previous);
    parsed.set(parseDashboard(previous));
  };
  const titleOf = (id: string) => parsed().dashboard?.rows.flatMap((r) => r.panels).find((p) => p.id === id)?.title || id;
  const layout: LayoutEditing = {
    move: (id, to) => changeLayout(movePanel(text(), id, to), `Moved ${titleOf(id)}`),
    resize: (id, width, height) => changeLayout(resizePanel(text(), id, width, height), `${titleOf(id)}: ${Math.min(24, Math.max(2, width))} of 24 columns wide, ${Math.max(2, height)} high`),
    remove: (id) => changeLayout(removePanel(text(), id), `Removed ${titleOf(id)}`),
  };
  const readable = computed(() => !!parsed().dashboard && !parsed().errors.length);
  const gotoLine = (line: number) => {
    if (view() === "code") return goto(line);
    showView("code");
    setTimeout(() => goto(line), 0);
  };

  const toolbar = () => (
    <View class="flex-row flex-wrap items-center border-b border-border" style={{ minHeight: 44, paddingHorizontal: 8, paddingVertical: 4, gap: 4 }}>
      <PopMenu testID="add-panel" accessibilityLabel="Add panel" items={[...PANEL_TYPES.map((t) => ({ id: t, label: `${t[0].toUpperCase()}${t.slice(1)} panel` })), { id: "builder", label: "Builder panel (no SQL)" }]} onSelect={(e) => addPanel(e.id as PanelType | "builder")}>
        <View class="flex-row items-center rounded-md border border-border bg-background px-2.5 hover:bg-accent" style={{ gap: 6, height: 32 }}>
          <Icon name="plus" size={15} />
          <Text class="text-sm text-foreground">Add panel</Text>
          <Icon name="chevronDown" size={12} />
        </View>
      </PopMenu>
      <Segmented<"graph" | "code">
        value={view()}
        options={[
          { value: "graph", label: "Graph", icon: "panel" },
          { value: "code", label: "Code", icon: "code" },
        ]}
        onChange={showView}
        testID="dash-view"
      />
      {view() === "graph" ? (
        <Button icon="history" label={compactWorkspace() ? undefined : "Undo"} variant="ghost" disabled={!undoable()} hint="Undo the last layout change" onPress={undo} testID="dash-undo" />
      ) : null}
      {view() === "code" ? (
        <Button
          icon="format"
          variant="ghost"
          hint="Format (rewrites the HCL; comments are dropped)"
          onPress={() => {
            const r = parseDashboard(text());
            if (r.dashboard && !r.errors.length) onChange(dashboardToHcl(r.dashboard));
          }}
        />
      ) : null}
      <Button icon="copy" variant="ghost" hint="Copy HCL" onPress={() => void Clipboard.writeText(text()).then(() => toast("Copied HCL", "success"))} />
      <View style={{ flex: 1 }} />
      <Button label={compactWorkspace() ? undefined : "Cancel"} icon={compactWorkspace() ? "x" : undefined} accessibilityLabel="Cancel" variant="ghost" onPress={() => mode.set(props.key_ ? { kind: "view", key: props.key_ } : { kind: "list" })} testID="dash-cancel" />
      <Button label="Save" icon="save" variant="primary" onPress={save} testID="dash-save" />
    </View>
  );

  const problemsBar = () => (
    <View class="border-t border-border" style={{ maxHeight: 140 }}>
      {problems().length ? (
        <Scroll style={{ maxHeight: 140 }}>
          <Each of={problems()}>
            {(pr) => (
              <View role="button" accessibilityLabel={pr().message} onPress={() => gotoLine(pr().line)} class="flex-row items-center px-3 py-1 hover:bg-accent" style={{ gap: 8 }} testID={`problem-${pr().kind}`}>
                <Icon name="alert" size={13} color={pr().kind === "error" ? "destructive" : "warning"} />
                <Text class="font-mono text-xs text-muted-foreground" style={{ width: 52 }}>{`line ${pr().line}`}</Text>
                <Text class="text-xs text-foreground" style={{ flex: 1 }}>
                  {pr().message}
                </Text>
              </View>
            )}
          </Each>
        </Scroll>
      ) : (
        <View class="flex-row items-center px-3" style={{ gap: 6, height: 28 }}>
          <Icon name="check" size={13} color="success" />
          <Text class="text-xs text-muted-foreground">No problems</Text>
          {view() === "graph" ? (
            <Text class="text-xs text-muted-foreground" style={{ flex: 1, numberOfLines: 1 }}>
              · Drag a panel's header to move it, its corner to resize it
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );

  const graph = () => (
    <View style={{ flex: 1, minHeight: 0 }}>
      {readable() ? (
        <DashboardView dashboard={parsed().dashboard!} edit={layout} />
      ) : (
        <EmptyState
          icon="alert"
          title="The dashboard shows once its HCL reads"
          hint={parsed().errors[0] ? `line ${parsed().errors[0].line}: ${parsed().errors[0].message}` : undefined}
          action={<Button label="Show the code" icon="code" variant="primary" onPress={() => gotoLine(parsed().errors[0]?.line ?? 1)} testID="dash-show-code" />}
        />
      )}
    </View>
  );

  return (
    <View style={{ flex: 1 }}>
      {toolbar()}
      {props.notes?.length ? (
        <View class="border-b border-border bg-warning/10" style={{ padding: 10, gap: 3 }} testID="import-notes">
          <Text class="text-xs font-medium text-foreground">Imported from Grafana. Not carried over:</Text>
          <Each of={props.notes}>{(n) => <Text class="text-xs text-muted-foreground">{`· ${n()}`}</Text>}</Each>
        </View>
      ) : null}
      {view() === "graph" ? (
        graph()
      ) : (
        <Editor testID="dash-hcl" accessibilityLabel="Dashboard HCL" ref={(r) => (editor = r)} language="hcl" value={text()} onChange={(e) => onChange(e.value)} fontSize={13} softWrap={compactWorkspace()} style={{ flex: 1 }} />
      )}
      {problemsBar()}
    </View>
  );
}

function ImportView() {
  const json = signal("");
  const error = signal<string | null>(null);

  const run = () => {
    try {
      const r = importGrafana(json());
      const hcl = dashboardToHcl(r.dashboard);
      const key = saveDashboard(null, hcl);
      toast(`Imported ${r.panels.converted} panels`, "success", r.panels.skipped ? `${r.panels.skipped} left out` : r.dashboard.title);
      mode.set({ kind: "edit", key, notes: r.notes });
    } catch (e) {
      error.set(errorMessage(e));
    }
  };
  const loadFile = async () => {
    try {
      const [f] = await Picker.pickFiles({ multiple: false, filters: [{ name: "Grafana dashboard", extensions: ["json"] }] });
      if (f?.file) json.set(await f.file.text());
    } catch (e) {
      error.set(errorMessage(e));
    }
  };

  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <View class="flex-row items-center" style={{ gap: 8 }}>
        <Button icon="chevronLeft" variant="ghost" hint="Back" onPress={() => mode.set({ kind: "list" })} />
        <Text class="text-sm text-muted-foreground" style={{ flex: 1 }}>
          Paste a dashboard's JSON (Dashboard settings → JSON Model, or an export). PromQL and SQL panels carry over; the HCL is yours to edit after.
        </Text>
      </View>
      <TextArea value={json()} onChange={(v) => json.set(v)} placeholder='{ "title": "…", "panels": [ … ] }' flex testID="grafana-json" />
      {error() ? (
        <View class="flex-row items-center rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2" style={{ gap: 8 }} testID="error">
          <Icon name="alert" size={15} color="destructive" />
          <Text class="text-xs text-destructive">{error()!}</Text>
        </View>
      ) : null}
      <View class="flex-row items-center" style={{ gap: 8 }}>
        <Button label="Load file…" icon="download" variant="ghost" onPress={() => void loadFile()} />
        <View style={{ flex: 1 }} />
        <Button label="Import" icon="ingest" variant="primary" disabled={!json().trim()} onPress={run} testID="grafana-import" />
      </View>
    </View>
  );
}

/** A saved dashboard. Its panels are dragged and resized right here, each change saved, with Undo while it is open. */
function SavedView(props: { key_: string }) {
  const saved = computed(() => dashboards().find((d) => d.key === props.key_));
  const parsed = computed(() => (saved() ? parseDashboard(saved()!.hcl) : null));
  // Booleans, not the dashboard: each saved layout reads as a new one, and the panels must stay drawn.
  const reads = computed(() => !!parsed()?.dashboard);
  const editable = computed(() => POINTER && !phoneLayout() && !parsed()?.errors.length);
  const history = signal<string[]>([]);
  const write = (hcl: string | null) => {
    if (hcl === null || hcl === saved()!.hcl) return;
    history.update((h) => [...h, saved()!.hcl]);
    saveDashboard(props.key_, hcl);
  };
  const undo = () => {
    const previous = history().at(-1);
    if (previous === undefined) return;
    history.update((h) => h.slice(0, -1));
    saveDashboard(props.key_, previous);
  };
  const layout: LayoutEditing = {
    move: (id, to) => write(movePanel(saved()!.hcl, id, to)),
    resize: (id, width, height) => write(resizePanel(saved()!.hcl, id, width, height)),
  };
  const remove = async () => {
    if (!(await confirmDanger(`Delete ${summary(saved()!).title}?`, "The dashboard is removed from this device. Copy its HCL first to keep it."))) return;
    // The list first: nothing here draws a dashboard that is gone.
    mode.set({ kind: "list" });
    deleteDashboard(props.key_);
  };
  const more = (id: string) => {
    const { hcl } = saved()!;
    if (id === "copy") void Clipboard.writeText(hcl).then(() => toast("Copied HCL", "success"));
    if (id === "duplicate") mode.set({ kind: "view", key: saveDashboard(null, hcl.replace(/title\s*=\s*"([^"]*)"/, 'title = "$1 (copy)"')) });
    if (id === "delete") void remove();
  };
  return (
    <View style={{ flex: 1 }}>
      {reads() ? (
        <DashboardView
          dashboard={parsed()!.dashboard!}
          edit={editable() ? layout : undefined}
          actions={() => (
            <View class="flex-row items-center" style={{ gap: 4 }}>
              {history().length ? <Button label="Undo" icon="history" variant="ghost" hint="Undo the last panel moved or resized" onPress={undo} testID="dash-view-undo" /> : null}
              <Button label="Edit" icon="edit" variant="outline" onPress={() => mode.set({ kind: "edit", key: props.key_ })} testID="dash-edit" />
              <PopMenu
                accessibilityLabel="More"
                items={[
                  { id: "copy", label: "Copy HCL" },
                  { id: "duplicate", label: "Duplicate" },
                  { id: "delete", label: "Delete…", destructive: true },
                ]}
                onSelect={(e) => more(e.id)}
              >
                <View class="rounded-md hover:bg-accent" style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}>
                  <Icon name="more" size={16} />
                </View>
              </PopMenu>
              <Button icon="x" variant="ghost" hint="All dashboards" onPress={() => mode.set({ kind: "list" })} testID="dash-close" />
            </View>
          )}
        />
      ) : (
        <EmptyState
          icon="alert"
          title="This dashboard's HCL has errors"
          hint={parsed()?.errors.map((e) => `line ${e.line}: ${e.message}`).join("\n")}
          action={<Button label="Edit HCL" icon="edit" variant="primary" onPress={() => mode.set({ kind: "edit", key: props.key_ })} />}
        />
      )}
    </View>
  );
}

export function DashboardsPage() {
  // Whether it exists, not its text: a layout change is drawn in place, with the panels' data kept.
  const exists = computed(() => {
    const m = mode();
    return m.kind === "view" && dashboards().some((d) => d.key === m.key);
  });
  const body = () => {
    const m = mode();
    if (m.kind === "import") return <ImportView />;
    if (m.kind === "edit") return <EditView key_={m.key} notes={m.notes} />;
    return m.kind === "view" && exists() ? <SavedView key_={m.key} /> : <ListView />;
  };

  return <View style={{ flex: 1 }}>{body()}</View>;
}
