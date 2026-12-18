import { computed, effect, List, signal, Text, untracked, View } from "nsh";
import { Editor, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { BUILTIN_PIPELINES, deletePipeline, dryRunPipeline, errorMessage, getPipeline, listPipelines, savePipeline, type DryRunResult, type Pipeline } from "../lib/greptime";
import { latest } from "../lib/latest";
import { formatAgo } from "../lib/results";
import { ingestWithPipeline, toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { confirmDanger } from "../ui/confirm";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, EmptyState, ErrorBox, Loading, SectionTitle, TextArea, TextField } from "../ui/kit";
import { ResultTable } from "../ui/ResultTable";
import { compactWorkspace, WorkspaceSplit } from "../ui/layout";

export const PIPELINE_TEMPLATE = `# A pipeline turns each incoming record into a row.
# Docs: https://docs.greptime.com/reference/pipeline/pipeline-config
version: 2
processors:
  - date:
      fields:
        - time
      formats:
        - "%Y-%m-%dT%H:%M:%S%.fZ"
  - dissect:
      fields:
        - message
      patterns:
        - '%{method} %{path} %{status} %{latency}ms'
transform:
  - fields:
      - method
      - path
    type: string
    index: tag
  - fields:
      - status
    type: int32
  - fields:
      - latency
    type: float64
  - fields:
      - time
    type: time
    index: timestamp
`;

export const SAMPLE_DATA = `[
  {"time": "2026-11-27T08:00:00.000Z", "message": "GET /api/cart 200 12.5ms"},
  {"time": "2026-11-27T08:00:01.250Z", "message": "POST /api/checkout 500 830ms"}
]`;

const NAME = /^[A-Za-z_][\w-]*$/;

export function PipelinesPage() {
  const list = signal<Pipeline[]>([]);
  const loading = signal(true);
  const selected = signal<string | null>(null);
  const isNew = signal(false);
  const name = signal("");
  const yaml = signal("");
  const saved = signal("");
  const current = signal<Pipeline | null>(null);
  const sample = signal(SAMPLE_DATA);
  const dry = signal<DryRunResult | null>(null);
  const busy = signal<"save" | "delete" | "dry" | null>(null);
  const error = signal<string | null>(null);
  const filter = signal("");

  const beginList = latest();
  const beginOpen = latest();
  const load = async () => {
    const current = beginList();
    loading.set(true);
    try {
      const found = await listPipelines(connection());
      if (current()) list.set(found);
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

  const open = async (n: string) => {
    const isLatest = beginOpen();
    selected.set(n);
    isNew.set(false);
    dry.set(null);
    error.set(null);
    try {
      const p = await getPipeline(connection(), n);
      if (!isLatest()) return;
      current.set(p);
      name.set(p.name);
      yaml.set(p.content ?? "");
      saved.set(p.content ?? "");
    } catch (e) {
      if (isLatest()) error.set(errorMessage(e));
    }
  };
  const create = () => {
    beginOpen(); // a pipeline still loading does not replace the new one
    selected.set(null);
    current.set(null);
    isNew.set(true);
    name.set("");
    yaml.set(PIPELINE_TEMPLATE);
    saved.set("");
    dry.set(null);
    error.set(null);
  };

  const save = async () => {
    const n = name().trim();
    if (!NAME.test(n)) return error.set("A pipeline's name starts with a letter or _ and has letters, digits, _ and - only");
    if (BUILTIN_PIPELINES.includes(n)) return error.set(`${n} is built in; pick another name`);
    busy.set("save");
    error.set(null);
    try {
      await savePipeline(connection(), n, yaml());
      toast(isNew() ? "Pipeline created" : "New version saved", "success", n);
      await load();
      await open(n);
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(null);
    }
  };

  const remove = async () => {
    const p = current();
    if (!p) return;
    if (!(await confirmDanger(`Delete pipeline ${p.name}?`, `Its latest version (${p.version}) is deleted. Writes that name this pipeline fail until it exists again.`))) return;
    busy.set("delete");
    try {
      await deletePipeline(connection(), p.name, p.version);
      toast("Pipeline deleted", "success", p.name);
      selected.set(null);
      current.set(null);
      await load();
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(null);
    }
  };

  const tryIt = async () => {
    busy.set("dry");
    error.set(null);
    try {
      const text = sample().trim();
      const isNdjson = !text.startsWith("[") && text.includes("\n") && text.split("\n").every((l) => !l.trim() || l.trim().startsWith("{"));
      dry.set(await dryRunPipeline(connection(), yaml(), text, isNdjson ? "application/x-ndjson" : text.startsWith("[") || text.startsWith("{") ? "application/json" : "text/plain"));
    } catch (e) {
      error.set(errorMessage(e));
      dry.set(null);
    } finally {
      busy.set(null);
    }
  };

  const dirty = computed(() => yaml() !== saved());
  const shown = computed(() => {
    const f = filter().toLowerCase();
    return f ? list().filter((p) => p.name.toLowerCase().includes(f)) : list();
  });
  const editing = () => isNew() || !!current();

  const showEditor = signal(false);
  const showNew = () => { create(); showEditor.set(true); };
  const browser = () => (
    <View class="bg-background" style={{ flex: 1, padding: 10, gap: 8 }}>
      <View class="flex-row items-center" style={{ gap: 6 }}>
        <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }}>
          Pipelines
        </Text>
        <Button label="New" icon="plus" size="sm" variant="primary" onPress={showNew} testID="pipeline-new" />
      </View>
      <TextField value={filter()} onChange={(v) => filter.set(v)} placeholder="Filter" icon="search" testID="pipeline-filter" block />
      {loading() && !list().length ? (
        <Loading />
      ) : (
        <View style={{ flex: 1, gap: 8 }}>
          {shown().length ? (
            <List each={shown()} keyExtractor={(p) => p.name} style={{ flex: 1 }} testID="pipeline-list">
              {(p) => (
                <View
                  role="button"
                  accessibilityLabel={p().name}
                  accessibilityState={{ selected: selected() === p().name }}
                  onPress={() => { showEditor.set(true); void open(p().name); }}
                  class={`flex-row items-center rounded-md px-2 ${selected() === p().name ? "bg-accent" : "hover:bg-accent"}`}
                  style={{ gap: 8, paddingVertical: 6 }}
                >
                  <Icon name="pipeline" size={15} color={selected() === p().name ? "primary" : "muted-foreground"} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text class="font-mono text-xs text-foreground" style={{ numberOfLines: 1 }}>
                      {p().name}
                    </Text>
                    <Text class="text-xs text-muted-foreground" style={{ fontSize: 10 }}>
                      {`updated ${formatAgo(p().createdMs)}`}
                    </Text>
                  </View>
                </View>
              )}
            </List>
          ) : (
            <EmptyState icon="pipeline" title="No pipelines yet" hint="Create one to parse logs into columns as they are written." />
          )}
          <SectionTitle title="Built in" />
          <Each of={BUILTIN_PIPELINES}>
            {(n) => (
              <View class="flex-row items-center px-2" style={{ gap: 8, height: 26 }}>
                <Icon name="bolt" size={13} />
                <Text class="font-mono text-xs text-muted-foreground">{n()}</Text>
              </View>
            )}
          </Each>
        </View>
      )}
    </View>
  );
  const editorView = () => (
    <View style={{ flex: 1, padding: compactWorkspace() ? 8 : 16, gap: 8, minWidth: 0 }}>
      {compactWorkspace() ? <View style={{ alignSelf: "flex-start" }}><Button label="Pipelines" icon="chevronLeft" variant="ghost" onPress={() => showEditor.set(false)} testID="pipelines-back" /></View> : null}
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {!editing() ? (
        <EmptyState
          icon="pipeline"
          title="Select or create a pipeline"
          hint="Parse and transform logs as they arrive. Try a sample before saving."
          action={<Button label="New pipeline" icon="plus" variant="primary" onPress={showNew} />}
          testID="pipelines-empty"
        />
      ) : (
        <ResizablePanelGroup axis="vertical" style={{ flex: 1 }} handleClass="h-3 bg-transparent">
          <ResizablePanel minSize={compactWorkspace() ? 150 : 220}>
            <Card style={{ flex: 1 }} padded={false}>
              <View class="flex-row flex-wrap items-center border-b border-border" style={{ padding: 8, gap: 6 }}>
                {isNew() ? (
                  <TextField value={name()} onChange={(v) => name.set(v)} placeholder="pipeline_name" mono width={compactWorkspace() ? undefined : 260} testID="pipeline-name" />
                ) : (
                  <Text class="font-mono text-sm font-semibold text-foreground" style={{ flexShrink: 1, numberOfLines: 1 }} testID="pipeline-title">
                    {name()}
                  </Text>
                )}
                {current() ? <Badge label={current()!.version.slice(0, 19)} mono /> : <Badge label="new" tone="primary" />}
                {dirty() ? <Badge label="unsaved" tone="warning" /> : null}
                {compactWorkspace() ? null : <View style={{ flex: 1 }} />}
                {current() ? <Button icon="trash" variant="ghost" hint="Delete this pipeline" busy={busy() === "delete"} onPress={() => void remove()} testID="pipeline-delete" /> : null}
                <Button icon="ingest" variant="ghost" hint="Write logs with it (Ingest)" disabled={isNew()} onPress={() => ingestWithPipeline(name())} testID="pipeline-ingest" />
                <Button label={isNew() ? "Create" : "Save version"} icon="save" variant="primary" busy={busy() === "save"} disabled={!isNew() && !dirty()} onPress={() => void save()} testID="pipeline-save" />
              </View>
              <Editor testID="pipeline-yaml" accessibilityLabel="Pipeline YAML" language="yaml" value={yaml()} onChange={(e) => yaml.set(e.value)} fontSize={13} softWrap={compactWorkspace()} style={{ flex: 1 }} />
            </Card>
          </ResizablePanel>
          <ResizablePanel size={300} minSize={180}>
            <Card style={{ flex: 1, gap: 8 }}>
              <View class="flex-row items-center" style={{ gap: 8 }}>
                <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }}>
                  Try it on sample data
                </Text>
                {compactWorkspace() ? null : <Text class="text-xs text-muted-foreground">Nothing is written</Text>}
                <Button label="Run" icon="play" variant="outline" busy={busy() === "dry"} onPress={() => void tryIt()} testID="pipeline-dryrun" />
              </View>
              <View style={{ flex: 1, flexDirection: compactWorkspace() ? "column" : "row", gap: 8, minHeight: 0 }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <TextArea value={sample()} onChange={(v) => sample.set(v)} placeholder="JSON, NDJSON or text lines" flex minHeight={compactWorkspace() ? 48 : undefined} testID="pipeline-sample" />
                </View>
                <View class="rounded-md border border-border" style={{ flex: 1, minWidth: 0 }}>
                  {dry() ? (
                    <ResultTable
                      compact
                      testID="dryrun-result"
                      columns={dry()!.schema.map((c) => ({ name: c.name, data_type: `${c.data_type}${c.column_type ? ` · ${c.column_type}` : ""}` }))}
                      rows={dry()!.rows}
                    />
                  ) : (
                    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 12 }}>
                      <Text class="text-xs text-muted-foreground" style={{ textAlign: "center" }}>
                        Run turns the sample into the rows this pipeline would write.
                      </Text>
                    </View>
                  )}
                </View>
              </View>
            </Card>
          </ResizablePanel>
        </ResizablePanelGroup>
      )}
    </View>
  );

  return (
    <WorkspaceSplit size={250} minSide={190} maxSide={440} minMain={450} side={browser()} main={editorView()}
      compactSide={!showEditor()} compactMain={showEditor()} />
  );
}
