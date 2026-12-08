import { Clipboard, cleanup, computed, effect, Picker, Scroll, signal, Text, untracked, View } from "nsh";
import { PopMenu } from "../../ui/PopMenu";
import { Editor, type EditorRef } from "nsh/base";
import { createChartSync } from "nsh-o11y";
import { ALL, BUILDER_TEMPLATE, dashboardToHcl, PANEL_TEMPLATES, PANEL_TYPES, parseDashboard, variableSql, type Dashboard, type PanelType, type QueryContext, type Variable } from "../../lib/dashboard";
import { importGrafana } from "../../lib/grafana";
import { errorMessage, promLabelValues, sqlRows } from "../../lib/greptime";
import { formatAgo } from "../../lib/results";
import { toast } from "../../state/app";
import { connection } from "../../state/connection";
import { createFolder, currentFolder, folders, dashboards, deleteDashboard, saveDashboard, summary } from "../../state/dashboards";
import { confirmDanger } from "../../ui/confirm";
import { Icon } from "../../ui/icons";
import { Button, Dropdown, EmptyState, TextArea, TextField } from "../../ui/kit";
import { REFRESH, rangeSeconds, RefreshPicker, TimeRangePicker } from "../../ui/TimeRange";
import { stepFor } from "../MetricsPage";
import { PanelView } from "./panels";
import { compactWorkspace, phoneLayout, WorkspaceSplit } from "../../ui/layout";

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

type Mode = { kind: "list" } | { kind: "view"; key: string } | { kind: "edit"; key: string | null; notes?: string[] } | { kind: "import" };

const mode = signal<Mode>({ kind: "list" });

const UNIT_LINE = 30;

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

/** A dashboard drawn: its variables and time controls, then its rows of panels. */
function DashboardView(props: { dashboard: Dashboard; actions?: () => unknown; compact?: boolean }) {
  const range = signal(props.dashboard.timeRange);
  const refresh = signal(props.dashboard.refresh);
  const tick = signal(0);
  const choices = signal<Record<string, string[]>>({});
  const values = signal<QueryContext["vars"]>({});
  let generation = 0;
  cleanup(() => { generation++; });
  const collapsed = signal<Record<string, boolean>>(Object.fromEntries(props.dashboard.rows.map((r) => [r.title, r.collapsed])));
  const sync = createChartSync();

  // The variables' choices, then each one's starting value.
  effect(() => {
    const d = props.dashboard;
    const request = ++generation;
    connection();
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
      choices.set(c);
      values.set(v);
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
    const vals = values();
    if (props.dashboard.variables.some((v) => !(v.name in vals))) return null;
    const seconds = rangeSeconds(range());
    const to = Date.now();
    return { from: to - seconds * 1000, to, step: stepFor(seconds, 240), vars: vals };
  });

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
      <Scroll style={{ flex: 1 }} contentStyle={{ paddingHorizontal: 11, paddingBottom: 16 }}>
        <Each of={props.dashboard.rows}>
          {(row) => (
            <View>
              {row().title ? (
                <View
                  role="button"
                  accessibilityLabel={`Row ${row().title}`}
                  accessibilityState={{ expanded: !collapsed()[row().title] }}
                  onPress={() => collapsed.set({ ...collapsed(), [row().title]: !collapsed()[row().title] })}
                  class="flex-row items-center"
                  style={{ gap: 6, height: 30, paddingHorizontal: 5, marginTop: 4 }}
                  testID={`row-${row().title}`}
                >
                  <Icon name={collapsed()[row().title] ? "chevronRight" : "chevronDown"} size={14} />
                  <Text class="text-sm font-medium text-foreground">{row().title}</Text>
                  {collapsed()[row().title] ? <Text class="text-xs text-muted-foreground">{`${row().panels.length} panels`}</Text> : null}
                </View>
              ) : null}
              {collapsed()[row().title] ? null : (
                <View class="flex-row flex-wrap">
                  <Each of={row().panels} key={(p) => `${p.id}:${p.line}`}>
                    {(p) => (
                      <View style={{ width: phoneLayout() ? (p().type === "stat" ? "50%" : "100%") : `${(p().width / 24) * 100}%`, height: p().height * UNIT_LINE + 10, padding: 5 }}>
                        <PanelView panel={p()} ctx={ctx} conn={connection} tick={tick} sync={sync} />
                      </View>
                    )}
                  </Each>
                </View>
              )}
            </View>
          )}
        </Each>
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

  const preview = signal(false);
  const source = () => (
    <View style={{ flex: 1 }}>
      <View class="flex-row flex-wrap items-center border-b border-border" style={{ minHeight: 44, paddingHorizontal: 8, paddingVertical: 4, gap: 4 }}>
        <PopMenu testID="add-panel" accessibilityLabel="Add panel" items={[...PANEL_TYPES.map((t) => ({ id: t, label: `${t[0].toUpperCase()}${t.slice(1)} panel` })), { id: "builder", label: "Builder panel (no SQL)" }]} onSelect={(e) => addPanel(e.id as PanelType | "builder")}>
          <View class="flex-row items-center rounded-md border border-border bg-background px-2.5 hover:bg-accent" style={{ gap: 6, height: 32 }}>
            <Icon name="plus" size={15} />
            <Text class="text-sm text-foreground">Add panel</Text>
            <Icon name="chevronDown" size={12} />
          </View>
        </PopMenu>
        <Button
          icon="format"
          variant="ghost"
          hint="Format (rewrites the HCL; comments are dropped)"
          onPress={() => {
            const r = parseDashboard(text());
            if (r.dashboard && !r.errors.length) onChange(dashboardToHcl(r.dashboard));
          }}
        />
        <Button icon="copy" variant="ghost" hint="Copy HCL" onPress={() => void Clipboard.writeText(text()).then(() => toast("Copied HCL", "success"))} />
        <View style={{ flex: 1 }} />
        {compactWorkspace() ? <Button icon="monitor" variant="outline" hint="Preview dashboard" onPress={() => preview.set(true)} testID="dash-preview" /> : null}
        <Button label={compactWorkspace() ? undefined : "Cancel"} icon={compactWorkspace() ? "x" : undefined} accessibilityLabel="Cancel" variant="ghost" onPress={() => mode.set(props.key_ ? { kind: "view", key: props.key_ } : { kind: "list" })} testID="dash-cancel" />
        <Button label="Save" icon="save" variant="primary" onPress={save} testID="dash-save" />
      </View>
      {props.notes?.length ? (
        <View class="border-b border-border bg-warning/10" style={{ padding: 10, gap: 3 }} testID="import-notes">
          <Text class="text-xs font-medium text-foreground">Imported from Grafana. Not carried over:</Text>
          <Each of={props.notes}>{(n) => <Text class="text-xs text-muted-foreground">{`· ${n()}`}</Text>}</Each>
        </View>
      ) : null}
      <Editor testID="dash-hcl" accessibilityLabel="Dashboard HCL" ref={(r) => (editor = r)} language="hcl" value={text()} onChange={(e) => onChange(e.value)} fontSize={13} softWrap={compactWorkspace()} style={{ flex: 1 }} />
      <View class="border-t border-border" style={{ maxHeight: 140 }}>
        {problems().length ? (
          <Scroll style={{ maxHeight: 140 }}>
            <Each of={problems()}>
              {(pr) => (
                <View role="button" accessibilityLabel={pr().message} onPress={() => goto(pr().line)} class="flex-row items-center px-3 py-1 hover:bg-accent" style={{ gap: 8 }} testID={`problem-${pr().kind}`}>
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
          </View>
        )}
      </View>
    </View>
  );
  const rendered = () => (
    <View style={{ flex: 1, minHeight: 0 }}>
      {compactWorkspace() ? <View style={{ alignSelf: "flex-start", padding: 6 }}><Button label="Editor" icon="chevronLeft" variant="ghost" onPress={() => preview.set(false)} testID="dash-preview-back" /></View> : null}
        {parsed().dashboard ? (
          <DashboardView dashboard={parsed().dashboard!} />
        ) : (
          <EmptyState icon="alert" title="The preview shows once the HCL reads" hint={parsed().errors[0] ? `line ${parsed().errors[0].line}: ${parsed().errors[0].message}` : undefined} />
        )}
    </View>
  );

  return (
    <WorkspaceSplit side={source()} main={rendered()} size={520} minSide={350} minMain={390} compactSide={!preview()} compactMain={preview()} />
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

export function DashboardsPage() {
  const viewing = () => {
    const m = mode();
    if (m.kind !== "view") return null;
    const d = dashboards().find((x) => x.key === m.key);
    if (!d) return null;
    const r = parseDashboard(d.hcl);
    return { key: m.key, r };
  };

  const remove = async (key: string) => {
    const s = summary(dashboards().find((d) => d.key === key)!);
    if (!(await confirmDanger(`Delete ${s.title}?`, "The dashboard is removed from this device. Copy its HCL first to keep it."))) return;
    deleteDashboard(key);
    mode.set({ kind: "list" });
  };

  const body = () => {
    const m = mode();
    if (m.kind === "list") return <ListView />;
    if (m.kind === "import") return <ImportView />;
    if (m.kind === "edit") return <EditView key_={m.key} notes={m.notes} />;
    const v = viewing();
    if (!v) return <ListView />;
    if (!v.r.dashboard)
      return (
        <EmptyState
          icon="alert"
          title="This dashboard's HCL has errors"
          hint={v.r.errors.map((e) => `line ${e.line}: ${e.message}`).join("\n")}
          action={<Button label="Edit HCL" icon="edit" variant="primary" onPress={() => mode.set({ kind: "edit", key: v.key })} />}
        />
      );
    const key = v.key;
    return (
      <DashboardView
        dashboard={v.r.dashboard}
        actions={() => (
          <View class="flex-row items-center" style={{ gap: 4 }}>
            <Button label="Edit" icon="edit" variant="outline" onPress={() => mode.set({ kind: "edit", key })} testID="dash-edit" />
            <PopMenu
              accessibilityLabel="More"
              items={[
                { id: "copy", label: "Copy HCL" },
                { id: "duplicate", label: "Duplicate" },
                { id: "delete", label: "Delete…", destructive: true },
              ]}
              onSelect={(e) => {
                const d = dashboards().find((x) => x.key === key)!;
                if (e.id === "copy") void Clipboard.writeText(d.hcl).then(() => toast("Copied HCL", "success"));
                if (e.id === "duplicate") mode.set({ kind: "view", key: saveDashboard(null, d.hcl.replace(/title\s*=\s*"([^"]*)"/, 'title = "$1 (copy)"')) });
                if (e.id === "delete") void remove(key);
              }}
            >
              <View class="rounded-md hover:bg-accent" style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}>
                <Icon name="more" size={16} />
              </View>
            </PopMenu>
            <Button icon="x" variant="ghost" hint="All dashboards" onPress={() => mode.set({ kind: "list" })} testID="dash-close" />
          </View>
        )}
      />
    );
  };

  return <View style={{ flex: 1 }}>{body()}</View>;
}
