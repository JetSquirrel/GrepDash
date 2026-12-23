import { cleanup, computed, effect, openUrl, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { importFieldCorrection } from "../../lib/importJson";
import { allColumns, dryRunPipeline, errorMessage, getPipeline, ingestLogs, savePipeline, sql, tables, type Connection, type Records } from "../../lib/greptime";
import {
  adaptDraft,
  aggregateFlowSql,
  aggregateParts,
  aggregatePreviewSql,
  anomalySql,
  browseSql,
  fieldsThrough,
  findStep,
  insertableModules,
  insertStep,
  moveStep,
  removeStep,
  retentionPlan,
  searchSql,
  ttlOf,
  importBody,
  importPipelineName,
  importPipelineYaml,
  moduleDef,
  parseRecords,
  runImport,
  setRecordField,
  sourceFieldOf,
  TASKS,
  updateStep,
  validateDraft,
  type ConnectionRef,
  type Context,
  type EditResult,
  type Draft,
  type Field,
  type Issue,
  type ModuleKind,
  type TaskId,
} from "../../lib/workflow";
import { ingestWithPipeline, openFlow, openInQuery, openTable, toast } from "../../state/app";
import { confirmDanger } from "../../ui/confirm";
import { activeId, connection, dbVersion, profiles, setDatabase, useProfile } from "../../state/connection";
import { draftFor, drafts, markDraftWritten, putDraft, resetDraft } from "../../state/drafts";
import { deleteShared, markSharedWritten, preparedForThis, putShared, saveShared, settle, sharedDraft, sharedDrafts, useConnectionOf, watchDrafts } from "../../state/sharedDrafts";
import { formatAgo } from "../../lib/results";
import { Icon, type IconName } from "../../ui/icons";
import { Badge, Button, Card, ErrorBox, TextField } from "../../ui/kit";
import { compactWorkspace, WorkspaceSplit } from "../../ui/layout";
import { PopMenu } from "../../ui/PopMenu";
import { ResultTable } from "../../ui/ResultTable";
import { StepSettings } from "./StepSettings";

// Kept across page changes.
/** The task open, with your own draft of it or, by id, one an assistant prepared. */
const openTask = signal<{ task: TaskId; shared?: string } | null>(null);

/** Tables and their columns in the current database: what the table steps choose from. */
const schema = signal<{ connection: Connection; tables: string[]; columns: Map<string, Field[]> } | undefined>(undefined);
const activeSchema = computed(() => {
  const current = schema();
  return current?.connection === connection() ? current : undefined;
});
const tableList = () => activeSchema()?.tables;
const columnMap = () => activeSchema()?.columns;
let schemaRequest = 0;

const ctx: Context = {
  tables: () => tableList(),
  columns: (t) => columnMap()?.get(t),
};

async function loadSchema(c: Connection) {
  const request = ++schemaRequest;
  schema.set(undefined);
  const [ts, cols] = await Promise.allSettled([tables(c, c.database), allColumns(c, c.database)]);
  if (request !== schemaRequest || c !== connection()) return;
  const columns = new Map<string, Field[]>();
  if (cols.status === "fulfilled") for (const [t, cs] of cols.value) columns.set(t, cs.map((x) => ({ name: x.name, type: x.type, semantic: (x.semantic.toUpperCase() || undefined) as Field["semantic"] })));
  schema.set({ connection: c, tables: ts.status === "fulfilled" ? ts.value.map((t) => t.name) : [], columns });
}

/** The connection a draft names: its profile's credentials with the draft's database. */
function connectionOf(d: Draft): Connection {
  const p = profiles().find((x) => x.id === d.connection.profile);
  if (!p) throw new Error("The task's connection profile is no longer available.");
  return { ...p.conn, database: d.connection.database };
}

export function TasksPage() {
  effect(() => {
    dbVersion();
    const c = connection();
    untracked(() => void loadSchema(c));
  });
  // Drafts an assistant prepares or changes show while the page is open.
  cleanup(watchDrafts());
  effect(() => {
    const shared = openTask()?.shared;
    if (shared === undefined || sharedDraft(shared)) return;
    untracked(() => {
      openTask.set(null);
      toast("The draft was deleted", "info");
    });
  });
  const open = computed(() => {
    const o = openTask();
    return o && (o.shared === undefined || sharedDraft(o.shared)) ? o : null;
  });
  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
      {open() ? <TaskView task={open()!.task} shared={open()!.shared} /> : <TaskChooser />}
    </View>
  );
}

/** The tasks assistants prepared, newest first. */
function PreparedDrafts() {
  const remove = async (id: string, title: string) => {
    if (!(await confirmDanger(`Delete this draft of ${title}?`, "The assistant that prepared it can't open it any more. Nothing changes in the database."))) return;
    try {
      await deleteShared(id);
    } catch (e) {
      toast("Could not delete the draft", "error", errorMessage(e));
    }
  };
  const open = (d: Draft) => {
    useConnectionOf(d);
    openTask.set({ task: d.task, shared: d.id });
  };
  return (
    <View style={{ gap: 10 }} testID="prepared-drafts">
      <Text class="text-sm font-semibold text-foreground">Prepared by an assistant</Text>
      <View class="overflow-hidden rounded-lg border border-border bg-card">
        <Each of={sharedDrafts()} key={(s) => s.draft.id}>
          {(s, i) => {
            const d = () => s().draft;
            const task = () => TASKS.find((t) => t.id === d().task)!;
            const about = () => [
              d().lastWrittenRevision === d().revision ? "already written" : "",
              d().connection.database === connection().database ? "" : `database ${d().connection.database}`,
              formatAgo(s().modified),
            ];
            return (
              <View class={`flex-row items-center px-3 hover:bg-accent/40 ${i() ? "border-t border-border" : ""}`} style={{ gap: 8 }}>
                <View role="button" accessibilityLabel={`Open ${task().title}`} onPress={() => open(d())} class="flex-row items-center py-2.5" style={{ flex: 1, minWidth: 0, gap: 10 }} testID={`shared-open-${d().id}`}>
                  <Icon name={task().icon as IconName} size={16} color="primary" />
                  <Text class="text-sm font-medium text-foreground">{task().title}</Text>
                  <Text class="font-mono text-xs text-muted-foreground" style={{ flex: 1, minWidth: 0, numberOfLines: 1, fontSize: 10.5 }}>
                    {compactWorkspace() ? "" : d().steps.map((x) => moduleDef(x.module).summary(x.settings as never)).filter(Boolean).join("  →  ")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">{about().filter(Boolean).join(" · ")}</Text>
                </View>
                <Button icon="trash" size="sm" variant="ghost" hint="Delete this draft" onPress={() => void remove(d().id, task().title)} testID={`shared-delete-${d().id}`} />
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

/** The task cards fill the page's width: three, two or one beside each other. */
const cardLines = () => {
  const n = compactWorkspace() ? 1 : windowSize().width < 1080 ? 2 : 3;
  return Array.from({ length: Math.ceil(TASKS.length / n) }, (_, i) => TASKS.slice(i * n, i * n + n));
};

function TaskChooser() {
  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ padding: compactWorkspace() ? 12 : 24, gap: 16 }}>
      <View style={{ gap: 4 }}>
        <Text class="text-lg font-semibold text-foreground">What do you want to do?</Text>
        <Text class="text-sm text-muted-foreground">Each task opens a working example. Adjust its steps, preview the result, then decide what to write.</Text>
      </View>
      {sharedDrafts().length ? <PreparedDrafts /> : null}
      <View style={{ gap: 10 }}>
        {sharedDrafts().length ? <Text class="text-sm font-semibold text-foreground">Start from an example</Text> : null}
        <View style={{ gap: 12 }}>
          <Each of={cardLines()} key={(line) => line.map((t) => t.id).join()}>
            {(line) => (
              <View class="flex-row" style={{ gap: 12 }}>
                <Each of={line()}>
                  {(t) => (
                    <View
                      role="button"
                      testID={`task-${t().id}`}
                      accessibilityLabel={t().title}
                      onPress={() => openTask.set({ task: t().id })}
                      class="rounded-lg border border-border bg-card p-4 hover:border-primary hover:bg-accent/40"
                      style={{ flex: 1, minWidth: 0, gap: 10 }}
                    >
                      <View class="flex-row items-center" style={{ gap: 10 }}>
                        <View class="rounded-md bg-accent" style={{ width: 34, height: 34, alignItems: "center", justifyContent: "center" }}>
                          <Icon name={t().icon as IconName} size={18} color="primary" />
                        </View>
                        <Text class="text-sm font-semibold text-foreground" style={{ flex: 1 }}>
                          {t().title}
                        </Text>
                        {drafts()[t().id] ? <Badge label="draft" /> : null}
                      </View>
                      <Text class="text-xs text-muted-foreground" style={{ flex: 1 }}>{t().description}</Text>
                      {t().reference ? (
                        <View class="flex-row items-center" style={{ gap: 4 }}>
                          <Icon name="external" size={11} />
                          <Text class="text-xs text-muted-foreground" style={{ flex: 1, numberOfLines: 1, fontSize: 10.5 }}>{`GreptimeDB blog: ${t().reference!.title}`}</Text>
                        </View>
                      ) : null}
                    </View>
                  )}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </View>
    </Scroll>
  );
}

function TaskView(props: { task: TaskId; shared?: string }) {
  const ref = () => ({ profile: activeId(), database: connection().database });
  const shared = props.shared;
  const initial = shared === undefined ? draftFor(props.task, ref()) : sharedDraft(shared)!.draft;
  const entry = () => (shared === undefined ? undefined : sharedDraft(shared));
  // A shared draft runs on the connection in use too; its file keeps the one it was prepared for.
  const draft = computed(() => {
    if (shared === undefined) return drafts()[props.task] ?? initial;
    const d = entry()?.draft ?? initial;
    return { ...d, connection: { ...d.connection, ...ref() } };
  });
  const put = shared === undefined ? putDraft : putShared;
  if (shared !== undefined) cleanup(() => void saveShared(shared));
  const template = TASKS.find((t) => t.id === props.task)!;

  // Your own draft follows the connection in use, and its settings follow the tables once they load. One an
  // assistant prepared is shown as it is: against another database, its columns would be replaced.
  if (shared === undefined) effect(() => {
    const r = ref();
    tableList();
    columnMap();
    untracked(() => {
      const d = draft();
      const moved = d.connection.profile !== r.profile || d.connection.database !== r.database;
      const adapted = adaptDraft(moved ? { ...d, connection: r } : d, ctx);
      if (adapted !== d) putDraft({ ...adapted, revision: d.revision + 1 });
    });
  });

  const selected = signal<{ id: string; module: ModuleKind } | null>({ id: draft().steps[0].id, module: draft().steps[0].module });
  // The assistant can remove the step shown.
  effect(() => {
    const steps = draft().steps;
    untracked(() => {
      if (selected() && !steps.some((s) => s.id === selected()!.id)) selected.set({ id: steps[0].id, module: steps[0].module });
    });
  });
  const through = computed(() => fieldsThrough(draft(), ctx));
  const importRun = computed(() => (props.task === "import-logs" ? runImport(draft()) : null));
  const issues = computed<Issue[]>(() => [...validateDraft(draft(), ctx), ...(importRun()?.issues ?? [])]);
  const change = (stepId: string, patch: object) => put(updateStep(draft(), stepId, patch, ctx));
  const upstreamOf = (id: string) => through()[draft().steps.findIndex((s) => s.id === id)] ?? [];

  // Editing the sequence: a rejected edit leaves the steps as they were and says why.
  const editError = signal<string | null>(null);
  const dragging = signal<string | null>(null);
  const rows = new Map<string, { y: number; height: number }>();
  const apply = (r: EditResult, inserted?: ModuleKind) => {
    if (!r.ok) return editError.set(r.message);
    editError.set(null);
    put(r.draft);
    const added = inserted && r.draft.steps.find((s) => s.module === inserted);
    if (added) selected.set({ id: added.id, module: added.module });
  };
  const move = (id: string, to: number) => apply(moveStep(draft(), id, to, ctx));
  const remove = (id: string) => {
    const r = removeStep(draft(), id, ctx);
    apply(r);
    if (r.ok && selected()?.id === id) selected.set({ id: r.draft.steps[0].id, module: r.draft.steps[0].module });
  };
  /** A drag ends: the step goes where its middle landed among the others. */
  const drop = (id: string, dy: number) => {
    const at = rows.get(id);
    if (!at || Math.abs(dy) < 8) return;
    const middle = at.y + at.height / 2 + dy;
    const to = draft().steps.filter((s) => s.id !== id && (() => {
      const b = rows.get(s.id);
      return !!b && b.y + b.height / 2 < middle;
    })()).length;
    move(id, to);
  };

  const steps = () => (
    <View class="bg-background" style={{ flex: 1, padding: 10, gap: 8 }}>
      <View class="flex-row items-center" style={{ gap: 6 }}>
        <Button icon="chevronLeft" variant="ghost" size="sm" hint="All tasks" onPress={() => openTask.set(null)} testID="tasks-back" />
        <Text class="text-sm font-semibold text-foreground" style={{ flex: 1, numberOfLines: 1 }} testID="task-title">
          {template.title}
        </Text>
        {template.reference ? <Button icon="external" variant="ghost" size="sm" hint={`Read on the GreptimeDB blog: ${template.reference.title}`} onPress={() => void openUrl(template.reference!.url)} testID="task-reference" /> : null}
        {shared !== undefined ? <Badge label="assistant's draft" testID="shared-badge" /> : <Button
          icon="refresh"
          variant="ghost"
          size="sm"
          hint="Start again from the example"
          onPress={() => {
            const d = resetDraft(props.task, ref());
            selected.set({ id: d.steps[0].id, module: d.steps[0].module });
          }}
          testID="task-reset"
        />}
      </View>
      <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
        {`${profiles().find((p) => p.id === draft().connection.profile)?.name ?? "?"} · ${draft().connection.database} · revision ${draft().revision}`}
      </Text>
      {entry() && !preparedForThis(entry()!.draft) ? (
        <View class="flex-row rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5" style={{ gap: 6, alignItems: "flex-start" }} testID="shared-elsewhere">
          <Icon name="alert" size={14} color="warning" />
          <Text class="text-xs text-foreground" style={{ flex: 1 }}>
            {`Prepared for database ${entry()!.draft.connection.database}${entry()!.draft.connection.url ? ` at ${entry()!.draft.connection.url}` : ""}. It runs on the connection in use: ${connection().database} at ${connection().url}.`}
          </Text>
        </View>
      ) : null}
      {entry()?.theirs ? (
        <View class="rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5" style={{ gap: 6 }} testID="shared-conflict">
          <Text class="text-xs text-foreground">The assistant changed this draft while you were editing it. Choose the version to keep.</Text>
          <View class="flex-row" style={{ gap: 6 }}>
            <Button label="Keep mine" size="sm" variant="outline" onPress={() => void settle(shared!, "mine")} testID="shared-mine" />
            <Button label="Take the assistant's" size="sm" variant="outline" onPress={() => void settle(shared!, "theirs")} testID="shared-theirs" />
          </View>
        </View>
      ) : null}
      {editError() ? (
        <View class="flex-row rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5" style={{ gap: 6, alignItems: "flex-start" }} testID="edit-error">
          <Icon name="alert" size={14} color="destructive" />
          <Text class="text-xs text-destructive" style={{ flex: 1 }}>
            {editError()!}
          </Text>
          <Button icon="x" size="sm" variant="ghost" hint="Dismiss" onPress={() => editError.set(null)} />
        </View>
      ) : null}
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: 0, paddingBottom: 8 }} testID="task-steps">
        <Each of={draft().steps} key={(s) => s.id}>
          {(s, i) => {
            const def = () => moduleDef(s().module);
            const count = () => issues().filter((x) => x.step === s().id).length;
            const active = () => selected()?.id === s().id;
            const movable = () => !def().position;
            const inserts = () => insertableModules(draft(), i());
            return (
              <View onLayout={(e) => rows.set(s().id, { y: e.bounds.origin.y, height: e.bounds.size.height })}>
                {i() > 0 ? (
                  <View class="flex-row items-center" style={{ height: 24 }}>
                    <View style={{ width: 40, alignItems: "center", alignSelf: "stretch" }}>
                      <View class="bg-border" style={{ width: 2, flex: 1 }} />
                    </View>
                    {inserts().length ? (
                      <PopMenu
                        testID={`insert-${i()}`}
                        accessibilityLabel={`Insert a step before ${def().title}`}
                        items={inserts().map((m) => ({ id: m.kind, label: m.title }))}
                        onSelect={({ id }) => apply(insertStep(draft(), id as ModuleKind, i(), ctx), id as ModuleKind)}
                      >
                        <View class="flex-row items-center rounded-full border border-dashed border-border px-2 hover:border-primary hover:bg-accent" style={{ gap: 4, height: 20 }}>
                          <Icon name="plus" size={11} />
                          <Text class="text-xs text-muted-foreground" style={{ fontSize: 10.5 }}>Insert</Text>
                        </View>
                      </PopMenu>
                    ) : null}
                  </View>
                ) : null}
                <View
                  role="button"
                  testID={`step-${s().module}`}
                  accessibilityLabel={`${i() + 1}. ${def().title}`}
                  accessibilityHint={movable() ? "Alt+Up and Alt+Down move this step" : undefined}
                  accessibilityState={{ selected: active() }}
                  accessibilityActions={movable() ? [{ name: "moveUp", label: "Move up" }, { name: "moveDown", label: "Move down" }] : undefined}
                  onAccessibilityAction={(e) => (e.actionName === "moveUp" ? move(s().id, i() - 1) : e.actionName === "moveDown" ? move(s().id, i() + 1) : undefined)}
                  onKeyDown={(e) => {
                    if (!movable() || !e.modifiers.alt) return;
                    if (e.key === "ArrowUp") move(s().id, i() - 1);
                    if (e.key === "ArrowDown") move(s().id, i() + 1);
                  }}
                  onPress={() => selected.set({ id: s().id, module: s().module })}
                  class={`flex-row items-center rounded-lg border px-2 py-2 ${dragging() === s().id ? "border-primary bg-accent opacity-70" : active() ? "border-primary bg-accent" : "border-border bg-card hover:bg-accent/50"}`}
                  style={{ gap: 8 }}
                >
                  {movable() ? (
                    <View
                      testID={`drag-${s().module}`}
                      accessibilityLabel={`Drag ${def().title}`}
                      onPanStart={() => dragging.set(s().id)}
                      onPanEnd={(e) => {
                        dragging.set(null);
                        if (!e.cancelled) drop(s().id, e.translation.y);
                      }}
                      style={{ width: 14, alignItems: "center", alignSelf: "stretch", justifyContent: "center" }}
                    >
                      <Icon name="grip" size={14} />
                    </View>
                  ) : (
                    <View style={{ width: 14 }} />
                  )}
                  <View class={`rounded-full ${count() ? "bg-destructive/15" : "bg-muted"}`} style={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}>
                    {count() ? <Icon name="alert" size={13} color="destructive" /> : <Text class="text-xs font-medium text-muted-foreground">{String(i() + 1)}</Text>}
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>
                      {def().title}
                    </Text>
                    <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 1, fontSize: 10.5 }}>
                      {def().summary(s().settings as never)}
                    </Text>
                  </View>
                  {count() ? <Badge label={String(count())} tone="danger" testID={`step-issues-${s().module}`} /> : null}
                  {active() && movable() ? (
                    <View class="flex-row" style={{ gap: 0 }}>
                      <Button icon="chevronUp" size="sm" variant="ghost" hint="Move up (Alt+Up)" onPress={() => move(s().id, i() - 1)} testID={`move-up-${s().module}`} />
                      <Button icon="chevronDown" size="sm" variant="ghost" hint="Move down (Alt+Down)" onPress={() => move(s().id, i() + 1)} testID={`move-down-${s().module}`} />
                    </View>
                  ) : null}
                  {active() && !def().required ? <Button icon="trash" size="sm" variant="ghost" hint="Remove this step" onPress={() => remove(s().id)} testID={`remove-${s().module}`} /> : null}
                </View>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );

  const run = () => {
    switch (props.task) {
      case "import-logs":
        return <ImportRun written={shared === undefined ? markDraftWritten : markSharedWritten} draft={draft} issues={issues} change={change} result={importRun} />;
      case "aggregate":
        return <AggregateRun draft={draft} issues={issues} />;
      case "browse":
        return <BrowseRun draft={draft} issues={issues} />;
      case "anomalies":
        return <AnomalyRun draft={draft} issues={issues} />;
      case "search-logs":
        return <SearchRun draft={draft} issues={issues} />;
      case "retention":
        return <RetentionRun draft={draft} issues={issues} />;
    }
  };

  const main = () => (
    <ResizablePanelGroup axis="vertical" style={{ flex: 1, minWidth: 0 }} handleClass="h-3 bg-transparent">
      <ResizablePanel minSize={160}>
        <View style={{ flex: 1, padding: compactWorkspace() ? 8 : 12, paddingBottom: 0 }}>
          <Card style={{ flex: 1 }} padded={false}>
            {selected() ? (
              <StepSettings step={selected()!} draft={draft} upstream={() => upstreamOf(selected()!.id)} tables={() => tableList() ?? []} issues={issues} change={change} footer={<StepSample step={selected()!} draft={draft} through={through} stages={() => importRun()?.stages} issues={issues} />} />
            ) : null}
          </Card>
        </View>
      </ResizablePanel>
      <ResizablePanel size={340} minSize={200}>
        <View style={{ flex: 1, padding: compactWorkspace() ? 8 : 12, paddingTop: 0 }}>
          <Card style={{ flex: 1, gap: 10 }} testID="task-run">
            {run()}
          </Card>
        </View>
      </ResizablePanel>
    </ResizablePanelGroup>
  );

  return <WorkspaceSplit size={290} minSide={220} maxSide={420} minMain={480} side={steps()} main={main()} compactSideHeight={220} />;
}

// ---------------------------------------------------------------- shared run pieces

interface Preview {
  revision: number;
  columns: Records["columns"];
  rows: unknown[][];
  note: string;
}

function DoneBox(props: { message: string; children?: unknown; testID: string }) {
  return (
    <View class="flex-row flex-wrap items-center rounded-md border border-success/40 bg-success/10 px-3 py-2" style={{ gap: 8 }} testID={props.testID}>
      <Icon name="check" size={16} color="success" />
      <Text class="text-sm text-foreground" style={{ flex: 1, minWidth: 200 }}>
        {props.message}
      </Text>
      {props.children as never}
    </View>
  );
}

function RunHeader(props: { title: string; note: string; actions: unknown }) {
  return (
    <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
      <View style={{ flex: 1, minWidth: 180, gap: 1 }}>
        <Text class="text-sm font-medium text-foreground">{props.title}</Text>
        <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }} testID="run-note">
          {props.note}
        </Text>
      </View>
      {props.actions as never}
    </View>
  );
}

function SqlBlock(props: { sql: string; testID: string }) {
  return (
    <Scroll class="rounded-md border border-border bg-muted/40" style={{ maxHeight: 110 }} contentStyle={{ padding: 8 }}>
      <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }} testID={props.testID}>
        {props.sql}
      </Text>
    </Scroll>
  );
}

const blocking = (issues: Issue[]) => issues.filter((i) => i.record === undefined);

// ---------------------------------------------------------------- Import JSON logs

// A write can outlive its view when the user navigates away mid-request.
const importWriting = signal(false);

function ImportRun(props: { written: (d: Draft) => void; draft: () => Draft; issues: () => Issue[]; change: (stepId: string, patch: object) => void; result: () => ReturnType<typeof runImport> | null }) {
  const preview = signal<(Preview & { draftId: string }) | null>(null);
  const previewing = signal(false);
  const error = signal<string | null>(null);
  const done = signal<{ rows: number; table: string; pipeline: string; destination: ConnectionRef } | null>(null);
  const fixes = signal<Record<string, string>>({});

  const recordIssues = () => props.issues().filter((i) => i.record !== undefined);
  const fresh = () => preview()?.draftId === props.draft().id && preview()?.revision === props.draft().revision;
  const written = () => props.draft().lastWrittenRevision === props.draft().revision;
  const canWrite = () => fresh() && !written() && !previewing() && !importWriting() && props.issues().length === 0;
  const target = () => findStep(props.draft(), "target")?.settings ?? { table: "", pipeline: "" };

  /** The rows mapped locally, until GreptimeDB's dry run replaces them. */
  const localTable = () => {
    const rows = props.result()?.rows ?? [];
    const names = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    return {
      columns: names.map((n) => ({ name: n, data_type: typeof rows.find((r) => r[n] != null)?.[n] === "number" ? "Float64" : "String" })),
      rows: rows.map((r) => names.map((n) => r[n] ?? null)),
    };
  };

  const doPreview = async () => {
    if (previewing() || importWriting()) return;
    const d = props.draft();
    error.set(null);
    if (props.issues().length) return error.set("Fix the problems listed before previewing.");
    previewing.set(true);
    try {
      const r = await dryRunPipeline(connectionOf(d), importPipelineYaml(d), importBody(d), "application/x-ndjson");
      preview.set({ draftId: d.id, revision: d.revision, columns: r.schema.map((c) => ({ name: c.name, data_type: `${c.data_type}${c.column_type ? ` · ${c.column_type}` : ""}` })), rows: r.rows, note: "" });
    } catch (e) {
      error.set(errorMessage(e));
      preview.set(null);
    } finally {
      previewing.set(false);
    }
  };

  const write = async () => {
    if (!canWrite()) return;
    const d = props.draft();
    const t = target();
    const name = importPipelineName(t);
    const table = t.table.trim();
    importWriting.set(true);
    error.set(null);
    try {
      const c = connectionOf(d);
      const yaml = importPipelineYaml(d);
      const existing = await getPipeline(c, name).catch(() => null);
      if (existing?.content !== yaml) await savePipeline(c, name, yaml);
      const rows = await ingestLogs(c, table, name, importBody(d), "application/x-ndjson");
      props.written(d);
      done.set({ rows, table, pipeline: name, destination: d.connection });
      toast("Records written", "success", `${rows} rows to ${table}`);
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      importWriting.set(false);
    }
  };

  const openResult = (open: (result: NonNullable<ReturnType<typeof done>>) => void) => {
    const result = done();
    if (!result) return;
    const { profile, database } = result.destination;
    const selected = profiles().find((p) => p.id === profile);
    if (!selected) {
      toast("The import's connection profile is no longer available", "error");
      return;
    }
    if (activeId() !== profile) useProfile(profile);
    if (selected.conn.database !== database) setDatabase(database);
    open(result);
  };

  const keyOf = (i: Issue) => `${i.step}|${i.record}|${i.field}`;
  const applyFix = (i: Issue) => {
    const d = props.draft();
    const src = findStep(d, "source");
    if (!src || i.record === undefined || !i.field) return;
    const field = sourceFieldOf(d, i.step, i.field);
    const text = fixes()[keyOf(i)] ?? i.value ?? "";
    // A number stays a number when the correction is one (epoch times, counts).
    const original = parseRecords(src.settings.text, src.settings.format).records[i.record]?.[field];
    try {
      const value = importFieldCorrection(original, text);
      props.change(src.id, { text: setRecordField(src.settings.text, src.settings.format, i.record, field, value) });
      fixes.update((f) => {
        const { [keyOf(i)]: _, ...rest } = f;
        return rest;
      });
    } catch (e) {
      error.set(errorMessage(e));
    }
  };

  return (
    <View style={{ flex: 1, gap: 10, minHeight: 0 }}>
      <RunHeader
        title={fresh() ? "Preview from GreptimeDB" : "Mapped rows"}
        note={fresh() ? `Dry run of pipeline ${importPipelineName(target())}: nothing was written.` : "Mapped here as you edit. Preview checks the rows with GreptimeDB's pipeline dry run and writes nothing."}
        actions={
          <View class="flex-row items-center" style={{ gap: 6 }}>
            <Button label="Preview" icon="play" variant="outline" busy={previewing()} disabled={importWriting()} onPress={() => void doPreview()} testID="task-preview" />
            <Button
              label="Write these records"
              icon="ingest"
              variant="primary"
              busy={importWriting()}
              disabled={!canWrite()}
              hint={written() ? "This revision has already been written" : "Available after a preview of the current steps"}
              onPress={() => void write()}
              testID="import-write"
            />
          </View>
        }
      />
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {done() ? (
        <DoneBox message={`Wrote ${done()!.rows} rows to ${done()!.destination.database}.${done()!.table} through pipeline ${done()!.pipeline}.`} testID="import-done">
          <Button label="Write more with this pipeline" icon="ingest" variant="ghost" size="sm" onPress={() => openResult((result) => ingestWithPipeline(result.pipeline))} testID="import-ingest" />
          <Button label="Open target table" icon="table" variant="primary" size="sm" onPress={() => openResult((result) => openTable(result.table))} testID="open-target" />
        </DoneBox>
      ) : null}
      {recordIssues().length ? (
        <Scroll class="rounded-md border border-destructive/40" style={{ maxHeight: 200 }} contentStyle={{ padding: 8, gap: 6 }} testID="record-issues">
          <Text class="text-xs font-medium text-destructive">{`${recordIssues().length} ${recordIssues().length === 1 ? "value needs" : "values need"} attention. Correct them here; the change goes into the records.`}</Text>
          <Each of={recordIssues()} key={keyOf}>
            {(i) => (
              <View class="flex-row flex-wrap items-center" style={{ gap: 8 }} testID={`issue-${i().record}-${i().field}`}>
                <Badge label={`record ${i().record! + 1}`} tone="danger" />
                <Text class="text-xs text-foreground" style={{ flex: 1, minWidth: 200 }}>
                  {i().message}
                </Text>
                <TextField
                  value={fixes()[keyOf(i())] ?? i().value ?? ""}
                  onChange={(v) => fixes.update((f) => ({ ...f, [keyOf(i())]: v }))}
                  onSubmit={() => applyFix(i())}
                  mono
                  width={250}
                  testID={`fix-${i().record}-${i().field}`}
                />
                <Button label="Apply" size="sm" variant="outline" onPress={() => applyFix(i())} testID={`fix-apply-${i().record}-${i().field}`} />
              </View>
            )}
          </Each>
        </Scroll>
      ) : null}
      {blocking(props.issues()).length && !recordIssues().length ? (
        <Text class="text-xs text-destructive" testID="run-blocked">{`${blocking(props.issues()).length} ${blocking(props.issues()).length === 1 ? "step needs" : "steps need"} attention: see the steps marked on the left.`}</Text>
      ) : null}
      <View class="rounded-md border border-border" style={{ flex: 1, minHeight: 80 }}>
        {fresh() ? (
          <ResultTable compact columns={preview()!.columns} rows={preview()!.rows} testID="import-preview" />
        ) : (
          <ResultTable compact columns={localTable().columns} rows={localTable().rows} testID="import-local" />
        )}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- Aggregate over time

function AggregateRun(props: { draft: () => Draft; issues: () => Issue[] }) {
  const preview = signal<Preview | null>(null);
  const busy = signal<"preview" | "flow" | null>(null);
  const error = signal<string | null>(null);
  const created = signal<{ flow: string; sink: string } | null>(null);
  const showFlow = signal(false);

  const ready = () => props.issues().length === 0;
  const previewSql = () => aggregatePreviewSql(props.draft());
  const fresh = () => preview()?.revision === props.draft().revision;

  const doPreview = async () => {
    const d = props.draft();
    if (!ready()) return error.set("Fix the problems listed before previewing.");
    busy.set("preview");
    error.set(null);
    try {
      const r = await sql(connectionOf(d), aggregatePreviewSql(d));
      const out = r.outputs.find((o): o is Records => o.kind === "records");
      preview.set({ revision: d.revision, columns: out?.columns ?? [], rows: out?.rows ?? [], note: "" });
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(null);
    }
  };

  const createFlow = async () => {
    const d = props.draft();
    if (!ready()) return;
    const p = aggregateParts(d);
    busy.set("flow");
    error.set(null);
    try {
      await sql(connectionOf(d), aggregateFlowSql(d));
      created.set({ flow: p.flow, sink: p.sink });
      toast("Continuous aggregation created", "success", `${p.flow} writes to ${p.sink}`);
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(null);
    }
  };

  return (
    <View style={{ flex: 1, gap: 10, minHeight: 0 }}>
      <RunHeader
        title="Preview"
        note={`A bounded query: the last ${aggregateParts(props.draft()).lookback}, at most 200 rows. Nothing is created.`}
        actions={
          <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
            <Button label={showFlow() ? "Show preview SQL" : "Show Flow SQL"} icon="code" variant="ghost" size="sm" onPress={() => showFlow.set(!showFlow())} testID="aggregate-show-flow" />
            <Button label="Preview" icon="play" variant="outline" busy={busy() === "preview"} onPress={() => void doPreview()} testID="task-preview" />
            <Button label="Create continuous aggregation" icon="flow" variant="primary" busy={busy() === "flow"} disabled={!ready()} onPress={() => void createFlow()} testID="aggregate-create-flow" />
          </View>
        }
      />
      <SqlBlock sql={showFlow() ? aggregateFlowSql(props.draft()) : previewSql()} testID="aggregate-sql" />
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {created() ? (
        <DoneBox message={`Flow ${created()!.flow} now keeps ${created()!.sink} up to date as data arrives.`} testID="aggregate-done">
          <Button label="Open flow" icon="flow" variant="ghost" size="sm" onPress={() => openFlow(created()!.flow)} testID="aggregate-open-flow" />
          <Button label="Open result table" icon="table" variant="primary" size="sm" onPress={() => openTable(created()!.sink)} />
        </DoneBox>
      ) : null}
      {blocking(props.issues()).length ? <Text class="text-xs text-destructive" testID="run-blocked">{`${props.issues().length} ${props.issues().length === 1 ? "problem" : "problems"}: see the steps marked on the left.`}</Text> : null}
      <View class="rounded-md border border-border" style={{ flex: 1, minHeight: 80 }}>
        {fresh() ? (
          <ResultTable compact columns={preview()!.columns} rows={preview()!.rows} testID="aggregate-preview" />
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 12 }}>
            <Text class="text-xs text-muted-foreground" style={{ textAlign: "center" }}>
              Preview runs the query above and shows its rows.
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- Browse a table

function BrowseRun(props: { draft: () => Draft; issues: () => Issue[] }) {
  return <QueryRun {...props} id="browse" title="Matching rows" query={(d) => browseSql(d, ctx)} count={(n) => `${n} ${n === 1 ? "row" : "rows"}`} />;
}

/**
 * A read-only task: the query its steps describe, shown, run on request, and continued in SQL. The
 * rows shown belong to the revision they were read at; any edit asks for a new run.
 */
function QueryRun(props: { draft: () => Draft; issues: () => Issue[]; id: string; title: string; query: (d: Draft) => string; count: (rows: number) => string; note?: string }) {
  const preview = signal<Preview | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const query = () => props.query(props.draft());
  const fresh = () => preview()?.revision === props.draft().revision;

  const show = async () => {
    const d = props.draft();
    if (props.issues().length) return error.set("Fix the problems listed first.");
    busy.set(true);
    error.set(null);
    try {
      const r = await sql(connectionOf(d), props.query(d));
      const out = r.outputs.find((o): o is Records => o.kind === "records");
      preview.set({ revision: d.revision, columns: out?.columns ?? [], rows: out?.rows ?? [], note: "" });
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View style={{ flex: 1, gap: 10, minHeight: 0 }}>
      <RunHeader
        title={props.title}
        note={fresh() ? props.count(preview()!.rows.length) : (props.note ?? "Show rows runs the query below.")}
        actions={
          <View class="flex-row items-center" style={{ gap: 6 }}>
            <Button label="Continue in SQL" icon="query" variant="ghost" onPress={() => openInQuery(query(), true)} testID={`${props.id}-sql`} />
            <Button label="Show rows" icon="play" variant="primary" busy={busy()} onPress={() => void show()} testID="task-preview" />
          </View>
        }
      />
      <SqlBlock sql={query()} testID={`${props.id}-query`} />
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {blocking(props.issues()).length ? <Text class="text-xs text-destructive" testID="run-blocked">{`${props.issues().length} ${props.issues().length === 1 ? "problem" : "problems"}: see the steps marked on the left.`}</Text> : null}
      <View class="rounded-md border border-border" style={{ flex: 1, minHeight: 80 }}>
        {fresh() ? (
          <ResultTable compact columns={preview()!.columns} rows={preview()!.rows} testID={`${props.id}-preview`} />
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 12 }}>
            <Text class="text-xs text-muted-foreground">No rows shown yet.</Text>
          </View>
        )}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- Find anomalies and Search logs

function AnomalyRun(props: { draft: () => Draft; issues: () => Issue[] }) {
  const threshold = () => findStep(props.draft(), "score")?.settings.threshold ?? 3;
  const lookback = () => findStep(props.draft(), "range")?.settings.lookback ?? "1 hour";
  return (
    <QueryRun
      {...props}
      id="anomaly"
      title="Anomalies"
      query={anomalySql}
      note={`Scores every value of the last ${lookback()} and lists those above ${threshold()}, highest first. Nothing is written.`}
      count={(n) => (n ? `${n} ${n === 1 ? "value" : "values"} scored above ${threshold()} in the last ${lookback()}` : `No value scored above ${threshold()} in the last ${lookback()}`)}
    />
  );
}

function SearchRun(props: { draft: () => Draft; issues: () => Issue[] }) {
  const lookback = () => findStep(props.draft(), "range")?.settings.lookback ?? "1 hour";
  return (
    <QueryRun
      {...props}
      id="search"
      title="Matching log lines"
      query={(d) => searchSql(d, ctx)}
      note={`Newest first, from the last ${lookback()}. Nothing is written.`}
      count={(n) => (n ? `${n} ${n === 1 ? "line" : "lines"}, newest first` : `No line matches in the last ${lookback()}`)}
    />
  );
}

// ---------------------------------------------------------------- Set data retention

/** "for 30d", or "forever". */
const keepFor = (ttl: string) => (ttl.toLowerCase() === "forever" ? "forever" : `for ${ttl}`);

function RetentionRun(props: { draft: () => Draft; issues: () => Issue[] }) {
  const plan = computed(() => retentionPlan(props.draft()));
  /** The retention read for a target: undefined while unknown, null when it has none of its own. */
  const current = signal<{ target: string; scope: string; ttl: string | null } | null>(null);
  const busy = signal<"check" | "apply" | null>(null);
  const error = signal<string | null>(null);
  const applied = signal<{ revision: number; text: string } | null>(null);
  const known = () => {
    const c = current();
    return c && c.target === plan().target && c.scope === plan().scope ? c : null;
  };

  const check = async () => {
    const d = props.draft();
    const p = retentionPlan(d);
    if (!p.target) return;
    busy.set("check");
    error.set(null);
    try {
      const r = await sql(connectionOf(d), p.currentSql);
      const out = r.outputs.find((o): o is Records => o.kind === "records");
      const text = (out?.rows ?? []).flat().filter((v) => typeof v === "string").join("\n");
      current.set({ target: p.target, scope: p.scope, ttl: ttlOf(text) });
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(null);
    }
  };

  // Read what is set now whenever the target changes: a read-only SHOW CREATE.
  effect(() => {
    const p = plan();
    const blocked = props.issues().some((i) => i.step === findStep(props.draft(), "retention_scope")?.id);
    untracked(() => {
      if (p.target && !blocked && !known()) void check();
    });
  });

  const nowText = () => {
    const c = known();
    if (!c) return busy() === "check" ? "Reading the current retention…" : "The current retention is not known yet.";
    const what = c.scope === "database" ? `Database ${c.target}` : `Table ${c.target}`;
    if (c.ttl === null) return `${what} has no retention of its own: ${c.scope === "database" ? "its data is kept forever" : "it follows its database"}.`;
    return `${what} keeps data ${keepFor(c.ttl)}.`;
  };

  const apply = async () => {
    const d = props.draft();
    const p = retentionPlan(d);
    if (props.issues().length) return error.set("Fix the problems listed first.");
    const where = p.scope === "database" ? `every table in ${p.target} without its own retention` : p.target;
    const what = !p.ttl
      ? `Unset the retention of ${p.scope} ${p.target}?`
      : p.ttl.toLowerCase() === "forever"
        ? `Keep data in ${where} forever?`
        : `Delete data older than ${p.ttl} in ${where}?`;
    const detail = !p.ttl
      ? p.scope === "database"
        ? "Data is no longer deleted by age. Rows already deleted are not restored."
        : "The table then follows its database's retention, which may delete data. Rows already deleted are not restored."
      : p.ttl.toLowerCase() === "forever"
        ? "Nothing is deleted by age from then on. Rows already deleted are not restored."
        : `GreptimeDB deletes rows older than ${p.ttl} in the background, soon after this. They can't be restored.`;
    if (!(await confirmDanger(what, detail, "Apply retention"))) return;
    busy.set("apply");
    error.set(null);
    try {
      await sql(connectionOf(d), p.changeSql);
      applied.set({ revision: d.revision, text: p.ttl ? `${p.scope === "database" ? "Database" : "Table"} ${p.target} now keeps data ${keepFor(p.ttl)}.` : `${p.scope === "database" ? "Database" : "Table"} ${p.target} no longer has a retention of its own.` });
      toast("Retention applied", "success", p.changeSql);
      current.set(null);
      await check();
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(null);
    }
  };

  return (
    <View style={{ flex: 1, gap: 10, minHeight: 0 }}>
      <RunHeader
        title="Retention"
        note={nowText()}
        actions={
          <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
            <Button label="Check again" icon="refresh" variant="ghost" size="sm" busy={busy() === "check"} disabled={!plan().target} onPress={() => void check()} testID="retention-check" />
            <Button label="Apply retention" icon="history" variant="danger" busy={busy() === "apply"} disabled={props.issues().length > 0} onPress={() => void apply()} testID="retention-apply" />
          </View>
        }
      />
      <Text class="text-xs font-medium text-muted-foreground">The change</Text>
      <SqlBlock sql={plan().changeSql} testID="retention-sql" />
      {plan().warning ? <Text class="text-xs text-destructive" testID="retention-warning">{plan().warning!}</Text> : null}
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {applied()?.revision === props.draft().revision ? <DoneBox message={applied()!.text} testID="retention-done" /> : null}
      {blocking(props.issues()).length ? <Text class="text-xs text-destructive" testID="run-blocked">{`${props.issues().length} ${props.issues().length === 1 ? "problem" : "problems"}: see the steps marked on the left.`}</Text> : null}
      <Text class="text-xs text-muted-foreground">
        Nothing changes until you apply. GreptimeDB then removes expired rows in the background, so a deletion may not show at once.
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------- a step's sample input and output

const SAMPLE_ROWS = 3;

/**
 * What goes into the selected step and what comes out: sample records for an import (its failing ones
 * marked), the columns for a query task. It follows every edit, upstream ones included.
 */
function StepSample(props: { step: { id: string; module: ModuleKind }; draft: () => Draft; through: () => Field[][]; stages: () => Record<string, unknown>[][] | undefined; issues: () => Issue[] }) {
  const index = () => props.draft().steps.findIndex((s) => s.id === props.step.id);
  const failing = (record: number) => props.issues().find((i) => i.step === props.step.id && i.record === record);
  const records = (side: "in" | "out") => {
    const st = props.stages();
    const i = index();
    if (!st || i < 0) return null;
    const list = side === "in" ? (i > 0 ? st[i - 1] : null) : st[i];
    return list ? list.slice(0, SAMPLE_ROWS).map((r, n) => ({ n, text: JSON.stringify(r), issue: side === "out" ? failing(n)?.message : undefined })) : null;
  };
  const fields = (side: "in" | "out") => props.through()[Math.max(0, index()) + (side === "in" ? 0 : 1)] ?? [];

  const column = (side: "in" | "out") => (
    <View style={{ flex: 1, minWidth: 0, gap: 4 }} testID={`sample-${side}`}>
      <Text class="text-xs font-medium text-muted-foreground">{side === "in" ? "Input" : "Output"}</Text>
      <View class="rounded-md border border-border bg-muted/40" style={{ padding: 8, gap: 4, minHeight: 48 }}>
        {props.stages() ? (
          records(side) ? (
            <Each of={records(side)!}>
              {(r) => (
                <View style={{ gap: 1 }}>
                  <View class="flex-row" style={{ gap: 6 }}>
                    <Text class="font-mono text-xs text-muted-foreground" style={{ width: 14 }}>{String(r().n + 1)}</Text>
                    <Text class={`font-mono text-xs ${r().issue ? "text-destructive" : "text-foreground"}`} style={{ flex: 1, minWidth: 0, numberOfLines: 1, userSelect: "text" }}>
                      {r().text}
                    </Text>
                  </View>
                  {r().issue ? <Text class="text-xs text-destructive" style={{ fontSize: 10.5 }}>{`↳ ${r().issue}`}</Text> : null}
                </View>
              )}
            </Each>
          ) : (
            <Text class="text-xs text-muted-foreground">{side === "in" ? "The pasted text" : "No records"}</Text>
          )
        ) : fields(side).length ? (
          <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }}>
            {fields(side).map((f) => `${f.name}  ${f.type}${f.semantic && f.semantic !== "FIELD" ? `  ${f.semantic.toLowerCase()}` : ""}`).join("\n")}
          </Text>
        ) : (
          <Text class="text-xs text-muted-foreground">{index() === 0 && side === "in" ? "Nothing: this step starts the task" : "No columns yet"}</Text>
        )}
      </View>
    </View>
  );

  return (
    <View style={{ gap: 6, marginTop: 4 }} testID="step-sample">
      <Text class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{props.stages() ? `Sample: first ${SAMPLE_ROWS} records` : "Columns"}</Text>
      <View style={{ flexDirection: compactWorkspace() ? "column" : "row", gap: 8 }}>
        {column("in")}
        {column("out")}
      </View>
    </View>
  );
}
