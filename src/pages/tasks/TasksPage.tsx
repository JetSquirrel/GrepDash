import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { importFieldCorrection } from "../../lib/importJson";
import { allColumns, dryRunPipeline, errorMessage, getPipeline, ingestLogs, savePipeline, sql, tables, type Connection, type Records } from "../../lib/greptime";
import {
  adaptDraft,
  aggregateFlowSql,
  aggregateParts,
  aggregatePreviewSql,
  browseSql,
  fieldsThrough,
  findStep,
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
  type Draft,
  type Field,
  type Issue,
  type ModuleKind,
  type TaskId,
} from "../../lib/workflow";
import { ingestWithPipeline, openFlow, openInQuery, openTable, toast } from "../../state/app";
import { activeId, connection, dbVersion, profiles, setDatabase, useProfile } from "../../state/connection";
import { draftFor, drafts, markDraftWritten, putDraft, resetDraft } from "../../state/drafts";
import { Icon, type IconName } from "../../ui/icons";
import { Badge, Button, Card, ErrorBox, TextField } from "../../ui/kit";
import { compactWorkspace, WorkspaceSplit } from "../../ui/layout";
import { ResultTable } from "../../ui/ResultTable";
import { StepSettings } from "./StepSettings";

// Kept across page changes.
const openTask = signal<TaskId | null>(null);

/** Tables and their columns in the current database: what the table steps choose from. */
const tableList = signal<string[] | undefined>(undefined);
const columnMap = signal<Map<string, Field[]> | undefined>(undefined);

const ctx: Context = {
  tables: () => tableList(),
  columns: (t) => columnMap()?.get(t),
};

async function loadSchema(c: Connection) {
  tableList.set(undefined);
  columnMap.set(undefined);
  const [ts, cols] = await Promise.allSettled([tables(c, c.database), allColumns(c, c.database)]);
  if (ts.status === "fulfilled") tableList.set(ts.value.map((t) => t.name));
  else tableList.set([]);
  const m = new Map<string, Field[]>();
  if (cols.status === "fulfilled") for (const [t, cs] of cols.value) m.set(t, cs.map((x) => ({ name: x.name, type: x.type, semantic: (x.semantic.toUpperCase() || undefined) as Field["semantic"] })));
  columnMap.set(m);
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
  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
      {openTask() ? <TaskView task={openTask()!} /> : <TaskChooser />}
    </View>
  );
}

function TaskChooser() {
  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ padding: compactWorkspace() ? 12 : 24, gap: 16 }}>
      <View style={{ gap: 4 }}>
        <Text class="text-lg font-semibold text-foreground">What do you want to do?</Text>
        <Text class="text-sm text-muted-foreground">Each task opens a working example. Adjust its steps, preview the result, then decide what to write.</Text>
      </View>
      <View class="flex-row flex-wrap" style={{ gap: 12 }}>
        <Each of={TASKS}>
          {(t) => (
            <View
              role="button"
              testID={`task-${t().id}`}
              accessibilityLabel={t().title}
              onPress={() => openTask.set(t().id)}
              class="rounded-lg border border-border bg-card p-4 hover:border-primary hover:bg-accent/40"
              style={{ width: compactWorkspace() ? "100%" : 300, gap: 10 }}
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
              <Text class="text-xs text-muted-foreground">{t().description}</Text>
              <Text class="font-mono text-xs text-muted-foreground" style={{ fontSize: 10.5 }}>
                {t().modules.map((m) => moduleDef(m).title).join("  →  ")}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

function TaskView(props: { task: TaskId }) {
  const ref = () => ({ profile: activeId(), database: connection().database });
  const initial = draftFor(props.task, ref());
  const draft = computed(() => drafts()[props.task] ?? initial);
  const template = TASKS.find((t) => t.id === props.task)!;

  // The draft follows the connection in use, and its settings follow the tables once they load.
  effect(() => {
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
  const through = computed(() => fieldsThrough(draft(), ctx));
  const importRun = computed(() => (props.task === "import-logs" ? runImport(draft()) : null));
  const issues = computed<Issue[]>(() => [...validateDraft(draft(), ctx), ...(importRun()?.issues ?? [])]);
  const change = (stepId: string, patch: object) => putDraft(updateStep(draft(), stepId, patch, ctx));
  const upstreamOf = (id: string) => through()[draft().steps.findIndex((s) => s.id === id)] ?? [];

  const steps = () => (
    <View class="bg-background" style={{ flex: 1, padding: 10, gap: 8 }}>
      <View class="flex-row items-center" style={{ gap: 6 }}>
        <Button icon="chevronLeft" variant="ghost" size="sm" hint="All tasks" onPress={() => openTask.set(null)} testID="tasks-back" />
        <Text class="text-sm font-semibold text-foreground" style={{ flex: 1, numberOfLines: 1 }} testID="task-title">
          {template.title}
        </Text>
        <Button
          icon="refresh"
          variant="ghost"
          size="sm"
          hint="Start again from the example"
          onPress={() => {
            const d = resetDraft(props.task, ref());
            selected.set({ id: d.steps[0].id, module: d.steps[0].module });
          }}
          testID="task-reset"
        />
      </View>
      <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
        {`${profiles().find((p) => p.id === draft().connection.profile)?.name ?? "?"} · ${draft().connection.database} · revision ${draft().revision}`}
      </Text>
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: 0, paddingBottom: 8 }} testID="task-steps">
        <Each of={draft().steps} key={(s) => s.id}>
          {(s, i) => {
            const def = () => moduleDef(s().module);
            const count = () => issues().filter((x) => x.step === s().id).length;
            const active = () => selected()?.id === s().id;
            return (
              <View>
                {i() > 0 ? (
                  <View style={{ height: 18, alignItems: "center", justifyContent: "center", width: 40 }}>
                    <View class="bg-border" style={{ width: 2, flex: 1 }} />
                  </View>
                ) : null}
                <View
                  role="button"
                  testID={`step-${s().module}`}
                  accessibilityLabel={`${i() + 1}. ${def().title}`}
                  accessibilityState={{ selected: active() }}
                  onPress={() => selected.set({ id: s().id, module: s().module })}
                  class={`flex-row items-center rounded-lg border px-2.5 py-2 ${active() ? "border-primary bg-accent" : "border-border bg-card hover:bg-accent/50"}`}
                  style={{ gap: 10 }}
                >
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
        return <ImportRun draft={draft} issues={issues} change={change} result={importRun} />;
      case "aggregate":
        return <AggregateRun draft={draft} issues={issues} />;
      case "browse":
        return <BrowseRun draft={draft} issues={issues} />;
    }
  };

  const main = () => (
    <ResizablePanelGroup axis="vertical" style={{ flex: 1, minWidth: 0 }} handleClass="h-3 bg-transparent">
      <ResizablePanel minSize={160}>
        <View style={{ flex: 1, padding: compactWorkspace() ? 8 : 12, paddingBottom: 0 }}>
          <Card style={{ flex: 1 }} padded={false}>
            {selected() ? (
              <StepSettings step={selected()!} draft={draft} upstream={() => upstreamOf(selected()!.id)} tables={() => tableList() ?? []} issues={issues} change={change} />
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

function ImportRun(props: { draft: () => Draft; issues: () => Issue[]; change: (stepId: string, patch: object) => void; result: () => ReturnType<typeof runImport> | null }) {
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
      markDraftWritten(d);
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
  const preview = signal<Preview | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const query = () => browseSql(props.draft(), ctx);
  const fresh = () => preview()?.revision === props.draft().revision;

  const show = async () => {
    const d = props.draft();
    if (props.issues().length) return error.set("Fix the problems listed first.");
    busy.set(true);
    error.set(null);
    try {
      const r = await sql(connectionOf(d), browseSql(d, ctx));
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
        title="Matching rows"
        note={fresh() ? `${preview()!.rows.length} ${preview()!.rows.length === 1 ? "row" : "rows"}` : "Show rows runs the query below."}
        actions={
          <View class="flex-row items-center" style={{ gap: 6 }}>
            <Button label="Continue in SQL" icon="query" variant="ghost" onPress={() => openInQuery(query(), true)} testID="browse-sql" />
            <Button label="Show rows" icon="play" variant="primary" busy={busy()} onPress={() => void show()} testID="task-preview" />
          </View>
        }
      />
      <SqlBlock sql={query()} testID="browse-query" />
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      <View class="rounded-md border border-border" style={{ flex: 1, minHeight: 80 }}>
        {fresh() ? (
          <ResultTable compact columns={preview()!.columns} rows={preview()!.rows} testID="browse-preview" />
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 12 }}>
            <Text class="text-xs text-muted-foreground">No rows shown yet.</Text>
          </View>
        )}
      </View>
    </View>
  );
}
